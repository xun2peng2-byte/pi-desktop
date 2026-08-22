package com.pi.desktop.review

import com.google.gson.Gson
import com.google.gson.JsonObject
import com.intellij.openapi.Disposable
import com.intellij.openapi.diagnostic.Logger
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.Paths
import java.time.Duration
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

data class ReviewPayload(
    val projectRoot: String,
    val sessionFile: String? = null,
    val filePath: String? = null,
    val selection: SelectionRange? = null,
    val code: String? = null,
    val language: String? = null,
    val prompt: String,
    val submissionId: String,
)

data class SelectionRange(val startLine: Int, val endLine: Int, val startColumn: Int, val endColumn: Int)

data class NavigationItem(
    val id: String,
    val projectRoot: String = "",
    val filePath: String,
    val line: Int,
    val endLine: Int,
    val column: Int,
)

data class BridgeState(val port: Int, val token: String)

data class IdeSession(
    val file: String = "",
    val id: String? = null,
    val cwd: String? = null,
    val timestamp: String? = null,
    val name: String? = null,
    val title: String = "未命名会话",
    val mtime: Double = 0.0,
)

data class IdeHistoryMessage(
    val role: String = "",
    val type: String? = null,
    val text: String = "",
    val toolCallId: String? = null,
    val toolName: String? = null,
    val name: String? = null,
    val args: JsonObject? = null,
    val output: String = "",
    val isError: Boolean = false,
    val collapsed: Boolean = true,
    val completed: Boolean = false,
    val toolStart: Boolean = false,
    val toolEnd: Boolean = false,
    val timestamp: String? = null,
)

data class IdeHistory(
    val messages: List<IdeHistoryMessage> = emptyList(),
    val cursor: Int = 0,
    val hasMore: Boolean = false,
    val total: Int = 0,
)

data class IdeModel(
    val provider: String = "",
    val id: String = "",
    val name: String = "",
    val reasoning: Boolean = false,
)

data class IdeProviderMeta(
    val family: String = "",
    val keyLabel: String = "",
)

data class IdeSessionOptions(
    val sessionFile: String? = null,
    val currentModel: IdeModel? = null,
    val models: List<IdeModel> = emptyList(),
    val providerNames: Map<String, String> = emptyMap(),
    val providerMeta: Map<String, IdeProviderMeta> = emptyMap(),
    val thinkingLevels: List<String> = emptyList(),
    val currentThinkingLevel: String = "off",
)

