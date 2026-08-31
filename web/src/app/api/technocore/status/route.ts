import { NextRequest, NextResponse } from "next/server";
import { apiError } from "@/lib/api-response";
import { TechnocoreClient } from "@/lib/technocore-client";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  try {
    const namespace = request.nextUrl.searchParams.get("namespace") ?? "jdninjah2-task-lock";
    const client = new TechnocoreClient(namespace);
    await client.status();
    return NextResponse.json({ ok: true, state: "connected", namespace });
  } catch (error) {
    return apiError(error);
  }
}
