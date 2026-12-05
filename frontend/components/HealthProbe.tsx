"use client";

import { Alert } from "@/components/ui/kit";
import { useEffect, useState } from "react";

import { apiFetch } from "@/lib/api";

const PROBE_URL = "/api/health";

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
