package com.pi.desktop.review

import com.google.gson.JsonObject
import java.util.TreeMap

internal class PiEventAssembler(
    private val onUser: (String) -> Unit,
    private val onAssistantStart: () -> Unit,
    private val onText: (String) -> Unit,
    private val onThinking: (String) -> Unit,
    private val onToolStart: (String, String, JsonObject?) -> Unit,
    private val onToolUpdate: (String, String) -> Unit,
    private val onToolEnd: (String, String, Boolean) -> Unit,
    private val onAssistantEnd: () -> Unit,
    private val onSettled: () -> Unit,
    private val onError: (String) -> Unit,
) {
    private val textBlocks = TreeMap<Int, StringBuilder>()
    private val thinkingBlocks = TreeMap<Int, StringBuilder>()

    fun accept(event: JsonObject) {
        when (event.string("type")) {
            "message_start" -> messageStart(event)
            "message_update" -> messageUpdate(event)
            "message_end" -> messageEnd(event)
            "tool_execution_start" -> onToolStart(
                event.string("toolCallId") ?: "",
                event.string("toolName") ?: "tool",
                event.objectValue("args"),
            )
            "tool_execution_update" -> onToolUpdate(
                event.string("toolCallId") ?: "",
                event.get("partialResult")?.toString().orEmpty(),
            )
            "tool_execution_end" -> onToolEnd(
                event.string("toolCallId") ?: "",
                event.get("result")?.toString().orEmpty(),
                event.boolean("isError") == true,
            )
            "agent_settled" -> onSettled()
            "error" -> onError(event.string("message") ?: event.string("error") ?: "Pi 返回错误")
        }
    }

    private fun messageStart(event: JsonObject) {
        textBlocks.clear()
        thinkingBlocks.clear()
        val message = event.objectValue("message") ?: return
        when (message.string("role")) {
            "user" -> onUser(contentText(message))
            "assistant" -> onAssistantStart()
        }
    }

    private fun messageUpdate(event: JsonObject) {
        val update = event.objectValue("assistantMessageEvent") ?: return
        val index = update.int("contentIndex") ?: return
        when (update.string("type")) {
            "text_start" -> textBlocks[index] = StringBuilder()
            "thinking_start" -> thinkingBlocks[index] = StringBuilder()
            "text_delta" -> update.string("delta")?.let {
                textBlocks.getOrPut(index) { StringBuilder() }.append(it)
                onText(textBlocks.values.joinToString("") { block -> block.toString() })
            }
            "thinking_delta" -> update.string("delta")?.let {
                thinkingBlocks.getOrPut(index) { StringBuilder() }.append(it)
                onThinking(thinkingBlocks.values.joinToString("") { block -> block.toString() })
            }
            "text_end" -> update.string("content")?.let {
                textBlocks[index] = StringBuilder(it)
                onText(textBlocks.values.joinToString("") { block -> block.toString() })
            }
            "thinking_end" -> update.string("content")?.let {
                thinkingBlocks[index] = StringBuilder(it)
                onThinking(thinkingBlocks.values.joinToString("") { block -> block.toString() })
            }
        }
    }

    private fun messageEnd(event: JsonObject) {
        if (event.objectValue("message")?.string("role") == "assistant") onAssistantEnd()
    }

    private fun contentText(message: JsonObject): String {
        val content = message.get("content") ?: return ""
        if (content.isJsonPrimitive) return content.asString
        if (!content.isJsonArray) return content.toString()
        return content.asJsonArray.joinToString("") { part ->
            if (!part.isJsonObject) return@joinToString part.toString()
            val objectValue = part.asJsonObject
            objectValue.string("text") ?: objectValue.string("thinking").orEmpty()
        }
    }
}

