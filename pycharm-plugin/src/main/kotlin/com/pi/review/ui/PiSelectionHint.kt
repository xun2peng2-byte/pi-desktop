package com.pi.review.ui

import com.intellij.ide.DataManager
import com.intellij.icons.AllIcons
import com.intellij.openapi.actionSystem.ActionGroup
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.EditorKind
import com.intellij.openapi.editor.event.DocumentEvent
import com.intellij.openapi.editor.event.DocumentListener
import com.intellij.openapi.editor.event.EditorFactoryEvent
import com.intellij.openapi.editor.event.EditorFactoryListener
import com.intellij.openapi.editor.event.SelectionEvent
import com.intellij.openapi.editor.event.SelectionListener
import com.intellij.openapi.editor.event.VisibleAreaEvent
import com.intellij.openapi.editor.event.VisibleAreaListener
import com.intellij.openapi.ui.popup.JBPopupFactory
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.util.IconLoader
import com.intellij.openapi.util.Key
import com.intellij.util.Alarm
import com.intellij.util.ui.JBUI
import com.intellij.util.ui.UIUtil
import com.pi.review.model.PiEditorContext
import com.pi.review.model.PiPrompts
import com.pi.review.service.PiSettings
import java.awt.Color
import java.awt.Cursor
import java.awt.Dimension
import java.awt.FlowLayout
import java.awt.Graphics
import java.awt.Graphics2D
import java.awt.RenderingHints
import java.awt.event.MouseAdapter
import java.awt.event.MouseEvent
import javax.swing.Icon
import javax.swing.JComponent
import javax.swing.JPanel

/**
 * 选中一段代码后，在选区最后一行的行尾浮出一枚小胶囊：
 * 「π 解释 | 审查 | ⌄」——点一下就进侧栏干活，和 Copilot 那种选区提示一个用法。
 *
 * 实现上是把组件直接挂到编辑器的 contentComponent 上（和内联组件同一套路），
 * 坐标随文档走，滚动时不用自己追。拖选时先等选区稳定 200ms 再出现，避免闪。
 */
internal class PiSelectionHint private constructor(private val editor: Editor) {

    private val disposable = Disposer.newDisposable("pi-selection-hint")
    private val alarm = Alarm(Alarm.ThreadToUse.SWING_THREAD, disposable)
    private val pill = Pill()

    init {
        editor.selectionModel.addSelectionListener(object : SelectionListener {
            override fun selectionChanged(e: SelectionEvent) = schedule()
        }, disposable)
        editor.document.addDocumentListener(object : DocumentListener {
            override fun documentChanged(event: DocumentEvent) = hide()
        }, disposable)
        editor.scrollingModel.addVisibleAreaListener(object : VisibleAreaListener {
            override fun visibleAreaChanged(e: VisibleAreaEvent) {
                // 只有横向滚动会让「贴右边缘」的夹取失效，重新摆一次即可
                if (pill.isVisible && e.oldRectangle?.x != e.newRectangle.x) place()
            }
        }, disposable)
    }

    private fun schedule() {
        alarm.cancelAllRequests()
        if (editor.isDisposed || !PiSettings.get().state.showSelectionHint) {
            hide()
            return
        }
        val selected = editor.selectionModel.selectedText
        if (selected.isNullOrBlank()) {
            hide()
            return
        }
        // 拖选过程中选区一直在变，等手停下来再出现
        if (pill.isVisible) pill.isVisible = false
        alarm.addRequest({ place() }, SHOW_DELAY_MS)
    }

