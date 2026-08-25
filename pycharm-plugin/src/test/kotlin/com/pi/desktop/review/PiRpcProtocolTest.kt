package com.pi.desktop.review

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class PiRpcProtocolTest {
    @Test
    fun unicodeSeparatorsStayInsideJsonStrings() {
        val value = parseRpcLine("{\"type\":\"event\",\"text\":\"a\u2028b\"}")

        assertEquals("a\u2028b", value.string("text"))
    }

    @Test
    fun failedResponsesExposePiError() {
        val response = parseRpcLine("{\"type\":\"response\",\"success\":false,\"error\":\"denied\"}")

        val error = assertFailsWith<IllegalStateException> { response.requireSuccess() }
        assertEquals("denied", error.message)
    }

    @Test
    fun structuredErrorsExposeTheirMessage() {
        val response = parseRpcLine("{\"type\":\"response\",\"success\":false,\"error\":{\"message\":\"busy\"}}")

        val error = assertFailsWith<IllegalStateException> { response.requireSuccess() }
        assertEquals("busy", error.message)
    }
}

