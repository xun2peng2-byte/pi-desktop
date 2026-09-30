import { resolve as resolvePath } from "node:path";
import { createRequire } from "node:module";
import { Type } from "typebox";
import type { ExtensionAPI } from "../../../vendor/pi/dist/index.js";

const require = createRequire(import.meta.url);
const core = require("./apply-patch-core.js") as {
  MAX_PATCH_BYTES: number;
  parsePatch(patch: string): { hunks: Array<{ path: string; movePath?: string | null }> };
  collectPatchPaths(parsed: unknown, cwd: string): string[];
  applyParsedPatch(
    parsed: unknown,
    cwd: string,
    options: { signal?: AbortSignal },
  ): Promise<{
    content: Array<{ type: "text"; text: string }>;
    details: Record<string, unknown>;
  }>;
};

const applyPatchSchema = Type.Object(
  {
    patch: Type.String({
      minLength: 1,
      maxLength: core.MAX_PATCH_BYTES,
      description: "A complete Codex-format patch from *** Begin Patch through *** End Patch",
    }),
  },
  { additionalProperties: false },
);

type MutationQueue = <T>(filePath: string, operation: () => Promise<T>) => Promise<T>;
const fallbackQueues = new Map<string, Promise<void>>();

const fallbackMutationQueue: MutationQueue = async (filePath, operation) => {
  const resolved = resolvePath(filePath);
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const previous = fallbackQueues.get(key) || Promise.resolve();
  let release = () => {};
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  fallbackQueues.set(key, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (fallbackQueues.get(key) === tail) fallbackQueues.delete(key);
  }
};

// Incremental desktop updates preserve the installed vendor directory. Probe the
// shared queue at runtime so installations with an older Pi still load safely.
const mutationQueuePromise: Promise<MutationQueue> = import(
  "../../../vendor/pi/dist/core/tools/file-mutation-queue.js"
).then(
  (module) => typeof module.withFileMutationQueue === "function"
    ? module.withFileMutationQueue as MutationQueue
    : fallbackMutationQueue,
  () => fallbackMutationQueue,
);

async function withMutationQueues<T>(paths: string[], index: number, operation: () => Promise<T>): Promise<T> {
  if (index >= paths.length) return operation();
  const withFileMutationQueue = await mutationQueuePromise;
  return withFileMutationQueue(paths[index], () => withMutationQueues(paths, index + 1, operation));
}

export default function applyPatchExtension(pi: ExtensionAPI) {
  pi.registerTool({
    name: "apply_patch",
    ...require("./tool-policy.js").toolPolicy("apply_patch"),
    label: "apply_patch",
    description:
      "Apply one Codex-format patch to one or more files. Supports *** Add File, *** Update File, " +
      "*** Delete File, *** Move to, multiple @@ chunks, and *** End of File. Paths must be relative " +
      "to the current project. The complete patch is validated before a transactional, rollback-capable commit.",
    promptSnippet: "Apply transactional multi-file patches",
    promptGuidelines: [
      "Use apply_patch for manual code edits; prefer one patch for closely related changes across files.",
      "Patch paths must be relative to the current project and may not contain '..' or traverse symbolic links.",
      "Every patch must start with '*** Begin Patch' and end with '*** End Patch'.",
    ],
    parameters: applyPatchSchema,
    async execute(_toolCallId, { patch }, signal, onUpdate, ctx) {
      const parsed = core.parsePatch(patch);
      const paths = core.collectPatchPaths(parsed, ctx.cwd);
      onUpdate?.({
        content: [{ type: "text", text: `Preparing patch for ${paths.length} file${paths.length === 1 ? "" : "s"}...` }],
        details: { phase: "preparing", fileCount: paths.length },
      });
      return withMutationQueues(paths, 0, () => core.applyParsedPatch(parsed, ctx.cwd, { signal }));
    },
  });
}
