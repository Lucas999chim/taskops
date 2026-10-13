"use client";

import { Alert } from "antd";
import { useEffect, useState } from "react";

const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://127.0.0.1:8765";

type ProbeState = "loading" | "ok" | "error";

export function HealthProbe() {
  const [state, setState] = useState<ProbeState>("loading");
  const [detail, setDetail] = useState("正在请求 /health");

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
        setDetail(error instanceof Error ? error.message : "请求失败");
        setState("error");
      });
    return () => controller.abort();
  }, []);

  if (state === "loading") {
    return (
      <Alert type="info" showIcon title="正在检查 API" description={`${apiBase}/health`} />
    );
  }

  if (state === "ok") {
    return (
      <Alert
        type="success"
        showIcon
        title="API 可访问"
        description={`${apiBase}/health → ${detail}`}
      />
    );
  }

  return (
    <Alert
      type="error"
      showIcon
      title="API 健康检查失败"
      description={`请求 ${apiBase}/health 失败：${detail}。请按 README 启动 API。`}
    />
  );
}
