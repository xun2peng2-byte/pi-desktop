package com.pi.desktop.review

import com.google.gson.JsonParser
import kotlin.test.Test
import kotlin.test.assertEquals

class PiEventAssemblerTest {
    @Test
    fun assistantDeltasAreForwardedBeforeMessageEnd() {
        val text = StringBuilder()
        val thinking = StringBuilder()
        var settled = false
        val assembler = PiEventAssembler(
            onUser = {},
            onAssistantStart = {},
            onText = text::append,
            onThinking = thinking::append,
            onToolStart = { _, _, _ -> },
            onToolUpdate = { _, _ -> },
            onToolEnd = { _, _, _ -> },
            onAssistantEnd = {},
            onSettled = { settled = true },
            onError = {},
        )

        assembler.accept(JsonParser.parseString("{\"type\":\"message_update\",\"assistantMessageEvent\":{\"type\":\"thinking_delta\",\"contentIndex\":0,\"delta\":\"plan\"}}" ).asJsonObject)
        assembler.accept(JsonParser.parseString("{\"type\":\"message_update\",\"assistantMessageEvent\":{\"type\":\"text_delta\",\"contentIndex\":0,\"delta\":\"done\"}}" ).asJsonObject)
        assembler.accept(JsonParser.parseString("{\"type\":\"agent_settled\"}" ).asJsonObject)

        assertEquals("plan", thinking.toString())
        assertEquals("done", text.toString())
        assertEquals(true, settled)
    }

    @Test
    fun interleavedContentBlocksAreReassembledByIndex() {
        val text = StringBuilder()
        val assembler = PiEventAssembler(
            onUser = {},
            onAssistantStart = {},
            onText = { text.clear(); text.append(it) },
            onThinking = {},
            onToolStart = { _, _, _ -> },
            onToolUpdate = { _, _ -> },
            onToolEnd = { _, _, _ -> },
            onAssistantEnd = {},
            onSettled = {},
            onError = {},
        )

        assembler.accept(JsonParser.parseString("{\"type\":\"message_start\",\"message\":{\"role\":\"assistant\"}}").asJsonObject)
        assembler.accept(JsonParser.parseString("{\"type\":\"message_update\",\"assistantMessageEvent\":{\"type\":\"text_start\",\"contentIndex\":1}}").asJsonObject)
        assembler.accept(JsonParser.parseString("{\"type\":\"message_update\",\"assistantMessageEvent\":{\"type\":\"text_start\",\"contentIndex\":0}}").asJsonObject)
        assembler.accept(JsonParser.parseString("{\"type\":\"message_update\",\"assistantMessageEvent\":{\"type\":\"text_delta\",\"contentIndex\":1,\"delta\":\"second\"}}").asJsonObject)
        assembler.accept(JsonParser.parseString("{\"type\":\"message_update\",\"assistantMessageEvent\":{\"type\":\"text_delta\",\"contentIndex\":0,\"delta\":\"first\"}}").asJsonObject)

        assertEquals("firstsecond", text.toString())
    }
}

