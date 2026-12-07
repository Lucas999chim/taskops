import type { Metadata } from "next";
import { TaskWorkspace } from "@/components/TaskWorkspace";

export const metadata: Metadata = { title: "Tasks" };

export default async function TasksPage({
  searchParams,
}: {
  searchParams: Promise<{ folder?: string | string[] }>;
}) {
  const query = await searchParams;
  const folder = Array.isArray(query.folder) ? query.folder[0] : query.folder;
  return <TaskWorkspace folderId={folder} />;
}
