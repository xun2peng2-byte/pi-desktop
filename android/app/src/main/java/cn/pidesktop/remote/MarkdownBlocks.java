package cn.pidesktop.remote;

import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Separates top-level fenced code and GFM tables from prose with incremental streaming support,
 * and provides a lightweight O(N) syntax tokenizer for code cards.
 */
final class MarkdownBlocks {
    record Block(boolean code, String language, String text) {
        boolean table() { return !code && "table".equals(language); }
    }

    static final int SYN_KEYWORD = 1;
    static final int SYN_STRING = 2;
    static final int SYN_COMMENT = 3;
    static final int SYN_TYPE = 4;
    static final int SYN_METHOD = 5;
    static final int SYN_NUMBER = 6;

    record SyntaxToken(int start, int end, int kind) {}

    // Deeper indentation belongs to a nested list and stays with the prose.
    private static final Pattern OPEN = Pattern.compile("^( {0,3})(`{3,}|~{3,})\\s*([^\\s`]*)[^`]*$");
    // GFM table delimiter row (e.g. "| --- | :---: | ---: |" or "--- | ---").
    private static final Pattern TABLE_SEP = Pattern.compile("^\\s*\\|?(?:\\s*:?-{2,}:?\\s*\\|)+\\s*:?-{2,}:?\\s*\\|?\\s*$|^\\s*\\|(?:\\s*:?-{2,}:?\\s*\\|)+\\s*$");
    private static final int PROSE_CHUNK_CHARS = 900;
    private static final int MAX_HIGHLIGHT_CHARS = 24_000;

    private static final Set<String> KEYWORDS = new HashSet<>(List.of(
            // Control flow & declarations across Java/Kotlin/JS/TS/Python/Go/Rust/C/C++/Swift/Shell/SQL
            "abstract", "and", "as", "async", "await", "break", "case", "catch", "class", "const",
            "continue", "data", "def", "default", "defer", "del", "do", "elif", "else", "enum",
            "except", "export", "extends", "extern", "false", "fi", "final", "finally", "fn", "for",
            "from", "fun", "func", "function", "global", "go", "goto", "if", "impl", "implements",
            "import", "in", "inline", "instanceof", "interface", "is", "lambda", "let", "local",
            "loop", "match", "mod", "mut", "native", "new", "nil", "none", "nonlocal", "not", "null",
            "object", "or", "override", "package", "pass", "private", "protected", "pub", "public",
            "raise", "readonly", "record", "ref", "return", "sealed", "select", "self", "static",
            "struct", "super", "switch", "synchronized", "then", "this", "throw", "throws", "trait",
            "true", "try", "type", "typeof", "undefined", "unsafe", "use", "using", "val", "var",
            "volatile", "where", "while", "with", "yield",
            // SQL uppercase/lowercase keywords
            "from", "join", "left", "right", "inner", "outer", "on", "group", "order", "by",
            "having", "limit", "offset", "insert", "into", "values", "update", "set", "delete",
            "create", "table", "alter", "drop", "index", "distinct", "union", "all", "exists"
    ));

    private static final Set<String> CONTROL_NO_CALL = new HashSet<>(List.of(
            "if", "for", "while", "switch", "catch", "return", "throw", "synchronized", "typeof",
            "sizeof", "match", "when", "elif", "with", "assert", "yield", "await", "new", "not", "and", "or"
    ));

    private static final Set<String> PRIMITIVE_TYPES = new HashSet<>(List.of(
            "boolean", "bool", "byte", "char", "double", "float", "int", "long", "short", "void",
            "str", "string", "number", "any", "never", "unknown",
            "i8", "i16", "i32", "i64", "i128", "isize", "u8", "u16", "u32", "u64", "u128", "usize",
            "f32", "f64", "int8", "int16", "int32", "int64", "uint", "uint8", "uint16", "uint32", "uint64",
            "float32", "float64", "rune", "size_t", "auto"
    ));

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
     * finalized paragraphs, and incrementally appending lines inside an open fenced code block.
     */
    static final class Incremental {
        private final List<Block> finalized = new ArrayList<>();
        private final StringBuilder openCodeBuf = new StringBuilder();
        private String lastSource = "";
        private List<Block> lastResult = List.of();
        private int consumedOffset;
        private String openFence;
        private String openLang = "";
        private int openIndent;
        private int scannedOffset;

