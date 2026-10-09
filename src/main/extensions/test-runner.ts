import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const runner = require("./test-runner-core.js") as typeof import("./test-runner-core.js");
const { randomUUID } = require("node:crypto");

const TestRunParameters = Type.Object({
  command: Type.String({ description: "测试命令，在当前项目目录执行" }),
  ui: Type.Optional(Type.Boolean({ description: "是否启动隐藏的独立 PI Desktop Electron 实例并注入 CDP_PORT" })),
  modelsFile: Type.Optional(Type.String({ description: "项目内 models.json fixture 的相对路径；默认不读取用户模型配置" })),
  timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, description: "超时时间，单位秒" })),
  background: Type.Optional(Type.Boolean({ description: "立即返回 job id，在后台执行；默认等待测试结果" })),
}, { additionalProperties: false });

const JobParameters = Type.Object({ jobId: Type.String({ description: "test_run 返回的 job id" }) }, { additionalProperties: false });

function textResult(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}

function jobSummary(job: any) {
  return { jobId: job.id, status: job.status, result: job.result, error: job.error };
}

export default function testRunnerExtension(pi: ExtensionAPI) {
  const active = new Set<AbortController>();
  const jobs = new Map<string, any>();
  pi.on("session_shutdown", async () => {
    for (const controller of active) controller.abort();
    active.clear();
  });

  pi.registerTool({
    name: "test_run",
    ...require("./tool-policy.js").toolPolicy("test_run"),
    label: "静默测试",
    description:
      "Run a project test in an isolated background task. With ui=true, start a hidden " +
      "PI Desktop instance using a per-task userData directory and --remote-debugging-port=0, " +
      "read DevToolsActivePort from that userData directory, and pass its actual DevTools port through CDP_PORT. The task also isolates Pi sessions, " +
      "HOME, USERPROFILE, CODEX_HOME, TMP/TEMP, and test artifacts. It does not inherit private " +
      "API keys or the user's models.json. Tests that write fixed paths are not concurrency-safe " +
      "until they use PI_TEST_ROOT or PI_TEST_ARTIFACT_DIR.",
    promptSnippet: "Run tests silently with per-session process and data isolation",
    promptGuidelines: [
      "Use test_run for project tests instead of manually launching a visible Electron or CDP instance.",
      "For UI tests, test_run sets CDP_PORT from the task's DevToolsActivePort; do not use a fixed CDP port.",
      "Tests using fixed C:/tmp, /tmp, repository output, or shared fixture paths are not concurrency-safe; migrate them to PI_TEST_ROOT or PI_TEST_ARTIFACT_DIR first.",
      "Use background=true when the agent should continue while a test runs; use test_status to inspect it and test_cancel to cancel it.",
    ],
    parameters: TestRunParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const controller = new AbortController();
      let background = false;
      const onAbort = () => controller.abort();
      if (signal?.aborted) controller.abort();
      else signal?.addEventListener("abort", onAbort, { once: true });
      active.add(controller);
      try {
        const run = () => runner.runIsolatedTest({
          cwd: process.cwd(),
          command: params.command,
          ui: params.ui === true,
          modelsFile: params.modelsFile,
          timeoutMs: (params.timeoutSeconds || runner.DEFAULT_TIMEOUT_MS / 1000) * 1000,
          signal: controller.signal,
        });
        if (params.background) {
          background = true;
          const publish = () => ctx?.ui.setStatus("pi-desktop:test-jobs", JSON.stringify([...jobs.values()]
            .filter((job) => ["running", "cancelling"].includes(job.status))
            .map(({ id, status, command, startedAt }) => ({ jobId: id, status, command, startedAt }))));
          const job = { id: randomUUID(), status: "running", controller, command: params.command, startedAt: Date.now(), publish };
          jobs.set(job.id, job);
          publish();
          run().then((result) => {
            job.result = result;
            job.status = result.cancelled ? "cancelled" : result.timedOut || result.exitCode !== 0 ? "failed" : "passed";
          }).catch((error) => {
            job.error = error.message;
            job.status = controller.signal.aborted ? "cancelled" : "failed";
          }).finally(() => { active.delete(controller); publish(); });
          return textResult(`测试任务已启动：${job.id}`, jobSummary(job));
        }
        const result = await run();
        if (result.cancelled) return textResult("测试已取消", result);
        if (result.timedOut) throw new Error(`测试超时\n${result.output}\nArtifacts: ${result.artifactDir}`);
        if (result.exitCode !== 0) {
          throw new Error(`测试失败（exitCode=${result.exitCode ?? "null"}）\n${result.output}\nArtifacts: ${result.artifactDir}`);
        }
        return textResult(`测试通过（${result.durationMs} ms）\nArtifacts: ${result.artifactDir}\n${result.output}`, result);
      } finally {
        if (!background) active.delete(controller);
        signal?.removeEventListener("abort", onAbort);
      }
    },
  });

  pi.registerTool({
    name: "test_status",
    label: "测试状态",
    description: "Query a background test_run job.",
    parameters: JobParameters,
    async execute(_toolCallId, params) {
      const job = jobs.get(params.jobId);
      if (!job) throw new Error(`找不到测试任务：${params.jobId}`);
      return textResult(JSON.stringify(jobSummary(job)), jobSummary(job));
    },
  });

  pi.registerTool({
    name: "test_cancel",
    label: "取消测试",
    description: "Cancel a running background test_run job and clean up its process tree.",
    parameters: JobParameters,
    async execute(_toolCallId, params) {
      const job = jobs.get(params.jobId);
      if (!job) throw new Error(`找不到测试任务：${params.jobId}`);
      if (job.status === "running") {
        job.status = "cancelling";
        job.publish();
        job.controller.abort();
      }
      return textResult(JSON.stringify(jobSummary(job)), jobSummary(job));
    },
  });
}
