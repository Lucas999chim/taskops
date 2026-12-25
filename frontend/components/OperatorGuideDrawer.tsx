"use client";

import { BookOpen, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useMemo, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";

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

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function focusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      element.tabIndex >= 0 &&
      element.getAttribute("aria-hidden") !== "true" &&
      (element.offsetWidth > 0 || element.offsetHeight > 0 || element.getClientRects().length > 0),
  );
}

export function OperatorGuideDrawer({
  open,
  tab,
  onTabChange,
  onClose,
  operator,
  pluginEntry = null,
  catalogStatus = "ready",
  focusSection = null,
  focusToken = null,
  resolveReturnFocus,
}: {
  open: boolean;
  tab: OperatorGuideTab;
  onTabChange: (tab: OperatorGuideTab) => void;
  onClose: () => void;
  /** Built-in operator id, custom plugin id, or null when no node is selected. */
  operator: string | null;
  pluginEntry?: OperatorCatalogEntry | null;
  catalogStatus?: OperatorCatalogStatus;
  /** Optional section to reveal once the drawer opens (currently the XCom output card). */
  focusSection?: "xcom" | null;
  /** Changes whenever focusSection should be applied again, even if the drawer is already open. */
  focusToken?: number | null;
  /** Fallback trigger when the original trigger unmounted while the drawer was open. */
  resolveReturnFocus?: () => HTMLElement | null;
}) {
  const drawerRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const xcomSectionRef = useRef<HTMLElement>(null);
  const consumedFocusTokenRef = useRef<number | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const resolveReturnFocusRef = useRef(resolveReturnFocus);
  const onCloseRef = useRef(onClose);
  const tabRefs = useRef<Partial<Record<OperatorGuideTab, HTMLButtonElement | null>>>({});
  const idPrefix = `operator-guide-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const builtin = operator !== null && (operator === "start" || isOperator(operator));
  const guide = useMemo(
    () => guideForOperator(operator, builtin ? null : pluginEntry ?? null),
    [operator, builtin, pluginEntry],
  );

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    resolveReturnFocusRef.current = resolveReturnFocus;
  }, [resolveReturnFocus]);

  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement;
    triggerRef.current = previouslyFocused instanceof HTMLElement ? previouslyFocused : null;
    const drawer = drawerRef.current;
    const initialFocus =
      drawer?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? drawer;
    initialFocus?.focus();
    return () => {
      const trigger = triggerRef.current;
      triggerRef.current = null;
      if (trigger?.isConnected) {
        trigger.focus();
        return;
      }
      const fallback = resolveReturnFocusRef.current?.();
      if (fallback?.isConnected) fallback.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        // Intercept in document capture so React Flow's focused-node Escape
        // handler does not deselect the active node while dismissing the guide,
        // while window-capture overlays (e.g. Select) still get first crack.
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const drawer = drawerRef.current;
      if (!drawer) return;
      const focusable = focusableElements(drawer);
      if (focusable.length === 0) {
        event.preventDefault();
        drawer.focus();
        return;
      }
      const activeElement = document.activeElement;
      const index =
        activeElement instanceof HTMLElement ? focusable.indexOf(activeElement) : -1;
      if (event.shiftKey) {
        if (index <= 0) {
          event.preventDefault();
          focusable[focusable.length - 1]?.focus();
        }
      } else if (index === -1 || index === focusable.length - 1) {
        event.preventDefault();
        focusable[0]?.focus();
      }
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [operator, tab]);

  useEffect(() => {
    if (!open) {
      consumedFocusTokenRef.current = null;
      return;
    }
    if (
      focusSection !== "xcom" ||
      focusToken === null ||
      consumedFocusTokenRef.current === focusToken
    ) {
      return;
    }
    consumedFocusTokenRef.current = focusToken;
    const frame = window.requestAnimationFrame(() => {
      const body = bodyRef.current;
      const section = xcomSectionRef.current;
      if (!body || !section) return;
      const offset =
        section.getBoundingClientRect().top -
        body.getBoundingClientRect().top +
        body.scrollTop -
        12;
      body.scrollTop = Math.max(0, offset);
      section.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, focusSection, focusToken, tab]);

  if (!open) return null;

  function onTabListKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const currentIndex = OPERATOR_GUIDE_TABS.findIndex((item) => item.id === tab);
    const count = OPERATOR_GUIDE_TABS.length;
    let nextIndex: number;
    switch (event.key) {
      case "ArrowLeft":
        nextIndex = (currentIndex - 1 + count) % count;
        break;
      case "ArrowRight":
        nextIndex = (currentIndex + 1) % count;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = count - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const next = OPERATOR_GUIDE_TABS[nextIndex];
    if (!next) return;
    onTabChange(next.id);
    tabRefs.current[next.id]?.focus();
  }

  const builtinLabel = operator && builtin ? operatorLabel(operator) : null;
  const entryLabel = builtinLabel ?? (pluginEntry ? pluginEntry.label : guide?.label ?? "Operator");
  const pluginLoading = !builtin && pluginEntry === null && catalogStatus === "loading";

  return (
    <aside
      ref={drawerRef}
      aria-label="Operator guide"
      data-testid="operator-guide-drawer"
      data-operator-guide-drawer=""
      tabIndex={-1}
      className="fixed right-0 top-[52px] bottom-0 z-[46] flex w-full max-w-[100vw] flex-col border-l border-border bg-popover text-popover-foreground shadow-2xl outline-none sm:w-[420px] sm:max-w-[440px]"
    >
      <div className="flex min-w-0 shrink-0 flex-col gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-fg-muted">
              <BookOpen className="size-3.5" aria-hidden="true" />
              Operator Guide
            </div>
            <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5">
              <h2 className="min-w-0 break-all text-base font-semibold text-foreground">
                {operator ? entryLabel : "Select a node"}
              </h2>
              {operator ? (
                <code className="max-w-full break-all rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-fg-muted">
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
          aria-orientation="horizontal"
          onKeyDown={onTabListKeyDown}
          className="flex gap-1 rounded-lg border border-border bg-surface-2 p-1"
        >
          {OPERATOR_GUIDE_TABS.map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                ref={(node) => {
                  tabRefs.current[item.id] = node;
                }}
                id={`${idPrefix}-tab-${item.id}`}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls={active ? `${idPrefix}-panel-${item.id}` : undefined}
                tabIndex={active ? 0 : -1}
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
        id={`${idPrefix}-panel-${tab}`}
        role="tabpanel"
        aria-labelledby={`${idPrefix}-tab-${tab}`}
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
                  className="min-w-0 break-words rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-5 text-amber-800 dark:text-amber-200"
                  data-testid="guide-plugin-fallback"
                >
                  {pluginLoading
                    ? `The plugin catalog is still loading, so ${operator} cannot be shown yet. The saved node stays read-only and the shared rules below still apply.`
                    : `Plugin "${operator}" is not loaded. It may have been removed or renamed, or the catalog is unavailable. The saved node stays read-only; generic Advanced and placeholder rules still apply.`}
                </div>
              ) : null}
              <OperatorGuideBody
                entry={guide}
                compact
                xcomSectionRef={xcomSectionRef}
              />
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
