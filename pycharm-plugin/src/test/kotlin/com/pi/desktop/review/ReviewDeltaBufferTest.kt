package com.pi.desktop.review

import kotlin.test.Test
import kotlin.test.assertEquals

class ReviewDeltaBufferTest {
    @Test
    fun terminalTextFollowsEveryBufferedDelta() {
        val buffer = ReviewDeltaBuffer(100)

        buffer.append("delta")
        val output = buffer.drain() + "\ncompleted"

        assertEquals("delta\ncompleted", output)
        assertEquals("", buffer.drain())
    }

    @Test
    fun repeatedToolUpdatesOnlyChargeTheDisplayedDelta() {
        val view = ConversationView(100)

        view.appendToolStart("call", "read", null)
        view.finishTool("call", "read", "output", false)
        val afterFirstResult = view.contentLength()
        repeat(10) { view.finishTool("call", "read", "output", false) }

        assertEquals(afterFirstResult, view.contentLength())
        view.appendAssistantMessage("x".repeat(100))
        assertEquals(100, view.contentLength())
    }
}
