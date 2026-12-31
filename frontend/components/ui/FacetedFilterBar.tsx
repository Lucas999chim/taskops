"use client";

import { Check, ChevronDown, Search, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type FacetOption = {
  value: string;
  label: string;
  count?: number;
  /** CSS color for a status dot rendered before the label. */
  dot?: string;
};

export type FacetField = {
  key: string;
  label: string;
  ariaLabel?: string;
  options: FacetOption[];
  selected: string[];
  onChange: (next: string[]) => void;
};

export type FacetSearch = {
  value: string;
  onChange: (value: string) => void;
  label: string;
  placeholder?: string;
  /** Optional Tailwind min-width class for wider search prompts. */
  minWidthClass?: string;
  /** Optional Tailwind max-width class for wider search prompts. */
  maxWidthClass?: string;
};

export type FacetDateRange = {
  from: string;
  to: string;
  onChange: (next: { from: string; to: string }) => void;
  label?: string;
  ariaLabel?: string;
};

export type FacetChip = {
  key: string;
  label: string;
  onRemove: () => void;
  onClick?: () => void;
};

type PopoverState = { key: string; rect: DOMRect };

type MenuPosition = {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  transform?: string;
};

function menuPosition(rect: DOMRect): MenuPosition {
  const gutter = 8;
  const width = Math.min(320, Math.max(220, window.innerWidth - gutter * 2));
  const spaceBelow = window.innerHeight - rect.bottom - gutter;
  const placeAbove = spaceBelow < 220 && rect.top > 220;
  return {
    left: Math.max(gutter, Math.min(rect.left, window.innerWidth - width - gutter)),
    top: placeAbove ? rect.top - 6 : rect.bottom + 6,
    width,
    maxHeight: Math.max(180, placeAbove ? rect.top - gutter * 2 : spaceBelow),
    transform: placeAbove ? "translateY(-100%)" : undefined,
  };
}

function displayDate(value: string): string {
  if (!value) return "";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(
    parsed.getHours(),
  )}:${pad(parsed.getMinutes())}`;
}

export function FacetedFilterBar({
  fields,
  search,
  dateRange,
  leading,
  controls,
  shown,
  total,
  onReset,
  resetDisabled,
  actions,
  testId = "filter-bar",
  extraChips,
  embedded = false,
}: {
  fields: FacetField[];
  search?: FacetSearch;
  dateRange?: FacetDateRange;
  leading?: ReactNode;
  controls?: ReactNode;
  shown: number;
  total: number;
  onReset: () => void;
  resetDisabled?: boolean;
  actions?: ReactNode;
  testId?: string;
  extraChips?: FacetChip[];
  embedded?: boolean;
}) {
  const listBaseId = useId();
  const [open, setOpen] = useState<PopoverState | null>(null);
  const [optionSearch, setOptionSearch] = useState("");
  const [dateDraft, setDateDraft] = useState({ from: dateRange?.from ?? "", to: dateRange?.to ?? "" });
  const popRef = useRef<HTMLDivElement>(null);
  const triggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const searchInputRef = useRef<HTMLInputElement>(null);

  const dateKey = "__date__";
  const activeField = fields.find((field) => field.key === open?.key) ?? null;
  const dateOpen = open?.key === dateKey;

  const close = useCallback(() => {
    setOpen(null);
    setOptionSearch("");
  }, []);

  function openAt(key: string) {
    const trigger = triggerRefs.current[key];
    if (!trigger) return;
    setOptionSearch("");
    if (key === dateKey) {
      setDateDraft({ from: dateRange?.from ?? "", to: dateRange?.to ?? "" });
    }
    setOpen({ key, rect: trigger.getBoundingClientRect() });
  }

  useEffect(() => {
    if (!open) return;
    function onDown(event: MouseEvent) {
      const target = event.target as Node;
      if (popRef.current?.contains(target)) return;
      if ((target as HTMLElement | null)?.closest?.("[data-facet-trigger]")) return;
      close();
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      close();
    }
    function reposition() {
      setOpen((current) => {
        if (!current) return current;
        const trigger = triggerRefs.current[current.key];
        if (!trigger) return current;
        return { key: current.key, rect: trigger.getBoundingClientRect() };
      });
    }
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open, close]);

  const activeSelected = activeField?.selected ?? [];
  const optionNeedle = optionSearch.trim().toLowerCase();
  const visibleOptions = !activeField
    ? []
    : optionNeedle
      ? activeField.options.filter((option) =>
          `${option.label} ${option.value}`.toLowerCase().includes(optionNeedle),
        )
      : activeField.options;

  function summaryOf(field: FacetField): string {
    if (field.selected.length === 0) return field.label;
    const labels = field.selected.map(
      (value) => field.options.find((option) => option.value === value)?.label ?? value,
    );
    if (labels.length === 1) return labels[0];
    return `${labels[0]} +${labels.length - 1}`;
  }

  function toggleValue(field: FacetField, value: string) {
    const next = field.selected.includes(value)
      ? field.selected.filter((item) => item !== value)
      : [...field.selected, value];
    field.onChange(next);
  }

  function selectAllVisible() {
    if (!activeField) return;
    const merged = [...activeField.selected];
    for (const option of visibleOptions) {
      if (!merged.includes(option.value)) merged.push(option.value);
    }
    activeField.onChange(merged);
  }

  const dateInvalid =
    Boolean(dateDraft.from.trim() && dateDraft.to.trim()) &&
    Date.parse(dateDraft.to) < Date.parse(dateDraft.from);
  const dateFilled = Boolean(dateRange?.from || dateRange?.to);
  const dateSummary = dateFilled
    ? dateRange && dateRange.from && dateRange.to
      ? `${displayDate(dateRange.from)} → ${displayDate(dateRange.to)}`
      : dateRange?.from
        ? `From ${displayDate(dateRange.from)}`
        : `To ${displayDate(dateRange?.to ?? "")}`
    : (dateRange?.label ?? "Date range");

  const chipFields = fields.filter((field) => field.selected.length > 0);
  const hasActiveChips =
    chipFields.length > 0 ||
    Boolean(search && search.value.trim()) ||
    Boolean(dateRange && dateFilled) ||
    Boolean(extraChips && extraChips.length > 0);
  const popoverPosition = open ? menuPosition(open.rect) : null;

  return (
    <div
      data-testid={testId}
      className={cn(
        embedded
          ? "border-b border-border bg-surface px-4 py-3"
          : "mb-4 rounded-xl border border-border bg-card px-3 py-2.5 shadow-sm",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        {search ? (
          <label
            className={cn(
              "relative block flex-1 sm:flex-none",
              search.minWidthClass ?? "min-w-[10rem]",
              search.maxWidthClass ?? "sm:max-w-[17rem]",
            )}
          >
            <span className="sr-only">{search.label}</span>
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-fg-muted"
              aria-hidden="true"
            />
            <input
              ref={searchInputRef}
              type="text"
              aria-label={search.label}
              placeholder={search.placeholder ?? search.label}
              value={search.value}
              onChange={(event) => search.onChange(event.target.value)}
              className="h-8 w-full rounded-full border border-border bg-surface pr-7 pl-8 text-xs text-foreground shadow-sm outline-none transition-colors placeholder:text-fg-muted focus-visible:border-primary/50 focus-visible:ring-2 focus-visible:ring-ring/40"
            />
            {search.value ? (
              <button
                type="button"
                aria-label="Clear search"
                title="Clear search"
                onClick={() => {
                  search.onChange("");
                  searchInputRef.current?.focus();
                }}
                className="absolute top-1/2 right-2 inline-flex size-4 -translate-y-1/2 items-center justify-center rounded-full text-fg-muted hover:bg-surface-2 hover:text-foreground"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            ) : null}
          </label>
        ) : null}

        {leading}

        {fields.map((field) => {
          const active = field.selected.length > 0;
          const expanded = open?.key === field.key;
          const summary = summaryOf(field);
          return (
            <button
              key={field.key}
              ref={(node) => {
                triggerRefs.current[field.key] = node;
              }}
              type="button"
              role="combobox"
              data-facet-trigger="true"
              data-testid={`facet-pill-${field.key}`}
              data-selected={active ? "true" : "false"}
              aria-label={field.ariaLabel ?? `${field.label} filter`}
              aria-haspopup="listbox"
              aria-expanded={expanded}
              aria-controls={expanded ? `${listBaseId}-${field.key}` : undefined}
              title={active ? summary : field.label}
              onClick={() => {
                if (expanded) return;
                openAt(field.key);
              }}
              className={cn(
                "inline-flex h-8 min-w-0 items-center gap-1 rounded-full border px-3 text-xs font-medium shadow-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
                active
                  ? "border-primary/50 bg-primary/10 text-primary hover:bg-primary/15"
                  : "border-border bg-surface text-fg-secondary hover:bg-surface-2 hover:text-foreground",
              )}
            >
              <span className="min-w-0 max-w-[9rem] truncate">{summary}</span>
              {active ? (
                <span
                  aria-hidden="true"
                  className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 font-mono text-[10px] leading-none tabular-nums text-primary-foreground"
                >
                  {field.selected.length}
                </span>
              ) : null}
              <ChevronDown
                className={cn("size-3.5 shrink-0 opacity-70 transition-transform", expanded && "rotate-180")}
                aria-hidden="true"
              />
            </button>
          );
        })}

        {dateRange ? (
          <button
            ref={(node) => {
              triggerRefs.current[dateKey] = node;
            }}
            type="button"
            data-facet-trigger="true"
            data-testid="facet-pill-date"
            data-selected={dateFilled ? "true" : "false"}
            aria-label={dateRange.ariaLabel ?? "Date range"}
            aria-haspopup="dialog"
            aria-expanded={dateOpen}
            onClick={() => {
              if (dateOpen) return;
              openAt(dateKey);
            }}
            className={cn(
              "inline-flex h-8 min-w-0 items-center gap-1 rounded-full border px-3 text-xs font-medium shadow-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50",
              dateFilled
                ? "border-primary/50 bg-primary/10 text-primary hover:bg-primary/15"
                : "border-border bg-surface text-fg-secondary hover:bg-surface-2 hover:text-foreground",
            )}
          >
            <span className="max-w-[13rem] truncate">{dateSummary}</span>
            <ChevronDown className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
          </button>
        ) : null}

        {controls}

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <span
            data-testid="filter-showing"
            className="text-xs whitespace-nowrap tabular-nums text-fg-muted"
          >
            Showing {shown} of {Math.max(total, shown)}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="h-8 px-2"
            onClick={onReset}
            disabled={resetDisabled ?? !hasActiveChips}
            title="Reset filters"
          >
            Reset
          </Button>
          {actions}
        </div>
      </div>

      {hasActiveChips ? (
        <div
          data-testid="active-filter-chips"
          className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border pt-2"
        >
          {chipFields.flatMap((field) =>
            field.selected.map((value) => {
              const label =
                field.options.find((option) => option.value === value)?.label ?? value;
              const chipLabel = `${field.label}: ${label}`;
              return (
                <span
                  key={`field-${field.key}-${value}`}
                  data-chip-field={field.key}
                  data-chip-value={value}
                  className="inline-flex max-w-full items-center gap-1 rounded-full border border-primary/35 bg-primary/10 py-0.5 pr-1 pl-2.5 text-[11px] font-medium text-primary"
                >
                  <button
                    type="button"
                    onClick={() => openAt(field.key)}
                    className="min-w-0 max-w-[20rem] truncate text-left outline-none hover:underline focus-visible:underline"
                    title={chipLabel}
                  >
                    {chipLabel}
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove ${chipLabel} chip`}
                    onClick={() =>
                      field.onChange(field.selected.filter((item) => item !== value))
                    }
                    className="inline-flex size-4 shrink-0 items-center justify-center rounded-full hover:bg-primary/20"
                  >
                    <X className="size-3" aria-hidden="true" />
                  </button>
                </span>
              );
            }),
          )}
          {search && search.value.trim() ? (
            <span className="inline-flex max-w-full items-center gap-1 rounded-full border border-primary/35 bg-primary/10 py-0.5 pr-1 pl-2.5 text-[11px] font-medium text-primary">
              <button
                type="button"
                onClick={() => searchInputRef.current?.focus()}
                className="min-w-0 max-w-[20rem] truncate text-left outline-none hover:underline focus-visible:underline"
                title={`Search: ${search.value.trim()}`}
              >
                Search: {search.value.trim()}
              </button>
              <button
                type="button"
                aria-label="Remove search chip"
                onClick={() => search.onChange("")}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded-full hover:bg-primary/20"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </span>
          ) : null}
          {dateRange && dateFilled ? (
            <span className="inline-flex max-w-full items-center gap-1 rounded-full border border-primary/35 bg-primary/10 py-0.5 pr-1 pl-2.5 text-[11px] font-medium text-primary">
              <button
                type="button"
                onClick={() => openAt(dateKey)}
                className="min-w-0 max-w-[20rem] truncate text-left outline-none hover:underline focus-visible:underline"
                title={`Date: ${dateSummary}`}
              >
                Date: {dateSummary}
              </button>
              <button
                type="button"
                aria-label="Remove date chip"
                onClick={() => dateRange.onChange({ from: "", to: "" })}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded-full hover:bg-primary/20"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </span>
          ) : null}
          {extraChips?.map((chip) => (
            <span
              key={chip.key}
              className="inline-flex max-w-full items-center gap-1 rounded-full border border-primary/35 bg-primary/10 py-0.5 pr-1 pl-2.5 text-[11px] font-medium text-primary"
            >
              {chip.onClick ? (
                <button
                  type="button"
                  onClick={chip.onClick}
                  className="min-w-0 max-w-[20rem] truncate text-left outline-none hover:underline focus-visible:underline"
                  title={chip.label}
                >
                  {chip.label}
                </button>
              ) : (
                <span className="min-w-0 max-w-[20rem] truncate" title={chip.label}>
                  {chip.label}
                </span>
              )}
              <button
                type="button"
                aria-label={`Remove ${chip.label.split(":")[0]} chip`}
                onClick={chip.onRemove}
                className="inline-flex size-4 shrink-0 items-center justify-center rounded-full hover:bg-primary/20"
              >
                <X className="size-3" aria-hidden="true" />
              </button>
            </span>
          ))}
          <button
            type="button"
            onClick={onReset}
            className="ml-0.5 text-[11px] font-medium text-fg-muted underline-offset-2 hover:text-foreground hover:underline"
          >
            Clear all
          </button>
        </div>
      ) : null}

      {open && popoverPosition && activeField
        ? createPortal(
            <div
              ref={popRef}
              data-testid="facet-popover"
              className="fixed z-[1000] flex flex-col overflow-hidden rounded-xl border border-border bg-popover text-foreground shadow-2xl"
              style={{
                left: popoverPosition.left,
                top: popoverPosition.top,
                width: popoverPosition.width,
                maxHeight: popoverPosition.maxHeight,
                transform: popoverPosition.transform,
                pointerEvents: "auto",
              }}
            >
              <div className="border-b border-border p-2">
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-fg-muted"
                    aria-hidden="true"
                  />
                  <input
                    autoFocus
                    type="text"
                    aria-label={`Search ${activeField.label.toLowerCase()} options`}
                    placeholder={`Search ${activeField.label.toLowerCase()}…`}
                    value={optionSearch}
                    onChange={(event) => setOptionSearch(event.target.value)}
                    className="h-8 w-full rounded-lg border border-border bg-surface pr-7 pl-8 text-xs text-foreground outline-none placeholder:text-fg-muted focus-visible:border-primary/50 focus-visible:ring-2 focus-visible:ring-ring/40"
                  />
                  {optionSearch ? (
                    <button
                      type="button"
                      aria-label="Clear option search"
                      onClick={() => setOptionSearch("")}
                      className="absolute top-1/2 right-2 inline-flex size-4 -translate-y-1/2 items-center justify-center rounded-full text-fg-muted hover:bg-surface-2 hover:text-foreground"
                    >
                      <X className="size-3" aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              </div>
              <div
                id={`${listBaseId}-${activeField.key}`}
                role="listbox"
                aria-label={activeField.ariaLabel ?? `${activeField.label} options`}
                aria-multiselectable="true"
                className="min-h-0 flex-1 overflow-auto p-1"
              >
                {visibleOptions.length === 0 ? (
                  <div className="px-2 py-3 text-xs text-fg-muted">No matches</div>
                ) : (
                  visibleOptions.map((option) => {
                    const checked = activeSelected.includes(option.value);
                    return (
                      <label
                        key={option.value}
                        role="option"
                        data-value={option.value}
                        aria-selected={checked}
                        className={cn(
                          "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none transition-colors hover:bg-surface-2",
                          checked ? "bg-primary/5 text-foreground" : "text-fg-secondary",
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleValue(activeField, option.value)}
                          className="size-3.5 shrink-0 cursor-pointer accent-primary"
                        />
                        {option.dot ? (
                          <span
                            aria-hidden="true"
                            className="size-2 shrink-0 rounded-full"
                            style={{ backgroundColor: option.dot }}
                          />
                        ) : null}
                        <span className="min-w-0 flex-1 truncate">{option.label}</span>
                        {typeof option.count === "number" ? (
                          <span
                            aria-hidden="true"
                            className="ml-auto rounded-full bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-fg-muted"
                          >
                            {option.count}
                          </span>
                        ) : null}
                      </label>
                    );
                  })
                )}
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-border bg-surface-2/60 px-2 py-2">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={selectAllVisible}
                    className="rounded-md px-2 py-1 text-xs font-medium text-fg-secondary hover:bg-surface-2 hover:text-foreground"
                  >
                    Select all
                  </button>
                  <button
                    type="button"
                    onClick={() => activeField.onChange([])}
                    className="rounded-md px-2 py-1 text-xs font-medium text-fg-secondary hover:bg-surface-2 hover:text-foreground"
                  >
                    Clear
                  </button>
                </div>
                <button
                  type="button"
                  onClick={close}
                  className="inline-flex h-7 items-center rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground shadow-sm hover:bg-primary/90"
                >
                  Done
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}

      {dateOpen && popoverPosition && dateRange
        ? createPortal(
            <div
              ref={popRef}
              data-testid="facet-date-popover"
              role="dialog"
              aria-label={dateRange.ariaLabel ?? "Date range"}
              className="fixed z-[1000] flex flex-col overflow-hidden rounded-xl border border-border bg-popover p-3 text-foreground shadow-2xl"
              style={{
                left: popoverPosition.left,
                top: popoverPosition.top,
                width: popoverPosition.width,
                transform: popoverPosition.transform,
                pointerEvents: "auto",
              }}
            >
              <div className="flex flex-col gap-2">
                <label className="flex flex-col gap-1 text-xs text-fg-muted">
                  <span>From</span>
                  <input
                    type="datetime-local"
                    aria-label="From"
                    value={dateDraft.from}
                    onChange={(event) =>
                      setDateDraft((current) => ({ ...current, from: event.target.value }))
                    }
                    className="h-8 rounded-md border border-border bg-surface px-2 text-xs text-foreground outline-none focus-visible:border-primary/50 focus-visible:ring-2 focus-visible:ring-ring/40"
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-fg-muted">
                  <span>To</span>
                  <input
                    type="datetime-local"
                    aria-label="To"
                    value={dateDraft.to}
                    onChange={(event) =>
                      setDateDraft((current) => ({ ...current, to: event.target.value }))
                    }
                    className="h-8 rounded-md border border-border bg-surface px-2 text-xs text-foreground outline-none focus-visible:border-primary/50 focus-visible:ring-2 focus-visible:ring-ring/40"
                  />
                </label>
                {dateInvalid ? (
                  <span role="alert" className="text-[11px] text-destructive">
                    The end cannot be before the start
                  </span>
                ) : null}
              </div>
              <div className="mt-3 flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setDateDraft({ from: "", to: "" });
                    dateRange.onChange({ from: "", to: "" });
                    close();
                  }}
                  className="rounded-md px-2 py-1 text-xs font-medium text-fg-secondary hover:bg-surface-2 hover:text-foreground"
                >
                  Clear
                </button>
                <button
                  type="button"
                  disabled={dateInvalid}
                  onClick={() => {
                    if (dateInvalid) return;
                    dateRange.onChange(dateDraft);
                    close();
                  }}
                  className="inline-flex h-7 items-center rounded-md bg-primary px-2.5 text-xs font-medium text-primary-foreground shadow-sm hover:bg-primary/90 disabled:opacity-50"
                >
                  Done
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

/** Status dot colors shared by the faceted status fields. */
export const STATUS_DOT: Record<string, string> = {
  queued: "var(--tone-queued-dot)",
  running: "var(--tone-running-dot)",
  rescheduled: "var(--tone-rescheduled-dot)",
  success: "var(--tone-success-dot)",
  failed: "var(--tone-failed-dot)",
  cancelled: "var(--tone-cancelled-dot)",
  skipped: "var(--tone-skipped-dot)",
  scheduled: "var(--tone-running-dot)",
  manual: "var(--tone-queued-dot)",
  ok: "var(--tone-success-dot)",
  error: "var(--tone-failed-dot)",
  idle: "var(--tone-queued-dot)",
  testing: "var(--tone-running-dot)",
};

/**
 * Count the occurrences of a value in a small list of rows. Used for option
 * counts on lists whose filter runs client-side or over the loaded page.
 */
export function optionCounts<T>(
  rows: readonly T[],
  pick: (row: T) => string | string[] | null | undefined,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const value = pick(row);
    for (const item of Array.isArray(value) ? value : value ? [value] : []) {
      counts.set(item, (counts.get(item) ?? 0) + 1);
    }
  }
  return counts;
}

export function CheckMark() {
  return <Check className="size-3" aria-hidden="true" />;
}
