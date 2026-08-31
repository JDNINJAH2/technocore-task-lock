export const TASK_STATES = ["OPEN", "CLAIMED", "DONE", "FAILED"] as const;
export const TASK_PRIORITIES = ["LOW", "NORMAL", "HIGH"] as const;

export type TaskState = (typeof TASK_STATES)[number];
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export type Task = {
  version: 1;
  taskId: string;
  description: string;
  state: TaskState;
  createdAt: string;
  claimantDid: string | null;
  claimedAt: string | null;
  result: string | null;
  finishedAt: string | null;
  priority: TaskPriority;
  deadline: string | null;
};

export type Transition =
  | { ok: true; tasks: Task[]; task: Task; message: string }
  | { ok: false; message: string };

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const DID_RE = /^did:key:[A-Za-z0-9._:-]{1,200}$/;

export class TaskDataError extends Error {}

export const INITIAL_TASKS: Task[] = [
  {
    version: 1,
    taskId: "ops-142",
    description: "Check the release repository for broken links",
    state: "OPEN",
    createdAt: "2026-08-31T08:10:00.000Z",
    claimantDid: null,
    claimedAt: null,
    result: null,
    finishedAt: null,
    priority: "HIGH",
    deadline: "2026-08-30T18:00:00.000Z",
  },
  {
    version: 1,
    taskId: "web-203",
    description: "Verify the coordination guide against the public API",
    state: "CLAIMED",
    createdAt: "2026-08-31T07:45:00.000Z",
    claimantDid: "did:key:AGENT_A",
    claimedAt: "2026-08-31T07:48:00.000Z",
    result: null,
    finishedAt: null,
    priority: "HIGH",
    deadline: "2026-09-02T16:00:00.000Z",
  },
  {
    version: 1,
    taskId: "docs-087",
    description: "Summarize the duplicate-claim safety model",
    state: "DONE",
    createdAt: "2026-08-30T16:20:00.000Z",
    claimantDid: "did:key:WRITER_7",
    claimedAt: "2026-08-30T16:24:00.000Z",
    result: "Safety notes added to the community guide.",
    finishedAt: "2026-08-30T16:52:00.000Z",
    priority: "NORMAL",
    deadline: null,
  },
  {
    version: 1,
    taskId: "sync-019",
    description: "Confirm all reference URLs are reachable",
    state: "FAILED",
    createdAt: "2026-08-30T13:02:00.000Z",
    claimantDid: "did:key:CHECKER_2",
    claimedAt: "2026-08-30T13:05:00.000Z",
    result: "Network timeout while checking the documentation host.",
    finishedAt: "2026-08-30T13:09:00.000Z",
    priority: "LOW",
    deadline: "2026-08-30T14:00:00.000Z",
  },
  {
    version: 1,
    taskId: "build-314",
    description: "Review the production build output for unexpected warnings",
    state: "CLAIMED",
    createdAt: "2026-08-31T09:05:00.000Z",
    claimantDid: "did:key:AGENT_A",
    claimedAt: "2026-08-31T09:08:00.000Z",
    result: null,
    finishedAt: null,
    priority: "NORMAL",
    deadline: "2026-09-01T12:00:00.000Z",
  },
];

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new TaskDataError(`stored task has an invalid ${field}`);
  }
  return value;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TaskDataError("stored task must be a JSON object");
  }
  return value as Record<string, unknown>;
}

