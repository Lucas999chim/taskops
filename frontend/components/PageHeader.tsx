"use client";

import { Typography } from "antd";
import type { ReactNode } from "react";

export function PageHeader({
  title,
  description,
  extra,
}: {
  title: string;
  description?: string;
  extra?: ReactNode;
}) {
  return (
    <header
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        marginBottom: 16,
      }}
    >
      <div>
        <Typography.Title
          level={4}
          style={{ margin: 0, fontSize: 20, fontWeight: 600, lineHeight: "28px" }}
        >
          {title}
        </Typography.Title>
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
