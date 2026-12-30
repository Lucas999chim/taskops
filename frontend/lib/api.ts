import {
  clearQueryCache,
  invalidateQueryCacheForMutation,
  observeQueryCacheResponseUser,
} from "@/lib/queryCache";
import { isSessionEnding } from "@/lib/session";

export function apiUrl(path: string) {
  return `/api${path}`;
}

export function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  return fetch(apiUrl(path), {
    ...init,
    credentials: "same-origin",
  }).then((response) => {
    const responseUser = response.headers.get("X-TaskOps-User");
    if (responseUser) {
      observeQueryCacheResponseUser(responseUser);
    }
    if (response.status === 401 && !path.startsWith("/auth/login")) {
      clearQueryCache();
      if (
        typeof window !== "undefined" &&
        !isSessionEnding() &&
        !window.location.pathname.startsWith("/login")
      ) {
        const loginUrl = new URL("/login", window.location.origin);
        window.location.assign(loginUrl.href);
      }
    } else if (response.ok && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      invalidateQueryCacheForMutation(path, method);
    }
    return response;
  });
}