    private fun place() {
        if (editor.isDisposed) return
        val model = editor.selectionModel
        if (!model.hasSelection() || model.selectedText.isNullOrBlank()) {
            hide()
            return
        }
        val document = editor.document
        val start = model.selectionStart
        val end = model.selectionEnd
        val endLine = document.getLineNumber(end)
        // 整行拖选常常「多选到下一行行首」，这时锚定到真正有内容的上一行
        val anchorLine = if (end > start && document.getLineStartOffset(endLine) == end) endLine - 1 else endLine
        val lineEnd = document.getLineEndOffset(anchorLine.coerceAtLeast(0))

        val anchor = editor.offsetToXY(maxOf(lineEnd, if (anchorLine == endLine) end else lineEnd))
        val size = pill.preferredSize
        val visible = editor.scrollingModel.visibleArea
        val gap = JBUI.scale(12)
        var x = anchor.x + gap
        val maxX = visible.x + visible.width - size.width - JBUI.scale(8)
        if (x > maxX) x = maxX.coerceAtLeast(visible.x + JBUI.scale(8))
        val y = anchor.y + (editor.lineHeight - size.height) / 2

        val content = editor.contentComponent
        if (pill.parent !== content) {
            pill.parent?.remove(pill)
            content.add(pill)
        }
        content.setComponentZOrder(pill, 0)
        pill.setBounds(x, y, size.width, size.height)
        pill.isVisible = true
        content.repaint(x, y, size.width, size.height)
    }

    private fun hide() {
        alarm.cancelAllRequests()
        if (!pill.isVisible) return
        val bounds = pill.bounds
        pill.isVisible = false
        pill.parent?.repaint(bounds.x, bounds.y, bounds.width, bounds.height)
    }

    private fun dispose() {
        hide()
        pill.parent?.remove(pill)
        Disposer.dispose(disposable)
    }

    // --- 动作 -------------------------------------------------------------

    private fun run(prompt: (PiEditorContext) -> String) {
        val project = editor.project ?: return
        hide()
        PiToolWindow.show(project) { panel -> panel.runWithContext(editor, prompt, submitNow = true) }
    }

    private fun showMenu(anchor: JComponent) {
        val group = ActionManager.getInstance().getAction(MENU_GROUP_ID) as? ActionGroup ?: return
        val context = DataManager.getInstance().getDataContext(editor.contentComponent)
        JBPopupFactory.getInstance()
            .createActionGroupPopup(null, group, context, JBPopupFactory.ActionSelectionAid.SPEEDSEARCH, true)
            .showUnderneathOf(anchor)
    }

    // --- 外观 -------------------------------------------------------------

    /** 圆角胶囊，里面是几个平铺的分段按钮。 */
    private inner class Pill : JPanel(FlowLayout(FlowLayout.LEFT, 0, 0)) {
        init {
            isOpaque = false
            isFocusable = false
            isVisible = false
            border = JBUI.Borders.empty(2, 3)
            add(Segment(PI_ICON, "解释", "让 Pi 解释选中的代码") { run(PiPrompts::explain) })
            add(Divider())
            add(Segment(null, "审查", "按严重级别列出这段代码的问题") { run(PiPrompts::reviewSelection) })
            add(Divider())
            add(Segment(AllIcons.General.ChevronDown, null, "更多：追踪调用、分析堆栈、自己提问…") { showMenu(this) })
            // 胶囊自己吃掉点击，免得穿透到编辑器把选区点没了
            addMouseListener(object : MouseAdapter() {})
        }

        override fun paintComponent(g: Graphics) {
            val g2 = g.create() as Graphics2D
            try {
                g2.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
                val arc = height
                g2.color = shadowColor()
                g2.fillRoundRect(0, 1, width, height - 1, arc, arc)
                g2.color = UIUtil.getPanelBackground()
                g2.fillRoundRect(0, 0, width - 1, height - 2, arc, arc)
                g2.color = JBUI.CurrentTheme.CustomFrameDecorations.separatorForeground()
                g2.drawRoundRect(0, 0, width - 1, height - 2, arc, arc)
            } finally {
                g2.dispose()
            }
        }

        private fun shadowColor(): Color {
            val fg = UIUtil.getLabelForeground()
            return Color(fg.red, fg.green, fg.blue, 40)
        }
    }

