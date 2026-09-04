package com.pi.review.core

import com.google.gson.Gson
import com.google.gson.JsonObject
import com.intellij.openapi.diagnostic.logger
import java.io.BufferedWriter
import java.io.File
import java.io.InputStream
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** 进程生命周期，面板拿它显示状态。 */
internal sealed interface PiLifecycle {
    object Starting : PiLifecycle
    object Ready : PiLifecycle
    object Stopped : PiLifecycle
    data class Failed(val message: String, val detail: String? = null) : PiLifecycle
}

/**
 * `pi --mode rpc` 子进程的客户端。stdin 收命令，stdout 是 JSONL 的响应+事件流。
 *
 * 所有回调都在读线程上触发，**不在 EDT**。调用方自己负责调度到 UI 线程，
 * 这样流式 token 才有机会被合并成一批再上屏。
 */
internal class PiRpcClient(
    private val workingDirectory: String,
    private val optionsSupplier: () -> PiLaunchOptions,
    private val extraEnvironment: () -> Map<String, String>,
    private val onEvent: (JsonObject) -> Unit,
    private val onLifecycle: (PiLifecycle) -> Unit,
) {
    private val gson = Gson()
    private val lock = Any()
    private val pending = ConcurrentHashMap<String, CompletableFuture<JsonObject>>()
    private val workers: ExecutorService = Executors.newCachedThreadPool { task ->
        Thread(task, "pi-rpc").apply { isDaemon = true }
    }
    private val stderrLock = Any()
    private val stderrTail = StringBuilder()

    @Volatile private var process: Process? = null
    @Volatile private var writer: BufferedWriter? = null
    @Volatile private var startFuture: CompletableFuture<JsonObject>? = null
    private val disposed = AtomicBoolean(false)

    val isRunning: Boolean get() = process?.isAlive == true

    /** 幂等：已就绪就直接返回上次的结果，进程死了会重启。 */
    fun ensureStarted(): CompletableFuture<JsonObject> {
        if (disposed.get()) return failed("Pi 客户端已释放")
        synchronized(lock) {
            startFuture?.let { existing ->
                if (!existing.isDone) return existing
                if (!existing.isCompletedExceptionally && process?.isAlive == true) return existing
            }
            val future = CompletableFuture<JsonObject>()
            startFuture = future
            onLifecycle(PiLifecycle.Starting)
            try {
                spawn()
            } catch (error: Throwable) {
                val message = error.message ?: "无法启动 Pi"
                onLifecycle(PiLifecycle.Failed(message))
                future.completeExceptionally(IllegalStateException(message, error))
                return future
            }
            request(GET_STATE).whenComplete { response, error ->
                if (error != null) {
                    val message = "Pi 启动后没有响应：${rootMessage(error)}"
                    onLifecycle(PiLifecycle.Failed(message, stderrTail()))
                    future.completeExceptionally(IllegalStateException(message, error))
                    stop()
                } else {
                    onLifecycle(PiLifecycle.Ready)
                    future.complete(response)
                }
            }
            return future
        }
    }

    fun request(
        type: String,
        fields: JsonObject = JsonObject(),
        timeoutMs: Long = DEFAULT_TIMEOUT_MS,
    ): CompletableFuture<JsonObject> {
        val id = UUID.randomUUID().toString()
        val payload = fields.deepCopy().apply {
            addProperty("type", type)
            addProperty("id", id)
        }
        val future = CompletableFuture<JsonObject>()
        synchronized(lock) {
            val out = writer
            if (out == null || process?.isAlive != true) {
                return failed("Pi 未在运行")
            }
            pending[id] = future
            try {
                out.append(gson.toJson(payload)).append('\n')
                out.flush()
            } catch (error: Exception) {
                pending.remove(id)
                return failed("向 Pi 写入命令失败：${error.message ?: error}")
            }
        }
        return future
            .orTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .whenComplete { _, _ -> pending.remove(id) }
            .thenApply { response ->
                if (response.bool("success") == false) throw IllegalStateException(rpcErrorMessage(response))
                response
            }
    }

    fun stderrTail(): String = synchronized(stderrLock) { stderrTail.toString().trim() }

    fun stop() {
        val child = synchronized(lock) {
            runCatching { writer?.close() }
            writer = null
            startFuture = null
            process.also { process = null }
        } ?: return
        child.destroy()
        if (!child.waitFor(STOP_WAIT_SECONDS, TimeUnit.SECONDS)) child.destroyForcibly()
        failPending("Pi 已停止")
        onLifecycle(PiLifecycle.Stopped)
    }

    fun dispose() {
        if (!disposed.compareAndSet(false, true)) return
        stop()
        workers.shutdownNow()
    }

    // --- 进程 ---------------------------------------------------------------

    private fun spawn() {
        val options = optionsSupplier()
        val builder = ProcessBuilder(PiLaunch.command(options))
            .directory(File(workingDirectory))
            .redirectErrorStream(false)
        // IDE 从图形界面启动时环境变量是残缺的，用登录 shell 的环境覆盖一遍
        builder.environment().putAll(PiExecutable.environment())
        builder.environment().putAll(extraEnvironment())
        synchronized(stderrLock) { stderrTail.setLength(0) }
        val child = builder.start()
        process = child
        writer = BufferedWriter(OutputStreamWriter(child.outputStream, StandardCharsets.UTF_8), WRITE_BUFFER)
        workers.execute { pumpStdout(child) }
        workers.execute { pumpStderr(child, child.errorStream) }
        workers.execute { watchExit(child) }
        LOG.info("pi 已启动：${PiLaunch.command(options).joinToString(" ")} (cwd=$workingDirectory)")
    }

    private fun pumpStdout(child: Process) {
        val framer = PiJsonlFramer { line -> dispatch(child, line) }
        val reader = InputStreamReader(child.inputStream, StandardCharsets.UTF_8)
        val buffer = CharArray(READ_BUFFER)
        try {
            while (true) {
                val count = reader.read(buffer)
                if (count < 0) break
                framer.accept(buffer, count)
            }
            framer.finish()
        } catch (error: Exception) {
            if (isCurrent(child)) LOG.warn("读取 Pi 输出中断", error)
        }
    }

    private fun pumpStderr(child: Process, input: InputStream) {
        val reader = InputStreamReader(input, StandardCharsets.UTF_8)
        val buffer = CharArray(READ_BUFFER)
        try {
            while (true) {
                val count = reader.read(buffer)
                if (count < 0) break
                // 只在 append 期间持锁；旧实现把整个读循环锁住了，
                // 结果 stderrTail() 在进程退出前一直阻塞
                synchronized(stderrLock) {
                    stderrTail.append(buffer, 0, count)
                    val overflow = stderrTail.length - STDERR_TAIL_LIMIT
                    if (overflow > 0) stderrTail.delete(0, overflow)
                }
            }
        } catch (_: Exception) {
            // 进程退出时读中断是正常的
        }
    }

    private fun watchExit(child: Process) {
        val code = runCatching { child.waitFor() }.getOrDefault(-1)
        if (!isCurrent(child)) return
        val detail = stderrTail().takeIf { it.isNotBlank() }
        val message = "Pi 进程已退出（退出码 $code）"
        synchronized(lock) {
            if (process === child) {
                process = null
                writer = null
                startFuture = null
            }
        }
        failPending(message)
        onLifecycle(PiLifecycle.Failed(message, detail))
    }

    private fun dispatch(child: Process, line: String) {
        val value = parseJsonObject(line)
        if (value == null) {
            // pi 偶尔会在 stdout 里混进非 JSON 的启动横幅，忽略即可
            LOG.debug("忽略非 JSON 输出：${line.take(200)}")
            return
        }
        if (value.str("type") == RESPONSE) {
            val id = value.str("id") ?: return
            pending.remove(id)?.complete(value)
            return
        }
        if (!isCurrent(child)) return
        runCatching { onEvent(value) }.onFailure { LOG.warn("处理 Pi 事件失败", it) }
    }

    private fun isCurrent(child: Process): Boolean = process === child

    private fun failPending(message: String) {
        val error = IllegalStateException(message)
        pending.values.toList().forEach { it.completeExceptionally(error) }
        pending.clear()
    }

    private fun failed(message: String): CompletableFuture<JsonObject> =
        CompletableFuture<JsonObject>().apply { completeExceptionally(IllegalStateException(message)) }

    companion object {
        const val RESPONSE = "response"
        const val GET_STATE = "get_state"
        private const val DEFAULT_TIMEOUT_MS = 90_000L
        private const val STOP_WAIT_SECONDS = 2L
        private const val READ_BUFFER = 16 * 1024
        private const val WRITE_BUFFER = 16 * 1024
        private const val STDERR_TAIL_LIMIT = 64 * 1024
        private val LOG = logger<PiRpcClient>()

        fun rootMessage(error: Throwable): String {
            var current: Throwable? = error
            while (current?.cause != null && current.message.isNullOrBlank()) current = current.cause
            return current?.message ?: error.javaClass.simpleName
        }
    }
}