        void reset() {
            finalized.clear();
            openCodeBuf.setLength(0);
            lastSource = "";
            lastResult = List.of();
            consumedOffset = 0;
            openFence = null;
            openLang = "";
            openIndent = 0;
            scannedOffset = 0;
        }

        List<Block> update(String markdown) {
            if (markdown == null || markdown.isEmpty()) {
                reset();
                return List.of();
            }
            if (markdown == lastSource || (markdown.length() == lastSource.length() && markdown.equals(lastSource))) {
                return lastResult;
            }
            if (markdown.length() < lastSource.length()
                    || !markdown.startsWith(lastSource)
                    || consumedOffset > markdown.length()) {
                reset();
            }
            lastSource = markdown;
            int len = markdown.length();

            // O(Δ) fast path while streaming inside an already-open fenced code block.
            if (openFence != null) {
                int pos = scannedOffset;
                boolean closedFence = false;
                while (pos < len) {
                    int nl = markdown.indexOf('\n', pos);
                    if (nl < 0) break;
                    int cleanEnd = (nl > pos && markdown.charAt(nl - 1) == '\r') ? nl - 1 : nl;
                    if (closes(markdown, pos, cleanEnd, openFence)) {
                        String codeText = stripTrailingNewline(openCodeBuf);
                        finalized.add(new Block(true, openLang, codeText));
                        openCodeBuf.setLength(0);
                        openFence = null;
                        openLang = "";
                        openIndent = 0;
                        consumedOffset = nl + 1;
                        scannedOffset = nl + 1;
                        closedFence = true;
                        break;
                    }
                    appendOutdented(openCodeBuf, markdown, pos, cleanEnd, openIndent);
                    openCodeBuf.append('\n');
                    pos = nl + 1;
                    scannedOffset = pos;
                }
                if (!closedFence) {
                    int tailEnd = (len > scannedOffset && markdown.charAt(len - 1) == '\r') ? len - 1 : len;
                    String codeText;
                    if (tailEnd > scannedOffset && closes(markdown, scannedOffset, tailEnd, openFence)) {
                        codeText = stripTrailingNewline(openCodeBuf);
                    } else if (tailEnd > scannedOffset) {
                        int savedLen = openCodeBuf.length();
                        appendOutdented(openCodeBuf, markdown, scannedOffset, tailEnd, openIndent);
                        codeText = openCodeBuf.toString();
                        openCodeBuf.setLength(savedLen);
                    } else {
                        codeText = stripTrailingNewline(openCodeBuf);
                    }
                    Block liveCode = new Block(true, openLang, codeText);
                    List<Block> combined = new ArrayList<>(finalized.size() + 1);
                    combined.addAll(finalized);
                    combined.add(liveCode);
                    lastResult = combined;
                    return combined;
                }
            }

            List<Block> tailBlocks = new ArrayList<>();
            OpenFenceInfo fenceInfo = new OpenFenceInfo();
            int[] advance = new int[]{0};
            if (consumedOffset < len) {
                splitSegmentRange(markdown, consumedOffset, len, tailBlocks, advance, fenceInfo);
            }

            // If a new fenced code block opened with a complete header line, freeze everything before it
            // and enter the O(Δ) open-code fast path so future lines never re-scan this code block.
            if (fenceInfo.active && fenceInfo.bodyStart > consumedOffset && fenceInfo.bodyStart <= len
                    && markdown.charAt(fenceInfo.bodyStart - 1) == '\n') {
                if (fenceInfo.fenceStart > consumedOffset) {
                    splitSegmentRange(markdown, consumedOffset, fenceInfo.fenceStart, finalized, null, null);
                    consumedOffset = fenceInfo.fenceStart;
                }
                openFence = fenceInfo.fence;
                openLang = fenceInfo.language;
                openIndent = fenceInfo.indent;
                openCodeBuf.setLength(0);
                int pos = fenceInfo.bodyStart;
                while (pos < len) {
                    int nl = markdown.indexOf('\n', pos);
                    if (nl < 0) break;
                    int cleanEnd = (nl > pos && markdown.charAt(nl - 1) == '\r') ? nl - 1 : nl;
                    appendOutdented(openCodeBuf, markdown, pos, cleanEnd, openIndent);
                    openCodeBuf.append('\n');
                    pos = nl + 1;
                }
                scannedOffset = pos;
                Block liveCode = tailBlocks.get(tailBlocks.size() - 1);
                List<Block> combined = new ArrayList<>(finalized.size() + 1);
                combined.addAll(finalized);
                combined.add(liveCode);
                lastResult = combined;
                return combined;
            }

            if (advance[0] > consumedOffset && tailBlocks.size() > 1) {
                splitSegmentRange(markdown, consumedOffset, advance[0], finalized, null, null);
                consumedOffset = advance[0];
                tailBlocks.clear();
                if (consumedOffset < len) {
                    splitSegmentRange(markdown, consumedOffset, len, tailBlocks, null, null);
                }
            }
            if (finalized.isEmpty()) {
                lastResult = tailBlocks;
                return tailBlocks;
            }
            List<Block> combined = new ArrayList<>(finalized.size() + tailBlocks.size());
            combined.addAll(finalized);
            combined.addAll(tailBlocks);
            lastResult = combined;
            return combined;
        }

