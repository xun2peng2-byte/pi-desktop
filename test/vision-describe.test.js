"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const vm = require("node:vm");
const { registerRuntimeIpc } = require("../src/main/runtime-ipc");

const {
  findVisionModel,
  buildChatBody,
  extractDescription,
  describeImages,
  visionPrompt,
  VISION_MODEL_ID,
} = require("../src/main/vision-describe");

const OPENCODE_PROVIDERS = {
  opencode: {
    name: "opencode",
    baseUrl: "https://opencode.ai/zen/go/v1",
    api: "openai-completions",
    apiKey: "sk-test-key",
    models: [
      { id: "deepseek-v4-pro", input: ["text"] },
      { id: "mimo-v2-omni", name: "MiMo-V2-Omni", input: ["text", "image"] },
    ],
  },
};

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test("findVisionModel defaults to opencode/mimo-v2.5 without a visionModel config", () => {
  assert.deepEqual(findVisionModel(OPENCODE_PROVIDERS), {
    providerId: "opencode",
    modelId: "mimo-v2.5",
    baseUrl: "https://opencode.ai/zen/go/v1",
    apiKey: "sk-test-key",
  });
  assert.deepEqual(
    findVisionModel({ "opencode-go": { baseUrl: "https://opencode.ai/zen/go/v1/", apiKey: "op_1" } }),
    { providerId: "opencode-go", modelId: "mimo-v2.5", baseUrl: "https://opencode.ai/zen/go/v1", apiKey: "op_1" }
  );
});

test("findVisionModel honors a user-configured visionModel", () => {
  const vision = findVisionModel(OPENCODE_PROVIDERS, { provider: "opencode", model: "mimo-v2-omni" });
  assert.equal(vision.modelId, "mimo-v2-omni");
  assert.equal(vision.providerId, "opencode");
  assert.equal(vision.baseUrl, "https://opencode.ai/zen/go/v1");

  const byFamily = findVisionModel(
    { opencode__k2: { family: "opencode", baseUrl: "https://c/v1", apiKey: "k", models: [{ id: "m", input: ["text", "image"] }] } },
    { provider: "opencode", model: "m" }
  );
  assert.equal(byFamily.providerId, "opencode__k2");
});

test("findVisionModel rejects an invalid visionModel config without falling back to other models", () => {
  assert.equal(findVisionModel(OPENCODE_PROVIDERS, { provider: "deepseek", model: "x" }), null, "供应商不存在");
  assert.equal(findVisionModel(OPENCODE_PROVIDERS, { provider: "opencode", model: "deepseek-v4-pro" }), null, "模型不支持图片");
  assert.equal(findVisionModel(OPENCODE_PROVIDERS, { provider: "opencode", model: "不存在" }), null, "模型不存在");
  assert.equal(
    findVisionModel({ opencode: { baseUrl: "https://x/v1", models: [{ id: "m", input: ["text", "image"] }] } }, { provider: "opencode", model: "m" }),
    null,
    "缺 API Key"
  );
  assert.deepEqual(
    findVisionModel(OPENCODE_PROVIDERS, { provider: "opencode" }),
    findVisionModel(OPENCODE_PROVIDERS),
    "配置不完整时回退默认"
  );
});

test("findVisionModel prefers opencode over opencode-go and matches family keys", () => {
  const both = findVisionModel({
    "opencode-go": { baseUrl: "https://a/v1", apiKey: "op_1" },
    opencode: { baseUrl: "https://b/v1", apiKey: "sk_2" },
  });
  assert.equal(both.providerId, "opencode");
  assert.equal(both.baseUrl, "https://b/v1");

  const family = findVisionModel({
    opencode__k2: { family: "opencode", baseUrl: "https://c/v1", apiKey: "k" },
  });
  assert.equal(family.providerId, "opencode__k2");
});

test("findVisionModel returns null when nothing qualifies", () => {
  assert.equal(findVisionModel({}), null);
  assert.equal(findVisionModel({ opencode: { baseUrl: "https://x/v1" } }), null, "缺 API Key");
  assert.equal(findVisionModel({ opencode: { apiKey: "k" } }), null, "缺 baseUrl");
  assert.equal(findVisionModel({ deepseek: { baseUrl: "https://x/v1", apiKey: "k" } }), null, "非 opencode 供应商");
});

test("buildChatBody always uses mimo-v2.5 and embeds text plus base64 images", () => {
  const body = buildChatBody("图里有什么？", [{ data: "AAAA", mimeType: "image/png" }]);
  assert.equal(body.model, VISION_MODEL_ID);
  assert.equal(body.messages[0].role, "user");
  assert.equal(body.messages[0].content[0].type, "text");
  assert.match(body.messages[0].content[0].text, /用户问题：图里有什么/);
  assert.deepEqual(body.messages[0].content[1], {
    type: "image_url",
    image_url: { url: "data:image/png;base64,AAAA" },
  });
});

