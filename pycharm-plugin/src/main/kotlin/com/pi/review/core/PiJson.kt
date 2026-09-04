package com.pi.review.core

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.google.gson.JsonPrimitive

/** Gson 读取助手：一律返回可空值，任何形状不对的字段都当作缺失，不抛异常。 */
internal fun JsonObject.str(name: String): String? =
    get(name)?.takeIf { it.isJsonPrimitive }?.asString

internal fun JsonObject.bool(name: String): Boolean? =
    get(name)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isBoolean }?.asBoolean

internal fun JsonObject.int(name: String): Int? =
    get(name)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asInt

internal fun JsonObject.double(name: String): Double? =
    get(name)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asDouble

internal fun JsonObject.obj(name: String): JsonObject? =
    get(name)?.takeIf { it.isJsonObject }?.asJsonObject

internal fun JsonObject.arr(name: String): JsonArray? =
    get(name)?.takeIf { it.isJsonArray }?.asJsonArray

internal fun JsonObject.objects(name: String): List<JsonObject> =
    arr(name)?.mapNotNull { it.takeIf(JsonElement::isJsonObject)?.asJsonObject } ?: emptyList()

/** RPC 响应体的 `data` 字段。 */
internal fun JsonObject.data(): JsonObject? = obj("data")

internal fun json(vararg pairs: Pair<String, Any?>): JsonObject = JsonObject().apply {
    pairs.forEach { (key, value) ->
        when (value) {
            null -> {}
            is String -> addProperty(key, value)
            is Number -> addProperty(key, value)
            is Boolean -> addProperty(key, value)
            is JsonElement -> add(key, value)
            else -> addProperty(key, value.toString())
        }
    }
}

internal fun jsonArrayOf(values: Iterable<String>): JsonArray =
    JsonArray().apply { values.forEach { add(JsonPrimitive(it)) } }

internal fun parseJsonObject(line: String): JsonObject? = runCatching {
    JsonParser.parseString(line).takeIf { it.isJsonObject }?.asJsonObject
}.getOrNull()

/** 把 RPC 失败响应里的错误信息抽成一句人话。 */
internal fun rpcErrorMessage(response: JsonObject): String {
    val error = response.get("error")
    return when {
        error == null -> "Pi 命令失败"
        error.isJsonPrimitive -> error.asString
        error.isJsonObject -> error.asJsonObject.str("message") ?: error.toString()
        else -> error.toString()
    }
}

/**
 * 把工具返回的任意 JSON 压成可读文本：字符串直接用，对象优先取常见的文本字段，
 * 其余情况退回紧凑 JSON。工具输出经常是 `{"output":"..."}` 这种壳。
 */
internal fun flattenToolPayload(element: JsonElement?): String {
    if (element == null || element.isJsonNull) return ""
    if (element.isJsonPrimitive) return element.asString
    if (element.isJsonArray) return element.asJsonArray.joinToString("\n") { flattenToolPayload(it) }
    val value = element.asJsonObject
    for (key in TEXT_KEYS) {
        val candidate = value.get(key) ?: continue
        if (candidate.isJsonPrimitive) return candidate.asString
        if (candidate.isJsonArray || candidate.isJsonObject) return flattenToolPayload(candidate)
    }
    return value.toString()
}

private val TEXT_KEYS = listOf("output", "text", "content", "stdout", "result", "message")
