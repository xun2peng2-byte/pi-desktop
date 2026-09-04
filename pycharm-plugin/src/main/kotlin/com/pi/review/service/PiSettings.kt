package com.pi.review.service

import com.intellij.openapi.components.BaseState
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.SimplePersistentStateComponent
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage
import com.intellij.openapi.components.service
import com.intellij.openapi.project.Project

/** 全局设置：可执行文件、会话目录、外观。 */
@Service(Service.Level.APP)
@State(name = "PiReviewSettings", storages = [Storage("pi-review.xml")])
internal class PiSettings : SimplePersistentStateComponent<PiSettings.State>(State()) {

    class State : BaseState() {
        var executablePath by string()
        var agentDir by string()
        var extraSystemPrompt by string()
        var showThinking by property(true)
        var showTools by property(true)
        /** 选中代码时在编辑器里浮出「解释/审查」小按钮。 */
        var showSelectionHint by property(true)
        var fontScale by property(100)
        var defaultModel by string()
        var defaultThinkingLevel by string()
    }

    companion object {
        fun get(): PiSettings = service()
    }
}

/** 项目级设置：只读开关、项目资源信任、当前模型。跟着项目走，不同项目可以不一样。 */
@Service(Service.Level.PROJECT)
@State(name = "PiReviewProject", storages = [Storage("pi-review.xml")])
internal class PiProjectSettings : SimplePersistentStateComponent<PiProjectSettings.State>(State()) {

    class State : BaseState() {
        /** 默认只读：这个插件是拿来看代码的，不该改文件。 */
        var readOnly by property(true)
        var approveProjectResources by property(false)
        var model by string()
        var thinkingLevel by string()
    }

    companion object {
        fun get(project: Project): PiProjectSettings = project.service()
    }
}
