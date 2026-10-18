"use client";

import { Typography } from "antd";
import type { ReactNode } from "react";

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
      className={className}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        marginBottom: 16,
      }}
    >
      <div style={{ minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Typography.Title
            level={4}
            style={{ margin: 0, fontSize: 20, fontWeight: 600, lineHeight: "28px" }}
          >
            {title}
          </Typography.Title>
          {tags}
        </div>
        {detail}
        {description ? (
          <Typography.Paragraph
            type="secondary"
            style={{ margin: "6px 0 0", fontSize: 14, lineHeight: "22px" }}
          >
            {description}
          </Typography.Paragraph>
        ) : null}
      </div>
      {extra ?? null}
    </header>
  );
}
