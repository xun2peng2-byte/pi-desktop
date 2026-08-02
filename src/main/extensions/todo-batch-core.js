"use strict";

const VALID_STATUSES = new Set(["pending", "in_progress", "completed", "deleted"]);
const VALID_TRANSITIONS = {
  pending: new Set(["in_progress", "completed", "deleted"]),
  in_progress: new Set(["pending", "completed", "deleted"]),
  completed: new Set(["deleted"]),
  deleted: new Set(),
};
const MUTATION_ACTIONS = new Set(["create", "update", "delete", "clear"]);

function initialState() {
  return { tasks: [], nextId: 1 };
}

function cloneJson(value) {
  if (value == null) return value;
  return JSON.parse(JSON.stringify(value));
}

function cloneTask(task) {
  return {
    id: task.id,
    subject: task.subject,
    description: task.description,
    status: VALID_STATUSES.has(task.status) ? task.status : "pending",
    activeForm: task.activeForm,
    blockedBy: Array.isArray(task.blockedBy) ? [...task.blockedBy] : undefined,
    owner: task.owner,
    metadata: task.metadata == null ? undefined : cloneJson(task.metadata),
  };
}

function cloneState(state) {
  return {
    tasks: Array.isArray(state && state.tasks) ? state.tasks.map(cloneTask) : [],
    nextId: Number.isInteger(state && state.nextId) && state.nextId > 0 ? state.nextId : 1,
  };
}

function isTransitionValid(from, to) {
  return from === to || !!(VALID_TRANSITIONS[from] && VALID_TRANSITIONS[from].has(to));
}

