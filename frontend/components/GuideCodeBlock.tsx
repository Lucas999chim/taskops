"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { copyText } from "@/lib/clipboard";
import type { GuideCodeExample } from "@/lib/operatorGuide";
import { cn } from "@/lib/utils";

export function GuideCodeBlock({
  example,
  className,
  compact = false,
}: {
  example: GuideCodeExample;
  className?: string;
  compact?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  async function copy() {
    const ok = await copyText(example.code);
    if (!ok) return;
    setCopied(true);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <figure
      className={cn(
        "guide-example min-w-0 overflow-hidden rounded-lg border border-border bg-surface-2/60",
        className,
      )}
      data-testid="guide-example"
    >
      <div className="flex flex-wrap items-start justify-between gap-2 px-3 py-2">
        <div className="min-w-0">
          <figcaption className="text-xs font-semibold text-foreground">{example.title}</figcaption>
          {!compact && example.description ? (
            <p className="mt-0.5 text-xs leading-5 text-fg-muted">{example.description}</p>
          ) : null}
        </div>
        <button
          type="button"
          onClick={() => void copy()}
          aria-label={`Copy example: ${example.title}`}
          data-testid="guide-copy-button"
          className={cn(
            "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-border bg-surface px-2 text-[11px] font-medium text-fg-secondary shadow-sm outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60",
            copied && "text-emerald-600 dark:text-emerald-400",
          )}
        >
          {copied ? (
            <Check className="size-3.5" aria-hidden="true" />
          ) : (
            <Copy className="size-3.5" aria-hidden="true" />
          )}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="guide-code max-w-full overflow-x-auto border-t border-border bg-zinc-950 px-3 py-2.5 text-[12px] leading-5 text-zinc-100 dark:bg-black/70">
        <code className={cn("font-mono", compact ? "whitespace-pre-wrap break-words" : "whitespace-pre")}>{example.code}</code>
      </pre>
    </figure>
  );
}
