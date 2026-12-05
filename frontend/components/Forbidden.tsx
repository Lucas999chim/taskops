"use client";

import { Result } from "@/components/ui/kit";

export function Forbidden() {
  return <Result status="403" title="403" subTitle="This role cannot open this page." />;
}
