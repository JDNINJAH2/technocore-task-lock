import { NextRequest, NextResponse } from "next/server";
import { apiError, readJsonObject, requiredBodyString } from "@/lib/api-response";
import { TaskService, TaskServiceError } from "@/lib/task-service";
import { TechnocoreClient } from "@/lib/technocore-client";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ taskId: string }> };

export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const { taskId } = await context.params;
    const namespace = request.nextUrl.searchParams.get("namespace") ?? "jdninjah2-task-lock";
    const task = await new TaskService(new TechnocoreClient(namespace)).show(taskId);
    return NextResponse.json({ ok: true, task });
  } catch (error) {
    return apiError(error);
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  try {
    const { taskId } = await context.params;
    const body = await readJsonObject(request);
    const namespace = requiredBodyString(body, "namespace");
    const action = requiredBodyString(body, "action");
    const did = requiredBodyString(body, "did");
    const service = new TaskService(new TechnocoreClient(namespace));

    if (action === "claim") {
      const task = await service.claim(taskId, did);
      return NextResponse.json({ ok: true, task, message: `${task.taskId} claimed by ${task.claimantDid}.` });
    }
    if (action === "complete" || action === "fail") {
      const detail = requiredBodyString(body, "detail");
      const finalState = action === "complete" ? "DONE" : "FAILED";
      const task = await service.finish(taskId, did, detail, finalState);
      return NextResponse.json({ ok: true, task, message: `${task.taskId} marked ${finalState} by ${task.claimantDid}.` });
    }
    throw new TaskServiceError("BAD_REQUEST", "action must be claim, complete, or fail.", 400);
  } catch (error) {
    return apiError(error);
  }
}
