package com.pi.desktop.review

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.nio.file.Files
import java.nio.file.Path
import java.util.Comparator

internal data class PiSessionSummary(
    val file: Path,
    val title: String,
    val modified: Long,
) {
    override fun toString(): String = title
}

internal object PiSessionCatalog {
    fun list(projectRoot: Path): List<PiSessionSummary> {
        val directory = sessionDirectory(projectRoot)
        if (!Files.isDirectory(directory)) return emptyList()
        return Files.list(directory).use { files ->
            files.filter { it.fileName.toString().endsWith(".jsonl") }
                .map { file -> summary(file) }
                .sorted(Comparator.comparingLong<PiSessionSummary> { it.modified }.reversed())
                .toList()
        }
    }

    private fun summary(file: Path): PiSessionSummary {
        var name: String? = null
        var firstPrompt: String? = null
        runCatching {
            Files.newBufferedReader(file).useLines { lines ->
                lines.take(MAX_HEADER_LINES).forEach { line ->
                    val value = JsonParser.parseString(line).asJsonObject
                    name = name ?: value.string("name")
                    val message = value.objectValue("message")
                    if (firstPrompt == null && message?.string("role") == "user") firstPrompt = messageText(message)
                }
            }
        }
        val modified = runCatching { Files.getLastModifiedTime(file).toMillis() }.getOrDefault(0L)
        val title = name?.takeIf { it.isNotBlank() } ?: firstPrompt?.take(MAX_TITLE_LENGTH)?.ifBlank { file.fileName.toString() }
            ?: file.fileName.toString()
        return PiSessionSummary(file, title, modified)
    }

    private fun sessionDirectory(projectRoot: Path): Path {
        val resolved = projectRoot.toAbsolutePath().normalize().toString()
        val safe = resolved.removePrefix("/").removePrefix("\\").replace(Regex("[/\\\\:]+"), "-")
        val base = PiSettings.agentDir()?.let(Path::of) ?: Path.of(System.getProperty("user.home"), ".pi", "agent")
        return base.resolve("sessions").resolve("--$safe--")
    }

    private fun messageText(message: JsonObject): String {
        val content = message.get("content") ?: return ""
        if (content.isJsonPrimitive) return content.asString
        if (!content.isJsonArray) return content.toString()
        return content.asJsonArray.joinToString("") { part ->
            if (!part.isJsonObject) return@joinToString part.toString()
            part.asJsonObject.string("text").orEmpty()
        }
    }

    private const val MAX_HEADER_LINES = 20
    private const val MAX_TITLE_LENGTH = 80
}

