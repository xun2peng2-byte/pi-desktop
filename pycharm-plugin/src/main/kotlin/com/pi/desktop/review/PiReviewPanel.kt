package com.pi.desktop.review

import com.google.gson.JsonObject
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
import javax.swing.JComponent
import javax.swing.JButton
import javax.swing.JLabel
import javax.swing.JOptionPane
import javax.swing.JPanel
import javax.swing.JScrollPane
import javax.swing.JTextArea
import javax.swing.JTextField
import javax.swing.JSplitPane
import javax.swing.KeyStroke
import javax.swing.SwingConstants
import javax.swing.SwingUtilities
import javax.swing.UIManager
import javax.swing.event.DocumentEvent
import javax.swing.event.DocumentListener

class PiReviewPanel(private val project: Project) : JPanel(BorderLayout(0, 12)), com.intellij.openapi.Disposable {
    private companion object {
        const val MAX_OUTPUT_CHARS = 200_000
        const val EMPTY_CARD = "empty"
        const val OUTPUT_CARD = "output"
        const val DEFAULT_CONTEXT_PROMPT = "解释这段代码，并指出潜在问题"
    }

    private val output = JTextArea()
    private val prompt = PromptArea("询问当前项目，或从编辑器发送选中的代码…")
    private val status = JLabel("正在连接 PI Desktop…")
    private val statusDot = StatusDot(ReviewStatus.CONNECTING)
    private val ask = ReviewButton("Ask PI", primary = true)
    private val stop = ReviewButton("停止", primary = false)
    private val outputCards = JPanel(CardLayout())
    private val contextBar = JPanel(FlowLayout(FlowLayout.LEFT, 6, 0))
    private val contextLabel = JLabel()
    private val contextClear = ReviewButton("×", primary = false, width = 28)
    private val changesPanel = JPanel()
    private val changesScroll = JScrollPane(changesPanel)
    private val sessionSearch = JTextField()
    private val sessionRows = JPanel()
    private val sessionTitle = JLabel("新会话")
    private val sessionCount = JLabel()
    private val newSession = ReviewButton("+", primary = false, width = 32)
    private val refreshSessions = ReviewButton("↻", primary = false, width = 32)
    private var sessions: List<IdeSession> = emptyList()
    private var activeSessionFile: String? = null
    private var sessionOperation = 0
    private var sessionBusy = false
    @Volatile private var activeRequestId: String? = null
    @Volatile private var activeSubmissionId: String? = null
    @Volatile private var requestInFlight = false
    private var pendingContext: EditorContext? = null
    private val pendingDelta = ReviewDeltaBuffer(MAX_OUTPUT_CHARS)
    private val client = IdeBridgeClient(project.basePath ?: "") { event -> handleEvent(event) }

