"use client";

import { BookOpen, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useMemo, useRef } from "react";

import {
  AdvancedGuideBody,
  DrawerFullGuideLink,
  OperatorGuideBody,
  PlaceholdersRulesBody,
} from "@/components/GuideContent";
import { isOperator, operatorLabel } from "@/lib/dagDefinition";
import type { OperatorCatalogEntry, OperatorCatalogStatus } from "@/lib/operatorCatalog";
import { guideForOperator, operatorGuideHref, type GuideSectionId } from "@/lib/operatorGuide";
import { cn } from "@/lib/utils";

export type OperatorGuideTab = "operator" | GuideSectionId;

export const OPERATOR_GUIDE_TABS: readonly { id: OperatorGuideTab; label: string }[] = [
  { id: "operator", label: "This operator" },
  { id: "advanced", label: "Advanced" },
  { id: "placeholders", label: "Placeholders & Rules" },
];

export function OperatorGuideDrawer({
  open,
  tab,
  onTabChange,
  onClose,
  operator,
  pluginEntry = null,
  catalogStatus = "ready",
}: {
  open: boolean;
  tab: OperatorGuideTab;
  onTabChange: (tab: OperatorGuideTab) => void;
  onClose: () => void;
  /** Built-in operator id, custom plugin id, or null when no node is selected. */
  operator: string | null;
  pluginEntry?: OperatorCatalogEntry | null;
  catalogStatus?: OperatorCatalogStatus;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const builtin = operator !== null && (operator === "start" || isOperator(operator));
  const guide = useMemo(
    () => guideForOperator(operator, builtin ? null : pluginEntry ?? null),
    [operator, builtin, pluginEntry],
  );

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [operator, tab]);

  if (!open) return null;

  const builtinLabel = operator && builtin ? operatorLabel(operator) : null;
  const entryLabel = builtinLabel ?? (pluginEntry ? pluginEntry.label : guide?.label ?? "Operator");
  const pluginLoading = !builtin && pluginEntry === null && catalogStatus === "loading";

  return (
    <aside
      aria-label="Operator guide"
      data-testid="operator-guide-drawer"
      className="fixed right-0 top-[52px] bottom-0 z-[46] flex w-full max-w-[100vw] flex-col border-l border-border bg-popover text-popover-foreground shadow-2xl sm:w-[420px] sm:max-w-[440px]"
    >
      <div className="flex shrink-0 flex-col gap-2 border-b border-border px-4 py-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-fg-muted">
              <BookOpen className="size-3.5" aria-hidden="true" />
              Operator Guide
            </div>
            <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5">
              <h2 className="truncate text-base font-semibold text-foreground">
                {operator ? entryLabel : "Select a node"}
              </h2>
              {operator ? (
                <code className="max-w-full truncate rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-fg-muted">
                  {operator}
                </code>
              ) : null}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <DrawerFullGuideLink operator={operator} />
            <button
              type="button"
              onClick={onClose}
              aria-label="Close operator guide"
              className="inline-flex size-7 items-center justify-center rounded-md text-fg-muted outline-none transition-colors hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          </div>
        </div>
        <div
          role="tablist"
          aria-label="Operator guide sections"
          className="flex gap-1 rounded-lg border border-border bg-surface-2 p-1"
        >
          {OPERATOR_GUIDE_TABS.map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onTabChange(item.id)}
                className={cn(
                  "min-w-0 flex-1 rounded-md px-2 py-1.5 text-[11px] font-semibold outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60",
                  active
                    ? "bg-surface text-foreground shadow-sm"
                    : "text-fg-secondary hover:bg-surface/60 hover:text-foreground",
                )}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      </div>

      <div
        ref={bodyRef}
        role="tabpanel"
        aria-label={OPERATOR_GUIDE_TABS.find((item) => item.id === tab)?.label}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden px-4 py-4"
      >
        {tab === "operator" ? (
          !operator ? (
            <div className="flex flex-col gap-3 text-sm text-fg-secondary">
              <p>Select a node on the canvas to read its operator guide here.</p>
              <p className="text-xs text-fg-muted">
                The Advanced and Placeholders &amp; Rules tabs explain the shared settings without a
                selected node.
              </p>
              <Link
                href="/operator-guide"
                className="text-xs font-medium text-primary hover:underline"
              >
                Browse the full Operator Guide
              </Link>
            </div>
          ) : guide ? (
            <div className="flex min-w-0 flex-col gap-3">
              {!builtin && pluginEntry === null ? (
                <div
                  className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-5 text-amber-800 dark:text-amber-200"
                  data-testid="guide-plugin-fallback"
                >
                  {pluginLoading
                    ? `The plugin catalog is still loading, so ${operator} cannot be shown yet. The saved node stays read-only and the shared rules below still apply.`
                    : `Plugin "${operator}" is not loaded. It may have been removed or renamed, or the catalog is unavailable. The saved node stays read-only; generic Advanced and placeholder rules still apply.`}
                </div>
              ) : null}
              <OperatorGuideBody entry={guide} compact />
            </div>
          ) : (
            <p className="text-sm text-fg-secondary">No guide is available for this node.</p>
          )
        ) : tab === "advanced" ? (
          <AdvancedGuideBody entry={guide} />
        ) : (
          <PlaceholdersRulesBody entry={guide} />
        )}
      </div>
    </aside>
  );
}

export { operatorGuideHref };
