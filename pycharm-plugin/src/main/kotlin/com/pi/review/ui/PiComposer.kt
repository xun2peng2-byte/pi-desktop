package com.pi.review.ui

import com.intellij.icons.AllIcons
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.components.JBTextArea
import com.intellij.util.ui.JBUI
import com.intellij.util.ui.UIUtil
import java.awt.BasicStroke
import java.awt.BorderLayout
import java.awt.Color
import java.awt.Cursor
import java.awt.Dimension
import java.awt.Graphics
import java.awt.Graphics2D
import java.awt.RenderingHints
import java.awt.event.ActionEvent
import java.awt.event.FocusAdapter
import java.awt.event.FocusEvent
import java.awt.event.MouseAdapter
import java.awt.event.MouseEvent
import javax.swing.AbstractAction
import javax.swing.BorderFactory
import javax.swing.JButton
import javax.swing.JComponent
import javax.swing.JPanel
import javax.swing.KeyStroke
import javax.swing.event.DocumentEvent
import javax.swing.event.DocumentListener

/**
 * 输入区：一个会自己长高的圆角输入框 + 上下文标签。
 *
 * 「发送/停止」是输入框右下角内嵌的一枚小圆钮：有内容时是强调色的向上箭头，
 * 空的时候变灰，回答期间换成停止方块——和主流聊天界面一个习惯。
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
        border = JBUI.Borders.empty(7, 9, 7, 4)
        emptyText.text = "问点什么…（Enter 发送，Shift+Enter 换行）"
    }

    private val contextLabel = JBLabel().apply {
        font = JBUI.Fonts.smallFont()
        foreground = UIUtil.getContextHelpForeground()
        border = JBUI.Borders.emptyLeft(2)
    }

    private val attachButton = flatButton(AllIcons.General.Add, "附加当前文件或选区作为上下文") { onAttachContext() }
    private val clearButton = flatButton(AllIcons.Actions.Close, "移除上下文") { onClearContext() }
    private val sendButton = SendButton()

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
        // 按钮贴在右下角，随输入框长高一直待在底部
        add(
            JPanel(BorderLayout()).apply {
                isOpaque = false
                border = JBUI.Borders.empty(0, 2, 6, 6)
                add(sendButton, BorderLayout.SOUTH)
            },
            BorderLayout.EAST,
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

        add(contextRow, BorderLayout.NORTH)
        add(frame, BorderLayout.CENTER)

        wireKeys()
        input.document.addDocumentListener(object : DocumentListener {
            override fun insertUpdate(event: DocumentEvent) = onTextChanged()
            override fun removeUpdate(event: DocumentEvent) = onTextChanged()
            override fun changedUpdate(event: DocumentEvent) = onTextChanged()
        })
        input.addFocusListener(object : FocusAdapter() {
            override fun focusGained(event: FocusEvent) = frame.repaint()
            override fun focusLost(event: FocusEvent) = frame.repaint()
        })
        setContext(null)
        sendButton.refresh()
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
        sendButton.refresh()
    }

    private fun onTextChanged() {
        resize()
        sendButton.refresh()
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

    /**
     * 内嵌的圆形发送钮，全部自己画：圆底 + 向上箭头，回答期间换成停止方块。
     * 不用 JButton 是因为各主题下它的圆角/边框/按压态都不受控，画出来才能保证一致。
     */
    private inner class SendButton : JComponent() {
        private var hover = false
        private var pressed = false

        init {
            isFocusable = false
            isOpaque = false
            cursor = Cursor.getPredefinedCursor(Cursor.HAND_CURSOR)
            val size = JBUI.scale(SIZE)
            preferredSize = Dimension(size, size)
            minimumSize = preferredSize
            maximumSize = preferredSize
            addMouseListener(object : MouseAdapter() {
                override fun mouseEntered(event: MouseEvent) { hover = true; repaint() }
                override fun mouseExited(event: MouseEvent) { hover = false; pressed = false; repaint() }
                override fun mousePressed(event: MouseEvent) { pressed = true; repaint() }
                override fun mouseReleased(event: MouseEvent) {
                    val fireNow = pressed && contains(event.point)
                    pressed = false
                    repaint()
                    if (fireNow && isEnabledNow()) fire()
                }
            })
        }

        private fun isEnabledNow(): Boolean = streaming || input.text.isNotBlank()

        fun refresh() {
            toolTipText = if (streaming) "中止本次回答" else "发送（Enter）"
            repaint()
        }

        override fun paintComponent(g: Graphics) {
            val g2 = g.create() as Graphics2D
            try {
                g2.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
                g2.setRenderingHint(RenderingHints.KEY_STROKE_CONTROL, RenderingHints.VALUE_STROKE_PURE)
                val d = minOf(width, height)
                val x = (width - d) / 2
                val y = (height - d) / 2
                val active = isEnabledNow()

                val base: Color = when {
                    !active -> mix(UIUtil.getLabelForeground(), UIUtil.getTextFieldBackground(), 0.22)
                    streaming -> mix(UIUtil.getLabelForeground(), UIUtil.getTextFieldBackground(), 0.75)
                    else -> JBUI.CurrentTheme.Focus.focusColor()
                }
                val fill = when {
                    !active -> base
                    pressed -> base.darker()
                    hover -> base.brighter()
                    else -> base
                }
                g2.color = fill
                g2.fillOval(x, y, d, d)

                val ink: Color = if (active) Color.WHITE else UIUtil.getTextFieldBackground()
                g2.color = ink
                if (streaming) {
                    val side = (d * 0.36).toInt().coerceAtLeast(6)
                    val corner = JBUI.scale(2)
                    g2.fillRoundRect(x + (d - side) / 2, y + (d - side) / 2, side, side, corner, corner)
                } else {
                    val stroke = maxOf(1.6f, d * 0.085f)
                    g2.stroke = BasicStroke(stroke, BasicStroke.CAP_ROUND, BasicStroke.JOIN_ROUND)
                    val cx = x + d / 2.0
                    val top = y + d * 0.28
                    val bottom = y + d * 0.72
                    val head = d * 0.20
                    val line = java.awt.geom.Path2D.Double()
                    line.moveTo(cx, bottom)
                    line.lineTo(cx, top)
                    line.moveTo(cx - head, top + head)
                    line.lineTo(cx, top)
                    line.lineTo(cx + head, top + head)
                    g2.draw(line)
                }
            } finally {
                g2.dispose()
            }
        }

        private fun mix(front: Color, back: Color, ratio: Double): Color = Color(
            (front.red * ratio + back.red * (1 - ratio)).toInt().coerceIn(0, 255),
            (front.green * ratio + back.green * (1 - ratio)).toInt().coerceIn(0, 255),
            (front.blue * ratio + back.blue * (1 - ratio)).toInt().coerceIn(0, 255),
        )
    }

    private companion object {
        const val MIN_ROWS = 3
        const val MAX_ROWS = 12
        /** 按钮直径（未缩放的逻辑像素）。 */
        const val SIZE = 24
    }
}
