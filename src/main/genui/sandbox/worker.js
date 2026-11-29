/* global self, DedicatedWorkerGlobalScope */
// 智能界面沙箱 Worker（运行在 pi-genui:// 隔离 iframe 内，由 blob: / data: 地址启动）。
// 移植自 Disdjj/intelligent-ui-demo（MIT，见 ../LICENSE.intelligent-ui-demo）。
//
// 这个文件不会被 require：runner.js 把它的文本放进 iframe 文档的 <template>，iframe 再用它创建 Worker。
// 这里只有一个类 React 的小运行时（useState / useMemo / useEffect…）、编译产物可调用的 DIL.* / GenUI.*，
// 以及把元素树序列化成纯 JSON 的逻辑。没有任何 DOM：模型代码只能「描述」界面，宿主负责画出来。
(function () {
  "use strict";

  var PROTOCOL_VERSION = 1;
  var MAX_NODES = 4000;
  var MAX_TEXT = 20000;
  // 一次渲染最多记多少条被保护罩吞掉的错误（同一位置、同一消息只记一条并计数）。
  var MAX_FAULTS = 40;

  // 先拿到私有的发送函数，再收走模型代码能用来联网、派生线程或冒充运行时发消息的全局对象。
  // CSP 已经禁止联网；这里是第二道防线，同时保证 GenUI.* 动作只能经运行时发出。
  var send = self.postMessage.bind(self);
  var listen = self.addEventListener.bind(self);
  (function lockdown() {
    var names = ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "importScripts", "Worker", "SharedWorker",
      "BroadcastChannel", "MessageChannel", "indexedDB", "caches", "WebTransport", "RTCPeerConnection"];
    for (var i = 0; i < names.length; i++) {
      try { delete self[names[i]]; } catch (e) { /* 不可删除的保持原样，CSP 仍会拦截 */ }
      try { if (self[names[i]] !== undefined) Object.defineProperty(self, names[i], { value: undefined, configurable: false, writable: false }); } catch (e) { /* ignore */ }
    }
    try {
      var proto = typeof DedicatedWorkerGlobalScope !== "undefined" ? DedicatedWorkerGlobalScope.prototype : Object.getPrototypeOf(self);
      delete proto.postMessage;
      Object.defineProperty(self, "postMessage", { value: undefined, configurable: false, writable: false });
      Object.defineProperty(self, "onmessage", { value: null, configurable: false, writable: false });
    } catch (e) { /* ignore */ }
  })();

  function describeError(err) {
    if (!err) return { name: "Error", message: "unknown" };
    return {
      name: String((err && err.name) || "Error"),
      message: String((err && err.message) || err).slice(0, 500),
    };
  }

  function safeJson(value) {
    try {
      var json = JSON.stringify(value);
      return json === undefined ? null : JSON.parse(json);
    } catch (e) {
      return null;
    }
  }

  function createRuntime(initialState) {
    var slots = new Map(); // 语义键 / 位置键 -> 当前值
    // 上次会话保存的界面状态：在首次渲染前写入同名的带键状态，重新打开时停在用户离开时的位置。
    var seeded = initialState && typeof initialState === "object" ? initialState : {};
    var fnTable = new Map();
    var fnSeq = 0;
    var version = 0;
    var program = null;
    var factory = null;
    var constants = {};
    var hooks = null;
    var root = null;
    var lastGoodTree = null;
    var scheduled = false;
    var nodeCount = 0;
    var pendingEffects = [];
    // 状态上报：initial = 首次渲染的全部键，shape = 流式中新出现的键，event = 用户操作改变了状态。
    var stateDirty = null;
    var stateReported = false;
    var inEvent = false;
    // 渲染期间被 __dilSafe 吞掉的错误：键 = site|name|message。渲染之外（事件处理里）不收集。
    var faults = null;
    var FRAGMENT = { __dilFragment: true };

    function fault(err, site) {
      if (!faults) return;
      var e = describeError(err);
      var at = typeof site === "number" && site >= 0 ? site : -1;
      var key = at + "|" + e.name + "|" + e.message;
      var hit = faults.get(key);
      if (hit) hit.count += 1;
      else if (faults.size < MAX_FAULTS) faults.set(key, { site: at, name: e.name, message: e.message.slice(0, 300), count: 1 });
    }

    function takeFaults() {
      var list = faults ? Array.from(faults.values()) : [];
      faults = null;
      return list;
    }

    function markDirty(reason) {
      if (reason === "event" || !stateDirty) stateDirty = reason;
    }

    function flushState() {
      if (!stateDirty) return;
      var reason = stateReported ? stateDirty : "initial";
      stateDirty = null;
      stateReported = true;
      send({ __genui: true, kind: "state", state: api.stateSnapshot(), reason: reason });
    }

    function emitSnapshot(tree, reason, error, faultList) {
      send({ __genui: true, kind: "snapshot", tree: tree, version: version, reason: reason, error: error || null, faults: faultList || [] });
    }

    function rerender(reason) {
      try {
        var tree = renderPass();
        lastGoodTree = tree;
        version += 1;
        emitSnapshot(tree, reason, null, takeFaults());
      } catch (err) {
        emitSnapshot(lastGoodTree, "error", describeError(err), takeFaults());
      }
      flushState();
    }

    function scheduleRender(reason) {
      if (scheduled) return;
      scheduled = true;
      Promise.resolve().then(function () {
        scheduled = false;
        rerender(reason);
      });
    }

    function sameDeps(prev, deps) {
      return prev && Array.isArray(deps) && Array.isArray(prev.deps) && deps.length === prev.deps.length &&
        deps.every(function (d, i) { return Object.is(d, prev.deps[i]); });
    }

    function useState(initial, opts) {
      var index = hooks.index++;
      var key = opts && typeof opts.key === "string" ? "k:" + opts.key : "i:" + index;
      if (!slots.has(key)) {
        var plain = key.slice(0, 2) === "k:" ? key.slice(2) : null;
        var value = plain !== null && Object.prototype.hasOwnProperty.call(seeded, plain)
          ? seeded[plain]
          : typeof initial === "function" ? initial() : initial;
        slots.set(key, value);
        if (plain !== null) markDirty("shape");
      }
      var setter = function (next) {
        var prev = slots.get(key);
        var value = typeof next === "function" ? next(prev) : next;
        if (Object.is(value, prev)) return;
        slots.set(key, value);
        if (key.slice(0, 2) === "k:") markDirty("event");
        scheduleRender("state");
      };
      return [slots.get(key), setter];
    }

    function useRef(initial) {
      var key = "r:" + hooks.index++;
      if (!slots.has(key)) slots.set(key, { current: initial });
      return slots.get(key);
    }

    function useMemo(make, deps) {
      var key = "m:" + hooks.index++;
      var prev = slots.get(key);
      if (sameDeps(prev, deps)) return prev.value;
      var value = make();
      slots.set(key, { deps: deps, value: value });
      return value;
    }

    function useEffect(effect, deps) {
      var key = "e:" + hooks.index++;
      if (sameDeps(slots.get(key), deps)) return;
      slots.set(key, { deps: deps });
      pendingEffects.push(effect);
    }

    var DIL = {
      Fragment: FRAGMENT,
      jsx: function (type, props) {
        var children = [];
        for (var i = 2; i < arguments.length; i++) children.push(arguments[i]);
        return { __dilEl: true, type: type, props: props || {}, children: children };
      },
      render: function (el) { root = el; },
      useState: useState,
      useRef: useRef,
      useMemo: useMemo,
      useCallback: function (fn, deps) { return useMemo(function () { return fn; }, deps || []); },
      useEffect: useEffect,
      useConstants: function () { return hooks.constants; },
      // 宿主没有对模型开放任何数据绑定；保留入口让方言完整，选择器拿到空对象。
      useAppData: function (selector) { return typeof selector === "function" ? selector({}) : {}; },
      // 时钟会让流式中的每次重算结果不同，故意固定为 0。
      useNow: function () { return 0; },
      // 编译产物的保护罩（__dilSafe）把吞掉的错误报到这里，宿主据此告诉用户与模型哪里没显示出来。
      fault: fault,
    };
    var jsxRuntime = { Fragment: FRAGMENT, jsx: DIL.jsx };

    // 宿主能力只以消息形式请求：宿主只在用户刚刚点击/输入过的界面上执行，并再次校验参数。
    function action(name, args) {
      if (!inEvent) return false;
      send({ __genui: true, kind: "action", name: name, args: safeJson(args) || [] });
      return true;
    }
    var GenUI = {
      copy: function (text) { return action("copy", [String(text == null ? "" : text).slice(0, MAX_TEXT)]); },
      openUrl: function (url) { return action("openUrl", [String(url == null ? "" : url).slice(0, 2048)]); },
      sendMessage: function (text) { return action("sendMessage", [String(text == null ? "" : text).slice(0, MAX_TEXT)]); },
      openModule: function (url) { return action("openModule", [String(url == null ? "" : url).slice(0, 8192)]); },
    };
    GenUI.issueNewTurn = GenUI.sendMessage;

    function serialize(node, depth) {
      if (depth > 64 || nodeCount > MAX_NODES) return null;
      if (node == null || node === false || node === true) return null;
      var t = typeof node;
      if (t === "string" || t === "number" || t === "bigint") {
        var s = String(node);
        if (!s) return null;
        nodeCount++;
        return { t: "#text", v: s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) : s };
      }
      if (Array.isArray(node)) return fragment(node, depth);
      if (t !== "object" || !node.__dilEl) return null;
      if (node.type === FRAGMENT) return fragment(node.children, depth);
      if (typeof node.type === "function") {
        // 源码里定义的函数组件在沙箱内展开，宿主永远看不到函数。
        return serialize(node.type(Object.assign({ children: node.children }, node.props)), depth + 1);
      }
      nodeCount++;
      var props = {};
      var src = node.props || {};
      for (var key in src) {
        if (!Object.prototype.hasOwnProperty.call(src, key) || key === "children" || key === "key") continue;
        var v = src[key];
        if (typeof v === "function") {
          var id = "fn" + ++fnSeq;
          fnTable.set(id, v);
          props[key] = { __dilFn: id };
        } else if (v !== undefined && typeof v !== "symbol") {
          var plain = safeJson(v);
          if (plain !== null || v === null) props[key] = plain;
        }
      }
      var kids = [];
      for (var i = 0; i < node.children.length; i++) {
        var child = serialize(node.children[i], depth + 1);
        if (child) kids.push(child);
      }
      return { t: String(node.type).slice(0, 64), p: props, c: kids };
    }

    function fragment(list, depth) {
      var kids = [];
      for (var i = 0; i < list.length; i++) {
        var child = serialize(list[i], depth + 1);
        if (child) kids.push(child);
      }
      return kids.length ? { t: "#frag", c: kids } : null;
    }

    function renderPass() {
      if (!factory) return null;
      hooks = { index: 0, constants: constants };
      root = null;
      pendingEffects = [];
      fnTable = new Map();
      fnSeq = 0;
      nodeCount = 0;
      faults = new Map();
      // 唯一执行不可信代码的地方：它能拿到的只有这三个对象。
      factory(DIL, jsxRuntime, GenUI);
      var tree = serialize(root, 0);
      if (pendingEffects.length) {
        var effects = pendingEffects;
        pendingEffects = [];
        Promise.resolve().then(function () {
          for (var i = 0; i < effects.length; i++) {
            try { effects[i](); } catch (e) { /* 单个副作用失败不影响界面 */ }
          }
        });
      }
      return tree;
    }

    var api = {
      setProgram: function (nextProgram, nextConstants, reason) {
        if (nextProgram !== program) {
          factory = new Function("DIL", "__dil", "GenUI", "\"use strict\";\n" + nextProgram);
          program = nextProgram;
        }
        constants = nextConstants || {};
        rerender(reason);
      },
      invoke: function (fnId, args, tick) {
        var fn = fnTable.get(fnId);
        if (!fn) return;
        // <timer> 的节拍不是用户操作：处理函数照常改状态，但 GenUI.* 宿主能力不放行
        inEvent = !tick;
        try {
          fn.apply(null, Array.isArray(args) ? args : []);
        } catch (err) {
          send({ __genui: true, kind: "failure", stage: "event", error: describeError(err) });
        } finally {
          inEvent = false;
        }
        // setter 会排队一次渲染；直接调用的处理函数（没有 setter）也需要刷新派生值。
        if (!scheduled) rerender("event");
      },
      stateSnapshot: function () {
        var out = {};
        slots.forEach(function (v, key) {
          if (key.slice(0, 2) === "k:") out[key.slice(2)] = safeJson(v);
        });
        return out;
      },
    };
    return api;
  }

  var runtime = null;
  listen("message", function (event) {
    var msg = event.data;
    if (!msg || msg.__genui !== true) return;
    try {
      if (msg.kind === "create") {
        runtime = createRuntime(msg.initialState);
        runtime.setProgram(String(msg.program || ""), msg.constants, "initial");
      } else if (msg.kind === "update" && runtime) {
        runtime.setProgram(String(msg.program || ""), msg.constants, "source");
      } else if (msg.kind === "trigger" && runtime) {
        runtime.invoke(String(msg.fnId || ""), msg.args, msg.tick === true);
      }
    } catch (err) {
      send({ __genui: true, kind: "failure", stage: msg.kind, error: describeError(err) });
    }
  });

  send({ __genui: true, kind: "ready", protocolVersion: PROTOCOL_VERSION });
})();
