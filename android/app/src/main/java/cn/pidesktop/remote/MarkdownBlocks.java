package cn.pidesktop.remote;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Separates top-level fenced code and GFM tables from prose, with incremental streaming support. */
final class MarkdownBlocks {
    record Block(boolean code, String language, String text) {
        boolean table() { return !code && "table".equals(language); }
    }

    // Deeper indentation belongs to a nested list and stays with the prose.
    private static final Pattern OPEN = Pattern.compile("^( {0,3})(`{3,}|~{3,})\\s*([^\\s`]*)[^`]*$");
    // GFM table delimiter row (e.g. "| --- | :---: | ---: |" or "--- | ---").
    private static final Pattern TABLE_SEP = Pattern.compile("^\\s*\\|?(?:\\s*:?-{2,}:?\\s*\\|)+\\s*:?-{2,}:?\\s*\\|?\\s*$|^\\s*\\|(?:\\s*:?-{2,}:?\\s*\\|)+\\s*$");
    private static final int PROSE_CHUNK_CHARS = 900;

    private MarkdownBlocks() {}

    /** Pure block split for top-level fenced code vs prose (preserves exact MarkdownBlocksTest semantics). */
    static List<Block> split(String markdown) {
        List<Block> blocks = new ArrayList<>();
        StringBuilder part = new StringBuilder();
        String fence = null, language = "";
        int indent = 0;
        for (String raw : markdown.split("\n", -1)) {
            String line = raw.endsWith("\r") ? raw.substring(0, raw.length() - 1) : raw;
            if (fence == null) {
                Matcher open = OPEN.matcher(line);
                if (!open.matches()) { part.append(line).append('\n'); continue; }
                prose(blocks, part);
                indent = open.group(1).length();
                fence = open.group(2);
                language = open.group(3);
            } else if (closes(line, fence)) {
                code(blocks, language, part);
                fence = null;
            } else part.append(outdent(line, indent)).append('\n');
        }
        // A reply that is still streaming ends inside its code block.
        if (fence != null) code(blocks, language, part);
        else prose(blocks, part);
        return blocks;
    }

    /** Display split: separates fenced code, GFM tables (for horizontal scrolling), and long prose paragraphs. */
    static List<Block> splitForDisplay(String markdown) {
        if (markdown == null || markdown.isEmpty()) return List.of();
        List<Block> out = new ArrayList<>();
        splitSegment(markdown, out, null);
        return out;
    }

    /**
     * Incremental splitter for streaming assistant responses. Re-scans only the unfinalized tail
     * on append (O(delta) per frame instead of O(N)), freezing closed code blocks, completed tables,
     * and finalized paragraphs.
     */
    static final class Incremental {
        private final List<Block> finalized = new ArrayList<>();
        private String lastSource = "";
        private int consumedOffset;

        void reset() {
            finalized.clear();
            lastSource = "";
            consumedOffset = 0;
        }

        List<Block> update(String markdown) {
            if (markdown == null || markdown.isEmpty()) {
                reset();
                return List.of();
            }
            if (!markdown.startsWith(lastSource) || consumedOffset > markdown.length()) {
                reset();
            }
            lastSource = markdown;
            String tail = consumedOffset == 0 ? markdown : markdown.substring(consumedOffset);
            List<Block> tailBlocks = new ArrayList<>();
            int[] advance = new int[]{0};
            splitSegment(tail, tailBlocks, advance);
            if (advance[0] > 0 && tailBlocks.size() > 1) {
                // Freeze all blocks that finished strictly before advance[0] (keeping last block live).
                // Recompute cleanly on prefix [0..advance[0]) so block boundaries stay exact.
                String frozenPrefix = tail.substring(0, advance[0]);
                List<Block> newlyFrozen = new ArrayList<>();
                splitSegment(frozenPrefix, newlyFrozen, null);
                finalized.addAll(newlyFrozen);
                consumedOffset += advance[0];
                tailBlocks.clear();
                String rest = markdown.substring(consumedOffset);
                if (!rest.isEmpty()) splitSegment(rest, tailBlocks, null);
            }
            if (finalized.isEmpty()) return tailBlocks;
            List<Block> combined = new ArrayList<>(finalized.size() + tailBlocks.size());
            combined.addAll(finalized);
            combined.addAll(tailBlocks);
            return combined;
        }

