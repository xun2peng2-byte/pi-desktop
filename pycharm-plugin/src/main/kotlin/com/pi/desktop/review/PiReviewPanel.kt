package com.pi.desktop.review

import com.google.gson.JsonObject
import com.intellij.icons.AllIcons
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.LocalFileSystem
import java.awt.BorderLayout
import java.awt.CardLayout
import java.awt.Color
import java.awt.Dimension
import java.awt.FlowLayout
import java.awt.Font
import java.awt.Graphics
import java.awt.Graphics2D
import java.awt.Insets
import java.awt.RenderingHints
import java.awt.event.FocusAdapter
import java.awt.event.FocusEvent
import java.awt.geom.RoundRectangle2D
import java.nio.file.Paths
import java.util.UUID
import javax.swing.AbstractAction
import javax.swing.BorderFactory
import javax.swing.Box
import javax.swing.BoxLayout
import javax.swing.Icon
import javax.swing.JComponent
import javax.swing.JButton
import javax.swing.JMenuItem
import javax.swing.JLabel
import javax.swing.JOptionPane
import javax.swing.JPanel
import javax.swing.JPopupMenu
import javax.swing.JScrollPane
import javax.swing.Scrollable
import javax.swing.JTextArea
import javax.swing.JTextField
import javax.swing.JTextPane
import javax.swing.JLayeredPane
import javax.swing.KeyStroke
import javax.swing.SwingConstants
import javax.swing.SwingUtilities
import javax.swing.Timer
import javax.swing.UIManager
import javax.swing.event.DocumentEvent
import javax.swing.event.DocumentListener

class PiReviewPanel(private val project: Project) : JPanel(BorderLayout(0, 8)), com.intellij.openapi.Disposable {

    private companion object {
        const val MAX_OUTPUT_CHARS = 200_000
        const val EMPTY_CARD = "empty"
        const val OUTPUT_CARD = "output"
        const val DEFAULT_CONTEXT_PROMPT = "解释这段代码，并指出潜在问题"
        const val SIDEBAR_WIDTH = 220
        const val SIDEBAR_SHADOW = 6
        const val SIDEBAR_ANIMATION_DURATION_MS = 160
        const val SIDEBAR_ANIMATION_INTERVAL_MS = 16
    }

    private val output = ConversationView(MAX_OUTPUT_CHARS)
    private val prompt = PromptArea("询问 PI，或选中代码后发送…")
    private val status = JLabel("正在连接 PI Desktop…")
    private val statusDot = StatusDot(ReviewStatus.CONNECTING)
    private val ask = ReviewButton(primary = true, width = 38, icon = AllIcons.General.ArrowUp, circle = true)
    private val stop = ReviewButton(primary = false, width = 34, icon = AllIcons.Actions.Cancel)
    private val outputCards = JPanel(CardLayout())
    private val contextBar = JPanel(FlowLayout(FlowLayout.LEFT, 6, 0))
    private val contextLabel = JLabel()
    private val contextClear = ReviewButton(primary = false, width = 28, icon = AllIcons.Actions.Close)
    private val contextPreview = JTextArea()
    private val contextPreviewScroll = JScrollPane(contextPreview)
    private val changesPanel = JPanel()
    private val changesScroll = JScrollPane(changesPanel)
    private val sessionSearch = JTextField()
    private val sessionRows = JPanel()
    private val sessionTitle = JLabel("新会话")
    private val sessionCount = JLabel()
    private val newSession = ReviewButton(primary = false, width = 32, icon = AllIcons.General.Add)
    private val chatNewSession = ReviewButton(primary = false, width = 32, icon = AllIcons.General.Add)
    private val refreshSessions = ReviewButton(primary = false, width = 32, icon = AllIcons.Actions.Refresh)
    private val sidebarToggle = ReviewButton(primary = false, width = 30, icon = AllIcons.Actions.Back)
    private val changesToggle = ReviewButton(primary = false, width = 170, icon = AllIcons.Actions.Expandall)
    private val providerPicker = ReviewButton(primary = false, width = 118, icon = AllIcons.General.Settings, flat = true)
    private val modelPicker = ReviewButton(primary = false, width = 154, icon = AllIcons.Nodes.Module, flat = true)
    private val thinkingPicker = ReviewButton(primary = false, width = 120, icon = AllIcons.Actions.IntentionBulb, flat = true)
    private val changesView = JPanel(BorderLayout(0, 4))
    private var sessions: List<IdeSession> = emptyList()
    private var activeSessionFile: String? = null
    private var historyLoadedFile: String? = null
    private var sessionOperation = 0
    private var sessionBusy = false
    private var sidebarOpen = false
    private var sidebarAnimation: Timer? = null
    private var sidebarOffset = -(SIDEBAR_WIDTH + SIDEBAR_SHADOW)
    private val sidebarPanel = createSessionSidebar()
    private val sidebarScrim = javax.swing.JPanel().apply {
        isOpaque = true
        background = Palette.surface
        isVisible = false
        addMouseListener(object : java.awt.event.MouseAdapter() {
            override fun mousePressed(event: java.awt.event.MouseEvent) {
                if (sidebarOpen) setSidebarOpen(false)
            }
        })
    }
    private lateinit var chatLayers: JLayeredPane
    private var changesExpanded = false
    private var changedFileCount = 0
    private val changedPaths = linkedSetOf<String>()
    private var sessionOptions: IdeSessionOptions? = null
    private var modelBusy = false
    private var thinkingBusy = false
    @Volatile private var activeRequestId: String? = null
    @Volatile private var activeSubmissionId: String? = null
    @Volatile private var requestInFlight = false
    private var pendingContext: EditorContext? = null
    private val pendingDelta = ReviewDeltaBuffer(MAX_OUTPUT_CHARS)
    private val client = IdeBridgeClient(project.basePath ?: "") { event -> handleEvent(event) }

