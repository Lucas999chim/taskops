import type { Metadata } from "next";
import { AdminView } from "@/components/AdminView";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Admin" };

export default function AdminPage() {
  return <AdminView />;
}