    init {
        background = uiColor("Panel.background", Color(0x1E, 0x1F, 0x22))
        border = BorderFactory.createEmptyBorder(14, 14, 12, 14)

        output.isEditable = false
        output.lineWrap = true
        output.wrapStyleWord = true
        output.font = UIManager.getFont("EditorPane.font")?.deriveFont(13f)
            ?: Font(Font.SANS_SERIF, Font.PLAIN, 13)
        output.foreground = uiColor("EditorPane.foreground", uiColor("Label.foreground", Color.LIGHT_GRAY))
        output.background = uiColor("EditorPane.background", uiColor("TextArea.background", background))
        output.caretColor = uiColor("TextField.caretForeground", output.foreground)
        output.margin = Insets(14, 16, 14, 16)

        val header = JPanel(BorderLayout(10, 0)).apply {
            isOpaque = false
            border = BorderFactory.createEmptyBorder(0, 2, 0, 2)
            toolTipText = project.basePath
        }
        val identity = JPanel().apply {
            isOpaque = false
            layout = BoxLayout(this, BoxLayout.X_AXIS)
        }
        val titleGroup = JPanel().apply {
            isOpaque = false
            layout = BoxLayout(this, BoxLayout.Y_AXIS)
        }
        val title = JLabel("PI Desktop").apply {
            font = font.deriveFont(Font.BOLD, 15f)
            foreground = uiColor("Label.foreground", Color(0xF2, 0xF4, 0xF8))
        }
        val projectLabel = JLabel(project.name).apply {
            font = font.deriveFont(Font.PLAIN, 11f)
            foreground = uiColor("Label.disabledForeground", Color(0x91, 0x98, 0xA5))
            toolTipText = project.basePath
        }
        titleGroup.add(title)
        titleGroup.add(Box.createVerticalStrut(2))
        titleGroup.add(projectLabel)
        identity.add(BrandMark())
        identity.add(Box.createHorizontalStrut(9))
        identity.add(titleGroup)
        header.add(identity, BorderLayout.WEST)
        header.add(JLabel("PROJECT REVIEW").apply {
            font = Font(Font.MONOSPACED, Font.BOLD, 9)
            foreground = uiColor("Label.disabledForeground", Color(0x76, 0x7D, 0x88))
        }, BorderLayout.EAST)

        val emptyState = JPanel().apply {
            isOpaque = false
            border = BorderFactory.createEmptyBorder(24, 20, 24, 20)
            layout = BoxLayout(this, BoxLayout.Y_AXIS)
            add(Box.createVerticalGlue())
            add(BrandMark(42).apply { alignmentX = CENTER_ALIGNMENT })
            add(Box.createVerticalStrut(13))
            add(JLabel("开始审查").apply {
                alignmentX = CENTER_ALIGNMENT
                font = font.deriveFont(Font.BOLD, 14f)
                foreground = uiColor("Label.foreground", Color(0xE8, 0xEA, 0xED))
            })
            add(Box.createVerticalStrut(5))
            add(JLabel("向 PI Desktop 询问 ${project.name} 中的代码").apply {
                alignmentX = CENTER_ALIGNMENT
                horizontalAlignment = SwingConstants.CENTER
                font = font.deriveFont(Font.PLAIN, 12f)
                foreground = uiColor("Label.disabledForeground", Color(0x91, 0x98, 0xA5))
            })
            add(Box.createVerticalGlue())
        }
        val outputScroll = JScrollPane(output)
        outputScroll.border = BorderFactory.createEmptyBorder()
        outputScroll.viewportBorder = BorderFactory.createEmptyBorder()
        outputScroll.background = output.background
        outputScroll.viewport.background = output.background
        outputScroll.horizontalScrollBarPolicy = JScrollPane.HORIZONTAL_SCROLLBAR_NEVER
        changesPanel.isOpaque = false
        changesPanel.layout = BoxLayout(changesPanel, BoxLayout.Y_AXIS)
        changesScroll.border = BorderFactory.createEmptyBorder()
        changesScroll.viewportBorder = BorderFactory.createEmptyBorder()
        changesScroll.background = output.background
        changesScroll.viewport.background = output.background
        changesScroll.horizontalScrollBarPolicy = JScrollPane.HORIZONTAL_SCROLLBAR_NEVER
        changesScroll.verticalScrollBarPolicy = JScrollPane.VERTICAL_SCROLLBAR_AS_NEEDED
        changesScroll.preferredSize = Dimension(10, 0)
        changesScroll.isVisible = false
        val outputView = JPanel(BorderLayout(0, 8)).apply {
            isOpaque = false
            add(outputScroll, BorderLayout.CENTER)
            add(changesScroll, BorderLayout.SOUTH)
        }
        outputCards.isOpaque = false
        outputCards.background = output.background
        outputCards.border = BorderFactory.createEmptyBorder()
        outputCards.add(emptyState, EMPTY_CARD)
        outputCards.add(outputView, OUTPUT_CARD)
        outputCards.minimumSize = Dimension(240, 140)

        prompt.lineWrap = true
        prompt.wrapStyleWord = true
        prompt.toolTipText = "输入项目级问题；从编辑器触发 Ask PI 时会附加当前文件或选区"
        prompt.font = UIManager.getFont("TextArea.font")?.deriveFont(13f)
            ?: Font(Font.SANS_SERIF, Font.PLAIN, 13)
        prompt.foreground = uiColor("TextArea.foreground", uiColor("Label.foreground", Color.LIGHT_GRAY))
        prompt.background = output.background
        prompt.caretColor = uiColor("TextField.caretForeground", prompt.foreground)
        prompt.margin = Insets(13, 14, 13, 14)
        val promptScroll = JScrollPane(prompt).apply {
            preferredSize = Dimension(260, 92)
            border = RoundedBorder(uiColor("Component.border", Color(0x3A, 0x3D, 0x43)), 10)
            viewportBorder = BorderFactory.createEmptyBorder()
            background = output.background
            viewport.background = output.background
            horizontalScrollBarPolicy = JScrollPane.HORIZONTAL_SCROLLBAR_NEVER
        }

        contextBar.isOpaque = false
        contextBar.border = BorderFactory.createEmptyBorder(0, 4, 0, 4)
        contextBar.isVisible = false
        contextBar.add(JLabel("上下文").apply {
            font = Font(Font.SANS_SERIF, Font.BOLD, 10)
            foreground = uiColor("Label.disabledForeground", Color(0x76, 0x7D, 0x88))
        })
        contextLabel.font = Font(Font.SANS_SERIF, Font.PLAIN, 11)
        contextLabel.foreground = uiColor("Label.foreground", Color(0xD8, 0xDC, 0xE4))
        contextBar.add(contextLabel)
        contextClear.toolTipText = "移除附加的代码上下文"
        contextClear.addActionListener { clearContext() }
        contextBar.add(contextClear)

        ask.toolTipText = "发送项目消息；从编辑器触发可附加当前代码"
        ask.addActionListener { askProject() }
        stop.toolTipText = "停止当前 PI Desktop 请求"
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
        val footerStatus = JPanel(FlowLayout(FlowLayout.LEFT, 7, 0)).apply {
            isOpaque = false
            add(statusDot)
            status.font = status.font.deriveFont(Font.PLAIN, 11f)
            status.foreground = uiColor("Label.disabledForeground", Color(0x91, 0x98, 0xA5))
            add(status)
        }
        val shortcut = JLabel("Ctrl+Enter").apply {
            font = Font(Font.MONOSPACED, Font.PLAIN, 10)
            foreground = uiColor("Label.disabledForeground", Color(0x76, 0x7D, 0x88))
        }
        val footer = JPanel(BorderLayout(8, 0)).apply {
            isOpaque = false
            border = BorderFactory.createEmptyBorder(2, 2, 0, 2)
            add(footerStatus, BorderLayout.CENTER)
            add(JPanel(FlowLayout(FlowLayout.RIGHT, 8, 0)).apply {
                isOpaque = false
                add(shortcut)
                add(buttons)
            }, BorderLayout.EAST)
        }
        val composerBottom = JPanel(BorderLayout(0, 6)).apply {
            isOpaque = false
            add(footer, BorderLayout.CENTER)
        }
        val composer = JPanel(BorderLayout(0, 8)).apply {
            isOpaque = false
            add(contextBar, BorderLayout.NORTH)
            add(promptScroll, BorderLayout.CENTER)
            add(composerBottom, BorderLayout.SOUTH)
        }

        prompt.getInputMap(JComponent.WHEN_FOCUSED).put(KeyStroke.getKeyStroke("ctrl ENTER"), "ask")
        prompt.actionMap.put("ask", object : AbstractAction() {
            override fun actionPerformed(event: java.awt.event.ActionEvent?) = askProject()
        })

        val chatHeader = JPanel(BorderLayout(8, 0)).apply {
            isOpaque = false
            border = BorderFactory.createEmptyBorder(0, 2, 2, 2)
            add(JPanel().apply {
                isOpaque = false
                layout = BoxLayout(this, BoxLayout.Y_AXIS)
                sessionTitle.font = sessionTitle.font.deriveFont(Font.BOLD, 13f)
                sessionTitle.foreground = uiColor("Label.foreground", Color(0xE8, 0xEA, 0xED))
                add(sessionTitle)
                add(JLabel(project.basePath ?: "").apply {
                    font = font.deriveFont(Font.PLAIN, 10f)
                    foreground = uiColor("Label.disabledForeground", Color(0x76, 0x7D, 0x88))
                })
            }, BorderLayout.WEST)
            add(JPanel(FlowLayout(FlowLayout.RIGHT, 4, 0)).apply {
                isOpaque = false
                refreshSessions.toolTipText = "刷新会话列表"
                refreshSessions.addActionListener { refreshSessionList() }
                add(refreshSessions)
            }, BorderLayout.EAST)
        }
        val chat = JPanel(BorderLayout(0, 8)).apply {
            isOpaque = false
            add(chatHeader, BorderLayout.NORTH)
            add(outputCards, BorderLayout.CENTER)
            add(composer, BorderLayout.SOUTH)
        }
        val split = JSplitPane(JSplitPane.HORIZONTAL_SPLIT, createSessionSidebar(), chat).apply {
            isOpaque = false
            border = BorderFactory.createEmptyBorder()
            dividerSize = 1
            dividerLocation = 194
            resizeWeight = 0.0
        }
        add(header, BorderLayout.NORTH)
        add(split, BorderLayout.CENTER)
        showEmptyState()
        updateActions()
        client.start()
        refreshSessionList()
    }

