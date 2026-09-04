package com.pi.review.model

import com.google.gson.JsonArray
import com.google.gson.JsonObject

/**
 * 会话视图的增量指令队列。
 *
 * 流式输出时每个 token 都是一个 `append`，直接一条条送进 UI 会把 EDT 打爆。
 * 队列在入队时就把相邻的同一块 append 合并掉，UI 每帧只 drain 一次，
 * 于是「一秒一百个 token」变成「一秒 30 次、每次一个字符串」。
 */
internal class PiPatchQueue {
    private val ops = ArrayList<JsonObject>()

    @Synchronized
    fun add(op: JsonObject) {
        val last = ops.lastOrNull()
        if (last != null &&
            last.get("op")?.asString == APPEND &&
            op.get("op")?.asString == APPEND &&
            last.get("id")?.asString == op.get("id")?.asString
        ) {
            val merged = (last.get("text")?.asString ?: "") + (op.get("text")?.asString ?: "")
            last.addProperty("text", merged)
            return
        }
        ops += op
    }

    @Synchronized
    fun isEmpty(): Boolean = ops.isEmpty()

    /** 取走当前所有指令；没有则返回 null，调用方可以直接跳过这一帧。 */
    @Synchronized
    fun drain(): JsonArray? {
        if (ops.isEmpty()) return null
        val array = JsonArray(ops.size)
        ops.forEach(array::add)
        ops.clear()
        return array
    }

    @Synchronized
    fun clear() = ops.clear()

    companion object {
        const val APPEND = "append"
    }
}

internal object PiOps {
    fun clear(): JsonObject = op("clear")

    fun turn(id: String, role: String): JsonObject = op("turn").apply {
        addProperty("id", id)
        addProperty("role", role)
    }

    fun block(turn: String, id: String, kind: String): JsonObject = op("block").apply {
        addProperty("turn", turn)
        addProperty("id", id)
        addProperty("kind", kind)
    }

    fun tool(turn: String, id: String, name: String, summary: String, args: String): JsonObject =
        op("block").apply {
            addProperty("turn", turn)
            addProperty("id", id)
            addProperty("kind", "tool")
            addProperty("name", name)
            addProperty("summary", summary)
            addProperty("args", args)
        }

    fun append(id: String, text: String): JsonObject = op(PiPatchQueue.APPEND).apply {
        addProperty("id", id)
        addProperty("text", text)
    }

    fun set(id: String, text: String): JsonObject = op("set").apply {
        addProperty("id", id)
        addProperty("text", text)
    }

    fun toolState(id: String, state: String, text: String? = null): JsonObject = op("toolState").apply {
        addProperty("id", id)
        addProperty("state", state)
        text?.let { addProperty("text", it) }
    }

    fun endTurn(id: String): JsonObject = op("endTurn").apply { addProperty("id", id) }

    fun refs(turn: String, refs: List<PiFileRef>): JsonObject = op("refs").apply {
        addProperty("turn", turn)
        add("refs", JsonArray().also { array ->
            refs.forEach { ref ->
                array.add(JsonObject().apply {
                    addProperty("path", ref.path)
                    addProperty("line", ref.line)
                })
            }
        })
    }

    fun notice(id: String, kind: String, text: String): JsonObject = op("notice").apply {
        addProperty("id", id)
        addProperty("kind", kind)
        addProperty("text", text)
    }

    private fun op(name: String) = JsonObject().apply { addProperty("op", name) }
}
