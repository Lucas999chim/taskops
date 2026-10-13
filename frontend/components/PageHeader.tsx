"use client";

import { Typography } from "antd";

export function PageHeader({
  title,
  description,
}: {
  title: string;
  description?: string;
}) {
  return (
    <header style={{ marginBottom: 16 }}>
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
    </header>
  );
}
