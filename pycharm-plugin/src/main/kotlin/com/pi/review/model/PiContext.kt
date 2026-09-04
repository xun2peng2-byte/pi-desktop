package com.pi.review.model

import com.intellij.openapi.editor.Editor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.project.Project
import java.nio.file.Path

internal data class PiEditorContext(
    val relativePath: String,
    val absolutePath: String,
    val language: String,
    val startLine: Int,
    val endLine: Int,
    val selection: String?,
) {
    val hasSelection: Boolean get() = selection != null
    val location: String get() = if (hasSelection) "$relativePath:$startLine-$endLine" else "$relativePath:$startLine"
}

internal object PiContext {

    /** 读当前编辑器的文件和选区；没有打开文件返回 null。 */
    fun read(project: Project, editor: Editor?): PiEditorContext? {
        val source = editor ?: FileEditorManager.getInstance(project).selectedTextEditor ?: return null
        val file = FileDocumentManager.getInstance().getFile(source.document) ?: return null
        val absolute = Path.of(file.path)
        val relative = project.basePath?.let { base ->
            runCatching { Path.of(base).relativize(absolute).toString() }.getOrNull()
        } ?: file.name
        val selection = source.selectionModel
        val document = source.document
        val start = document.getLineNumber(selection.selectionStart) + 1
        val end = document.getLineNumber(selection.selectionEnd) + 1
        return PiEditorContext(
            relativePath = relative.ifBlank { file.name },
            absolutePath = absolute.toString(),
            language = file.extension ?: "text",
            startLine = start,
            endLine = end,
            selection = selection.selectedText?.takeIf { it.isNotBlank() },
        )
    }
}
