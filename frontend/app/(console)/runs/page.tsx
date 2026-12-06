import type { Metadata } from "next";
import { Suspense } from "react";

import { RunsView } from "@/components/RunsView";

export const metadata: Metadata = { title: "Runs" };

export default function RunsPage() {
  return (
    <Suspense fallback={null}>
      <RunsView />
    </Suspense>
  );
}
