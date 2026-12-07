import { isSessionEnding } from "@/lib/session";

export function apiUrl(path: string) {
  return `/api${path}`;
}

export function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(apiUrl(path), {
    ...init,
    credentials: "same-origin",
  }).then((response) => {
    if (
      response.status === 401 &&
      !path.startsWith("/auth/login") &&
      typeof window !== "undefined" &&
      !isSessionEnding() &&
      !window.location.pathname.startsWith("/login")
    ) {
      const loginUrl = new URL("/login", window.location.origin);
      window.location.assign(loginUrl.href);
    }
    return response;
  });
}
