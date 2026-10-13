import type { Metadata } from "next";
import { AuditView } from "@/components/AuditView";

export const metadata: Metadata = { title: "审计" };

export default function AuditPage() {
  return <AuditView />;
}