        int consumedOffset() { return consumedOffset; }
    }

    private static final class OpenFenceInfo {
        boolean active;
        int fenceStart;
        int bodyStart;
        int indent;
        String fence = "";
        String language = "";
    }

    private static void splitSegment(String markdown, List<Block> out, int[] lastSafeCut) {
        splitSegmentRange(markdown, 0, markdown.length(), out, lastSafeCut, null);
    }

    private static void splitSegmentRange(String markdown, int startOffset, int len,
                                          List<Block> out, int[] lastSafeCut, OpenFenceInfo openInfo) {
        // Collect line spans [start, end, nextStart] without allocating regex arrays for huge strings.
        List<int[]> lines = new ArrayList<>();
        int pos = startOffset;
        while (pos <= len) {
            int nl = markdown.indexOf('\n', pos);
            int end = (nl < 0 || nl >= len) ? len : nl;
            int cleanEnd = (end > pos && markdown.charAt(end - 1) == '\r') ? end - 1 : end;
            int next = (nl < 0 || nl >= len) ? len : nl + 1;
            lines.add(new int[]{pos, cleanEnd, next});
            if (nl < 0 || nl >= len) break;
            pos = nl + 1;
        }
        StringBuilder part = new StringBuilder();
        String fence = null, language = "";
        int indent = 0;
        int fenceStart = 0, fenceBodyStart = 0;
        int safeCut = startOffset;
        for (int i = 0; i < lines.size(); i++) {
            int[] span = lines.get(i);
            if (fence == null) {
                String line = markdown.substring(span[0], span[1]);
                Matcher open = OPEN.matcher(line);
                if (open.matches()) {
                    prose(out, part);
                    indent = open.group(1).length();
                    fence = open.group(2);
                    language = open.group(3);
                    fenceStart = span[0];
                    fenceBodyStart = span[2];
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
                        String tableText = trimTrailingWhitespace(table);
                        out.add(new Block(false, "table", tableText));
                        // Only freeze a table once a complete non-table line (with newline) follows it.
                        if (j + 1 < lines.size()) safeCut = lines.get(j)[0];
                        i = j - 1;
                        continue;
                    }
                }
                // Split long prose at blank-line paragraph boundaries so streaming only reparses the tail.
                if (isBlankRange(markdown, span[0], span[1]) && part.length() >= PROSE_CHUNK_CHARS && i + 1 < lines.size()) {
                    prose(out, part);
                    safeCut = span[2];
                    continue;
                }
                part.append(markdown, span[0], span[1]).append('\n');
            } else if (closes(markdown, span[0], span[1], fence)) {
                code(out, language, part);
                fence = null;
                if (span[2] < len) safeCut = span[2];
            } else {
                appendOutdented(part, markdown, span[0], span[1], indent);
                part.append('\n');
            }
        }
        if (fence != null) {
            code(out, language, part);
            if (openInfo != null) {
                openInfo.active = true;
                openInfo.fenceStart = fenceStart;
                openInfo.bodyStart = fenceBodyStart;
                openInfo.indent = indent;
                openInfo.fence = fence;
                openInfo.language = language;
            }
        } else {
            prose(out, part);
        }
        if (lastSafeCut != null) lastSafeCut[0] = safeCut;
    }

    private static boolean isBlankRange(String s, int start, int end) {
        for (int i = start; i < end; i++) {
            if (s.charAt(i) > ' ') return false;
        }
        return true;
    }

    private static boolean closes(String line, String fence) {
        return closes(line, 0, line.length(), fence);
    }

    private static boolean closes(String s, int start, int end, String fence) {
        int i = start;
        while (i < end && s.charAt(i) <= ' ') i++;
        if (i - start > 3) return false;
        int j = end;
        while (j > i && s.charAt(j - 1) <= ' ') j--;
        if (j - i < fence.length()) return false;
        char fc = fence.charAt(0);
        for (int k = i; k < j; k++) {
            if (s.charAt(k) != fc) return false;
        }
        return true;
    }

    private static String outdent(String line, int indent) {
        int start = 0;
        while (start < indent && start < line.length() && line.charAt(start) == ' ') start++;
        return line.substring(start);
    }

    private static void appendOutdented(StringBuilder out, String s, int start, int end, int indent) {
        int skipped = 0;
        int i = start;
        while (skipped < indent && i < end && s.charAt(i) == ' ') {
            i++;
            skipped++;
        }
        if (i < end) out.append(s, i, end);
    }

    private static String trimTrailingWhitespace(StringBuilder sb) {
        int end = sb.length();
        while (end > 0 && Character.isWhitespace(sb.charAt(end - 1))) end--;
        return end == 0 ? "" : sb.substring(0, end);
    }

    private static String stripTrailingNewline(StringBuilder sb) {
        int len = sb.length();
        return (len > 0 && sb.charAt(len - 1) == '\n') ? sb.substring(0, len - 1) : sb.toString();
    }

    private static void prose(List<Block> blocks, StringBuilder part) {
        int start = 0;
        int len = part.length();
        while (start < len && part.charAt(start) == '\n') start++;
        int end = len;
        while (end > start && Character.isWhitespace(part.charAt(end - 1))) end--;
        if (end > start) blocks.add(new Block(false, "", part.substring(start, end)));
        part.setLength(0);
    }

    private static void code(List<Block> blocks, String language, StringBuilder part) {
        blocks.add(new Block(true, language, stripTrailingNewline(part)));
        part.setLength(0);
    }

    /**
     * Lightweight O(N) syntax tokenizer for fenced code cards.
     * Safe for incomplete streaming code and zero regex backtracking.
     */
    static List<SyntaxToken> highlight(String language, String code) {
        if (code == null || code.isEmpty() || code.length() > MAX_HIGHLIGHT_CHARS) {
            return Collections.emptyList();
        }
        String lang = language == null ? "" : language.trim().toLowerCase(Locale.ROOT);
        if ("text".equals(lang) || "txt".equals(lang) || "plain".equals(lang) || "diff".equals(lang)) {
            return Collections.emptyList();
        }
        boolean hashComment = isHashCommentLang(lang);
        boolean sqlMode = "sql".equals(lang);
        boolean dashComment = sqlMode || "lua".equals(lang) || "haskell".equals(lang) || "hs".equals(lang);
        boolean slashComment = !hashComment || lang.isEmpty() || (!"yaml".equals(lang) && !isPureHashLang(lang));
        boolean jsonMode = "json".equals(lang) || "jsonc".equals(lang);

        int n = code.length();
        List<SyntaxToken> tokens = new ArrayList<>(Math.min(Math.max(32, n / 8), 2048));
        int i = 0;
        while (i < n) {
            char c = code.charAt(i);

            // Line comment //
            if (slashComment && c == '/' && i + 1 < n && code.charAt(i + 1) == '/') {
                int end = code.indexOf('\n', i + 2);
                if (end < 0) end = n;
                tokens.add(new SyntaxToken(i, end, SYN_COMMENT));
                i = end;
                continue;
            }
            // Block comment /* ... */
            if (slashComment && c == '/' && i + 1 < n && code.charAt(i + 1) == '*') {
                int close = code.indexOf("*/", i + 2);
                int end = close < 0 ? n : close + 2;
                tokens.add(new SyntaxToken(i, end, SYN_COMMENT));
                i = end;
                continue;
            }
            // Hash comment # ... (Python, Shell, YAML, Ruby, TOML, Dockerfile, Makefile)
            if (hashComment && c == '#') {
                int end = code.indexOf('\n', i + 1);
                if (end < 0) end = n;
                tokens.add(new SyntaxToken(i, end, SYN_COMMENT));
                i = end;
                continue;
            }
            // SQL / Lua -- comment
            if (dashComment && c == '-' && i + 1 < n && code.charAt(i + 1) == '-') {
                int end = code.indexOf('\n', i + 2);
                if (end < 0) end = n;
                tokens.add(new SyntaxToken(i, end, SYN_COMMENT));
                i = end;
                continue;
            }
            // Triple-quoted strings """...""" or '''...'''
            if ((c == '"' || c == '\'') && i + 2 < n && code.charAt(i + 1) == c && code.charAt(i + 2) == c) {
                int j = i + 3;
                while (j < n) {
                    if (code.charAt(j) == '\\' && j + 1 < n) { j += 2; continue; }
                    if (code.charAt(j) == c && j + 2 < n && code.charAt(j + 1) == c && code.charAt(j + 2) == c) {
                        j += 3;
                        break;
                    }
                    j++;
                }
                tokens.add(new SyntaxToken(i, j, SYN_STRING));
                i = j;
                continue;
            }
            // Quoted string "...", '...', `...`
            if (c == '"' || c == '\'' || c == '`') {
                int j = i + 1;
                while (j < n) {
                    char ch = code.charAt(j);
                    if (ch == '\\' && j + 1 < n) { j += 2; continue; }
                    if (ch == c) { j++; break; }
                    if (ch == '\n' && c != '`') break;
                    j++;
                }
                int kind = SYN_STRING;
                if (jsonMode && c == '"') {
                    int k = j;
                    while (k < n && (code.charAt(k) == ' ' || code.charAt(k) == '\t')) k++;
                    if (k < n && code.charAt(k) == ':') kind = SYN_TYPE;
                }
                tokens.add(new SyntaxToken(i, j, kind));
                i = j;
                continue;
            }
            // Annotations / decorators (@Override, @Test, @dataclass)
            if (!jsonMode && c == '@' && i + 1 < n && isIdentStart(code.charAt(i + 1))) {
                int j = i + 2;
                while (j < n && (isIdentPart(code.charAt(j)) || code.charAt(j) == '.')) j++;
                tokens.add(new SyntaxToken(i, j, SYN_COMMENT));
                i = j;
                continue;
            }
            // Numbers (hex, binary, decimal, float)
            if (isDigit(c) && (i == 0 || !isIdentPart(code.charAt(i - 1)))) {
                int j = i + 1;
                if (c == '0' && j < n && (code.charAt(j) == 'x' || code.charAt(j) == 'X'
                        || code.charAt(j) == 'b' || code.charAt(j) == 'B')) {
                    j++;
                    while (j < n && (isHexDigit(code.charAt(j)) || code.charAt(j) == '_')) j++;
                } else {
                    while (j < n && (isDigit(code.charAt(j)) || code.charAt(j) == '_')) j++;
                    if (j + 1 < n && code.charAt(j) == '.' && isDigit(code.charAt(j + 1))) {
                        j++;
                        while (j < n && (isDigit(code.charAt(j)) || code.charAt(j) == '_')) j++;
                    }
                    if (j < n && (code.charAt(j) == 'e' || code.charAt(j) == 'E')) {
                        int exp = j + 1;
                        if (exp < n && (code.charAt(exp) == '+' || code.charAt(exp) == '-')) exp++;
                        if (exp < n && isDigit(code.charAt(exp))) {
                            j = exp + 1;
                            while (j < n && isDigit(code.charAt(j))) j++;
                        }
                    }
                    while (j < n && (code.charAt(j) == 'L' || code.charAt(j) == 'l'
                            || code.charAt(j) == 'f' || code.charAt(j) == 'F'
                            || code.charAt(j) == 'd' || code.charAt(j) == 'D'
                            || code.charAt(j) == 'u' || code.charAt(j) == 'U')) j++;
                }
                tokens.add(new SyntaxToken(i, j, SYN_NUMBER));
                i = j;
                continue;
            }
            // Identifiers, keywords, types, method calls
            if (isIdentStart(c)) {
                int j = i + 1;
                while (j < n && isIdentPart(code.charAt(j))) j++;
                int wordLen = j - i;
                if (jsonMode) {
                    if (wordLen == 4 || wordLen == 5) {
                        String word = code.substring(i, j);
                        if ("true".equals(word) || "false".equals(word) || "null".equals(word)) {
                            tokens.add(new SyntaxToken(i, j, SYN_KEYWORD));
                        }
                    }
                } else if (wordLen >= 2 && wordLen <= 12 && ((c >= 'a' && c <= 'z') || sqlMode)) {
                    String word = code.substring(i, j);
                    if (PRIMITIVE_TYPES.contains(word)) {
                        tokens.add(new SyntaxToken(i, j, SYN_TYPE));
                    } else if (KEYWORDS.contains(word) || (sqlMode && KEYWORDS.contains(word.toLowerCase(Locale.ROOT)))) {
                        tokens.add(new SyntaxToken(i, j, SYN_KEYWORD));
                    } else {
                        int k = j;
                        while (k < n && (code.charAt(k) == ' ' || code.charAt(k) == '\t')) k++;
                        boolean isCall = k < n && code.charAt(k) == '(' && !CONTROL_NO_CALL.contains(word);
                        if (isCall) {
                            tokens.add(new SyntaxToken(i, j, SYN_METHOD));
                        } else if (isTypeIdentifier(code, i, j)) {
                            tokens.add(new SyntaxToken(i, j, SYN_TYPE));
                        }
                    }
                } else {
                    int k = j;
                    while (k < n && (code.charAt(k) == ' ' || code.charAt(k) == '\t')) k++;
                    if (k < n && code.charAt(k) == '(') {
                        tokens.add(new SyntaxToken(i, j, SYN_METHOD));
                    } else if (isTypeIdentifier(code, i, j)) {
                        tokens.add(new SyntaxToken(i, j, SYN_TYPE));
                    }
                }
                i = j;
                continue;
            }
            i++;
        }
        return tokens;
    }

    private static boolean isHashCommentLang(String lang) {
        return switch (lang) {
            case "py", "python", "sh", "bash", "zsh", "shell", "powershell", "ps1",
                 "yml", "yaml", "toml", "rb", "ruby", "pl", "perl", "r",
                 "dockerfile", "makefile", "make", "cmake", "conf", "ini", "properties", "env", "" -> true;
            default -> false;
        };
    }

    private static boolean isPureHashLang(String lang) {
        return switch (lang) {
            case "py", "python", "sh", "bash", "zsh", "shell", "powershell", "ps1",
                 "yml", "yaml", "toml", "rb", "ruby", "dockerfile", "makefile", "make" -> true;
            default -> false;
        };
    }

    private static boolean isIdentStart(char c) {
        return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == '$';
    }

    private static boolean isIdentPart(char c) {
        return isIdentStart(c) || isDigit(c);
    }

    private static boolean isDigit(char c) {
        return c >= '0' && c <= '9';
    }

    private static boolean isHexDigit(char c) {
        return isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
    }

    /** Matches PascalCase type names (e.g. RecyclerView, Object, String) while ignoring ALL_CAPS constants. */
    private static boolean isTypeIdentifier(String src, int start, int end) {
        if (end - start < 2) return false;
        char first = src.charAt(start);
        if (first < 'A' || first > 'Z') return false;
        for (int i = start + 1; i < end; i++) {
            char ch = src.charAt(i);
            if (ch >= 'a' && ch <= 'z') return true;
        }
        return false;
    }
}
