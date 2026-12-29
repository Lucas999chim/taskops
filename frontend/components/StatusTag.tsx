"use client";

import type { CSSProperties } from "react";

import { cn } from "@/lib/utils";

type Tone =
  | "queued"
  | "running"
  | "rescheduled"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "neutral";

const STATUS: Record<string, { label: string; tone: Tone }> = {
  queued: { label: "Queued", tone: "queued" },
  pending: { label: "Queued", tone: "queued" },
  running: { label: "Running", tone: "running" },
  rescheduled: { label: "Rescheduled", tone: "rescheduled" },
  success: { label: "Succeeded", tone: "succeeded" },
  succeeded: { label: "Succeeded", tone: "succeeded" },
  failed: { label: "Failed", tone: "failed" },
  cancelled: { label: "Cancelled", tone: "cancelled" },
  canceled: { label: "Cancelled", tone: "cancelled" },
};

function describe(status: string): { label: string; tone: Tone } {
  const known = STATUS[status.toLowerCase()];
  if (known) return known;
  const label = status
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
  return { label: label || "Unknown", tone: "neutral" };
}

export function StatusTag({
  status,
  className,
  testId,
}: {
  status: string;
  className?: string;
  testId?: string;
}) {
  const { label, tone } = describe(status);
  const colorTone =
    tone === "succeeded" ? "success" : tone === "neutral" ? "queued" : tone;
  const style: CSSProperties = {
    backgroundColor: `var(--tone-${colorTone}-bg)`,
    borderColor: `var(--tone-${colorTone}-border)`,
    color: `var(--tone-${colorTone}-text)`,
  };

  return (
    <span
      data-status={status}
      data-testid={testId}
      style={style}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2 py-px text-xs font-medium whitespace-nowrap align-middle",
        className,
      )}
    >
      <span
        aria-hidden="true"
        style={{ backgroundColor: `var(--tone-${colorTone}-dot)` }}
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          (tone === "running" || tone === "rescheduled") &&
            "animate-pulse motion-reduce:animate-none",
        )}
      />
      {label}
    </span>
  );
}