        int consumedOffset() { return consumedOffset; }
    }

    private static void splitSegment(String markdown, List<Block> out, int[] lastSafeCut) {
        int len = markdown.length();
        // Collect line spans [start, end, nextStart] without allocating regex arrays for huge strings.
        List<int[]> lines = new ArrayList<>();
        int pos = 0;
        while (pos <= len) {
            int nl = markdown.indexOf('\n', pos);
            int end = nl < 0 ? len : nl;
            int cleanEnd = (end > pos && markdown.charAt(end - 1) == '\r') ? end - 1 : end;
            lines.add(new int[]{pos, cleanEnd, nl < 0 ? len : nl + 1});
            if (nl < 0) break;
            pos = nl + 1;
        }
        StringBuilder part = new StringBuilder();
        String fence = null, language = "";
        int indent = 0;
        int safeCut = 0;
        for (int i = 0; i < lines.size(); i++) {
            int[] span = lines.get(i);
            String line = markdown.substring(span[0], span[1]);
            if (fence == null) {
                Matcher open = OPEN.matcher(line);
                if (open.matches()) {
                    prose(out, part);
                    indent = open.group(1).length();
                    fence = open.group(2);
                    language = open.group(3);
                    continue;
                }
                // Detect GFM table: header line with '|', immediately followed by delimiter line.
                if (line.indexOf('|') >= 0 && i + 1 < lines.size()) {
                    int[] nextSpan = lines.get(i + 1);
                    String nextLine = markdown.substring(nextSpan[0], nextSpan[1]);
                    if (TABLE_SEP.matcher(nextLine).matches()) {
                        prose(out, part);
                        StringBuilder table = new StringBuilder();
                        table.append(line).append('\n').append(nextLine).append('\n');
                        int j = i + 2;
                        while (j < lines.size()) {
                            int[] rowSpan = lines.get(j);
                            String rowLine = markdown.substring(rowSpan[0], rowSpan[1]);
                            if (rowLine.trim().isEmpty() || rowLine.indexOf('|') < 0) break;
                            table.append(rowLine).append('\n');
                            j++;
                        }
                        String tableText = table.toString().replaceAll("\\s+$", "");
                        out.add(new Block(false, "table", tableText));
                        // Only freeze a table once a complete non-table line (with newline) follows it.
                        if (j + 1 < lines.size()) safeCut = lines.get(j)[0];
                        i = j - 1;
                        continue;
                    }
                }
                // Split long prose at blank-line paragraph boundaries so streaming only reparses the tail.
                if (line.trim().isEmpty() && part.length() >= PROSE_CHUNK_CHARS && i + 1 < lines.size()) {
                    prose(out, part);
                    safeCut = span[2];
                    continue;
                }
                part.append(line).append('\n');
            } else if (closes(line, fence)) {
                code(out, language, part);
                fence = null;
                if (span[2] < len) safeCut = span[2];
            } else {
                part.append(outdent(line, indent)).append('\n');
            }
        }
        if (fence != null) code(out, language, part);
        else prose(out, part);
        if (lastSafeCut != null) lastSafeCut[0] = safeCut;
    }

    private static boolean closes(String line, String fence) {
        String text = line.trim();
        return text.length() >= fence.length() && line.indexOf(text) <= 3
                && text.chars().allMatch(c -> c == fence.charAt(0));
    }

    private static String outdent(String line, int indent) {
        int start = 0;
        while (start < indent && start < line.length() && line.charAt(start) == ' ') start++;
        return line.substring(start);
    }

    private static void prose(List<Block> blocks, StringBuilder part) {
        String text = part.toString().replaceAll("^\\n+|\\s+$", "");
        if (!text.isEmpty()) blocks.add(new Block(false, "", text));
        part.setLength(0);
    }

    private static void code(List<Block> blocks, String language, StringBuilder part) {
        String text = part.toString();
        blocks.add(new Block(true, language, text.endsWith("\n") ? text.substring(0, text.length() - 1) : text));
        part.setLength(0);
    }
}
