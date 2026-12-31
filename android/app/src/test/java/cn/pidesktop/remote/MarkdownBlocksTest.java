package cn.pidesktop.remote;

import org.junit.Test;

import java.util.List;

import static org.junit.Assert.*;

public class MarkdownBlocksTest {
    private static MarkdownBlocks.Block prose(String text) { return new MarkdownBlocks.Block(false, "", text); }
    private static MarkdownBlocks.Block code(String language, String text) { return new MarkdownBlocks.Block(true, language, text); }

    @Test public void separatesProseAndCode() {
        assertEquals(List.of(prose("before"), code("java", "int a;\n\n  int b;"), prose("after")),
                MarkdownBlocks.split("before\n\n```java title=x\nint a;\n\n  int b;\n```\n\nafter\n"));
        assertEquals(List.of(prose("plain `code`\n\n| a | b |")), MarkdownBlocks.split("plain `code`\n\n| a | b |"));
        assertEquals(List.of(), MarkdownBlocks.split(""));
    }

    @Test public void keepsAnUnfinishedBlockWhileStreaming() {
        assertEquals(List.of(prose("x"), code("sh", "ls")), MarkdownBlocks.split("x\n```sh\nls"));
        assertEquals(List.of(code("", "")), MarkdownBlocks.split("```"));
    }

    @Test public void closesOnlyWithAMatchingFence() {
        assertEquals(List.of(code("md", "```js\n1\n```"), prose("end")),
                MarkdownBlocks.split("````md\n```js\n1\n```\n````\nend"));
        assertEquals(List.of(code("", "```")), MarkdownBlocks.split("~~~\n```\n~~~"));
        assertEquals(List.of(prose("```not a fence``` text")), MarkdownBlocks.split("```not a fence``` text"));
    }

    @Test public void handlesListIndentationAndWindowsLines() {
        assertEquals(List.of(prose("1. a"), code("", "x\n  y"), prose("2. b")),
                MarkdownBlocks.split("1. a\r\n   ```\r\n   x\r\n     y\r\n   ```\r\n2. b"));
        String nested = "- a\n    ```\n    x\n    ```";
        assertEquals(List.of(prose(nested)), MarkdownBlocks.split(nested));
    }
}
