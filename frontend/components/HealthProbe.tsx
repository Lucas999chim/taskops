"use client";

import { Alert } from "@/components/ui/kit";
import { useEffect, useState } from "react";

import { apiFetch } from "@/lib/api";
import {
  oracleDriverModeLabel,
  readOracleDriverMode,
  type OracleDriverMode,
} from "@/lib/systemSettings";

const PROBE_URL = "/api/health";
const SYSTEM_HEALTH_URL = "/admin/system-health";

type ProbeState = "loading" | "ok" | "error";

export function HealthProbe() {
  const [state, setState] = useState<ProbeState>("loading");
  const [detail, setDetail] = useState("Requesting /health");

  useEffect(() => {
    const controller = new AbortController();
    apiFetch("/health", { signal: controller.signal })
      .then(async (response) => {
        const text = await response.text();
        if (!response.ok) {
          throw new Error(`${response.status} ${text}`);
        }
        setDetail(text);
        setState("ok");
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setDetail(error instanceof Error ? error.message : "Request failed");
        setState("error");
      });
    return () => controller.abort();
  }, []);

  if (state === "loading") {
    return (
      <Alert type="info" showIcon title="Checking the API" description={PROBE_URL} />
    );
  }

  if (state === "ok") {
    return (
      <Alert
        type="success"
        showIcon
        title="API is reachable"
        description={`${PROBE_URL} → ${detail}`}
      />
    );
  }

  return (
    <Alert
      type="error"
      showIcon
      title="API health check failed"
      description={`Request to ${PROBE_URL} failed: ${detail}. Start the API as described in the README.`}
    />
  );
}

export function OracleDriverStatus() {
  const [mode, setMode] = useState<OracleDriverMode | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    apiFetch(SYSTEM_HEALTH_URL, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`${response.status}`);
        }
        const parsed = readOracleDriverMode(await response.json().catch(() => null));
        if (!parsed) {
          throw new Error("unexpected payload");
        }
        setMode(parsed);
        setFailed(false);
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setFailed(true);
      });
    return () => controller.abort();
  }, []);

  return (
    <div
      data-testid="oracle-driver-status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface-2/50 px-3 py-2 text-xs"
    >
      <div className="min-w-0">
        <span className="font-medium text-foreground">Oracle driver mode</span>
        <span className="ml-2 text-fg-muted">
          Configure ORACLE_CLIENT_LIB_DIR to enable Thick mode for Oracle 11g.
        </span>
      </div>
      <span
        data-testid="oracle-driver-mode-pill"
        className={
          mode === "thick"
            ? "inline-flex h-5 items-center rounded-full border border-emerald-300 bg-emerald-50 px-2 text-[11px] font-semibold text-emerald-800 dark:border-emerald-500/40 dark:bg-emerald-500/10 dark:text-emerald-300"
            : "inline-flex h-5 items-center rounded-full border border-border bg-surface px-2 text-[11px] font-semibold text-fg-secondary"
        }
      >
        {mode ? oracleDriverModeLabel(mode) : failed ? "Unavailable" : "Loading…"}
      </span>
    </div>
  );
}
