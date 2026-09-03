package com.pi.desktop.review

import com.google.gson.JsonObject
import com.intellij.icons.AllIcons
import com.intellij.openapi.Disposable
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.project.Project
import com.intellij.ui.components.JBLabel
import java.awt.BorderLayout
import java.awt.Dimension
import java.awt.FlowLayout
import java.awt.Insets
import java.nio.file.Path
import java.util.concurrent.CompletableFuture
import javax.swing.BorderFactory
import javax.swing.BoxLayout
import javax.swing.JButton
import javax.swing.JCheckBox
import javax.swing.JComboBox
import javax.swing.JFileChooser
import javax.swing.JLabel
import javax.swing.JPanel
import javax.swing.JScrollPane
import javax.swing.JTextArea
import javax.swing.JOptionPane
import javax.swing.SwingUtilities
import javax.swing.KeyStroke

class PiReviewPanel(private val project: Project) : JPanel(BorderLayout(0, 8)), Disposable {
    private val service = project.getService(PiReviewProjectService::class.java)
    private val conversation = PiConversationView()
    private val prompt = JTextArea(3, 30)
    private val status = JLabel("未连接 Pi")
    private val modelPicker = JComboBox<ModelChoice>()
    private val thinkingPicker = JComboBox<String>()
    private val contextLabel = JBLabel()
    private val changes = JPanel()
    private val send = JButton("发送", AllIcons.General.ArrowUp)
    private val stop = JButton("停止", AllIcons.Actions.Cancel)
    private val changed = PiChangeTracker(project)
    private var context: EditorContext? = null
    private var sessionName = ""
    private var requestInFlight = false
    private var controlInFlight = false
    private var modelBusy = false
    private var thinkingBusy = false
    private var unsubscribe: (() -> Unit)? = null
    private var lastAssistantText = ""
    private val assembler = PiEventAssembler(
        onUser = { conversation.appendUser(it) },
        onAssistantStart = { conversation.startAssistant() },
        onText = { lastAssistantText = it; conversation.setAssistantText(it) },
        onThinking = { conversation.setThinking(it) },
        onToolStart = { id, name, args ->
            conversation.appendToolStart(name, args)
            status.text = "Pi 正在执行 $name"
        },
        onToolUpdate = { _, output -> conversation.appendToolUpdate(output) },
        onToolEnd = { id, output, error ->
            conversation.appendToolEnd(output, error)
            renderChanges()
        },
        onAssistantEnd = { status.text = "Pi 正在整理结果…" },
        onSettled = {
            changed.finish()
            setStreaming(false)
            status.text = "Pi 已就绪"
            conversation.showReferences(PiFileRefs.extract(lastAssistantText))
            lastAssistantText = ""
        },
        onError = { changed.finish(); conversation.appendError(it); setStreaming(false); status.text = "Pi 返回错误" },
    )

    init {
        border = BorderFactory.createEmptyBorder(8, 10, 10, 10)
        background = backgroundColor()
        buildUi()
        service.attach(this)
        unsubscribe = service.subscribe(::receive)
        connect()
    }

    fun askSelection(editor: Editor?, selectionPrompt: String? = null, submitImmediately: Boolean = false) {
        val source = editor ?: com.intellij.openapi.fileEditor.FileEditorManager.getInstance(project).selectedTextEditor
        val value = source?.let { PiContextReader.read(project, it) }
        context = value
        contextLabel.text = value?.let { "${it.relativePath}:${it.startLine}-${it.endLine}" } ?: "未读取编辑器上下文"
        contextLabel.toolTipText = value?.filePath?.toString()
        val text = selectionPrompt.orEmpty()
        if (text.isNotBlank()) prompt.text = text
        if (submitImmediately) submit()
        prompt.requestFocusInWindow()
    }

    fun focusComposer() {
        prompt.requestFocusInWindow()
    }

    override fun dispose() {
        unsubscribe?.invoke()
        unsubscribe = null
    }

    private fun buildUi() {
        add(header(), BorderLayout.NORTH)
        conversation.onOpenFile = ::openRef
        val scroll = JScrollPane(conversation).apply {
            border = BorderFactory.createEmptyBorder()
            horizontalScrollBarPolicy = JScrollPane.HORIZONTAL_SCROLLBAR_NEVER
            minimumSize = Dimension(0, 120)
        }
        add(JPanel(BorderLayout()).apply {
            isOpaque = false
            add(scroll, BorderLayout.CENTER)
            add(changes.apply {
                isOpaque = false
                layout = BoxLayout(this, BoxLayout.Y_AXIS)
            }, BorderLayout.SOUTH)
        }, BorderLayout.CENTER)
        add(composer(), BorderLayout.SOUTH)
        stop.isEnabled = false
        modelPicker.addActionListener { selectModel() }
        thinkingPicker.addActionListener { selectThinkingLevel() }
    }

