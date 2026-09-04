package com.pi.review.service

import com.intellij.openapi.fileChooser.FileChooser
import com.intellij.openapi.fileChooser.FileChooserDescriptorFactory
import com.intellij.openapi.options.BoundConfigurable
import com.intellij.openapi.ui.DialogPanel
import com.intellij.openapi.ui.TextFieldWithBrowseButton
import com.intellij.ui.dsl.builder.AlignX
import com.intellij.ui.dsl.builder.bindIntText
import com.intellij.ui.dsl.builder.bindSelected
import com.intellij.ui.dsl.builder.bindText
import com.intellij.ui.dsl.builder.panel
import com.intellij.ui.components.JBTextArea
import com.pi.review.core.PiExecutable

internal class PiConfigurable : BoundConfigurable("Pi Review") {

    override fun apply() {
        super.apply()
        // 字号、是否显示思考过程这些改完要立刻反映到已经打开的面板上
        com.intellij.openapi.project.ProjectManager.getInstance().openProjects.forEach { project ->
            com.pi.review.ui.PiToolWindow.get(project)?.refreshAppearance()
        }
    }

    override fun createPanel(): DialogPanel {
        val state = PiSettings.get().state
        val executableField = TextFieldWithBrowseButton().apply {
            addActionListener {
                val descriptor = FileChooserDescriptorFactory.singleFile().withTitle("选择 pi 可执行文件")
                FileChooser.chooseFile(descriptor, null, null)?.let { text = it.path }
            }
        }
        val systemPrompt = JBTextArea(4, 40).apply {
            lineWrap = true
            wrapStyleWord = true
        }

        return panel {
            group("Pi 命令行") {
                row("可执行文件：") {
                    cell(executableField)
                        .align(AlignX.FILL)
                        .bindText({ state.executablePath.orEmpty() }, { state.executablePath = it.trim() })
                        .comment("留空则从 PATH 和常见安装位置自动查找。")
                }
                row("") {
                    button("自动探测") {
                        val found = PiExecutable.autoDetect()
                        executableField.text = found.orEmpty()
                        if (found == null) {
                            com.intellij.openapi.ui.Messages.showWarningDialog(
                                "没找到 pi。先确认命令行里 `pi --version` 能跑通。",
                                "自动探测失败",
                            )
                        }
                    }
                }
                row("会话目录：") {
                    textField()
                        .align(AlignX.FILL)
                        .bindText({ state.agentDir.orEmpty() }, { state.agentDir = it.trim() })
                        .comment("对应环境变量 PI_CODING_AGENT_DIR，留空用 Pi 默认目录。")
                }
            }

            group("提示词") {
                row {
                    cell(systemPrompt)
                        .align(AlignX.FILL)
                        .bindText({ state.extraSystemPrompt.orEmpty() }, { state.extraSystemPrompt = it })
                        .comment("追加到系统提示词末尾，用来固化你的团队规范。只读模式的规则已内置，这里不用重复写。")
                }
            }

            group("界面") {
                row {
                    checkBox("显示思考过程")
                        .bindSelected({ state.showThinking }, { state.showThinking = it })
                }
                row {
                    checkBox("显示工具调用")
                        .bindSelected({ state.showTools }, { state.showTools = it })
                }
                row {
                    checkBox("选中代码时显示浮动按钮")
                        .bindSelected({ state.showSelectionHint }, { state.showSelectionHint = it })
                        .comment("在选区末尾浮出「解释 / 审查」小胶囊，点一下直接进侧栏。")
                }
                row("对话区字号：") {
                    intTextField(70..180)
                        .bindIntText({ state.fontScale }, { state.fontScale = it })
                        .comment("百分比，100 表示跟随 IDE 字号。")
                }
            }

            group("默认值") {
                row("默认模型：") {
                    textField()
                        .align(AlignX.FILL)
                        .bindText({ state.defaultModel.orEmpty() }, { state.defaultModel = it.trim() })
                        .comment("形如 anthropic/claude-sonnet-5，留空用 Pi 自己的默认模型。")
                }
                row("默认思考等级：") {
                    textField()
                        .bindText({ state.defaultThinkingLevel.orEmpty() }, { state.defaultThinkingLevel = it.trim() })
                        .comment("off / minimal / low / medium / high / xhigh / max")
                }
            }
        }
    }
}
