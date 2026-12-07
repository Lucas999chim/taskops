import type { Metadata } from "next";
import { TaskWorkspace } from "@/components/TaskWorkspace";

export const metadata: Metadata = { title: "Task" };

export default async function TaskWorkspacePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  const { id } = await params;
  const query = await searchParams;
  const tab = Array.isArray(query.tab) ? query.tab[0] : query.tab;
  return <TaskWorkspace taskId={id} initialTab={tab} />;
}