    private class Divider : JComponent() {
        init {
            isOpaque = false
            preferredSize = Dimension(JBUI.scale(1), JBUI.scale(14))
        }

        override fun paintComponent(g: Graphics) {
            g.color = JBUI.CurrentTheme.CustomFrameDecorations.separatorForeground()
            g.fillRect(0, (height - JBUI.scale(12)) / 2, width, JBUI.scale(12))
        }
    }

    /** 一个分段：图标和/或文字，悬停时有底色，不抢焦点。 */
    private class Segment(
        private val icon: Icon?,
        private val label: String?,
        tip: String,
        private val onClick: () -> Unit,
    ) : JComponent() {
        private var hover = false

        init {
            isOpaque = false
            isFocusable = false
            toolTipText = tip
            font = JBUI.Fonts.label(11f)
            cursor = Cursor.getPredefinedCursor(Cursor.HAND_CURSOR)
            val textWidth = label?.let { getFontMetrics(font).stringWidth(it) } ?: 0
            val iconWidth = icon?.iconWidth ?: 0
            val padding = JBUI.scale(if (label == null) 4 else 7)
            val inner = if (icon != null && label != null) JBUI.scale(4) else 0
            preferredSize = Dimension(padding * 2 + iconWidth + inner + textWidth, JBUI.scale(20))
            addMouseListener(object : MouseAdapter() {
                override fun mouseEntered(event: MouseEvent) { hover = true; repaint() }
                override fun mouseExited(event: MouseEvent) { hover = false; repaint() }
                override fun mouseClicked(event: MouseEvent) {
                    if (event.button == MouseEvent.BUTTON1) onClick()
                }
            })
        }

        override fun paintComponent(g: Graphics) {
            val g2 = g.create() as Graphics2D
            try {
                g2.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
                g2.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON)
                if (hover) {
                    g2.color = JBUI.CurrentTheme.ActionButton.hoverBackground()
                    val arc = JBUI.scale(6)
                    g2.fillRoundRect(0, 0, width, height, arc, arc)
                }
                val padding = JBUI.scale(if (label == null) 4 else 7)
                var x = padding
                if (icon != null) {
                    icon.paintIcon(this, g2, x, (height - icon.iconHeight) / 2)
                    x += icon.iconWidth + if (label != null) JBUI.scale(4) else 0
                }
                if (label != null) {
                    g2.font = font
                    g2.color = UIUtil.getLabelForeground()
                    val metrics = g2.fontMetrics
                    val baseline = (height - metrics.height) / 2 + metrics.ascent
                    g2.drawString(label, x, baseline)
                }
            } finally {
                g2.dispose()
            }
        }
    }

    companion object {
        private val KEY = Key.create<PiSelectionHint>("pi.selection.hint")
        private val PI_ICON: Icon = IconLoader.getIcon("/icons/pi.svg", PiSelectionHint::class.java)
        private const val MENU_GROUP_ID = "Pi.Review.EditorGroup"
        private const val SHOW_DELAY_MS = 200

        fun install(editor: Editor) {
            if (editor.getUserData(KEY) != null) return
            editor.putUserData(KEY, PiSelectionHint(editor))
        }

        fun uninstall(editor: Editor) {
            editor.getUserData(KEY)?.let {
                editor.putUserData(KEY, null)
                it.dispose()
            }
        }
    }
}

/** 给每个真正的代码编辑器装上选区提示；控制台、diff、单行框之类不装。 */
internal class PiSelectionHintInstaller : EditorFactoryListener {
    override fun editorCreated(event: EditorFactoryEvent) {
        val editor = event.editor
        if (editor.project == null || editor.isOneLineMode || editor.editorKind != EditorKind.MAIN_EDITOR) return
        PiSelectionHint.install(editor)
    }

    override fun editorReleased(event: EditorFactoryEvent) {
        PiSelectionHint.uninstall(event.editor)
    }
}
