package com.pi.desktop.review

import kotlin.test.Test
import kotlin.test.assertEquals

class PiJsonlFramerTest {
    @Test
    fun keepsUnicodeLineSeparatorsInsideJsonRecords() {
        val lines = mutableListOf<String>()
        val framer = PiJsonlFramer(lines::add)

        framer.accept("{\"text\":\"a\u2028")
        framer.accept("b\"}\r\n")
        framer.finish()

        assertEquals(listOf("{\"text\":\"a\u2028b\"}"), lines)
    }

    @Test
    fun flushesAnUnterminatedFinalRecord() {
        val lines = mutableListOf<String>()
        val framer = PiJsonlFramer(lines::add)

        framer.accept("one\n\ntwo")
        framer.finish()

        assertEquals(listOf("one", "two"), lines)
    }
}
