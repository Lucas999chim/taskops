import type { Metadata } from "next";
import { ConnectionsView } from "@/components/ConnectionsView";

export const metadata: Metadata = { title: "连接" };

export default function ConnectionsPage() {
  return <ConnectionsView />;
}
