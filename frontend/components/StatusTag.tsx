"use client";

import { Hand, SkipForward } from "lucide-react";
import {
  useCallback,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { manualMarkTooltip, type ManualMarks } from "@/lib/markSuccessDisplay";
import { cn } from "@/lib/utils";

type Tone =
  | "queued"
  | "running"
  | "rescheduled"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "skipped"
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
  skipped: { label: "Skipped", tone: "skipped" },
};

function describe(status: string): { label: string; tone: Tone } {
  const known = STATUS[status.toLowerCase()];
  if (known) return known;
  const label = status
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
  return { label: label || "Unknown", tone: "neutral" };
}

type TooltipPosition = { left: number; top: number; below: boolean };

/**
 * Top-level hover tooltip rendered through a body portal with fixed
 * positioning, so table and DAG scroll containers can never clip it.
 */
export function PortalHoverTooltip({
  content,
  children,
  className,
}: {
  content: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const [position, setPosition] = useState<TooltipPosition | null>(null);

  const show = useCallback(() => {
    const rect = anchorRef.current?.getBoundingClientRect();
    if (!rect) return;
    const viewportWidth = window.innerWidth || 1024;
    const half = Math.min(170, Math.max(110, viewportWidth / 2 - 12));
    const left = Math.min(
      Math.max(rect.left + rect.width / 2, half),
      Math.max(half, viewportWidth - half),
    );
    const below = rect.top < 96;
    setPosition({ left, top: below ? rect.bottom + 8 : rect.top - 8, below });
  }, []);

  const hide = useCallback(() => setPosition(null), []);

  const handleMouseEnter = useCallback(
    (event: MouseEvent<HTMLSpanElement>) => {
      event.stopPropagation();
      show();
    },
    [show],
  );

  const handleFocus = useCallback(
    (event: FocusEvent<HTMLSpanElement>) => {
      event.stopPropagation();
      show();
    },
    [show],
  );

  return (
    <span
      ref={anchorRef}
      className={cn("inline-flex items-center", className)}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={hide}
      onFocus={handleFocus}
      onBlur={hide}
    >
      {children}
      {position && typeof document !== "undefined"
        ? createPortal(
            <div
              role="tooltip"
              data-testid="manual-mark-tooltip"
              style={{
                position: "fixed",
                left: position.left,
                top: position.top,
                transform: position.below ? "translate(-50%, 0)" : "translate(-50%, -100%)",
                zIndex: 1000,
              }}
              className="pointer-events-none max-w-xs rounded-lg border border-border bg-popover px-2.5 py-1.5 text-xs leading-4 text-popover-foreground shadow-xl"
            >
              {content}
            </div>,
            document.body,
          )
        : null}
    </span>
  );
}

/** Amber gesture capsule shown next to Succeeded for a manual mark. */
export function ManualBadge({
  manual,
  className,
}: {
  manual?: ManualMarks | null;
  className?: string;
}) {
  const tooltip = manualMarkTooltip(manual);
  if (!tooltip) return null;
  return (
    <PortalHoverTooltip content={tooltip}>
      <span
        data-testid="manual-badge"
        data-manual-mark="badge"
        className={cn(
          "inline-flex items-center gap-0.5 rounded-full border border-amber-300 bg-amber-50 px-1.5 py-px text-[10px] leading-4 font-semibold whitespace-nowrap align-middle text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200",
          className,
        )}
      >
        <Hand className="size-2.5 shrink-0" aria-hidden="true" />
        Manual
      </span>
    </PortalHoverTooltip>
  );
}

export function StatusTag({
  status,
  className,
  testId,
  manual,
}: {
  status: string;
  className?: string;
  testId?: string;
  manual?: ManualMarks | null;
}) {
  const { label, tone } = describe(status);
  const colorTone =
    tone === "succeeded" ? "success" : tone === "neutral" ? "queued" : tone;
  const style: CSSProperties = {
    backgroundColor: `var(--tone-${colorTone}-bg)`,
    borderColor: `var(--tone-${colorTone}-border)`,
    color: `var(--tone-${colorTone}-text)`,
  };
  const marked = tone === "succeeded" && manual?.is_marked_success === true;

  return (
    <span
      data-status={status}
      data-testid={testId}
      data-manual-status={marked ? "true" : undefined}
      data-marked-success={marked ? "true" : undefined}
      className={cn("inline-flex items-center gap-1 whitespace-nowrap align-middle", className)}
    >
      <span
        style={style}
        className="inline-flex items-center gap-1.5 rounded-full border px-2 py-px text-xs font-medium whitespace-nowrap align-middle"
      >
        {tone === "skipped" ? (
          <SkipForward
            data-skip-icon
            aria-hidden="true"
            style={{ color: "var(--tone-skipped-dot)" }}
            className="size-3 shrink-0"
          />
        ) : (
          <span
            aria-hidden="true"
            style={{ backgroundColor: `var(--tone-${colorTone}-dot)` }}
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              (tone === "running" || tone === "rescheduled") &&
                "animate-pulse motion-reduce:animate-none",
            )}
          />
        )}
        {label}
      </span>
      {marked ? <ManualBadge manual={manual} /> : null}
    </span>
  );
}
