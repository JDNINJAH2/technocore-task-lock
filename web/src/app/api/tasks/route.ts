import { NextRequest, NextResponse } from "next/server";
import { apiError, optionalBodyString, readJsonObject, requiredBodyString } from "@/lib/api-response";
import { TaskService } from "@/lib/task-service";
import { TechnocoreClient } from "@/lib/technocore-client";
import { TaskPriority } from "@/lib/task-model";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    const namespace = request.nextUrl.searchParams.get("namespace") ?? "jdninjah2-task-lock";
    const result = await new TaskService(new TechnocoreClient(namespace)).list();
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return apiError(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await readJsonObject(request);
    const namespace = requiredBodyString(body, "namespace");
    const taskId = requiredBodyString(body, "taskId");
    const description = requiredBodyString(body, "description");
    const priority = optionalBodyString(body, "priority") ?? "NORMAL";
    const deadline = optionalBodyString(body, "deadline");
    const task = await new TaskService(new TechnocoreClient(namespace)).create(
      taskId,
      description,
      priority as TaskPriority,
      deadline,
    );
    return NextResponse.json({ ok: true, task, message: `Task ${task.taskId} created as OPEN.` });
  } catch (error) {
    return apiError(error);
  }
}