    fun askSelection(editor: Editor?) {
        if (requestInFlight || activeRequestId != null) {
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
        contextBar.isVisible = true
        contextBar.revalidate()
        contextBar.repaint()
        if (prompt.text.isBlank()) prompt.text = DEFAULT_CONTEXT_PROMPT
        prompt.requestFocusInWindow()
        setStatus("已附加代码上下文，等待提问", ReviewStatus.READY)
    }

    fun askProject() {
        submitPrompt(null)
    }

    override fun dispose() = client.dispose()

    private fun createSessionSidebar(): JPanel {
        sessionSearch.toolTipText = "搜索历史会话"
        sessionSearch.font = sessionSearch.font.deriveFont(12f)
        sessionSearch.background = uiColor("TextField.background", output.background)
        sessionSearch.foreground = uiColor("TextField.foreground", output.foreground)
        sessionSearch.border = RoundedBorder(uiColor("Component.border", Color(0x3A, 0x3D, 0x43)), 7)
        sessionSearch.addActionListener { renderSessionRows() }
        sessionSearch.document.addDocumentListener(object : DocumentListener {
            override fun insertUpdate(event: DocumentEvent) = renderSessionRows()
            override fun removeUpdate(event: DocumentEvent) = renderSessionRows()
            override fun changedUpdate(event: DocumentEvent) = renderSessionRows()
        })

        newSession.toolTipText = "新建会话"
        newSession.addActionListener { createSession() }
        sessionCount.font = sessionCount.font.deriveFont(Font.PLAIN, 10f)
        sessionCount.foreground = uiColor("Label.disabledForeground", Color(0x76, 0x7D, 0x88))
        val titleBar = JPanel(BorderLayout(4, 0)).apply {
            isOpaque = false
            add(JLabel("会话").apply {
                font = font.deriveFont(Font.BOLD, 12f)
                foreground = uiColor("Label.foreground", Color(0xE8, 0xEA, 0xED))
            }, BorderLayout.WEST)
            add(sessionCount, BorderLayout.CENTER)
            add(newSession, BorderLayout.EAST)
        }
        sessionRows.isOpaque = false
        sessionRows.layout = BoxLayout(sessionRows, BoxLayout.Y_AXIS)
        val scroll = JScrollPane(sessionRows).apply {
            border = BorderFactory.createEmptyBorder()
            viewportBorder = BorderFactory.createEmptyBorder()
            background = output.background
            viewport.background = output.background
            horizontalScrollBarPolicy = JScrollPane.HORIZONTAL_SCROLLBAR_NEVER
        }
        val top = JPanel(BorderLayout(0, 8)).apply {
            isOpaque = false
            add(titleBar, BorderLayout.NORTH)
        }
        return JPanel(BorderLayout(0, 8)).apply {
            isOpaque = false
            preferredSize = Dimension(190, 10)
            minimumSize = Dimension(150, 10)
            border = BorderFactory.createEmptyBorder(0, 0, 0, 8)
            sessionSearch.preferredSize = Dimension(10, 32)
            top.add(sessionSearch, BorderLayout.SOUTH)
            add(top, BorderLayout.NORTH)
            add(scroll, BorderLayout.CENTER)
        }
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
            val selected = session.file == activeSessionFile
            val row = JButton("<html><div style='width:150px'><b>${escapeHtml(session.title)}</b><br><font color='#8b93a1'>${escapeHtml(sessionDate(session))}</font></div></html>").apply {
                horizontalAlignment = SwingConstants.LEFT
                verticalAlignment = SwingConstants.CENTER
                isContentAreaFilled = false
                isBorderPainted = false
                isFocusPainted = false
                isOpaque = selected
                background = uiColor("List.selectionBackground", Color(0x2B, 0x35, 0x45))
                foreground = uiColor("Label.foreground", Color(0xD8, 0xDC, 0xE4))
                border = BorderFactory.createEmptyBorder(7, 8, 7, 4)
                maximumSize = Dimension(Int.MAX_VALUE, 52)
                toolTipText = session.file
                addActionListener { selectSession(session) }
            }
            sessionRows.add(row)
            sessionRows.add(Box.createVerticalStrut(2))
        }
        if (visible.isEmpty()) {
            sessionRows.add(JLabel(if (query.isEmpty()) "还没有历史会话" else "没有匹配会话").apply {
                border = BorderFactory.createEmptyBorder(12, 8, 8, 4)
                foreground = uiColor("Label.disabledForeground", Color(0x76, 0x7D, 0x88))
                font = font.deriveFont(Font.PLAIN, 11f)
            })
        }
        sessionRows.revalidate()
        sessionRows.repaint()
    }

