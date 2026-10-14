import type { ReactNode } from "react";
import { AppShell } from "@/components/AppShell";
import { SessionGate } from "@/components/SessionGate";

export default function ConsoleLayout({ children }: { children: ReactNode }) {
  return (
    <SessionGate>
      <AppShell>{children}</AppShell>
    </SessionGate>
  );
}
