"use client";

import { Alert } from "@/components/ui/kit";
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
