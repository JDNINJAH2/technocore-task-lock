import {
  DID_RE,
  NAME_RE,
  Task,
  TaskDataError,
  TaskPriority,
  claimedTask,
  finishedTask,
  newOpenTask,
  parseTask,
  serializeTask,
} from "@/lib/task-model";

export type StoreFaultCode =
  | "BAD_REQUEST"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "UNAVAILABLE"
  | "REMOTE_ERROR";

export class StoreFault extends Error {
  constructor(
    public code: StoreFaultCode,
    message: string,
    public status: number,
    public technicalDetail?: string,
    public currentRaw?: string,
    public retryAfter?: string,
  ) {
    super(message);
  }
}

export class TaskServiceError extends Error {
  constructor(
    public code: StoreFaultCode | "INVALID_TASK" | "MALFORMED_TASK",
    message: string,
    public status: number,
    public technicalDetail?: string,
  ) {
    super(message);
  }
}

export interface ConditionalTaskStore {
  get(key: string): Promise<string | null>;
  listKeys(): Promise<string[]>;
  put(
    key: string,
    value: string,
    condition: { ifAbsent: true } | { expected: string },
  ): Promise<void>;
}

export type TaskList = { tasks: Task[]; warnings: string[] };

function validateTaskId(taskId: string): string {
  const clean = taskId.trim();
  if (!NAME_RE.test(clean)) {
    throw new TaskServiceError(
      "INVALID_TASK",
      "Task ID must be 1–48 lowercase letters, digits, underscores, or hyphens.",
      400,
    );
  }
  return clean;
}

function asServiceError(error: unknown): never {
  if (error instanceof TaskServiceError) throw error;
  if (error instanceof StoreFault) {
    throw new TaskServiceError(error.code, error.message, error.status, error.technicalDetail);
  }
  if (error instanceof TaskDataError) {
    throw new TaskServiceError("INVALID_TASK", error.message, 400);
  }
  throw error;
}

function conflictMessage(taskId: string, raw?: string): string {
  if (raw) {
    try {
      const current = parseTask(raw, taskId);
      if (current.state === "CLAIMED") {
        return `Conflict: ${taskId} is already claimed by ${current.claimantDid}. First claimant wins.`;
      }
      return `Conflict: ${taskId} changed to ${current.state} before this update. No data was overwritten.`;
    } catch {
      return `Conflict: ${taskId} changed before this update. The current remote value was preserved.`;
    }
  }
  return `Conflict: ${taskId} changed before this update. The current remote value was preserved.`;
}

export class TaskService {
  constructor(
    private store: ConditionalTaskStore,
    private clock: () => string = () => new Date().toISOString(),
  ) {}

  async list(): Promise<TaskList> {
    try {
      const keys = await this.store.listKeys();
      const tasks: Task[] = [];
      const warnings: string[] = [];
      for (const key of keys) {
        if (!NAME_RE.test(key)) {
          warnings.push(`Skipped invalid Technocore key ${key}.`);
          continue;
        }
        const raw = await this.store.get(key);
        if (raw === null) continue;
        try {
          tasks.push(parseTask(raw, key));
        } catch (error) {
          warnings.push(
            `Skipped malformed task ${key}: ${error instanceof Error ? error.message : "invalid data"}.`,
          );
        }
      }
      tasks.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      return { tasks, warnings };
    } catch (error) {
      return asServiceError(error);
    }
  }

  async show(taskId: string): Promise<Task> {
    const cleanId = validateTaskId(taskId);
    try {
      const raw = await this.store.get(cleanId);
      if (raw === null) {
        throw new TaskServiceError("NOT_FOUND", `Task ${cleanId} does not exist.`, 404);
      }
      try {
        return parseTask(raw, cleanId);
      } catch (error) {
        throw new TaskServiceError(
          "MALFORMED_TASK",
          `Task ${cleanId} contains malformed remote data and was not used.`,
          422,
          error instanceof Error ? error.message : undefined,
        );
      }
    } catch (error) {
      return asServiceError(error);
    }
  }

