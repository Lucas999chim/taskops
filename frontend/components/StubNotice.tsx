"use client";

import { Alert } from "antd";
import type { ReactNode } from "react";

export function StubNotice({ children }: { children: ReactNode }) {
  return (
    <Alert
      type="info"
      showIcon
      style={{ marginBottom: 16 }}
      title="Scaffold page"
      description={children}
    />
  );
}