    private fun header(): JPanel = JPanel(BorderLayout(8, 0)).apply {
        isOpaque = false
        val left = JPanel(FlowLayout(FlowLayout.LEFT, 6, 0)).apply {
            isOpaque = false
            add(JBLabel("Pi").apply { font = font.deriveFont(font.style, 14f) })
            add(status)
        }
        val right = JPanel(FlowLayout(FlowLayout.RIGHT, 4, 0)).apply {
            isOpaque = false
            add(modelPicker.apply { toolTipText = "模型"; maximumSize = Dimension(150, 28) })
            add(thinkingPicker.apply { toolTipText = "思考深度"; maximumSize = Dimension(110, 28) })
            add(iconButton(AllIcons.General.Add, "新会话") { createSession() })
            add(iconButton(AllIcons.Actions.Redo, "恢复历史会话") { resumeSession() })
            add(iconButton(AllIcons.Actions.Edit, "重命名会话") { nameSession() })
            add(iconButton(AllIcons.General.Settings, "配置 Pi 可执行文件") { chooseExecutable() })
        }
        add(left, BorderLayout.WEST)
        add(right, BorderLayout.EAST)
    }

    private fun iconButton(icon: javax.swing.Icon, tip: String, onClick: () -> Unit) = JButton(icon).apply {
        toolTipText = tip
        margin = Insets(2, 4, 2, 4)
        addActionListener { onClick() }
    }

    private fun composer(): JPanel = JPanel(BorderLayout(0, 5)).apply {
        isOpaque = false
        val contextBar = JPanel(FlowLayout(FlowLayout.LEFT, 5, 0)).apply {
            isOpaque = false
            add(JButton("＋ 上下文").apply {
                toolTipText = "附加当前编辑器选区作为上下文"
                margin = Insets(1, 6, 1, 6)
                addActionListener { askSelection(null) }
            })
            add(contextLabel.apply {
                border = BorderFactory.createCompoundBorder(
                    BorderFactory.createLineBorder(java.awt.Color(0x55, 0xD1, 0x7A, 90), 1, true),
                    BorderFactory.createEmptyBorder(2, 8, 2, 8),
                )
            })
            add(JButton(AllIcons.Actions.Close).apply {
                toolTipText = "移除上下文"
                margin = Insets(2, 4, 2, 4)
                addActionListener { context = null; contextLabel.text = "" }
            })
        }
        prompt.lineWrap = true
        prompt.wrapStyleWord = true
        prompt.toolTipText = "输入问题；Enter 发送，Shift+Enter 换行"
        prompt.border = BorderFactory.createEmptyBorder(8, 9, 8, 9)
        prompt.inputMap.put(KeyStroke.getKeyStroke("ENTER"), "pi-send")
        prompt.actionMap.put("pi-send", object : javax.swing.AbstractAction() {
            override fun actionPerformed(event: java.awt.event.ActionEvent?) = submit()
        })
        val input = JScrollPane(prompt).apply {
            preferredSize = Dimension(10, 94)
            border = BorderFactory.createLineBorder(java.awt.Color(0xFF, 0xFF, 0xFF, 30), 1, true)
        }
        val buttons = JPanel(FlowLayout(FlowLayout.RIGHT, 5, 0)).apply {
            isOpaque = false
            add(stop.apply { addActionListener { abort() } })
            add(send.apply { addActionListener { submit() } })
        }
        add(contextBar, BorderLayout.NORTH)
        add(input, BorderLayout.CENTER)
        add(buttons, BorderLayout.SOUTH)
    }

    private fun connect() {
        status.text = "正在连接 Pi…"
        CompletableFuture.supplyAsync { service.start().join() }.whenComplete { response, error ->
            SwingUtilities.invokeLater {
                if (error != null) {
                    showError(rootMessage(error))
                    return@invokeLater
                }
                status.text = "Pi 已就绪"
                renderState(response)
                loadHistory()
                loadOptions()
            }
        }
    }

    private fun receive(event: JsonObject) {
        if (event.string("type") == "tool_execution_start") {
            changed.start(event.string("toolCallId") ?: "", event.string("toolName") ?: "", event.objectValue("args"))
        }
        if (event.string("type") == "tool_execution_end") changed.end(event.string("toolCallId") ?: "")
        SwingUtilities.invokeLater {
            when (event.string("type")) {
                "pi_error" -> {
                    changed.finish()
                    setStreaming(false)
                    showError(event.string("message") ?: "Pi 连接失败")
                }
                "agent_start" -> setStreaming(true)
                else -> assembler.accept(event)
            }
        }
    }

