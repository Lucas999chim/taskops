import type { Metadata } from "next";
import { RunsView } from "@/components/RunsView";

export const metadata: Metadata = { title: "Task Runs" };

export default function RunsPage() {
  return <RunsView />;
}
