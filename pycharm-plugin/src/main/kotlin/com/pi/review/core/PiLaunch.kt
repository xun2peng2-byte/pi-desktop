package com.pi.review.core

import java.util.Locale

internal data class PiLaunchOptions(
    val executable: String,
    val readOnly: Boolean = true,
    val approveProjectResources: Boolean = false,
    val extraSystemPrompt: String? = null,
    val model: String? = null,
    val thinkingLevel: String? = null,
    val windows: Boolean = PiExecutable.isWindows,
    val comSpec: String = System.getenv("ComSpec") ?: "cmd.exe",
)

internal object PiLaunch {

    fun command(options: PiLaunchOptions): List<String> {
        val args = buildList {
            add("--mode"); add("rpc")
            add(if (options.approveProjectResources) "--approve" else "--no-approve")
            if (options.readOnly) {
                add("--exclude-tools"); add(READONLY_DENYLIST)
                add("--append-system-prompt"); add(REVIEW_SYSTEM_PROMPT)
            }
            options.extraSystemPrompt?.takeIf { it.isNotBlank() }?.let {
                add("--append-system-prompt"); add(it)
            }
            options.model?.takeIf { it.isNotBlank() }?.let { add("--model"); add(it) }
            options.thinkingLevel?.takeIf { it.isNotBlank() }?.let { add("--thinking"); add(it) }
        }
        val full = listOf(options.executable) + args
        // Windows 上 JDK 不允许直接 spawn .cmd/.bat，必须经 cmd.exe
        if (!options.windows || !options.executable.isBatchFile()) return full
        return listOf(options.comSpec, "/d", "/s", "/c", full.joinToString(" ", transform = ::cmdQuote))
    }

    private fun String.isBatchFile(): Boolean =
        lowercase(Locale.ROOT).let { it.endsWith(".cmd") || it.endsWith(".bat") }

    /** cmd.exe 的引号规则：整体加引号，内部的 " 翻倍。不要动反斜杠，Windows 路径全是它。 */
    private fun cmdQuote(value: String): String = "\"" + value.replace("\"", "\"\"") + "\""

    const val READONLY_DENYLIST = "edit,write"

    // 只读 + 固定引用格式，是「点一下就能跳到代码」这个交互的前提
    const val REVIEW_SYSTEM_PROMPT = """你是在 PyCharm 里工作的代码审查助手，帮用户读懂和审查代码。

硬性要求：
1. 只读。绝不创建、修改、删除任何文件。要看内容就用 read/grep/find/ls，要看改动就用 bash 跑 git（如 `git diff`、`git log -p`）。
2. 每一个结论都必须给出位置，格式严格为 `相对路径:行号`（相对项目根目录，行号必填）。用户会直接点击它跳转。
3. 用中文回答。直接给结论，不要复述问题，不要客套。
4. 指出问题时在开头标级别：[阻断] / [建议] / [提示]。
5. 不要大段粘贴原代码，只引用关键的一到三行。用户在 IDE 里，代码就在眼前。"""
}
