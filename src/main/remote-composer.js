"use strict";

const { createHash } = require("node:crypto");

// Resolve every selection again on the subscribed channel. Paths and native
// arguments stay on the host, even when multiple skills share a display name.
function composerEntries(commands, plugins, skills) {
  const entries = new Map();
  function add(kind, name, description, source, input) {
    if (entries.size >= 256 || typeof name !== "string" || !name.trim() || name.length > 160 ||
        /[\p{Cc}\p{Cf}]/u.test(name) || !source) return;
    const id = createHash("sha256").update(JSON.stringify([kind, name, source])).digest("hex");
    const brief = typeof description === "string" ? description.replace(/\s+/g, " ").trim().slice(0, 160) : "";
    entries.set(id, { id, name, kind, description: brief, input });
  }
  for (const market of plugins?.marketplaces || []) {
    for (const plugin of market.plugins || []) {
      if (plugin.installed !== true || plugin.enabled !== true || plugin.disabledReason ||
          (plugin.availability && !["AVAILABLE", "ENABLED"].includes(plugin.availability)) ||
          typeof plugin.id !== "string" || !plugin.id || /[\s/\\]/.test(plugin.id)) continue;
      add("plugin", plugin.name, plugin.interface?.shortDescription || plugin.interface?.capabilities?.join(", "),
        plugin.id, { type: "mention", name: plugin.name, path: "plugin://" + plugin.id });
    }
  }
  for (const cmd of commands || []) {
    if (cmd?.source !== "skill" || !/^skill:[^\s/\\]{1,160}$/u.test(cmd.name)) continue;
    add("skill", cmd.name.slice(6), cmd.description, cmd.sourceInfo?.path || cmd.name, "/" + cmd.name);
  }
  for (const skill of skills?.data?.[0]?.skills || []) {
    if (skill.enabled !== true || typeof skill.path !== "string") continue;
    add("skill", skill.name, skill.shortDescription || skill.description, skill.path,
      { type: "skill", name: skill.name, path: skill.path });
  }
  return [...entries.values()];
}

async function codexCatalog(client, refresh) {
  const server = client.server || client.kernel.serverFor();
  const own = server !== client.server;
  try {
    if (own) await server.start();
    await client.kernel.verify(server, client.session.accountKey);
    const cwds = [client.cwd];
    const [plugins, skills] = await Promise.all([
      server.request("plugin/installed", { cwds }, 10000).catch(() => null),
      server.request("skills/list", { cwds, forceReload: refresh }, 10000).catch(() => null),
    ]);
    return { plugins, skills };
  } finally {
    if (own) server.stop();
  }
}

async function readComposerTools(pool, file, refresh = false) {
  const channel = pool.get(file);
  const valid = () => channel && !channel.dead && channel.client.running && channel.sessionFile === file && pool.get(file) === channel;
  if (!valid()) throw new Error("请重新打开会话");
  const client = channel.client;
  const [local, native] = await Promise.all([
    client.sendCommand({ type: "get_commands", refresh }, { timeoutMs: 10000 }),
    channel.backend === "codex" ? codexCatalog(client, refresh).catch(() => ({})) : {},
  ]);
  if (!valid()) throw new Error("电脑会话已切换，请重新选择");
  return composerEntries(local?.data?.commands, native.plugins, native.skills);
}

module.exports = { composerEntries, readComposerTools };
