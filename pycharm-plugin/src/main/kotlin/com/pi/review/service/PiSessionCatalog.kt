package com.pi.review.service

import com.intellij.openapi.project.Project
import com.intellij.ui.ColoredListCellRenderer
import com.intellij.ui.SimpleTextAttributes
import com.intellij.util.text.DateFormatUtil
import com.pi.review.core.obj
import com.pi.review.core.parseJsonObject
import com.pi.review.core.str
import java.nio.file.Files
import java.nio.file.Path
import javax.swing.ListCellRenderer

internal data class PiSessionSummary(
    val file: Path,
    val title: String,
    val timestamp: String,
    val modified: Long,
) {
    override fun toString(): String = title
}

/**
 * 列出这个项目的历史会话。
 *
 * 目录优先从 `get_state` 返回的 `sessionFile` 反推（最可靠），
 * 拿不到才退回按项目路径拼目录名的老办法。
 */
internal object PiSessionCatalog {

    fun list(project: Project, currentSessionFile: String?): List<PiSessionSummary> {
        val directory = directory(project, currentSessionFile) ?: return emptyList()
        if (!Files.isDirectory(directory)) return emptyList()
        return runCatching {
            Files.list(directory).use { files ->
                files.filter { it.fileName.toString().endsWith(".jsonl") }
                    .map(::summarize)
                    .sorted(compareByDescending { it.modified })
                    .limit(MAX_SESSIONS)
                    .toList()
            }
        }.getOrDefault(emptyList())
    }

    fun renderer(): ListCellRenderer<PiSessionSummary> = object : ColoredListCellRenderer<PiSessionSummary>() {
        override fun customizeCellRenderer(
            list: javax.swing.JList<out PiSessionSummary>,
            value: PiSessionSummary?,
            index: Int,
            selected: Boolean,
            focused: Boolean,
        ) {
            if (value == null) return
            append(value.title)
            if (value.timestamp.isNotBlank()) append("   " + value.timestamp, SimpleTextAttributes.GRAYED_ATTRIBUTES)
            toolTipText = value.file.toString()
        }
    }

    private fun directory(project: Project, currentSessionFile: String?): Path? {
        currentSessionFile?.takeIf { it.isNotBlank() }?.let { file ->
            runCatching { Path.of(file).parent }.getOrNull()?.let { return it }
        }
        val root = project.basePath ?: return null
        val normalized = Path.of(root).toAbsolutePath().normalize().toString()
        val safe = normalized.removePrefix("/").removePrefix("\\").replace(Regex("[/\\\\:]+"), "-")
        val base = PiSettings.get().state.agentDir?.takeIf { it.isNotBlank() }?.let(Path::of)
            ?: Path.of(System.getProperty("user.home"), ".pi", "agent")
        return base.resolve("sessions").resolve("--$safe--")
    }

    private fun summarize(file: Path): PiSessionSummary {
        var name: String? = null
        var firstPrompt: String? = null
        runCatching {
            Files.newBufferedReader(file).useLines { lines ->
                for (line in lines.take(MAX_HEADER_LINES)) {
                    val value = parseJsonObject(line) ?: continue
                    if (name == null) name = value.str("name")
                    if (firstPrompt == null) {
                        val message = value.obj("message")
                        if (message?.str("role") == "user") firstPrompt = text(message)
                    }
                    if (name != null && firstPrompt != null) break
                }
            }
        }
        val modified = runCatching { Files.getLastModifiedTime(file).toMillis() }.getOrDefault(0L)
        val label = name?.takeIf { it.isNotBlank() }
            ?: firstPrompt?.trim()?.takeIf { it.isNotBlank() }?.take(MAX_TITLE)
            ?: file.fileName.toString()
        val stamp = if (modified > 0) DateFormatUtil.formatPrettyDateTime(modified) else ""
        return PiSessionSummary(file, label.replace('\n', ' ').trim(), stamp, modified)
    }

    private fun text(message: com.google.gson.JsonObject): String {
        val content = message.get("content") ?: return ""
        if (content.isJsonPrimitive) return content.asString
        if (!content.isJsonArray) return ""
        return content.asJsonArray.joinToString(" ") { part ->
            if (part.isJsonObject) part.asJsonObject.str("text").orEmpty() else ""
        }
    }

    private const val MAX_HEADER_LINES = 40
    private const val MAX_TITLE = 70
    private const val MAX_SESSIONS = 50L
}
