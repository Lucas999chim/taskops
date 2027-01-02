import { NextResponse } from "next/server";

import {
  DEFAULT_AUTH_PROBE_TIMEOUT_MS,
  applyPrivateNoStore,
  backendBase,
  clientIp,
  upstreamErrorResponse,
  upstreamFetch,
  upstreamTimeoutMs,
} from "@/lib/bff";
import { isPublishedOperation, isSafePathSegments } from "@/lib/apiDocs";

const FORWARDED_REQUEST_HEADERS = ["accept", "accept-language", "content-type"] as const;
const FORWARDED_RESPONSE_HEADERS = [
  "content-disposition",
  "content-length",
  "content-type",
  "retry-after",
] as const;

/**
 * API reference "Try it out" bridge for the public docs page.
 *
 * Calls are restricted to the operations currently selected in the public
 * schema. The bridge never reads the viewer's session cookie and forwards no
 * credentials of its own, so an internal endpoint enabled in the reference
 * still answers 401/403 unless the caller supplies a valid bearer token.
 */
async function proxy(request: Request, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  if (!isSafePathSegments(path)) {
    const response = NextResponse.json({ detail: "not found" }, { status: 404 });
    applyPrivateNoStore(response.headers);
    return response;
  }
  const backendPath = `/${path.join("/")}`;
  let published: unknown;
  try {
    published = await fetchPublishedSpec(request.signal);
  } catch (error) {
    return upstreamErrorResponse(error);
  }
  if (!isPublishedOperation(request.method, backendPath, published)) {
    const response = NextResponse.json({ detail: "not found" }, { status: 404 });
    applyPrivateNoStore(response.headers);
    return response;
  }

  const url = new URL(request.url);
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const authorization = request.headers.get("authorization");
  if (authorization) headers.set("authorization", authorization);
  headers.set("x-real-ip", clientIp(request));

  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const body = hasBody ? await request.arrayBuffer() : undefined;
  let upstream: Response;
  try {
    upstream = await upstreamFetch(
      `${backendBase()}${backendPath}${url.search}`,
      {
        method: request.method,
        headers,
        body,
        cache: "no-store",
        redirect: "manual",
      },
      { signal: request.signal },
    );
  } catch (error) {
    return upstreamErrorResponse(error);
  }

  const responseHeaders = new Headers();
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  applyPrivateNoStore(responseHeaders);
  return new NextResponse(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

/**
 * Read the public schema on every call so an Admin save applies to the next
 * Try-it-out request without a restart or a stale client-side whitelist.
 */
async function fetchPublishedSpec(signal?: AbortSignal): Promise<unknown> {
  const upstream = await upstreamFetch(
    `${backendBase()}/openapi.json`,
    {
      headers: { accept: "application/json" },
      cache: "no-store",
      redirect: "manual",
    },
    { timeoutMs: upstreamTimeoutMs(DEFAULT_AUTH_PROBE_TIMEOUT_MS), signal },
  );
  if (upstream.status === 404) return null;
  if (!upstream.ok) {
    throw new Error(`Upstream OpenAPI schema returned HTTP ${upstream.status}`);
  }
  return await upstream.json();
}

export async function GET(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxy(request, context);
}

export async function HEAD(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxy(request, context);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxy(request, context);
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxy(request, context);
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxy(request, context);
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxy(request, context);
}
