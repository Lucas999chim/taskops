import type { Metadata } from "next";
import { ConnectionsView } from "@/components/ConnectionsView";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Connections" };

export default function ConnectionsPage() {
  return <ConnectionsView />;
}
