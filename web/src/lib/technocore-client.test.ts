import { describe, expect, it, vi } from "vitest";
import { TechnocoreClient, extractConflictValue, extractNoteValue } from "@/lib/technocore-client";

function mockFetch(response: Response) {
  return vi.fn(async () => response) as unknown as typeof fetch;
}

describe("TechnocoreClient", () => {
  it("extracts the documented trust banner and budget trailer", () => {
    expect(extractNoteValue("# untrusted\n\n{\"state\":\"OPEN\"}\n# budget: reads")).toBe(
      '{"state":"OPEN"}',
    );
  });

  it("extracts the current value from a 409 response", () => {
    expect(
      extractConflictValue("condition failed; current value follows (16 chars):\n{\"state\":\"CLAIMED\"}"),
    ).toBe('{"state":"CLAIMED"}');
  });

  it("sends if_absent on creation", async () => {
    const fetcher = mockFetch(new Response("written", { status: 200 }));
    const client = new TechnocoreClient("test-lock", fetcher);
    await client.put("task-42", "OPEN", { ifAbsent: true });
    const [, init] = (fetcher as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(JSON.parse(init.body as string)).toEqual({ value: "OPEN", if_absent: true });
  });

  it("sends the exact previous value for compare-and-set", async () => {
    const fetcher = mockFetch(new Response("written", { status: 200 }));
    const client = new TechnocoreClient("test-lock", fetcher);
    await client.put("task-42", "CLAIMED", { expected: "OPEN" });
    const [, init] = (fetcher as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(JSON.parse(init.body as string)).toEqual({ value: "CLAIMED", if: "OPEN" });
  });

  it("surfaces 429 with retry guidance", async () => {
    const fetcher = mockFetch(
      new Response("rate limited; retry in 7 seconds", {
        status: 429,
        headers: { "Retry-After": "7" },
      }),
    );
    const client = new TechnocoreClient("test-lock", fetcher);
    await expect(client.get("task-42")).rejects.toMatchObject({
      code: "RATE_LIMITED",
      status: 429,
      retryAfter: "7",
    });
  });

  it("surfaces HTTP 503 as unavailable", async () => {
    const client = new TechnocoreClient(
      "test-lock",
      mockFetch(new Response("maintenance", { status: 503 })),
    );
    await expect(client.get("task-42")).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
  });

  it("surfaces network failures as unavailable", async () => {
    const fetcher = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const client = new TechnocoreClient("test-lock", fetcher);
    await expect(client.get("task-42")).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
  });
});
