package com.pi.desktop.review

import com.google.gson.JsonObject
import com.intellij.openapi.Disposable
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.project.Project
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList

class PiReviewProjectService(private val project: Project) : Disposable {
    private val listeners = CopyOnWriteArrayList<(JsonObject) -> Unit>()
    private val client = PiRpcClient(
        project,
        onEvent = { event -> listeners.forEach { it(event) } },
        onFailure = { message -> notifyFailure(message) },
    )
    private var panel: PiReviewPanel? = null
    private var pendingSelection: SelectionRequest? = null

    fun attach(value: PiReviewPanel) {
        panel = value
        pendingSelection?.let { request ->
            pendingSelection = null
            value.askSelection(request.editor, request.prompt, request.submitImmediately)
        }
    }

    fun subscribe(listener: (JsonObject) -> Unit): () -> Unit {
        listeners += listener
        return { listeners -= listener }
    }

    fun start() = client.start()

    fun request(type: String, fields: JsonObject = JsonObject()): CompletableFuture<JsonObject> =
        client.request(type, fields)

    fun submit(message: String, streamingBehavior: String? = null): CompletableFuture<JsonObject> =
        client.start().thenCompose {
            request("prompt", JsonObject().apply {
                addProperty("message", message)
                streamingBehavior?.let { addProperty("streamingBehavior", it) }
            })
        }

    fun stop(): CompletableFuture<JsonObject> = request("abort")

    fun restart() = client.stop()

    fun newSession(): CompletableFuture<JsonObject> = request("new_session")

    fun switchSession(path: String): CompletableFuture<JsonObject> = request("switch_session", JsonObject().apply {
        addProperty("sessionPath", path)
    })

    fun askSelection(editor: Editor?, prompt: String? = null, submitImmediately: Boolean = false) {        val value = panel
        if (value == null) {
            if (editor != null) pendingSelection = SelectionRequest(editor, prompt, submitImmediately)
            return
        }
        value.askSelection(editor, prompt, submitImmediately)
    }

    fun focusComposer() {
        panel?.focusComposer()
    }

    override fun dispose() {
        panel = null
        pendingSelection = null
        client.dispose()
        listeners.clear()
    }

    private fun notifyFailure(message: String) {
        listeners.forEach { listener ->
            listener(JsonObject().apply {
                addProperty("type", "pi_error")
                addProperty("message", message)
            })
        }
    }

    private data class SelectionRequest(
        val editor: Editor,
        val prompt: String?,
        val submitImmediately: Boolean,
    )
}
