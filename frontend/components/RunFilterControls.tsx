"use client";

import { RotateCcw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { DateTimePicker } from "@/components/ui/date-picker";
import { Select } from "@/components/ui/kit";
import { cn } from "@/lib/utils";
import {
  TIME_RANGE_OPTIONS,
  type TimeRange,
} from "@/lib/runFilters";

export type SelectOption = { label: string; value: string };

export function FilterSelect({
  label,
  value,
  options,
  onChange,
  className,
}: {
  label: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  className?: string;
}) {
  return (
    <Select<string>
      aria-label={label}
      value={value}
      onChange={(next) => onChange(next ?? "")}
      className={cn("h-8 text-xs", className)}
      options={options}
    />
  );
}

export function TaskSelect({
  tasks,
  value,
  onChange,
}: {
  tasks: { id: number; name: string }[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <FilterSelect
      label="Task filter"
      value={value}
      onChange={onChange}
      className="w-[6.25rem]"
      options={[
        { label: "All tasks", value: "" },
        ...tasks.map((task) => ({ label: task.name, value: String(task.id) })),
      ]}
    />
  );
}

export type TimeRangeOption<T extends string> = { label: string; value: T };

export function TimeRangeField<T extends string = TimeRange>({
  value,
  from,
  to,
  options = TIME_RANGE_OPTIONS as unknown as readonly TimeRangeOption<T>[],
  error = null,
  onChange,
  onFromChange,
  onToChange,
  fromLabel = "Started from",
  toLabel = "Started to",
  customContent,
}: {
  value: T;
  from?: string;
  to?: string;
  options?: readonly TimeRangeOption<T>[];
  error?: string | null;
  onChange: (value: T) => void;
  onFromChange?: (value: string) => void;
  onToChange?: (value: string) => void;
  fromLabel?: string;
  toLabel?: string;
  /** Page-specific custom window inputs (for example date-only pickers). */
  customContent?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <div
        role="group"
        aria-label="Time range"
        className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-border bg-surface-2/70 p-0.5"
      >
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-pressed={value === option.value}
            onClick={() => onChange(option.value)}
            className={cn(
              "rounded-[6px] px-[3px] py-1 text-[10px] font-medium outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/60",
              value === option.value
                ? "bg-surface text-foreground shadow-sm"
                : "text-fg-muted hover:text-fg-secondary",
            )}
          >
            {option.label}
          </button>
        ))}
      </div>
      {value === "custom" ? (
        customContent ?? (
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="flex items-center gap-1 text-[11px] text-fg-muted">
              <span>From</span>
              <DateTimePicker
                ariaLabel={fromLabel}
                value={from ?? ""}
                onChange={(next) => onFromChange?.(next)}
              />
            </div>
            <div className="flex items-center gap-1 text-[11px] text-fg-muted">
              <span>To</span>
              <DateTimePicker
                ariaLabel={toLabel}
                value={to ?? ""}
                onChange={(next) => onToChange?.(next)}
              />
            </div>
          </div>
        )
      ) : null}
      {error ? (
        <span role="alert" className="text-[11px] text-destructive">
          {error}
        </span>
      ) : null}
    </div>
  );
}

export function FilterBar({
  children,
  activeCount,
  onReset,
  actions,
}: {
  children: React.ReactNode;
  activeCount: number;
  onReset: () => void;
  actions?: React.ReactNode;
}) {
  return (
    <div className="mb-4 flex flex-col gap-2 rounded-xl border border-border bg-card px-3 py-2.5 shadow-sm">
      <div data-testid="filter-bar" className="flex flex-wrap items-center gap-[3px]">
        {children}
        <Button
          variant="ghost"
          size="sm"
          onClick={onReset}
          disabled={activeCount === 0}
          aria-hidden={activeCount === 0}
          tabIndex={activeCount === 0 ? -1 : undefined}
          aria-label="Reset filters"
          title="Reset filters"
          className={cn("h-8 w-7 px-0", activeCount === 0 && "invisible")}
        >
          <RotateCcw className="size-3.5" aria-hidden="true" />
        </Button>
        {actions ? <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
    </div>
  );
}