test("buildChatBody skips malformed images and defaults mime", () => {
  const body = buildChatBody("", [{ data: "BB" }, { data: null }, { data: "" }, null]);
  const parts = body.messages[0].content;
  assert.equal(parts.length, 2);
  assert.equal(parts[1].image_url.url, "data:image/png;base64,BB");
});

test("visionPrompt keeps the user question when present", () => {
  assert.match(visionPrompt("这张报错是什么？"), /^用户问题：这张报错是什么/);
  assert.doesNotMatch(visionPrompt("  "), /^用户问题/);
});

test("extractDescription handles string and parts content", () => {
  assert.equal(extractDescription({ choices: [{ message: { content: " 一张截图 " } }] }), "一张截图");
  assert.equal(
    extractDescription({ choices: [{ message: { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } }] }),
    "ab"
  );
  assert.equal(extractDescription({ choices: [] }), "");
  assert.equal(extractDescription({}), "");
  assert.equal(extractDescription({ choices: [{ message: { content: 42 } }] }), "");
});

test("describeImages calls opencode chat/completions with mimo-v2.5 and returns the description", async () => {
  let request;
  const result = await describeImages("这个界面哪里有问题？", [{ data: "AAAA", mimeType: "image/png" }], {
    providers: OPENCODE_PROVIDERS,
    sessionId: "pi-session-123",
    fetch: async (url, options) => {
      request = { url, options };
      return jsonResponse(200, { choices: [{ message: { content: "界面上按钮错位。" } }] });
    },
  });
  assert.deepEqual(result, { ok: true, description: "界面上按钮错位。", providerId: "opencode", modelId: "mimo-v2.5" });
  assert.equal(request.url, "https://opencode.ai/zen/go/v1/chat/completions");
  assert.equal(request.options.headers.authorization, "Bearer sk-test-key");
  assert.equal(request.options.headers["x-opencode-session"], "pi-session-123");
  assert.equal(request.options.headers["x-opencode-client"], "pi-desktop");
  assert.equal(JSON.parse(request.options.body).model, "mimo-v2.5");
});

test("describeImages derives a stable session id from the session file and skips the header off opencode", async () => {
  const seen = [];
  const fetch = async (url, options) => {
    seen.push({ url, options });
    return jsonResponse(200, { choices: [{ message: { content: "ok" } }] });
  };
  await describeImages("t", [{ data: "A" }], {
    providers: OPENCODE_PROVIDERS,
    sessionKey: "/sessions/abc.jsonl",
    fetch,
  });
  const first = seen[0].options.headers["x-opencode-session"];
  assert.match(first, /^[0-9a-f]{32}$/);
  await describeImages("t", [{ data: "A" }], {
    providers: OPENCODE_PROVIDERS,
    sessionKey: "/sessions/abc.jsonl",
    fetch,
  });
  assert.equal(seen[1].options.headers["x-opencode-session"], first, "同一会话 id 应稳定");

  await describeImages("t", [{ data: "A" }], {
    providers: { vision: { family: "opencode", baseUrl: "https://vision.example/v1", apiKey: "k" } },
    fetch,
  });
  assert.equal(seen[2].options.headers["x-opencode-session"], undefined, "非 opencode 不加头");
});

test("describeImages reports HTTP errors, empty replies, network errors and timeouts (each with one retry)", async () => {
  let httpCalls = 0;
  assert.deepEqual(
    await describeImages("t", [{ data: "A" }], {
      providers: OPENCODE_PROVIDERS,
      fetch: async () => {
        httpCalls += 1;
        return jsonResponse(401, { error: { message: "bad key" } });
      },
    }),
    { ok: false, error: "识图接口返回 HTTP 401" }
  );
  assert.equal(httpCalls, 2, "HTTP 失败应重试一次");

  let emptyCalls = 0;
  assert.deepEqual(
    await describeImages("t", [{ data: "A" }], {
      providers: OPENCODE_PROVIDERS,
      fetch: async () => {
        emptyCalls += 1;
        return jsonResponse(200, { choices: [{ message: { content: "   " } }] });
      },
    }),
    { ok: false, error: "识图模型没有返回描述文本" }
  );
  assert.equal(emptyCalls, 2, "空描述应重试一次");

  let netCalls = 0;
  assert.deepEqual(
    await describeImages("t", [{ data: "A" }], {
      providers: OPENCODE_PROVIDERS,
      fetch: async () => {
        netCalls += 1;
        throw new Error("getaddrinfo ENOTFOUND opencode.ai");
      },
    }),
    { ok: false, error: "getaddrinfo ENOTFOUND opencode.ai" }
  );
  assert.equal(netCalls, 2, "网络错误应重试一次");

  const timeouts = await describeImages("t", [{ data: "A" }], {
    providers: OPENCODE_PROVIDERS,
    timeoutMs: 1,
    fetch: async (_url, options) => {
      options.signal.dispatchEvent(new Event("abort"));
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      throw error;
    },
  });
  assert.deepEqual(timeouts, { ok: false, error: "识图请求超时" });

  assert.match(
    (await describeImages("t", [{ data: "A" }], { providers: {}, fetch: async () => jsonResponse(200, {}) })).error,
    /未找到 opencode 供应商配置/
  );
});

