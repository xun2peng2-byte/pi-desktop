package com.pi.desktop.review

import com.intellij.openapi.Disposable
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.wm.ToolWindowManager

class PiReviewProjectService(private val project: Project) : Disposable {
    private var panel: PiReviewPanel? = null
    private var pendingSelection: SelectionRequest? = null
    private val quickActions = SelectionQuickActions(project) { editor, prompt, submitImmediately ->
        ToolWindowManager.getInstance(project).getToolWindow("PI Review")?.show {
            askSelection(editor, prompt, submitImmediately)
        }
    }

    init {
        Disposer.register(this, quickActions)
    }

    fun attach(value: PiReviewPanel) {
        panel = value
        Disposer.register(this, value)
        pendingSelection?.let { request ->
            pendingSelection = null
            value.askSelection(request.editor, request.prompt, request.submitImmediately)
        }
    }

    fun askSelection(editor: Editor?, prompt: String? = null, submitImmediately: Boolean = false) {
        val value = panel
        if (value == null) {
            if (editor != null) pendingSelection = SelectionRequest(editor, prompt, submitImmediately)
            return
        }
        value.askSelection(editor, prompt, submitImmediately)
    }

    override fun dispose() {
        panel = null
        pendingSelection = null
    }

    private data class SelectionRequest(
        val editor: Editor,
        val prompt: String?,
        val submitImmediately: Boolean,
    )
}
