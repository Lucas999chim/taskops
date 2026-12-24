// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiDocsView } from "@/components/ApiDocsView";

vi.mock("@/components/ScalarApiReference", () => ({
  ScalarApiReference: ({ spec }: { spec: Record<string, unknown> }) => (
    <div data-testid="scalar-spec">
      {Object.keys((spec.paths as Record<string, unknown>) ?? {}).length} paths
    </div>
  ),
}));

vi.mock("@/components/theme-provider", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}));

vi.mock("@/components/theme-toggle", () => ({
  ThemeToggle: () => null,
}));

vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    ...props
  }: {
    children?: ReactNode;
    href: string;
    [key: string]: unknown;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response;
}

const FULL_SCHEMA = { paths: { "/a": { get: {} }, "/b": { get: {} }, "/c": { get: {} } } };
const INTEGRATION_SCHEMA = { paths: { "/a": { get: {} }, "/b": { get: {} } } };

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function button(label: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll("button")).find(
    (item) => item.textContent?.trim() === label,
  );
  if (!found) throw new Error(`button not found: ${label}`);
  return found;
}

describe("ApiDocsView schema scope", () => {
  let container: HTMLDivElement;
  let root: Root;
  let pendingFull: ReturnType<typeof deferred<Response>>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    pendingFull = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/auth/session") {
          return jsonResponse({
            authenticated: true,
            user: {
              username: "admin",
              role: "admin",
              auth_source: "local",
              is_global_admin: true,
            },
          });
        }
        if (url === "/api/openapi.json?scope=full") {
          return pendingFull.promise;
        }
        if (url === "/api/openapi.json?scope=integration") {
          return jsonResponse(INTEGRATION_SCHEMA);
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("ignores scope clicks until the initial schema finishes loading", async () => {
    act(() => root.render(<ApiDocsView />));
    await flush();

    // The admin scope buttons render while the full schema is still pending.
    expect(button("Integration API").disabled).toBe(true);
    expect(button("Full API").disabled).toBe(true);

    // A click before bootstrap completes must not race the initial load.
    act(() => button("Integration API").click());
    await flush();
    expect(button("Integration API").disabled).toBe(true);

    await act(async () => {
      pendingFull.resolve(jsonResponse(FULL_SCHEMA));
      await pendingFull.promise;
    });
    await flush();
    expect(button("Integration API").disabled).toBe(false);
    expect(button("Full API").getAttribute("aria-pressed")).toBe("true");
    expect(document.body.textContent).toContain("Full API (Admin)");

    act(() => button("Integration API").click());
    await flush();
    expect(button("Integration API").getAttribute("aria-pressed")).toBe("true");
    expect(button("Full API").getAttribute("aria-pressed")).toBe("false");
    expect(document.body.textContent).toContain(
      "Integration API (Public · 2 endpoints)",
    );
    const backLink = Array.from(document.querySelectorAll("a")).find(
      (item) => item.textContent?.trim() === "Back to TaskOps",
    );
    expect(backLink?.getAttribute("href")).toBe("/");
  });

  it("shows Back to TaskOps for signed-in non-admin users", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/auth/session") {
          return jsonResponse({
            authenticated: true,
            user: {
              username: "runner",
              role: "user",
              auth_source: "local_user",
              is_global_admin: false,
            },
          });
        }
        if (url === "/api/openapi.json?scope=integration") {
          return jsonResponse(INTEGRATION_SCHEMA);
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    act(() => root.render(<ApiDocsView />));
    await flush();

    expect(document.body.textContent).toContain("Signed in as runner");
    const backLink = Array.from(document.querySelectorAll("a")).find(
      (item) => item.textContent?.trim() === "Back to TaskOps",
    );
    expect(backLink?.getAttribute("href")).toBe("/");
  });

  it("loads the public schema for anonymous readers without login prompt or Back button", async () => {
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        requests.push(url);
        if (url === "/api/auth/session") {
          return jsonResponse({ authenticated: false, user: null });
        }
        if (url === "/api/openapi.json?scope=integration") {
          return jsonResponse(INTEGRATION_SCHEMA);
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );

    act(() => root.render(<ApiDocsView />));
    await flush();

    expect(requests).not.toContain("/api/auth/me");
    expect(document.body.textContent).toContain("Integration API (Public · 2 endpoints)");
    expect(document.body.textContent).not.toContain("Sign in as a global admin");
    expect(document.body.textContent).not.toContain("Back to TaskOps");
    expect(document.querySelector('[data-testid="scalar-spec"]')?.textContent).toBe("2 paths");
  });
});
