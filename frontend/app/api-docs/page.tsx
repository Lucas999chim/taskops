import type { Metadata } from "next";

import { ApiDocsView } from "@/components/ApiDocsView";

import "./swagger.css";

export const metadata: Metadata = { title: "API Reference" };

export default function ApiDocsPage() {
  return <ApiDocsView />;
}
