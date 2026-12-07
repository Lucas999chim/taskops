import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

export function middleware(request: NextRequest) {
  const token = request.cookies.get("session")?.value;
  const path = request.nextUrl.pathname;
  const isLogin = path === "/login";
  const isApiDocs = path === "/api-docs" || path.startsWith("/api-docs/");
  if (!token && !isLogin && !isApiDocs) {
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