    init {
        background = Palette.background
        isOpaque = true
        border = BorderFactory.createEmptyBorder(8, 10, 10, 10)

        output.background = Palette.background
        output.isOpaque = true
        output.minimumSize = Dimension(0, 0)

        val emptyState = JPanel().apply {
            isOpaque = true
            background = Palette.background
            border = BorderFactory.createEmptyBorder(20, 16, 20, 16)
            layout = BoxLayout(this, BoxLayout.Y_AXIS)
            add(Box.createVerticalGlue())
            add(JLabel("开始新的对话").apply {
                alignmentX = CENTER_ALIGNMENT
                font = font.deriveFont(Font.BOLD, 15f)
                foreground = Palette.text
            })
            add(Box.createVerticalStrut(5))
            add(JLabel("在 ${project.name} 中询问、审查和修改代码").apply {
                alignmentX = CENTER_ALIGNMENT
                horizontalAlignment = SwingConstants.CENTER
                font = font.deriveFont(Font.PLAIN, 12f)
                foreground = Palette.textDim
            })
            add(Box.createVerticalGlue())
        }
        val outputScroll = JScrollPane(output)
        outputScroll.isOpaque = true
        outputScroll.border = BorderFactory.createEmptyBorder()
        outputScroll.viewportBorder = BorderFactory.createEmptyBorder()
        outputScroll.background = output.background
        outputScroll.viewport.background = output.background
        outputScroll.viewport.isOpaque = true
        outputScroll.horizontalScrollBarPolicy = JScrollPane.HORIZONTAL_SCROLLBAR_NEVER
        outputScroll.verticalScrollBarPolicy = JScrollPane.VERTICAL_SCROLLBAR_AS_NEEDED
        outputScroll.minimumSize = Dimension(0, 0)
        changesPanel.isOpaque = true
        changesPanel.background = Palette.background
        changesPanel.layout = BoxLayout(changesPanel, BoxLayout.Y_AXIS)
        changesScroll.border = BorderFactory.createEmptyBorder()
        changesScroll.viewportBorder = BorderFactory.createEmptyBorder()
        changesScroll.background = output.background
        changesScroll.viewport.background = output.background
        changesScroll.isOpaque = true
        changesScroll.viewport.isOpaque = true
        changesScroll.horizontalScrollBarPolicy = JScrollPane.HORIZONTAL_SCROLLBAR_NEVER
        changesScroll.verticalScrollBarPolicy = JScrollPane.VERTICAL_SCROLLBAR_AS_NEEDED
        changesScroll.preferredSize = Dimension(10, 0)
        changesScroll.isVisible = false
        changesToggle.isVisible = false
        changesToggle.toolTipText = "展开或收起文件改动"
        changesToggle.addActionListener {
            changesExpanded = !changesExpanded
            changesScroll.isVisible = changesExpanded
            changesToggle.icon = if (changesExpanded) AllIcons.Actions.Collapseall else AllIcons.Actions.Expandall
            changesScroll.revalidate()
            changesView.revalidate()
            changesView.repaint()
        }
        changesView.isOpaque = true
        changesView.background = Palette.background
        changesView.isVisible = false
        changesView.add(changesToggle, BorderLayout.NORTH)
        changesView.add(changesScroll, BorderLayout.CENTER)
        val outputView = JPanel(BorderLayout(0, 8)).apply {
            isOpaque = true
            background = Palette.background
            add(outputScroll, BorderLayout.CENTER)
            add(changesView, BorderLayout.SOUTH)
        }
        outputCards.isOpaque = true
        outputCards.background = Palette.background
        outputCards.border = BorderFactory.createEmptyBorder()
        outputCards.add(emptyState, EMPTY_CARD)
        outputCards.add(outputView, OUTPUT_CARD)
        outputCards.minimumSize = Dimension(0, 140)

        prompt.lineWrap = true
        prompt.wrapStyleWord = true
        prompt.toolTipText = "输入项目级问题；从编辑器触发 Ask PI 时会附加当前文件或选区"
        prompt.font = UIManager.getFont("TextArea.font")?.deriveFont(13f)
            ?: Font(Font.SANS_SERIF, Font.PLAIN, 13)
        prompt.foreground = Palette.text
        prompt.background = Palette.surface
        prompt.caretColor = prompt.foreground
        prompt.margin = Insets(10, 12, 10, 12)
        val promptScroll = JScrollPane(prompt).apply {
            preferredSize = Dimension(10, 116)
            minimumSize = Dimension(0, 92)
            border = BorderFactory.createEmptyBorder(0, 3, 0, 3)
            viewportBorder = BorderFactory.createEmptyBorder()
            background = prompt.background
            viewport.background = prompt.background
            horizontalScrollBarPolicy = JScrollPane.HORIZONTAL_SCROLLBAR_NEVER
        }

        contextPreview.isEditable = false
        contextPreview.lineWrap = false
        contextPreview.wrapStyleWord = false
        contextPreview.font = Font(Font.MONOSPACED, Font.PLAIN, 11)
        contextPreview.foreground = Palette.text
        contextPreview.background = Palette.codeBg
        contextPreview.caretColor = contextPreview.foreground
        contextPreview.margin = Insets(8, 10, 8, 10)
        contextPreview.toolTipText = "已附加的代码上下文，可滚动查看并复制"
        contextPreviewScroll.apply {
            preferredSize = Dimension(10, 116)
            minimumSize = Dimension(0, 64)
            border = RoundedBorder(Palette.border, 7)
            viewportBorder = BorderFactory.createEmptyBorder()
            background = contextPreview.background
            viewport.background = contextPreview.background
            horizontalScrollBarPolicy = JScrollPane.HORIZONTAL_SCROLLBAR_AS_NEEDED
            verticalScrollBarPolicy = JScrollPane.VERTICAL_SCROLLBAR_AS_NEEDED
            isVisible = false
        }

        contextBar.isOpaque = false
        contextBar.border = BorderFactory.createCompoundBorder(
            RoundedBorder(Palette.border, 6),
            BorderFactory.createEmptyBorder(3, 7, 3, 3),
        )
        contextBar.background = Palette.surfaceHover
        contextBar.isVisible = false
        contextBar.add(JLabel("上下文").apply {
            font = Font(Font.SANS_SERIF, Font.BOLD, 10)
            foreground = Palette.textFaint
        })
        contextLabel.font = Font(Font.SANS_SERIF, Font.PLAIN, 11)
        contextLabel.foreground = Palette.text
        contextBar.add(contextLabel)
        contextClear.toolTipText = "移除附加的代码上下文"
        contextClear.addActionListener { clearContext() }
        contextBar.add(contextClear)

        providerPicker.text = "供应商"
        providerPicker.toolTipText = "选择供应商"
        modelPicker.text = "模型"
        modelPicker.toolTipText = "选择模型"
        thinkingPicker.text = "思考 · 关闭"
        thinkingPicker.toolTipText = "选择思考强度"
        providerPicker.addActionListener { showProviderPicker() }
        modelPicker.addActionListener { showModelPicker() }
        thinkingPicker.addActionListener { showThinkingPicker() }
        val selectors = JPanel(FlowLayout(FlowLayout.LEFT, 2, 0)).apply {
            isOpaque = false
            add(modelPicker)
            add(thinkingPicker)
        }
        val composerTop = JPanel().apply {
            isOpaque = false
            layout = BoxLayout(this, BoxLayout.Y_AXIS)
            add(contextBar)
            add(contextPreviewScroll)
        }

        ask.toolTipText = "发送消息（Enter）"
        ask.addActionListener { askProject() }
        chatNewSession.toolTipText = "新建会话"
        chatNewSession.addActionListener { createSession() }
        stop.toolTipText = "停止当前生成"
        stop.addActionListener {
            activeRequestId?.let {
                setStatus("正在停止…", ReviewStatus.WARNING)
                stop.isEnabled = false
                client.cancel(it)
            }
        }
        val buttons = JPanel(FlowLayout(FlowLayout.RIGHT, 8, 0)).apply {
            isOpaque = false
            add(stop)
            add(ask)
        }
        val footer = JPanel(BorderLayout(8, 0)).apply {
            isOpaque = false
            border = BorderFactory.createEmptyBorder(5, 2, 0, 2)
            add(selectors, BorderLayout.WEST)
            add(buttons, BorderLayout.EAST)
        }
        val composer = SurfacePanel(
            Palette.surface,
            Palette.border,
            uiColor("ProgressBar.foreground", Color(0x3D, 0xC9, 0x6E)),
            14,
        ).apply {
            layout = BorderLayout(0, 10)
            border = BorderFactory.createEmptyBorder(10, 12, 8, 12)
            minimumSize = Dimension(0, 148)
            add(composerTop, BorderLayout.NORTH)
            add(promptScroll, BorderLayout.CENTER)
            add(footer, BorderLayout.SOUTH)
        }
        val statusRow = JPanel(FlowLayout(FlowLayout.LEFT, 7, 0)).apply {
            isOpaque = false
            border = BorderFactory.createEmptyBorder(4, 6, 0, 6)
            add(statusDot)
            status.font = status.font.deriveFont(Font.PLAIN, 11f)
            status.foreground = Palette.textDim
            add(status)
        }
        val composerArea = JPanel(BorderLayout(0, 4)).apply {
            isOpaque = false
            add(composer, BorderLayout.CENTER)
            add(statusRow, BorderLayout.SOUTH)
        }
        prompt.addFocusListener(object : FocusAdapter() {
            override fun focusGained(event: FocusEvent) {
                composer.setFocused(true)
            }

            override fun focusLost(event: FocusEvent) {
                composer.setFocused(false)
            }
        })

        prompt.getInputMap(JComponent.WHEN_FOCUSED).put(KeyStroke.getKeyStroke("ENTER"), "ask")
        prompt.getInputMap(JComponent.WHEN_FOCUSED).put(KeyStroke.getKeyStroke("ctrl ENTER"), "ask")
        prompt.getInputMap(JComponent.WHEN_FOCUSED).put(KeyStroke.getKeyStroke("shift ENTER"), "insert-break")
        prompt.actionMap.put("ask", object : AbstractAction() {
            override fun actionPerformed(event: java.awt.event.ActionEvent?) = askProject()
        })

        val chatHeader = JPanel(BorderLayout(8, 0)).apply {
            isOpaque = false
            border = BorderFactory.createEmptyBorder(0, 4, 8, 4)
            preferredSize = Dimension(10, 42)
            add(JPanel().apply {
                isOpaque = false
                layout = BoxLayout(this, BoxLayout.Y_AXIS)
                sessionTitle.font = sessionTitle.font.deriveFont(Font.BOLD, 14f)
                sessionTitle.foreground = Palette.text
                add(sessionTitle)
                add(JLabel(project.name).apply {
                    font = font.deriveFont(Font.PLAIN, 11f)
                    foreground = Palette.textFaint
                    toolTipText = project.basePath
                })
            }, BorderLayout.WEST)
            add(JPanel(FlowLayout(FlowLayout.RIGHT, 4, 0)).apply {
                isOpaque = false
                add(providerPicker)
                sidebarToggle.toolTipText = "打开会话列表"
                add(sidebarToggle)
                add(chatNewSession)
                refreshSessions.toolTipText = "刷新会话列表"
                refreshSessions.addActionListener { refreshSessionList() }
                add(refreshSessions)
            }, BorderLayout.EAST)
        }
        val chat = JPanel(BorderLayout(0, 8)).apply {
            isOpaque = false
            minimumSize = Dimension(0, 0)
            add(chatHeader, BorderLayout.NORTH)
            add(outputCards, BorderLayout.CENTER)
            add(composerArea, BorderLayout.SOUTH)
        }
        chatLayers = object : JLayeredPane() {
            override fun doLayout() {
                chat.bounds = java.awt.Rectangle(0, 0, width, height)
                sidebarScrim.bounds = java.awt.Rectangle(0, 0, width, height)
                sidebarPanel.bounds = java.awt.Rectangle(sidebarOffset, 0, SIDEBAR_WIDTH + SIDEBAR_SHADOW, height)
            }
        }.apply {
        isOpaque = true
        background = Palette.surface
            add(chat, java.lang.Integer.valueOf(0))
            add(sidebarScrim, java.lang.Integer.valueOf(50))
            add(sidebarPanel, java.lang.Integer.valueOf(100))
        }
        sidebarPanel.isVisible = false
        sidebarToggle.icon = AllIcons.Actions.Forward
        sidebarToggle.toolTipText = "打开会话列表"
        sidebarToggle.addActionListener {
            setSidebarOpen(!sidebarOpen)
        }
        add(chatLayers, BorderLayout.CENTER)
        showEmptyState()
        updateActions()
        client.start()
        refreshSessionList()
        refreshSessionOptions()
    }

    private fun setSidebarOpen(open: Boolean) {
        sidebarAnimation?.stop()
        sidebarOpen = open
        if (open) {
            sidebarPanel.isVisible = true
            sidebarScrim.isVisible = true
            sidebarPanel.revalidate()
            sidebarPanel.repaint()
        }
        val start = sidebarOffset
        val target = if (open) 0 else -(SIDEBAR_WIDTH + SIDEBAR_SHADOW)
        val startedAt = System.currentTimeMillis()
        sidebarAnimation = Timer(SIDEBAR_ANIMATION_INTERVAL_MS) {
            val elapsed = (System.currentTimeMillis() - startedAt).toInt()
            val progress = (elapsed.toFloat() / SIDEBAR_ANIMATION_DURATION_MS).coerceAtMost(1f)
            val eased = 1f - (1f - progress) * (1f - progress) * (1f - progress)
            sidebarOffset = start + ((target - start) * eased).toInt()
            sidebarPanel.location = java.awt.Point(sidebarOffset, 0)
            chatLayers.repaint()
            if (progress >= 1f) {
                sidebarAnimation?.stop()
                sidebarAnimation = null
                if (!open) {
                    sidebarPanel.isVisible = false
                    sidebarScrim.isVisible = false
                }
            }
        }.apply {
            isRepeats = true
            start()
        }
        sidebarToggle.icon = if (open) AllIcons.Actions.Back else AllIcons.Actions.Forward
        sidebarToggle.toolTipText = if (open) "收起会话列表" else "打开会话列表"
    }

