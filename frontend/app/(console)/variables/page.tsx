import type { Metadata } from "next";
import { VariablesView } from "@/components/VariablesView";

export const metadata: Metadata = { title: "Variables" };

export default function VariablesPage() {
  return <VariablesView />;
}