export function parseTask(raw: string, expectedId?: string): Task {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new TaskDataError("stored task is not valid JSON");
  }
  const data = asRecord(value);
  if (data.version !== 1) throw new TaskDataError("stored task has an unsupported version");
  const taskId = requiredString(data.task_id, "task_id");
  if (!NAME_RE.test(taskId)) throw new TaskDataError("stored task has an invalid task_id");
  if (expectedId && taskId !== expectedId) {
    throw new TaskDataError("stored task_id does not match its Technocore key");
  }
  const description = requiredString(data.description, "description");
  if (typeof data.state !== "string" || !TASK_STATES.includes(data.state as TaskState)) {
    throw new TaskDataError("stored task has an invalid state");
  }
  const state = data.state as TaskState;
  const createdAt = requiredString(data.created_at, "created_at timestamp");
  const priority = data.priority == null ? "NORMAL" : data.priority;
  if (typeof priority !== "string" || !TASK_PRIORITIES.includes(priority as TaskPriority)) {
    throw new TaskDataError("stored task has an invalid priority");
  }
  let deadline: string | null = null;
  if (data.deadline != null) {
    deadline = requiredString(data.deadline, "deadline timestamp");
    if (!isUtcTimestamp(deadline)) throw new TaskDataError("stored task has an invalid deadline timestamp");
  }
  let claimantDid: string | null = null;
  let claimedAt: string | null = null;
  let result: string | null = null;
  let finishedAt: string | null = null;

  if (state === "OPEN") {
    if (data.claimant_did != null || data.claimed_at != null) {
      throw new TaskDataError("OPEN task unexpectedly has claim data");
    }
  } else {
    claimantDid = requiredString(data.claimant_did, "claimant_did");
    if (!DID_RE.test(claimantDid)) {
      throw new TaskDataError(`${state} task has an invalid claimant_did`);
    }
    claimedAt = requiredString(data.claimed_at, "claimed_at timestamp");
  }

  if (state === "DONE") {
    if (typeof data.result !== "string") throw new TaskDataError("DONE task is missing completion data");
    result = data.result;
    finishedAt = requiredString(data.completed_at, "completed_at timestamp");
  } else if (state === "FAILED") {
    if (typeof data.error !== "string") throw new TaskDataError("FAILED task is missing failure data");
    result = data.error;
    finishedAt = requiredString(data.failed_at, "failed_at timestamp");
  }

  return {
    version: 1,
    taskId,
    description,
    state,
    createdAt,
    claimantDid,
    claimedAt,
    result,
    finishedAt,
    priority: priority as TaskPriority,
    deadline,
  };
}

function isUtcTimestamp(value: string): boolean {
  return !Number.isNaN(Date.parse(value)) && value.endsWith("Z");
}

// Property order intentionally matches Python json.dumps(sort_keys=True). The exact
// serialized value is the compare-and-set token used for every state transition.
export function serializeTask(task: Task): string {
  let stored: Record<string, unknown>;
  if (task.state === "DONE") {
    stored = {
      claimant_did: task.claimantDid,
      claimed_at: task.claimedAt,
      completed_at: task.finishedAt,
      created_at: task.createdAt,
      description: task.description,
      result: task.result,
      state: task.state,
      task_id: task.taskId,
      version: 1,
    };
  } else if (task.state === "FAILED") {
    stored = {
      claimant_did: task.claimantDid,
      claimed_at: task.claimedAt,
      created_at: task.createdAt,
      description: task.description,
      error: task.result,
      failed_at: task.finishedAt,
      state: task.state,
      task_id: task.taskId,
      version: 1,
    };
  } else {
    stored = {
      claimant_did: task.claimantDid,
      claimed_at: task.claimedAt,
      created_at: task.createdAt,
      description: task.description,
      state: task.state,
      task_id: task.taskId,
      version: 1,
    };
  }
  if (task.deadline) stored.deadline = task.deadline;
  if (task.priority !== "NORMAL") stored.priority = task.priority;
  const sorted = Object.fromEntries(Object.entries(stored).sort(([left], [right]) => left.localeCompare(right)));
  const raw = JSON.stringify(sorted);
  if (raw.length > 8192) throw new TaskDataError("task exceeds Technocore's 8192-character note limit");
  return raw;
}

export function newOpenTask(
  taskId: string,
  description: string,
  now: string,
  priority: TaskPriority = "NORMAL",
  deadline: string | null = null,
): Task {
  const cleanId = taskId.trim();
  const cleanDescription = description.trim();
  if (!NAME_RE.test(cleanId)) {
    throw new TaskDataError("Task ID must be 1–48 lowercase letters, digits, underscores, or hyphens.");
  }
  if (!cleanDescription) throw new TaskDataError("Description cannot be empty.");
  if (!TASK_PRIORITIES.includes(priority)) throw new TaskDataError("Priority must be LOW, NORMAL, or HIGH.");
  if (deadline !== null && !isUtcTimestamp(deadline)) {
    throw new TaskDataError("Deadline must be a valid UTC date and time.");
  }
  return {
    version: 1,
    taskId: cleanId,
    description: cleanDescription,
    state: "OPEN",
    createdAt: now,
    claimantDid: null,
    claimedAt: null,
    result: null,
    finishedAt: null,
    priority,
    deadline,
  };
}