    fun askSelection(editor: Editor?, suggestedPrompt: String? = null, submitImmediately: Boolean = false) {
        if (requestInFlight || activeRequestId != null || modelBusy || thinkingBusy) {
            setStatus("当前请求仍在运行", ReviewStatus.WARNING)
            return
        }
        val source = editor ?: com.intellij.openapi.fileEditor.FileEditorManager.getInstance(project).selectedTextEditor
        val context = source?.let(::readEditorContext)
        if (context == null) {
            setStatus("无法读取当前文件", ReviewStatus.ERROR)
            prompt.requestFocusInWindow()
            return
        }
        pendingContext = context
        contextLabel.text = "${context.fileName} · L${context.selection.startLine}-${context.selection.endLine}"
        contextPreview.text = context.code
        contextPreview.caretPosition = 0
        contextBar.isVisible = true
        contextPreviewScroll.isVisible = true
        contextBar.revalidate()
        contextBar.repaint()
        contextPreviewScroll.revalidate()
        revalidate()
        if (submitImmediately) {
            prompt.text = suggestedPrompt.orEmpty()
        } else {
            prompt.text = suggestedPrompt.orEmpty()
            prompt.caretPosition = prompt.document.length
        }
        if (submitImmediately) {
            submitPrompt(editor)
        } else {
            prompt.requestFocusInWindow()
            setStatus("已附加代码上下文，等待提问", ReviewStatus.READY)
        }
    }

    fun askProject() {
        submitPrompt(null)
    }

    private fun refreshSessionOptions() {
        val requestedFile = activeSessionFile
        client.loadOptions(null) { options, error ->
            SwingUtilities.invokeLater {
                if (requestedFile != activeSessionFile) return@invokeLater
                if (error != null || options == null) {
                    if (!requestInFlight && activeRequestId == null) setStatus("模型选项暂不可用", ReviewStatus.WARNING)
                    return@invokeLater
                }
                sessionOptions = options
                if (!options.sessionFile.isNullOrBlank()) {
                    val optionFile = options.sessionFile
                    if (activeSessionFile != optionFile) historyLoadedFile = null
                    activeSessionFile = optionFile
                }
                updatePickerLabels()
            }
        }
    }

    private fun updatePickerLabels() {
        val options = sessionOptions
        val current = options?.currentModel
        val provider = current?.provider.orEmpty()
        providerPicker.text = options?.providerNames?.get(provider)?.ifBlank { provider }
            ?: provider.ifBlank { "供应商" }
        modelPicker.text = current?.name?.ifBlank { current.id } ?: "模型"
        providerPicker.toolTipText = if (provider.isBlank()) "选择供应商" else "当前供应商：$provider"
        modelPicker.toolTipText = if (current == null) "选择模型" else "当前模型：${current.provider}/${current.id}"
        val level = options?.currentThinkingLevel?.takeIf { it.isNotBlank() } ?: "off"
        thinkingPicker.text = "思考 · ${thinkingLevelLabel(level)}"
        thinkingPicker.toolTipText = "当前思考强度：$level"
    }

    private fun showProviderPicker() {
        val options = sessionOptions ?: return refreshSessionOptions()
        val menu = JPopupMenu()
        options.models.groupBy { it.provider }.entries.sortedBy { providerLabel(it.key, options) }.forEach { (provider, models) ->
            menu.add(JMenuItem("${providerLabel(provider, options)}  ·  ${models.size} 个模型").apply {
                addActionListener { chooseModel(models.first()) }
            })
        }
        if (menu.componentCount == 0) menu.add(JMenuItem("没有可用供应商").apply { isEnabled = false })
        menu.show(providerPicker, 0, providerPicker.height)
    }

    private fun showModelPicker() {
        val options = sessionOptions ?: return refreshSessionOptions()
        val menu = JPopupMenu()
        val provider = options.currentModel?.provider.orEmpty()
        options.models.filter { provider.isBlank() || it.provider == provider }
            .sortedBy { it.name.ifBlank { it.id } }
            .forEach { model ->
                menu.add(JMenuItem(model.name.ifBlank { model.id }).apply {
                    addActionListener { chooseModel(model) }
                })
            }
        if (menu.componentCount == 0) menu.add(JMenuItem("没有可用模型").apply { isEnabled = false })
        menu.pack()
        menu.show(modelPicker, 0, -menu.preferredSize.height - 6)
    }

    private fun providerLabel(provider: String, options: IdeSessionOptions): String =
        options.providerNames[provider]?.ifBlank { provider } ?: provider

    private fun chooseModel(model: IdeModel) {
        if (modelBusy || thinkingBusy || requestInFlight || activeRequestId != null) return
        modelBusy = true
        updateActions()
        setStatus("正在切换模型…", ReviewStatus.WAITING)
        client.setModel(model.provider, model.id) { selected, error ->
            SwingUtilities.invokeLater {
                modelBusy = false
                if (error != null || selected == null) {
                    updateActions()
                    setStatus(error ?: "模型切换失败", ReviewStatus.ERROR)
                    return@invokeLater
                }
                sessionOptions = sessionOptions?.copy(currentModel = selected)
                updatePickerLabels()
                updateActions()
                setStatus("已切换：${selected.name.ifBlank { selected.id }}", ReviewStatus.READY)
                refreshSessionOptions()
            }
        }
    }

    private fun thinkingLevelLabel(level: String): String = when (level) {
        "off" -> "关闭"
        "minimal" -> "最少"
        "low" -> "低"
        "medium" -> "中"
        "high" -> "高"
        "xhigh" -> "极高"
        "max" -> "最大"
        else -> level
    }

    private fun showThinkingPicker() {
        val options = sessionOptions
        val levels = options?.thinkingLevels?.takeIf { it.isNotEmpty() } ?: listOf("off")
        val current = options?.currentThinkingLevel?.takeIf { it.isNotBlank() } ?: "off"
        val menu = JPopupMenu()
        levels.forEach { level ->
            menu.add(JMenuItem("${thinkingLevelLabel(level)}${if (level == current) "  ✓" else ""}").apply {
                addActionListener { chooseThinkingLevel(level) }
            })
        }
        menu.pack()
        menu.show(thinkingPicker, 0, -menu.preferredSize.height - 6)
    }

    private fun chooseThinkingLevel(level: String) {
        if (thinkingBusy || modelBusy || requestInFlight || activeRequestId != null) return
        if (level == (sessionOptions?.currentThinkingLevel ?: "off")) return
        thinkingBusy = true
        updateActions()
        setStatus("正在切换思考强度…", ReviewStatus.WAITING)
        client.setThinkingLevel(level, activeSessionFile) { selected, error ->
            SwingUtilities.invokeLater {
                thinkingBusy = false
                if (error != null || selected == null) {
                    updateActions()
                    setStatus(error ?: "思考强度切换失败", ReviewStatus.ERROR)
                    return@invokeLater
                }
                sessionOptions = sessionOptions?.copy(currentThinkingLevel = selected)
                updatePickerLabels()
                updateActions()
                setStatus("思考强度：${thinkingLevelLabel(selected)}", ReviewStatus.READY)
            }
        }
    }

    override fun dispose() {
        sidebarAnimation?.stop()
        sidebarAnimation = null
        client.dispose()
    }

    private fun createSessionSidebar(): JPanel = object : JPanel(BorderLayout(0, 10)) {
        override fun paintComponent(graphics: Graphics) {
            val canvas = graphics.create() as Graphics2D
            canvas.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
            canvas.color = Palette.surface
            canvas.fillRoundRect(-14, 0, SIDEBAR_WIDTH + 14, height, 14, 14)
            for (i in 0 until SIDEBAR_SHADOW) {
                canvas.color = Color(0, 0, 0, (40 * (1f - i.toFloat() / SIDEBAR_SHADOW)).toInt())
                canvas.fillRect(SIDEBAR_WIDTH + i, 0, 1, height)
            }
            canvas.color = Palette.border
            canvas.drawRoundRect(-14, 0, SIDEBAR_WIDTH + 13, height - 1, 14, 14)
            canvas.dispose()
        }
    }.apply {
        isOpaque = true
        background = Palette.surface
        border = BorderFactory.createEmptyBorder(12, 10, 10, 8)

        sessionSearch.toolTipText = "搜索历史会话"
        sessionSearch.font = sessionSearch.font.deriveFont(12f)
        sessionSearch.background = Palette.background
        sessionSearch.foreground = Palette.text
        sessionSearch.border = RoundedBorder(Palette.border, 7)
        sessionSearch.addActionListener { renderSessionRows() }
        sessionSearch.document.addDocumentListener(object : DocumentListener {
            override fun insertUpdate(event: DocumentEvent) = renderSessionRows()
            override fun removeUpdate(event: DocumentEvent) = renderSessionRows()
            override fun changedUpdate(event: DocumentEvent) = renderSessionRows()
        })

        newSession.toolTipText = "新建会话"
        newSession.addActionListener { createSession() }
        sessionCount.font = sessionCount.font.deriveFont(Font.PLAIN, 10f)
        sessionCount.foreground = Palette.textFaint
        val titleBar = JPanel(BorderLayout(4, 0)).apply {
            isOpaque = false
            add(JLabel("会话").apply {
                font = font.deriveFont(Font.BOLD, 12f)
                foreground = Palette.text
            }, BorderLayout.WEST)
            add(sessionCount, BorderLayout.CENTER)
            add(newSession, BorderLayout.EAST)
        }
        sessionRows.isOpaque = true
        sessionRows.background = Palette.surface
        sessionRows.layout = BoxLayout(sessionRows, BoxLayout.Y_AXIS)
        val scroll = JScrollPane(sessionRows).apply {
            isOpaque = true
            background = Palette.surface
            border = BorderFactory.createEmptyBorder()
            viewportBorder = BorderFactory.createEmptyBorder()
            viewport.isOpaque = true
            viewport.background = Palette.surface
            horizontalScrollBarPolicy = JScrollPane.HORIZONTAL_SCROLLBAR_NEVER
            verticalScrollBarPolicy = JScrollPane.VERTICAL_SCROLLBAR_AS_NEEDED
            minimumSize = Dimension(0, 0)
        }
        val top = JPanel(BorderLayout(0, 8)).apply {
            isOpaque = false
            add(titleBar, BorderLayout.NORTH)
        }
        sessionSearch.preferredSize = Dimension(10, 32)
        top.add(sessionSearch, BorderLayout.SOUTH)
        add(top, BorderLayout.NORTH)
        add(scroll, BorderLayout.CENTER)
    }

