import type { Metadata } from "next";
import { TaskWorkspace } from "@/components/TaskWorkspace";

export const metadata: Metadata = { title: "Tasks" };

export default async function TasksPage({
  searchParams,
}: {
  searchParams: Promise<{
    folder?: string | string[];
    task?: string | string[];
    tab?: string | string[];
  }>;
}) {
  const query = await searchParams;
  const folder = first(query.folder);
  const task = first(query.task);
  const tab = first(query.tab);
  return <TaskWorkspace taskId={task} folderId={folder} initialTab={tab} />;
}

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
