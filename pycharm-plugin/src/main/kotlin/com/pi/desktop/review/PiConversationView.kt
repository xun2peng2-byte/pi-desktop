package com.pi.desktop.review

import com.google.gson.JsonObject
import java.awt.Color
import java.awt.Dimension
import java.awt.FlowLayout
import java.awt.Font
import java.awt.Insets
import javax.swing.BorderFactory
import javax.swing.BoxLayout
import javax.swing.JButton
import javax.swing.JLabel
import javax.swing.JPanel
import javax.swing.JTextArea
import javax.swing.UIManager

/**
 * Copilot 风格的消息流：圆角气泡 + ``` 代码围栏单独成块等宽渲染。
 */
internal class PiConversationView : JPanel() {
    private var assistantText: JTextArea? = null
    private var thinkingText: JTextArea? = null
    private var toolOutput: JTextArea? = null
    private var refsRow: JPanel? = null
    var onOpenFile: ((PiFileRef) -> Unit)? = null

    init {
        layout = BoxLayout(this, BoxLayout.Y_AXIS)
        isOpaque = true
        background = color("Panel.background", Color(0x25, 0x27, 0x2B))
        border = BorderFactory.createEmptyBorder(10, 12, 16, 12)
    }

    fun clear() {
        removeAll()
        assistantText = null
        thinkingText = null
        toolOutput = null
        refsRow = null
        revalidate()
        repaint()
    }

    fun appendUser(text: String) = appendBubble("你", text, bubbleTint(0x2E, 0x3B, 0x4E))

    fun startAssistant() {
        refsRow = null
        val panel = bubblePanel(bubbleTint(0x2A, 0x2D, 0x33))
        assistantText = textArea(color("TextField.foreground", Color.WHITE))
        thinkingText = textArea(color("Label.disabledForeground", Color(0x9A, 0xA0, 0xAA))).also {
            it.font = it.font.deriveFont(Font.ITALIC, 11f)
        }
        panel.add(roleLabel("Pi"))
        panel.add(thinkingText)
        panel.add(assistantText)
        add(panel)
        add(javax.swing.Box.createVerticalStrut(8))
        finishBlock()
    }

    fun appendAssistantText(text: String) {
        assistantText ?: startAssistant()
        assistantText?.append(text)
        finishBlock()
    }

    fun setAssistantText(text: String) {
        assistantText ?: startAssistant()
        assistantText?.text = text
        finishBlock()
    }

    fun appendThinking(text: String) {
        assistantText ?: startAssistant()
        thinkingText?.append(text)
        finishBlock()
    }

    fun setThinking(text: String) {
        assistantText ?: startAssistant()
        thinkingText?.text = text
        finishBlock()
    }

    fun appendToolStart(name: String, args: JsonObject?) {
        val panel = bubblePanel(bubbleTint(0x2A, 0x2D, 0x33))
        panel.add(roleLabel("工具 · $name"))
        toolOutput = textArea(color("Label.disabledForeground", Color(0xA4, 0xAA, 0xB3))).also {
            it.text = args?.toString().orEmpty()
            it.font = Font(Font.MONOSPACED, Font.PLAIN, 11)
        }
        panel.add(toolOutput)
        add(panel)
        finishBlock()
    }

    fun appendToolUpdate(output: String) {
        toolOutput?.text = output
        finishBlock()
    }

    fun appendToolEnd(output: String, isError: Boolean) {
        toolOutput?.text = output
        toolOutput?.foreground = if (isError) Color(0xE5, 0x7B, 0x7B) else color("Label.disabledForeground", Color(0xA4, 0xAA, 0xB3))
        toolOutput = null
        finishBlock()
    }

    fun appendError(message: String) = appendBubble("错误", message, bubbleTint(0x4E, 0x2E, 0x2E))

    fun showReferences(refs: List<PiFileRef>) {
        refsRow?.let { remove(it) }
        refsRow = null
        if (refs.isEmpty()) {
            revalidate()
            repaint()
            return
        }
        val row = JPanel(FlowLayout(FlowLayout.LEFT, 4, 0)).apply {
            isOpaque = false
            alignmentX = LEFT_ALIGNMENT
            border = BorderFactory.createEmptyBorder(2, 0, 8, 0)
            add(JLabel("相关位置：").apply {
                foreground = color("Label.disabledForeground", Color(0x9A, 0xA0, 0xAA))
                font = font.deriveFont(11f)
            })
        }
        refs.forEach { ref ->
            row.add(JButton(ref.toString()).apply {
                toolTipText = "在编辑器中打开"
                margin = Insets(1, 6, 1, 6)
                font = font.deriveFont(11f)
                addActionListener { onOpenFile?.invoke(ref) }
            })
        }
        refsRow = row
        add(row)
        revalidate()
        repaint()
    }