  async create(
    taskId: string,
    description: string,
    priority: TaskPriority = "NORMAL",
    deadline: string | null = null,
  ): Promise<Task> {
    let task: Task;
    try {
      task = newOpenTask(taskId, description, this.clock(), priority, deadline);
    } catch (error) {
      return asServiceError(error);
    }
    try {
      await this.store.put(task.taskId, serializeTask(task), { ifAbsent: true });
      return task;
    } catch (error) {
      if (error instanceof StoreFault && error.code === "CONFLICT") {
        throw new TaskServiceError(
          "CONFLICT",
          `Task ${task.taskId} already exists. The existing task was preserved.`,
          409,
          error.technicalDetail,
        );
      }
      return asServiceError(error);
    }
  }

  async claim(taskId: string, claimantDid: string): Promise<Task> {
    const cleanId = validateTaskId(taskId);
    let raw: string;
    let task: Task;
    try {
      const current = await this.store.get(cleanId);
      if (current === null) throw new TaskServiceError("NOT_FOUND", `Task ${cleanId} does not exist.`, 404);
      raw = current;
      task = parseTask(raw, cleanId);
    } catch (error) {
      if (error instanceof TaskDataError) {
        throw new TaskServiceError("MALFORMED_TASK", `Task ${cleanId} contains malformed remote data and was not used.`, 422, error.message);
      }
      return asServiceError(error);
    }
    if (task.state === "CLAIMED") {
      throw new TaskServiceError(
        "CONFLICT",
        `Conflict: ${cleanId} is already claimed by ${task.claimantDid}. First claimant wins.`,
        409,
      );
    }
    let next: Task;
    try {
      next = claimedTask(task, claimantDid, this.clock());
    } catch (error) {
      return asServiceError(error);
    }
    try {
      await this.store.put(cleanId, serializeTask(next), { expected: raw });
      return next;
    } catch (error) {
      if (error instanceof StoreFault && error.code === "CONFLICT") {
        throw new TaskServiceError("CONFLICT", conflictMessage(cleanId, error.currentRaw), 409, error.technicalDetail);
      }
      return asServiceError(error);
    }
  }

  async finish(
    taskId: string,
    claimantDid: string,
    detail: string,
    finalState: "DONE" | "FAILED",
  ): Promise<Task> {
    const cleanId = validateTaskId(taskId);
    let raw: string;
    let task: Task;
    try {
      const current = await this.store.get(cleanId);
      if (current === null) throw new TaskServiceError("NOT_FOUND", `Task ${cleanId} does not exist.`, 404);
      raw = current;
      task = parseTask(raw, cleanId);
    } catch (error) {
      if (error instanceof TaskDataError) {
        throw new TaskServiceError("MALFORMED_TASK", `Task ${cleanId} contains malformed remote data and was not used.`, 422, error.message);
      }
      return asServiceError(error);
    }
    if (task.state !== "CLAIMED") {
      throw new TaskServiceError("CONFLICT", `${cleanId} is ${task.state}; expected CLAIMED.`, 409);
    }
    if (!DID_RE.test(claimantDid.trim())) {
      throw new TaskServiceError("INVALID_TASK", "Enter a single-line did:key claimant value.", 400);
    }
    if (task.claimantDid !== claimantDid.trim()) {
      throw new TaskServiceError(
        "CONFLICT",
        `Claimant mismatch: ${cleanId} belongs to ${task.claimantDid}. ${claimantDid.trim() || "This DID"} cannot update it.`,
        409,
      );
    }
    let next: Task;
    try {
      next = finishedTask(task, claimantDid, detail, finalState, this.clock());
    } catch (error) {
      return asServiceError(error);
    }
    try {
      await this.store.put(cleanId, serializeTask(next), { expected: raw });
      return next;
    } catch (error) {
      if (error instanceof StoreFault && error.code === "CONFLICT") {
        throw new TaskServiceError("CONFLICT", conflictMessage(cleanId, error.currentRaw), 409, error.technicalDetail);
      }
      return asServiceError(error);
    }
  }
}
