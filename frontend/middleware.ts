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
    return NextResponse.redirect(url);
  }
  if (token && isLogin) {
    const url = request.nextUrl.clone();
    url.pathname = "/tasks";
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  // /api/* is the BFF; it answers 401 itself and must not be redirected.
  matcher: ["/((?!api/|_next/static|_next/image|favicon.ico).*)"],
};
