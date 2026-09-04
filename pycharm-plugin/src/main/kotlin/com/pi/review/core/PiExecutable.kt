package com.pi.review.core

import com.intellij.util.EnvironmentUtil
import java.io.File
import java.nio.file.Files
import java.nio.file.Path
import java.util.Locale

/**
 * 找到 pi 可执行文件。
 *
 * 关键点：macOS 上从 Finder / Dock 启动的 IDE 拿不到登录 shell 的 PATH，
 * `System.getenv("PATH")` 里通常没有 ~/.npm-global/bin 之类的目录，
 * 所以必须用 [EnvironmentUtil]（它会去跑一次登录 shell 把环境捞回来）。
 */
internal object PiExecutable {

    val isWindows: Boolean = System.getProperty("os.name").lowercase(Locale.ROOT).contains("win")

    private val names: List<String> get() = if (isWindows) listOf("pi.cmd", "pi.exe", "pi.bat", "pi") else listOf("pi")

    class NotFound(message: String) : IllegalStateException(message)

    /** @param configured 用户在设置里手填的路径，为空则自动探测。 */
    fun resolve(configured: String?): String {
        if (!configured.isNullOrBlank()) {
            val path = Path.of(configured.trim())
            if (!Files.isRegularFile(path)) {
                throw NotFound("设置里的 Pi 路径不存在：$configured")
            }
            return path.toString()
        }
        return autoDetect() ?: throw NotFound(
            "PATH 里找不到 pi。请在「设置 → 工具 → Pi Review」中指定 pi 可执行文件路径。",
        )
    }

    /** 扫 PATH 和几个常见安装位置，找不到返回 null。 */
    fun autoDetect(): String? {
        val fromPath = searchPath()
        if (fromPath != null) return fromPath
        val home = System.getProperty("user.home") ?: return null
        val candidates = if (isWindows) {
            listOf(
                "$home\\AppData\\Roaming\\npm\\pi.cmd",
                "$home\\.bun\\bin\\pi.exe",
            )
        } else {
            listOf(
                "$home/.npm-global/bin/pi",
                "$home/.local/bin/pi",
                "$home/.bun/bin/pi",
                "$home/.volta/bin/pi",
                "/opt/homebrew/bin/pi",
                "/usr/local/bin/pi",
            )
        }
        return candidates.firstOrNull { isExecutableFile(Path.of(it)) }
    }

    private fun searchPath(): String? {
        val path = environment()["PATH"] ?: return null
        for (dir in path.split(File.pathSeparatorChar)) {
            if (dir.isBlank()) continue
            for (name in names) {
                val candidate = runCatching { Path.of(dir, name) }.getOrNull() ?: continue
                if (isExecutableFile(candidate)) return candidate.toString()
            }
        }
        return null
    }

    /** 登录 shell 的环境；IDE 从图形界面启动时这是唯一靠谱的来源。 */
    fun environment(): Map<String, String> =
        runCatching { EnvironmentUtil.getEnvironmentMap() }.getOrElse { System.getenv() }

    private fun isExecutableFile(path: Path): Boolean =
        runCatching { Files.isRegularFile(path) && Files.isExecutable(path) }.getOrDefault(false)
}
