import type { Metadata } from "next";
import { RunDetailView } from "@/components/RunDetailView";

export const metadata: Metadata = { title: "Run detail" };

export default async function RunDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ node?: string | string[]; attempt?: string | string[] }>;
}) {
  const { id } = await params;
  const query = await searchParams;
  const initialNode = queryValue(query.node);
  const initialAttempt = initialNode ? attemptValue(query.attempt) : null;
  return (
    <RunDetailView
      key={id}
      runId={id}
      initialNode={initialNode}
      initialAttempt={initialAttempt}
    />
  );
}

function queryValue(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string" || raw === "") return null;
  return raw;
}

function attemptValue(value: string | string[] | undefined): number | null {
  const raw = queryValue(value);
  if (raw === null || !/^[1-9]\d*$/.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
}
