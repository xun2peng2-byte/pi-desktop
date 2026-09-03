package com.pi.desktop.review

import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.wm.ToolWindowManager

/**
 * 看代码向快捷操作：只读理解，不写代码。同一个类按 action id 选择预设提示词。
 */
class PiPresetAction : AnAction(), DumbAware {
    override fun update(event: AnActionEvent) {
        val editor = event.getData(CommonDataKeys.EDITOR)
        val id = ActionManager.getInstance().getId(this)
        event.presentation.isEnabledAndVisible = event.project != null &&
            (id == ACTION_FOCUS || id == ACTION_SUMMARIZE || editor != null)
    }

    override fun actionPerformed(event: AnActionEvent) {
        val project = event.project ?: return
        val editor = event.getData(CommonDataKeys.EDITOR)
        val service = project.getService(PiReviewProjectService::class.java)
        ToolWindowManager.getInstance(project).getToolWindow(TOOL_WINDOW_ID)?.show {
            when (ActionManager.getInstance().getId(this)) {
                ACTION_EXPLAIN -> service.askSelection(editor, PRESET_EXPLAIN, submitImmediately = true)
                ACTION_SUMMARIZE -> service.askSelection(editor, PRESET_SUMMARIZE, submitImmediately = true)
                ACTION_TRACE -> service.askSelection(editor, PRESET_TRACE, submitImmediately = true)
                ACTION_STACK -> service.askSelection(editor, PRESET_STACK, submitImmediately = true)
                ACTION_FOCUS -> {
                    service.askSelection(editor)
                    service.focusComposer()
                }
                else -> service.askSelection(editor)
            }
        }
    }

    companion object {
        const val TOOL_WINDOW_ID = "Pi"
        const val ACTION_FOCUS = "Pi.Focus"
        const val ACTION_EXPLAIN = "Pi.Explain"
        const val ACTION_SUMMARIZE = "Pi.Summarize"
        const val ACTION_TRACE = "Pi.Trace"
        const val ACTION_STACK = "Pi.Stack"
        private const val READONLY = "只做只读分析，不修改任何文件。用中文简明回答，分点列出，引用位置用 `相对路径:行号` 格式。"

        // ponytail: 总结文件只传路径不贴全文，agent 用只读工具自己读，省 token
        const val PRESET_EXPLAIN = "请解释这段代码的作用、关键逻辑和潜在风险。$READONLY"
        const val PRESET_SUMMARIZE = "请总结当前文件的职责、主要结构和对外接口；如需看全文请用只读工具自行读取，不要让我贴。$READONLY"
        const val PRESET_TRACE = "请找出选中符号的定义位置、有哪些调用方、它又调用了谁，列出 `相对路径:行号` 清单并简述调用链。$READONLY"
        const val PRESET_STACK = "请分析选区中的报错或调用栈：指出根因、关键帧的含义，以及从哪里开始顺藤摸瓜看代码。$READONLY"
    }
}
