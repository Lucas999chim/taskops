"use client";

import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";

import { ScalarApiReference } from "@/components/ScalarApiReference";
import { useTheme } from "@/components/theme-provider";
import { ThemeToggle } from "@/components/theme-toggle";
import {
  INTEGRATION_OPERATION_COUNT,
  countOperations,
  docsServerUrl,
  type DocsScope,
} from "@/lib/apiDocs";
import { useEnvDocumentTitle, useSystemEnv } from "@/lib/envBadge";
import {
  readStoredReturnPath,
  resolveApiDocsReturnPath,
} from "@/lib/returnPath";
import { isGlobalAdmin, type SessionUser } from "@/lib/session";

type LoadStatus = "loading" | "ready" | "error";

const subscribeNoop = () => () => undefined;

export function ApiDocsView() {
  const { resolvedTheme } = useTheme();
  const env = useSystemEnv();
  useEnvDocumentTitle(env?.environment_label ?? "", env?.workspace_name);
  const [admin, setAdmin] = useState(false);
  const [viewer, setViewer] = useState<SessionUser | null>(null);
  const [scope, setScope] = useState<DocsScope>("integration");
  const [spec, setSpec] = useState<Record<string, unknown> | null>(null);
  const [status, setStatus] = useState<LoadStatus>("loading");
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const backHref = useSyncExternalStore(
    subscribeNoop,
    () =>
      resolveApiDocsReturnPath({
        search: window.location.search,
        referrer: document.referrer,
        origin: window.location.origin,
        stored: readStoredReturnPath(),
      }),
    () => "/",
  );

  useEffect(() => {
    let cancelled = false;

    async function bootstrap() {
      let me: SessionUser | null = null;
      try {
        const response = await fetch("/api/auth/session", {
          credentials: "same-origin",
          cache: "no-store",
        });
        if (response.ok) {
          const body: unknown = await response.json().catch(() => null);
          if (body && typeof body === "object" && "user" in body) {
            const candidate = (body as { user?: unknown }).user;
            if (candidate && typeof candidate === "object") me = candidate as SessionUser;
          }
        }
      } catch {
        // Anonymous readers still get the public Integration schema.
      }
      if (cancelled) return;

      const isAdmin = isGlobalAdmin(me);
      const initial: DocsScope = isAdmin ? "full" : "integration";
      setViewer(me);
      setAdmin(isAdmin);
      try {
        const schema = await fetchSchema(initial);
        if (cancelled) return;
        setScope(initial);
        setSpec(schema);
        setStatus("ready");
      } catch (caught) {
        if (cancelled) return;
        setError(caught instanceof Error ? caught.message : "The API schema is unavailable.");
        setStatus("error");
      }
    }

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, []);

  async function selectScope(next: DocsScope) {
    // Wait for bootstrap to finish so it cannot overwrite the chosen scope.
    if (status !== "ready" || next === scope || switching) return;
    setSwitching(true);
    setError(null);
    try {
      const schema = await fetchSchema(next);
      setScope(next);
      setSpec(schema);
      setStatus("ready");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The API schema is unavailable.");
    } finally {
      setSwitching(false);
    }
  }

  const renderedSpec = useMemo(() => {
    if (!spec) return null;
    return {
      ...spec,
      servers: [
        {
          url: docsServerUrl(scope),
          description:
            scope === "full" ? "TaskOps session BFF" : "TaskOps Integration API",
        },
      ],
    };
  }, [spec, scope]);

  const operations = spec ? countOperations(spec) : INTEGRATION_OPERATION_COUNT;
  const badge =
    scope === "full"
      ? "Full API (Admin)"
      : `Integration API (Public · ${operations} endpoints)`;

  return (
    <div className="flex h-dvh min-h-0 w-full flex-col bg-background">
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-3 border-b border-border bg-background px-4 py-3 md:px-6">
        <div className="min-w-0">
          <p className="text-[11px] font-medium uppercase tracking-[0.18em] text-fg-muted">
            TaskOps developer
          </p>
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            API Reference
          </h1>
        </div>

        <div className="ml-auto flex flex-wrap items-center justify-end gap-3">
          {admin ? (
            <div
              className="inline-flex rounded-lg border border-border bg-surface-2 p-1"
              role="group"
              aria-label="Schema scope"
            >
              <ScopeButton
                active={scope === "full"}
                disabled={status !== "ready" || switching}
                onClick={() => void selectScope("full")}
              >
                Full API
              </ScopeButton>
              <ScopeButton
                active={scope === "integration"}
                disabled={status !== "ready" || switching}
                onClick={() => void selectScope("integration")}
              >
                Integration API
              </ScopeButton>
            </div>
          ) : viewer ? (
            <p className="text-sm text-fg-secondary">
              Signed in as{" "}
              <span className="font-medium text-foreground">{viewer.username}</span>. The
              full API requires a global admin role.
            </p>
          ) : null}

          {viewer ? (
            <Link
              href={backHref}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border bg-surface px-3 text-xs font-medium text-foreground shadow-sm outline-none transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              Back to TaskOps
            </Link>
          ) : null}

          {switching ? (
            <span className="text-xs text-fg-muted">Switching schema…</span>
          ) : null}

          <ThemeToggle />

          <span
            className={`inline-flex shrink-0 items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium ${
              scope === "full"
                ? "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-200"
                : "border-sky-300 bg-sky-50 text-sky-800 dark:border-sky-800 dark:bg-sky-950 dark:text-sky-200"
            }`}
          >
            <span
              className={`size-1.5 rounded-full ${
                scope === "full" ? "bg-emerald-500" : "bg-sky-500"
              }`}
              aria-hidden="true"
            />
            {badge}
          </span>
        </div>
      </header>

      {error ? (
        <p
          className="shrink-0 border-b border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive md:px-6"
          role="alert"
        >
          {error}
        </p>
      ) : null}

      {renderedSpec ? (
        <div className="min-h-0 flex-1">
          <ScalarApiReference
            spec={renderedSpec}
            dark={resolvedTheme === "dark"}
          />
        </div>
      ) : status === "error" ? null : (
        <div
          className="grid min-h-0 flex-1 place-items-center text-sm text-fg-muted"
          role="status"
        >
          Loading the API reference…
        </div>
      )}
    </div>
  );
}

async function fetchSchema(scope: DocsScope): Promise<Record<string, unknown>> {
  const response = await fetch(`/api/openapi.json?scope=${scope}`, {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(
      response.status === 403
        ? "The full API schema requires a global admin session."
        : "The API schema is unavailable.",
    );
  }
  const body: unknown = await response.json();
  if (!body || typeof body !== "object") {
    throw new Error("The API schema is unavailable.");
  }
  return body as Record<string, unknown>;
}

function ScopeButton({
  active,
  disabled,
  onClick,
  children,
}: {
  active: boolean;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={`rounded-md px-3 py-1.5 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-60 ${
        active
          ? "bg-surface text-foreground shadow-sm"
          : "text-fg-secondary hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}
