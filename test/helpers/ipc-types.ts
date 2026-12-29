// Compiled by tools/ipc-contract.js, never executed.
import type { PiDesktop } from "../../src/shared/pi-desktop";

declare const api: PiDesktop;
const cwd = "project";
const file = "session.jsonl";

async function checkDesktopContract() {
  const memory = await api.memoryRequest({ action: "search", query: "orders", cwd, sessionFile: file });
  if (memory.ok) memory.items?.map(item => item.title.toLowerCase());
  const tasks = await api.agentRequest({ type: "agents_list", file });
  if (tasks.ok) tasks.tasks?.map(task => task.kernel);
  const workers = await api.piWorkerModels(true);
  if (workers.ok) workers.models.map(model => model.provider);
  await api.command({ type: "set_acp_mode", mode: "plan", __sessionFile: file });
  await api.command({ type: "set_codex_permission", mode: "read-only", sessionId: "current", __sessionFile: file });
  await api.checkpoint({ action: "restore", selection: ["one.ts"], id: "change", sessionFile: file });
  await api.remoteControlKeepAwake(true);
  await api.projectFiles({ action: "replace", root: cwd, query: "old", replacement: "new",
    files: [{ file: "one.ts", revision: "r1" }] });
  // @ts-expect-error A remote toggle must be boolean.
  await api.remoteControlSetMute("false");
  // @ts-expect-error One kernel must not receive a mode defined for another.
  await api.command({ type: "set_acp_mode", mode: "danger-full-access", __sessionFile: file });
  // @ts-expect-error Never replace a file without specifying its read revision.
  await api.projectFiles({ action: "replace", root: cwd, query: "old", replacement: "", files: [{ file: "one.ts" }] });
  // @ts-expect-error A stale delete cannot omit its revision.
  await api.memoryRequest({ action: "delete", id: "old", cwd });
  // @ts-expect-error Restores must identify the selected paths.
  await api.checkpoint({ action: "restore", sessionFile: file, id: "all" });
}
export type DesktopContractChecks = typeof checkDesktopContract;
