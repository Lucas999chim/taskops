import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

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
        className="flex min-h-[3.25rem] min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 lg:flex-nowrap"
      >
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-xl font-semibold leading-7 tracking-tight text-foreground">
            {title}
          </h2>
          {description ? (
            <p
              className="mt-1 line-clamp-1 text-sm leading-5 text-fg-muted"
              title={description}
            >
              {description}
            </p>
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
