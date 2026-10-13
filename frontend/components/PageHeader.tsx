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
      <Typography.Title level={3} style={{ margin: 0 }}>
        {title}
      </Typography.Title>
      {description ? (
        <Typography.Paragraph type="secondary" style={{ margin: "6px 0 0" }}>
          {description}
        </Typography.Paragraph>
      ) : null}
    </header>
  );
}
