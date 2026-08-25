package com.pi.desktop.review

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser

internal const val RPC_RESPONSE = "response"

internal fun rpcRequest(type: String, fields: JsonObject = JsonObject()): JsonObject =
    fields.deepCopy().apply { addProperty("type", type) }

internal fun JsonObject.string(name: String): String? =
    get(name)?.takeIf { it.isJsonPrimitive }?.asString

internal fun JsonObject.boolean(name: String): Boolean? =
    get(name)?.takeIf { it.isJsonPrimitive }?.asBoolean

internal fun JsonObject.int(name: String): Int? =
    get(name)?.takeIf { it.isJsonPrimitive }?.asInt

internal fun JsonObject.objectValue(name: String): JsonObject? =
    get(name)?.takeIf { it.isJsonObject }?.asJsonObject

internal fun JsonObject.arrayValue(name: String) =
    get(name)?.takeIf { it.isJsonArray }?.asJsonArray

internal fun JsonObject.responseData(): JsonElement? = get("data")

internal fun JsonObject.requireSuccess() {
    if (boolean("success") == false) {
        throw IllegalStateException(rpcError(this))
    }
}

internal fun parseRpcLine(line: String): JsonObject =
    JsonParser.parseString(line).takeIf { it.isJsonObject }?.asJsonObject
        ?: throw IllegalStateException("Pi RPC 输出不是 JSON 对象")

internal fun rpcError(response: JsonObject): String {
    val error = response.get("error")
    return when {
        error?.isJsonPrimitive == true -> error.asString
        error?.isJsonObject == true -> error.asJsonObject.string("message") ?: error.toString()
        else -> "Pi RPC 命令失败"
    }
}

