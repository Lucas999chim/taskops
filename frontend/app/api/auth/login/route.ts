import { NextResponse } from "next/server";

import {
  SESSION_COOKIE,
  applyPrivateNoStore,
  backendBase,
  clientIp,
  isSameOrigin,
  sessionCookieOptions,
  upstreamErrorResponse,
  upstreamFetch,
} from "@/lib/bff";

export async function POST(request: Request) {
  if (!isSameOrigin(request)) {
    const response = NextResponse.json(
      { detail: "cross-origin request rejected" },
      { status: 403 },
    );
    applyPrivateNoStore(response.headers);
    return response;
  }
  const body = await request.text();
  let upstream: Response;
  try {
    upstream = await upstreamFetch(
      `${backendBase()}/auth/login`,
      {
        method: "POST",
        headers: {
          "content-type": request.headers.get("content-type") ?? "application/json",
          "x-real-ip": clientIp(request),
        },
        body,
        cache: "no-store",
      },
      { signal: request.signal },
    );
  } catch (error) {
    return upstreamErrorResponse(error);
  }
  const payload: unknown = await upstream.json().catch(() => null);
  if (!upstream.ok) {
    const response = NextResponse.json(
      payload ?? { detail: "Sign-in failed" },
      { status: upstream.status },
    );
    const retryAfter = upstream.headers.get("retry-after");
    if (retryAfter) response.headers.set("Retry-After", retryAfter);
    applyPrivateNoStore(response.headers);
    return response;
  }
  const record = (payload ?? {}) as Record<string, unknown>;
  const token = typeof record.token === "string" ? record.token : "";
  if (!token) {
    const response = NextResponse.json({ detail: "Sign-in failed" }, { status: 502 });
    applyPrivateNoStore(response.headers);
    return response;
  }
  const response = NextResponse.json({
    username: record.username,
    role: record.role,
    auth_source: record.auth_source,
  });
  applyPrivateNoStore(response.headers);
  response.cookies.set(SESSION_COOKIE, token, sessionCookieOptions(request));
  return response;
}