    private fun submit() {
        if (controlInFlight || modelBusy || thinkingBusy) return
        val text = prompt.text.trim()
        val message = PiPromptBuilder.build(text, context)
        if (message.isBlank()) return
        prompt.text = ""
        val behavior = if (requestInFlight) "steer" else null
        setStreaming(true)
        service.submit(message, behavior).whenComplete { _, error ->
            if (error != null) SwingUtilities.invokeLater { showError(rootMessage(error)); setStreaming(false) }
        }
    }

    private fun abort() {
        service.stop().whenComplete { _, error ->
            SwingUtilities.invokeLater {
                if (error != null) showError(rootMessage(error)) else {
                    changed.finish()
                    status.text = "已停止"
                }
                setStreaming(false)
            }
        }
    }

    private fun createSession() {
        if (isBusy()) return
        controlInFlight = true
        service.newSession().whenComplete { response, error ->
            SwingUtilities.invokeLater {
                controlInFlight = false
                if (error != null) showError(rootMessage(error)) else {
                    conversation.clear()
                    changed.clear()
                    renderChanges()
                    status.text = "新会话已创建"
                    loadState()
                }
            }
        }
    }

    private fun resumeSession() {
        if (isBusy()) return
        val sessions = PiSessionCatalog.list(Path.of(project.basePath ?: ".")).take(MAX_SESSION_CHOICES)
        if (sessions.isEmpty()) {
            status.text = "没有可恢复的 Pi 会话"
            return
        }
        val selected = JOptionPane.showInputDialog(
            this,
            "选择会话",
            "恢复 Pi 会话",
            JOptionPane.PLAIN_MESSAGE,
            null,
            sessions.toTypedArray(),
            sessions.first(),
        ) as? PiSessionSummary ?: return
        controlInFlight = true
        service.switchSession(selected.file.toString()).whenComplete { _, error ->
            SwingUtilities.invokeLater {
                controlInFlight = false
                if (error != null) showError(rootMessage(error)) else {
                    changed.clear()
                    renderChanges()
                    conversation.clear()
                    loadState()
                    loadHistory()
                    status.text = "已恢复 ${selected.title}"
                }
            }
        }
    }

    private fun loadState() {
        service.request("get_state").thenAccept { response -> SwingUtilities.invokeLater { renderState(response) } }
    }

    private fun loadHistory() {
        service.request("get_messages").thenAccept { response ->
            val messages = response.responseData()?.asJsonObject?.arrayValue("messages")
                ?.mapNotNull { value -> value.takeIf { it.isJsonObject }?.asJsonObject } ?: emptyList()
            SwingUtilities.invokeLater { conversation.loadMessages(messages) }
        }
    }

    private fun loadOptions() {
        service.request("get_available_models").thenAccept { response ->
            val models = response.responseData()?.asJsonObject?.arrayValue("models")?.mapNotNull { value ->
                value.takeIf { it.isJsonObject }?.asJsonObject?.let { model ->
                    ModelChoice(model.string("provider").orEmpty(), model.string("id").orEmpty(), model.string("name").orEmpty())
                }
            }.orEmpty()
            SwingUtilities.invokeLater { renderModels(models) }
        }
        service.request("get_available_thinking_levels").thenAccept { response ->
            val levels = response.responseData()?.asJsonObject?.arrayValue("levels")?.map { it.asString }.orEmpty()
            SwingUtilities.invokeLater { renderThinking(levels) }
        }
    }

    private fun renderState(response: JsonObject) {
        val data = response.responseData()?.asJsonObject ?: return
        sessionName = data.string("sessionName").orEmpty()
        data.objectValue("model")?.let { model ->
            val modelName = "${model.string("provider")}/${model.string("id")}"
            status.text = listOf(sessionName, "Pi · $modelName").filter { it.isNotBlank() }.joinToString(" · ")
        }
        data.string("thinkingLevel")?.let { thinkingPicker.selectedItem = it }
    }

    private fun nameSession() {
        if (isBusy()) return
        val value = JOptionPane.showInputDialog(this, "会话名称", sessionName)?.trim() ?: return
        if (value.isBlank() && sessionName.isBlank()) return
        controlInFlight = true
        service.request("set_session_name", JsonObject().apply { addProperty("name", value) })
            .whenComplete { _, error ->
                SwingUtilities.invokeLater {
                    controlInFlight = false
                    if (error != null) showError(rootMessage(error))
                    else {
                        sessionName = value
                        status.text = if (value.isBlank()) "Pi 已就绪" else "$value · Pi 已就绪"
                    }
                }
            }
    }

