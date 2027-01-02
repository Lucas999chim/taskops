import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import {
  DEFAULT_AUTH_PROBE_TIMEOUT_MS,
  SESSION_COOKIE,
  applyPrivateNoStore,
  backendBase,
  clearedSessionCookieOptions,
  clientIp,
  upstreamFetch,
  upstreamTimeoutMs,
} from "@/lib/bff";

/**
 * Non-401 session probe for public pages such as /api-docs.
 *
 * Anonymous readers get a normal 200 `{ authenticated: false, user: null }`
 * instead of triggering a browser console 401 from /api/auth/me. When a
 * cookie exists, an expired or rejected session is cleared server-side and
 * reported the same way.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) {
    const response = NextResponse.json({ authenticated: false, user: null });
    applyPrivateNoStore(response.headers);
    return response;
  }
  try {
    const upstream = await upstreamFetch(
      `${backendBase()}/auth/me`,
      {
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          "x-real-ip": clientIp(request),
        },
        cache: "no-store",
        redirect: "manual",
      },
      {
        timeoutMs: upstreamTimeoutMs(DEFAULT_AUTH_PROBE_TIMEOUT_MS),
        signal: request.signal,
      },
    );
    if (upstream.status === 401 || upstream.status === 403) {
      const response = NextResponse.json({ authenticated: false, user: null });
      applyPrivateNoStore(response.headers);
      if (upstream.status === 401) {
        response.cookies.set(SESSION_COOKIE, "", clearedSessionCookieOptions(request));
      }
      return response;
    }
    const body: unknown = await upstream.json().catch(() => null);
    if (!upstream.ok || !body || typeof body !== "object") {
      const response = NextResponse.json({ authenticated: false, user: null });
      applyPrivateNoStore(response.headers);
      return response;
    }
    const response = NextResponse.json({ authenticated: true, user: body });
    const responseUser = upstream.headers.get("x-taskops-user");
    if (responseUser) response.headers.set("x-taskops-user", responseUser);
    applyPrivateNoStore(response.headers);
    return response;
  } catch {
    const response = NextResponse.json({ authenticated: false, user: null });
    applyPrivateNoStore(response.headers);
    return response;
  }
}
