package com.pi.review.ui

import com.google.gson.JsonArray
import com.intellij.ide.DataManager
import com.intellij.icons.AllIcons
import com.intellij.ide.BrowserUtil
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.Disposable
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.actionSystem.ActionPlaces
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.DefaultActionGroup
import com.intellij.openapi.actionSystem.ToggleAction
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.colors.EditorColorsListener
import com.intellij.openapi.editor.colors.EditorColorsManager
import com.intellij.openapi.editor.colors.EditorColorsScheme
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.options.ShowSettingsUtil
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.ui.popup.JBPopupFactory
import com.intellij.openapi.vcs.changes.ChangeListManager
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFileManager
import com.intellij.ui.components.JBLabel
import com.intellij.util.ui.AsyncProcessIcon
import com.intellij.util.ui.JBUI
import com.intellij.util.ui.UIUtil
import com.intellij.ide.ui.LafManagerListener
import com.pi.review.core.PiLifecycle
import com.pi.review.model.PiContext
import com.pi.review.model.PiEditorContext
import com.pi.review.model.PiPrompts
import com.pi.review.model.PiOps
import com.pi.review.model.PiRuntime
import com.pi.review.service.PiConfigurable
import com.pi.review.service.PiModelChoice
import com.pi.review.service.PiProjectSettings
import com.pi.review.service.PiSessionCatalog
import com.pi.review.service.PiSessionListener
import com.pi.review.service.PiSessionService
import com.pi.review.service.PiSessionState
import com.pi.review.service.PiSettings
import com.pi.review.service.PiUsage
import java.awt.BorderLayout
import java.awt.datatransfer.StringSelection
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import javax.swing.JPanel
import javax.swing.SwingUtilities

/**
 * 工具窗口的内容：工具栏 + 对话区 + 状态条 + 输入区。
 *
 * 面板只做「把服务的事件画出来」和「把用户操作转成服务调用」，
 * 不碰 RPC，也不解析事件。
 */
internal class PiPanel(private val project: Project) : JPanel(BorderLayout()), Disposable, PiSessionListener, PiChatBridge {

    private val service = PiSessionService.get(project)
    private val chat = PiChatView.create(this, this)
    private val statusLabel = JBLabel().apply {
        font = JBUI.Fonts.smallFont()
        foreground = UIUtil.getContextHelpForeground()
        border = JBUI.Borders.empty(2, 10, 2, 10)
    }
    private val spinner = AsyncProcessIcon("pi-busy").apply { isVisible = false }
    private val composer = PiComposer(
        onSubmit = ::submit,
        onStop = ::abort,
        onAttachContext = { attachContext(null) },
        onClearContext = { setContext(null) },
        onEscape = ::focusEditor,
    )

    private var context: PiEditorContext? = null
    private var runtime = PiRuntime()
    private var sessionState = PiSessionState()
    private var usage = PiUsage()
    private var lifecycleMessage: String? = null

    init {
        add(buildToolbar(), BorderLayout.NORTH)
        add(chat.component, BorderLayout.CENTER)
        add(
            JPanel(BorderLayout()).apply {
                isOpaque = false
                add(
                    JPanel(BorderLayout()).apply {
                        isOpaque = false
                        border = JBUI.Borders.customLineTop(JBUI.CurrentTheme.CustomFrameDecorations.separatorForeground())
                        add(statusLabel, BorderLayout.CENTER)
                        add(
                            JPanel(BorderLayout()).apply {
                                isOpaque = false
                                border = JBUI.Borders.emptyRight(8)
                                add(spinner, BorderLayout.CENTER)
                            },
                            BorderLayout.EAST,
                        )
                    },
                    BorderLayout.NORTH,
                )
                add(composer, BorderLayout.CENTER)
            },
            BorderLayout.SOUTH,
        )

        com.intellij.openapi.util.Disposer.register(this, spinner)
        service.addListener(this, this)
        subscribeThemeChanges()
        renderStatus()
        // 失败会通过 onLifecycle 走到对话流里，这里不再重复提示
        service.connect()
    }

    // --- 外部入口 -----------------------------------------------------------

    fun attachContext(editor: Editor?) {
        setContext(PiContext.read(project, editor))
    }

    /** 编辑器里的快捷操作走这里：带上上下文，按需要直接发。 */
    fun runWithContext(editor: Editor?, prompt: (PiEditorContext) -> String, submitNow: Boolean) {
        val value = PiContext.read(project, editor)
        if (value == null) {
            notice("当前没有打开的文件")
            return
        }
        setContext(value)
        val text = prompt(value)
        if (submitNow) submit(text, keepContext = false) else composer.text = text
        composer.focusInput()
    }

    fun focusComposer() = composer.focusInput()

