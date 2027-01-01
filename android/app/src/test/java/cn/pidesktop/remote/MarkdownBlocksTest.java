package cn.pidesktop.remote;

import org.junit.Test;

import java.util.List;

import static org.junit.Assert.*;

public class MarkdownBlocksTest {
    private static MarkdownBlocks.Block prose(String text) { return new MarkdownBlocks.Block(false, "", text); }
    private static MarkdownBlocks.Block code(String language, String text) { return new MarkdownBlocks.Block(true, language, text); }
    private static MarkdownBlocks.Block table(String text) { return new MarkdownBlocks.Block(false, "table", text); }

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

    @Test public void splitsTablesAndIncrementalStreamingCleanly() {
        String md = "Intro\n\n| Metric | Before | After |\n| --- | --- | --- |\n| p95 | 28ms | 6ms |\n\nOutro";
        List<MarkdownBlocks.Block> blocks = MarkdownBlocks.splitForDisplay(md);
        assertEquals(List.of(
                prose("Intro"),
                table("| Metric | Before | After |\n| --- | --- | --- |\n| p95 | 28ms | 6ms |"),
                prose("Outro")
        ), blocks);

        MarkdownBlocks.Incremental inc = new MarkdownBlocks.Incremental();
        String part1 = "Intro\n\n```java\nint x = 1;\n```\n\nNext";
        assertEquals(List.of(prose("Intro"), code("java", "int x = 1;"), prose("Next")), inc.update(part1));
        assertTrue(inc.consumedOffset() > 0);
        String part2 = part1 + " paragraph";
        assertEquals(List.of(prose("Intro"), code("java", "int x = 1;"), prose("Next paragraph")), inc.update(part2));
    }

    @Test public void highlightsJavaSyntaxTokens() {
        String src = "@Override\npublic Object getChangePayload(int oldPos) {\n  // note\n  return \"ok\" + 42;\n}";
        List<MarkdownBlocks.SyntaxToken> tokens = MarkdownBlocks.highlight("java", src);
        assertHasToken(src, tokens, "@Override", MarkdownBlocks.SYN_COMMENT);
        assertHasToken(src, tokens, "public", MarkdownBlocks.SYN_KEYWORD);
        assertHasToken(src, tokens, "Object", MarkdownBlocks.SYN_TYPE);
        assertHasToken(src, tokens, "getChangePayload", MarkdownBlocks.SYN_METHOD);
        assertHasToken(src, tokens, "int", MarkdownBlocks.SYN_TYPE);
        assertHasToken(src, tokens, "// note", MarkdownBlocks.SYN_COMMENT);
        assertHasToken(src, tokens, "return", MarkdownBlocks.SYN_KEYWORD);
        assertHasToken(src, tokens, "\"ok\"", MarkdownBlocks.SYN_STRING);
        assertHasToken(src, tokens, "42", MarkdownBlocks.SYN_NUMBER);
    }

    @Test public void highlightsPythonJsonAndStreamingUnclosedConstructs() {
        String py = "# comment\ndef run(name):\n    return '''hello'''";
        List<MarkdownBlocks.SyntaxToken> pyTokens = MarkdownBlocks.highlight("python", py);
        assertHasToken(py, pyTokens, "# comment", MarkdownBlocks.SYN_COMMENT);
        assertHasToken(py, pyTokens, "def", MarkdownBlocks.SYN_KEYWORD);
        assertHasToken(py, pyTokens, "run", MarkdownBlocks.SYN_METHOD);
        assertHasToken(py, pyTokens, "'''hello'''", MarkdownBlocks.SYN_STRING);

        String json = "{\"enabled\": true, \"count\": 3}";
        List<MarkdownBlocks.SyntaxToken> jsonTokens = MarkdownBlocks.highlight("json", json);
        assertHasToken(json, jsonTokens, "\"enabled\"", MarkdownBlocks.SYN_TYPE);
        assertHasToken(json, jsonTokens, "true", MarkdownBlocks.SYN_KEYWORD);
        assertHasToken(json, jsonTokens, "3", MarkdownBlocks.SYN_NUMBER);

        // Unclosed streaming string/comment must not throw or hang.
        String streaming = "const msg = \"streaming";
        List<MarkdownBlocks.SyntaxToken> streamTokens = MarkdownBlocks.highlight("js", streaming);
        assertHasToken(streaming, streamTokens, "const", MarkdownBlocks.SYN_KEYWORD);
        assertHasToken(streaming, streamTokens, "\"streaming", MarkdownBlocks.SYN_STRING);
    }

    private static void assertHasToken(String src, List<MarkdownBlocks.SyntaxToken> tokens, String text, int kind) {
        for (MarkdownBlocks.SyntaxToken t : tokens) {
            if (t.kind() == kind && src.substring(t.start(), t.end()).equals(text)) return;
        }
        fail("Expected token (" + kind + ") for '" + text + "' in " + tokens);
    }
}
