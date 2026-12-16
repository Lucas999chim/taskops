"use client";

import type { ReactNode } from "react";
import { Suspense } from "react";
import { usePathname } from "next/navigation";

import { TaskWorkspace } from "@/components/TaskWorkspace";

const STANDALONE_DESIGN = /^\/tasks\/[^/]+\/design\/?$/;

export default function TasksLayout({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  if (STANDALONE_DESIGN.test(pathname)) return <>{children}</>;
  return (
    <Suspense fallback={null}>
      <TaskWorkspace />
    </Suspense>
  );
}
