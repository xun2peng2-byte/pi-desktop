package com.pi.desktop.review

import com.google.gson.JsonObject
import java.awt.BorderLayout
import java.awt.Color
import java.awt.Dimension
import java.awt.Font
import javax.swing.BorderFactory
import javax.swing.BoxLayout
import javax.swing.JLabel
import javax.swing.JPanel
import javax.swing.JScrollPane
import javax.swing.JTextArea
import javax.swing.UIManager

internal class PiConversationView : JPanel() {
    private var assistantText: JTextArea? = null
    private var thinkingText: JTextArea? = null
    private var toolOutput: JTextArea? = null

    init {
        layout = BoxLayout(this, BoxLayout.Y_AXIS)
        isOpaque = true
        background = color("Panel.background", Color(0x25, 0x27, 0x2B))
        border = BorderFactory.createEmptyBorder(14, 16, 20, 16)
    }

    fun clear() {
        removeAll()
        assistantText = null
        thinkingText = null
        toolOutput = null
        revalidate()
        repaint()
    }

    fun appendUser(text: String) = appendBlock("你", text, color("TextField.foreground", Color.WHITE))

    fun startAssistant() {
        assistantText = textArea(color("TextField.foreground", Color.WHITE))
        thinkingText = textArea(color("Label.disabledForeground", Color(0x9A, 0xA0, 0xAA))).also {
            it.font = it.font.deriveFont(Font.ITALIC, 11f)
        }
        add(label("Pi", color("ProgressBar.foreground", Color(0x55, 0xD1, 0x7A))))
        add(thinkingText)
        add(assistantText)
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
        val panel = JPanel(BorderLayout(0, 3)).apply {
            isOpaque = false
            border = BorderFactory.createEmptyBorder(8, 0, 3, 0)
        }
        panel.add(label("工具 · $name", color("Label.disabledForeground", Color(0xA4, 0xAA, 0xB3))), BorderLayout.NORTH)
        toolOutput = textArea(color("Label.disabledForeground", Color(0xA4, 0xAA, 0xB3))).also {
            it.text = args?.toString().orEmpty()
            it.font = Font(Font.MONOSPACED, Font.PLAIN, 11)
        }
        panel.add(toolOutput, BorderLayout.CENTER)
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

    fun appendError(message: String) = appendBlock("错误", message, Color(0xE5, 0x7B, 0x7B))

    fun loadMessages(messages: List<JsonObject>) {
        clear()
        messages.forEach { message ->
            when (message.string("role")) {
                "user" -> appendUser(contentText(message))
                "assistant" -> appendBlock("Pi", contentText(message), color("TextField.foreground", Color.WHITE))
                "toolResult" -> appendBlock("工具结果", contentText(message), color("Label.disabledForeground", Color(0xA4, 0xAA, 0xB3)))
            }
        }
    }

    private fun appendBlock(title: String, text: String, foreground: Color) {
        add(label(title, foreground))
        add(textArea(foreground).also { it.text = text })
        finishBlock()
    }

    private fun textArea(foreground: Color) = JTextArea().apply {
        isEditable = false
        isOpaque = false
        lineWrap = true
        wrapStyleWord = true
        this.foreground = foreground
        font = UIManager.getFont("TextArea.font")?.deriveFont(13f) ?: Font(Font.SANS_SERIF, Font.PLAIN, 13)
        border = BorderFactory.createEmptyBorder(2, 0, 8, 0)
        alignmentX = LEFT_ALIGNMENT
        maximumSize = Dimension(Int.MAX_VALUE, Int.MAX_VALUE)
    }

    private fun label(text: String, foreground: Color) = JLabel(text).apply {
        this.foreground = foreground
        font = font.deriveFont(Font.BOLD, 11f)
        alignmentX = LEFT_ALIGNMENT
    }

    private fun finishBlock() {
        revalidate()
        repaint()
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