    private fun createSession() {
        if (requestInFlight || activeRequestId != null || sessionBusy) {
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
                sessionTitle.text = session.title.ifBlank { "新会话" }
                output.text = ""
                resetChanges()
                showEmptyState()
                setStatus("新会话已准备", ReviewStatus.READY)
                refreshSessionList()
                prompt.requestFocusInWindow()
            }
        }
    }

    private fun selectSession(session: IdeSession) {
        if (session.file == activeSessionFile) return
        if (requestInFlight || activeRequestId != null || sessionBusy) {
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
                sessionBusy = false
                updateActions()
                if (error != null || switched == null) {
                    setStatus(error ?: "切换会话失败", ReviewStatus.ERROR)
                    return@invokeLater
                }
                activeSessionFile = switched.file
                sessionTitle.text = session.title.ifBlank { "新会话" }
                output.text = ""
                resetChanges()
                showEmptyState()
                renderSessionRows()
                loadHistory(switched.file)
            }
        }
    }

    private fun loadHistory(file: String) {
        client.loadHistory(file) { history, error ->
            SwingUtilities.invokeLater {
                if (file != activeSessionFile) return@invokeLater
                if (error != null || history == null) {
                    setStatus(error ?: "无法读取会话历史", ReviewStatus.ERROR)
                    return@invokeLater
                }
                output.text = history.messages.joinToString("\n\n") { message ->
                    when (message.role) {
                        "user" -> "你\n${message.text}"
                        "summary" -> "会话摘要\n${message.text}"
                        else -> "PI Desktop\n${message.text}"
                    }
                }
                if (output.text.isNotBlank()) {
                    (outputCards.layout as CardLayout).show(outputCards, OUTPUT_CARD)
                    output.caretPosition = output.document.length
                }
                setStatus("历史会话", ReviewStatus.READY)
            }
        }
    }

    private fun escapeHtml(value: String): String = value
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")

    private fun sessionDate(session: IdeSession): String = session.timestamp
        ?.replace('T', ' ')
        ?.take(16)
        ?: "历史会话"

    private fun submitPrompt(editor: Editor?) {
        if (requestInFlight || activeRequestId != null) {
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
        append("\n你\n$message\n\n")
        prompt.text = ""
        pendingContext = null
        contextBar.isVisible = false
        setStatus("正在发送…", ReviewStatus.WAITING)
    }

    private fun clearContext() {
        pendingContext = null
        contextBar.isVisible = false
        contextBar.revalidate()
        contextBar.repaint()
        setStatus("已移除代码上下文", ReviewStatus.IDLE)
        prompt.requestFocusInWindow()
    }

    private fun resetChanges() {
        changesPanel.removeAll()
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
            "review.tool_start" -> if (matches(event)) setStatus(toolStatus(event.get("name")?.asString), ReviewStatus.RUNNING)
            "review.tool_end" -> if (matches(event)) setStatus("PI Desktop 正在处理…", ReviewStatus.RUNNING)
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
                append("\n")
                finishRequest("审查完成", ReviewStatus.SUCCESS)
                refreshSessionList()
            }
            "review.cancelled" -> if (matches(event)) {
                finishRequest("已停止", ReviewStatus.IDLE)
            }
            "review.error" -> if (matchesReviewError(event)) {
                append("\n错误：${event.get("error")?.asString ?: "未知错误"}\n")
                finishRequest("请求失败", ReviewStatus.ERROR)
            }
            "bridge.error" -> {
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
        val active = requestInFlight || activeRequestId != null || sessionBusy
        ask.isEnabled = !active
        stop.isEnabled = activeRequestId != null
        newSession.isEnabled = !active
        refreshSessions.isEnabled = !sessionBusy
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
        if (text.isNotEmpty()) append(text)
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
            val diff = item.get("diff")?.asString.orEmpty()
            val row = JPanel(BorderLayout(8, 0)).apply {
                isOpaque = false
                border = RoundedBorder(uiColor("Component.border", Color(0x3A, 0x3D, 0x43)), 8)
                maximumSize = Dimension(Int.MAX_VALUE, 44)
            }
            val details = JPanel().apply {
                isOpaque = false
                layout = BoxLayout(this, BoxLayout.Y_AXIS)
                border = BorderFactory.createEmptyBorder(6, 10, 6, 0)
            }
            details.add(JLabel(path).apply {
                font = Font(Font.SANS_SERIF, Font.BOLD, 11)
                foreground = uiColor("Label.foreground", Color(0xE8, 0xEA, 0xED))
            })
            details.add(JLabel("${changeLabel(item.get("status")?.asString)}  +${item.get("add")?.asInt ?: 0}  -${item.get("del")?.asInt ?: 0}").apply {
                font = Font(Font.MONOSPACED, Font.PLAIN, 10)
                foreground = uiColor("Label.disabledForeground", Color(0x91, 0x98, 0xA5))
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
        changesScroll.isVisible = true
        changesPanel.revalidate()
        changesScroll.preferredSize = Dimension(10, minOf(180, changesPanel.preferredSize.height))
        changesScroll.revalidate()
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
            event.get("ackId")?.asString?.let(client::acknowledge)
        }
    }

    private fun showEmptyState() {
        (outputCards.layout as CardLayout).show(outputCards, EMPTY_CARD)
    }

    private fun append(text: String) {
        (outputCards.layout as CardLayout).show(outputCards, OUTPUT_CARD)
        output.append(text)
        val overflow = output.document.length - MAX_OUTPUT_CHARS
        if (overflow > 0) output.replaceRange("", 0, overflow)
        output.caretPosition = output.document.length
    }

    private data class EditorContext(
        val fileName: String,
        val filePath: String,
        val selection: SelectionRange,
        val code: String,
        val language: String,
    )
}

private fun uiColor(key: String, fallback: Color): Color = UIManager.getColor(key) ?: fallback

private class ReviewButton(
    text: String,
    private val primary: Boolean,
    width: Int = if (primary) 92 else 76,
) : JButton(text) {
    init {
        isContentAreaFilled = false
        isBorderPainted = false
        isFocusPainted = false
        isOpaque = false
        margin = Insets(0, 14, 0, 14)
        preferredSize = Dimension(width, 32)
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
            model.isPressed -> uiColor("Button.selectBackground", panel)
            model.isRollover -> uiColor("Component.focusColor", panel)
            else -> panel
        }
        canvas.color = fill
        canvas.fill(RoundRectangle2D.Float(0.5f, 0.5f, width - 1f, height - 1f, 8f, 8f))
        canvas.color = if (primary && isEnabled) accent else border
        canvas.draw(RoundRectangle2D.Float(0.5f, 0.5f, width - 1f, height - 1f, 8f, 8f))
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

private class BrandMark(private val size: Int = 28) : JComponent() {
    init {
        isOpaque = false
        preferredSize = Dimension(size, size)
        minimumSize = preferredSize
        maximumSize = preferredSize
    }

    override fun paintComponent(graphics: Graphics) {
        val canvas = graphics.create() as Graphics2D
        canvas.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
        val accent = uiColor("Button.defaultBackground", uiColor("ProgressBar.foreground", Color(0x3D, 0x86, 0xD9)))
        canvas.color = accent
        canvas.fill(RoundRectangle2D.Float(0f, 0f, width.toFloat(), height.toFloat(), 8f, 8f))
        canvas.color = Color.WHITE
        canvas.font = Font(Font.SERIF, Font.BOLD, (size * 0.58f).toInt())
        val metrics = canvas.fontMetrics
        val mark = "π"
        val baseline = centeredTextBaseline(height, metrics.ascent, metrics.descent)
        canvas.drawString(mark, (width - metrics.stringWidth(mark)) / 2, baseline)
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
        canvas.color = UIManager.getColor("TextField.placeholderForeground") ?: Color.GRAY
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
