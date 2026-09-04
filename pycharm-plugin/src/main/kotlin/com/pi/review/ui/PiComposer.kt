package com.pi.review.ui

import com.intellij.icons.AllIcons
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.components.JBTextArea
import com.intellij.util.ui.JBUI
import com.intellij.util.ui.UIUtil
import java.awt.BorderLayout
import java.awt.Dimension
import java.awt.Graphics
import java.awt.Graphics2D
import java.awt.RenderingHints
import java.awt.event.ActionEvent
import java.awt.event.FocusAdapter
import java.awt.event.FocusEvent
import javax.swing.AbstractAction
import javax.swing.BorderFactory
import javax.swing.JButton
import javax.swing.JPanel
import javax.swing.KeyStroke
import javax.swing.event.DocumentEvent
import javax.swing.event.DocumentListener

/**
 * 输入区：一个会自己长高的圆角输入框 + 上下文标签 + 一个「发送/停止」主按钮。
 *
 * 快捷键：Enter 发送，Shift+Enter 换行，Esc 把焦点还给编辑器。
 */
internal class PiComposer(
    private val onSubmit: (String) -> Unit,
    private val onStop: () -> Unit,
    private val onAttachContext: () -> Unit,
    private val onClearContext: () -> Unit,
    private val onEscape: () -> Unit,
) : JPanel(BorderLayout(0, 6)) {

    private val input = JBTextArea().apply {
        lineWrap = true
        wrapStyleWord = true
        rows = MIN_ROWS
        isOpaque = false
        border = JBUI.Borders.empty(7, 9)
        emptyText.text = "问点什么…（Enter 发送，Shift+Enter 换行）"
    }

    private val contextLabel = JBLabel().apply {
        font = JBUI.Fonts.smallFont()
        foreground = UIUtil.getContextHelpForeground()
        border = JBUI.Borders.emptyLeft(2)
    }

    private val attachButton = flatButton(AllIcons.General.Add, "附加当前文件或选区作为上下文") { onAttachContext() }
    private val clearButton = flatButton(AllIcons.Actions.Close, "移除上下文") { onClearContext() }
    private val primary = JButton("发送").apply {
        toolTipText = "发送（Enter）"
        addActionListener { fire() }
    }

    private val frame = RoundedPanel().apply {
        layout = BorderLayout()
        add(
            JBScrollPane(input).apply {
                border = JBUI.Borders.empty()
                isOpaque = false
                viewport.isOpaque = false
                horizontalScrollBarPolicy = JBScrollPane.HORIZONTAL_SCROLLBAR_NEVER
                verticalScrollBarPolicy = JBScrollPane.VERTICAL_SCROLLBAR_AS_NEEDED
            },
            BorderLayout.CENTER,
        )
    }

    private var streaming = false

    var text: String
        get() = input.text
        set(value) {
            input.text = value
            input.caretPosition = input.document.length
        }

    init {
        border = JBUI.Borders.empty(6, 8, 8, 8)
        isOpaque = false

        val contextRow = JPanel(BorderLayout(4, 0)).apply {
            isOpaque = false
            add(attachButton, BorderLayout.WEST)
            add(contextLabel, BorderLayout.CENTER)
            add(clearButton, BorderLayout.EAST)
        }
        val actionRow = JPanel(BorderLayout()).apply {
            isOpaque = false
            border = JBUI.Borders.emptyTop(6)
            add(primary, BorderLayout.EAST)
        }

        add(contextRow, BorderLayout.NORTH)
        add(frame, BorderLayout.CENTER)
        add(actionRow, BorderLayout.SOUTH)

        wireKeys()
        input.document.addDocumentListener(object : DocumentListener {
            override fun insertUpdate(event: DocumentEvent) = resize()
            override fun removeUpdate(event: DocumentEvent) = resize()
            override fun changedUpdate(event: DocumentEvent) = resize()
        })
        input.addFocusListener(object : FocusAdapter() {
            override fun focusGained(event: FocusEvent) = frame.repaint()
            override fun focusLost(event: FocusEvent) = frame.repaint()
        })
        setContext(null)
    }

    fun focusInput() {
        input.requestFocusInWindow()
    }

    fun setContext(location: String?) {
        contextLabel.text = location ?: "未附加上下文"
        contextLabel.foreground = if (location == null) UIUtil.getContextHelpForeground() else UIUtil.getLabelForeground()
        clearButton.isVisible = location != null
    }

    fun setStreaming(value: Boolean) {
        streaming = value
        primary.text = if (value) "停止" else "发送"
        primary.toolTipText = if (value) "中止本次回答" else "发送（Enter）"
    }

    private fun fire() {
        if (streaming) {
            onStop()
            return
        }
        val value = input.text.trim()
        if (value.isEmpty()) return
        input.text = ""
        onSubmit(value)
    }

    /** 流式期间 Enter 也可以直接追加指令（steer），所以不锁输入框。 */
    private fun submitFromKeyboard() {
        val value = input.text.trim()
        if (value.isEmpty()) {
            if (streaming) onStop()
            return
        }
        input.text = ""
        onSubmit(value)
    }

    private fun wireKeys() {
        bind("ENTER", "pi.send") { submitFromKeyboard() }
        bind(if (com.pi.review.core.PiExecutable.isWindows) "control ENTER" else "meta ENTER", "pi.send2") { submitFromKeyboard() }
        bind("ESCAPE", "pi.escape") { onEscape() }
        // Shift+Enter 交给默认的换行处理，不绑
    }

    private fun bind(keys: String, name: String, action: () -> Unit) {
        val stroke = KeyStroke.getKeyStroke(keys) ?: return
        input.inputMap.put(stroke, name)
        input.actionMap.put(name, object : AbstractAction() {
            override fun actionPerformed(event: ActionEvent?) = action()
        })
    }

    private fun resize() {
        val lines = input.lineCount.coerceIn(MIN_ROWS, MAX_ROWS)
        if (input.rows == lines) return
        input.rows = lines
        revalidate()
    }

    private fun flatButton(icon: javax.swing.Icon, tip: String, action: () -> Unit) =
        JButton(icon).apply {
            toolTipText = tip
            isContentAreaFilled = false
            isBorderPainted = false
            isFocusable = false
            margin = JBUI.emptyInsets()
            preferredSize = Dimension(JBUI.scale(22), JBUI.scale(22))
            addActionListener { action() }
        }

    /** 圆角输入框；聚焦时描边换成强调色，和 IDE 自带控件观感一致。 */
    private inner class RoundedPanel : JPanel() {
        init {
            isOpaque = false
            border = BorderFactory.createEmptyBorder(1, 1, 1, 1)
        }

        override fun paintComponent(g: Graphics) {
            val g2 = g.create() as Graphics2D
            try {
                g2.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
                val arc = JBUI.scale(10)
                g2.color = UIUtil.getTextFieldBackground()
                g2.fillRoundRect(0, 0, width - 1, height - 1, arc, arc)
                g2.color = if (input.hasFocus()) JBUI.CurrentTheme.Focus.focusColor() else JBUI.CurrentTheme.CustomFrameDecorations.separatorForeground()
                g2.drawRoundRect(0, 0, width - 1, height - 1, arc, arc)
            } finally {
                g2.dispose()
            }
        }
    }

    private companion object {
        const val MIN_ROWS = 3
        const val MAX_ROWS = 12
    }
}
