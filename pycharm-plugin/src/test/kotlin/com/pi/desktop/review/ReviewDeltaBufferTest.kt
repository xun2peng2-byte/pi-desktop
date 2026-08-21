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
}