    private fun refreshSessionList() {
        if (sessionBusy) return
        client.listSessions { values, error ->
            SwingUtilities.invokeLater {
                if (error != null) {
                    sessionCount.text = ""
                    if (!requestInFlight && activeRequestId == null) setStatus("会话列表暂不可用", ReviewStatus.WARNING)
                    return@invokeLater
                }
                sessions = values.sortedByDescending { it.mtime }
                sessionCount.text = if (sessions.isEmpty()) "" else sessions.size.toString()
                renderSessionRows()
            }
        }
    }

    private fun renderSessionRows() {
        val query = sessionSearch.text.trim().lowercase()
        sessionRows.removeAll()
        val visible = sessions.filter {
            query.isEmpty() || it.title.lowercase().contains(query) || (it.name ?: "").lowercase().contains(query)
        }
        visible.forEach { session ->
            val row = SessionRow(session, session.file == activeSessionFile) { selectSession(session) }
            sessionRows.add(row)
            sessionRows.add(Box.createVerticalStrut(4))
        }
        if (visible.isEmpty()) {
            val empty = JPanel().apply {
                isOpaque = true
                background = Palette.surface
                layout = BoxLayout(this, BoxLayout.Y_AXIS)
                border = BorderFactory.createEmptyBorder(28, 8, 8, 4)
                add(JLabel(if (query.isEmpty()) "还没有会话" else "没有匹配会话").apply {
                    alignmentX = LEFT_ALIGNMENT
                    font = font.deriveFont(Font.BOLD, 12f)
                    foreground = Palette.text
                })
                add(Box.createVerticalStrut(4))
                add(JLabel(if (query.isEmpty()) "发送第一条消息后会出现在这里" else "换个关键词试试").apply {
                    alignmentX = LEFT_ALIGNMENT
                    font = font.deriveFont(Font.PLAIN, 11f)
                    foreground = Palette.textFaint
                })
            }
            sessionRows.add(empty)
        }
        sessionRows.revalidate()
        sessionRows.repaint()
    }

    private fun createSession() {
        if (requestInFlight || activeRequestId != null || sessionBusy || modelBusy || thinkingBusy) {
            setStatus("当前请求仍在运行", ReviewStatus.WARNING)
            return
        }
        sessionBusy = true
        updateActions()
        client.newSession { session, error ->
            SwingUtilities.invokeLater {
                sessionBusy = false
                updateActions()
                if (error != null || session == null) {
                    setStatus(error ?: "新建会话失败", ReviewStatus.ERROR)
                    return@invokeLater
                }
                activeSessionFile = session.file
                historyLoadedFile = null
                sessionTitle.text = session.title.ifBlank { "新会话" }
                if (sidebarOpen) setSidebarOpen(false)
                output.clearConversation()
                resetChanges()
                showEmptyState()
                setStatus("新会话已准备", ReviewStatus.READY)
                refreshSessionList()
                refreshSessionOptions()
                prompt.requestFocusInWindow()
            }
        }
    }

    private fun selectSession(session: IdeSession) {
        if (session.file == activeSessionFile) {
            if (historyLoadedFile == session.file) return
            if (sessionBusy) return
            sessionBusy = true
            updateActions()
            setStatus("正在读取会话…", ReviewStatus.WAITING)
            loadHistory(session.file)
            return
        }
        if (requestInFlight || activeRequestId != null || sessionBusy || modelBusy || thinkingBusy) {
            setStatus("当前请求仍在运行", ReviewStatus.WARNING)
            return
        }
        sessionBusy = true
        sessionOperation += 1
        val operation = sessionOperation
        updateActions()
        setStatus("正在打开会话…", ReviewStatus.WAITING)
        client.switchSession(session.file) { switched, error ->
            SwingUtilities.invokeLater {
                if (operation != sessionOperation) return@invokeLater
                if (error != null || switched == null) {
                    sessionBusy = false
                    updateActions()
                    setStatus(error ?: "切换会话失败", ReviewStatus.ERROR)
                    return@invokeLater
                }
                activeSessionFile = switched.file
                historyLoadedFile = null
                sessionTitle.text = session.title.ifBlank { "新会话" }
                if (sidebarOpen) setSidebarOpen(false)
                output.clearConversation()
                resetChanges()
                showEmptyState()
                renderSessionRows()
                refreshSessionOptions()
                loadHistory(switched.file)
            }
        }
    }

    private fun loadHistory(file: String) {
        client.loadHistory(file) { history, error ->
            SwingUtilities.invokeLater {
                if (file != activeSessionFile) return@invokeLater
                sessionBusy = false
                updateActions()
                if (error != null || history == null) {
                    historyLoadedFile = null
                    setStatus(error ?: "无法读取会话历史", ReviewStatus.ERROR)
                    return@invokeLater
                }
                output.clearConversation()
                history.messages.forEach { message ->
                    when (message.role) {
                        "user" -> output.appendUserMessage(message.text)
                        "summary" -> output.appendSystemMessage("会话摘要", message.text)
                        "tool" -> output.appendToolMessage(message)
                        else -> if (message.text.isNotBlank()) output.appendAssistantMessage(message.text)
                    }
                }
                historyLoadedFile = file
                if (output.hasConversation()) {
                    (outputCards.layout as CardLayout).show(outputCards, OUTPUT_CARD)
                    output.scrollToBottom()
                }
                setStatus("历史会话", ReviewStatus.READY)
            }
        }
    }

    private fun submitPrompt(editor: Editor?) {
        if (requestInFlight || activeRequestId != null || modelBusy || thinkingBusy) {
            setStatus("当前请求仍在运行", ReviewStatus.WARNING)
            return
        }
        val context = editor?.let(::readEditorContext) ?: pendingContext
        val message = prompt.text.trim().ifBlank {
            if (context != null) DEFAULT_CONTEXT_PROMPT else ""
        }
        if (message.isEmpty()) {
            setStatus("请输入问题", ReviewStatus.WARNING)
            prompt.requestFocusInWindow()
            return
        }
        val root = project.basePath
        if (root == null) {
            setStatus("无法确定当前项目目录", ReviewStatus.ERROR)
            return
        }
        resetChanges()
        val submissionId = UUID.randomUUID().toString()
        requestInFlight = true
        activeRequestId = null
        activeSubmissionId = submissionId
        updateActions()
        client.submit(
            ReviewPayload(
                projectRoot = root,
                sessionFile = activeSessionFile,
                filePath = context?.filePath,
                selection = context?.selection,
                code = context?.code,
                language = context?.language,
                prompt = message,
                submissionId = submissionId,
            )
        )
        output.appendUserMessage(message)
        (outputCards.layout as CardLayout).show(outputCards, OUTPUT_CARD)
        prompt.text = ""
        pendingContext = null
        contextPreview.text = ""
        contextBar.isVisible = false
        contextPreviewScroll.isVisible = false
        revalidate()
        setStatus("正在发送…", ReviewStatus.WAITING)
    }

    private fun clearContext() {
        pendingContext = null
        contextPreview.text = ""
        contextBar.isVisible = false
        contextPreviewScroll.isVisible = false
        contextBar.revalidate()
        contextBar.repaint()
        revalidate()
        setStatus("已移除代码上下文", ReviewStatus.IDLE)
        prompt.requestFocusInWindow()
    }

    private fun resetChanges() {
        changesPanel.removeAll()
        changesExpanded = false
        changedFileCount = 0
        changedPaths.clear()
        changesToggle.text = ""
        changesToggle.icon = AllIcons.Actions.Expandall
        changesView.isVisible = false
        changesScroll.isVisible = false
        changesScroll.preferredSize = Dimension(10, 0)
        changesPanel.revalidate()
        changesPanel.repaint()
        changesScroll.revalidate()
        outputCards.revalidate()
        outputCards.repaint()
    }

    private fun readEditorContext(editor: Editor): EditorContext? {
        val file = FileDocumentManager.getInstance().getFile(editor.document)
        val root = project.basePath
        if (file == null || root == null) {
            setStatus("无法读取当前文件", ReviewStatus.ERROR)
            return null
        }
        val selection = editor.selectionModel
        val hasSelection = selection.hasSelection()
        val startOffset = if (hasSelection) selection.selectionStart else 0
        val endOffset = if (hasSelection) selection.selectionEnd else editor.document.textLength
        val startLine = editor.document.getLineNumber(startOffset)
        val endLine = if (hasSelection) editor.document.getLineNumber(endOffset) else editor.document.lineCount - 1
        val startColumn = startOffset - editor.document.getLineStartOffset(startLine) + 1
        val endColumn = endOffset - editor.document.getLineStartOffset(endLine) + 1
        return EditorContext(
            file.name,
            file.path,
            SelectionRange(startLine + 1, endLine + 1, startColumn, endColumn),
            if (hasSelection) selection.selectedText.orEmpty() else editor.document.text,
            file.fileType.name,
        )
    }

    private fun handleEvent(event: JsonObject) {
        SwingUtilities.invokeLater { handleEventOnEdt(event) }
    }

