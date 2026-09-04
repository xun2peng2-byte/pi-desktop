package com.pi.review

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.pi.review.core.PiJsonlFramer
import com.pi.review.core.PiLaunch
import com.pi.review.core.PiLaunchOptions
import com.pi.review.model.PiEventReducer
import com.pi.review.model.PiFileRefs
import com.pi.review.model.PiOps
import com.pi.review.model.PiPatchQueue
import com.pi.review.model.PiToolSummary
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class PiJsonlFramerTest {
    @Test
    fun `splits chunks on newlines`() {
        val lines = mutableListOf<String>()
        val framer = PiJsonlFramer { lines += it }
        framer.accept("{\"a\":1}\n{\"b\"")
        framer.accept(":2}\r\n")
        assertEquals(listOf("{\"a\":1}", "{\"b\":2}"), lines)
    }

    @Test
    fun `drops oversized lines instead of buffering forever`() {
        val lines = mutableListOf<String>()
        val framer = PiJsonlFramer(maxLineChars = 16) { lines += it }
        framer.accept("x".repeat(64))
        framer.accept("\nok\n")
        assertEquals(listOf("ok"), lines)
    }

    @Test
    fun `emits trailing partial line on finish`() {
        val lines = mutableListOf<String>()
        val framer = PiJsonlFramer { lines += it }
        framer.accept("tail")
        framer.finish()
        assertEquals(listOf("tail"), lines)
    }
}

class PiPatchQueueTest {
    @Test
    fun `merges consecutive appends to the same block`() {
        val queue = PiPatchQueue()
        queue.add(PiOps.append("b1", "he"))
        queue.add(PiOps.append("b1", "llo"))
        queue.add(PiOps.append("b2", "x"))
        val ops = queue.drain()!!
        assertEquals(2, ops.size())
        assertEquals("hello", ops[0].asJsonObject.get("text").asString)
    }

    @Test
    fun `drain returns null when empty`() {
        assertEquals(null, PiPatchQueue().drain())
    }
}

class PiFileRefsTest {
    @Test
    fun `extracts path and line, deduplicated and ordered`() {
        val refs = PiFileRefs.extract("见 src/a.py:12 和 src/a.py:12，还有 b/c.kt:340:5")
        assertEquals(listOf("src/a.py:12", "b/c.kt:340"), refs.map { it.toString() })
    }

    @Test
    fun `ignores urls and extensionless words`() {
        val refs = PiFileRefs.extract("http://example.com:8080 还有 main:12")
        assertTrue(refs.isEmpty(), "不该把 URL 端口或裸词当成文件引用：$refs")
    }
}

class PiLaunchTest {
    @Test
    fun `read only mode excludes mutating tools`() {
        val command = PiLaunch.command(PiLaunchOptions(executable = "pi", readOnly = true, windows = false))
        assertTrue(command.containsAll(listOf("--mode", "rpc", "--no-approve", "--exclude-tools", "edit,write")))
        assertTrue(command.contains("--append-system-prompt"))
    }

    @Test
    fun `write mode keeps tools and honours approval`() {
        val command = PiLaunch.command(
            PiLaunchOptions(executable = "pi", readOnly = false, approveProjectResources = true, windows = false),
        )
        assertTrue(command.contains("--approve"))
        assertTrue(!command.contains("--exclude-tools"))
    }

    @Test
    fun `windows batch files go through cmd`() {
        val command = PiLaunch.command(
            PiLaunchOptions(executable = "C:\\tools\\pi.cmd", readOnly = false, windows = true, comSpec = "cmd.exe"),
        )
        assertEquals("cmd.exe", command.first())
        // 反斜杠必须原样保留，否则 Windows 路径会被打断
        assertTrue(command.last().contains("C:\\tools\\pi.cmd"))
    }
}

class PiToolSummaryTest {
    @Test
    fun `summarises common review tools`() {
        assertEquals("src/a.py:10+40", PiToolSummary.of("read", json("""{"path":"src/a.py","offset":10,"limit":40}""")))
        assertEquals("git diff", PiToolSummary.of("bash", json("""{"command":"git diff"}""")))
        assertEquals("TODO  in *.kt", PiToolSummary.of("grep", json("""{"pattern":"TODO","glob":"*.kt"}""")))
    }

    private fun json(text: String): JsonObject = JsonParser.parseString(text).asJsonObject
}

class PiEventReducerTest {
    private fun event(text: String): JsonObject = JsonParser.parseString(text).asJsonObject

    @Test
    fun `streams assistant text into append ops`() {
        val queue = PiPatchQueue()
        val reducer = PiEventReducer(queue, {}, {})
        reducer.accept(event("""{"type":"message_start","message":{"role":"assistant","content":[]}}"""))
        reducer.accept(event("""{"type":"message_update","assistantMessageEvent":{"type":"text_start","contentIndex":0}}"""))
        reducer.accept(event("""{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"看"}}"""))
        reducer.accept(event("""{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"看 a.py:3"}}"""))
        reducer.accept(event("""{"type":"agent_settled"}"""))
        val ops = queue.drain()!!.map { it.asJsonObject }
        assertEquals("turn", ops[0].get("op").asString)
        assertEquals("block", ops[1].get("op").asString)
        assertEquals("看看 a.py:3", ops[2].get("text").asString)
        assertEquals("refs", ops.last().get("op").asString)
    }

    @Test
    fun `tool lifecycle produces a card and a final state`() {
        val queue = PiPatchQueue()
        val reducer = PiEventReducer(queue, {}, {})
        reducer.accept(event("""{"type":"tool_execution_start","toolCallId":"t1","toolName":"read","args":{"path":"a.py"}}"""))
        reducer.accept(event("""{"type":"tool_execution_end","toolCallId":"t1","result":{"output":"hi"},"isError":false}"""))
        val ops = queue.drain()!!.map { it.asJsonObject }
        val card = ops.first { it.get("op").asString == "block" }
        assertEquals("tool", card.get("kind").asString)
        assertEquals("a.py", card.get("summary").asString)
        val end = ops.last()
        assertEquals("ok", end.get("state").asString)
        assertEquals("hi", end.get("text").asString)
    }

    @Test
    fun `runtime reports streaming state`() {
        val queue = PiPatchQueue()
        val seen = mutableListOf<Boolean>()
        val reducer = PiEventReducer(queue, { seen += it.streaming }, {})
        reducer.accept(event("""{"type":"agent_start"}"""))
        reducer.accept(event("""{"type":"agent_settled"}"""))
        assertEquals(listOf(true, false), seen)
    }
}
