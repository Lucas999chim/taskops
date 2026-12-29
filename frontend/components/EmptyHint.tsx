"use client";

import type { ReactNode } from "react";

export function EmptyHint({
  title,
  hint,
  action,
}: {
  title: string;
  hint: string;
  action?: ReactNode;
}) {
  return (
    <div className="py-2">
      <div className="text-sm font-medium text-foreground">{title}</div>
      <div className="mt-0.5 text-xs leading-5 text-fg-muted">{hint}</div>
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}
