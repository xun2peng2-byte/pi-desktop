package com.pi.desktop.review

import com.google.gson.Gson
import com.google.gson.JsonObject
import com.intellij.openapi.Disposable
import com.intellij.openapi.project.Project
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

internal class PiRpcClient(
    private val project: Project,
    private val onEvent: (JsonObject) -> Unit,
    private val onFailure: (String) -> Unit,
) : Disposable {
    private val gson = Gson()
    private val lock = Any()
    private val pending = ConcurrentHashMap<String, CompletableFuture<JsonObject>>()
    private val readerExecutor: ExecutorService = Executors.newCachedThreadPool { task ->
        Thread(task, "pi-rpc-reader").apply { isDaemon = true }
    }
    private val stderr = StringBuilder()
    private val stopped = AtomicBoolean(false)
    @Volatile private var process: Process? = null
    @Volatile private var writer: BufferedWriter? = null

    fun start(): CompletableFuture<JsonObject> {
        synchronized(lock) {
            process?.takeIf { it.isAlive }?.let { return request("get_state") }
            if (process != null) failPending(IllegalStateException("Pi 进程已退出"))
            stopped.set(false)
            synchronized(stderr) { stderr.setLength(0) }
            val executable = try {
                PiExecutableResolver.resolve()
            } catch (error: Exception) {
                return failedFuture("无法找到 Pi：${error.message ?: error}")
            }
            val builder = ProcessBuilder(
                PiProcessCommand.build(
                    executable,
                    PiProcessOptions(
                        windows = PiExecutableResolver.isWindows(),
                        comSpec = System.getenv("ComSpec") ?: "cmd.exe",
                        approveProjectResources = PiSettings.approveProjectResources(project),
                        readOnly = PiSettings.isReadOnly(project),
                    ),
                ),
            ).directory(File(project.basePath ?: "."))
                .redirectErrorStream(false)
            PiSettings.agentDir()?.let { builder.environment()["PI_CODING_AGENT_DIR"] = it }
            val child = try {
                builder.start()
            } catch (error: Exception) {
                return failedFuture("无法启动 Pi：${error.message ?: error}")
            }
            process = child
            writer = BufferedWriter(OutputStreamWriter(child.outputStream, StandardCharsets.UTF_8))
            startReaders(child)
        }
        return request("get_state")
    }

    fun request(type: String, fields: JsonObject = JsonObject()): CompletableFuture<JsonObject> {
        val future = CompletableFuture<JsonObject>()
        val request = rpcRequest(type, fields)
        val id = UUID.randomUUID().toString()
        request.addProperty("id", id)
        synchronized(lock) {
            if (process?.isAlive != true || writer == null) {
                future.completeExceptionally(IllegalStateException("Pi 尚未启动"))
                return future
            }
            pending[id] = future
            try {
                writer!!.append(gson.toJson(request)).append('\n')
                writer!!.flush()
            } catch (error: Exception) {
                pending.remove(id)
                future.completeExceptionally(error)
            }
        }
        return future.thenApply { response ->
            response.requireSuccess()
            response
        }
    }

    fun stderrText(): String = synchronized(stderr) { stderr.toString() }

    override fun dispose() {
        stop()
        readerExecutor.shutdownNow()
    }

    fun stop() {
        if (!stopped.compareAndSet(false, true)) return
        val child = synchronized(lock) {
            writer?.close()
            writer = null
            process.also { process = null }
        }
        child?.destroy()
        if (child != null && !child.waitFor(STOP_WAIT_SECONDS, TimeUnit.SECONDS)) child.destroyForcibly()
        failPending(IllegalStateException("Pi 已停止"))
    }

    private fun startReaders(child: Process) {
        readerExecutor.execute { readStdout(child) }
        readerExecutor.execute { readStderr(child.errorStream) }
        readerExecutor.execute {
            val code = child.waitFor()
            if (isCurrent(child)) {
                val detail = stderrText().takeIf { it.isNotBlank() }?.let { ": ${it.trim()}" } ?: ""
                failPending(IllegalStateException("Pi 进程已退出（$code）$detail"))
                onFailure("Pi 进程已退出（$code）$detail")
            }
        }
    }

    private fun readStdout(child: Process) {
        val reader = InputStreamReader(child.inputStream, StandardCharsets.UTF_8)
        val buffer = CharArray(READ_BUFFER_SIZE)
        val framer = PiJsonlFramer { line -> handleLine(child, line) }
        try {
            while (true) {
                val count = reader.read(buffer)
                if (count < 0) break
                framer.accept(String(buffer, 0, count))
            }
            framer.finish()
        } catch (error: Exception) {
            notifyFailure(child, "读取 Pi 输出失败：${error.message ?: error}")
        }
    }

    private fun readStderr(input: InputStream) {
        InputStreamReader(input, StandardCharsets.UTF_8).use { reader ->
            val buffer = CharArray(READ_BUFFER_SIZE)
            synchronized(stderr) {
                while (true) {
                    val count = reader.read(buffer)
                    if (count < 0) break
                    stderr.append(buffer, 0, count)
                }
            }
        }
    }

    private fun handleLine(child: Process, line: String) {
        val value = try {
            parseRpcLine(line)
        } catch (error: Exception) {
            notifyFailure(child, "Pi 输出解析失败：${error.message ?: error}")
            return
        }
        if (value.string("type") == RPC_RESPONSE) {
            val id = value.string("id")
            if (id != null) pending.remove(id)?.complete(value)
            return
        }
        onEvent(value)
    }

    private fun notifyFailure(child: Process, message: String) {
        if (!isCurrent(child)) return
        failPending(IllegalStateException(message))
        onFailure(message)
    }

    private fun isCurrent(child: Process): Boolean = !stopped.get() && synchronized(lock) { process === child }

    private fun failPending(error: Throwable) {
        pending.values.forEach { it.completeExceptionally(error) }
        pending.clear()
    }

    private fun <T> failedFuture(message: String): CompletableFuture<T> =
        CompletableFuture<T>().also { it.completeExceptionally(IllegalStateException(message)) }

    private companion object {
        const val READ_BUFFER_SIZE = 4096
        const val STOP_WAIT_SECONDS = 2L
    }
}

