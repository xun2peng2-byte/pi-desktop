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
    private const val READONLY_KEY = "pi.jetbrains.readOnly"

    fun isReadOnly(project: Project): Boolean =
        PropertiesComponent.getInstance(project).getBoolean(READONLY_KEY, true)

    fun setReadOnly(project: Project, value: Boolean) {
        PropertiesComponent.getInstance(project).setValue(READONLY_KEY, value)
    }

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
    val readOnly: Boolean = false,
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
            if (options.readOnly) {
                add("--exclude-tools")
                add("edit,write")
                add("--append-system-prompt")
                add(READONLY_SYSTEM_PROMPT)
            }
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

    // ponytail: 短到刚好够用；引用格式约束给“引用跳转”按钮供料
    internal const val READONLY_SYSTEM_PROMPT =
        "你是 PyCharm 里的只读代码理解助手。只做只读分析，绝不创建、修改、删除文件。用中文简明回答，分点列出，引用位置时使用 `相对路径:行号` 格式。"

    private fun windowsQuote(value: String): String =
        "\"${value.replace("\\", "\\\\").replace("\"", "\\\"")}\""
}

