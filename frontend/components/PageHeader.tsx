"use client";

import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

export function PageHeader({
  title,
  description,
  detail,
  tags,
  extra,
  className,
}: {
  title: string;
  description?: string;
  detail?: ReactNode;
  tags?: ReactNode;
  extra?: ReactNode;
  className?: string;
}) {
  return (
    <header
      className={cn(
        "mb-6 flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between",
        className,
      )}
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="min-w-0 break-words text-xl font-semibold tracking-tight text-foreground">
            {title}
          </h1>
          {tags}
        </div>
        {detail}
        {description ? (
          <p className="mt-1.5 max-w-3xl text-sm leading-6 text-fg-muted">{description}</p>
        ) : null}
      </div>
      {extra ? <div className="flex max-w-full flex-wrap items-center gap-2">{extra}</div> : null}
    </header>
  );
}
