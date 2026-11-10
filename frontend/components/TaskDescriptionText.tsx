"use client";

export function TaskDescriptionText({
  text,
  maxWidth = "100%",
  block = false,
}: {
  text: string;
  maxWidth?: number | string;
  block?: boolean;
}) {
  const trimmed = text.trim();
  if (!trimmed) return <>—</>;
  return (
    <span
      style={{
        display: block ? "block" : "inline",
        maxWidth,
        whiteSpace: "pre-wrap",
        overflowWrap: "anywhere",
      }}
    >
      {trimmed}
    </span>
  );
}
