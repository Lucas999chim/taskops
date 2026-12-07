"use client";

import { Search } from "lucide-react";

import { cn } from "@/lib/utils";

/** Small search field used above a paginated client-side list. */
export function ListSearch({
  label,
  value,
  onChange,
  className,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
}) {
  return (
    <label className={cn("relative block w-full sm:w-72", className)}>
      <span className="sr-only">{label}</span>
      <Search
        className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-muted"
        aria-hidden="true"
      />
      <input
        type="search"
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-8 w-full rounded-md border border-border bg-surface pl-8 pr-3 text-xs text-foreground shadow-sm outline-none transition-colors placeholder:text-fg-muted focus-visible:ring-2 focus-visible:ring-ring/60"
      />
    </label>
  );
}
