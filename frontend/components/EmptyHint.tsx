"use client";

export function EmptyHint({ title, hint }: { title: string; hint: string }) {
  return (
    <div>
      <div style={{ color: "#111827", lineHeight: "22px" }}>{title}</div>
      <div style={{ color: "#6B7280", fontSize: 12, lineHeight: "20px" }}>{hint}</div>
    </div>
  );
}
