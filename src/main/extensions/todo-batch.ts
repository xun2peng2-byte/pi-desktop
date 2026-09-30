import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

const todoCore = require("./todo-batch-core.js") as typeof import("./todo-batch-core.js");

const StatusSchema = StringEnum(["pending", "in_progress", "completed", "deleted"] as const);
const MutationActionSchema = StringEnum(["create", "update", "delete", "clear"] as const);

const mutationFields = {
  id: Type.Optional(Type.Integer({ minimum: 1, description: "Task id for update or delete" })),
  subject: Type.Optional(Type.String({ description: "Task subject for create or update" })),
  description: Type.Optional(Type.String({ description: "Long-form task description" })),
  status: Type.Optional(StatusSchema),
  activeForm: Type.Optional(Type.String({ description: "Present-continuous label while in_progress" })),
  blockedBy: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { description: "Initial dependency ids for create only" })),
  addBlockedBy: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { description: "Dependency ids to add on update" })),
  removeBlockedBy: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { description: "Dependency ids to remove on update" })),
  owner: Type.Optional(Type.String()),
  metadata: Type.Optional(Type.Record(Type.String(), Type.Any())),
};

const BatchOperationSchema = Type.Object({
  action: MutationActionSchema,
  ...mutationFields,
}, { additionalProperties: false });

const TodoParameters = Type.Object({
  action: StringEnum(["create", "update", "list", "get", "delete", "clear", "batch"] as const),
  ...mutationFields,
  includeDeleted: Type.Optional(Type.Boolean({ description: "Include tombstoned tasks for action=list" })),
  operations: Type.Optional(Type.Array(BatchOperationSchema, {
    minItems: 1,
    maxItems: 100,
    description: "Ordered atomic mutations for action=batch. Any failure rolls back the entire batch.",
  })),
}, { additionalProperties: false });

export default function todoBatchExtension(pi: ExtensionAPI) {
  let state = todoCore.initialState();

  const replay = (ctx: any) => {
    state = todoCore.replayState(ctx.sessionManager.getBranch());
  };

  pi.on("session_start", async (_event, ctx) => replay(ctx));
  pi.on("session_compact", async (_event, ctx) => replay(ctx));
  pi.on("session_tree", async (_event, ctx) => replay(ctx));
  pi.on("session_shutdown", async () => {
    state = todoCore.initialState();
  });

  pi.registerTool({
    name: "todo_batch",
    ...require("./tool-policy.js").toolPolicy("todo_batch"),
    label: "Task Batch",
    description:
      "Manage the session task list. Use action=batch with operations for multiple known mutations; " +
      "the batch is atomic, runs in order, and can mix clear/create/update/delete. " +
      "A create operation may set its initial status so setup does not require a second call.",
    promptSnippet: "Manage session tasks; batch multiple task mutations atomically in one call",
    promptGuidelines: [
      "Use todo_batch action=batch whenever two or more task mutations are known at the same time; do not emit a sequence of single todo_batch calls.",
      "For a new user request, use one todo_batch batch to clear stale tasks, create the new task set, and set the initial in_progress task when those changes are all known.",
      "Todo batch operations execute in array order and are atomic: one invalid operation rolls back the entire batch.",
      "Task dependencies must reference existing non-deleted tasks; use blockedBy on create and addBlockedBy/removeBlockedBy on update. Self-dependencies and cycles are rejected.",
      "Todo batch create supports an initial status and activeForm; use them instead of a follow-up update whose only purpose is to start the new task.",
      "Keep exactly one task in_progress while work is active, and update task state promptly at meaningful work boundaries.",
    ],
    parameters: TodoParameters,

    async execute(_toolCallId, params: any, signal) {
      if (signal?.aborted) {
        const error = "operation cancelled";
        return {
          content: [{ type: "text" as const, text: `Error: ${error}` }],
          details: todoCore.detailsFor(state, params, error),
        };
      }

      const result = todoCore.applyTodoRequest(state, params);
      if (!result.error) state = result.state;
      return {
        content: [{ type: "text" as const, text: result.text }],
        details: todoCore.detailsFor(state, params, result.error),
      };
    },
  });
}
