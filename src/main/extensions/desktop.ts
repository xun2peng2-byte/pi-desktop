import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import compaction from "./codex-remote-compaction.ts";
import todo from "./todo-batch.ts";
import desktopTools from "./desktop-tools.ts";
import browser from "./browser-tools.ts";
import image from "./image-tools.ts";
import artifact from "./artifact-tools.ts";
import genui from "./genui-state.ts";
import plan from "./plan-mode.ts";
import memory from "./memory-tools.ts";
import patch from "./apply-patch.ts";
import ssh from "./ssh-tools.ts";
import database from "./database-tools.ts";
import vision from "./vision-tools.ts";
import testRunner from "./test-runner.ts";
import meter from "./context-meter.ts";
import integration from "./desktop-integration.ts";

// Pi 在切换会话时会重新发现每个入口。内置工具按原顺序注册，共用一个入口，
// 账号提供商仍供独立的侧聊使用。用户自行安装的扩展继续由 Pi 加载。
const extensions = [
  compaction, todo, desktopTools, browser, image, artifact, genui, plan,
  memory, patch, ssh, database, vision, testRunner, meter, integration,
];

export default async function desktop(pi: ExtensionAPI) {
  for (const register of extensions) await register(pi);
}