function normalizeDependencyIds(value, field) {
  if (value === undefined) return { ids: [] };
  if (!Array.isArray(value)) return { error: `${field} must be an array` };
  const ids = [];
  const seen = new Set();
  for (const id of value) {
    if (!Number.isInteger(id) || id < 1) return { error: `${field}: task ids must be positive integers` };
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return { ids };
}

function validateDependencies(state, ids, field, taskId) {
  for (const id of ids) {
    if (id === taskId) return `cannot block #${taskId} on itself`;
    const dependency = state.tasks.find((task) => task.id === id);
    if (!dependency) return `${field}: #${id} not found`;
    if (dependency.status === "deleted") return `${field}: #${id} is deleted`;
  }
  return null;
}

function dependencyGraphHasCycle(tasks, replacementId, replacementDependencies) {
  const edges = new Map();
  for (const task of tasks) {
    edges.set(task.id, task.id === replacementId ? [...replacementDependencies] : [...(task.blockedBy || [])]);
  }
  const visiting = new Set();
  const visited = new Set();
  const visit = (id) => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const dependency of edges.get(id) || []) {
      if (visit(dependency)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  for (const id of edges.keys()) {
    if (visit(id)) return true;
  }
  return false;
}

function normalizeSnapshot(details) {
  if (!details || typeof details !== "object" || !Number.isInteger(details.nextId)) return null;
  if (Array.isArray(details.tasks)) return cloneState(details);
  if (!Array.isArray(details.todos)) return null;
  return {
    tasks: details.todos
      .filter((item) => item && Number.isInteger(item.id))
      .map((item) => ({
        id: item.id,
        subject: typeof item.text === "string" ? item.text : "",
        status: item.done ? "completed" : "pending",
      })),
    nextId: details.nextId,
  };
}

function blockersFor(task, state) {
  if (!Array.isArray(task.blockedBy)) return [];
  return task.blockedBy.filter((id) => {
    const blocker = state.tasks.find((candidate) => candidate.id === id);
    return blocker && blocker.status !== "completed" && blocker.status !== "deleted";
  });
}

function taskLine(task, state) {
  const blockers = blockersFor(task, state);
  const active = task.status === "in_progress" && task.activeForm ? ` - ${task.activeForm}` : "";
  const blocked = blockers.length ? ` [blocked by ${blockers.map((id) => `#${id}`).join(", ")}]` : "";
  const owner = task.owner ? ` @${task.owner}` : "";
  return `[${task.status}] #${task.id} ${task.subject}${owner}${active}${blocked}`;
}

function taskDetailsText(task, state) {
  const lines = [taskLine(task, state)];
  if (task.description) lines.push(`description: ${task.description}`);
  if (task.blockedBy && task.blockedBy.length) lines.push(`blockedBy: ${task.blockedBy.map((id) => `#${id}`).join(", ")}`);
  const blocks = state.tasks.filter((candidate) => candidate.status !== "deleted" && (candidate.blockedBy || []).includes(task.id));
  if (blocks.length) lines.push(`blocks: ${blocks.map((candidate) => `#${candidate.id}`).join(", ")}`);
  if (task.metadata && Object.keys(task.metadata).length) lines.push(`metadata: ${JSON.stringify(task.metadata)}`);
  return lines.join("\n");
}

function errorResult(state, error) {
  return { state, text: `Error: ${error}`, error, changed: false };
}

function applyCreate(state, params) {
  if (typeof params.subject !== "string" || !params.subject.trim()) return errorResult(state, "subject is required");
  if (params.addBlockedBy !== undefined || params.removeBlockedBy !== undefined) {
    return errorResult(state, "addBlockedBy/removeBlockedBy are update-only; use blockedBy for create");
  }
  const status = params.status == null ? "pending" : params.status;
  if (!VALID_STATUSES.has(status) || status === "deleted") return errorResult(state, `invalid initial status: ${status}`);
  if (params.description !== undefined && typeof params.description !== "string") return errorResult(state, "description must be a string");
  const dependencies = normalizeDependencyIds(params.blockedBy, "blockedBy");
  if (dependencies.error) return errorResult(state, dependencies.error);
  const dependencyError = validateDependencies(state, dependencies.ids, "blockedBy", state.nextId);
  if (dependencyError) return errorResult(state, dependencyError);

  const task = {
    id: state.nextId,
    subject: params.subject.trim(),
    description: typeof params.description === "string" && params.description ? params.description : undefined,
    status,
    activeForm: typeof params.activeForm === "string" ? params.activeForm : undefined,
    blockedBy: dependencies.ids.length ? dependencies.ids : undefined,
    owner: typeof params.owner === "string" ? params.owner : undefined,
    metadata: params.metadata && typeof params.metadata === "object" && !Array.isArray(params.metadata) ? cloneJson(params.metadata) : undefined,
  };
  const next = cloneState(state);
  next.tasks.push(task);
  next.nextId++;
  return { state: next, text: `Created #${task.id}: ${task.subject} (${task.status})`, changed: true, createdId: task.id };
}

function applyUpdate(state, params) {
  if (!Number.isInteger(params.id)) return errorResult(state, "id is required");
  const index = state.tasks.findIndex((task) => task.id === params.id);
  if (index < 0) return errorResult(state, `#${params.id} not found`);
  if (params.blockedBy !== undefined) return errorResult(state, "blockedBy is create-only; use addBlockedBy/removeBlockedBy for updates");
  if (params.status != null && !VALID_STATUSES.has(params.status)) return errorResult(state, `invalid status: ${params.status}`);

  const hasMutation =
    params.subject !== undefined ||
    params.description !== undefined ||
    params.status !== undefined ||
    params.activeForm !== undefined ||
    params.owner !== undefined ||
    params.metadata !== undefined ||
    (Array.isArray(params.addBlockedBy) && params.addBlockedBy.length > 0) ||
    (Array.isArray(params.removeBlockedBy) && params.removeBlockedBy.length > 0);
  if (!hasMutation) return errorResult(state, "update requires at least one mutable field");

  const current = state.tasks[index];
  if (params.status !== undefined && !isTransitionValid(current.status, params.status)) {
    return errorResult(state, `illegal transition ${current.status} -> ${params.status}`);
  }
  if (params.subject !== undefined && typeof params.subject !== "string") return errorResult(state, "subject must be a string");
  if (params.description !== undefined && typeof params.description !== "string") return errorResult(state, "description must be a string");
  if (params.activeForm !== undefined && typeof params.activeForm !== "string") return errorResult(state, "activeForm must be a string");
  if (params.owner !== undefined && typeof params.owner !== "string") return errorResult(state, "owner must be a string");
  if (params.metadata !== undefined && (!params.metadata || typeof params.metadata !== "object" || Array.isArray(params.metadata))) {
    return errorResult(state, "metadata must be an object");
  }

  const additions = normalizeDependencyIds(params.addBlockedBy, "addBlockedBy");
  if (additions.error) return errorResult(state, additions.error);
  const removals = normalizeDependencyIds(params.removeBlockedBy, "removeBlockedBy");
  if (removals.error) return errorResult(state, removals.error);
  const dependencyError = validateDependencies(state, additions.ids, "addBlockedBy", current.id);
  if (dependencyError) return errorResult(state, dependencyError);

  const removed = new Set(removals.ids);
  const newBlockedBy = (current.blockedBy || []).filter((id) => !removed.has(id));
  for (const id of additions.ids) {
    if (!newBlockedBy.includes(id)) newBlockedBy.push(id);
  }
  if (additions.ids.length && dependencyGraphHasCycle(state.tasks, current.id, newBlockedBy)) {
    return errorResult(state, "addBlockedBy would create a cycle in the blockedBy graph");
  }

  const next = cloneState(state);
  const before = next.tasks[index];
  const task = { ...before };
  if (params.subject !== undefined) task.subject = params.subject;
  if (params.description !== undefined) task.description = params.description;
  if (params.status !== undefined) task.status = params.status;
  if (params.activeForm !== undefined) task.activeForm = params.activeForm;
  if (params.owner !== undefined) task.owner = params.owner;
  if (newBlockedBy.length) task.blockedBy = newBlockedBy;
  else delete task.blockedBy;
  if (params.metadata !== undefined) {
    const metadata = { ...(task.metadata || {}) };
    for (const [key, value] of Object.entries(params.metadata)) {
      if (value === null) delete metadata[key];
      else metadata[key] = cloneJson(value);
    }
    if (Object.keys(metadata).length) task.metadata = metadata;
    else delete task.metadata;
  }
  next.tasks[index] = task;
  const transition = before.status === task.status ? task.status : `${before.status} -> ${task.status}`;
  return { state: next, text: `Updated #${task.id} (${transition})`, changed: true };
}

function applyDelete(state, params) {
  if (!Number.isInteger(params.id)) return errorResult(state, "id is required");
  const index = state.tasks.findIndex((task) => task.id === params.id);
  if (index < 0 || state.tasks[index].status === "deleted") return errorResult(state, `#${params.id} not found`);
  const next = cloneState(state);
  next.tasks[index] = { ...next.tasks[index], status: "deleted" };
  return { state: next, text: `Deleted #${params.id}`, changed: true };
}

function applyClear(state) {
  const count = state.tasks.length;
  return { state: initialState(), text: `Cleared ${count} task${count === 1 ? "" : "s"}`, changed: count > 0 };
}

function applyList(state, params) {
  const tasks = state.tasks.filter((task) => (params.includeDeleted === true || task.status !== "deleted") && (!params.status || task.status === params.status));
  return {
    state,
    text: tasks.length ? tasks.map((task) => taskLine(task, state)).join("\n") : "No tasks",
    changed: false,
  };
}

function applyGet(state, params) {
  if (!Number.isInteger(params.id)) return errorResult(state, "id is required");
  const task = state.tasks.find((candidate) => candidate.id === params.id);
  if (!task) return errorResult(state, `#${params.id} not found`);
  return { state, text: taskDetailsText(task, state), changed: false };
}

function applySingle(state, params) {
  switch (params && params.action) {
    case "create": return applyCreate(state, params);
    case "update": return applyUpdate(state, params);
    case "delete": return applyDelete(state, params);
    case "clear": return applyClear(state);
    case "list": return applyList(state, params);
    case "get": return applyGet(state, params);
    default: return errorResult(state, `unknown action: ${(params && params.action) || "(missing)"}`);
  }
}

function applyBatch(state, params) {
  const operations = params && params.operations;
  if (!Array.isArray(operations) || operations.length === 0) return errorResult(state, "operations must contain at least one mutation");
  let draft = cloneState(state);
  const lines = [];
  const createdIds = [];
  for (let index = 0; index < operations.length; index++) {
    const operation = operations[index] || {};
    if (!MUTATION_ACTIONS.has(operation.action)) {
      return errorResult(state, `batch operation ${index + 1}: unsupported action ${operation.action || "(missing)"}`);
    }
    const result = applySingle(draft, operation);
    if (result.error) return errorResult(state, `batch operation ${index + 1} (${operation.action}): ${result.error}; no changes applied`);
    draft = result.state;
    lines.push(`${index + 1}. ${result.text}`);
    if (result.createdId != null) createdIds.push(result.createdId);
  }
  return {
    state: draft,
    text: `Applied ${operations.length} task operations\n${lines.join("\n")}`,
    changed: true,
    createdIds,
  };
}

function applyTodoRequest(state, params) {
  const current = cloneState(state || initialState());
  return params && params.action === "batch" ? applyBatch(current, params) : applySingle(current, params || {});
}

function replayState(entries) {
  let state = initialState();
  for (const entry of entries || []) {
    if (!entry || entry.type !== "message" || !entry.message || entry.message.role !== "toolResult") continue;
    if (entry.message.toolName !== "todo" && entry.message.toolName !== "todo_batch") continue;
    const snapshot = normalizeSnapshot(entry.message.details);
    if (snapshot) state = snapshot;
  }
  return state;
}

function detailsFor(state, params, error) {
  return {
    action: params.action,
    params: cloneJson(params),
    tasks: cloneState(state).tasks,
    nextId: state.nextId,
    ...(error ? { error } : {}),
  };
}

module.exports = {
  VALID_STATUSES,
  MUTATION_ACTIONS,
  initialState,
  cloneState,
  normalizeSnapshot,
  applyTodoRequest,
  replayState,
  detailsFor,
};
