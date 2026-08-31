import { describe, expect, it } from "vitest";
import { createTask, INITIAL_TASKS, newOpenTask, Task } from "@/lib/task-model";
import {
  agentWorkload,
  deadlineInputToUtc,
  filterTasks,
  formatTaskDate,
  isTaskOverdue,
  selectedTaskIdFromSearch,
  taskActivity,
  taskIdFromSearch,
  taskShareUrl,
} from "@/lib/task-board-utils";

const NOW = "2026-08-31T10:00:00.000Z";

describe("task board search and filters", () => {
  it("searches IDs, descriptions, DIDs, and results or reasons", () => {
    expect(filterTasks(INITIAL_TASKS, { query: "web-203", status: "ALL", priority: "ALL" })).toHaveLength(1);
    expect(filterTasks(INITIAL_TASKS, { query: "production build", status: "ALL", priority: "ALL" })[0].taskId).toBe("build-314");
    expect(filterTasks(INITIAL_TASKS, { query: "WRITER_7", status: "ALL", priority: "ALL" })[0].taskId).toBe("docs-087");
    expect(filterTasks(INITIAL_TASKS, { query: "network timeout", status: "ALL", priority: "ALL" })[0].taskId).toBe("sync-019");
  });

  it("filters by status and priority", () => {
    expect(filterTasks(INITIAL_TASKS, { query: "", status: "CLAIMED", priority: "ALL" })).toHaveLength(2);
    expect(filterTasks(INITIAL_TASKS, { query: "", status: "ALL", priority: "HIGH" }).map((task) => task.taskId)).toEqual(["ops-142", "web-203"]);
  });
});

describe("priority and deadlines", () => {
  it("defaults priority to NORMAL", () => {
    expect(newOpenTask("task-1", "Default priority", NOW).priority).toBe("NORMAL");
  });

  it("parses a datetime input into an ISO UTC timestamp", () => {
    const parsed = deadlineInputToUtc("2026-09-01T12:30");
    expect(parsed).toMatch(/^2026-09-01T\d{2}:\d{2}:00\.000Z$/);
    expect(Number.isNaN(Date.parse(parsed!))).toBe(false);
    expect(deadlineInputToUtc("")).toBeNull();
    expect(formatTaskDate("2026-09-01T12:30:00.000Z", "en-US")).toContain("Sep");
  });

  it("detects overdue active tasks without changing state", () => {
    const task = newOpenTask("task-1", "Overdue", NOW, "HIGH", "2026-08-31T09:00:00.000Z");
    expect(isTaskOverdue(task, NOW)).toBe(true);
    expect(task.state).toBe("OPEN");
    const done: Task = { ...task, state: "DONE", claimantDid: "did:key:A", claimedAt: NOW, result: "Done", finishedAt: NOW };
    expect(isTaskOverdue(done, NOW)).toBe(false);
  });
});

describe("activity, sharing, workload, and mode isolation", () => {
  it("derives only events supported by stored timestamps", () => {
    expect(taskActivity(INITIAL_TASKS.find((task) => task.taskId === "docs-087")!).map((event) => event.label)).toEqual([
      "Task created",
      "Task claimed by did:key:WRITER_7",
      "Task completed by did:key:WRITER_7",
    ]);
    expect(taskActivity(INITIAL_TASKS[0])).toHaveLength(1);
  });

  it("builds and parses shareable task links safely", () => {
    const url = taskShareUrl("http://localhost:3000/?view=compact", "web-203");
    expect(url).toBe("http://localhost:3000/?view=compact&task=web-203");
    expect(taskIdFromSearch("?task=web-203")).toBe("web-203");
    expect(taskIdFromSearch("?task=../../secret")).toBeNull();
    expect(selectedTaskIdFromSearch("?task=web-203", INITIAL_TASKS)).toBe("web-203");
    expect(selectedTaskIdFromSearch("?task=missing", INITIAL_TASKS)).toBeNull();
  });

  it("counts only active claimed work per DID", () => {
    expect(agentWorkload(INITIAL_TASKS)).toContainEqual({ did: "did:key:AGENT_A", activeTasks: 2 });
    expect(agentWorkload(INITIAL_TASKS).some((entry) => entry.did === "did:key:WRITER_7")).toBe(false);
  });

  it("keeps Demo updates separate from the Live task array", () => {
    const liveTasks = [...INITIAL_TASKS];
    const result = createTask(INITIAL_TASKS, "demo-only", "Browser-local task", NOW);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.tasks).toHaveLength(INITIAL_TASKS.length + 1);
    expect(liveTasks).toEqual(INITIAL_TASKS);
  });
});
