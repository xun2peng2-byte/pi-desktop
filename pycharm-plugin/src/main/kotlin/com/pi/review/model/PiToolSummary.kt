package com.pi.review.model

import com.google.gson.JsonObject
import com.pi.review.core.int
import com.pi.review.core.str

/**
 * 把工具调用参数压成一行摘要。工具卡片默认折叠，只显示这一行，
 * 展开才看完整参数和输出——review 时刷屏的 JSON 是纯粹的噪音。
 */
internal object PiToolSummary {

    fun of(toolName: String, args: JsonObject?): String {
        if (args == null) return ""
        val summary = when (toolName) {
            "read" -> {
                val path = args.str("path").orEmpty()
                val offset = args.int("offset")
                val limit = args.int("limit")
                if (offset != null) "$path:$offset${limit?.let { "+$it" } ?: ""}" else path
            }
            "grep" -> buildString {
                append(args.str("pattern").orEmpty())
                args.str("glob")?.let { append("  in ").append(it) }
                args.str("path")?.let { append("  @").append(it) }
            }
            "find" -> buildString {
                append(args.str("pattern").orEmpty())
                args.str("path")?.let { append("  @").append(it) }
            }
            "ls" -> args.str("path") ?: "."
            "bash", "powershell" -> args.str("command").orEmpty()
            "edit", "write" -> args.str("path") ?: args.str("filePath").orEmpty()
            else -> args.entrySet()
                .firstOrNull { it.value.isJsonPrimitive }
                ?.let { it.value.asString }
                .orEmpty()
        }
        return summary.replace('\n', ' ').trim().take(MAX_SUMMARY)
    }

    /** 工具卡片标题上的中文动词，比裸工具名好读。 */
    fun label(toolName: String): String = when (toolName) {
        "read" -> "读取"
        "grep" -> "搜索"
        "find" -> "查找文件"
        "ls" -> "列目录"
        "bash" -> "执行"
        "powershell" -> "执行"
        "edit" -> "修改"
        "write" -> "写入"
        else -> toolName
    }

    private const val MAX_SUMMARY = 160
}
