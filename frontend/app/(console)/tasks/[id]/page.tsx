import type { Metadata } from "next";
import { TaskHistoryView } from "@/components/TaskHistoryView";

export const metadata: Metadata = { title: "运行历史" };

export default async function TaskHistoryPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <TaskHistoryView taskId={id} />;
}
