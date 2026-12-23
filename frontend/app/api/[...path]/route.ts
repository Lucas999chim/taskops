import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import {
  SESSION_COOKIE,
  applyPrivateNoStore,
  backendBase,
  clearedSessionCookieOptions,
  clientIp,
  forwardedBrowserHeaders,
  isPublicBffRequest,
  isSameOrigin,
  isStateChanging,
} from "@/lib/bff";

const FORWARDED_RESPONSE_HEADERS = [
  "cache-control",
  "content-disposition",
  "content-length",
  "content-type",
  "etag",
  "last-modified",
  "retry-after",
  "x-content-type-options",
];

async function proxy(request: Request): Promise<NextResponse> {
  if (isStateChanging(request.method) && !isSameOrigin(request)) {
    const response = NextResponse.json(
      { detail: "cross-origin request rejected" },
      { status: 403 },
    );
    applyPrivateNoStore(response.headers);
    return response;
  }
  const url = new URL(request.url);
  // The public environment badge is the only route the login screen needs
  // before a session exists; it never receives a session credential.
  const publicRequest = isPublicBffRequest(request.method, url.pathname);
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token && !publicRequest) {
    const response = NextResponse.json({ detail: "not authenticated" }, { status: 401 });
    applyPrivateNoStore(response.headers);
    return response;
  }
  // /api is a BFF prefix; the backend sees the path without it.
  const target = `${backendBase()}${url.pathname.slice(4)}${url.search}`;
  const headers = forwardedBrowserHeaders(request);
  if (!publicRequest && token) {
    headers.set("authorization", `Bearer ${token}`);
    headers.set("x-real-ip", clientIp(request));
  }
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const upstream = await fetch(target, {
    method: request.method,
    headers,
    body: hasBody ? await request.arrayBuffer() : undefined,
    cache: "no-store",
    redirect: "manual",
  });
  const responseHeaders = new Headers();
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  // Authenticated payloads must not land in a shared or browser cache, even
  // when the backend sets a cacheable header on the upstream response. The
  // public versioned brand icon keeps its explicit browser cache policy;
  // every other BFF response stays private and no-store.
  const preservesPublicIconCache =
    publicRequest &&
    url.pathname === "/api/system/brand-icon" &&
    responseHeaders.has("cache-control");
  if (!preservesPublicIconCache) {
    applyPrivateNoStore(responseHeaders);
  }
  const response = new NextResponse(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
  if (upstream.status === 401) {
    response.cookies.set(SESSION_COOKIE, "", clearedSessionCookieOptions(request));
  }
  return response;
}

export async function GET(request: Request) {
  return proxy(request);
}

export async function HEAD(request: Request) {
  return proxy(request);
}

export async function POST(request: Request) {
  return proxy(request);
}

export async function PUT(request: Request) {
  return proxy(request);
}

export async function PATCH(request: Request) {
  return proxy(request);
}

export async function DELETE(request: Request) {
  return proxy(request);
}
