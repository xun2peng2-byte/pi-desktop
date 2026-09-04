package com.pi.review.model

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.pi.review.core.arr
import com.pi.review.core.bool
import com.pi.review.core.flattenToolPayload
import com.pi.review.core.int
import com.pi.review.core.obj
import com.pi.review.core.str
import java.util.concurrent.atomic.AtomicLong

/** 面板需要跟踪的运行状态，和会话内容分开。 */
internal data class PiRuntime(
    val streaming: Boolean = false,
    val status: String = "",
    val queued: Int = 0,
)

/**
 * RPC 事件 → 视图增量指令。
 *
 * 全部在读线程上跑，只往 [PiPatchQueue] 里塞东西，不碰 Swing。
 */
internal class PiEventReducer(
    private val queue: PiPatchQueue,
    private val onRuntime: (PiRuntime) -> Unit,
    private val onSessionChanged: () -> Unit,
) {
    private val counter = AtomicLong()
    private var assistantTurn: String? = null
    private val blockIds = HashMap<Int, String>()
    private val assistantText = StringBuilder()
    private var runtime = PiRuntime()

    fun reset() {
        assistantTurn = null
        blockIds.clear()
        assistantText.setLength(0)
        queue.clear()
        queue.add(PiOps.clear())
        updateRuntime(PiRuntime())
    }

    fun accept(event: JsonObject) {
        when (event.str("type")) {
            "agent_start" -> updateRuntime(runtime.copy(streaming = true, status = "思考中…"))
            "message_start" -> onMessageStart(event)
            "message_update" -> onMessageUpdate(event)
            "message_end" -> onMessageEnd(event)
            "tool_execution_start" -> onToolStart(event)
            "tool_execution_update" -> onToolUpdate(event)
            "tool_execution_end" -> onToolEnd(event)
            "agent_settled" -> onSettled()
            "compaction_start" -> updateRuntime(runtime.copy(status = "正在压缩上下文…"))
            "compaction_end" -> updateRuntime(runtime.copy(status = "上下文已压缩"))
            "auto_retry_start" -> updateRuntime(runtime.copy(status = "请求失败，正在重试…"))
            "auto_retry_end" -> updateRuntime(runtime.copy(status = "思考中…"))
            "queue_update" -> onQueueUpdate(event)
            "session_info_changed", "model_select", "thinking_level_select" -> onSessionChanged()
            "error", "extension_error" -> onError(event)
        }
    }

    fun notice(kind: String, text: String) {
        queue.add(PiOps.notice(nextId("notice"), kind, text))
    }

    /** 把 `get_messages` 拿到的历史一次性铺进视图。 */
    fun loadHistory(messages: List<JsonObject>) {
        queue.clear()
        queue.add(PiOps.clear())
        assistantTurn = null
        blockIds.clear()
        assistantText.setLength(0)
        for (message in messages) {
            when (message.str("role")) {
                "user" -> {
                    val text = contentText(message)
                    if (text.isNotBlank()) {
                        val turn = nextId("turn")
                        queue.add(PiOps.turn(turn, "user"))
                        queue.add(PiOps.block(turn, "$turn.0", "text"))
                        queue.add(PiOps.set("$turn.0", text))
                        queue.add(PiOps.endTurn(turn))
                    }
                }
                "assistant" -> loadAssistant(message)
                "toolResult" -> loadToolResult(message)
            }
        }
    }

    private fun loadAssistant(message: JsonObject) {
        val turn = nextId("turn")
        var index = 0
        var emitted = false
        val parts = message.arr("content")?.mapNotNull { it.takeIf(JsonElement::isJsonObject)?.asJsonObject }.orEmpty()
        for (part in parts) {
            val kind = when (part.str("type")) {
                "text" -> "text"
                "thinking" -> "thinking"
                else -> continue
            }
            val text = (part.str("text") ?: part.str("thinking")).orEmpty()
            if (text.isBlank()) continue
            if (!emitted) {
                queue.add(PiOps.turn(turn, "assistant"))
                emitted = true
            }
            val id = "$turn.${index++}"
            queue.add(PiOps.block(turn, id, kind))
            queue.add(PiOps.set(id, text))
        }
        message.str("errorMessage")?.takeIf { it.isNotBlank() }?.let {
            if (!emitted) {
                queue.add(PiOps.turn(turn, "assistant"))
                emitted = true
            }
            queue.add(PiOps.notice(nextId("notice"), "error", it))
        }
        if (emitted) {
            assistantTurn = turn
            queue.add(PiOps.endTurn(turn))
        }
    }

    private fun loadToolResult(message: JsonObject) {
        val turn = assistantTurn ?: nextId("turn").also { queue.add(PiOps.turn(it, "assistant")); assistantTurn = it }
        val id = message.str("toolCallId") ?: nextId("tool")
        val name = message.str("toolName") ?: "tool"
        queue.add(PiOps.tool(turn, id, PiToolSummary.label(name), "", ""))
        val error = message.bool("isError") == true
        queue.add(PiOps.toolState(id, if (error) "error" else "ok", clamp(contentText(message))))
    }

    // --- 流式事件 -----------------------------------------------------------

    private fun onMessageStart(event: JsonObject) {
        val message = event.obj("message") ?: return
        when (message.str("role")) {
            "user" -> {
                val text = contentText(message)
                if (text.isBlank()) return
                val turn = nextId("turn")
                queue.add(PiOps.turn(turn, "user"))
                queue.add(PiOps.block(turn, "$turn.0", "text"))
                queue.add(PiOps.set("$turn.0", text))
                queue.add(PiOps.endTurn(turn))
            }
            "assistant" -> {
                blockIds.clear()
                assistantText.setLength(0)
                val turn = nextId("turn")
                assistantTurn = turn
                queue.add(PiOps.turn(turn, "assistant"))
            }
        }
    }

    private fun onMessageUpdate(event: JsonObject) {
        val update = event.obj("assistantMessageEvent") ?: return
        val index = update.int("contentIndex") ?: return
        val turn = assistantTurn ?: return
        when (update.str("type")) {
            "text_start" -> openBlock(turn, index, "text")
            "thinking_start" -> openBlock(turn, index, "thinking")
            "text_delta" -> update.str("delta")?.let { delta ->
                val id = blockIds[index] ?: openBlock(turn, index, "text")
                assistantText.append(delta)
                queue.add(PiOps.append(id, delta))
            }
            "thinking_delta" -> update.str("delta")?.let { delta ->
                val id = blockIds[index] ?: openBlock(turn, index, "thinking")
                queue.add(PiOps.append(id, delta))
            }
            "text_end" -> update.str("content")?.let { content ->
                val id = blockIds[index] ?: openBlock(turn, index, "text")
                queue.add(PiOps.set(id, content))
            }
            "thinking_end" -> update.str("content")?.let { content ->
                val id = blockIds[index] ?: openBlock(turn, index, "thinking")
                queue.add(PiOps.set(id, content))
            }
        }
        if (runtime.status != "回答中…") updateRuntime(runtime.copy(streaming = true, status = "回答中…"))
    }

    private fun onMessageEnd(event: JsonObject) {
        val message = event.obj("message") ?: return
        if (message.str("role") != "assistant") return
        when (message.str("stopReason")) {
            "aborted" -> notice("info", "已中止")
            "error" -> notice("error", message.str("errorMessage") ?: "模型返回错误")
        }
        assistantTurn?.let { queue.add(PiOps.endTurn(it)) }
    }

    private fun onToolStart(event: JsonObject) {
        val id = event.str("toolCallId") ?: return
        val name = event.str("toolName") ?: "tool"
        val args = event.obj("args")
        val turn = assistantTurn ?: nextId("turn").also {
            assistantTurn = it
            queue.add(PiOps.turn(it, "assistant"))
        }
        val payload = args?.toString().orEmpty().take(MAX_TOOL_ARGS)
        queue.add(PiOps.tool(turn, id, PiToolSummary.label(name), PiToolSummary.of(name, args), payload))
        updateRuntime(runtime.copy(streaming = true, status = "${PiToolSummary.label(name)}…"))
    }

    private fun onToolUpdate(event: JsonObject) {
        val id = event.str("toolCallId") ?: return
        queue.add(PiOps.toolState(id, "running", clamp(flattenToolPayload(event.get("partialResult")))))
    }

    private fun onToolEnd(event: JsonObject) {
        val id = event.str("toolCallId") ?: return
        val error = event.bool("isError") == true
        queue.add(PiOps.toolState(id, if (error) "error" else "ok", clamp(flattenToolPayload(event.get("result")))))
    }

    private fun onSettled() {
        assistantTurn?.let { turn ->
            val refs = PiFileRefs.extract(assistantText.toString())
            if (refs.isNotEmpty()) queue.add(PiOps.refs(turn, refs))
        }
        assistantText.setLength(0)
        updateRuntime(runtime.copy(streaming = false, status = ""))
    }

    private fun onQueueUpdate(event: JsonObject) {
        val steering = event.arr("steering")?.size() ?: 0
        val followUp = event.arr("followUp")?.size() ?: 0
        updateRuntime(runtime.copy(queued = steering + followUp))
    }

    private fun onError(event: JsonObject) {
        val message = event.str("message") ?: event.str("error") ?: "Pi 返回错误"
        notice("error", message)
        updateRuntime(runtime.copy(streaming = false, status = ""))
    }

    private fun openBlock(turn: String, index: Int, kind: String): String {
        val id = "$turn.$index"
        blockIds[index] = id
        queue.add(PiOps.block(turn, id, kind))
        return id
    }

    private fun updateRuntime(value: PiRuntime) {
        runtime = value
        onRuntime(value)
    }

    private fun nextId(prefix: String) = "$prefix${counter.incrementAndGet()}"

    private fun clamp(text: String): String =
        if (text.length <= MAX_TOOL_OUTPUT) text
        else text.take(MAX_TOOL_OUTPUT) + "\n… 已截断（共 ${text.length} 字符）"

    private fun contentText(message: JsonObject): String {
        val content = message.get("content") ?: return ""
        if (content.isJsonPrimitive) return content.asString
        if (!content.isJsonArray) return flattenToolPayload(content)
        return content.asJsonArray.joinToString("") { part ->
            if (!part.isJsonObject) return@joinToString ""
            val value = part.asJsonObject
            value.str("text") ?: value.str("thinking") ?: ""
        }
    }

    private companion object {
        const val MAX_TOOL_OUTPUT = 20_000
        const val MAX_TOOL_ARGS = 2_000
    }
}