    /** 设置里改了字号或显示开关之后调用。 */
    fun refreshAppearance() {
        chat.applyTheme()
        val settings = PiSettings.get().state
        chat.configure(settings.showThinking, settings.showTools)
    }

    // --- 会话动作 -----------------------------------------------------------

    private fun submit(text: String) = submit(text, keepContext = true)

    private fun submit(text: String, keepContext: Boolean) {
        val message = if (keepContext) PiPrompts.ask(text, context) else text
        if (message.isBlank()) return
        val steering = runtime.streaming
        service.submit(message, steering).report()
        if (keepContext) setContext(null)
    }

    private fun abort() {
        service.abort().report()
    }

    private fun reviewChanges() {
        val files = changedFiles()
        submit(PiPrompts.reviewChanges(files), keepContext = false)
    }

    private fun changedFiles(): List<String> = runCatching {
        val base = project.basePath?.let(Path::of)
        ChangeListManager.getInstance(project).affectedFiles.mapNotNull { file ->
            val path = Path.of(file.path)
            base?.let { runCatching { it.relativize(path).toString() }.getOrNull() } ?: file.name
        }.distinct()
    }.getOrDefault(emptyList())

    private fun reviewCurrentFile() {
        val value = PiContext.read(project, null)
        if (value == null) {
            notice("当前没有打开的文件")
            return
        }
        submit(PiPrompts.reviewFile(value.relativePath), keepContext = false)
    }

    private fun reviewAgainstBranch() {
        val base = Messages.showInputDialog(
            project,
            "与哪个分支/提交比较？",
            "审查分支差异",
            null,
            "origin/main",
            null,
        )?.trim().orEmpty()
        if (base.isEmpty()) return
        submit(PiPrompts.reviewCommitRange(base), keepContext = false)
    }

    private fun newSession() {
        service.newSession().report()
    }

    private fun pickSession(anchor: java.awt.Component) {
        val currentFile = service.state.sessionFile
        ApplicationManager.getApplication().executeOnPooledThread {
            val sessions = PiSessionCatalog.list(project, currentFile)
            SwingUtilities.invokeLater { showSessionPopup(anchor, sessions) }
        }
    }

    private fun showSessionPopup(anchor: java.awt.Component, sessions: List<com.pi.review.service.PiSessionSummary>) {
        if (sessions.isEmpty()) {
            notice("这个项目还没有历史会话")
            return
        }
        JBPopupFactory.getInstance()
            .createPopupChooserBuilder(sessions)
            .setTitle("恢复会话")
            .setRenderer(PiSessionCatalog.renderer())
            .setItemChosenCallback { chosen -> service.switchSession(chosen.file.toString()).report() }
            .createPopup()
            .showUnderneathOf(anchor)
    }

    private fun pickModel(anchor: java.awt.Component) {
        val models = service.models
        if (models.isEmpty()) {
            notice("还没拿到模型列表，等 Pi 就绪后重试")
            return
        }
        JBPopupFactory.getInstance()
            .createPopupChooserBuilder(models)
            .setTitle("选择模型")
            .setItemChosenCallback { choice: PiModelChoice -> service.setModel(choice).report() }
            .createPopup()
            .showUnderneathOf(anchor)
    }

    private fun pickThinking(anchor: java.awt.Component) {
        val levels = service.thinkingLevels
        if (levels.isEmpty()) {
            notice("还没拿到思考等级列表")
            return
        }
        JBPopupFactory.getInstance()
            .createPopupChooserBuilder(levels)
            .setTitle("思考深度")
            .setItemChosenCallback { level -> service.setThinkingLevel(level).report() }
            .createPopup()
            .showUnderneathOf(anchor)
    }

    // --- 服务回调（都在 EDT） -------------------------------------------------

    override fun onPatch(ops: JsonArray) = chat.applyOps(ops)

    override fun onRuntime(runtime: PiRuntime) {
        this.runtime = runtime
        composer.setStreaming(runtime.streaming)
        spinner.isVisible = runtime.streaming
        if (runtime.streaming) spinner.resume() else spinner.suspend()
        renderStatus()
    }

    override fun onState(state: PiSessionState) {
        sessionState = state
        renderStatus()
    }

    override fun onUsage(usage: PiUsage) {
        this.usage = usage
        renderStatus()
    }

    override fun onLifecycle(lifecycle: PiLifecycle) {
        lifecycleMessage = when (lifecycle) {
            is PiLifecycle.Starting -> "正在启动 Pi…"
            is PiLifecycle.Ready -> null
            is PiLifecycle.Stopped -> "Pi 已停止"
            is PiLifecycle.Failed -> lifecycle.message
        }
        renderStatus()
    }

    // --- 页面回调 -----------------------------------------------------------

