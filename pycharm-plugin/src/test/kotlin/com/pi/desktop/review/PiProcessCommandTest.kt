package com.pi.desktop.review

import kotlin.test.Test
import kotlin.test.assertEquals

class PiProcessCommandTest {
    @Test
    fun windowsBatchPiUsesCmdWithoutJoiningArgumentsIntoTheExecutable() {
        val command = PiProcessCommand.build(
            "C:\\Pi Tools\\pi.cmd",
            PiProcessOptions(windows = true, comSpec = "C:\\Windows\\cmd.exe", approveProjectResources = false),
        )

        assertEquals("C:\\Windows\\cmd.exe", command[0])
        assertEquals("/c", command[3])
        assert(command[4].contains("pi.cmd"))
        assert(command[4].contains("--mode"))
    }

    @Test
    fun nativePiReceivesRpcArgumentsDirectly() {
        assertEquals(
            listOf("pi", "--mode", "rpc", "--no-approve"),
            PiProcessCommand.build(
                "pi",
                PiProcessOptions(windows = false, comSpec = "cmd.exe", approveProjectResources = false),
            ),
        )
    }

    @Test
    fun readOnlyModeExcludesWriteToolsAndAppendsReaderPrompt() {
        val command = PiProcessCommand.build(
            "pi",
            PiProcessOptions(windows = false, comSpec = "cmd.exe", approveProjectResources = false, readOnly = true),
        )

        assertEquals(
            listOf(
                "pi", "--mode", "rpc", "--no-approve",
                "--exclude-tools", "edit,write",
                "--append-system-prompt", PiProcessCommand.READONLY_SYSTEM_PROMPT,
            ),
            command,
        )
    }
}
