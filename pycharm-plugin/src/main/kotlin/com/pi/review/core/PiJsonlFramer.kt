package com.pi.review.core

/**
 * 把字符流切成 JSONL 行。单行有上限：Pi 偶尔会吐超大的工具结果，
 * 没有上限的话一行畸形输出就能把内存吃光。
 */
internal class PiJsonlFramer(
    private val maxLineChars: Int = MAX_LINE_CHARS,
    private val onLine: (String) -> Unit,
) {
    private val buffer = StringBuilder()
    private var overflowed = false

    fun accept(chunk: CharArray, length: Int) {
        buffer.append(chunk, 0, length)
        drain()
    }

    fun accept(chunk: String) {
        buffer.append(chunk)
        drain()
    }

    fun finish() {
        if (buffer.isNotEmpty()) {
            emit(buffer.toString())
            buffer.setLength(0)
        }
        overflowed = false
    }

    private fun drain() {
        while (true) {
            val newline = buffer.indexOf("\n")
            if (newline < 0) break
            val line = buffer.substring(0, newline)
            buffer.delete(0, newline + 1)
            if (overflowed) {
                overflowed = false
            } else {
                emit(line)
            }
        }
        if (buffer.length > maxLineChars) {
            // 这一行已经超长且还没结束，丢弃它并等下一个换行
            buffer.setLength(0)
            overflowed = true
        }
    }

    private fun emit(raw: String) {
        val line = raw.removeSuffix("\r")
        if (line.isNotEmpty()) onLine(line)
    }

    companion object {
        const val MAX_LINE_CHARS = 8 * 1024 * 1024
    }
}
