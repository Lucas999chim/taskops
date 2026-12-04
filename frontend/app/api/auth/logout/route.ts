import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import {
  SESSION_COOKIE,
  applyPrivateNoStore,
  backendBase,
  clearedSessionCookieOptions,
  clientIp,
  isSameOrigin,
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
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (token) {
    try {
      await fetch(`${backendBase()}/auth/logout`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "x-real-ip": clientIp(request),
        },
        cache: "no-store",
      });
    } catch {
      // Clearing the cookie still ends the browser session.
    }
  }
  const response = new NextResponse(null, { status: 204 });
  applyPrivateNoStore(response.headers);
  response.cookies.set(SESSION_COOKIE, "", clearedSessionCookieOptions(request));
  return response;
}
