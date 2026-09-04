package com.pi.review.ui

import com.google.gson.Gson
import com.google.gson.JsonArray
import com.intellij.openapi.Disposable
import com.intellij.openapi.util.Disposer
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.components.JBTextArea
import com.intellij.ui.jcef.JBCefApp
import com.intellij.ui.jcef.JBCefBrowser
import com.intellij.ui.jcef.JBCefJSQuery
import com.pi.review.core.str
import java.awt.Font
import javax.swing.JComponent

internal data class PiQuickAction(val id: String, val title: String, val hint: String = "")

/** 对话区收到的来自页面的动作。 */
internal interface PiChatBridge {
    fun onReady()
    fun openFile(path: String, line: Int)
    fun openLink(url: String)
    fun copyText(text: String)
    fun quickAction(id: String)
}

internal interface PiChatView : Disposable {
    val component: JComponent
    fun applyOps(ops: JsonArray)
    fun applyTheme()
    fun configure(showThinking: Boolean, showTools: Boolean)
    fun setQuickActions(items: List<PiQuickAction>)

    companion object {
        fun create(bridge: PiChatBridge, parent: Disposable): PiChatView {
            val view = if (JBCefApp.isSupported()) PiChatJcefView(bridge) else PiChatFallbackView(bridge)
            Disposer.register(parent, view)
            return view
        }
    }
}

/** 主实现：JCEF 里跑一份很小的 HTML/CSS/JS，Markdown、高亮、折叠都在页面里做。 */
private class PiChatJcefView(private val bridge: PiChatBridge) : PiChatView {

    private val gson = Gson()
    private val browser = JBCefBrowser.createBuilder().setOffScreenRendering(false).build()
    private val query = JBCefJSQuery.create(browser as com.intellij.ui.jcef.JBCefBrowserBase)
    private val pending = ArrayDeque<String>()

    @Volatile private var ready = false

    override val component: JComponent get() = browser.component

    init {
        query.addHandler { payload ->
            handle(payload)
            null
        }
        browser.loadHTML(buildHtml())
    }

    private fun handle(payload: String) {
        val message = com.pi.review.core.parseJsonObject(payload) ?: return
        when (message.str("action")) {
            "ready" -> {
                synchronized(pending) {
                    ready = true
                    while (pending.isNotEmpty()) run(pending.removeFirst())
                }
                bridge.onReady()
            }
            "open" -> bridge.openFile(
                message.str("path") ?: return,
                message.get("line")?.takeIf { it.isJsonPrimitive }?.asInt ?: 1,
            )
            "link" -> bridge.openLink(message.str("url") ?: return)
            "copy" -> bridge.copyText(message.str("text").orEmpty())
            "quick" -> bridge.quickAction(message.str("id") ?: return)
        }
    }

    override fun applyOps(ops: JsonArray) = call("window.__pi.apply(${gson.toJson(ops)});")

    override fun applyTheme() = call("window.__pi.theme(${gson.toJson(PiTheme.variables())});")

    override fun configure(showThinking: Boolean, showTools: Boolean) =
        call("window.__pi.config({showThinking:$showThinking,showTools:$showTools});")

    override fun setQuickActions(items: List<PiQuickAction>) =
        call("window.__pi.quickActions(${gson.toJson(items)});")

    // 必须整段加锁：页面 ready 和这里如果交错，脚本会被塞进已经清空的队列里，永远发不出去
    private fun call(script: String) = synchronized(pending) {
        if (ready) run(script) else pending.addLast(script)
    }

    private fun run(script: String) {
        browser.cefBrowser.executeJavaScript(script, browser.cefBrowser.url ?: "about:blank", 0)
    }

    private fun buildHtml(): String {
        val css = PiTheme.cssBlock() + resource("/web/chat.css")
        val js = resource("/web/chat.js").replace("/*__PI_BRIDGE__*/", query.inject("request"))
        return resource("/web/chat.html")
            .replace("/*__PI_CSS__*/", css)
            .replace("/*__PI_JS__*/", js)
    }

    private fun resource(path: String): String =
        PiChatView::class.java.getResourceAsStream(path)?.bufferedReader()?.use { it.readText() }
            ?: error("插件资源缺失：$path")

    override fun dispose() {
        Disposer.dispose(query)
        Disposer.dispose(browser)
    }
}

/**
 * 兜底实现：IDE 关掉了 JCEF 时用纯文本流，功能可用但不好看。
 * 正常的 PyCharm 都自带 JCEF，走不到这里。
 */
private class PiChatFallbackView(private val bridge: PiChatBridge) : PiChatView {

    private val area = JBTextArea().apply {
        isEditable = false
        lineWrap = true
        wrapStyleWord = true
        font = Font(Font.MONOSPACED, Font.PLAIN, 12)
        text = "当前 IDE 未启用 JCEF（内置浏览器），已退回纯文本显示。\n" +
            "在 注册表 中开启 ide.browser.jcef.enabled 后重启可获得完整界面。\n\n"
    }
    private val scroll = JBScrollPane(area)
    private val texts = HashMap<String, StringBuilder>()

    override val component: JComponent get() = scroll

    init {
        // 不能在构造期回调：此时外面的 chat 字段还没赋值
        javax.swing.SwingUtilities.invokeLater { bridge.onReady() }
    }

    override fun applyOps(ops: JsonArray) {
        for (element in ops) {
            val op = element.asJsonObject
            when (op.str("op")) {
                "clear" -> { texts.clear(); area.text = "" }
                "turn" -> area.append("\n\n【${if (op.str("role") == "user") "我" else "Pi"}】\n")
                "block" -> if (op.str("kind") == "tool") {
                    area.append("  · ${op.str("name")} ${op.str("summary").orEmpty()}\n")
                } else {
                    texts[op.str("id").orEmpty()] = StringBuilder()
                }
                "append" -> op.str("id")?.let { id ->
                    if (texts.containsKey(id)) area.append(op.str("text").orEmpty())
                }
                "set" -> op.str("id")?.let { id ->
                    if (texts.containsKey(id)) area.append("\n" + op.str("text").orEmpty())
                }
                "notice" -> area.append("\n[${op.str("kind")}] ${op.str("text")}\n")
            }
        }
        area.caretPosition = area.document.length
    }

    override fun applyTheme() = Unit
    override fun configure(showThinking: Boolean, showTools: Boolean) = Unit
    override fun setQuickActions(items: List<PiQuickAction>) = Unit
    override fun dispose() = Unit
}
