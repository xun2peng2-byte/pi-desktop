package com.pi.desktop.review

import com.google.gson.JsonObject
import com.intellij.diff.DiffContentFactory
import com.intellij.diff.DiffManager
import com.intellij.diff.requests.SimpleDiffRequest
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.LocalFileSystem
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.ConcurrentHashMap

internal data class PiFileChange(
    val path: Path,
    val before: String?,
    val after: String?,
)

internal class PiChangeTracker(private val project: Project) {
    private val beforeByCall = ConcurrentHashMap<String, Path>()
    private val beforeByPath = ConcurrentHashMap<Path, FileSnapshot>()
    private val changes = ConcurrentHashMap<Path, PiFileChange>()

    fun start(callId: String, toolName: String, args: JsonObject?) {
        if (toolName != "edit" && toolName != "write") return
        val path = pathFrom(args) ?: return
        beforeByPath.putIfAbsent(path, FileSnapshot(read(path)))
        beforeByCall[callId] = path
    }

    fun end(callId: String): PiFileChange? {
        val path = beforeByCall.remove(callId) ?: return null
        val before = beforeByPath[path]?.content
        LocalFileSystem.getInstance().refreshAndFindFileByPath(path.toString())
        val change = PiFileChange(path, before, read(path))
        changes[path] = change
        return change
    }

    fun all(): List<PiFileChange> = changes.values.sortedBy { it.path.toString() }

    fun clear() {
        beforeByCall.clear()
        beforeByPath.clear()
        changes.clear()
    }

    fun finish() {
        beforeByCall.clear()
        beforeByPath.clear()
    }

    fun showDiff(change: PiFileChange) {
        val factory = DiffContentFactory.getInstance()
        val request = SimpleDiffRequest(
            change.path.fileName?.toString() ?: change.path.toString(),
            factory.create(project, change.before.orEmpty()),
            factory.create(project, change.after.orEmpty()),
            "修改前",
            "当前文件",
        )
        DiffManager.getInstance().showDiff(project, request)
    }

    private fun pathFrom(args: JsonObject?): Path? {
        val value = args?.string("path") ?: args?.string("filePath") ?: args?.string("file_path") ?: return null
        val path = Path.of(value)
        return if (path.isAbsolute) path.normalize() else Path.of(project.basePath ?: ".").resolve(path).normalize()
    }

    private fun read(path: Path): String? = runCatching { Files.readString(path) }.getOrNull()

    private data class FileSnapshot(val content: String?)
}

