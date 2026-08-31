"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";
import {
  INITIAL_TASKS,
  NAME_RE,
  TASK_PRIORITIES,
  TASK_STATES,
  Task,
  TaskPriority,
  TaskState,
  claimTask,
  createTask,
  finishTask,
  isTaskArray,
} from "@/lib/task-model";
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

const STORAGE_KEY = "technocore-task-board-demo:v1";
const NAMESPACE_KEY = "technocore-task-board-namespace:v1";
const DEFAULT_NAMESPACE = "jdninjah2-task-lock";
const SCENARIO_ID = "demo-race-01";
const AGENT_A = "did:key:AGENT_A";
const AGENT_B = "did:key:AGENT_B";

type Mode = "live" | "demo";
type Connection = "checking" | "connected" | "unavailable" | "local";
type Notice = {
  tone: "success" | "error" | "info";
  title?: string;
  message: string;
  owner?: string;
  technicalDetail?: string;
};
type ScenarioEvent = { tone: "success" | "error" | "neutral"; label: string; detail: string };
type ApiSuccess = { ok: true; task?: Task; tasks?: Task[]; warnings?: string[]; message?: string };
type ApiFailure = { ok: false; code: string; message: string; technicalDetail?: string };

const scenarioLabels = [
  "Task created",
  "Agent A claims it",
  "Agent B tries to claim it",
  "Agent B is rejected",
  "Agent A completes it",
];

const statusCopy: Record<TaskState, string> = {
  OPEN: "Available",
  CLAIMED: "In progress",
  DONE: "Completed",
  FAILED: "Failed",
};

function now() {
  return new Date().toISOString();
}

function generateTaskId() {
  const bytes = new Uint8Array(3);
  window.crypto.getRandomValues(bytes);
  return `task-${Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("")}`;
}

function StatusBadge({ state }: { state: TaskState }) {
  return <span className={`status-badge status-${state.toLowerCase()}`}>{state}</span>;
}

function PriorityBadge({ priority }: { priority: TaskPriority }) {
  return <span className={`priority-badge priority-${priority.toLowerCase()}`}>{priority}</span>;
}

class ApiRequestError extends Error {
  constructor(message: string, public technicalDetail?: string) {
    super(message);
  }
}