    private fun handleEventOnEdt(event: JsonObject) {
        when (event.get("type")?.asString) {
            "bridge.ready" -> {
                setStatus("PI Desktop 已连接", ReviewStatus.READY)
                status.toolTipText = null
            }
            "review.submitted" -> if (matchesSubmission(event)) {
                requestInFlight = false
                activeRequestId = event.get("requestId")?.asString
                updateActions()
                setStatus("已发送，等待 PI Desktop…", ReviewStatus.WAITING)
            }
            "review.accepted" -> if (matchesSubmission(event)) {
                requestInFlight = false
                activeRequestId = event.get("requestId")?.asString
                updateActions()
                setStatus("已排队，等待 PI Desktop…", ReviewStatus.WAITING)
            }
            "review.delta" -> if (matches(event)) {
                if (event.get("kind")?.asString == "text") {
                    event.get("delta")?.asString?.takeIf { it.isNotEmpty() }?.let(::queueDelta)
                }
            }
            "review.assistant_start" -> if (matches(event)) setStatus("PI Desktop 正在生成回复…", ReviewStatus.RUNNING)
            "review.tool_start" -> if (matches(event)) {
                output.appendToolStart(
                    event.get("toolCallId")?.asString,
                    event.get("name")?.asString ?: "tool",
                    event.get("args")?.takeIf { it.isJsonObject }?.asJsonObject,
                )
                setStatus(toolStatus(event.get("name")?.asString), ReviewStatus.RUNNING)
            }
            "review.tool_end" -> if (matches(event)) {
                output.finishTool(
                    event.get("toolCallId")?.asString,
                    event.get("name")?.asString ?: "tool",
                    event.get("output")?.asString.orEmpty(),
                    event.get("error")?.asBoolean == true,
                )
                setStatus("PI Desktop 正在处理…", ReviewStatus.RUNNING)
            }
            "review.agent_end" -> if (matches(event)) setStatus("正在整理审查结果…", ReviewStatus.WAITING)
            "review.started" -> if (matches(event)) {
                event.get("sessionFile")?.asString?.takeIf { it.isNotBlank() }?.let { file ->
                    activeSessionFile = file
                    sessionTitle.text = sessions.firstOrNull { it.file == file }?.title ?: "当前会话"
                    renderSessionRows()
                }
                setStatus("PI Desktop 正在处理…", ReviewStatus.RUNNING)
            }
            "review.change" -> if (matches(event)) appendChanges(event)
            "review.completed" -> if (matches(event)) {
                finishRequest("审查完成", ReviewStatus.SUCCESS)
                refreshSessionList()
            }
            "review.cancelled" -> if (matches(event)) {
                finishRequest("已停止", ReviewStatus.IDLE)
            }
            "review.error" -> if (matchesReviewError(event)) {
                output.appendSystemMessage("错误", event.get("error")?.asString ?: "未知错误")
                (outputCards.layout as CardLayout).show(outputCards, OUTPUT_CARD)
                finishRequest("请求失败", ReviewStatus.ERROR)
            }
            "bridge.error" -> {
                output.finishAssistant()
                requestInFlight = false
                activeRequestId = null
                activeSubmissionId = null
                updateActions()
                setStatus("PI Desktop 连接断开，正在重连…", ReviewStatus.ERROR)
                status.toolTipText = event.get("error")?.asString
            }
            "navigation.open" -> navigate(event)
        }
    }

    private fun finishRequest(label: String, state: ReviewStatus) {
        output.finishAssistant()
        requestInFlight = false
        activeRequestId = null
        activeSubmissionId = null
        updateActions()
        setStatus(label, state)
    }

    private fun setStatus(text: String, state: ReviewStatus) {
        status.text = text
        statusDot.state = state
        statusDot.repaint()
    }

    private fun updateActions() {
        val active = requestInFlight || activeRequestId != null || sessionBusy || modelBusy || thinkingBusy
        ask.isEnabled = !active
        stop.isEnabled = activeRequestId != null
        newSession.isEnabled = !active
        chatNewSession.isEnabled = !active
        refreshSessions.isEnabled = !sessionBusy
        providerPicker.isEnabled = !active
        modelPicker.isEnabled = !active
        thinkingPicker.isEnabled = !active
    }

    private fun toolStatus(name: String?): String = when (name?.lowercase()) {
        "read", "read_file", "glob", "find", "grep", "search" -> "正在搜索项目代码…"
        "apply_patch", "edit", "write" -> "正在修改项目文件…"
        "terminal", "exec", "run" -> "正在运行检查命令…"
        else -> "正在执行 PI Desktop 操作…"
    }

    private fun queueDelta(text: String) {
        pendingDelta.append(text)
        flushDelta()
    }

    private fun flushDelta() {
        val text = pendingDelta.drain()
        if (text.isNotEmpty()) {
            output.appendAssistantDelta(text)
            (outputCards.layout as CardLayout).show(outputCards, OUTPUT_CARD)
        }
    }

    private fun matches(event: JsonObject): Boolean {
        val submissionId = event.get("submissionId")?.asString
        if (submissionId != null) return activeSubmissionId == submissionId
        val requestId = event.get("requestId")?.asString ?: return false
        return activeRequestId == requestId
    }

    private fun matchesSubmission(event: JsonObject): Boolean {
        val submissionId = event.get("submissionId")?.asString
        if (submissionId != null) return activeSubmissionId == submissionId
        val requestId = event.get("requestId")?.asString ?: return false
        return activeRequestId == requestId || (activeRequestId == null && requestInFlight)
    }

    private fun matchesReviewError(event: JsonObject): Boolean {
        if (event.has("submissionId") || event.has("requestId")) return matches(event)
        return !requestInFlight && activeRequestId == null
    }

    private fun appendChanges(event: JsonObject) {
        (outputCards.layout as CardLayout).show(outputCards, OUTPUT_CARD)
        event.getAsJsonArray("files")?.forEach { file ->
            val item = file.asJsonObject
            val path = item.get("path")?.asString?.takeIf { it.isNotBlank() } ?: return@forEach
            if (changedPaths.add(path)) changedFileCount = changedPaths.size
            val diff = item.get("diff")?.asString.orEmpty()
            val row = JPanel(BorderLayout(8, 0)).apply {
                isOpaque = false
                border = RoundedBorder(Palette.border, 8)
                maximumSize = Dimension(Int.MAX_VALUE, 44)
            }
            val details = JPanel().apply {
                isOpaque = false
                layout = BoxLayout(this, BoxLayout.Y_AXIS)
                border = BorderFactory.createEmptyBorder(6, 10, 6, 0)
            }
            details.add(JLabel(path).apply {
                font = Font(Font.SANS_SERIF, Font.BOLD, 11)
                foreground = Palette.text
            })
            details.add(JLabel("${changeLabel(item.get("status")?.asString)}  +${item.get("add")?.asInt ?: 0}  -${item.get("del")?.asInt ?: 0}").apply {
                font = Font(Font.MONOSPACED, Font.PLAIN, 10)
                foreground = Palette.textDim
            })
            val actions = JPanel(FlowLayout(FlowLayout.RIGHT, 6, 6)).apply {
                isOpaque = false
                if (diff.isNotBlank()) {
                    add(ReviewButton("查看", primary = false, width = 54).apply {
                        addActionListener { showDiff(path, diff) }
                    })
                }
                add(ReviewButton("打开", primary = false, width = 54).apply {
                    addActionListener { openPath(path) }
                })
            }
            row.add(details, BorderLayout.CENTER)
            row.add(actions, BorderLayout.EAST)
            changesPanel.add(row)
            changesPanel.add(Box.createVerticalStrut(6))
        }
        if (changesPanel.componentCount == 0) return
        changesToggle.text = "已修改 $changedFileCount 个文件"
        changesToggle.isVisible = true
        changesExpanded = true
        changesView.isVisible = true
        changesScroll.isVisible = true
        changesPanel.revalidate()
        changesScroll.preferredSize = Dimension(10, minOf(160, changesPanel.preferredSize.height))
        changesScroll.revalidate()
        changesView.revalidate()
        outputCards.revalidate()
        outputCards.repaint()
    }

    private fun changeLabel(status: String?): String = when (status) {
        "added" -> "新增"
        "deleted" -> "删除"
        "renamed" -> "重命名"
        else -> "修改"
    }

    private fun showDiff(path: String, diff: String) {
        val diffArea = JTextArea(diff).apply {
            isEditable = false
            lineWrap = false
            font = Font(Font.MONOSPACED, Font.PLAIN, 12)
            margin = Insets(10, 12, 10, 12)
        }
        val diffScroll = JScrollPane(diffArea).apply {
            preferredSize = Dimension(760, 420)
        }
        JOptionPane.showMessageDialog(
            SwingUtilities.getWindowAncestor(this),
            diffScroll,
            "改动 · $path",
            JOptionPane.PLAIN_MESSAGE,
        )
    }

    private fun openPath(path: String, line: Int = 1, column: Int = 1): Boolean {
        val file = runCatching {
            val candidate = Paths.get(path)
            val fullPath = if (candidate.isAbsolute) candidate else Paths.get(project.basePath ?: return false, path)
            LocalFileSystem.getInstance().findFileByPath(fullPath.normalize().toString())
        }.getOrNull()
        if (file == null) {
            setStatus("找不到文件：$path", ReviewStatus.ERROR)
            return false
        }
        OpenFileDescriptor(project, file, line - 1, column - 1).navigate(true)
        return true
    }

    private fun navigate(event: JsonObject) {
        val path = event.get("filePath")?.asString ?: return
        if (openPath(path, event.get("line")?.asInt ?: 1, event.get("column")?.asInt ?: 1)) {
            val projectRoot = event.get("projectRoot")?.asString?.takeIf { it.isNotBlank() }
            event.get("id")?.asString?.let { id -> projectRoot?.let { client.acknowledge(id, it) } }
        }
    }

    private fun showEmptyState() {
        (outputCards.layout as CardLayout).show(outputCards, EMPTY_CARD)
    }

    private data class EditorContext(
        val fileName: String,
        val filePath: String,
        val selection: SelectionRange,
        val code: String,
        val language: String,
    )
}

private const val MAX_TOOL_DETAIL_CHARS = 12_000

internal class ConversationView(private val maxChars: Int) : JPanel(), Scrollable {

    private var assistantMessage: ConversationMessage? = null
    private var toolProcess: ToolProcessMessage? = null
    private var contentChars = 0

    init {
        layout = BoxLayout(this, BoxLayout.Y_AXIS)
        isOpaque = true
        background = Palette.background
        border = BorderFactory.createEmptyBorder(14, 18, 20, 18)
    }

    fun clearConversation() {
        removeAll()
        assistantMessage = null
        toolProcess = null
        contentChars = 0
        revalidate()
        repaint()
    }

    fun hasConversation(): Boolean = componentCount > 0

    internal fun contentLength(): Int = contentChars

    fun appendUserMessage(text: String) {
        assistantMessage = null
        toolProcess = null
        appendMessage(ConversationMessage("你", ConversationTone.USER), text)
    }

    fun appendAssistantDelta(text: String) {
        toolProcess = null
        val message = assistantMessage ?: ConversationMessage("PI Desktop", ConversationTone.ASSISTANT).also {
            assistantMessage = it
            addMessage(it)
        }
        message.setGenerating(true)
        appendText(message, text)
        scrollToBottom()
    }

    fun appendAssistantMessage(text: String) {
        assistantMessage = null
        toolProcess = null
        appendMessage(ConversationMessage("PI Desktop", ConversationTone.ASSISTANT), text)
    }

    fun appendSystemMessage(label: String, text: String) {
        assistantMessage = null
        toolProcess = null
        appendMessage(ConversationMessage(label, ConversationTone.SYSTEM), text)
    }

