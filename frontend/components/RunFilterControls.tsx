"use client";

import { RotateCcw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/kit";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { TIME_RANGE_OPTIONS, type TimeRange } from "@/lib/runFilters";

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

export function TimeRangeField({
  value,
  from,
  to,
  error = null,
  onChange,
  onFromChange,
  onToChange,
}: {
  value: TimeRange;
  from: string;
  to: string;
  error?: string | null;
  onChange: (value: TimeRange) => void;
  onFromChange: (value: string) => void;
  onToChange: (value: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <div
        role="group"
        aria-label="Time range"
        className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-surface-2/70 p-0.5"
      >
        {TIME_RANGE_OPTIONS.map((option) => (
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
        <div className="flex flex-wrap items-center gap-1.5">
          <label className="flex items-center gap-1 text-[11px] text-fg-muted">
            From
            <Input
              type="datetime-local"
              aria-label="Started from"
              value={from}
              onChange={(event) => onFromChange(event.target.value)}
              className="h-8 w-[11.5rem] px-2 text-xs"
            />
          </label>
          <label className="flex items-center gap-1 text-[11px] text-fg-muted">
            To
            <Input
              type="datetime-local"
              aria-label="Started to"
              value={to}
              onChange={(event) => onToChange(event.target.value)}
              className="h-8 w-[11.5rem] px-2 text-xs"
            />
          </label>
        </div>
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
