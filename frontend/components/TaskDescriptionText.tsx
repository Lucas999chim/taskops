"use client";

import { Tooltip } from "antd";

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
  const line = trimmed.replace(/\s+/g, " ");
  return (
    <Tooltip title={<span style={{ whiteSpace: "pre-wrap" }}>{trimmed}</span>}>
      <span
        style={{
          display: block ? "block" : "inline-block",
          maxWidth,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          verticalAlign: "bottom",
        }}
      >
        {line}
      </span>
    </Tooltip>
  );
}