    fun appendToolMessage(message: IdeHistoryMessage) {
        assistantMessage = null
        val process = toolProcess ?: ToolProcessMessage().also {
            toolProcess = it
            addMessage(it)
        }
        val delta = process.addTool(
            message.toolCallId,
            message.toolName ?: message.name ?: "tool",
            message.args?.toString().orEmpty(),
            message.output,
            message.isError,
            message.completed,
            maxChars - contentChars,
        )
        contentChars += delta
        scrollToBottom()
    }

    fun appendToolStart(toolCallId: String?, name: String, args: JsonObject?) {
        assistantMessage = null
        val process = toolProcess ?: ToolProcessMessage().also {
            toolProcess = it
            addMessage(it)
        }
        val delta = process.addTool(toolCallId, name, args?.toString().orEmpty(), "", false, false, maxChars - contentChars)
        contentChars += delta
        scrollToBottom()
    }

    fun finishTool(toolCallId: String?, name: String, output: String, isError: Boolean) {
        val process = toolProcess ?: ToolProcessMessage().also {
            toolProcess = it
            addMessage(it)
        }
        val delta = process.finishTool(toolCallId, name, output, isError, maxChars - contentChars)
        contentChars += delta
        scrollToBottom()
    }

    fun finishAssistant() {
        assistantMessage?.setGenerating(false)
        assistantMessage = null
        toolProcess = null
    }

    fun scrollToBottom() {
        revalidate()
        SwingUtilities.invokeLater {
            scrollRectToVisible(java.awt.Rectangle(0, height, 1, 1))
        }
    }

    override fun getPreferredScrollableViewportSize(): Dimension = Dimension(420, 400)

    override fun getScrollableUnitIncrement(visibleRect: java.awt.Rectangle, orientation: Int, direction: Int): Int = 22

    override fun getScrollableBlockIncrement(visibleRect: java.awt.Rectangle, orientation: Int, direction: Int): Int =
        (visibleRect.height - 22).coerceAtLeast(22)

    override fun getScrollableTracksViewportWidth(): Boolean = true

    override fun getScrollableTracksViewportHeight(): Boolean = false

    private fun appendMessage(message: ConversationMessage, text: String) {
        addMessage(message)
        appendText(message, text)
        message.finish()
        scrollToBottom()
    }

    private fun addMessage(message: JComponent) {
        message.alignmentX = LEFT_ALIGNMENT
        add(message)
        add(Box.createVerticalStrut(if (message is ConversationMessage && message.isUser()) 12 else 18))
        revalidate()
    }

    private fun appendText(message: ConversationMessage, text: String) {
        val value = takeOutput(text)
        if (value.isEmpty()) return
        message.append(value)
    }

    private fun takeOutput(text: String): String {
        val remaining = maxChars - contentChars
        if (remaining <= 0 || text.isEmpty()) return ""
        val value = text.take(remaining)
        contentChars += value.length
        return value
    }

}

private class ToolProcessMessage : JPanel(BorderLayout(0, 5)) {
    private val header = JButton()
    private val body = JPanel()
    private val tools = mutableListOf<ToolRow>()
    private var expanded = false

    init {
        isOpaque = true
        background = Palette.background
        maximumSize = Dimension(Int.MAX_VALUE, Int.MAX_VALUE)
        header.isContentAreaFilled = false
        header.isBorderPainted = false
        header.isFocusPainted = false
        header.horizontalAlignment = SwingConstants.LEFT
        header.foreground = Palette.textDim
        header.font = Font(Font.SANS_SERIF, Font.PLAIN, 11)
        header.margin = Insets(4, 4, 4, 4)
        header.addActionListener {
            expanded = !expanded
            body.isVisible = expanded
            refreshHeader()
            revalidate()
            repaint()
        }
        body.isOpaque = false
        body.layout = BoxLayout(body, BoxLayout.Y_AXIS)
        body.border = BorderFactory.createEmptyBorder(0, 12, 0, 0)
        body.isVisible = false
        add(header, BorderLayout.NORTH)
        add(body, BorderLayout.CENTER)
        refreshHeader()
    }

    fun addTool(
        id: String?,
        name: String,
        args: String,
        output: String,
        isError: Boolean,
        completed: Boolean,
        availableChars: Int,
    ): Int {
        val row = tools.firstOrNull { id != null && it.toolCallId == id }
            ?: tools.lastOrNull { id == null && !it.completed }?.also { it.toolCallId = id }
            ?: ToolRow(id, name).also {
                tools += it
                body.add(it)
                body.add(Box.createVerticalStrut(4))
            }
        val previousChars = row.detailLength()
        val capacity = (availableChars + previousChars).coerceAtLeast(0)
        val nextArgs = args.take(MAX_TOOL_DETAIL_CHARS).take(capacity)
        val nextOutput = output.take(MAX_TOOL_DETAIL_CHARS).take((capacity - nextArgs.length).coerceAtLeast(0))
        row.toolName = name
        row.args = nextArgs
        row.output = nextOutput
        row.isError = isError
        row.completed = completed
        row.refresh()
        refreshHeader()
        revalidate()
        return row.detailLength() - previousChars
    }

    fun finishTool(id: String?, name: String, output: String, isError: Boolean, availableChars: Int): Int {
        val row = tools.firstOrNull { id != null && it.toolCallId == id }
            ?: tools.lastOrNull { !it.completed }
        if (row != null) {
            val previousChars = row.detailLength()
            val capacity = (availableChars + previousChars).coerceAtLeast(0)
            row.output = output.take(MAX_TOOL_DETAIL_CHARS).take((capacity - row.args.length).coerceAtLeast(0))
            row.toolName = name
            row.isError = isError
            row.completed = true
            row.refresh()
            refreshHeader()
            return row.detailLength() - previousChars
        } else {
            return addTool(id, name, "", output, isError, true, availableChars)
        }
    }

    private fun refreshHeader() {
        val failed = tools.count { it.isError }
        val suffix = if (failed == 0) "" else " · $failed 项失败"
        header.text = "${if (expanded) "⌄" else "›"} 分析与执行过程 · ${tools.size} 项$suffix"
    }
}

private class ToolRow(
    var toolCallId: String?,
    var toolName: String,
) : JPanel(BorderLayout(0, 4)) {
    var args: String = ""
    var output: String = ""
    var isError: Boolean = false
    var completed: Boolean = false
    private var expanded = false
    private val header = JButton()
    private val detail = JTextArea()

    init {
        isOpaque = true
        background = Palette.surface
        border = BorderFactory.createCompoundBorder(
            RoundedBorder(Palette.border, 6),
            BorderFactory.createEmptyBorder(3, 7, 3, 7),
        )
        maximumSize = Dimension(Int.MAX_VALUE, 36)
        header.isContentAreaFilled = false
        header.isBorderPainted = false
        header.isFocusPainted = false
        header.horizontalAlignment = SwingConstants.LEFT
        header.margin = Insets(2, 0, 2, 0)
        header.addActionListener {
            expanded = !expanded
            detail.isVisible = expanded
            maximumSize = Dimension(Int.MAX_VALUE, if (expanded) 220 else 36)
            refresh()
            revalidate()
        }
        detail.isEditable = false
        detail.lineWrap = true
        detail.wrapStyleWord = false
        detail.font = Font(Font.MONOSPACED, Font.PLAIN, 11)
        detail.foreground = Palette.textDim
        detail.background = Palette.codeBg
        detail.margin = Insets(7, 8, 7, 8)
        detail.isVisible = false
        add(header, BorderLayout.NORTH)
        add(detail, BorderLayout.CENTER)
        refresh()
    }

    fun detailLength(): Int = args.length + output.length

    fun refresh() {
        val state = when {
            isError -> "✗"
            !completed -> "…"
            else -> "✓"
        }
        header.foreground = if (isError) Color(0xE0, 0x6C, 0x75) else Palette.text
        header.text = "$state  $toolName${if (expanded) "  ⌃" else "  ⌄"}"
        detail.text = buildString {
            if (args.isNotBlank() && args != "{}") append("参数\n").append(args).append('\n')
            if (output.isNotBlank()) append(if (isError) "错误\n" else "输出\n").append(output)
            if (isEmpty()) append(if (completed) "无输出" else "执行中…")
        }
    }
}

private enum class ConversationTone {
    USER,
    ASSISTANT,
    SYSTEM,
}

private val messageHtmlKit: javax.swing.text.html.HTMLEditorKit by lazy {
    javax.swing.text.html.HTMLEditorKit().apply {
        styleSheet.addRule("body { font-family: SansSerif; font-size: 13pt; color: #D6D9DE }")
        styleSheet.addRule("p { margin-top: 2 }")
        styleSheet.addRule("pre { font-family: Monospaced; font-size: 11.5pt; color: #C9CDD4; background-color: #141518 }")
        styleSheet.addRule("code { font-family: Monospaced; font-size: 11.5pt; background-color: #1E2023 }")
        styleSheet.addRule("a { color: #6EA6FF }")
        styleSheet.addRule("ul { margin-left: 14 }")
        styleSheet.addRule("ol { margin-left: 18 }")
        styleSheet.addRule("hr { color: #35373D }")
    }
}

