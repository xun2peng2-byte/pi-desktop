package com.pi.desktop.review

import com.intellij.ide.util.PropertiesComponent
import com.intellij.openapi.project.Project
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.util.Locale

internal object PiSettings {
    private const val EXECUTABLE_KEY = "pi.jetbrains.executable"
    private const val AGENT_DIR_KEY = "pi.jetbrains.agentDir"
    private const val APPROVE_KEY = "pi.jetbrains.approveProjectResources"

    fun executable(): String? = PropertiesComponent.getInstance().getValue(EXECUTABLE_KEY)
        ?.takeIf { it.isNotBlank() }

    fun setExecutable(path: String) {
        PropertiesComponent.getInstance().setValue(EXECUTABLE_KEY, path)
    }

    fun agentDir(): String? = PropertiesComponent.getInstance().getValue(AGENT_DIR_KEY)
        ?.takeIf { it.isNotBlank() }

    fun approveProjectResources(project: Project): Boolean =
        PropertiesComponent.getInstance(project).getBoolean(APPROVE_KEY, false)

    fun setApproveProjectResources(project: Project, value: Boolean) {
        PropertiesComponent.getInstance(project).setValue(APPROVE_KEY, value)
    }
}

internal object PiExecutableResolver {
    fun resolve(): String {
        val configured = PiSettings.executable()
        if (!configured.isNullOrBlank()) {
            val path = Paths.get(configured)
            if (!Files.isRegularFile(path)) throw IllegalStateException("Pi 可执行文件不存在：$configured")
            return configured
        }
        return if (isWindows()) "pi.cmd" else "pi"
    }

    fun isWindows(): Boolean = System.getProperty("os.name").lowercase(Locale.ROOT).contains("win")
}

internal data class PiProcessOptions(
    val windows: Boolean,
    val comSpec: String,
    val approveProjectResources: Boolean,
)

internal object PiProcessCommand {
    fun build(
        executable: String,
        options: PiProcessOptions = PiProcessOptions(
            PiExecutableResolver.isWindows(),
            System.getenv("ComSpec") ?: "cmd.exe",
            false,
        ),
    ): List<String> {
        val args = buildList {
            add("--mode")
            add("rpc")
            add(if (options.approveProjectResources) "--approve" else "--no-approve")
        }
        if (!options.windows || !executable.endsWithBatchFile()) {
            return listOf(executable) + args
        }
        val command = listOf(executable) + args
        return listOf(
            options.comSpec,
            "/d",
            "/s",
            "/c",
            command.joinToString(" ") { windowsQuote(it) },
        )
    }

    private fun String.endsWithBatchFile(): Boolean =
        lowercase(Locale.ROOT).endsWith(".cmd") || lowercase(Locale.ROOT).endsWith(".bat")

    private fun windowsQuote(value: String): String =
        "\"${value.replace("\\", "\\\\").replace("\"", "\\\"")}\""
}

