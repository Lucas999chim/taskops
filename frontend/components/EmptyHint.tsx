"use client";

export function EmptyHint({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="py-2">
      <div className="text-sm font-medium text-foreground">{title}</div>
      <div className="mt-0.5 text-xs leading-5 text-fg-muted">{hint}</div>
    </div>
  );
}