class IdeBridgeClient(
    private val projectRoot: String,
    private val onEvent: (JsonObject) -> Unit,
) : Disposable {
    private val log = Logger.getInstance(IdeBridgeClient::class.java)
    private val gson = Gson()
    private val http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(3)).build()
    private val executor: ExecutorService = Executors.newFixedThreadPool(3) { runnable ->
        Thread(runnable, "pi-ide-bridge").apply { isDaemon = true }
    }
    private val launchRequested = AtomicBoolean(false)
    @Volatile private var cachedBridge: BridgeState? = null
    private val navigationInFlight = ConcurrentHashMap.newKeySet<String>()
    fun start() {
        executor.execute { connectEvents() }
        executor.execute { consumePendingNavigation() }
    }

    fun submit(payload: ReviewPayload) {
        executor.execute {
            try {
                val bridge = ensureBridge()
                val request = request("/v1/reviews", bridge)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(gson.toJson(payload)))
                    .build()
                val response = http.send(request, HttpResponse.BodyHandlers.ofString())
                if (response.statusCode() !in 200..299) throw IllegalStateException(response.body())
                emit(gson.fromJson(response.body(), JsonObject::class.java).apply {
                    addProperty("type", "review.submitted")
                    addProperty("submissionId", payload.submissionId)
                })
            } catch (error: Exception) {
                cachedBridge = null
                emit(event("review.error", error.message ?: "无法连接 PI Desktop", submissionId = payload.submissionId))
            }
        }
    }

    fun listSessions(callback: (List<IdeSession>, String?) -> Unit) {
        executor.execute {
            try {
                val bridge = ensureBridge()
                val response = http.send(
                    request("/v1/sessions?projectRoot=${encode(projectRoot)}", bridge).GET().build(),
                    HttpResponse.BodyHandlers.ofString(),
                )
                if (response.statusCode() !in 200..299) throw IllegalStateException(response.body())
                val json = gson.fromJson(response.body(), JsonObject::class.java)
                val sessions = json.getAsJsonArray("sessions")?.map { gson.fromJson(it, IdeSession::class.java) } ?: emptyList()
                callback(sessions, null)
            } catch (error: Exception) {
                cachedBridge = null
                callback(emptyList(), error.message ?: "无法读取会话列表")
            }
        }
    }

    fun loadHistory(file: String, cursor: Int? = null, callback: (IdeHistory?, String?) -> Unit) {
        executor.execute {
            try {
                val bridge = ensureBridge()
                val cursorQuery = cursor?.let { "&cursor=$it" } ?: ""
                val response = http.send(
                    request("/v1/sessions/history?projectRoot=${encode(projectRoot)}&file=${encode(file)}$cursorQuery", bridge).GET().build(),
                    HttpResponse.BodyHandlers.ofString(),
                )
                if (response.statusCode() !in 200..299) throw IllegalStateException(response.body())
                callback(gson.fromJson(response.body(), IdeHistory::class.java), null)
            } catch (error: Exception) {
                callback(null, error.message ?: "无法读取会话历史")
            }
        }
    }

    fun newSession(callback: (IdeSession?, String?) -> Unit) {
        postSession("/v1/sessions/new", null, callback)
    }

    fun switchSession(file: String, callback: (IdeSession?, String?) -> Unit) {
        postSession("/v1/sessions/switch", mapOf("file" to file), callback)
    }

    fun loadOptions(sessionFile: String?, callback: (IdeSessionOptions?, String?) -> Unit) {
        executor.execute {
            try {
                val bridge = ensureBridge()
                val suffix = sessionFile?.takeIf { it.isNotBlank() }?.let { "&sessionFile=${encode(it)}" } ?: ""
                val response = http.send(
                    request("/v1/sessions/options?projectRoot=${encode(projectRoot)}$suffix", bridge).GET().build(),
                    HttpResponse.BodyHandlers.ofString(),
                )
                if (response.statusCode() !in 200..299) throw IllegalStateException(response.body())
                callback(gson.fromJson(response.body(), JsonObject::class.java).let { json ->
                    gson.fromJson(json, IdeSessionOptions::class.java)
                }, null)
            } catch (error: Exception) {
                callback(null, error.message ?: "无法读取模型选项")
            }
        }
    }

    fun setModel(provider: String, modelId: String, callback: (IdeModel?, String?) -> Unit) {
        executor.execute {
            try {
                val bridge = ensureBridge()
                val payload = mapOf(
                    "projectRoot" to projectRoot,
                    "provider" to provider,
                    "modelId" to modelId,
                )
                val response = http.send(
                    request("/v1/sessions/model", bridge)
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(gson.toJson(payload)))
                        .build(),
                    HttpResponse.BodyHandlers.ofString(),
                )
                if (response.statusCode() !in 200..299) throw IllegalStateException(response.body())
                val json = gson.fromJson(response.body(), JsonObject::class.java)
                callback(json.getAsJsonObject("model")?.let { gson.fromJson(it, IdeModel::class.java) }, null)
            } catch (error: Exception) {
                callback(null, error.message ?: "模型切换失败")
            }
        }
    }

    fun setThinkingLevel(level: String, sessionFile: String?, callback: (String?, String?) -> Unit) {
        executor.execute {
            try {
                val bridge = ensureBridge()
                val payload = buildMap {
                    put("projectRoot", projectRoot)
                    put("level", level)
                    sessionFile?.takeIf { it.isNotBlank() }?.let { put("sessionFile", it) }
                }
                val response = http.send(
                    request("/v1/sessions/thinking", bridge)
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(gson.toJson(payload)))
                        .build(),
                    HttpResponse.BodyHandlers.ofString(),
                )
                if (response.statusCode() !in 200..299) throw IllegalStateException(response.body())
                val json = gson.fromJson(response.body(), JsonObject::class.java)
                callback(json.get("thinkingLevel")?.takeIf { it.isJsonPrimitive }?.asString ?: level, null)
            } catch (error: Exception) {
                callback(null, error.message ?: "思考强度切换失败")
            }
        }
    }

    fun cancel(requestId: String) {
        executor.execute {
            try {
                val bridge = ensureBridge()
                val request = request("/v1/reviews/$requestId/cancel", bridge)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(gson.toJson(mapOf("projectRoot" to projectRoot))))
                    .build()
                val response = http.send(request, HttpResponse.BodyHandlers.ofString())
                if (response.statusCode() !in 200..299) {
                    throw IllegalStateException(response.body().ifBlank { "停止审查失败：HTTP ${response.statusCode()}" })
                }
            } catch (error: Exception) {
                cachedBridge = null
                emit(event("review.error", error.message ?: "停止审查失败", requestId))
            }
        }
    }

    override fun dispose() {
        executor.shutdownNow()
    }

    private fun connectEvents() {
        while (!executor.isShutdown) {
            try {
                val bridge = ensureBridge()
                val request = request("/v1/events?projectRoot=${encode(projectRoot)}", bridge, null).GET().build()
                val response = http.send(request, HttpResponse.BodyHandlers.ofInputStream())
                if (response.statusCode() !in 200..299) throw IllegalStateException("SSE HTTP ${response.statusCode()}")
                response.body().bufferedReader().use { reader -> readEvents(reader) }
            } catch (error: Exception) {
                cachedBridge = null
                if (!executor.isShutdown) {
                    emit(event("bridge.error", error.message ?: "SSE 连接断开"))
                    Thread.sleep(2000)
                }
            }
        }
    }

    private fun readEvents(reader: java.io.BufferedReader) {
        var eventName = "message"
        val data = StringBuilder()
        while (!executor.isShutdown) {
            val line = reader.readLine() ?: break
            when {
                line.startsWith("event: ") -> eventName = line.removePrefix("event: ")
                line.startsWith("data: ") -> data.append(line.removePrefix("data: "))
                line.isEmpty() && data.isNotEmpty() -> {
                    val json = gson.fromJson(data.toString(), JsonObject::class.java)
                    json.addProperty("type", json.get("type")?.asString ?: eventName)
                    emit(json)
                    data.setLength(0)
                    eventName = "message"
                }
            }
        }
    }

    private fun consumePendingNavigation() {
        while (!executor.isShutdown) {
            try {
                val bridge = ensureBridge()
                val request = request("/v1/navigation/pending?projectRoot=${encode(projectRoot)}", bridge).GET().build()
                val response = http.send(request, HttpResponse.BodyHandlers.ofString())
                if (response.statusCode() !in 200..299) throw IllegalStateException(response.body())
                val json = gson.fromJson(response.body(), JsonObject::class.java)
                json.getAsJsonArray("items")?.map { gson.fromJson(it, NavigationItem::class.java) }?.forEach { item ->
                    emit(gson.toJsonTree(item).asJsonObject.apply { addProperty("type", "navigation.open"); addProperty("ackId", item.id) })
                }
                return
            } catch (error: Exception) {
                if (executor.isShutdown) return
                log.debug("Pending navigation unavailable", error)
                Thread.sleep(2000)
            }
        }
    }

    fun acknowledge(id: String, projectRoot: String) {
        executor.execute {
            try {
                val bridge = loadState()
                val request = request("/v1/navigation/ack", bridge)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(gson.toJson(mapOf("id" to id, "projectRoot" to projectRoot))))
                    .build()
                val response = http.send(request, HttpResponse.BodyHandlers.discarding())
                if (response.statusCode() !in 200..299 && response.statusCode() != 404) {
                    throw IllegalStateException("导航确认失败：HTTP ${response.statusCode()}")
                }
            } catch (error: Exception) {
                log.debug("Navigation acknowledgement failed", error)
            } finally {
                navigationInFlight.remove(id)
            }
        }
    }

    private fun emit(value: JsonObject) {
        if (value.get("type")?.asString == "navigation.open") {
            val id = value.get("id")?.asString
            if (!id.isNullOrBlank() && !navigationInFlight.add(id)) return
        }
        onEvent(value)
    }

    private fun loadState(): BridgeState {
        val file = bridgeStatePath()
        val loaded = gson.fromJson(Files.readString(file), BridgeState::class.java)
        return loaded
    }

    private fun ensureBridge(): BridgeState {
        cachedBridge?.let { return it }
        val existing = runCatching { loadState() }.getOrNull()
        if (existing != null && isAlive(existing)) return existing.also { cachedBridge = it }
        repeat(4) {
            Thread.sleep(500)
            val starting = runCatching { loadState() }.getOrNull()
            if (starting != null && isAlive(starting)) return starting
        }
        if (launchRequested.compareAndSet(false, true)) {
            try {
                launchDesktopService()
            } catch (error: Exception) {
                launchRequested.set(false)
                throw error
            }
        }
        repeat(30) {
            try {
                val bridge = loadState()
                if (isAlive(bridge)) {
                    launchRequested.set(false)
                    cachedBridge = bridge
                    return bridge
                }
            } catch (_: Exception) {
            }
            Thread.sleep(500)
        }
        throw IllegalStateException("PI Desktop 后台服务未启动")
    }

    private fun isAlive(bridge: BridgeState): Boolean = try {
        val response = http.send(
            request("/v1/status", bridge, Duration.ofSeconds(1)).GET().build(),
            HttpResponse.BodyHandlers.discarding(),
        )
        response.statusCode() in 200..299
    } catch (_: Exception) {
        false
    }

    private fun launchDesktopService() {
        val executable = configuredExecutable() ?: throw IllegalStateException(
            "找不到 PI Desktop。请设置 PI_DESKTOP_EXE 或 pi.desktop.executable"
        )
        ProcessBuilder(executable, "--ide-service")
            .redirectOutput(ProcessBuilder.Redirect.DISCARD)
            .redirectError(ProcessBuilder.Redirect.DISCARD)
            .start()
    }

    private fun configuredExecutable(): String? {
        val configured = System.getProperty("pi.desktop.executable")
            ?: System.getenv("PI_DESKTOP_EXE")
        if (!configured.isNullOrBlank() && Files.isRegularFile(Paths.get(configured))) return configured
        val candidates = if (System.getProperty("os.name").lowercase(Locale.ROOT).contains("win")) {
            listOfNotNull(
                System.getenv("LOCALAPPDATA")?.let { "$it\\Programs\\PI Desktop\\pi-desktop.exe" },
                System.getenv("LOCALAPPDATA")?.let { "$it\\PI Desktop\\pi-desktop.exe" },
                System.getenv("ProgramFiles")?.let { "$it\\PI Desktop\\pi-desktop.exe" },
            )
        } else if (System.getProperty("os.name").lowercase(Locale.ROOT).contains("mac")) {
            listOf("/Applications/PI Desktop.app/Contents/MacOS/PI Desktop")
        } else {
            listOf("pi-desktop")
        }
        return candidates.firstOrNull { it == "pi-desktop" || Files.isRegularFile(Paths.get(it)) }
    }

    private fun request(path: String, bridge: BridgeState, timeout: Duration? = Duration.ofSeconds(10)): HttpRequest.Builder {
        val builder = HttpRequest.newBuilder()
            .uri(URI.create("http://127.0.0.1:${bridge.port}$path"))
            .header("Authorization", "Bearer ${bridge.token}")
        if (timeout != null) builder.timeout(timeout)
        return builder
    }

    private fun bridgeStatePath(): Path {
        val configured = System.getProperty("pi.desktop.bridge.state") ?: System.getenv("PI_DESKTOP_IDE_BRIDGE_STATE")
        if (!configured.isNullOrBlank()) return Paths.get(configured)
        val appData = System.getenv("APPDATA") ?: System.getProperty("user.home")
        val os = System.getProperty("os.name").lowercase(Locale.ROOT)
        val root = when {
            os.contains("win") -> Paths.get(appData, "pi-desktop")
            os.contains("mac") -> Paths.get(System.getProperty("user.home"), "Library", "Application Support", "pi-desktop")
            else -> Paths.get(System.getProperty("user.home"), ".config", "pi-desktop")
        }
        return root.resolve("ide-bridge.json")
    }

    private fun encode(value: String): String = java.net.URLEncoder.encode(value, Charsets.UTF_8)

    private fun postSession(path: String, body: Map<String, String>?, callback: (IdeSession?, String?) -> Unit) {
        executor.execute {
            try {
                val bridge = ensureBridge()
                val payload = linkedMapOf<String, String>("projectRoot" to projectRoot).apply { if (body != null) putAll(body) }
                val response = http.send(
                    request(path, bridge)
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(gson.toJson(payload)))
                        .build(),
                    HttpResponse.BodyHandlers.ofString(),
                )
                if (response.statusCode() !in 200..299) throw IllegalStateException(response.body())
                val json = gson.fromJson(response.body(), JsonObject::class.java)
                callback(gson.fromJson(json.getAsJsonObject("session"), IdeSession::class.java), null)
            } catch (error: Exception) {
                callback(null, error.message ?: "会话操作失败")
            }
        }
    }

    private fun event(type: String, message: String, requestId: String? = null, submissionId: String? = null): JsonObject = JsonObject().apply {
        addProperty("type", type)
        addProperty("error", message)
        requestId?.let { addProperty("requestId", it) }
        submissionId?.let { addProperty("submissionId", it) }
    }
}
