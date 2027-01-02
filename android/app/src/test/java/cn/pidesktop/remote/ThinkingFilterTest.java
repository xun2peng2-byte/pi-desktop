package cn.pidesktop.remote;

import org.junit.Test;

import static org.junit.Assert.*;

/** Unit tests for ThinkingFilter (inline reasoning & DCP tag stripping, O(Δ) streaming parity). */
public class ThinkingFilterTest {

    @Test public void stripsAllInlineThinkingTagVariantsAndDcpTags() {
        assertEquals("最终答案", ThinkingFilter.strip("<think>内部推理</think>最终答案"));
        assertEquals("前文后文", ThinkingFilter.strip("前文<thinking mode=\"deep\">隐藏</thinking>后文"));
        assertEquals("结果", ThinkingFilter.strip("<ANALYSIS>step 1\nstep 2</ANALYSIS>结果"));
        assertEquals("OK", ThinkingFilter.strip("<reasoning>a <reasoning>nested</reasoning> b</reasoning>OK"));
        assertEquals("Hello", ThinkingFilter.strip("<thought>hmm</thought>Hello"));
        assertEquals("Hello", ThinkingFilter.strip("<think/>Hello"));
        assertEquals("保留前文", ThinkingFilter.strip("保留前文<think>未闭合的推理内容"));
        assertEquals("正文内容", ThinkingFilter.strip("正文<dcp-id>msg-42</dcp-id>内容<dcp-system-reminder>\n提醒\n</dcp-system-reminder>"));
    }

    @Test public void preservesNormalAngleBracketsAndHtmlTags() {
        String code = "if (a < b && c > d) { List<String> xs = new ArrayList<>(); } <div>ok</div>";
        assertEquals(code, ThinkingFilter.strip(code));
        ThinkingFilter.StreamFilter stream = new ThinkingFilter.StreamFilter();
        StringBuilder acc = new StringBuilder();
        for (int i = 0; i < code.length(); i++) {
            acc.append(code.charAt(i));
            stream.process(acc.toString());
        }
        assertEquals(code, stream.process(code));
    }

    @Test public void streamFilterStripsAcrossArbitraryChunkBoundariesWithoutLeakingPartialTags() {
        String raw = "<think>第一段\n推理</think>你好<dcp-id>id-99</dcp-id>世界<reasoning>秘密</reasoning>！<dcp-system-reminder>meta</dcp-system-reminder>";
        String expected = "你好世界！";
        assertEquals(expected, ThinkingFilter.strip(raw));

        for (int step : new int[]{1, 2, 3, 5, 7, 13}) {
            ThinkingFilter.StreamFilter filter = new ThinkingFilter.StreamFilter();
            String last = "";
            for (int end = step; end < raw.length() + step; end += step) {
                String prefix = raw.substring(0, Math.min(raw.length(), end));
                last = filter.process(prefix);
                assertFalse("step=" + step + " leaked <think: " + last, last.contains("<think"));
                assertFalse("step=" + step + " leaked 推理: " + last, last.contains("推理"));
                assertFalse("step=" + step + " leaked <dcp-: " + last, last.contains("<dcp-"));
                assertFalse("step=" + step + " leaked id-99: " + last, last.contains("id-99"));
                assertFalse("step=" + step + " leaked 秘密: " + last, last.contains("秘密"));
                assertFalse("step=" + step + " leaked meta: " + last, last.contains("meta"));
            }
            assertEquals("step=" + step, expected, last);
        }
    }

    @Test public void statefulStripCarriesOpenThinkingAcrossParts() {
        ThinkingFilter.State state = new ThinkingFilter.State();
        assertEquals("A", ThinkingFilter.strip("A<thi", state));
        assertEquals("", ThinkingFilter.strip("nk>hidden part 1", state));
        assertEquals("B", ThinkingFilter.strip("hidden part 2</think>B", state));
    }

    @Test public void streamFilterResetsCleanlyWhenInputDiverges() {
        ThinkingFilter.StreamFilter filter = new ThinkingFilter.StreamFilter();
        assertEquals("hello", filter.process("<think>x</think>hello"));
        assertEquals("world", filter.process("<thought>y</thought>world"));
        filter.reset();
        assertEquals("again", filter.process("again"));
    }

    @Test public void streamFilterMatchesOneShotStripOnLongMixedStreamWithRepeatedTags() {
        StringBuilder sb = new StringBuilder();
        sb.append("<think>").append("深度推理段落 ".repeat(120)).append("</think>");
        for (int i = 0; i < 40; i++) {
            sb.append("段落 ").append(i).append("：正常正文内容，包含泛型 List<String> 与比较 a < b。\n");
            if (i % 10 == 0) sb.append("<dcp-id>id-").append(i).append("</dcp-id>");
            if (i % 15 == 0) sb.append("<reasoning>hidden-").append(i).append("</reasoning>");
        }
        String raw = sb.toString();
        String expected = ThinkingFilter.strip(raw);

        ThinkingFilter.StreamFilter filter = new ThinkingFilter.StreamFilter();
        String last = "";
        for (int end = 37; end < raw.length() + 37; end += 37) {
            String prefix = raw.substring(0, Math.min(raw.length(), end));
            last = filter.process(prefix);
            assertFalse(last.contains("深度推理段落"));
            assertFalse(last.contains("<dcp-id>"));
            assertFalse(last.contains("hidden-"));
        }
        assertEquals(expected, last);
    }
}
