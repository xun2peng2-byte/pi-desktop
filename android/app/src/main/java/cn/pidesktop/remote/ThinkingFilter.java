package cn.pidesktop.remote;

import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Strips inline reasoning tags (&lt;think&gt;, &lt;thinking&gt;, &lt;analysis&gt;, &lt;reasoning&gt;, &lt;thought&gt;)
 * and DCP metadata tags (&lt;dcp-id&gt;, &lt;dcp-system-reminder&gt;) from assistant text.
 * Matches desktop {@code src/renderer/thinking-filter.js} with O(Δ) incremental prefix caching for streaming.
 */
final class ThinkingFilter {
    private static final String[] TAG_NAMES = {
            "think", "thinking", "analysis", "reasoning", "thought"
    };
    private static final String[] STREAM_HOLD_PREFIXES = {
            "think", "thinking", "analysis", "reasoning", "thought", "dcp-id", "dcp-system-reminder"
    };
    private static final Pattern THINKING_TAG_RE = Pattern.compile(
            "<\\s*(/?)\\s*(think|thinking|analysis|reasoning|thought)(?=\\s|/?>)(?:[^>\"']|\"[^\"]*\"|'[^']*')*>",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern DCP_TAG_RE = Pattern.compile(
            "<dcp-id>.*?</dcp-id>|<dcp-system-reminder>.*?</dcp-system-reminder>",
            Pattern.DOTALL
    );
    private static final Pattern DCP_OPEN_RE = Pattern.compile("<dcp-(?:id|system-reminder)>");
    private static final Pattern INCOMPLETE_NAME_RE = Pattern.compile("^<\\s*/?\\s*([a-z][a-z-]*)", Pattern.CASE_INSENSITIVE);
    private static final Pattern INCOMPLETE_BODY_RE = Pattern.compile("^<\\s*/?\\s*[a-z][^<>]*$", Pattern.CASE_INSENSITIVE);
    private static final Pattern INCOMPLETE_SLASH_ONLY_RE = Pattern.compile("^<\\s*/?\\s*$");
    private static final Pattern CLOSING_TAG_RE = Pattern.compile("^<\\s*/");
    private static final Pattern SELF_CLOSING_TAG_RE = Pattern.compile("/\\s*>$");

    private ThinkingFilter() {}

    /** Caller-owned streaming state carried across sequential text parts or chunks. */
    static final class State {
        int depth;
        String pending = "";

        State() {}

        State(int depth, String pending) {
            this.depth = depth;
            this.pending = pending == null ? "" : pending;
        }
    }

    /** Dedicated O(Δ) stateful incremental filter for streaming a single text part. */
    static final class StreamFilter {
        private final StringBuilder safeOut = new StringBuilder();
        private String lastSource = "";
        private int safeSrcLen = 0;
        private int safeDepth = 0;
        private String safePending = "";
        private String lastOut = "";

        void reset() {
            safeOut.setLength(0);
            lastSource = "";
            safeSrcLen = 0;
            safeDepth = 0;
            safePending = "";
            lastOut = "";
        }

        /**
         * Incrementally filters the growing accumulated raw string {@code text} in O(Δ) time.
         * Suppresses unclosed trailing &lt;dcp-id&gt; / &lt;dcp-system-reminder&gt; and incomplete thinking tags
         * until they close or finalize.
         */
        String process(String text) {
            String str = text == null ? "" : text;
            if (str == lastSource || (str.length() == lastSource.length() && str.equals(lastSource))) return lastOut;
            if (safeSrcLen > 0) {
                boolean samePrefix = str.length() >= safeSrcLen && (safeSrcLen == lastSource.length()
                        ? str.startsWith(lastSource)
                        : str.regionMatches(0, lastSource, 0, safeSrcLen));
                if (!samePrefix) reset();
            }
            int nextSafeEnd = safeRawPrefixEndFrom(str, safeSrcLen);
            State st = new State(safeDepth, safePending);
            boolean safeGrew = false;
            if (nextSafeEnd > safeSrcLen) {
                String chunk = stripThinkingRaw(str.substring(safeSrcLen, nextSafeEnd), st, false);
                if (!chunk.isEmpty()) {
                    safeOut.append(chunk);
                    safeGrew = true;
                }
                safeSrcLen = nextSafeEnd;
                safeDepth = st.depth;
                safePending = st.pending;
            }
            if (safeSrcLen >= str.length()) {
                if (safeGrew || lastOut.length() != safeOut.length()) {
                    lastOut = safeOut.toString();
                }
            } else {
                String rem = stripThinkingRaw(str.substring(safeSrcLen), st, true);
                lastOut = rem.isEmpty() ? safeOut.toString() : safeOut.toString() + rem;
            }
            lastSource = str;
            return lastOut;
        }
    }

    /** Strip completed &lt;dcp-id&gt; and &lt;dcp-system-reminder&gt; blocks. */
    static String stripDcpTags(String text) {
        if (text == null || text.isEmpty()) return "";
        if (!text.contains("<dcp-")) return text;
        return DCP_TAG_RE.matcher(text).replaceAll("");
    }

    /** One-shot sanitization for complete/history assistant messages. */
    static String strip(String text) {
        if (text == null || text.isEmpty()) return "";
        return strip(text, new State());
    }

    /** Strip inline reasoning and DCP tags while carrying state across sequential parts/chunks. */
    static String strip(String text, State state) {
        if (text == null) return "";
        if (state == null) state = new State();
        if (state.depth == 0 && state.pending.isEmpty() && text.indexOf('<') < 0) return text;
        return stripThinkingRaw(text, state, false);
    }

    private static boolean isHeldTagPrefix(String fragment, boolean includeDcp) {
        Matcher m = INCOMPLETE_NAME_RE.matcher(fragment);
        if (!m.find()) {
            return "<".equals(fragment) || INCOMPLETE_SLASH_ONLY_RE.matcher(fragment).matches();
        }
        String name = m.group(1).toLowerCase(Locale.ROOT);
        String[] candidates = includeDcp ? STREAM_HOLD_PREFIXES : TAG_NAMES;
        for (String tag : candidates) {
            if (tag.startsWith(name)) return true;
        }
        return false;
    }

    /** Return the start offset of a trailing incomplete inline thinking (or DCP) tag, or -1. */
    private static int incompleteTagStart(String text, boolean includeDcp) {
        int start = text.lastIndexOf('<');
        if (start < 0 || text.indexOf('>', start) != -1) return -1;
        String fragment = text.substring(start);
        if (!INCOMPLETE_BODY_RE.matcher(fragment).matches() && !INCOMPLETE_SLASH_ONLY_RE.matcher(fragment).matches()) {
            return -1;
        }
        return isHeldTagPrefix(fragment, includeDcp) ? start : -1;
    }

    /** Find the earliest unclosed &lt;dcp-id&gt; or &lt;dcp-system-reminder&gt; offset at or after {@code from}, or -1. */
    private static int unclosedDcpStart(String str, int from) {
        int first = str.indexOf("<dcp-", from);
        if (first < 0) return -1;
        Matcher m = DCP_OPEN_RE.matcher(str);
        int searchFrom = first;
        while (m.find(searchFrom)) {
            String openTag = m.group();
            String closeTag = "<dcp-id>".equals(openTag) ? "</dcp-id>" : "</dcp-system-reminder>";
            int closeIdx = str.indexOf(closeTag, m.end());
            if (closeIdx < 0) return m.start();
            searchFrom = closeIdx + closeTag.length();
        }
        return -1;
    }

    private static int unclosedDcpStart(String str) {
        return unclosedDcpStart(str, 0);
    }

    /**
     * Longest safe raw prefix offset that cannot be invalidated by future appended bytes
     * (stops before any trailing incomplete &lt;... tag or unclosed &lt;dcp-...&gt; block).
     */
    static int safeRawPrefixEnd(String str) {
        return safeRawPrefixEndFrom(str, 0);
    }

    private static int safeRawPrefixEndFrom(String str, int from) {
        int limit = str.length();
        for (int i = limit - 1; i >= from; i--) {
            char c = str.charAt(i);
            if (c == '>') break;
            if (c == '<') {
                limit = i;
                break;
            }
        }
        int dcpStart = unclosedDcpStart(str, from);
        if (dcpStart >= 0 && dcpStart < limit) {
            limit = dcpStart;
        }
        return limit;
    }

    private static String stripThinkingRaw(String text, State state, boolean holdUnclosedDcp) {
        String combined = (state.pending == null || state.pending.isEmpty()) ? text : state.pending + text;
        state.pending = "";

        String cleaned = stripDcpTags(combined);
        if (state.depth == 0 && cleaned.indexOf('<') < 0) return cleaned;

        int cut = -1;
        if (holdUnclosedDcp) {
            int dcpStart = unclosedDcpStart(cleaned);
            if (dcpStart >= 0) cut = dcpStart;
        }
        int pendingStart = incompleteTagStart(cleaned, true);
        if (pendingStart >= 0 && (cut < 0 || pendingStart < cut)) {
            cut = pendingStart;
        }
        String completeSource = cut >= 0 ? cleaned.substring(0, cut) : cleaned;
        if (cut >= 0) state.pending = cleaned.substring(cut);

        if (state.depth == 0 && completeSource.indexOf('<') < 0) return completeSource;

        StringBuilder output = new StringBuilder(completeSource.length());
        int cursor = 0;
        Matcher match = THINKING_TAG_RE.matcher(completeSource);
        while (match.find()) {
            if (state.depth == 0) output.append(completeSource, cursor, match.start());
            cursor = match.end();
            String token = match.group();
            if (CLOSING_TAG_RE.matcher(token).find()) {
                state.depth = Math.max(0, state.depth - 1);
            } else if (!SELF_CLOSING_TAG_RE.matcher(token).find()) {
                state.depth += 1;
            }
        }
        if (state.depth == 0) output.append(completeSource, cursor, completeSource.length());
        return output.toString();
    }
}