private class ConversationMessage(
    label: String,
    private val tone: ConversationTone,
) : JPanel(BorderLayout(0, 4)) {
    private companion object {
        const val RENDER_THROTTLE_MS = 120
        val ORDERED_ITEM = Regex("^(\\d+)[.)]\\s+(.*)$")
        val INLINE_TOKENS = Regex(
            "(`[^`\\n]+`|\\*\\*[^*\\n]+\\*\\*|\\[[^\\]\\n]+\\]\\([^)\\n]+\\)|\\*[^*\\s][^*\\n]*\\*)",
        )
    }

    private val header = JLabel(label)
    private val body = JTextPane()
    private val raw = StringBuilder()
    private val renderTimer = Timer(RENDER_THROTTLE_MS) { renderNow() }.apply {
        isRepeats = false
        setCoalesce(true)
    }

    init {
        isOpaque = false
        maximumSize = Dimension(Int.MAX_VALUE, Int.MAX_VALUE)
        border = messageBorder()
        when (tone) {
            ConversationTone.USER -> header.isVisible = false
            ConversationTone.ASSISTANT -> {
                header.isVisible = false
                header.font = Font(Font.SANS_SERIF, Font.PLAIN, 11)
                header.foreground = uiColor("ProgressBar.foreground", Color(0x3D, 0xC9, 0x6E))
                add(header, BorderLayout.NORTH)
            }
            ConversationTone.SYSTEM -> {
                header.font = Font(Font.SANS_SERIF, Font.BOLD, 10)
                header.foreground = labelColor()
                add(header, BorderLayout.NORTH)
            }
        }
        body.contentType = "text/html"
        body.editorKit = messageHtmlKit
        body.isEditable = false
        body.isOpaque = false
        body.isFocusable = false
        body.foreground = if (tone == ConversationTone.USER) Palette.text else Color(0xD6, 0xD9, 0xDE)
        body.margin = Insets(0, 0, 0, 0)
        add(body, BorderLayout.CENTER)
    }

    fun isUser(): Boolean = tone == ConversationTone.USER

    override fun getMaximumSize(): Dimension {
        val size = super.getMaximumSize()
        if (tone != ConversationTone.USER) return size
        val parentWidth = parent?.width ?: return size
        return Dimension((parentWidth * 0.85f).toInt().coerceAtLeast(140), size.height)
    }

    fun append(text: String) {
        raw.append(text)
        renderTimer.restart()
        revalidate()
    }

    fun finish() {
        renderTimer.stop()
        renderNow()
    }

    private fun renderNow() {
        val content = renderMarkdown(raw.toString())
        val html = if (tone == ConversationTone.USER) {
            "<html><body><font color=\"#E4E7EB\">$content</font></body></html>"
        } else {
            "<html><body>$content</body></html>"
        }
        body.text = html
        revalidate()
    }

    private fun renderMarkdown(text: String): String {
        if (text.isBlank()) return ""
        val html = StringBuilder()
        val lines = text.split('\n')
        var index = 0
        var blocks = 0
        fun separator() {
            if (blocks > 0) html.append("<div style=\"font-size:5pt\">&nbsp;</div>")
        }
        while (index < lines.size) {
            val line = lines[index]
            val trimmed = line.trimStart()
            when {
                trimmed.startsWith("```") -> {
                    val language = trimmed.removePrefix("```").trim()
                    index += 1
                    val code = StringBuilder()
                    while (index < lines.size && !lines[index].trimStart().startsWith("```")) {
                        code.append(lines[index]).append('\n')
                        index += 1
                    }
                    if (index < lines.size) index += 1
                    separator()
                    if (language.isNotBlank()) {
                        html.append("<div style=\"font-size:10pt; color:#696E76\">")
                            .append(escapeHtml(language.lowercase()))
                            .append("</div>")
                    }
                    html.append("<pre>").append(escapeHtml(code.toString())).append("</pre>")
                    blocks += 1
                }
                trimmed.startsWith("#") && trimmed.length > 1 -> {
                    val level = trimmed.takeWhile { it == '#' }.length.coerceAtMost(3)
                    val size = when (level) {
                        1 -> 15
                        2 -> 14
                        else -> 13
                    }
                    separator()
                    html.append("<div style=\"font-size:${size}pt\"><b>")
                        .append(renderInline(trimmed.dropWhile { it == '#' }.trim()))
                        .append("</b></div>")
                    blocks += 1
                    index += 1
                }
                trimmed == "---" || trimmed == "***" || trimmed == "___" -> {
                    separator()
                    html.append("<hr>")
                    blocks += 1
                    index += 1
                }
                trimmed.startsWith(">") -> {
                    separator()
                    html.append("<div style=\"margin-left:12; color:#8B919A\"><i>")
                        .append(renderInline(trimmed.dropWhile { it == '>' }.trim()))
                        .append("</i></div>")
                    blocks += 1
                    index += 1
                }
                trimmed.startsWith("- ") || trimmed.startsWith("* ") || trimmed.startsWith("+ ") -> {
                    separator()
                    html.append("<ul>")
                    while (index < lines.size) {
                        val item = lines[index].trimStart()
                        if (!(item.startsWith("- ") || item.startsWith("* ") || item.startsWith("+ "))) break
                        html.append("<li>").append(renderInline(item.drop(2))).append("</li>")
                        index += 1
                    }
                    html.append("</ul>")
                    blocks += 1
                }
                ORDERED_ITEM.matches(trimmed) -> {
                    separator()
                    html.append("<ol>")
                    while (index < lines.size) {
                        val item = lines[index].trimStart()
                        val match = ORDERED_ITEM.find(item)
                        if (match == null) break
                        html.append("<li>").append(renderInline(match.groupValues[2])).append("</li>")
                        index += 1
                    }
                    html.append("</ol>")
                    blocks += 1
                }
                trimmed.startsWith("|") -> {
                    separator()
                    val table = StringBuilder()
                    while (index < lines.size && lines[index].trimStart().startsWith("|")) {
                        table.append(lines[index].trimStart()).append('\n')
                        index += 1
                    }
                    html.append("<pre>").append(escapeHtml(table.toString())).append("</pre>")
                    blocks += 1
                }
                trimmed.isEmpty() -> index += 1
                else -> {
                    separator()
                    val paragraph = mutableListOf(trimmed)
                    index += 1
                    while (index < lines.size) {
                        val next = lines[index].trimStart()
                        val plain = next.isNotEmpty() && !next.startsWith("```") && !next.startsWith("#") &&
                            !next.startsWith(">") && !next.startsWith("|") &&
                            !next.startsWith("- ") && !next.startsWith("* ") && !next.startsWith("+ ") &&
                            next != "---" && next != "***" && next != "___" && !ORDERED_ITEM.matches(next)
                        if (!plain) break
                        paragraph += next
                        index += 1
                    }
                    html.append("<p>")
                        .append(paragraph.joinToString("<br>") { renderInline(it) })
                        .append("</p>")
                    blocks += 1
                }
            }
        }
        return html.toString()
    }

    private fun escapeHtml(text: String): String = buildString {
        for (char in text) {
            when (char) {
                '&' -> append("&amp;")
                '<' -> append("&lt;")
                '>' -> append("&gt;")
                '"' -> append("&quot;")
                else -> append(char)
            }
        }
    }

    private fun renderInline(text: String): String {
        val html = StringBuilder()
        var cursor = 0
        INLINE_TOKENS.findAll(text).forEach { match ->
            if (match.range.first > cursor) html.append(escapeHtml(text.substring(cursor, match.range.first)))
            val token = match.value
            when {
                token.startsWith("`") -> html.append("<code>")
                    .append(escapeHtml(token.substring(1, token.length - 1)))
                    .append("</code>")
                token.startsWith("**") -> html.append("<b>")
                    .append(escapeHtml(token.substring(2, token.length - 2)))
                    .append("</b>")
                token.startsWith("[") -> {
                    val close = token.indexOf(']')
                    val label = token.substring(1, close)
                    val target = token.substring(close + 2, token.length - 1)
                    html.append("<a href=\"").append(escapeHtml(target)).append("\">")
                        .append(escapeHtml(label))
                        .append("</a>")
                }
                else -> html.append("<i>")
                    .append(escapeHtml(token.substring(1, token.length - 1)))
                    .append("</i>")
            }
            cursor = match.range.last + 1
        }
        if (cursor < text.length) html.append(escapeHtml(text.substring(cursor)))
        return html.toString()
    }

    fun setGenerating(generating: Boolean) {
        if (tone != ConversationTone.ASSISTANT) return
        header.text = "正在生成…"
        header.isVisible = generating
    }

    override fun paintComponent(graphics: Graphics) {
        super.paintComponent(graphics)
        if (tone == ConversationTone.ASSISTANT) return
        val canvas = graphics.create() as Graphics2D
        canvas.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
        canvas.color = messageBackground()
        canvas.fillRoundRect(0, 0, width - 1, height - 1, 12, 12)
        canvas.dispose()
    }

    private fun messageBorder(): javax.swing.border.Border = when (tone) {
        ConversationTone.USER -> BorderFactory.createEmptyBorder(9, 14, 9, 14)
        ConversationTone.SYSTEM -> BorderFactory.createCompoundBorder(
            RoundedBorder(Color(0xE0, 0x6C, 0x75, 90), 8),
            BorderFactory.createEmptyBorder(9, 11, 9, 11),
        )
        ConversationTone.ASSISTANT -> BorderFactory.createEmptyBorder(2, 0, 0, 0)
    }

    private fun messageBackground(): Color = when (tone) {
        ConversationTone.USER -> Palette.surfaceHover
        ConversationTone.SYSTEM -> Color(0xE0, 0x6C, 0x75, 18)
        ConversationTone.ASSISTANT -> Color(0, 0, 0, 0)
    }

    private fun labelColor(): Color = when (tone) {
        ConversationTone.USER -> uiColor("ProgressBar.foreground", Color(0x3D, 0xC9, 0x6E))
        ConversationTone.SYSTEM -> Color(0xE0, 0x6C, 0x75)
        ConversationTone.ASSISTANT -> uiColor("Label.foreground", Color(0xF2, 0xF4, 0xF8))
    }
}

