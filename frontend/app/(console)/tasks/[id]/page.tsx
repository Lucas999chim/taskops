import type { Metadata } from "next";
import { TaskHistoryView } from "@/components/TaskHistoryView";

export const metadata: Metadata = { title: "Task" };

export default async function TaskHistoryPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  const { id } = await params;
  const query = await searchParams;
  const tab = Array.isArray(query.tab) ? query.tab[0] : query.tab;
  return <TaskHistoryView key={id} taskId={id} initialTab={tab} />;
}
