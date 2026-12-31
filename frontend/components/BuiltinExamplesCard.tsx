"use client";

import { useCallback, useEffect, useState } from "react";

import { App, Switch, Typography } from "@/components/ui/kit";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import { examplesToggleMessage, readExamplesSetting } from "@/lib/systemSettings";

async function explain(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => null);
  if (body && typeof body === "object" && "detail" in body) {
    const detail = (body as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail.trim() !== "") return detail;
  }
  return `Request failed (${response.status})`;
}

export function BuiltinExamplesCard({ embedded = false }: { embedded?: boolean } = {}) {
  const { message } = App.useApp();
  const [show, setShow] = useState(true);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const response = await apiFetch("/admin/settings/examples");
    if (!response.ok) {
      setError(await explain(response));
      setLoading(false);
      return;
    }
    const value = readExamplesSetting(await response.json().catch(() => null));
    if (value === null) {
      setError("The server returned an unexpected setting");
    } else {
      setShow(value);
      setError(null);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
  }, [load]);

  async function toggle(next: boolean) {
    setSaving(true);
    try {
      const response = await apiFetch("/admin/settings/examples", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ show_builtin_examples: next }),
      });
      if (!response.ok) {
        message.error(await explain(response));
        return;
      }
      const value = readExamplesSetting(await response.json().catch(() => null));
      const applied = value ?? next;
      setShow(applied);
      setError(null);
      message.success(examplesToggleMessage(applied));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      data-testid="builtin-examples-card"
      className={cn(
        "p-4",
        embedded
          ? "border-b border-border"
          : "rounded-lg border border-border bg-card",
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Typography.Title level={3} className="m-0 text-base">
            Built-in examples
          </Typography.Title>
          <Typography.Paragraph type="secondary" className="mt-1 mb-0 text-sm">
            Twelve ready-to-run demo tasks in the <strong>Examples</strong> folder. Hiding them
            takes effect immediately in Tasks, the Explorer, and the dashboard; the tasks and
            their run history are kept. No container restart is needed.
          </Typography.Paragraph>
        </div>
        <label className="flex shrink-0 items-center gap-2 text-sm">
          <span>Show built-in examples</span>
          <Switch
            aria-label="Show built-in examples"
            checked={show}
            disabled={loading || saving}
            onChange={(next) => void toggle(next)}
          />
        </label>
      </div>
      {error ? (
        <Typography.Text type="danger" className="mt-2 block text-xs">
          {error}
        </Typography.Text>
      ) : null}
    </section>
  );
}
