package com.pi.review.model

internal data class PiFileRef(val path: String, val line: Int) {
    override fun toString(): String = "$path:$line"
}

/**
 * 从回答文本里抠出 `相对路径:行号`。系统提示词强制模型用这个格式。
 *
 * 只认带行号、且扩展名在白名单里的形式：不然 `http://example.com:8080`
 * 会被当成「example.com 第 8080 行」。前置字符里必须排除 `:` 和 `/`，
 * 否则 URL 里的 `//example.com:8080` 还是能匹配上。
 */
internal object PiFileRefs {
    const val MAX_REFS = 10

    private const val EXT = "py|pyi|kt|kts|java|js|jsx|mjs|cjs|ts|tsx|vue|go|rs|rb|php|c|h|cc|cpp|hpp|cs|" +
        "swift|m|mm|scala|sh|bash|zsh|sql|html|htm|css|scss|less|json|yaml|yml|toml|ini|cfg|xml|gradle|" +
        "properties|md|txt|proto|tf|lua|pl|dart|ipynb"

    private val REF = Regex(
        """(?<![\w/:.\-])((?:[A-Za-z]:)?[\w.\-/\\]*[\w\-]+\.(?:$EXT)):(\d{1,7})(?::\d{1,5})?(?![\w])""",
    )

    fun extract(text: String): List<PiFileRef> {
        if (text.isEmpty()) return emptyList()
        val seen = LinkedHashSet<PiFileRef>()
        for (match in REF.findAll(text)) {
            val path = match.groupValues[1]
            if (path.length > 240) continue
            val line = match.groupValues[2].toIntOrNull() ?: continue
            seen += PiFileRef(path, line)
            if (seen.size >= MAX_REFS) break
        }
        return seen.toList()
    }
}
