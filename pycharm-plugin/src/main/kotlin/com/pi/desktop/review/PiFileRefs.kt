package com.pi.desktop.review

internal data class PiFileRef(val path: String, val line: Int) {
    override fun toString(): String = "$path:$line"
}

internal object PiFileRefs {
    // ponytail: 只认“路径:行号”，上限 6 个，去重保序
    internal const val MAX_REFS = 6
    private val REF = Regex("""(?<![\w:])([A-Za-z0-9_./\\-]+\.(?:py|kts|kt|java|tsx|ts|js|go|rs|md|xml|gradle|properties|ya?ml|json|sql|html|css))(:(?:\d+))?""")
    private val LINE_SUFFIX = Regex(""":(\d+)$""")

    fun extract(text: String): List<PiFileRef> {
        val seen = LinkedHashSet<PiFileRef>()
        for (match in REF.findAll(text)) {
            if (seen.size >= MAX_REFS) break
            val path = match.groupValues[1]
            val line = LINE_SUFFIX.find(match.value)?.groupValues?.get(1)?.toIntOrNull() ?: 1
            seen += PiFileRef(path, line)
        }
        return seen.toList()
    }
}
