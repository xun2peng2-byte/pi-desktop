package com.pi.review.ui

import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.ui.content.ContentFactory

internal class PiToolWindowFactory : ToolWindowFactory, DumbAware {
    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val panel = PiPanel(project)
        val content = ContentFactory.getInstance().createContent(panel, "", false)
        content.setDisposer(panel)
        content.preferredFocusableComponent = panel
        toolWindow.contentManager.addContent(content)
        PiToolWindow.register(project, panel)
    }
}

/** 让编辑器里的 action 能拿到已经创建好的面板。 */
internal object PiToolWindow {
    private val panels = java.util.concurrent.ConcurrentHashMap<Project, PiPanel>()

    fun register(project: Project, panel: PiPanel) {
        panels[project] = panel
        com.intellij.openapi.util.Disposer.register(panel) { panels.remove(project) }
    }

    fun get(project: Project): PiPanel? = panels[project]

    /** 打开工具窗口并在它就绪后执行动作。 */
    fun show(project: Project, action: (PiPanel) -> Unit) {
        val manager = com.intellij.openapi.wm.ToolWindowManager.getInstance(project)
        val window = manager.getToolWindow(PiPanel.TOOL_WINDOW_ID) ?: return
        window.activate({
            val panel = get(project)
            // 首次激活时内容可能还在创建，晚一拍再试一次
            if (panel != null) action(panel)
            else com.intellij.openapi.application.ApplicationManager.getApplication()
                .invokeLater { get(project)?.let(action) }
        }, true, true)
    }
}
