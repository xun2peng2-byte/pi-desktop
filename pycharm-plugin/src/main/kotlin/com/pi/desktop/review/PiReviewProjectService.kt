package com.pi.desktop.review

import com.intellij.openapi.Disposable
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer

class PiReviewProjectService(private val project: Project) : Disposable {
    private var panel: PiReviewPanel? = null

    fun attach(value: PiReviewPanel) {
        panel = value
        Disposer.register(this, value)
    }

    fun askSelection(editor: Editor?) {
        panel?.askSelection(editor)
    }

    override fun dispose() {
        panel = null
    }
}
