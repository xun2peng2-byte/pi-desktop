package com.pi.review.model

/**
 * 提示词。原则：**不把代码塞给模型，让模型自己去读**。
 *
 * 编辑器里选中的一小段可以直接带上（模型不用再猜我在看哪儿），
 * 但整文件、整 diff 一律只给路径，由 pi 用只读工具自取——
 * 既省 token，也避免选区截断带来的误判。
 */
internal object PiPrompts {

    private const val RULES = """
输出要求：
- 每条结论都以 [阻断]/[建议]/[提示] 开头，紧跟 `相对路径:行号`，再写问题和修法，一条一行。
- 重点看：逻辑与边界条件、空值与异常路径、并发与资源释放、错误处理、安全（注入/越权/硬编码密钥）、与既有实现重复。
- 没有问题就直说没有问题，不要为了凑数编。
- 结尾用一句话给总体判断。"""

    fun reviewChanges(files: List<String>): String = buildString {
        append("请 review 本次未提交的改动。\n\n")
        if (files.isEmpty()) {
            append("先用 `git status --short` 找出改动文件。\n")
        } else {
            append("改动文件（${files.size} 个）：\n")
            files.take(60).forEach { append("- ").append(it).append('\n') }
            if (files.size > 60) append("- …其余 ${files.size - 60} 个\n")
        }
        append("\n先跑 `git diff --stat`，再逐个 `git diff -- <文件>` 看清改了什么；上下文不够就 read 原文件。")
        append(RULES)
    }

    fun reviewCommitRange(base: String): String =
        "请 review 当前分支相对 `$base` 的全部改动。\n\n" +
            "先跑 `git diff $base...HEAD --stat` 摸清范围，再逐个文件看 diff。$RULES"

    fun reviewFile(path: String): String =
        "请 review 文件 `$path`。先 read 全文，再给结论。$RULES"

    fun reviewSelection(context: PiEditorContext): String =
        "请 review 下面这段代码（${context.location}）。需要更多上下文就自己 read 周边。$RULES" +
            snippet(context)

    fun explain(context: PiEditorContext): String =
        "请解释这段代码（${context.location}）：它做什么、关键逻辑怎么走、有什么坑。\n" +
            "分点说，引用位置用 `相对路径:行号`。不要逐行翻译代码。" + snippet(context)

    fun trace(context: PiEditorContext): String =
        "以 ${context.location} 处的符号为起点，追一下调用关系：定义在哪、谁调用它、它又调用了谁。\n" +
            "用 grep/find 自己找，给出 `相对路径:行号` 清单并简述调用链。" + snippet(context)

    fun analyzeStack(context: PiEditorContext): String =
        "分析下面的报错/调用栈：根因是什么、关键帧代表什么、从哪个文件开始顺藤摸瓜。\n" +
            "给出 `相对路径:行号`。" + snippet(context)

    fun summarizeFile(path: String): String =
        "请总结 `$path` 的职责、主要结构和对外接口。自己 read，不要让我贴。\n" +
            "分点说明，关键位置给 `相对路径:行号`。"

    fun ask(question: String, context: PiEditorContext?): String {
        if (context == null) return question
        val head = question.ifBlank { "看看这段代码" }
        return head + "\n\n当前位置：`${context.location}`" + snippet(context)
    }

    /** 选区太长就截断并注明——一次贴几万字既慢又贵，而且模型能自己 read。 */
    private fun snippet(context: PiEditorContext): String {
        val code = context.selection ?: return "\n\n当前文件：`${context.relativePath}`（光标在第 ${context.startLine} 行），需要看内容请自行 read。"
        val body = code.take(MAX_SNIPPET)
        val note = if (code.length > MAX_SNIPPET) "\n（选区过长已截断，完整内容请自行 read）" else ""
        return "\n\n```${context.language}\n$body\n```$note"
    }

    const val MAX_SNIPPET = 6000
}
