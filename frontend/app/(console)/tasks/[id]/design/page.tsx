import type { Metadata } from "next";
import { DesignView } from "@/components/DesignView";

export const metadata: Metadata = { title: "Design" };

export default async function DesignPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <DesignView key={id} dagId={id} />;
}
