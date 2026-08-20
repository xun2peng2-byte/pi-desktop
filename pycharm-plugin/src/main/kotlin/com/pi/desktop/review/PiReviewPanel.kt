package com.pi.desktop.review

import com.google.gson.JsonObject
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.LocalFileSystem
import java.awt.BorderLayout
import java.awt.Dimension
import javax.swing.JButton
import javax.swing.JLabel
import javax.swing.JPanel
import javax.swing.JScrollPane
import javax.swing.JTextArea
import javax.swing.JTextField
import javax.swing.SwingUtilities

class PiReviewPanel(private val project: Project) : JPanel(BorderLayout(8, 8)), com.intellij.openapi.Disposable {
    private companion object {
        const val MAX_OUTPUT_CHARS = 200_000
    }

    private val output = JTextArea()
    private val prompt = JTextField("解释选中的代码，并指出潜在问题")
    private val status = JLabel("正在连接 PI Desktop…")
    @Volatile private var activeRequestId: String? = null
    @Volatile private var requestInFlight = false
    private val deltaLock = Any()
    private val pendingDelta = StringBuilder()
    private var deltaFlushScheduled = false
    private val client = IdeBridgeClient(project.basePath ?: "") { event -> handleEvent(event) }

    init {
        border = javax.swing.BorderFactory.createEmptyBorder(8, 8, 8, 8)
        output.isEditable = false
        output.lineWrap = true
        output.wrapStyleWord = true
        val ask = JButton("Ask PI")
        ask.addActionListener { askSelection(null) }
        val stop = JButton("停止")
        stop.addActionListener { activeRequestId?.let(client::cancel) }
        val buttons = JPanel(java.awt.FlowLayout(java.awt.FlowLayout.RIGHT, 6, 0)).apply {
            add(stop)
            add(ask)
        }
        val controls = JPanel(BorderLayout(8, 0)).apply {
            add(prompt, BorderLayout.CENTER)
            add(buttons, BorderLayout.EAST)
        }
        add(status, BorderLayout.NORTH)
        add(JScrollPane(output).apply { preferredSize = Dimension(320, 420) }, BorderLayout.CENTER)
        add(controls, BorderLayout.SOUTH)
        client.start()
    }

    fun askSelection(editor: Editor?) {
        if (requestInFlight || activeRequestId != null) {
            status.text = "请先停止当前审查"
            return
        }
        val current = editor ?: com.intellij.openapi.fileEditor.FileEditorManager.getInstance(project).selectedTextEditor
        if (current == null) {
            append("请先打开一个文件。\n")
            return
        }
        val file = FileDocumentManager.getInstance().getFile(current.document)
        val root = project.basePath
        if (file == null || root == null) {
            append("无法确定当前项目文件。\n")
            return
        }
        val selection = current.selectionModel
        val hasSelection = selection.hasSelection()
        val startOffset = if (hasSelection) selection.selectionStart else 0
        val endOffset = if (hasSelection) selection.selectionEnd else current.document.textLength
        val startLine = current.document.getLineNumber(startOffset)
        val endLine = if (hasSelection) current.document.getLineNumber(endOffset) else current.document.lineCount - 1
        val startColumn = startOffset - current.document.getLineStartOffset(startLine) + 1
        val endColumn = endOffset - current.document.getLineStartOffset(endLine) + 1
        val code = if (hasSelection) selection.selectedText.orEmpty() else current.document.text
        requestInFlight = true
        client.submit(
            ReviewPayload(
                root,
                file.path,
                SelectionRange(startLine + 1, endLine + 1, startColumn, endColumn),
                code,
                file.fileType.name,
                prompt.text,
            )
        )
        append("\n> ${prompt.text}\n")
        status.text = "正在审查…"
    }

    override fun dispose() = client.dispose()

    private fun handleEvent(event: JsonObject) {
        val type = event.get("type")?.asString
        if ((type == "review.accepted" || type == "review.submitted") && event.has("requestId")) {
            activeRequestId = event.get("requestId")?.asString
        }
        if (type == "review.delta" && matches(event)) {
            event.get("delta")?.asString?.takeIf { it.isNotEmpty() }?.let(::queueDelta)
            return
        }
        SwingUtilities.invokeLater {
            when (event.get("type")?.asString) {
                "bridge.ready" -> status.text = "PI Desktop 已连接"
                "review.submitted" -> {
                    requestInFlight = false
                    activeRequestId = event.get("requestId")?.asString
                    status.text = "正在排队…"
                }
                "review.accepted" -> {
                    requestInFlight = false
                    activeRequestId = event.get("requestId")?.asString
                    status.text = "正在审查…"
                }
                "review.started" -> if (matches(event)) status.text = "正在审查…"
                "review.change" -> if (matches(event)) appendChanges(event)
                "review.completed" -> if (matches(event)) { requestInFlight = false; activeRequestId = null; append("\n"); status.text = "审查完成" }
                "review.cancelled" -> if (matches(event)) { requestInFlight = false; activeRequestId = null; status.text = "已停止" }
                "review.error" -> if (matches(event)) { requestInFlight = false; activeRequestId = null; append("\n错误：${event.get("error")?.asString}\n"); status.text = "连接失败" }
                "bridge.error" -> { requestInFlight = false; append("\n错误：${event.get("error")?.asString}\n"); status.text = "连接失败" }
                "navigation.open" -> navigate(event)
            }
        }
    }

    private fun queueDelta(text: String) {
        synchronized(deltaLock) {
            pendingDelta.append(text)
            if (pendingDelta.length > MAX_OUTPUT_CHARS) {
                pendingDelta.delete(0, pendingDelta.length - MAX_OUTPUT_CHARS)
            }
            if (deltaFlushScheduled) return
            deltaFlushScheduled = true
        }
        SwingUtilities.invokeLater { flushDelta() }
    }

    private fun flushDelta() {
        val text = synchronized(deltaLock) {
            val value = pendingDelta.toString()
            pendingDelta.setLength(0)
            deltaFlushScheduled = false
            value
        }
        if (text.isNotEmpty()) append(text)
    }

    private fun matches(event: JsonObject): Boolean {
        val requestId = event.get("requestId")?.asString ?: return true
        return activeRequestId == requestId
    }

    private fun appendChanges(event: JsonObject) {
        event.getAsJsonArray("files")?.forEach { file ->
            val item = file.asJsonObject
            append("\n修改：${item.get("path")?.asString} +${item.get("add")?.asInt ?: 0} -${item.get("del")?.asInt ?: 0}\n")
        }
    }

    private fun navigate(event: JsonObject) {
        val path = event.get("filePath")?.asString ?: return
        val file = LocalFileSystem.getInstance().findFileByPath(path) ?: return
        OpenFileDescriptor(project, file, (event.get("line")?.asInt ?: 1) - 1, (event.get("column")?.asInt ?: 1) - 1).navigate(true)
        event.get("ackId")?.asString?.let(client::acknowledge)
    }

    private fun append(text: String) {
        output.append(text)
        val overflow = output.document.length - MAX_OUTPUT_CHARS
        if (overflow > 0) output.replaceRange("", 0, overflow)
        output.caretPosition = output.document.length
    }
}
