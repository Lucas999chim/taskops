import type { Metadata } from "next";
import { RunsView } from "@/components/RunsView";

export const metadata: Metadata = { title: "运行" };

export default function RunsPage() {
  return <RunsView />;
}
