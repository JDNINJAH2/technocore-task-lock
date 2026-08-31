import { describe, expect, it } from "vitest";
import { Task, parseTask, serializeTask } from "@/lib/task-model";
import { ConditionalTaskStore, StoreFault, TaskService } from "@/lib/task-service";

const NOW = "2026-08-31T10:00:00.000Z";
const AGENT_A = "did:key:AGENT_A";
const AGENT_B = "did:key:AGENT_B";

class FakeStore implements ConditionalTaskStore {
  values = new Map<string, string>();
  puts = 0;
  beforeConditionalPut?: (key: string) => void;

  async get(key: string) {
    return this.values.get(key) ?? null;
  }

  async listKeys() {
    return [...this.values.keys()];
  }

  async put(key: string, value: string, condition: { ifAbsent: true } | { expected: string }) {
    this.puts += 1;
    if ("ifAbsent" in condition) {
      const current = this.values.get(key);
      if (current !== undefined) throw new StoreFault("CONFLICT", "conflict", 409, "409", current);
    } else {
      this.beforeConditionalPut?.(key);
      const current = this.values.get(key);
      if (current !== condition.expected) {
        throw new StoreFault("CONFLICT", "conflict", 409, "409", current);
      }
    }
    this.values.set(key, value);
  }
}

function service(store = new FakeStore()) {
  return { store, service: new TaskService(store, () => NOW) };
}

describe("TaskService conditional workflow", () => {
  it("creates a task with if_absent semantics", async () => {
    const test = service();
    const task = await test.service.create("task-42", "Check links");
    expect(task.state).toBe("OPEN");
    expect(parseTask(test.store.values.get("task-42")!, "task-42")).toEqual(task);
  });

  it("rejects duplicate creation without overwriting", async () => {
    const test = service();
    await test.service.create("task-42", "First");
    const first = test.store.values.get("task-42");
    await expect(test.service.create("task-42", "Second")).rejects.toMatchObject({ status: 409 });
    expect(test.store.values.get("task-42")).toBe(first);
  });

  it("lets the first claimant win", async () => {
    const test = service();
    await test.service.create("task-42", "Check links");
    const claimed = await test.service.claim("task-42", AGENT_A);
    expect(claimed).toMatchObject({ state: "CLAIMED", claimantDid: AGENT_A });
  });

  it("reports the winning owner when competing claims race", async () => {
    const test = service();
    const open = await test.service.create("task-42", "Check links");
    test.store.beforeConditionalPut = (key) => {
      test.store.beforeConditionalPut = undefined;
      const winner: Task = { ...open, state: "CLAIMED", claimantDid: AGENT_A, claimedAt: NOW };
      test.store.values.set(key, serializeTask(winner));
    };
    await expect(test.service.claim("task-42", AGENT_B)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining(AGENT_A),
    });
    expect(parseTask(test.store.values.get("task-42")!).claimantDid).toBe(AGENT_A);
  });

  it("blocks the wrong claimant from completing", async () => {
    const test = service();
    await test.service.create("task-42", "Check links");
    await test.service.claim("task-42", AGENT_A);
    const before = test.store.values.get("task-42");
    await expect(test.service.finish("task-42", AGENT_B, "Done", "DONE")).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("Claimant mismatch"),
    });
    expect(test.store.values.get("task-42")).toBe(before);
  });

  it("lets the matching claimant complete", async () => {
    const test = service();
    await test.service.create("task-42", "Check links");
    await test.service.claim("task-42", AGENT_A);
    const done = await test.service.finish("task-42", AGENT_A, "3 links fixed", "DONE");
    expect(done).toMatchObject({ state: "DONE", result: "3 links fixed", finishedAt: NOW });
  });

  it("lets the matching claimant fail with a reason", async () => {
    const test = service();
    await test.service.create("task-42", "Check links");
    await test.service.claim("task-42", AGENT_A);
    const failed = await test.service.finish("task-42", AGENT_A, "network error", "FAILED");
    expect(failed).toMatchObject({ state: "FAILED", result: "network error" });
  });

  it("rejects malformed remote task data", async () => {
    const test = service();
    test.store.values.set("task-42", "{not-json");
    await expect(test.service.show("task-42")).rejects.toMatchObject({
      code: "MALFORMED_TASK",
      status: 422,
    });
  });
});

describe("deterministic storage", () => {
  it("serializes OPEN tasks in Python-compatible stable key order", () => {
    const task: Task = {
      version: 1,
      taskId: "task-42",
      description: "Check links",
      state: "OPEN",
      createdAt: NOW,
      claimantDid: null,
      claimedAt: null,
      result: null,
      finishedAt: null,
      priority: "NORMAL",
      deadline: null,
    };
    expect(serializeTask(task)).toBe(
      '{"claimant_did":null,"claimed_at":null,"created_at":"2026-08-31T10:00:00.000Z","description":"Check links","state":"OPEN","task_id":"task-42","version":1}',
    );
  });

  it("parses older Python v1 tasks with V1.1 defaults", () => {
    const raw =
      '{"claimant_did":null,"claimed_at":null,"created_at":"2026-08-31T10:00:00Z","description":"Legacy task","state":"OPEN","task_id":"legacy-1","version":1}';
    expect(parseTask(raw)).toMatchObject({ priority: "NORMAL", deadline: null });
  });

  it("serializes priority and deadline in Python sort_keys order", () => {
    const task: Task = {
      version: 1,
      taskId: "task-42",
      description: "Check links",
      state: "OPEN",
      createdAt: NOW,
      claimantDid: null,
      claimedAt: null,
      result: null,
      finishedAt: null,
      priority: "HIGH",
      deadline: "2026-09-01T12:00:00.000Z",
    };
    expect(serializeTask(task)).toBe(
      '{"claimant_did":null,"claimed_at":null,"created_at":"2026-08-31T10:00:00.000Z","deadline":"2026-09-01T12:00:00.000Z","description":"Check links","priority":"HIGH","state":"OPEN","task_id":"task-42","version":1}',
    );
  });

  it("preserves long plain-text results without interpreting markup", async () => {
    const test = service();
    await test.service.create("task-42", "Check links");
    await test.service.claim("task-42", AGENT_A);
    const result = "<script>not executable</script>\n" + "A readable result. ".repeat(100);
    const done = await test.service.finish("task-42", AGENT_A, result, "DONE");
    expect(parseTask(serializeTask(done)).result).toBe(result.trim());
  });
});