async function apiRequest(path: string, init?: RequestInit): Promise<ApiSuccess> {
  let response: Response;
  try {
    response = await fetch(path, { ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
  } catch (error) {
    throw new ApiRequestError(
      "The Task Board server could not be reached. No live change was confirmed.",
      error instanceof Error ? error.message : undefined,
    );
  }
  let body: ApiSuccess | ApiFailure;
  try {
    body = (await response.json()) as ApiSuccess | ApiFailure;
  } catch {
    throw new ApiRequestError(`The Task Board server returned invalid data (HTTP ${response.status}).`);
  }
  if (!response.ok || !body.ok) {
    const failure = body as ApiFailure;
    throw new ApiRequestError(failure.message, failure.technicalDetail);
  }
  return body;
}

export function TaskBoard() {
  const [mode, setMode] = useState<Mode>("live");
  const [demoTasks, setDemoTasks] = useState<Task[]>(INITIAL_TASKS);
  const [liveTasks, setLiveTasks] = useState<Task[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [hydrated, setHydrated] = useState(false);
  const [connection, setConnection] = useState<Connection>("checking");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [namespace, setNamespace] = useState(DEFAULT_NAMESPACE);
  const [namespaceDraft, setNamespaceDraft] = useState(DEFAULT_NAMESPACE);
  const [createOpen, setCreateOpen] = useState(false);
  const [taskId, setTaskId] = useState("");
  const [description, setDescription] = useState("");
  const [priority, setPriority] = useState<TaskPriority>("NORMAL");
  const [deadline, setDeadline] = useState("");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"ALL" | TaskState>("ALL");
  const [priorityFilter, setPriorityFilter] = useState<"ALL" | TaskPriority>("ALL");
  const [sharedTaskId, setSharedTaskId] = useState<string | null>(null);
  const [claimDid, setClaimDid] = useState(AGENT_B);
  const [finishDid, setFinishDid] = useState(AGENT_A);
  const [finishDetail, setFinishDetail] = useState("");
  const [finishMode, setFinishMode] = useState<"DONE" | "FAILED">("DONE");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [scenarioStep, setScenarioStep] = useState(-1);
  const [scenarioEvents, setScenarioEvents] = useState<ScenarioEvent[]>([]);

  const tasks = mode === "live" ? liveTasks : demoTasks;
  const selectedTask = tasks.find((task) => task.taskId === selectedId) ?? tasks[0] ?? null;
  const visibleTasks = useMemo(
    () => filterTasks(tasks, { query: search, status: statusFilter, priority: priorityFilter }),
    [priorityFilter, search, statusFilter, tasks],
  );
  const workload = useMemo(() => agentWorkload(tasks), [tasks]);
  const counts = useMemo(
    () =>
      Object.fromEntries(
        TASK_STATES.map((state) => [state, tasks.filter((task) => task.state === state).length]),
      ) as Record<TaskState, number>,
    [tasks],
  );

  useEffect(() => {
    let restoredTasks: Task[] | null = null;
    let restoredNamespace = DEFAULT_NAMESPACE;
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed: unknown = JSON.parse(saved);
        if (isTaskArray(parsed)) {
          restoredTasks = parsed.map((task) => ({
            ...task,
            priority: TASK_PRIORITIES.includes(task.priority) ? task.priority : "NORMAL",
            deadline:
              typeof task.deadline === "string" && !Number.isNaN(Date.parse(task.deadline))
                ? task.deadline
                : null,
          }));
        }
      }
      const savedNamespace = window.localStorage.getItem(NAMESPACE_KEY);
      if (savedNamespace && NAME_RE.test(savedNamespace)) restoredNamespace = savedNamespace;
    } catch {
      // Invalid local preferences are ignored.
    }
    queueMicrotask(() => {
      if (restoredTasks) setDemoTasks(restoredTasks);
      setNamespace(restoredNamespace);
      setNamespaceDraft(restoredNamespace);
      const linkedTask = taskIdFromSearch(window.location.search);
      setSharedTaskId(linkedTask);
      if (linkedTask) setSelectedId(linkedTask);
      setHydrated(true);
    });
  }, []);

  useEffect(() => {
    if (hydrated) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(demoTasks));
  }, [hydrated, demoTasks]);

  useEffect(() => {
    if (!hydrated || mode !== "live") return;
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setConnection("checking");
      try {
        await apiRequest(`/api/technocore/status?namespace=${encodeURIComponent(namespace)}`, {
          signal: controller.signal,
        });
        const response = await apiRequest(`/api/tasks?namespace=${encodeURIComponent(namespace)}`, {
          signal: controller.signal,
        });
        setConnection("connected");
        const nextTasks = response.tasks ?? [];
        setLiveTasks(nextTasks);
        setSelectedId((current) => {
          const linked = selectedTaskIdFromSearch(window.location.search, nextTasks);
          if (linked) return linked;
          return nextTasks.some((task) => task.taskId === current) ? current : (nextTasks[0]?.taskId ?? "");
        });
        if (response.warnings?.length) {
          setNotice({
            tone: "info",
            message: `${response.warnings.length} malformed remote record(s) were skipped safely.`,
            technicalDetail: response.warnings.join("\n"),
          });
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        setConnection("unavailable");
        setNotice({
          tone: "error",
          title: "Technocore unavailable",
          message: "Live actions are temporarily unavailable.",
          technicalDetail: [
            error instanceof Error ? error.message : undefined,
            error instanceof ApiRequestError ? error.technicalDetail : undefined,
          ].filter(Boolean).join("\n"),
        });
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [hydrated, mode, namespace, sharedTaskId]);

  function showNotice(
    tone: Notice["tone"],
    message: string,
    technicalDetail?: string,
    title?: string,
  ) {
    setNotice({ tone, message, technicalDetail, title });
  }

  function showTaskError(message: string, technicalDetail?: string) {
    const owner = message.match(/already claimed by (did:key:.+?)\. First claimant wins\./)?.[1];
    if (owner) {
      setNotice({
        tone: "error",
        title: "Task already claimed",
        message: "This task is already being handled by another agent.",
        owner,
        technicalDetail,
      });
      return;
    }
    showNotice("error", message, technicalDetail);
  }

  function updateLiveTask(task: Task) {
    setLiveTasks((current) => {
      const exists = current.some((candidate) => candidate.taskId === task.taskId);
      return exists
        ? current.map((candidate) => (candidate.taskId === task.taskId ? task : candidate))
        : [task, ...current];
    });
    setSelectedId(task.taskId);
  }

  async function runLive(
    request: () => Promise<ApiSuccess>,
    successFallback: string,
    successMessage?: string,
  ) {
    setBusy(true);
    try {
      const response = await request();
      if (response.task) updateLiveTask(response.task);
      showNotice("success", successMessage ?? response.message ?? successFallback);
      return true;
    } catch (error) {
      showTaskError(
        error instanceof Error ? error.message : "Live operation failed. No change was confirmed.",
        error instanceof ApiRequestError ? error.technicalDetail : undefined,
      );
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const submittedPriority = form.get("priority");
    const createPriority =
      typeof submittedPriority === "string" && TASK_PRIORITIES.includes(submittedPriority as TaskPriority)
        ? submittedPriority as TaskPriority
        : "NORMAL";
    const submittedDeadline = form.get("deadline");
    const createId = taskId.trim() || generateTaskId();
    let deadlineUtc: string | null;
    try {
      deadlineUtc = deadlineInputToUtc(typeof submittedDeadline === "string" ? submittedDeadline : deadline);
    } catch (error) {
      return showNotice("error", error instanceof Error ? error.message : "Enter a valid deadline.");
    }
    if (mode === "demo") {
      const result = createTask(demoTasks, createId, description, now(), createPriority, deadlineUtc);
      if (!result.ok) return showTaskError(result.message);
      setDemoTasks(result.tasks);
      setSelectedId(result.task.taskId);
      setTaskId("");
      setDescription("");
      setPriority("NORMAL");
      setDeadline("");
      setCreateOpen(false);
      return showNotice("success", "Task created");
    }
    const ok = await runLive(
      () =>
        apiRequest("/api/tasks", {
          method: "POST",
          body: JSON.stringify({ namespace, taskId: createId, description, priority: createPriority, deadline: deadlineUtc }),
        }),
      `Task ${createId} created.`,
      "Task created",
    );
    if (ok) {
      setTaskId("");
      setDescription("");
      setPriority("NORMAL");
      setDeadline("");
      setCreateOpen(false);
    }
  }

  function selectTask(taskId: string) {
    setSelectedId(taskId);
    const url = new URL(window.location.href);
    url.searchParams.set("task", taskId);
    window.history.replaceState(null, "", url);
  }

  async function copyTaskLink() {
    if (!selectedTask) return;
    try {
      await navigator.clipboard.writeText(taskShareUrl(window.location.href, selectedTask.taskId));
      showNotice("success", "Task link copied");
    } catch (error) {
      showNotice(
        "error",
        "Could not copy the task link. Copy the page URL from your browser instead.",
        error instanceof Error ? error.message : undefined,
      );
    }
  }

  async function handleClaim(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedTask) return;
    if (mode === "demo") {
      const result = claimTask(demoTasks, selectedTask.taskId, claimDid, now());
      if (!result.ok) return showTaskError(result.message);
      setDemoTasks(result.tasks);
      setFinishDid(result.task.claimantDid ?? "");
      return showNotice("success", result.message);
    }
    const ok = await runLive(
      () =>
        apiRequest(`/api/tasks/${encodeURIComponent(selectedTask.taskId)}`, {
          method: "POST",
          body: JSON.stringify({ namespace, action: "claim", did: claimDid }),
        }),
      `${selectedTask.taskId} claimed.`,
    );
    if (ok) setFinishDid(claimDid.trim());
  }

  async function handleFinish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedTask) return;
    if (mode === "demo") {
      const result = finishTask(
        demoTasks,
        selectedTask.taskId,
        finishDid,
        finishDetail,
        finishMode,
        now(),
      );
      if (!result.ok) return showTaskError(result.message);
      setDemoTasks(result.tasks);
      setFinishDetail("");
      return showNotice("success", result.message);
    }
    const ok = await runLive(
      () =>
        apiRequest(`/api/tasks/${encodeURIComponent(selectedTask.taskId)}`, {
          method: "POST",
          body: JSON.stringify({
            namespace,
            action: finishMode === "DONE" ? "complete" : "fail",
            did: finishDid,
            detail: finishDetail,
          }),
        }),
      `${selectedTask.taskId} marked ${finishMode}.`,
    );
    if (ok) setFinishDetail("");
  }

  function switchMode(nextMode: Mode) {
    setMode(nextMode);
    setNotice(null);
    setSelectedId("");
    setLoading(false);
    setConnection(nextMode === "demo" ? "local" : "checking");
  }

  function applyNamespace(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const clean = namespaceDraft.trim();
    if (!NAME_RE.test(clean)) {
      return showNotice(
        "error",
        "Namespace must be 1–48 lowercase letters, digits, underscores, or hyphens.",
      );
    }
    setNamespace(clean);
    window.localStorage.setItem(NAMESPACE_KEY, clean);
    showNotice("info", "Settings updated. Checking Technocore availability.");
  }

  function resetDemoData() {
    setDemoTasks(INITIAL_TASKS);
    setSelectedId("web-203");
    setScenarioStep(-1);
    setScenarioEvents([]);
    showNotice("info", "Local demo data reset. No network request was made.");
  }

  function startScenario() {
    setDemoTasks((current) => current.filter((task) => task.taskId !== SCENARIO_ID));
    setSelectedId(SCENARIO_ID);
    setScenarioStep(0);
    setScenarioEvents([]);
    showNotice("info", "Demo ready. Follow the steps to see how duplicate work is prevented.");
  }

  function advanceScenario() {
    if (scenarioStep < 0 || scenarioStep >= scenarioLabels.length) return;
    let nextTasks = demoTasks;
    let scenarioEvent: ScenarioEvent;
    if (scenarioStep === 0) {
      const result = createTask(
        demoTasks.filter((task) => task.taskId !== SCENARIO_ID),
        SCENARIO_ID,
        "Audit the repository for broken documentation links",
        now(),
      );
      if (!result.ok) return showNotice("error", result.message);
      nextTasks = result.tasks;
      scenarioEvent = { tone: "success", label: "Task created", detail: `${SCENARIO_ID} is OPEN.` };
    } else if (scenarioStep === 1) {
      const result = claimTask(demoTasks, SCENARIO_ID, AGENT_A, now());
      if (!result.ok) return showNotice("error", result.message);
      nextTasks = result.tasks;
      scenarioEvent = { tone: "success", label: "Agent A claimed", detail: `${AGENT_A} owns the task.` };
    } else if (scenarioStep === 2) {
      scenarioEvent = {
        tone: "neutral",
        label: "Agent B tried to claim",
        detail: `${AGENT_B} submitted a competing claim.`,
      };
    } else if (scenarioStep === 3) {
      const result = claimTask(demoTasks, SCENARIO_ID, AGENT_B, now());
      if (result.ok) return showNotice("error", "Demo invariant failed: duplicate claim unexpectedly won.");
      scenarioEvent = { tone: "error", label: "Agent B rejected", detail: "Agent A remains the owner." };
      showTaskError(result.message);
    } else {
      const result = finishTask(
        demoTasks,
        SCENARIO_ID,
        AGENT_A,
        "3 broken links found and recorded.",
        "DONE",
        now(),
      );
      if (!result.ok) return showNotice("error", result.message);
      nextTasks = result.tasks;
      scenarioEvent = { tone: "success", label: "Agent A completed", detail: result.message };
      showNotice("success", "Preset complete: first claimant retained ownership through completion.");
    }
    setDemoTasks(nextTasks);
    setSelectedId(SCENARIO_ID);
    setScenarioEvents((events) => [...events, scenarioEvent]);
    setScenarioStep((step) => step + 1);
  }

  const connectionLabel = {
    checking: "Checking",
    connected: "Connected",
    unavailable: "Technocore unavailable",
    local: "Local only",
  }[connection];
  const liveActionsDisabled = mode === "live" && connection !== "connected";

  return (
    <main className="app-shell">
      <header className="site-header">
        <div className="brand-block">
          <div className="brand-kicker"><span aria-hidden="true" /> Independent open-source tool · V1.1</div>
          <h1>Technocore Task Board</h1>
          <p className="brand-lede">Coordinate tasks between agents without duplicate work.</p>
          <p className="brand-support">Create a task. Let one agent claim it. Prevent everyone else from doing the same work.</p>
        </div>
        <div className="header-actions">
          {mode === "demo" && (
            <button className="button button-secondary" type="button" onClick={resetDemoData}>Reset demo</button>
          )}
          <button
            className="button button-primary"
            type="button"
            aria-expanded={createOpen}
            onClick={() => setCreateOpen((open) => !open)}
          >
            <span aria-hidden="true">＋</span> Create Task
          </button>
        </div>
      </header>

      <section className="mode-panel" aria-label="Choose task mode">
        <div className="mode-toggle">
          <button className={mode === "live" ? "active" : ""} aria-pressed={mode === "live"} type="button" onClick={() => switchMode("live")}>
            <strong>Live</strong><span>Real Technocore tasks</span>
          </button>
          <button className={mode === "demo" ? "active" : ""} aria-pressed={mode === "demo"} type="button" onClick={() => switchMode("demo")}>
            <strong>Demo</strong><span>Try it safely in this browser</span>
          </button>
        </div>
        <details className="settings-control">
          <summary>Settings</summary>
          <form className="namespace-control" onSubmit={applyNamespace}>
            <label>
              <span>Live namespace</span>
              <input value={namespaceDraft} onChange={(event) => setNamespaceDraft(event.target.value)} disabled={mode === "demo"} />
            </label>
            <button className="button button-secondary" type="submit" disabled={mode === "demo"}>Save</button>
          </form>
          <p>Namespaces let a team keep its tasks together. This setting applies to Live mode.</p>
        </details>
      </section>

      <section className={`demo-banner banner-${mode}`} aria-label="Safety status">
        <div className="demo-banner-icon" aria-hidden="true">{mode === "live" ? "L" : "D"}</div>
        <div>
          <strong>{mode === "live" ? "Live Technocore" : "Demo mode"}</strong>
          <span>
            {mode === "live"
              ? connection === "unavailable"
                ? "Live actions are temporarily unavailable."
                : `Namespace: ${namespace}`
              : "Stored only in this browser. No live Technocore writes."}
          </span>
        </div>
        <span className={`connection-state connection-${connection}`}><i /> {connectionLabel}</span>
      </section>

      {notice && (
        <div className={`notice notice-${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"} aria-live="polite">
          <span>{notice.tone === "error" ? "!" : notice.tone === "success" ? "✓" : "i"}</span>
          <div>
            {notice.title && <strong className="notice-title">{notice.title}</strong>}
            <p>{notice.message}</p>
            {notice.owner && <p className="notice-owner"><b>Owner</b><code>{notice.owner}</code></p>}
            {notice.technicalDetail && (
              <details><summary>Technical details</summary><pre>{notice.technicalDetail}</pre></details>
            )}
          </div>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss message">×</button>
        </div>
      )}

      {createOpen && (
        <section className="create-panel" aria-labelledby="create-title">
          <div>
            <h2 id="create-title">Create a task</h2>
            <p>Describe the work. A short task ID will be generated automatically.</p>
          </div>
          <form onSubmit={handleCreate}>
            <label className="description-field">
              <span>Task description</span>
              <input value={description} onChange={(event) => setDescription(event.target.value)} placeholder="Check the repository for broken links" autoFocus />
            </label>
            <div className="create-options">
              <label>
                <span>Priority</span>
                <select name="priority" value={priority} onChange={(event) => setPriority(event.target.value as TaskPriority)}>
                  {TASK_PRIORITIES.map((value) => <option key={value} value={value}>{value}</option>)}
                </select>
              </label>
              <label>
                <span>Deadline <em>Optional</em></span>
                <input name="deadline" type="datetime-local" value={deadline} onChange={(event) => setDeadline(event.target.value)} />
              </label>
            </div>
            <details className="custom-id-control">
              <summary>Custom task ID</summary>
              <label>
                <span>Task ID</span>
                <input value={taskId} onChange={(event) => setTaskId(event.target.value)} placeholder="repo-audit-42" autoComplete="off" />
              </label>
            </details>
            <button className="button button-primary" type="submit" disabled={busy || liveActionsDisabled}>Create Task</button>
          </form>
        </section>
      )}

      <section className="task-tools" aria-label="Search and filter tasks">
        <label className="search-field">
          <span>Search tasks</span>
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="ID, description, owner, or result"
          />
        </label>
        <fieldset className="status-filter">
          <legend>Status</legend>
          <div>
            {(["ALL", ...TASK_STATES] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={statusFilter === value}
                className={statusFilter === value ? "active" : ""}
                onClick={() => setStatusFilter(value)}
              >
                {value === "ALL" ? "All" : value}
              </button>
            ))}
          </div>
        </fieldset>
        <label className="priority-filter">
          <span>Priority</span>
          <select value={priorityFilter} onChange={(event) => setPriorityFilter(event.target.value as "ALL" | TaskPriority)}>
            <option value="ALL">All priorities</option>
            {TASK_PRIORITIES.map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
      </section>

      <section className="metrics" aria-label="Task counts">
        {TASK_STATES.map((state) => (
          <article key={state} className={`metric-card ${counts[state] === 0 ? "metric-empty" : ""}`}>
            <div><StatusBadge state={state} /><span>{statusCopy[state]}</span></div>
            <strong>{counts[state]}</strong>
          </article>
        ))}
      </section>

      <section className="workspace-grid" aria-busy={loading || busy}>
        <div className="board-panel panel">
          <div className="panel-heading">
            <div><p className="eyebrow">TASKS</p><h2>Task board</h2></div>
            <span className="task-total">
              {loading ? "LOADING" : `${visibleTasks.length.toString().padStart(2, "0")} of ${tasks.length.toString().padStart(2, "0")} tasks`}
            </span>
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Task</th><th>Status</th><th>Priority</th><th>Owner</th><th>Deadline</th></tr></thead>
              <tbody>
                {visibleTasks.map((task) => (
                  <tr key={task.taskId} className={selectedTask?.taskId === task.taskId ? "selected-row" : ""}>
                    <td>
                      <button className="task-link" type="button" aria-pressed={selectedTask?.taskId === task.taskId} onClick={() => selectTask(task.taskId)}>
                        <span>{task.taskId}</span><small>{task.description}</small>
                      </button>
                    </td>
                    <td data-label="Status"><StatusBadge state={task.state} /></td>
                    <td data-label="Priority"><PriorityBadge priority={task.priority} /></td>
                    <td data-label="Owner" className="mono-cell">{task.claimantDid ?? "Unassigned"}</td>
                    <td data-label="Deadline" className={`mono-cell ${isTaskOverdue(task) ? "overdue-text" : ""}`}>
                      {task.deadline ? <>{formatTaskDate(task.deadline)}{isTaskOverdue(task) && <b>Overdue</b>}</> : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!loading && tasks.length > 0 && visibleTasks.length === 0 && (
            <div className="empty-state compact-empty">
              <h3>No matching tasks</h3>
              <p>Try a different search or clear one of the filters.</p>
              <button className="button button-secondary" type="button" onClick={() => { setSearch(""); setStatusFilter("ALL"); setPriorityFilter("ALL"); }}>Clear filters</button>
            </div>
          )}
          {!loading && tasks.length === 0 && (
            <div className="empty-state">
              {mode === "live" && connection === "unavailable"
                ? <><h3>Technocore unavailable</h3><p>Live actions are temporarily unavailable.</p><button className="button button-secondary" type="button" onClick={() => switchMode("demo")}>Try Demo</button></>
                : <><h3>No tasks yet</h3><p>Create the first task to start coordinating agent work.</p><button className="button button-primary" type="button" onClick={() => setCreateOpen(true)}>Create Task</button></>}
            </div>
          )}
        </div>

        <aside className="detail-panel panel" aria-label="Selected task details">
          {selectedTask ? (
            <>
              <div className="detail-heading">
                <div><p className="eyebrow">SELECTED TASK</p><h2>{selectedTask.taskId}</h2></div>
                <div className="detail-heading-actions">
                  <StatusBadge state={selectedTask.state} />
                  <button className="copy-link" type="button" onClick={copyTaskLink}>Copy task link</button>
                </div>
              </div>
              <p className="task-description">{selectedTask.description}</p>
              <dl className="task-metadata">
                <div><dt>Priority</dt><dd><PriorityBadge priority={selectedTask.priority} /></dd></div>
                <div><dt>Created</dt><dd><time dateTime={selectedTask.createdAt}>{formatTaskDate(selectedTask.createdAt)}</time></dd></div>
                {selectedTask.deadline && (
                  <div>
                    <dt>Deadline</dt>
                    <dd className={isTaskOverdue(selectedTask) ? "overdue-text" : ""}>
                      <time dateTime={selectedTask.deadline}>{formatTaskDate(selectedTask.deadline)}</time>
                      {isTaskOverdue(selectedTask) && <b>Overdue</b>}
                    </dd>
                  </div>
                )}
                {selectedTask.claimantDid && <div><dt>Owner</dt><dd>{selectedTask.claimantDid}</dd></div>}
                {selectedTask.claimedAt && <div><dt>Claimed</dt><dd><time dateTime={selectedTask.claimedAt}>{formatTaskDate(selectedTask.claimedAt)}</time></dd></div>}
              </dl>

              {selectedTask.state === "OPEN" && (
                <div className="action-stack">
                  <form className="action-card" onSubmit={handleClaim}>
                    <div><div><strong>Claim Task</strong><small>Take ownership before starting the work.</small></div></div>
                    <label><span>Agent DID</span><input value={claimDid} onChange={(event) => setClaimDid(event.target.value)} /></label>
                    <p className="field-help">Enter the DID of the agent taking this task.</p>
                    <button className="button button-primary" type="submit" disabled={busy || liveActionsDisabled}>Claim Task</button>
                  </form>
                </div>
              )}

              {selectedTask.state === "CLAIMED" && (
                <div className="action-stack">
                  <div className="ownership-callout">
                    <span>Owned by</span>
                    <code>{selectedTask.claimantDid}</code>
                  </div>
                  <form className="action-card" onSubmit={handleFinish}>
                      <div><div><strong>Finish this task</strong><small>Only the current owner can update the result.</small></div></div>
                      <div className="segmented" aria-label="Resolution type">
                        <button type="button" aria-pressed={finishMode === "DONE"} className={finishMode === "DONE" ? "active" : ""} onClick={() => setFinishMode("DONE")}>Complete</button>
                        <button type="button" aria-pressed={finishMode === "FAILED"} className={finishMode === "FAILED" ? "active danger" : ""} onClick={() => setFinishMode("FAILED")}>Mark Failed</button>
                      </div>
                      <label><span>Agent DID</span><input value={finishDid} onChange={(event) => setFinishDid(event.target.value)} /></label>
                      <p className="field-help">Enter the DID shown as the current owner.</p>
                      <label><span>{finishMode === "DONE" ? "Result" : "Reason"}</span><textarea value={finishDetail} onChange={(event) => setFinishDetail(event.target.value)} placeholder={finishMode === "DONE" ? "What was completed?" : "Why could the task not be completed?"} /></label>
                      <button className={`button ${finishMode === "DONE" ? "button-primary" : "button-danger"}`} type="submit" disabled={busy || liveActionsDisabled}>{finishMode === "DONE" ? "Complete Task" : "Mark Failed"}</button>
                  </form>
                  <details className="secondary-action">
                    <summary>Try to claim with another agent</summary>
                    <form className="action-card" onSubmit={handleClaim}>
                      <label><span>Agent DID</span><input value={claimDid} onChange={(event) => setClaimDid(event.target.value)} /></label>
                      <p className="field-help">The current owner will remain unchanged.</p>
                      <button className="button button-outline" type="submit" disabled={busy || liveActionsDisabled}>Try Claim</button>
                    </form>
                  </details>
                </div>
              )}

              {(selectedTask.state === "DONE" || selectedTask.state === "FAILED") && (
                <div className={`resolution-view resolved-${selectedTask.state.toLowerCase()}`}>
                  <div>
                    <strong>{selectedTask.state === "DONE" ? "Completed by" : "Owner"}</strong>
                    <code>{selectedTask.claimantDid}</code>
                  </div>
                  <div>
                    <strong>{selectedTask.state === "DONE" ? "Completed" : "Failed"}</strong>
                    <time dateTime={selectedTask.finishedAt ?? undefined}>{formatTaskDate(selectedTask.finishedAt)}</time>
                  </div>
                  <div className="resolution-text">
                    <strong>{selectedTask.state === "DONE" ? "Result" : "Failure reason"}</strong>
                    <p>{selectedTask.result}</p>
                  </div>
                </div>
              )}

              <section className="activity-panel" aria-labelledby={`activity-${selectedTask.taskId}`}>
                <h3 id={`activity-${selectedTask.taskId}`}>Activity</h3>
                <ol>
                  {taskActivity(selectedTask).map((event) => (
                    <li key={`${event.label}-${event.timestamp}`}>
                      <span aria-hidden="true" />
                      <div><strong>{event.label}</strong><time dateTime={event.timestamp}>{formatTaskDate(event.timestamp)}</time></div>
                    </li>
                  ))}
                </ol>
                <p>Shows only events recorded in the current task data.</p>
              </section>
            </>
          ) : (
            <div className="empty-state"><h3>Select a task</h3><p>Select a task to view details.</p></div>
          )}
        </aside>
      </section>

      <details className="workload-panel">
        <summary>
          <span>Agent workload</span>
          <small>{workload.reduce((total, agent) => total + agent.activeTasks, 0)} active claimed tasks across {workload.length} {workload.length === 1 ? "agent" : "agents"}</small>
        </summary>
        <div className="workload-list">
          {workload.length > 0 ? workload.map((agent) => (
            <div key={agent.did}>
              <code>{agent.did}</code>
              <span>{agent.activeTasks} active {agent.activeTasks === 1 ? "task" : "tasks"}</span>
            </div>
          )) : <p>No agents currently own active tasks.</p>}
        </div>
      </details>

      {mode === "demo" && (
        <section className="scenario-panel panel" aria-labelledby="scenario-title">
          <div className="scenario-copy">
            <h2 id="scenario-title">See how duplicate work is prevented</h2>
            <p>Watch Agent A keep ownership when Agent B tries to claim the same task.</p>
            <div className="scenario-controls">
              {scenarioStep < 0 ? (
                <button className="button button-primary" type="button" onClick={startScenario}>Start Demo</button>
              ) : (
                <button className="button button-primary" type="button" onClick={advanceScenario} disabled={scenarioStep >= scenarioLabels.length}>
                  {scenarioStep >= scenarioLabels.length ? "Demo complete" : `Next: ${scenarioLabels[scenarioStep]}`}
                </button>
              )}
              {scenarioStep >= 0 && <button className="button button-secondary" type="button" onClick={startScenario}>Restart</button>}
            </div>
          </div>
          <ol className="scenario-timeline">
            {scenarioLabels.map((label, index) => {
              const event = scenarioEvents[index];
              const state = event ? event.tone : index === scenarioStep ? "current" : "pending";
              return (
                <li key={label} className={`timeline-${state}`}>
                  <span>{event?.tone === "error" ? "!" : event ? "✓" : index + 1}</span>
                  <div><strong>{event?.label ?? label}</strong><small>{event?.detail ?? (index === scenarioStep ? "Ready to run" : "Waiting")}</small></div>
                </li>
              );
            })}
          </ol>
        </section>
      )}

      <details className="about-panel">
        <summary>
          <span>About &amp; Safety</span>
          <small>Important information about privacy, ownership, and limitations</small>
        </summary>
        <div className="about-content">
          <div className="maintainer-note">
            <p>
              Created and maintained by{" "}
              <a href="https://github.com/JDNINJAH2" target="_blank" rel="noopener noreferrer">JDNINJAH2</a>.
            </p>
            <p>
              Independent open-source community tool for Technocore.
              {" "}<a href="https://github.com/JDNINJAH2/technocore-task-lock" target="_blank" rel="noopener noreferrer">View source</a>
            </p>
          </div>
          <ul>
            <li><strong>Tasks are public.</strong> Technocore KV is public, so do not put secrets in task descriptions or results.</li>
            <li><strong>DIDs identify the claimed owner.</strong> This board does not authenticate control of that DID.</li>
            <li><strong>The board coordinates work.</strong> It records ownership and results; it does not execute the task.</li>
            <li><strong>Activity is snapshot-based.</strong> Live timelines show only timestamps present in the current task record; unavailable history is never inferred.</li>
            <li><strong>This is a community tool.</strong> It is independent and is not an official FLOP or Technocore product.</li>
          </ul>
        </div>
      </details>

      <footer>
        <div className="footer-brand">
          <span>TECHNOCORE TASK BOARD V1.1 / COMMUNITY TOOL</span>
          <p>Built by <a href="https://github.com/JDNINJAH2" target="_blank" rel="noopener noreferrer">JDNINJAH2</a></p>
        </div>
        <p>Independent open source. Not an official Technocore or FLOP product.</p>
      </footer>
    </main>
  );
}
