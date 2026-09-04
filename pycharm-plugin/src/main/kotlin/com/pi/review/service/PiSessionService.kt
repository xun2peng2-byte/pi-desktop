package com.pi.review.service

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.service
import com.intellij.openapi.project.Project
import com.intellij.util.Alarm
import com.pi.review.core.PiExecutable
import com.pi.review.core.PiLaunchOptions
import com.pi.review.core.PiLifecycle
import com.pi.review.core.PiRpcClient
import com.pi.review.core.arr
import com.pi.review.core.data
import com.pi.review.core.double
import com.pi.review.core.int
import com.pi.review.core.json
import com.pi.review.core.obj
import com.pi.review.core.objects
import com.pi.review.core.str
import com.pi.review.model.PiEventReducer
import com.pi.review.model.PiPatchQueue
import com.pi.review.model.PiRuntime
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

internal data class PiModelChoice(val provider: String, val id: String, val name: String) {
    val key: String get() = "$provider/$id"
    val display: String get() = name.ifBlank { id.ifBlank { key } }
    override fun toString(): String = display
}

internal data class PiSessionState(
    val sessionName: String = "",
    val sessionFile: String? = null,
    val model: PiModelChoice? = null,
    val thinkingLevel: String = "",
    val messageCount: Int = 0,
)

internal data class PiUsage(val totalTokens: Long = 0, val cost: Double = 0.0, val contextPercent: Int = -1)

internal interface PiSessionListener {
    fun onPatch(ops: JsonArray) {}
    fun onRuntime(runtime: PiRuntime) {}
    fun onState(state: PiSessionState) {}
    fun onUsage(usage: PiUsage) {}
    fun onLifecycle(lifecycle: PiLifecycle) {}
}

/**
 * 项目级会话服务：持有 pi 子进程，把事件合并成帧再交给 UI。
 *
 * 所有回调都在 EDT 上触发；进出 UI 的东西只有「一批增量指令」，
 * 视图不需要知道 RPC 协议长什么样。
 */
@Service(Service.Level.PROJECT)
internal class PiSessionService(private val project: Project) : Disposable {

    private val listeners = CopyOnWriteArrayList<PiSessionListener>()
    private val queue = PiPatchQueue()
    private val flushAlarm = Alarm(Alarm.ThreadToUse.SWING_THREAD, this)
    private val flushScheduled = AtomicBoolean(false)
    @Volatile private var wasStreaming = false

    private val reducer = PiEventReducer(
        queue = queue,
        onRuntime = { runtime ->
            // 一轮跑完刷一次用量，不然状态栏的 token 数永远停在会话开始时
            if (wasStreaming && !runtime.streaming) loadUsage()
            wasStreaming = runtime.streaming
            onEdt { listeners.forEach { it.onRuntime(runtime) } }
        },
        onSessionChanged = { refreshState() },
    )

    private val client = PiRpcClient(
        workingDirectory = project.basePath ?: System.getProperty("user.home"),
        optionsSupplier = ::launchOptions,
        extraEnvironment = ::extraEnvironment,
        onEvent = { event ->
            reducer.accept(event)
            scheduleFlush()
        },
        onLifecycle = { lifecycle ->
            onEdt { listeners.forEach { it.onLifecycle(lifecycle) } }
            if (lifecycle is PiLifecycle.Failed) {
                reducer.notice("error", listOfNotNull(lifecycle.message, lifecycle.detail).joinToString("\n"))
                scheduleFlush()
            }
        },
    )

    @Volatile var state: PiSessionState = PiSessionState(); private set
    @Volatile var models: List<PiModelChoice> = emptyList(); private set
    @Volatile var thinkingLevels: List<String> = emptyList(); private set
    val isRunning: Boolean get() = client.isRunning

    fun addListener(listener: PiSessionListener, parent: Disposable) {
        listeners += listener
        com.intellij.openapi.util.Disposer.register(parent) { listeners -= listener }
    }

    // --- 生命周期 -----------------------------------------------------------

    fun connect(): CompletableFuture<Unit> = ensureStartedAsync().thenApply { response ->
        applyState(response)
        loadMessages()
        loadOptions()
    }

    /**
     * 拉起进程要 fork、要读登录 shell 的环境，几百毫秒起步。
     * 面板初始化和点发送都在 EDT 上，绝不能在这儿卡住。
     */
    private fun ensureStartedAsync(): CompletableFuture<JsonObject> {
        val result = CompletableFuture<JsonObject>()
        ApplicationManager.getApplication().executeOnPooledThread {
            client.ensureStarted().whenComplete { response, error ->
                if (error != null) result.completeExceptionally(error) else result.complete(response)
            }
        }
        return result
    }

    fun restart(): CompletableFuture<Unit> {
        client.stop()
        reducer.reset()
        scheduleFlush()
        return connect()
    }

    fun stderrTail(): String = client.stderrTail()

    // --- 对话 ---------------------------------------------------------------

    fun submit(message: String, steerWhileStreaming: Boolean): CompletableFuture<JsonObject> =
        ensureStartedAsync().thenCompose {
            client.request(
                "prompt",
                json("message" to message, "streamingBehavior" to if (steerWhileStreaming) "steer" else null),
            )
        }

    fun abort(): CompletableFuture<JsonObject> = client.request("abort", timeoutMs = 10_000)

