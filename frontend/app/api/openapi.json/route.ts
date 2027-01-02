import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import {
  DEFAULT_AUTH_PROBE_TIMEOUT_MS,
  SESSION_COOKIE,
  applyPrivateNoStore,
  backendBase,
  upstreamErrorResponse,
  upstreamFetch,
  upstreamTimeoutMs,
} from "@/lib/bff";

const SCOPES = new Set(["full", "integration"]);

/**
 * Public schema endpoint for /api-docs.
 *
 * The session cookie is optional: the backend decides between the full admin
 * schema and the eight public Integration operations. Keeping this route
 * outside /api/[...path] lets unauthenticated readers load the public schema.
 */
export async function GET(request: Request): Promise<Response> {
  const scope = new URL(request.url).searchParams.get("scope");
  if (scope !== null && !SCOPES.has(scope)) {
    const response = NextResponse.json({ detail: "invalid scope" }, { status: 400 });
    applyPrivateNoStore(response.headers);
    return response;
  }

  const target = new URL(`${backendBase()}/openapi.json`);
  if (scope !== null) target.searchParams.set("scope", scope);

  const headers = new Headers({ accept: "application/json" });
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (token) headers.set("authorization", `Bearer ${token}`);

  let upstream: Response;
  try {
    upstream = await upstreamFetch(
      target,
      {
        headers,
        cache: "no-store",
        redirect: "manual",
      },
      { timeoutMs: upstreamTimeoutMs(DEFAULT_AUTH_PROBE_TIMEOUT_MS), signal: request.signal },
    );
  } catch (error) {
    return upstreamErrorResponse(error);
  }
  const body = await upstream.arrayBuffer();
  const responseHeaders = new Headers({
    "content-type": upstream.headers.get("content-type") ?? "application/json",
  });
  applyPrivateNoStore(responseHeaders);
  return new NextResponse(body, { status: upstream.status, headers: responseHeaders });
}
