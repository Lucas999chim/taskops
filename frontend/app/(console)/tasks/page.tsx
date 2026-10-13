import type { Metadata } from "next";
import { TasksView } from "@/components/TasksView";

export const metadata: Metadata = { title: "任务" };

export default function TasksPage() {
  return <TasksView />;
}
