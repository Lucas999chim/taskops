"use client";

import { Alert } from "antd";
import { useEffect, useState } from "react";

const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://127.0.0.1:8765";

type ProbeState = "loading" | "ok" | "error";

export function HealthProbe() {
  const [state, setState] = useState<ProbeState>("loading");
  const [detail, setDetail] = useState("Requesting /health");

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${apiBase}/health`, { signal: controller.signal })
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
      <Alert type="info" showIcon title="Checking the API" description={`${apiBase}/health`} />
    );
  }

  if (state === "ok") {
    return (
      <Alert
        type="success"
        showIcon
        title="API is reachable"
        description={`${apiBase}/health → ${detail}`}
      />
    );
  }

  return (
    <Alert
      type="error"
      showIcon
      title="API health check failed"
      description={`Request to ${apiBase}/health failed: ${detail}. Start the API as described in the README.`}
    />
  );
}
