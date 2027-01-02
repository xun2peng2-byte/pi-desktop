"use strict";

const { commandSessionFile } = require("./channel-runtime");
const { errorText } = require("./error-text");

function switchSessionCommand(file) {
  return { type: "switch_session", sessionPath: file };
}

function requireSyncedSettings(result, message) {
  if (result && result.ok) return result;
  const error = new Error(message);
  error.code = "PI_SESSION_STATE_SYNC_FAILED";
  throw error;
}

function createChannelNavigation(ctx) {
  const {
    fs,
    pool,
    state,
    lastByProject,
    projectStartInflight,
    projectPrewarmRequests,
    headlessMounts,
    sessionSettings,
    historyStore,
    isChannelBusy,
    isChannelIdle,
    readSessionHeader,
    readSessionCwd,
    rememberCwd,
    rememberLastSelectedModel,
    getPreferredBackend,
    preparePreferredKernel,
    selectionError,
    smokeLog,
    now,
    activeChannel,
    assertCurrentNavigation,
    assertChannelSession,
    runChannelOperation,
    ensureChannelCapacity,
    disposeChannel,
    stopUnusableChannel,
    spawnChannel,
    setActive,
    reapPool,
    channelBundle,
    takeSpare,
    sendChannelCommand,
    sessionSettingsApi,
  } = ctx;

  const {
    cloneSessionSettings,
    replaceSessionSettings,
    rememberChannelSettings,
    syncSessionSettings,
    readChannelSettings,
    restoreChannelSettings,
    applyRememberedModelIfEmpty,
  } = sessionSettingsApi;

  function isEmptyIdleChannel(channel) {
    if (!channel || !isChannelIdle(channel)) return false;
    const count = channel.settings && typeof channel.settings.messageCount === "number"
      ? channel.settings.messageCount
      : 0;
    return count === 0;
  }

  function findProjectChannel(cwd, preferredBackend = null) {
    const matchesBackend = (candidate) => !preferredBackend
      || !isEmptyIdleChannel(candidate)
      || (candidate.backend || "pi") === preferredBackend;
    const lastFile = lastByProject.get(cwd);
    let channel = lastFile ? pool.get(lastFile) : null;
    if (channel && (channel.dead || channel.remoteOnly || channel.proxyStale || !matchesBackend(channel))) channel = null;
    for (const candidate of pool.values()) {
      if (candidate.cwd !== cwd || candidate.dead || candidate.remoteOnly || candidate.proxyStale || !matchesBackend(candidate)) continue;
      if (channel && !channel.spare && candidate.spare) continue;
      if (channel && channel.spare && !candidate.spare) {
        channel = candidate;
        continue;
      }
      if (!channel || candidate.lastActive > channel.lastActive) channel = candidate;
    }
    return channel;
  }

  async function resolveSessionMeta(file) {
    if (typeof readSessionHeader === "function") {
      const header = await readSessionHeader(file);
      return {
        cwd: header && header.cwd ? header.cwd : null,
        backend: (header && header.backend) || "pi",
      };
    }
    return { cwd: await readSessionCwd(file), backend: "pi" };
  }

  function findIdleProjectChannel(cwd, backend = null) {
    let channel = null;
    for (const candidate of pool.values()) {
      if (candidate.cwd !== cwd || candidate.dead || candidate.remoteOnly || candidate.proxyStale || !candidate.client.running || !isChannelIdle(candidate)) continue;
      if (backend && (candidate.backend || "pi") !== backend) continue;
      if (!channel || candidate.lastActive > channel.lastActive) channel = candidate;
    }
    return channel;
  }

  /** 同一项目的 hover 预备与正式切换共享冷启动，避免重复起两个大进程。 */
  async function getOrStartProjectChannel(cwd, { prewarm = false } = {}) {
    await preparePreferredKernel?.();
    const preferredBackend = typeof getPreferredBackend === "function" ? getPreferredBackend() : "pi";
    const existing = findProjectChannel(cwd, preferredBackend);
    if (existing) return Promise.resolve(existing);
    const inflight = projectStartInflight.get(cwd);
    if (inflight && inflight.backend === preferredBackend) {
      if (!prewarm) inflight.claimed = true;
      return inflight.promise;
    }
    if (prewarm && !ensureChannelCapacity({ prewarm: true, reserveSlots: 1 })) return Promise.resolve(null);
    const launch = { claimed: !prewarm, backend: preferredBackend, promise: null };
    launch.promise = spawnChannel(cwd, { prewarm, reserveSlots: prewarm ? 1 : 0 }).finally(() => {
      if (projectStartInflight.get(cwd) === launch) projectStartInflight.delete(cwd);
    });
    projectStartInflight.set(cwd, launch);
    return launch.promise;
  }

  async function activateSessionChannel(channel, requestSeq, message, syncedSettings = null) {
    const settings = syncedSettings || await runChannelOperation(
      channel,
      () => syncSessionSettings(channel, { clearOnFailure: true }),
    );
    if (!settings.ok) {
      const error = new Error("会话状态同步失败");
      error.code = "PI_SESSION_STATE_SYNC_FAILED";
      throw error;
    }
    assertCurrentNavigation(requestSeq, message);
    setActive(channel);
    reapPool();
    const bundle = await channelBundle(channel, { stateResponse: settings.stateResponse });
    assertCurrentNavigation(requestSeq, message);
    return bundle;
  }

  function switchChannelSession(channel, file, command, requestSeq) {
    return runChannelOperation(channel, async () => {
      if (requestSeq != null) assertCurrentNavigation(requestSeq, "会话切换请求已过期");
      let response;
      try {
        response = await channel.client.sendCommand(command);
      } catch (error) {
        stopUnusableChannel(channel);
        throw error;
      }
      if (!response.success || (response.data && response.data.cancelled)) return { response, syncedSettings: null };
      channel.freshEmpty = false;
      channel.selectionError = null;
      channel.initialStateResponse = null;
      const syncedSettings = await syncSessionSettings(channel, {
        clearOnFailure: true,
        expectedSessionFile: file,
      });
      if (!syncedSettings.ok) {
        stopUnusableChannel(channel);
        return { response, syncedSettings };
      }
      try {
        if (await applyRememberedModelIfEmpty(channel)) {
          const resynced = await syncSessionSettings(channel, {
            clearOnFailure: true,
            expectedSessionFile: file,
          });
          if (resynced.ok) return { response, syncedSettings: resynced };
          stopUnusableChannel(channel);
          return { response, syncedSettings: resynced };
        }
      } catch (error) {
        if (error && error.stale) throw error;
        smokeLog(`remembered model apply failed: ${errorText(error)}`);
      }
      return { response, syncedSettings };
    });
  }

  async function restoreNewSessionSettings(channel, previousSettings, requestSeq, { alreadySynced = false } = {}) {
    assertCurrentNavigation(requestSeq, "新建会话请求已过期");
    let synced = null;
    if (alreadySynced && channel.settings && channel.initialStateResponse) {
      synced = {
        ok: true,
        settings: channel.settings,
        stateResponse: channel.initialStateResponse,
        sessionFile: channel.sessionFile,
      };
    } else {
      try {
        await applyRememberedModelIfEmpty(channel);
      } catch (error) {
        smokeLog(`remembered model apply failed: ${errorText(error)}`);
      }
      synced = requireSyncedSettings(
        await syncSessionSettings(channel, { clearOnFailure: true, expectedSessionFile: null }),
        "新会话状态读取失败",
      );
    }
    const restored = await restoreChannelSettings(channel, previousSettings, { requestSeq, sessionFile: channel.sessionFile });
    channel.selectionError = selectionError?.(channel.settings?.model);
    if (!restored || !restored.changed) {
      return synced;
    }
    const finalSync = requireSyncedSettings(
      await syncSessionSettings(channel, { clearOnFailure: true }),
      "新会话设置同步失败",
    );
    channel.initialStateResponse = finalSync.stateResponse;
    return finalSync;
  }

  async function prepareReusedNewSession(channel, previousSettings, requestSeq) {
    try {
      return await runChannelOperation(channel, async () => {
        assertCurrentNavigation(requestSeq, "新建会话请求已过期");
        const originalSettings = cloneSessionSettings(sessionSettings.get(channel.sessionFile));
        channel.settings = null;
        channel.initialStateResponse = null;
        channel.freshEmpty = false;
        channel.settingsSyncToken = (channel.settingsSyncToken || 0) + 1;
        const response = await channel.client.sendCommand({ type: "new_session" });
        if (!response.success || (response.data && response.data.cancelled)) {
          replaceSessionSettings(channel, originalSettings);
          return { response, syncedSettings: null };
        }
        const syncedSettings = await restoreNewSessionSettings(channel, previousSettings, requestSeq);
        return { response, syncedSettings };
      });
    } catch (error) {
      if (!error || !error.stale) stopUnusableChannel(channel);
      throw error;
    }
  }

  async function mountSessionHeadless(sessionFile, options = {}) {
    if (typeof sessionFile !== "string" || !sessionFile) throw new TypeError("会话文件无效");
    const remote = options?.remote === true;
    const pooled = pool.get(sessionFile);
    if (pooled && !pooled.dead && pooled.client.running) {
      pooled.lastActive = now();
      return channelBundle(pooled, remote ? { remote: true } : {});
    }
    let mounting = headlessMounts.get(sessionFile);
    if (!mounting) {
      mounting = (async () => {
        const meta = options?.header?.cwd ? options.header : await resolveSessionMeta(sessionFile);
        const targetCwd = meta.cwd || state.currentCwd;
        const targetBackend = meta.backend || "pi";
        if (!targetCwd) throw new Error("找不到该会话所属的项目目录");
        const reusable = [...pool.values()].find((candidate) => candidate
          && candidate.cwd === targetCwd
          && (candidate.backend || "pi") === targetBackend
          && candidate.sessionFile !== state.activeKey
          && (!candidate.remoteOnly || !candidate.preparedFor) && !candidate.spare
          && !candidate.dead
          && candidate.client.running
          && isChannelIdle(candidate));
        const channel = reusable || await spawnChannel(targetCwd, {
          backend: targetBackend,
          ...(targetBackend !== "pi" ? { resumeSessionFile: sessionFile } : {}),
        });
        if (!channel) throw new Error("远程会话无法启动频道（已达并发上限）");
        channel.spare = false;
        channel.lastActive = now();
        if (channel.sessionFile === sessionFile) return { channel, stateResponse: channel.initialStateResponse || null };
        const switched = await switchChannelSession(channel, sessionFile, switchSessionCommand(sessionFile), null);
        const response = switched && switched.response;
        if (!response || !response.success || (response.data && response.data.cancelled)) {
          throw new Error((response && response.error) || "远程会话挂载失败");
        }
        if (!switched.syncedSettings || !switched.syncedSettings.ok) throw new Error("远程会话状态同步失败");
        channel.lastActive = now();
        return { channel, stateResponse: switched.syncedSettings.stateResponse };
      })();
      headlessMounts.set(sessionFile, mounting);
      mounting.finally(() => {
        if (headlessMounts.get(sessionFile) === mounting) headlessMounts.delete(sessionFile);
      }).catch(() => { /* error handled by awaiting caller */ });
    }
    const { channel, stateResponse } = await mounting;
    return channelBundle(channel, { ...(stateResponse ? { stateResponse } : {}), ...(remote ? { remote: true } : {}) });
  }

  async function sendCommand(command) {
    const targetFile = commandSessionFile(command);
    if (targetFile && (!pool.get(targetFile) || pool.get(targetFile).dead || !pool.get(targetFile).client.running)) {
      try {
        await mountSessionHeadless(targetFile);
      } catch (error) {
        return { type: "response", success: false, error: String((error && error.message) || error) };
      }
    }
    return sendChannelCommand(targetFile ? pool.get(targetFile) : activeChannel(), command);
  }

  function sendToSession(sessionFile, command) {
    return sendCommand({ ...command, __sessionFile: sessionFile });
  }

  async function branchPage(file, cursor = 0) {
    const channel = pool.get(file);
    if (!channel) throw new Error("会话未连接，无法浏览分支");
    if (channel.backend && channel.backend !== "pi") throw new Error("当前内核不支持 Pi 分支浏览。");
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error("分支分页游标无效");
    return runChannelOperation(channel, async () => {
      assertChannelSession(channel, file);
      const token = `page-${++state.channelSeq}`;
      const result = await channel.client.sendCommand({ type: "prompt", message: `/desktop-branches ${token} ${cursor}` }, { timeoutMs: 30000 });
      if (!result.success || channel.branchPage?.token !== token) throw new Error(result.error || "Pi 分支命令未返回分页数据，请重新连接会话");
      return channel.branchPage;
    });
  }

  async function navigateBranch(file, entryId) {
    const channel = pool.get(file);
    if (!channel || !isChannelIdle(channel)) throw new Error("请先结束当前会话的任务");
    if (channel.backend && channel.backend !== "pi") throw new Error("当前内核不支持 Pi 分支切换。");
    if (typeof entryId !== "string" || !/^[A-Za-z0-9_-]+$/.test(entryId)) throw new Error("分支 ID 无效");
    await runChannelOperation(channel, async () => {
      assertChannelSession(channel, file);
      const response = await channel.client.sendCommand({ type: "prompt", message: `/desktop-branch ${entryId}` }, { timeoutMs: 30000 });
      if (!response.success) throw new Error(response.error);
      historyStore.invalidate(file);
      channel.bundleCache.invalidate();
    });
    return channelBundle(channel);
  }

  async function prepareProject(cwd) {
    if (typeof cwd !== "string" || !cwd) throw new TypeError("项目路径无效");
    const previous = projectPrewarmRequests.get(cwd);
    if (previous) previous.cancelled = true;
    const request = { cancelled: false, claimed: false };
    projectPrewarmRequests.set(cwd, request);
    try {
      const channel = await getOrStartProjectChannel(cwd, { prewarm: true });
      if (!channel) return { ready: false, skipped: "capacity" };
      const releaseCancelled = () => {
        if (!request.cancelled || request.claimed || projectPrewarmRequests.get(cwd) !== request) return false;
        return disposeChannel(channel, "cancelled prewarm");
      };
      if (releaseCancelled()) return { ready: false, cancelled: true };
      channel.lastActive = now();
      await channelBundle(channel);
      if (releaseCancelled()) return { ready: false, cancelled: true };
      reapPool();
      return { ready: true, sessionFile: channel.sessionFile };
    } finally {
      if (projectPrewarmRequests.get(cwd) === request) projectPrewarmRequests.delete(cwd);
    }
  }

  function cancelPrepareProject(cwd) {
    const request = projectPrewarmRequests.get(cwd);
    if (!request) return { cancelled: false };
    request.cancelled = true;
    return { cancelled: true };
  }

  async function connectProject(cwd, forkFrom = null) {
    if (forkFrom) {
      const source = activeChannel();
      if (!source || source.sessionFile !== forkFrom) throw new Error("当前会话已切换，无法延续到其他项目");
      if (source.backend && source.backend !== "pi") throw new Error("官方内核的对话由原项目托管，请在目标项目新建会话。");
      if (isChannelBusy(source)) throw new Error("当前会话正在运行，请等待完成后切换项目");
      if (!forkFrom.endsWith(".jsonl") || !fs.existsSync(forkFrom)) {
        throw new Error("当前会话尚未保存，无法延续到其他项目");
      }
      const requestSeq = ++state.navigationSeq;
      const channel = await spawnChannel(cwd, { forkFrom });
      try {
        assertCurrentNavigation(requestSeq, "项目切换请求已过期");
        const bundle = await activateSessionChannel(channel, requestSeq, "项目切换请求已过期");
        rememberCwd(cwd);
        return bundle;
      } catch (error) {
        if (pool.get(channel.sessionFile) === channel && state.activeKey !== channel.sessionFile) {
          pool.delete(channel.sessionFile);
          channel.client.stop();
        }
        throw error;
      }
    }
    const requestSeq = ++state.navigationSeq;
    state.currentCwd = cwd;
    rememberCwd(cwd);
    const prewarm = projectPrewarmRequests.get(cwd);
    if (prewarm) prewarm.claimed = true;

    const channel = await getOrStartProjectChannel(cwd);
    try {
      assertCurrentNavigation(requestSeq, "项目切换请求已过期");
    } catch (error) {
      reapPool();
      throw error;
    }

    return activateSessionChannel(channel, requestSeq, "项目切换请求已过期");
  }

  async function switchToSession(file) {
    const requestSeq = ++state.navigationSeq;
    const pooled = pool.get(file);
    if (pooled && !pooled.dead) {
      return activateSessionChannel(pooled, requestSeq, "会话切换请求已过期");
    }

    const meta = await resolveSessionMeta(file);
    assertCurrentNavigation(requestSeq, "会话切换请求已过期");
    const targetCwd = meta.cwd || state.currentCwd;
    const targetBackend = meta.backend || "pi";

    const reusable = findIdleProjectChannel(targetCwd, targetBackend);
    if (reusable) {
      reusable.spare = false;
      const switched = await switchChannelSession(reusable, file, switchSessionCommand(file), requestSeq);
      const res = switched.response;
      if (res.success && !(res.data && res.data.cancelled)) {
        return activateSessionChannel(reusable, requestSeq, "会话切换请求已过期", switched.syncedSettings);
      }
      if (res.data && res.data.cancelled) {
        const err = new Error("切换被取消");
        err.cancelled = true;
        throw err;
      }
      smokeLog(`in-place switch_session failed: ${res.error || "unknown"}`);
    }

    if (targetBackend !== "pi") {
      const channel = await spawnChannel(targetCwd, { backend: targetBackend, resumeSessionFile: file });
      assertCurrentNavigation(requestSeq, "会话切换请求已过期");
      return activateSessionChannel(channel, requestSeq, "会话切换请求已过期");
    }

    const channel = (await takeSpare(targetCwd, targetBackend)) || (await spawnChannel(targetCwd, { backend: targetBackend }));
    assertCurrentNavigation(requestSeq, "会话切换请求已过期");
    const switched = await switchChannelSession(channel, file, switchSessionCommand(file), requestSeq);
    const res = switched.response;
    if (!res.success) {
      pool.delete(channel.sessionFile);
      channel.client.stop();
      throw new Error(res.error || "switch_session 失败");
    }
    if (res.data && res.data.cancelled) {
      pool.delete(channel.sessionFile);
      channel.client.stop();
      const err = new Error("切换被取消");
      err.cancelled = true;
      throw err;
    }
    return activateSessionChannel(channel, requestSeq, "会话切换请求已过期", switched.syncedSettings);
  }

  async function newSession(requestedCwd = null) {
    const requestSeq = ++state.navigationSeq;
    const targetCwd = typeof requestedCwd === "string" && requestedCwd.trim()
      ? requestedCwd.trim()
      : state.currentCwd;
    if (!targetCwd) throw new Error("未指定项目目录");
    if (targetCwd !== state.currentCwd) {
      state.currentCwd = targetCwd;
      rememberCwd(targetCwd);
    }
    const prewarm = projectPrewarmRequests.get(targetCwd);
    if (prewarm) prewarm.claimed = true;
    const active = activeChannel();
    const previousSettings = active && active.cwd === targetCwd
      ? await runChannelOperation(active, () => readChannelSettings(active))
      : active && active.settings
        ? cloneSessionSettings(active.settings)
        : null;
    if (previousSettings && active?.beforeAutoThinking != null) {
      previousSettings.thinkingLevel = active.beforeAutoThinking;
    }
    await preparePreferredKernel?.();
    assertCurrentNavigation(requestSeq, "新建会话请求已过期");
    const preferredBackend = typeof getPreferredBackend === "function" ? getPreferredBackend() : null;
    const targetBackend = preferredBackend
      || (active && active.cwd === targetCwd && active.backend)
      || "pi";
    const channel = isChannelIdle(active) && active.cwd === targetCwd && (active.backend || "pi") === targetBackend
      ? active
      : findIdleProjectChannel(targetCwd, targetBackend);
    if (channel) {
      channel.spare = false;
      // 未被使用过的预热/备用空频道本身就是全新的空会话：直接复用并按需对齐设置，省去 new_session 往返。
      if (channel !== active && channel.freshEmpty && isEmptyIdleChannel(channel)) {
        let syncedSettings;
        try {
          syncedSettings = await runChannelOperation(
            channel,
            () => restoreNewSessionSettings(channel, previousSettings, requestSeq, { alreadySynced: !!channel.initialStateResponse }),
          );
        } catch (error) {
          if (!error || !error.stale) stopUnusableChannel(channel);
          throw error;
        }
        return {
          bundle: await activateSessionChannel(channel, requestSeq, "新建会话请求已过期", syncedSettings),
        };
      }
      const prepared = await prepareReusedNewSession(channel, previousSettings, requestSeq);
      if (!prepared.response.success) throw new Error(prepared.response.error || "new_session 失败");
      if (prepared.response.data && prepared.response.data.cancelled) return { cancelled: true };
      return {
        bundle: await activateSessionChannel(channel, requestSeq, "新建会话请求已过期", prepared.syncedSettings),
      };
    }
    let fresh = null;
    const inflight = projectStartInflight.get(targetCwd);
    if (inflight && inflight.backend === targetBackend) {
      inflight.claimed = true;
      const started = await inflight.promise;
      if (started && !started.dead && started.client.running && isChannelIdle(started)) {
        fresh = started;
      }
    }
    if (!fresh) {
      fresh = (await takeSpare(targetCwd, targetBackend))
        || (await spawnChannel(targetCwd, { backend: targetBackend }));
    }
    assertCurrentNavigation(requestSeq, "新建会话请求已过期");
    fresh.spare = false;
    if (!fresh.freshEmpty && !isEmptyIdleChannel(fresh)) {
      const prepared = await prepareReusedNewSession(fresh, previousSettings, requestSeq);
      if (!prepared.response.success) throw new Error(prepared.response.error || "new_session 失败");
      if (prepared.response.data && prepared.response.data.cancelled) return { cancelled: true };
      return {
        bundle: await activateSessionChannel(fresh, requestSeq, "新建会话请求已过期", prepared.syncedSettings),
      };
    }
    let syncedSettings;
    try {
      syncedSettings = await runChannelOperation(
        fresh,
        () => restoreNewSessionSettings(fresh, previousSettings, requestSeq, { alreadySynced: !!fresh.initialStateResponse }),
      );
    } catch (error) {
      if (!error || !error.stale) stopUnusableChannel(fresh);
      throw error;
    }
    return {
      bundle: await activateSessionChannel(fresh, requestSeq, "新建会话请求已过期", syncedSettings),
    };
  }

  async function resolveForkEntryId(channel, selector) {
    if (selector && typeof selector.entryId === "string" && selector.entryId) return selector.entryId;
    const rawText = selector && typeof selector.rawText === "string" ? selector.rawText : "";
    const response = await channel.client.sendCommand({ type: "get_fork_messages" }, { timeoutMs: 30000 });
    if (!response.success) throw new Error(response.error || "读取可编辑消息失败");
    const messages = response.data && Array.isArray(response.data.messages) ? response.data.messages : [];
    const matches = messages.filter((message) => message && message.text === rawText && message.entryId);
    if (!matches.length) throw new Error("该消息已不在当前会话分支中，请刷新后重试");
    return matches[matches.length - 1].entryId;
  }

  function forkChannel(channel, sourceFile, selector, requestSeq) {
    return runChannelOperation(channel, async () => {
      assertCurrentNavigation(requestSeq, "消息分支请求已过期");
      assertChannelSession(channel, sourceFile, "会话已切换，消息操作已失效");
      const entryId = await resolveForkEntryId(channel, selector || {});
      assertCurrentNavigation(requestSeq, "消息分支请求已过期");
      assertChannelSession(channel, sourceFile, "会话已切换，消息操作已失效");
      let response;
      try {
        response = await channel.client.sendCommand({ type: "fork", entryId }, { timeoutMs: 120000 });
      } catch (error) {
        stopUnusableChannel(channel);
        throw error;
      }
      if (!response.success) throw new Error(response.error || "创建消息分支失败");
      if (response.data && response.data.cancelled) {
        const error = new Error("消息操作被扩展取消");
        error.cancelled = true;
        throw error;
      }
      channel.freshEmpty = false;
      channel.initialStateResponse = null;
      const settings = requireSyncedSettings(
        await syncSessionSettings(channel, { clearOnFailure: true, expectedSessionFile: null }),
        "消息分支状态读取失败",
      );
      if (!settings.sessionFile || settings.sessionFile === sourceFile) {
        const error = new Error("pi 未返回新的分支会话文件");
        error.code = "PI_SESSION_STATE_SYNC_FAILED";
        throw error;
      }
      return { response, settings, targetFile: settings.sessionFile };
    });
  }

  async function restoreForkSettings(channel, bundle, sourceModel, sourceThinking) {
    try {
      const cur = bundle && bundle.state && bundle.state.model;
      if (sourceModel && sourceModel.provider && sourceModel.id
        && (!cur || cur.provider !== sourceModel.provider || cur.id !== sourceModel.id)) {
        const restored = await runChannelOperation(channel, () =>
          channel.client.sendCommand({
            type: "set_model",
            provider: sourceModel.provider,
            modelId: sourceModel.id,
          }, { timeoutMs: 30000 }));
        if (restored && restored.success) {
          const applied = restored.data || sourceModel;
          rememberChannelSettings(channel, { model: applied });
          try { rememberLastSelectedModel(applied.provider, applied.id); } catch { /* 持久化失败不阻断 */ }
          if (bundle && bundle.state) bundle.state.model = applied;
          channel.bundleCache.invalidate();
        } else {
          smokeLog(`fork model restore failed: ${(restored && restored.error) || "unknown error"}`);
        }
      }
      if (sourceThinking && bundle && bundle.state && bundle.state.thinkingLevel !== sourceThinking) {
        const r = await runChannelOperation(channel, () =>
          channel.client.sendCommand({ type: "set_thinking_level", level: sourceThinking }, { timeoutMs: 30000 }));
        if (r && r.success) {
          rememberChannelSettings(channel, { thinkingLevel: sourceThinking });
          bundle.state.thinkingLevel = sourceThinking;
          channel.bundleCache.invalidate();
        }
      }
    } catch (error) {
      smokeLog(`fork settings restore failed: ${errorText(error)}`);
    }
  }

  async function forkFromUserMessage(selector) {
    const requestSeq = ++state.navigationSeq;
    const channel = activeChannel();
    if (!channel || channel.dead || !channel.client.running) throw new Error("pi 进程未运行");
    if (!isChannelIdle(channel)) throw new Error("当前会话仍在运行，请先停止后再编辑或撤回消息");

    const sourceFile = channel.sessionFile;
    const sourceSettings = cloneSessionSettings(channel.settings)
      || cloneSessionSettings(sessionSettings.get(sourceFile));
    const sourceModel = sourceSettings && sourceSettings.model && sourceSettings.model.id
      ? { ...sourceSettings.model }
      : null;
    const sourceThinking = sourceSettings && typeof sourceSettings.thinkingLevel === "string"
      ? sourceSettings.thinkingLevel
      : null;
    let forked;
    try {
      forked = await forkChannel(channel, sourceFile, selector, requestSeq);
    } catch (error) {
      if (error && error.code === "PI_SESSION_STATE_SYNC_FAILED") stopUnusableChannel(channel);
      throw error;
    }
    channel.thinkingLevelsPromise = null;
    channel.extrasPromise = null;
    const bundle = await activateSessionChannel(channel, requestSeq, "消息分支请求已过期", forked.settings);
    await restoreForkSettings(channel, bundle, sourceModel, sourceThinking);
    return {
      sourceFile,
      targetFile: forked.targetFile,
      text: forked.response.data && typeof forked.response.data.text === "string" ? forked.response.data.text : "",
      bundle,
    };
  }

  return {
    findIdleProjectChannel,
    switchChannelSession,
    mountSessionHeadless,
    sendToSession,
    branchPage,
    navigateBranch,
    sendCommand,
    prepareProject,
    cancelPrepareProject,
    connectProject,
    switchToSession,
    newSession,
    forkFromUserMessage,
  };
}

module.exports = { createChannelNavigation };
