package com.pi.desktop.review

import com.intellij.openapi.editor.Editor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.project.Project
import java.nio.file.Path

internal data class EditorContext(
    val filePath: Path,
    val relativePath: String,
    val language: String,
    val startLine: Int,
    val endLine: Int,
    val code: String?,
)

internal object PiContextReader {
    fun read(project: Project, editor: Editor): EditorContext? {
        val file = FileDocumentManager.getInstance().getFile(editor.document) ?: return null
        val root = project.basePath?.let(Path::of) ?: return null
        val path = Path.of(file.path)
        val relative = runCatching { root.relativize(path).toString() }.getOrElse { file.name }
        val selection = editor.selectionModel
        val startOffset = selection.selectionStart
        val endOffset = selection.selectionEnd
        val startLine = editor.document.getLineNumber(startOffset) + 1
        val endLine = editor.document.getLineNumber(endOffset) + 1
        val language = file.extension ?: "text"
        return EditorContext(
            filePath = path,
            relativePath = relative,
            language = language,
            startLine = startLine,
            endLine = endLine,
            code = selection.selectedText?.takeIf { it.isNotBlank() },
        )
    }
}

internal object PiPromptBuilder {
    fun build(prompt: String, context: EditorContext?): String {
        if (context == null) return prompt
        val question = prompt.ifBlank { "请处理当前代码上下文" }
        if (context.code == null) return "$question\n\n当前 IDE 上下文：\n文件：${context.relativePath}"
        val location = "${context.relativePath}:${context.startLine}-${context.endLine}"
        return buildString {
            append(question)
            append("\n\n当前 IDE 上下文：")
            append("\n文件：").append(location)
            append("\n语言：").append(context.language)
            append("\n选区代码：\n```").append(context.code)
            append("\n```")
        }
    }
}

