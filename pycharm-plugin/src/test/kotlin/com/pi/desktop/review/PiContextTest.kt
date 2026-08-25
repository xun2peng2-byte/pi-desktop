package com.pi.desktop.review

import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals

class PiContextTest {
    @Test
    fun promptIncludesSelectionLocationAndLanguage() {
        val context = EditorContext(Path.of("C:/work/src/Main.kt"), "src/Main.kt", "kt", 4, 6, "val answer = 42")

        val prompt = PiPromptBuilder.build("Explain this", context)

        assertContains(prompt, "src/Main.kt:4-6")
        assertContains(prompt, "语言：kt")
        assertContains(prompt, "val answer = 42")
    }

    @Test
    fun promptWithoutContextStaysUnwrapped() {
        assertEquals("Open the failing file", PiPromptBuilder.build("Open the failing file", null))
    }

    @Test
    fun promptWithoutSelectionOnlyIncludesTheFilePath() {
        val context = EditorContext(Path.of("C:/work/src/Main.kt"), "src/Main.kt", "kt", 1, 1, null)

        val prompt = PiPromptBuilder.build("Open the file", context)

        assertEquals("Open the file\n\n当前 IDE 上下文：\n文件：src/Main.kt", prompt)
    }
}
