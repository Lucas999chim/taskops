"use client";

import type { ReactNode } from "react";

import { UIProvider } from "@/components/ui/kit";

export function Providers({ children }: { children: ReactNode }) {
  return <UIProvider>{children}</UIProvider>;
}