    fun loadMessages(messages: List<JsonObject>) {
        clear()
        messages.forEach { message ->
            when (message.string("role")) {
                "user" -> appendUser(contentText(message))
                "assistant" -> appendBubble("Pi", contentText(message), bubbleTint(0x2A, 0x2D, 0x33))
                "toolResult" -> appendBubble("工具结果", contentText(message), bubbleTint(0x2A, 0x2D, 0x33))
            }
        }
    }

    private fun appendBubble(title: String, text: String, bubble: Color) {
        val panel = bubblePanel(bubble)
        panel.add(roleLabel(title))
        renderMarkdownLite(panel, text, bubble)
        add(panel)
        add(javax.swing.Box.createVerticalStrut(8))
        finishBlock()
    }

    private fun bubblePanel(bubble: Color) = JPanel().apply {
        layout = BoxLayout(this, BoxLayout.Y_AXIS)
        isOpaque = true
        background = bubble
        border = BorderFactory.createCompoundBorder(
            BorderFactory.createLineBorder(Color(0xFF, 0xFF, 0xFF, 18), 1, true),
            BorderFactory.createEmptyBorder(8, 10, 8, 10),
        )
        alignmentX = LEFT_ALIGNMENT
    }

    private fun renderMarkdownLite(parent: JPanel, text: String, bubble: Color) {
        val parts = text.split("```")
        parts.forEachIndexed { index, part ->
            if (index % 2 == 1) parent.add(codeBlock(part.trim('\n'), bubble))
            else if (part.isNotBlank()) parent.add(textArea(color("TextField.foreground", Color.WHITE)).also { it.text = part.trim() })
        }
    }

    private fun codeBlock(code: String, bubble: Color) = JPanel(java.awt.BorderLayout()).apply {
        isOpaque = true
        background = bubble.darker()
        border = BorderFactory.createCompoundBorder(
            BorderFactory.createLineBorder(Color(0xFF, 0xFF, 0xFF, 24), 1, true),
            BorderFactory.createEmptyBorder(7, 9, 7, 9),
        )
        alignmentX = LEFT_ALIGNMENT
        add(textArea(Color(0xE6, 0xE6, 0xE6)).apply {
            text = code
            font = Font(Font.MONOSPACED, Font.PLAIN, 12)
            background = bubble.darker()
        })
    }

    private fun textArea(foreground: Color) = JTextArea().apply {
        isEditable = false
        isOpaque = false
        lineWrap = true
        wrapStyleWord = true
        this.foreground = foreground
        font = UIManager.getFont("TextArea.font")?.deriveFont(13f) ?: Font(Font.SANS_SERIF, Font.PLAIN, 13)
        border = BorderFactory.createEmptyBorder(2, 0, 6, 0)
        alignmentX = LEFT_ALIGNMENT
        maximumSize = Dimension(Int.MAX_VALUE, Int.MAX_VALUE)
    }

    private fun roleLabel(text: String) = JLabel(text).apply {
        foreground = color("Label.disabledForeground", Color(0x9A, 0xA0, 0xAA))
        font = font.deriveFont(Font.BOLD, 11f)
        alignmentX = LEFT_ALIGNMENT
        border = BorderFactory.createEmptyBorder(0, 0, 4, 0)
    }

    private fun finishBlock() {
        revalidate()
        repaint()
    }

    private fun bubbleTint(r: Int, g: Int, b: Int): Color {
        val base = color("Panel.background", Color(0x25, 0x27, 0x2B))
        return Color((base.red + r) / 2, (base.green + g) / 2, (base.blue + b) / 2)
    }

    private fun contentText(message: JsonObject): String {
        val content = message.get("content") ?: return ""
        if (content.isJsonPrimitive) return content.asString
        if (!content.isJsonArray) return content.toString()
        return content.asJsonArray.joinToString("") { part ->
            if (!part.isJsonObject) return@joinToString part.toString()
            val item = part.asJsonObject
            item.string("text") ?: item.string("thinking").orEmpty()
        }
    }

    private fun color(key: String, fallback: Color): Color = UIManager.getColor(key) ?: fallback
}