    private fun renderModels(models: List<ModelChoice>) {
        modelBusy = true
        modelPicker.removeAllItems()
        models.forEach(modelPicker::addItem)
        modelBusy = false
    }

    private fun renderThinking(levels: List<String>) {
        thinkingBusy = true
        thinkingPicker.removeAllItems()
        levels.forEach(thinkingPicker::addItem)
        thinkingBusy = false
    }

    private fun selectModel() {
        if (modelBusy || isBusy()) return
        val selected = modelPicker.selectedItem as? ModelChoice ?: return
        modelBusy = true
        service.request("set_model", JsonObject().apply {
            addProperty("provider", selected.provider)
            addProperty("modelId", selected.id)
        }).whenComplete { _, error -> SwingUtilities.invokeLater {
            modelBusy = false
            if (error != null) showError(rootMessage(error)) else loadOptions()
        } }
    }

    private fun selectThinkingLevel() {
        if (thinkingBusy || isBusy()) return
        val level = thinkingPicker.selectedItem as? String ?: return
        thinkingBusy = true
        service.request("set_thinking_level", JsonObject().apply { addProperty("level", level) })
            .whenComplete { _, error -> SwingUtilities.invokeLater {
                thinkingBusy = false
                if (error != null) showError(rootMessage(error))
            } }
    }

    private fun renderChanges() {
        changes.removeAll()
        changes.layout = BoxLayout(changes, BoxLayout.Y_AXIS)
        changed.all().forEach { change ->
            changes.add(JButton(change.path.fileName?.toString() ?: change.path.toString(), AllIcons.Actions.Diff).apply {
                horizontalAlignment = JButton.LEFT
                addActionListener { changed.showDiff(change) }
            })
        }
        changes.revalidate()
        changes.repaint()
    }

    private fun openRef(ref: PiFileRef) {
        val base = project.basePath?.let(Path::of) ?: return
        val path = Path.of(ref.path).let { if (it.isAbsolute) it.normalize() else base.resolve(it).normalize() }
        val file = com.intellij.openapi.vfs.VirtualFileManager.getInstance()
            .findFileByNioPath(path) ?: return
        com.intellij.openapi.fileEditor.OpenFileDescriptor(
            project, file, (ref.line - 1).coerceAtLeast(0), 0,
        ).navigate(true)
    }

    private fun chooseExecutable() {
        if (isBusy()) return
        val chooser = JFileChooser().apply { dialogTitle = "选择 Pi 可执行文件" }
        if (chooser.showOpenDialog(this) != JFileChooser.APPROVE_OPTION) return
        val approveResources = JCheckBox("允许加载当前项目的 .pi 资源", PiSettings.approveProjectResources(project))
        val readOnly = JCheckBox("只读模式：禁用改代码工具（看代码用，省 token）", PiSettings.isReadOnly(project))
        val options = JPanel(BorderLayout(0, 8)).apply {
            add(JLabel("Pi 会在项目目录中加载已启用的 skills、extensions 和 themes。"), BorderLayout.NORTH)
            add(JPanel().apply {
                layout = BoxLayout(this, BoxLayout.Y_AXIS)
                add(approveResources)
                add(readOnly)
            }, BorderLayout.CENTER)
        }
        if (JOptionPane.showConfirmDialog(this, options, "Pi 项目资源", JOptionPane.OK_CANCEL_OPTION) != JOptionPane.OK_OPTION) return
        PiSettings.setExecutable(chooser.selectedFile.absolutePath)
        PiSettings.setApproveProjectResources(project, approveResources.isSelected)
        PiSettings.setReadOnly(project, readOnly.isSelected)
        service.restart()
        status.text = "Pi 配置已更新，下次发送时生效"
    }

    private fun setStreaming(value: Boolean) {
        requestInFlight = value
        send.isEnabled = true
        stop.isEnabled = value
    }

    private fun isBusy(): Boolean = requestInFlight || controlInFlight || modelBusy || thinkingBusy

    private fun showError(message: String) {
        status.text = message
        conversation.appendError(message)
    }

    private fun rootMessage(error: Throwable): String = error.cause?.message ?: error.message ?: "Pi 操作失败"

    private fun backgroundColor() = javax.swing.UIManager.getColor("Panel.background")
        ?: java.awt.Color(0x25, 0x27, 0x2B)

    private data class ModelChoice(val provider: String, val id: String, val name: String) {
        override fun toString(): String = name.ifBlank { "$provider/$id" }
    }

    private companion object {
        const val MAX_SESSION_CHOICES = 20
    }
}
