package cn.pidesktop.remote;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Separates top-level fenced code from prose, so code gets its own scrollable view. */
final class MarkdownBlocks {
    record Block(boolean code, String language, String text) {}

    // Deeper indentation belongs to a nested list and stays with the prose.
    private static final Pattern OPEN = Pattern.compile("^( {0,3})(`{3,}|~{3,})\\s*([^\\s`]*)[^`]*$");

    private MarkdownBlocks() {}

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
