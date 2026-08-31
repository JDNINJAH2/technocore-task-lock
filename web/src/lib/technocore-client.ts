import { NAME_RE } from "@/lib/task-model";
import { ConditionalTaskStore, StoreFault } from "@/lib/task-service";

const DEFAULT_BASE_URL = "https://technocore.chat";
const BANNER_SEPARATOR = "\n\n";
const CONFLICT_MARKER = "current value follows (";

type FetchLike = typeof fetch;

function shortDetail(body: string): string {
  return body.trim().slice(0, 1200);
}

function withoutBudget(value: string): string {
  const budgetAt = value.indexOf("\n# budget:");
  return budgetAt >= 0 ? value.slice(0, budgetAt) : value;
}

export function extractNoteValue(body: string): string {
  const separatorAt = body.indexOf(BANNER_SEPARATOR);
  if (separatorAt < 0) {
    throw new StoreFault(
      "REMOTE_ERROR",
      "Technocore returned an unexpected note response.",
      502,
      "Missing documented untrusted-content banner separator.",
    );
  }
  return withoutBudget(body.slice(separatorAt + BANNER_SEPARATOR.length));
}

export function extractConflictValue(body: string): string | undefined {
  const markerAt = body.indexOf(CONFLICT_MARKER);
  if (markerAt < 0) return undefined;
  const valueAt = body.indexOf("\n", markerAt);
  if (valueAt < 0) return undefined;
  return withoutBudget(body.slice(valueAt + 1));
}

function rateLimitMessage(response: Response, body: string): { message: string; retryAfter?: string } {
  const header = response.headers.get("retry-after") ?? undefined;
  const bodyMatch = body.match(/(?:retry|wait)[^0-9]{0,20}([0-9]+(?:\.[0-9]+)?)/i);
  const retryAfter = header ?? bodyMatch?.[1];
  return {
    message: retryAfter
      ? `Technocore rate limit reached. Try again in ${retryAfter} seconds.`
      : "Technocore rate limit reached. Wait briefly, then try again.",
    retryAfter,
  };
}

export class TechnocoreClient implements ConditionalTaskStore {
  constructor(
    private namespace: string,
    private fetcher: FetchLike = fetch,
    private baseUrl = DEFAULT_BASE_URL,
    private timeoutMs = 10_000,
  ) {
    if (!NAME_RE.test(namespace)) {
      throw new StoreFault(
        "BAD_REQUEST",
        "Namespace must be 1–48 lowercase letters, digits, underscores, or hyphens.",
        400,
      );
    }
  }

  private url(key?: string): string {
    const root = `${this.baseUrl.replace(/\/$/, "")}/kv/${encodeURIComponent(this.namespace)}`;
    return key === undefined ? root : `${root}/${encodeURIComponent(key)}`;
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetcher(url, { ...init, cache: "no-store", signal: controller.signal });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unknown network error";
      throw new StoreFault(
        "UNAVAILABLE",
        "Technocore could not be reached. No remote change was confirmed.",
        503,
        reason,
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  private async fault(response: Response): Promise<never> {
    const body = await response.text();
    const detail = shortDetail(body);
    if (response.status === 400) {
      throw new StoreFault("BAD_REQUEST", "Technocore rejected the request as malformed.", 400, detail);
    }
    if (response.status === 403) {
      throw new StoreFault(
        "FORBIDDEN",
        "Technocore refused this write for the selected namespace.",
        403,
        detail,
      );
    }
    if (response.status === 404) {
      throw new StoreFault("NOT_FOUND", "The requested Technocore note was not found.", 404, detail);
    }
    if (response.status === 409) {
      throw new StoreFault(
        "CONFLICT",
        "Technocore rejected the conditional write because the value changed.",
        409,
        detail,
        extractConflictValue(body),
      );
    }
    if (response.status === 429) {
      const limited = rateLimitMessage(response, body);
      throw new StoreFault("RATE_LIMITED", limited.message, 429, detail, undefined, limited.retryAfter);
    }
    if (response.status === 503 || response.status >= 500) {
      throw new StoreFault(
        "UNAVAILABLE",
        "Technocore is temporarily unavailable. No remote change was confirmed.",
        503,
        detail,
      );
    }
    throw new StoreFault(
      "REMOTE_ERROR",
      `Technocore returned unexpected HTTP ${response.status}.`,
      502,
      detail,
    );
  }

  async status(): Promise<void> {
    const response = await this.request(`${this.baseUrl.replace(/\/$/, "")}/healthz`, {
      method: "GET",
      headers: { Accept: "text/plain" },
    });
    if (!response.ok) await this.fault(response);
    if ((await response.text()).trim() !== "ok") {
      throw new StoreFault("UNAVAILABLE", "Technocore returned an unexpected health response.", 503);
    }
  }

  async get(key: string): Promise<string | null> {
    const response = await this.request(this.url(key), {
      method: "GET",
      headers: { Accept: "text/plain" },
    });
    if (response.status === 404) return null;
    if (!response.ok) await this.fault(response);
    return extractNoteValue(await response.text());
  }

  async listKeys(): Promise<string[]> {
    const response = await this.request(this.url(), {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) await this.fault(response);
    const body = await response.text();
    try {
      const value = JSON.parse(body) as { keys?: unknown };
      if (Array.isArray(value.keys) && value.keys.every((key) => typeof key === "string")) {
        return [...value.keys].sort();
      }
    } catch {
      // The documented text response remains a supported fallback.
    }
    const prefix = `/kv/${this.namespace}/`;
    return body
      .split(/\r?\n/)
      .filter((line) => line.startsWith(prefix))
      .map((line) => line.slice(prefix.length))
      .filter((key) => NAME_RE.test(key))
      .sort();
  }

  async put(
    key: string,
    value: string,
    condition: { ifAbsent: true } | { expected: string },
  ): Promise<void> {
    const payload =
      "ifAbsent" in condition
        ? { value, if_absent: true }
        : { value, if: condition.expected };
    const response = await this.request(this.url(key), {
      method: "POST",
      headers: { Accept: "text/plain", "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) await this.fault(response);
  }
}