    fun newSession(): CompletableFuture<Unit> = client.request("new_session").thenApply {
        reducer.reset()
        scheduleFlush()
        refreshState()
        loadUsage()
    }

    fun switchSession(sessionPath: String): CompletableFuture<Unit> =
        client.request("switch_session", json("sessionPath" to sessionPath)).thenApply {
            reducer.reset()
            scheduleFlush()
            refreshState()
            loadMessages()
            loadUsage()
        }

    fun renameSession(name: String): CompletableFuture<Unit> =
        client.request("set_session_name", json("name" to name)).thenApply { refreshState() }

    fun setModel(choice: PiModelChoice): CompletableFuture<Unit> =
        client.request("set_model", json("provider" to choice.provider, "modelId" to choice.id)).thenApply {
            PiProjectSettings.get(project).state.model = choice.key
            refreshState()
        }

    fun setThinkingLevel(level: String): CompletableFuture<Unit> =
        client.request("set_thinking_level", json("level" to level)).thenApply {
            PiProjectSettings.get(project).state.thinkingLevel = level
            refreshState()
        }

    fun compact(): CompletableFuture<Unit> = client.request("compact").thenApply { loadUsage() }

    // --- 拉取 ---------------------------------------------------------------

    fun refreshState() {
        client.request("get_state").thenAccept(::applyState)
    }

    fun loadMessages() {
        client.request("get_messages").thenAccept { response ->
            reducer.loadHistory(response.data()?.objects("messages").orEmpty())
            scheduleFlush()
        }
    }

    fun loadUsage() {
        client.request("get_session_stats", timeoutMs = 15_000).thenAccept { response ->
            val data = response.data() ?: return@thenAccept
            val usage = PiUsage(
                totalTokens = data.obj("tokens")?.int("total")?.toLong() ?: 0L,
                cost = data.double("cost") ?: 0.0,
                contextPercent = data.obj("contextUsage")?.let { context ->
                    val used = context.int("usedTokens") ?: context.int("used") ?: return@let -1
                    val max = context.int("maxTokens") ?: context.int("max") ?: return@let -1
                    if (max <= 0) -1 else (used * 100 / max)
                } ?: -1,
            )
            onEdt { listeners.forEach { it.onUsage(usage) } }
        }
    }

    private fun loadOptions() {
        client.request("get_available_models", timeoutMs = 30_000).thenAccept { response ->
            models = response.data()?.objects("models").orEmpty().map {
                PiModelChoice(it.str("provider").orEmpty(), it.str("id").orEmpty(), it.str("name").orEmpty())
            }
        }
        client.request("get_available_thinking_levels", timeoutMs = 30_000).thenAccept { response ->
            thinkingLevels = response.data()?.arr("levels")?.mapNotNull { it.takeIf { e -> e.isJsonPrimitive }?.asString }
                .orEmpty()
        }
        loadUsage()
    }

    private fun applyState(response: JsonObject) {
        val data = response.data() ?: return
        val model = data.obj("model")?.let {
            PiModelChoice(it.str("provider").orEmpty(), it.str("id").orEmpty(), it.str("name").orEmpty())
        }
        val value = PiSessionState(
            sessionName = data.str("sessionName").orEmpty(),
            sessionFile = data.str("sessionFile"),
            model = model,
            thinkingLevel = data.str("thinkingLevel").orEmpty(),
            messageCount = data.int("messageCount") ?: 0,
        )
        state = value
        onEdt { listeners.forEach { it.onState(value) } }
    }

    // --- 帧调度 -------------------------------------------------------------

    private fun scheduleFlush() {
        if (queue.isEmpty()) return
        if (!flushScheduled.compareAndSet(false, true)) return
        if (flushAlarm.isDisposed) return
        flushAlarm.addRequest({
            flushScheduled.set(false)
            queue.drain()?.let { ops -> listeners.forEach { it.onPatch(ops) } }
            if (!queue.isEmpty()) scheduleFlush()
        }, FLUSH_INTERVAL_MS)
    }

    private fun launchOptions(): PiLaunchOptions {
        val app = PiSettings.get().state
        val local = PiProjectSettings.get(project).state
        return PiLaunchOptions(
            executable = PiExecutable.resolve(app.executablePath),
            readOnly = local.readOnly,
            approveProjectResources = local.approveProjectResources,
            extraSystemPrompt = app.extraSystemPrompt,
            model = local.model ?: app.defaultModel,
            thinkingLevel = local.thinkingLevel ?: app.defaultThinkingLevel,
        )
    }

    private fun extraEnvironment(): Map<String, String> {
        val agentDir = PiSettings.get().state.agentDir?.takeIf { it.isNotBlank() } ?: return emptyMap()
        return mapOf("PI_CODING_AGENT_DIR" to agentDir)
    }

    private fun onEdt(action: () -> Unit) {
        val application = ApplicationManager.getApplication()
        if (application.isDispatchThread) action() else application.invokeLater(action) { project.isDisposed }
    }

    override fun dispose() {
        listeners.clear()
        client.dispose()
    }

    companion object {
        /** 约 30fps。再快人眼看不出来，只是白烧 EDT。 */
        private const val FLUSH_INTERVAL_MS = 33

        fun get(project: Project): PiSessionService = project.service()
    }
}
