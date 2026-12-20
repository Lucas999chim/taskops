"use client";

import { AlertTriangle, ChevronDown, ChevronUp, Search } from "lucide-react";
import type { KeyboardEvent, ReactNode } from "react";

/**
 * Compact search toolbar shared by the run log viewers: keyword matching with
 * Prev/Next, Enter/Shift+Enter navigation, and the Errors only / Next error
 * controls.
 */
export function LogSearchBar({
  query,
  onQueryChange,
  total,
  activeIndex,
  onPrev,
  onNext,
  errorsOnly,
  onToggleErrorsOnly,
  errorCount,
  onNextError,
  disabled = false,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  total: number;
  activeIndex: number;
  onPrev: () => void;
  onNext: () => void;
  errorsOnly: boolean;
  onToggleErrorsOnly: () => void;
  errorCount: number;
  onNextError: () => void;
  disabled?: boolean;
}) {
  const current = total === 0 || activeIndex < 0 ? 0 : activeIndex + 1;

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      if (event.shiftKey) onPrev();
      else onNext();
    } else if (event.key === "Escape" && query !== "") {
      event.preventDefault();
      onQueryChange("");
    }
  }

  return (
    <div
      role="search"
      aria-label="Log search"
      data-testid="log-search-bar"
      className="flex flex-wrap items-center gap-1.5"
    >
      <label className="relative inline-flex items-center">
        <Search
          className="pointer-events-none absolute left-2 size-3.5 text-fg-muted"
          aria-hidden="true"
        />
        <input
          type="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Search logs"
          aria-label="Search logs"
          data-testid="log-search-input"
          disabled={disabled}
          spellCheck={false}
          autoComplete="off"
          className="h-7 w-44 rounded-md border border-border bg-surface pl-7 pr-2 text-xs text-foreground outline-none transition-colors placeholder:text-fg-muted focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-40"
        />
      </label>
      <span
        data-testid="log-search-count"
        aria-live="polite"
        className="min-w-[3.4rem] text-center text-[11px] tabular-nums text-fg-secondary"
      >
        {current} / {total}
      </span>
      <ToolbarButton
        label="Prev"
        title="Previous match"
        testId="log-search-prev"
        onClick={onPrev}
        disabled={disabled || total === 0}
      >
        <ChevronUp className="size-3.5" aria-hidden="true" />
      </ToolbarButton>
      <ToolbarButton
        label="Next"
        title="Next match"
        testId="log-search-next"
        onClick={onNext}
        disabled={disabled || total === 0}
      >
        <ChevronDown className="size-3.5" aria-hidden="true" />
      </ToolbarButton>
      <span className="mx-0.5 h-4 w-px bg-border" aria-hidden="true" />
      <ToolbarButton
        label="Errors only"
        title="Show only error lines"
        testId="log-errors-only"
        onClick={onToggleErrorsOnly}
        disabled={disabled}
        pressed={errorsOnly}
      >
        <AlertTriangle className="size-3.5" aria-hidden="true" />
      </ToolbarButton>
      <ToolbarButton
        label="Next error"
        title="Jump to the next error line"
        testId="log-next-error"
        onClick={onNextError}
        disabled={disabled || errorCount === 0}
      >
        <ChevronDown className="size-3.5" aria-hidden="true" />
      </ToolbarButton>
      <span
        data-testid="log-error-count"
        className="text-[11px] tabular-nums text-fg-muted"
      >
        {errorCount} {errorCount === 1 ? "error" : "errors"}
      </span>
    </div>
  );
}

function ToolbarButton({
  label,
  title,
  testId,
  onClick,
  disabled,
  pressed,
  children,
}: {
  label: string;
  title: string;
  testId: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={label}
      aria-pressed={pressed}
      data-testid={testId}
      onClick={onClick}
      disabled={disabled}
      className={
        pressed
          ? "inline-flex h-7 items-center gap-1 rounded-md border border-[var(--tone-failed-border)] bg-[var(--tone-failed-bg)] px-2 text-xs font-medium text-[var(--tone-failed-text)] outline-none transition-colors hover:bg-[var(--tone-failed-bg)] focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-40"
          : "inline-flex h-7 items-center gap-1 rounded-md border border-border bg-surface-2 px-2 text-xs font-medium text-fg-secondary outline-none transition-colors hover:bg-surface focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-40"
      }
    >
      {children}
      <span>{label}</span>
    </button>
  );
}