test("describeImages retries once and succeeds when the first attempt fails", async () => {
  let calls = 0;
  const result = await describeImages("t", [{ data: "A" }], {
    providers: OPENCODE_PROVIDERS,
    fetch: async (url, options) => {
      calls += 1;
      if (calls === 1) return jsonResponse(200, { choices: [{ message: { content: "  " } }] });
      assert.equal(JSON.parse(options.body).model, "mimo-v2.5");
      return jsonResponse(200, { choices: [{ message: { content: "图片是黑色的。" } }] });
    },
  });
  assert.deepEqual(result, { ok: true, description: "图片是黑色的。", providerId: "opencode", modelId: "mimo-v2.5" });
  assert.equal(calls, 2);
});

test("describeImages serializes concurrent calls through a single queue", async () => {
  const active = [];
  const maxActive = { value: 0 };
  const calls = [];
  const result = await Promise.all([
    describeImages("a", [{ data: "A" }], {
      providers: OPENCODE_PROVIDERS,
      fetch: async () => {
        active.push(1);
        maxActive.value = Math.max(maxActive.value, active.length);
        calls.push("first");
        await new Promise((resolve) => setTimeout(resolve, 30));
        active.pop();
        return jsonResponse(200, { choices: [{ message: { content: "第一张" } }] });
      },
    }),
    describeImages("b", [{ data: "B" }], {
      providers: OPENCODE_PROVIDERS,
      fetch: async () => {
        active.push(1);
        maxActive.value = Math.max(maxActive.value, active.length);
        calls.push("second");
        active.pop();
        return jsonResponse(200, { choices: [{ message: { content: "第二张" } }] });
      },
    }),
  ]);
  assert.deepEqual(calls, ["first", "second"], "并发识图请求应串行执行");
  assert.equal(maxActive.value, 1, "同一时刻最多一个识图请求在飞");
  assert.equal(result[0].description, "第一张");
  assert.equal(result[1].description, "第二张");
});

test("识图事件先于 IPC 响应到达也能匹配同一个请求，不会挂住发送", async () => {
  const block = {};
  let context;
  let passedId;
  const source = (name) => fs.readFileSync(path.join(__dirname, "../src/renderer", name), "utf8");
  context = vm.createContext({
    window: {}, crypto, state: { activeFile: "dsh-session" },
    els: { composerSendMode: { addEventListener() {} }, btnSound: { addEventListener() {} }, queueChips: { addEventListener() {} } },
    rerenderUserBlock() {},
    api: { visionStream: async (_text, _images, _file, requestId) => {
      passedId = requestId;
      context.handleEvent({ type: "__vision_stream__", requestId, delta: "描述增量" });
      context.handleEvent({ type: "__vision_stream__", requestId, ok: true,
        description: "截图中的错误", providerId: "vision-fixture", modelId: "model-fixture" });
      return { ok: true, requestId };
    } },
  });
  vm.runInContext(source("run-runtime.js"), context);
  vm.runInContext(source("chat-events.js"), context);
  const result = await context.visionDescribeStream("看图", [], "dsh-session", block);
  assert.match(passedId, /^[a-f0-9-]{36}$/);
  assert.equal(result.description, "截图中的错误");
  assert.equal(block.visionText, "描述增量");
  assert.equal(context.window.__visionWaiters.size, 0);
});

test("主进程沿用调用方识图 ID，配置错误可见且释放频道占用", async () => {
  const handlers = new Map();
  const events = [];
  const channel = { dead: false };
  registerRuntimeIpc({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    modelsStore: { read: () => ({ providers: {} }) },
    providerAutomation: {},
    channelManager: { pool: new Map([["dsh-session", channel]]), pushPoolStatus() {} },
    sendToRenderer: (_name, event) => events.push(event),
  });
  const result = await handlers.get("vision:stream")({}, {
    text: "看图", images: [], file: "dsh-session", requestId: "caller-owned-id",
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(result.ok, true);
  assert.equal(result.requestId, "caller-owned-id");
  assert.equal(events[0].requestId, "caller-owned-id");
  assert.equal(events[0].ok, false);
  assert.match(events[0].error, /未找到/);
  assert.equal(channel.visionPending, false);
  const invalid = await handlers.get("vision:stream")({}, { text: "看图" });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /请求 ID/);
});