    override fun onReady() {
        chat.applyTheme()
        val settings = PiSettings.get().state
        chat.configure(settings.showThinking, settings.showTools)
        chat.setQuickActions(
            listOf(
                PiQuickAction("changes", "审查未提交改动", "让 Pi 跑 git diff，逐个文件挑问题"),
                PiQuickAction("file", "审查当前文件", "只读全文，按严重级别列结论"),
                PiQuickAction("explain", "解释光标处的代码", "选中一段效果更好"),
                PiQuickAction("summary", "总结当前文件", "职责、结构、对外接口"),
            ),
        )
    }

    override fun openFile(path: String, line: Int) {
        val base = project.basePath?.let(Path::of)
        val target = runCatching { Path.of(path) }.getOrNull() ?: return
        val resolved = (if (target.isAbsolute) target else base?.resolve(target))?.normalize() ?: return
        ApplicationManager.getApplication().executeOnPooledThread {
            // 模型引用的文件可能还没被 IDE 加载过，先刷一次 VFS；刷新不能在 EDT 上做
            val file = VirtualFileManager.getInstance().findFileByNioPath(resolved)
                ?: LocalFileSystem.getInstance().refreshAndFindFileByNioFile(resolved)
            SwingUtilities.invokeLater {
                if (file == null || !file.isValid) {
                    notice("找不到文件：$path", "error")
                    return@invokeLater
                }
                OpenFileDescriptor(project, file, (line - 1).coerceAtLeast(0), 0).navigate(true)
            }
        }
    }

