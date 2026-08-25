package com.pi.desktop.review

internal class PiJsonlFramer(private val onLine: (String) -> Unit) {
    private val buffer = StringBuilder()

    fun accept(chunk: String) {
        buffer.append(chunk)
        var newline = buffer.indexOf("\n")
        while (newline >= 0) {
            emit(buffer.substring(0, newline).removeSuffix("\r"))
            buffer.delete(0, newline + 1)
            newline = buffer.indexOf("\n")
        }
    }

    fun finish() {
        if (buffer.isNotEmpty()) {
            emit(buffer.toString().removeSuffix("\r"))
            buffer.clear()
        }
    }

    private fun emit(line: String) {
        if (line.isNotEmpty()) onLine(line)
    }
}
