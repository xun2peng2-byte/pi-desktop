package com.pi.review.actions

import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.project.DumbAware
import com.pi.review.model.PiPrompts
import com.pi.review.ui.PiPanel
import com.pi.review.ui.PiToolWindow

/** 所有编辑器动作都是「打开侧栏 → 带上上下文 → 干活」。 */
internal abstract class PiEditorAction(private val needsEditor: Boolean = true) : AnAction(), DumbAware {

    protected abstract fun run(panel: PiPanel, editor: Editor?)

    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(event: AnActionEvent) {
        val hasEditor = event.getData(CommonDataKeys.EDITOR) != null
        event.presentation.isEnabledAndVisible = event.project != null && (!needsEditor || hasEditor)
    }

    override fun actionPerformed(event: AnActionEvent) {
        val project = event.project ?: return
        val editor = event.getData(CommonDataKeys.EDITOR)
        PiToolWindow.show(project) { panel -> run(panel, editor) }
    }
}

/** 打开侧栏并把当前文件/选区挂上去，不自动发送——留给你补一句问题。 */
internal class PiAskAction : PiEditorAction() {
    override fun run(panel: PiPanel, editor: Editor?) {
        panel.attachContext(editor)
        panel.focusComposer()
    }
}

internal class PiFocusAction : PiEditorAction(needsEditor = false) {
    override fun run(panel: PiPanel, editor: Editor?) {
        panel.attachContext(editor)
        panel.focusComposer()
    }
}

internal class PiReviewSelectionAction : PiEditorAction() {
    override fun run(panel: PiPanel, editor: Editor?) =
        panel.runWithContext(editor, PiPrompts::reviewSelection, submitNow = true)
}

internal class PiExplainAction : PiEditorAction() {
    override fun run(panel: PiPanel, editor: Editor?) =
        panel.runWithContext(editor, PiPrompts::explain, submitNow = true)
}

internal class PiTraceAction : PiEditorAction() {
    override fun run(panel: PiPanel, editor: Editor?) =
        panel.runWithContext(editor, PiPrompts::trace, submitNow = true)
}

internal class PiStackAction : PiEditorAction() {
    override fun run(panel: PiPanel, editor: Editor?) =
        panel.runWithContext(editor, PiPrompts::analyzeStack, submitNow = true)
}

internal class PiReviewFileAction : PiEditorAction(needsEditor = false) {
    override fun run(panel: PiPanel, editor: Editor?) = panel.quickAction("file")
}

internal class PiSummarizeFileAction : PiEditorAction(needsEditor = false) {
    override fun run(panel: PiPanel, editor: Editor?) = panel.quickAction("summary")
}

internal class PiReviewChangesAction : PiEditorAction(needsEditor = false) {
    override fun run(panel: PiPanel, editor: Editor?) = panel.quickAction("changes")
}
