package com.pi.desktop.review

import com.intellij.icons.AllIcons
import com.intellij.openapi.Disposable
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.event.CaretEvent
import com.intellij.openapi.editor.event.CaretListener
import com.intellij.openapi.editor.event.SelectionEvent
import com.intellij.openapi.editor.event.SelectionListener
import com.intellij.openapi.ui.popup.JBPopup
import com.intellij.openapi.ui.popup.JBPopupFactory
import com.intellij.ui.components.JBLabel
import java.awt.BorderLayout
import java.awt.Color
import java.awt.Dimension
import java.awt.FlowLayout
import java.awt.Font
import java.awt.Insets
import java.awt.Point
import javax.swing.BorderFactory
import javax.swing.JButton
import javax.swing.JPanel
import javax.swing.SwingUtilities
import javax.swing.Timer
import javax.swing.UIManager

private const val POPUP_DELAY_MS = 140
private const val POPUP_WIDTH = 320
private const val POPUP_HEIGHT = 42
private const val POPUP_OFFSET_Y = 6

private data class QuickAction(
    val label: String,
    val prompt: String,
    val icon: javax.swing.Icon,
    val submitImmediately: Boolean,
)

class SelectionQuickActions(
    private val project: com.intellij.openapi.project.Project,
    private val onPrompt: (Editor, String, Boolean) -> Unit,
) : Disposable {
    private val popupActions = listOf(
        QuickAction("解释", "解释这段代码，并说明它在当前文件中的作用", AllIcons.Actions.Help, true),
        QuickAction("查错", "检查这段代码的潜在问题、边界情况和风险", AllIcons.Actions.IntentionBulb, true),
        QuickAction("重构", "给这段代码提出清晰、可执行的重构方案", AllIcons.Actions.RefactoringBulb, true),
        QuickAction("提问", "围绕这段代码回答我的问题：", AllIcons.General.QuestionDialog, false),
    )
    private var popup: JBPopup? = null
    private var pendingEditor: Editor? = null
    private var timer: Timer? = null

    init {
        EditorFactory.getInstance().eventMulticaster.addCaretListener(object : CaretListener {
            override fun caretPositionChanged(event: CaretEvent) = schedule(event.editor)
        }, this)
        EditorFactory.getInstance().eventMulticaster.addSelectionListener(object : SelectionListener {
            override fun selectionChanged(event: SelectionEvent) = schedule(event.editor)
        }, this)
    }

    private fun schedule(editor: Editor) {
        if (!belongsToProject(editor)) return
        pendingEditor = editor
        timer?.stop()
        timer = Timer(POPUP_DELAY_MS) { showPendingSelection() }.apply {
            isRepeats = false
            start()
        }
    }

    private fun showPendingSelection() {
        val editor = pendingEditor ?: return
        if (!editor.selectionModel.hasSelection()) {
            popup?.cancel()
            popup = null
            return
        }
        showPopup(editor)
    }

    private fun showPopup(editor: Editor) {
        popup?.cancel()
        val content = JPanel(BorderLayout()).apply {
            isOpaque = true
            background = uiColor("Panel.background", Color(0x24, 0x27, 0x2C))
            border = BorderFactory.createCompoundBorder(
                BorderFactory.createLineBorder(uiColor("Component.border", Color(0x3A, 0x3D, 0x43))),
                BorderFactory.createEmptyBorder(4, 5, 4, 5),
            )
            add(JBLabel("PI").apply {
                foreground = uiColor("ProgressBar.foreground", Color(0x3D, 0xC9, 0x6E))
                font = font.deriveFont(Font.BOLD, 11f)
                border = BorderFactory.createEmptyBorder(0, 3, 0, 6)
            }, BorderLayout.WEST)
            add(JPanel(FlowLayout(FlowLayout.LEFT, 2, 0)).apply {
                isOpaque = false
                popupActions.forEach { action ->
                    add(QuickActionButton(action) {
                        popup?.cancel()
                        popup = null
                        onPrompt(editor, action.prompt, action.submitImmediately)
                    })
                }
            }, BorderLayout.CENTER)
            preferredSize = Dimension(POPUP_WIDTH, POPUP_HEIGHT)
        }
        popup = JBPopupFactory.getInstance()
            .createComponentPopupBuilder(content, content)
            .setRequestFocus(false)
            .setFocusable(false)
            .setCancelOnClickOutside(true)
            .setCancelOnOtherWindowOpen(true)
            .setShowBorder(false)
            .setShowShadow(true)
            .createPopup()
        popup?.showInScreenCoordinates(editor.component, SwingUtilities.convertPoint(editor.component, popupLocation(editor), null))
    }

    private fun popupLocation(editor: Editor): Point {
        val end = editor.selectionModel.selectionEnd
        val visual = editor.offsetToVisualPosition(end)
        val point = editor.visualPositionToXY(visual)
        val maxX = (editor.component.width - POPUP_WIDTH - POPUP_OFFSET_Y).coerceAtLeast(POPUP_OFFSET_Y)
        point.x = (point.x - POPUP_WIDTH / 2).coerceIn(POPUP_OFFSET_Y, maxX)
        point.y += editor.lineHeight + POPUP_OFFSET_Y
        if (point.y + POPUP_HEIGHT > editor.component.height) {
            point.y = (point.y - editor.lineHeight - POPUP_HEIGHT - POPUP_OFFSET_Y).coerceAtLeast(POPUP_OFFSET_Y)
        }
        return point
    }

    private fun belongsToProject(editor: Editor): Boolean = EditorFactory.getInstance()
        .getEditors(editor.document, project)
        .any { it === editor }

    override fun dispose() {
        timer?.stop()
        popup?.cancel()
        timer = null
        popup = null
        pendingEditor = null
    }
}

private class QuickActionButton(
    action: QuickAction,
    onClick: () -> Unit,
) : JButton(action.label) {
    init {
        icon = action.icon
        isContentAreaFilled = false
        isBorderPainted = false
        isFocusPainted = false
        isOpaque = false
        horizontalAlignment = CENTER
        font = font.deriveFont(Font.PLAIN, 11f)
        foreground = uiColor("Button.foreground", Color(0xD8, 0xDC, 0xE4))
        margin = Insets(0, 7, 0, 7)
        preferredSize = Dimension(66, 30)
        toolTipText = action.prompt
        addActionListener { onClick() }
    }

    override fun paintComponent(graphics: java.awt.Graphics) {
        val canvas = graphics.create() as java.awt.Graphics2D
        canvas.color = if (model.isRollover) {
            uiColor("List.selectionBackground", Color(0x2B, 0x35, 0x45))
        } else {
            Color(0, 0, 0, 0)
        }
        canvas.fillRoundRect(0, 0, width - 1, height - 1, 6, 6)
        super.paintComponent(canvas)
        canvas.dispose()
    }
}

private fun uiColor(key: String, fallback: Color): Color = UIManager.getColor(key) ?: fallback
