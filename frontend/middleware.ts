import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

export function middleware(request: NextRequest) {
  const token = request.cookies.get("session")?.value;
  const path = request.nextUrl.pathname;
  const isLogin = path === "/login";
  const isApiDocs = path === "/api-docs" || path.startsWith("/api-docs/");
  // A route prefetch can still be in flight when the reader logs out. Redirecting
  // it to /login makes Next follow an RSC request for a different tree, which
  // surfaces as a 404. Let the router fetch render the (client-guarded) shell;
  // the real document navigation below still redirects.
  //
  // Next 16 strips its flight headers (rsc, next-router-prefetch,
  // next-router-segment-prefetch, ...) before middleware runs, so the prefetch
  // header is not visible here. next-url survives and is sent on every client
  // router fetch (prefetch, refresh, and navigation); keep the old prefetch
  // header check for runtimes that do not strip it.
  const isRouterFetch =
    request.headers.has("next-url") ||
    request.headers.get("next-router-prefetch") === "1";
  if (!token && !isLogin && !isApiDocs) {
    if (isRouterFetch) return NextResponse.next();
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    // Drop the protected page's query: a prefetch of /runs?dag_id=... must not
    // become a request for a login route that keeps unrelated search params.
    url.search = "";
    return NextResponse.redirect(url);
  }
  if (token && isLogin) {
    const url = request.nextUrl.clone();
    url.pathname = "/";
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  // /api/* is the BFF; it answers 401 itself and must not be redirected.
  matcher: ["/((?!api/|_next/static|_next/image|favicon.ico).*)"],
};
