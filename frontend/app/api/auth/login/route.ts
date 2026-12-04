import { NextResponse } from "next/server";

import {
  SESSION_COOKIE,
  backendBase,
  isSameOrigin,
  sessionCookieOptions,
} from "@/lib/bff";

export async function POST(request: Request) {
  if (!isSameOrigin(request)) {
    return NextResponse.json({ detail: "cross-origin request rejected" }, { status: 403 });
  }
  const body = await request.text();
  const upstream = await fetch(`${backendBase()}/auth/login`, {
    method: "POST",
    headers: { "content-type": request.headers.get("content-type") ?? "application/json" },
    body,
    cache: "no-store",
  });
  const payload: unknown = await upstream.json().catch(() => null);
  if (!upstream.ok) {
    const response = NextResponse.json(
      payload ?? { detail: "Sign-in failed" },
      { status: upstream.status },
    );
    const retryAfter = upstream.headers.get("retry-after");
    if (retryAfter) response.headers.set("Retry-After", retryAfter);
    return response;
  }
  const record = (payload ?? {}) as Record<string, unknown>;
  const token = typeof record.token === "string" ? record.token : "";
  if (!token) {
    return NextResponse.json({ detail: "Sign-in failed" }, { status: 502 });
  }
  const response = NextResponse.json({
    username: record.username,
    role: record.role,
    auth_source: record.auth_source,
  });
  response.cookies.set(SESSION_COOKIE, token, sessionCookieOptions(request));
  return response;
}
