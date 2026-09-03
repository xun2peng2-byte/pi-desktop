package com.pi.desktop.review

import kotlin.test.Test
import kotlin.test.assertEquals

class PiFileRefsTest {
    @Test
    fun extractsPathLineRefsDedupedInOrder() {
        val refs = PiFileRefs.extract("先看 `src/Main.kt:12`，再看 src/Util.kt，最后又提到 `src/Main.kt:12`")

        assertEquals(listOf(PiFileRef("src/Main.kt", 12), PiFileRef("src/Util.kt", 1)), refs)
    }

    @Test
    fun capsRefsAtMax() {
        val text = (1..20).joinToString(" ") { "src/F$it.kt:$it" }

        assertEquals(PiFileRefs.MAX_REFS, PiFileRefs.extract(text).size)
    }
}
