import type { Metadata } from "next";
import { IntegrationApiReference } from "@/components/IntegrationApiReference";

export const metadata: Metadata = { title: "Integration API" };

export default function ApiDocsPage() {
  return <IntegrationApiReference />;
}