private class SessionRow(
    private val session: IdeSession,
    private val selected: Boolean,
    onClick: () -> Unit,
) : JButton() {
    private companion object {
        const val ROW_HEIGHT = 46
        const val HORIZONTAL_PADDING = 12
        const val CORNER_RADIUS = 6
    }

    init {
        isContentAreaFilled = false
        isBorderPainted = false
        isFocusPainted = false
        isOpaque = false
        preferredSize = Dimension(0, ROW_HEIGHT)
        minimumSize = Dimension(0, ROW_HEIGHT)
        maximumSize = Dimension(Int.MAX_VALUE, ROW_HEIGHT)
        toolTipText = listOfNotNull(session.title.takeIf { it.isNotBlank() }, session.file).joinToString("\n")
        cursor = java.awt.Cursor.getPredefinedCursor(java.awt.Cursor.HAND_CURSOR)
        addActionListener { onClick() }
    }

    override fun paintComponent(graphics: Graphics) {
        val canvas = graphics.create() as Graphics2D
        canvas.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
        val fill = when {
            selected -> Palette.selection
            model.isRollover -> Palette.surfaceHover
            else -> null
        }
        if (fill != null) {
            canvas.color = fill
            canvas.fillRoundRect(0, 0, width - 1, height - 1, CORNER_RADIUS, CORNER_RADIUS)
        }
        if (selected) {
            canvas.color = uiColor("ProgressBar.foreground", Color(0x3D, 0xC9, 0x6E))
            canvas.fillRoundRect(4, height / 2 - 9, 3, 18, 2, 2)
        }
        canvas.font = UIManager.getFont("Label.font")?.deriveFont(Font.BOLD, 12f)
            ?: Font(Font.SANS_SERIF, Font.BOLD, 12)
        canvas.color = Palette.text
        val title = ellipsize(session.title.ifBlank { "未命名会话" }, canvas.fontMetrics, width - HORIZONTAL_PADDING * 2)
        canvas.drawString(title, HORIZONTAL_PADDING, 19)
        canvas.font = Font(Font.SANS_SERIF, Font.PLAIN, 10)
        canvas.color = Palette.textDim
        canvas.drawString(sessionRelativeTime(session.mtime), HORIZONTAL_PADDING, height - 11)
        if (hasFocus()) {
            canvas.color = uiColor("Component.focusColor", Color(0x3D, 0x86, 0xD9))
            canvas.drawRoundRect(0, 0, width - 2, height - 2, CORNER_RADIUS, CORNER_RADIUS)
        }
        canvas.dispose()
    }

    private fun ellipsize(text: String, metrics: java.awt.FontMetrics, maxWidth: Int): String {
        if (maxWidth <= 0) return ""
        var value = text
        while (value.isNotEmpty() && metrics.stringWidth("$value…") > maxWidth) value = value.dropLast(1)
        return if (value == text) value else "$value…"
    }
}

private const val SECONDS_PER_MINUTE = 60L
private const val MINUTES_PER_HOUR = 60L
private const val HOURS_PER_DAY = 24L
private const val DAYS_PER_WEEK = 7L

private fun sessionRelativeTime(mtime: Double): String {
    val timestamp = mtime.toLong()
    if (timestamp <= 0) return "历史会话"
    val elapsed = java.time.Duration.between(
        java.time.Instant.ofEpochMilli(timestamp),
        java.time.Instant.now(),
    ).seconds.coerceAtLeast(0)
    val minutes = elapsed / SECONDS_PER_MINUTE
    return when {
        minutes < 1 -> "刚刚"
        minutes < MINUTES_PER_HOUR -> "${minutes}分钟前"
        minutes < MINUTES_PER_HOUR * HOURS_PER_DAY -> "${minutes / MINUTES_PER_HOUR}小时前"
        minutes < MINUTES_PER_HOUR * HOURS_PER_DAY * DAYS_PER_WEEK -> "${minutes / (MINUTES_PER_HOUR * HOURS_PER_DAY)}天前"
        else -> java.time.Instant.ofEpochMilli(timestamp)
            .atZone(java.time.ZoneId.systemDefault())
            .format(java.time.format.DateTimeFormatter.ofPattern("MM-dd"))
    }
}

private object Palette {
    val background = Color(0x1A, 0x1B, 0x1E)
    val surface = Color(0x22, 0x24, 0x28)
    val surfaceHover = Color(0x2A, 0x2C, 0x31)
    val selection = Color(0x2D, 0x35, 0x42)
    val border = Color(0x35, 0x37, 0x3D)
    val codeBg = Color(0x14, 0x15, 0x18)
    val text = Color(0xE4, 0xE7, 0xEB)
    val textDim = Color(0x8B, 0x91, 0x9A)
    val textFaint = Color(0x69, 0x6E, 0x76)
}

private fun uiColor(key: String, fallback: Color): Color = UIManager.getColor(key) ?: fallback

private class SurfacePanel(
    private val fillColor: Color,
    private val borderColor: Color,
    private val focusedBorderColor: Color,
    private val radius: Int,
) : JPanel() {
    private var focused = false

    init {
        isOpaque = false
    }

    fun setFocused(value: Boolean) {
        focused = value
        repaint()
    }

    override fun paintComponent(graphics: Graphics) {
        super.paintComponent(graphics)
        val canvas = graphics.create() as Graphics2D
        canvas.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
        canvas.color = fillColor
        canvas.fillRoundRect(0, 0, width - 1, height - 1, radius, radius)
        canvas.color = if (focused) focusedBorderColor else borderColor
        canvas.drawRoundRect(0, 0, width - 1, height - 1, radius, radius)
        canvas.dispose()
    }
}

private class ReviewButton(
    text: String = "",
    private val primary: Boolean,
    width: Int = if (primary) 92 else 76,
    icon: Icon? = null,
    private val flat: Boolean = false,
    private val circle: Boolean = false,
) : JButton(text) {
    init {
        this.icon = icon
        isContentAreaFilled = false
        isBorderPainted = false
        isFocusPainted = false
        isOpaque = false
        margin = if (icon == null) Insets(0, 14, 0, 14) else Insets(0, 8, 0, 8)
        iconTextGap = 6
        preferredSize = Dimension(width, if (circle) width else 32)
        font = font.deriveFont(Font.PLAIN, 12.5f)
        cursor = java.awt.Cursor.getPredefinedCursor(java.awt.Cursor.HAND_CURSOR)
    }

    override fun paintComponent(graphics: Graphics) {
        val canvas = graphics.create() as Graphics2D
        canvas.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
        val accent = uiColor("Button.defaultBackground", uiColor("ProgressBar.foreground", Color(0x3D, 0x86, 0xD9)))
        val border = uiColor("Component.border", Color(0x3A, 0x3D, 0x43))
        val panel = uiColor("Panel.background", Color(0x1E, 0x1F, 0x22))
        val fill = when {
            !isEnabled -> panel
            primary && model.isPressed -> accent.darker()
            primary && model.isRollover -> accent.brighter()
            primary -> accent
            flat && model.isRollover -> uiColor("Component.focusColor", panel)
            flat -> Color(0, 0, 0, 0)
            model.isPressed -> uiColor("Button.selectBackground", panel)
            model.isRollover -> uiColor("Component.focusColor", panel)
            else -> panel
        }
        canvas.color = fill
        val radius = if (circle) width.toFloat() else 8f
        canvas.fill(RoundRectangle2D.Float(0.5f, 0.5f, width - 1f, height - 1f, radius, radius))
        if (!flat || primary) {
            canvas.color = if (primary && isEnabled) accent else border
            canvas.draw(RoundRectangle2D.Float(0.5f, 0.5f, width - 1f, height - 1f, radius, radius))
        }
        foreground = when {
            !isEnabled -> uiColor("Button.disabledText", Color(0x69, 0x6F, 0x7A))
            primary -> Color.WHITE
            else -> uiColor("Button.foreground", uiColor("Label.foreground", Color.LIGHT_GRAY))
        }
        super.paintComponent(canvas)
        canvas.dispose()
    }
}

private class RoundedBorder(private val color: Color, private val radius: Int) : javax.swing.border.Border {
    override fun getBorderInsets(component: java.awt.Component): Insets = Insets(1, 1, 1, 1)

    override fun isBorderOpaque(): Boolean = false

    override fun paintBorder(component: java.awt.Component, graphics: Graphics, x: Int, y: Int, width: Int, height: Int) {
        val canvas = graphics.create() as Graphics2D
        canvas.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
        canvas.color = color
        canvas.draw(RoundRectangle2D.Float(x + 0.5f, y + 0.5f, width - 1f, height - 1f, radius.toFloat(), radius.toFloat()))
        canvas.dispose()
    }
}

internal fun centeredTextBaseline(height: Int, ascent: Int, descent: Int): Int =
    if (ascent < 0) {
        (height - (ascent + descent)) / 2
    } else {
        ((height - (ascent + descent)) / 2) + ascent
    }

private enum class ReviewStatus(val colorKey: String, val fallback: Color) {
    CONNECTING("ProgressBar.indeterminateForeground", Color(0xE6, 0xB4, 0x22)),
    READY("ProgressBar.foreground", Color(0x3D, 0xC9, 0x6E)),
    WAITING("Button.defaultBackground", Color(0x3D, 0x86, 0xD9)),
    RUNNING("Button.defaultBackground", Color(0x3D, 0x86, 0xD9)),
    SUCCESS("ProgressBar.foreground", Color(0x3D, 0xC9, 0x6E)),
    WARNING("ProgressBar.indeterminateForeground", Color(0xE6, 0xB4, 0x22)),
    ERROR("Component.errorFocusColor", Color(0xE0, 0x6C, 0x75)),
    IDLE("Label.disabledForeground", Color(0x76, 0x7D, 0x88)),
}

private class StatusDot(var state: ReviewStatus) : JComponent() {
    init {
        isOpaque = false
        preferredSize = Dimension(7, 7)
        minimumSize = preferredSize
        maximumSize = preferredSize
    }

    override fun paintComponent(graphics: Graphics) {
        val canvas = graphics.create() as Graphics2D
        canvas.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
        canvas.color = uiColor(state.colorKey, state.fallback)
        canvas.fillOval(0, 0, width, height)
        canvas.dispose()
    }
}

private class PromptArea(private val placeholder: String) : JTextArea(3, 30) {
    init {
        document.addDocumentListener(object : DocumentListener {
            override fun insertUpdate(event: DocumentEvent) = repaint()
            override fun removeUpdate(event: DocumentEvent) = repaint()
            override fun changedUpdate(event: DocumentEvent) = repaint()
        })
        addFocusListener(object : FocusAdapter() {
            override fun focusGained(event: FocusEvent) = repaint()
            override fun focusLost(event: FocusEvent) = repaint()
        })
    }

    override fun paintComponent(graphics: Graphics) {
        super.paintComponent(graphics)
        if (text.isNotEmpty() || hasFocus()) return
        val canvas = graphics.create() as Graphics2D
        canvas.font = font
        canvas.color = Palette.textFaint
        val insets = insets
        canvas.drawString(placeholder, insets.left, insets.top - canvas.fontMetrics.ascent)
        canvas.dispose()
    }
}

internal class ReviewDeltaBuffer(private val maxChars: Int) {
    private val value = StringBuilder()

    fun append(text: String) {
        value.append(text)
        if (value.length > maxChars) value.delete(0, value.length - maxChars)
    }

    fun drain(): String = value.toString().also { value.setLength(0) }
}