    override fun openLink(url: String) {
        // 回答里的链接是模型生成的，只放行 http(s)
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            notice("已拦截非 http(s) 链接：$url", "error")
            return
        }
        ApplicationManager.getApplication().invokeLater { BrowserUtil.browse(url) }
    }

    override fun copyText(text: String) {
        if (text.isEmpty()) return
        ApplicationManager.getApplication().invokeLater {
            CopyPasteManager.getInstance().setContents(StringSelection(text))
        }
    }

    override fun quickAction(id: String) {
        ApplicationManager.getApplication().invokeLater {
            when (id) {
                "changes" -> reviewChanges()
                "file" -> reviewCurrentFile()
                "explain" -> runWithContext(null, PiPrompts::explain, submitNow = true)
                "summary" -> {
                    val value = PiContext.read(project, null)
                    if (value == null) notice("当前没有打开的文件")
                    else submit(PiPrompts.summarizeFile(value.relativePath), keepContext = false)
                }
            }
        }
    }

    // --- 界面 ---------------------------------------------------------------

    private fun buildToolbar(): javax.swing.JComponent {
        val group = DefaultActionGroup().apply {
            add(action("审查", "选择审查范围", AllIcons.General.InspectionsEye) { event ->
                val anchor = event.inputEvent?.component ?: this@PiPanel
                JBPopupFactory.getInstance().createActionGroupPopup(
                    "审查范围",
                    DefaultActionGroup().apply {
                        add(action("未提交改动", "git 工作区里所有改动", null) { reviewChanges() })
                        add(action("当前文件", "只读当前打开的文件", null) { reviewCurrentFile() })
                        add(action("当前选区", "只看选中的这段", null) {
                            runWithContext(null, PiPrompts::reviewSelection, submitNow = true)
                        })
                        add(action("与分支比较…", "对比某个分支或提交", null) { reviewAgainstBranch() })
                    },
                    DataManager.getInstance().getDataContext(anchor),
                    JBPopupFactory.ActionSelectionAid.SPEEDSEARCH,
                    true,
                ).showUnderneathOf(anchor)
            })
            addSeparator()
            add(action("新会话", "清空上下文重新开始", AllIcons.General.Add) { newSession() })
            add(action("历史会话", "恢复这个项目里的旧会话", AllIcons.Vcs.History) { event ->
                pickSession(event.inputEvent?.component ?: this@PiPanel)
            })
            add(action("重命名", "给当前会话起个名字", AllIcons.Actions.Edit) { renameSession() })
            addSeparator()
            add(modelAction())
            add(thinkingAction())
            add(readOnlyToggle())
            addSeparator()
            add(action("重启 Pi", "重新拉起 pi 进程", AllIcons.Actions.Restart) { service.restart().report() })
            add(action("设置", "配置 pi 路径等", AllIcons.General.Settings) {
                ShowSettingsUtil.getInstance().showSettingsDialog(project, PiConfigurable::class.java)
            })
        }
        val toolbar = ActionManager.getInstance().createActionToolbar(ActionPlaces.TOOLWINDOW_CONTENT, group, true)
        toolbar.targetComponent = this
        toolbar.component.border = JBUI.Borders.customLineBottom(JBUI.CurrentTheme.CustomFrameDecorations.separatorForeground())
        return toolbar.component
    }

    private fun modelAction(): AnAction = object : AnAction(), DumbAware {
        override fun getActionUpdateThread() = ActionUpdateThread.EDT
        override fun update(event: AnActionEvent) {
            val model = sessionState.model
            event.presentation.text = model?.display?.take(22) ?: "模型"
            event.presentation.description = model?.key ?: "选择模型"
        }
        override fun actionPerformed(event: AnActionEvent) {
            pickModel(event.inputEvent?.component ?: this@PiPanel)
        }
    }

    private fun thinkingAction(): AnAction = object : AnAction(), DumbAware {
        override fun getActionUpdateThread() = ActionUpdateThread.EDT
        override fun update(event: AnActionEvent) {
            event.presentation.text = sessionState.thinkingLevel.ifBlank { "思考" }
            event.presentation.description = "思考深度"
        }
        override fun actionPerformed(event: AnActionEvent) {
            pickThinking(event.inputEvent?.component ?: this@PiPanel)
        }
    }

    private fun readOnlyToggle(): AnAction = object : ToggleAction("只读", "禁用 edit/write 工具，Pi 不会改你的文件", null), DumbAware {
        override fun getActionUpdateThread() = ActionUpdateThread.EDT
        override fun isSelected(event: AnActionEvent) = PiProjectSettings.get(project).state.readOnly
        override fun setSelected(event: AnActionEvent, value: Boolean) {
            PiProjectSettings.get(project).state.readOnly = value
            notice(if (value) "已切到只读模式，正在重启 Pi" else "已允许 Pi 修改文件，正在重启 Pi")
            service.restart().report()
        }
    }

    private fun renameSession() {
        val current = sessionState.sessionName
        val value = Messages.showInputDialog(project, "会话名称", "重命名会话", null, current, null) ?: return
        service.renameSession(value.trim()).report()
    }

    private fun action(
        text: String,
        description: String?,
        icon: javax.swing.Icon?,
        handler: (AnActionEvent) -> Unit,
    ): AnAction = object : AnAction(text, description, icon), DumbAware {
        override fun getActionUpdateThread() = ActionUpdateThread.EDT
        override fun actionPerformed(event: AnActionEvent) = handler(event)
    }

    private fun setContext(value: PiEditorContext?) {
        context = value
        composer.setContext(value?.location)
    }

    private fun focusEditor() {
        FileEditorManager.getInstance(project).selectedTextEditor?.contentComponent?.requestFocusInWindow()
    }

    /** 提示写进对话流，状态栏一刷新就没了，留不住。 */
    private fun notice(text: String, kind: String = "info") {
        chat.applyOps(JsonArray().apply { add(PiOps.notice("ui-" + System.nanoTime(), kind, text)) })
    }

    private fun <T> CompletableFuture<T>.report(): CompletableFuture<T> = whenComplete { _, error ->
        if (error != null) SwingUtilities.invokeLater { notice(rootMessage(error), "error") }
    }

    private fun renderStatus() {
        val parts = ArrayList<String>(4)
        lifecycleMessage?.let { parts += it }
        if (runtime.streaming && runtime.status.isNotBlank()) parts += runtime.status
        if (parts.isEmpty()) parts += if (service.isRunning) "就绪" else "未连接"
        sessionState.sessionName.takeIf { it.isNotBlank() }?.let { parts += it }
        sessionState.model?.let { parts += it.display }
        if (runtime.queued > 0) parts += "队列 ${runtime.queued}"
        if (usage.totalTokens > 0) parts += formatUsage(usage)
        statusLabel.text = parts.joinToString("  ·  ")
        statusLabel.toolTipText = service.stderrTail().takeIf { it.isNotBlank() }
    }

    private fun formatUsage(value: PiUsage): String = buildString {
        if (value.totalTokens >= 1000) append("${value.totalTokens / 1000}k tok") else append("${value.totalTokens} tok")
        if (value.cost > 0) append(String.format("  ·  \$%.3f", value.cost))
        if (value.contextPercent in 0..100) append("  ·  上下文 ${value.contextPercent}%")
    }

    private fun subscribeThemeChanges() {
        // 这两个都是应用级 topic，挂项目总线上收不到事件
        val connection = ApplicationManager.getApplication().messageBus.connect(this)
        connection.subscribe(LafManagerListener.TOPIC, object : LafManagerListener {
            override fun lookAndFeelChanged(source: com.intellij.ide.ui.LafManager) = chat.applyTheme()
        })
        connection.subscribe(EditorColorsManager.TOPIC, object : EditorColorsListener {
            override fun globalSchemeChange(scheme: EditorColorsScheme?) = chat.applyTheme()
        })
    }

    private fun rootMessage(error: Throwable): String {
        var current: Throwable = error
        while (current.message.isNullOrBlank() && current.cause != null) current = current.cause!!
        return current.message ?: "操作失败"
    }

    override fun dispose() = Unit

    companion object {
        const val TOOL_WINDOW_ID = "Pi Review"
    }
}
