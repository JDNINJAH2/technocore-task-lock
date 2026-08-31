import {
  NAME_RE,
  Task,
  TaskPriority,
  TaskState,
} from "@/lib/task-model";

export type TaskFilters = {
  query: string;
  status: "ALL" | TaskState;
  priority: "ALL" | TaskPriority;
};

export type ActivityEvent = {
  label: string;
  timestamp: string;
};

export function filterTasks(tasks: Task[], filters: TaskFilters): Task[] {
  const query = filters.query.trim().toLocaleLowerCase();
  return tasks.filter((task) => {
    if (filters.status !== "ALL" && task.state !== filters.status) return false;
    if (filters.priority !== "ALL" && task.priority !== filters.priority) return false;
    if (!query) return true;
    return [task.taskId, task.description, task.claimantDid, task.result]
      .filter((value): value is string => typeof value === "string")
      .some((value) => value.toLocaleLowerCase().includes(query));
  });
}

export function isTaskOverdue(task: Task, at: string | Date = new Date()): boolean {
  if (!task.deadline || task.state === "DONE" || task.state === "FAILED") return false;
  const now = typeof at === "string" ? Date.parse(at) : at.getTime();
  return Date.parse(task.deadline) < now;
}

export function taskActivity(task: Task): ActivityEvent[] {
  const events: ActivityEvent[] = [{ label: "Task created", timestamp: task.createdAt }];
  if (task.claimedAt && task.claimantDid) {
    events.push({ label: `Task claimed by ${task.claimantDid}`, timestamp: task.claimedAt });
  }
  if (task.finishedAt && task.state === "DONE") {
    events.push({ label: `Task completed by ${task.claimantDid}`, timestamp: task.finishedAt });
  }
  if (task.finishedAt && task.state === "FAILED") {
    events.push({ label: `Task failed by ${task.claimantDid}`, timestamp: task.finishedAt });
  }
  return events;
}

export function taskIdFromSearch(search: string): string | null {
  const value = new URLSearchParams(search).get("task");
  return value && NAME_RE.test(value) ? value : null;
}

export function selectedTaskIdFromSearch(search: string, tasks: Task[]): string | null {
  const taskId = taskIdFromSearch(search);
  return taskId && tasks.some((task) => task.taskId === taskId) ? taskId : null;
}

export function taskShareUrl(currentUrl: string, taskId: string): string {
  if (!NAME_RE.test(taskId)) throw new Error("Cannot share an invalid task ID.");
  const url = new URL(currentUrl);
  url.searchParams.set("task", taskId);
  return url.toString();
}

export function deadlineInputToUtc(value: string): string | null {
  if (!value.trim()) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error("Enter a valid deadline.");
  return parsed.toISOString();
}

export function formatTaskDate(value: string | null, locale = "en"): string {
  if (!value) return "—";
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

export function agentWorkload(tasks: Task[]): Array<{ did: string; activeTasks: number }> {
  const counts = new Map<string, number>();
  for (const task of tasks) {
    if (task.state === "CLAIMED" && task.claimantDid) {
      counts.set(task.claimantDid, (counts.get(task.claimantDid) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([did, activeTasks]) => ({ did, activeTasks }))
    .sort((left, right) => right.activeTasks - left.activeTasks || left.did.localeCompare(right.did));
}
