import type { Metadata } from "next";
import { OperatorGuideView } from "@/components/OperatorGuideView";

export const metadata: Metadata = { title: "Operator Guide" };

export default function OperatorGuidePage() {
  return <OperatorGuideView />;
}
