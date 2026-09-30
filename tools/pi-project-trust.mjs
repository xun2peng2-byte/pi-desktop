import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [entry, agentDir, cwd, operation, decisionText] = process.argv.slice(2);
const { ProjectTrustStore, hasTrustRequiringProjectResources } = await import(pathToFileURL(entry));
const store = new ProjectTrustStore(agentDir);
if (operation === "set") {
  const decision = JSON.parse(decisionText);
  if (decision !== null && typeof decision !== "boolean") throw new Error("信任决定无效");
  store.set(cwd, decision);
} else if (operation !== "inspect") throw new Error("信任操作无效");
let settings = {};
try { settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")); }
catch (error) { if (error.code !== "ENOENT") throw error; }
const decision = store.get(cwd);
console.log(JSON.stringify({ decision, required: hasTrustRequiringProjectResources(cwd),
  trusted: decision === true || (decision == null && settings.defaultProjectTrust === "always") }));
