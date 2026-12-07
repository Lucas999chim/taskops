"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";

import { Button } from "@/components/ui/button";
import { PAGE_LIMIT } from "@/lib/pagination";
import { cn } from "@/lib/utils";

function pageWindow(page: number, totalPages: number): number[] {
  const size = 5;
  let start = Math.max(1, page - Math.floor(size / 2));
  const end = Math.min(totalPages, start + size - 1);
  start = Math.max(1, end - size + 1);
  return Array.from({ length: end - start + 1 }, (_value, index) => start + index);
}

export function ListPager({
  page,
  total,
  disabled,
  onChange,
  pageSize = PAGE_LIMIT,
}: {
  page: number;
  total: number;
  disabled: boolean;
  onChange: (page: number) => void;
  pageSize?: number;
}) {
  if (total <= 0) return null;
  const size = Math.max(1, pageSize);
  const totalPages = Math.max(1, Math.ceil(total / size));
  const start = (page - 1) * size + 1;
  const end = Math.min(page * size, total);
  const pages = pageWindow(page, totalPages);

  return (
    <div
      data-testid="list-pager"
      className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-4 py-3"
    >
      <span className="text-xs tabular-nums text-fg-muted">
        {start}-{end} of {total}
      </span>
      <div className="flex items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          aria-label="Previous page"
          disabled={disabled || page <= 1}
          onClick={() => onChange(page - 1)}
          className="px-2"
        >
          <ChevronLeft className="size-4" />
        </Button>
        {pages.map((value) => (
          <Button
            key={value}
            variant={value === page ? "secondary" : "ghost"}
            size="sm"
            aria-label={`Page ${value}`}
            aria-current={value === page ? "page" : undefined}
            disabled={disabled}
            onClick={() => onChange(value)}
            className={cn("min-w-8 px-2 tabular-nums", value === page && "font-semibold")}
          >
            {value}
          </Button>
        ))}
        <Button
          variant="ghost"
          size="sm"
          aria-label="Next page"
          disabled={disabled || page >= totalPages}
          onClick={() => onChange(page + 1)}
          className="px-2"
        >
          <ChevronRight className="size-4" />
        </Button>
      </div>
    </div>
  );
}
