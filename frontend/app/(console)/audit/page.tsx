import type { Metadata } from "next";
import { AuditRoute } from "@/components/AuditRoute";

export const metadata: Metadata = { title: "Audit" };

export default function AuditPage() {
  return <AuditRoute />;
}
