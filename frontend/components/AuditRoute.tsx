"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

import { AuditView } from "@/components/AuditView";
import { useSession } from "@/components/SessionGate";
import { isGlobalAdmin } from "@/lib/session";

export function AuditRoute() {
  const { me, ready } = useSession();
  const router = useRouter();
  const admin = ready && isGlobalAdmin(me);

  useEffect(() => {
    if (admin) {
      router.replace("/admin?tab=audit");
    }
  }, [admin, router]);

  if (!ready || admin) return null;
  return <AuditView />;
}