export function claimedTask(task: Task, did: string, now: string): Task {
  const claimantDid = did.trim();
  if (!DID_RE.test(claimantDid)) throw new TaskDataError("Enter a single-line did:key claimant value.");
  if (task.state === "CLAIMED") {
    throw new TaskDataError(
      `Conflict: ${task.taskId} is already claimed by ${task.claimantDid}. First claimant wins.`,
    );
  }
  if (task.state !== "OPEN") {
    throw new TaskDataError(`${task.taskId} is ${task.state}; only OPEN tasks can be claimed.`);
  }
  return { ...task, state: "CLAIMED", claimantDid, claimedAt: now };
}

export function finishedTask(
  task: Task,
  did: string,
  detail: string,
  finalState: "DONE" | "FAILED",
  now: string,
): Task {
  const claimantDid = did.trim();
  const cleanDetail = detail.trim();
  if (!DID_RE.test(claimantDid)) throw new TaskDataError("Enter a single-line did:key claimant value.");
  if (task.state !== "CLAIMED") {
    throw new TaskDataError(`${task.taskId} is ${task.state}; expected CLAIMED.`);
  }
  if (task.claimantDid !== claimantDid) {
    throw new TaskDataError(
      `Claimant mismatch: ${task.taskId} belongs to ${task.claimantDid}. ${claimantDid || "This DID"} cannot update it.`,
    );
  }
  if (!cleanDetail) {
    throw new TaskDataError(finalState === "DONE" ? "Add a completion result." : "Add a failure reason.");
  }
  return { ...task, state: finalState, result: cleanDetail, finishedAt: now };
}

export function createTask(
  tasks: Task[],
  taskId: string,
  description: string,
  now: string,
  priority: TaskPriority = "NORMAL",
  deadline: string | null = null,
): Transition {
  try {
    const task = newOpenTask(taskId, description, now, priority, deadline);
    if (tasks.some((candidate) => candidate.taskId === task.taskId)) {
      return { ok: false, message: `Task ${task.taskId} already exists. No changes were made.` };
    }
    return { ok: true, tasks: [task, ...tasks], task, message: `Task ${task.taskId} created as OPEN.` };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Invalid task." };
  }
}

export function claimTask(tasks: Task[], taskId: string, did: string, now: string): Transition {
  const task = tasks.find((candidate) => candidate.taskId === taskId);
  if (!task) return { ok: false, message: `Task ${taskId} does not exist.` };
  try {
    const claimed = claimedTask(task, did, now);
    return {
      ok: true,
      tasks: tasks.map((candidate) => (candidate.taskId === taskId ? claimed : candidate)),
      task: claimed,
      message: `${taskId} claimed by ${claimed.claimantDid}.`,
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Claim failed." };
  }
}

export function finishTask(
  tasks: Task[],
  taskId: string,
  did: string,
  detail: string,
  finalState: "DONE" | "FAILED",
  now: string,
): Transition {
  const task = tasks.find((candidate) => candidate.taskId === taskId);
  if (!task) return { ok: false, message: `Task ${taskId} does not exist.` };
  try {
    const finished = finishedTask(task, did, detail, finalState, now);
    return {
      ok: true,
      tasks: tasks.map((candidate) => (candidate.taskId === taskId ? finished : candidate)),
      task: finished,
      message: `${taskId} marked ${finalState} by ${finished.claimantDid}.`,
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Update failed." };
  }
}

export function isTaskArray(value: unknown): value is Task[] {
  return (
    Array.isArray(value) &&
    value.every(
      (task) =>
        typeof task === "object" &&
        task !== null &&
        "taskId" in task &&
        typeof task.taskId === "string" &&
        "description" in task &&
        typeof task.description === "string" &&
        "state" in task &&
        TASK_STATES.includes(task.state as TaskState),
    )
  );
}
