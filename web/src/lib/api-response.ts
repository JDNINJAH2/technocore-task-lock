import { NextResponse } from "next/server";
import { StoreFault, TaskServiceError } from "@/lib/task-service";

export function apiError(error: unknown) {
  if (error instanceof TaskServiceError || error instanceof StoreFault) {
    return NextResponse.json(
      {
        ok: false,
        code: error.code,
        message: error.message,
        technicalDetail: error.technicalDetail,
      },
      { status: error.status },
    );
  }
  return NextResponse.json(
    {
      ok: false,
      code: "INTERNAL_ERROR",
      message: "The Task Board encountered an unexpected server error.",
    },
    { status: 500 },
  );
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  let value: unknown;
  try {
    value = await request.json();
  } catch {
    throw new TaskServiceError("BAD_REQUEST", "Request body must be valid JSON.", 400);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TaskServiceError("BAD_REQUEST", "Request body must be a JSON object.", 400);
  }
  return value as Record<string, unknown>;
}

export function requiredBodyString(body: Record<string, unknown>, field: string): string {
  if (typeof body[field] !== "string") {
    throw new TaskServiceError("BAD_REQUEST", `${field} must be a string.`, 400);
  }
  return body[field];
}

export function optionalBodyString(body: Record<string, unknown>, field: string): string | null {
  const value = body[field];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") {
    throw new TaskServiceError("BAD_REQUEST", `${field} must be a string or null.`, 400);
  }
  return value;
}
