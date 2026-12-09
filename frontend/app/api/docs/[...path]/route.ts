import { NextResponse } from "next/server";

import { applyPrivateNoStore, backendBase, clientIp } from "@/lib/bff";
import { isIntegrationOperation } from "@/lib/apiDocs";

const FORWARDED_REQUEST_HEADERS = ["accept", "accept-language", "content-type"] as const;
const FORWARDED_RESPONSE_HEADERS = [
  "content-disposition",
  "content-length",
  "content-type",
  "retry-after",
] as const;

/**
 * Swagger UI "Try it out" bridge for the public Integration schema.
 *
 * Calls are restricted to the eight whitelisted operations and forwarded
 * without the viewer's session cookie, exactly like an external integration
 * caller. The service-account bearer token from the Authorize box travels in
 * the Authorization header.
 */
async function proxy(request: Request, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  const backendPath = `/${path.join("/")}`;
  if (!isIntegrationOperation(request.method, backendPath)) {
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
  const upstream = await fetch(`${backendBase()}${backendPath}${url.search}`, {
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
  applyPrivateNoStore(responseHeaders);
  return new NextResponse(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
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
