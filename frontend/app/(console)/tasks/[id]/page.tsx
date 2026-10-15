import type { Metadata } from "next";
import { TaskHistoryView } from "@/components/TaskHistoryView";

export const metadata: Metadata = { title: "Run history" };

export default async function TaskHistoryPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <TaskHistoryView key={id} taskId={id} />;
}
