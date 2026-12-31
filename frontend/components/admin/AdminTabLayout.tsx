"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { Tooltip } from "@/components/ui/kit";
import { cn } from "@/lib/utils";

/**
 * Single-line tab description. When the copy is wider than the header slot
 * (for example the Roles description at 1024px/1280px) it becomes a focusable
 * trigger for a portal tooltip, so the full text stays readable without
 * widening the header or overflowing the page.
 */
function AdminTabDescription({ description }: { description: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [truncated, setTruncated] = useState(false);

  const measure = useCallback(() => {
    const element = ref.current;
    if (!element) return;
    setTruncated(element.scrollWidth > element.clientWidth + 1);
  }, []);

  useEffect(() => {
    // Toggling the tooltip wrapper swaps the paragraph node, so re-observe the
    // current node whenever `truncated` changes as well as when copy changes.
    measure();
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (ref.current) observer?.observe(ref.current);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [description, measure, truncated]);

  const copy = (
    <p
      ref={ref}
      tabIndex={truncated ? 0 : undefined}
      data-admin-tab-description="true"
      data-truncated={truncated ? "true" : "false"}
      className={cn(
        "mt-1 w-full max-w-full truncate rounded-sm text-sm leading-5 text-fg-muted outline-none",
        truncated &&
          "cursor-default focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-1 focus-visible:ring-offset-background",
      )}
    >
      {description}
    </p>
  );

  if (!truncated) return copy;
  return (
    <Tooltip title={<span className="block break-words whitespace-normal">{description}</span>}>
      {copy}
    </Tooltip>
  );
}

export function AdminTabLayout({
  title,
  description,
  actions,
  children,
  className,
  contentClassName,
  testId,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  contentClassName?: string;
  testId?: string;
}) {
  return (
    <section
      className={cn("flex min-w-0 flex-col gap-3", className)}
      data-admin-tab-layout={title}
      data-testid={testId}
    >
      <header
        data-admin-tab-header="true"
        className="flex min-h-[3.25rem] min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 lg:flex-nowrap"
      >
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-xl font-semibold leading-7 tracking-tight text-foreground">
            {title}
          </h2>
          {description ? (
            <AdminTabDescription description={description} />
          ) : (
            <p aria-hidden="true" className="mt-1 h-5" />
          )}
        </div>
        {actions ? (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 whitespace-nowrap">
            {actions}
          </div>
        ) : null}
      </header>
      <div
        className={cn(
          "min-w-0 overflow-hidden rounded-xl border border-border bg-surface shadow-sm",
          contentClassName,
        )}
      >
        {children}
      </div>
    </section>
  );
}
