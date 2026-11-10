"use client";

import { Alert, Button } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import {
  leaseBanner,
  leaseEditable,
  leaseStep,
  parseClaimReply,
  parseLeaseRejection,
  type LeaseEvent,
  type LeasePhase,
} from "@/lib/designLease";

const LEASE_HEADER = "X-Design-Lease";

export type DesignLease = {
  phase: LeasePhase;
  editable: boolean;
  /** apiFetch with this tab's lease key. A 409 lease refusal also moves the lease phase. */
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
};

export function useDesignLease({
  dagId,
  inScope,
  archived,
  onTenureStart,
}: {
  dagId: string;
  inScope: boolean;
  archived: boolean;
  /** Reloads the saved draft. Resolves true when the canvas holds the server's draft. */
  onTenureStart: () => Promise<boolean>;
}): DesignLease {
  const [key] = useState(() => crypto.randomUUID());
  const [phase, setPhase] = useState<LeasePhase>({ kind: "loading" });
  const [heartbeatSeconds, setHeartbeatSeconds] = useState<number | null>(null);
  const phaseRef = useRef<LeasePhase>(phase);
  const ttlRef = useRef<number | null>(null);
  const tenureRef = useRef(onTenureStart);
  const dispatchRef = useRef<(event: LeaseEvent) => void>(() => undefined);

  useEffect(() => {
    tenureRef.current = onTenureStart;
  }, [onTenureStart]);

  useEffect(() => {
    const path = `/dags/${dagId}/design-lock`;
    const headers = { [LEASE_HEADER]: key };
    let claimInFlight = false;
    let syncInFlight = false;

    async function claim() {
      if (claimInFlight) return;
      claimInFlight = true;
      const sentAt = Date.now();
      try {
        const response = await apiFetch(path, { method: "POST", headers });
        const reply = parseClaimReply(await response.json().catch(() => null));
        if (!response.ok || !reply) return;
        ttlRef.current = reply.ttlSeconds;
        setHeartbeatSeconds(reply.heartbeatSeconds);
        dispatch({ type: "claimReply", reply, sentAt });
      } catch {
        // The next heartbeat tick claims again.
      } finally {
        claimInFlight = false;
      }
    }

    function release() {
      void apiFetch(path, { method: "DELETE", headers, keepalive: true }).catch(() => undefined);
    }

    async function sync() {
      if (syncInFlight) return;
      syncInFlight = true;
      try {
        if (await tenureRef.current()) dispatch({ type: "syncDone" });
      } finally {
        syncInFlight = false;
      }
    }

    function dispatch(event: LeaseEvent) {
      const next = leaseStep(phaseRef.current, event);
      phaseRef.current = next.phase;
      setPhase(next.phase);
      switch (next.effect) {
        case "claim":
          void claim();
          return;
        case "release":
          release();
          return;
        case "sync":
          void sync();
          return;
        case "none":
          return;
        default: {
          const unreachable: never = next.effect;
          throw new Error(`unknown lease effect ${String(unreachable)}`);
        }
      }
    }

    phaseRef.current = { kind: "loading" };
    dispatchRef.current = dispatch;
    const onPageHide = () => dispatch({ type: "leave" });
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      dispatch({ type: "leave" });
    };
  }, [dagId, key]);

  useEffect(() => {
    dispatchRef.current({ type: "scope", inScope, archived });
  }, [dagId, inScope, archived]);

  useEffect(() => {
    if (heartbeatSeconds === null) return;
    const timer = window.setInterval(() => {
      const ttlSeconds = ttlRef.current;
      if (ttlSeconds === null) return;
      dispatchRef.current({ type: "tick", now: Date.now(), ttlSeconds });
    }, heartbeatSeconds * 1000);
    return () => window.clearInterval(timer);
  }, [heartbeatSeconds]);

  const leaseFetch = useCallback(
    async (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set(LEASE_HEADER, key);
      const response = await apiFetch(path, { ...init, headers });
      if (response.status === 409) {
        const rejection = parseLeaseRejection(await response.clone().json().catch(() => null));
        if (rejection) dispatchRef.current({ type: "rejected", rejection });
      }
      return response;
    },
    [key],
  );

  return { phase, editable: leaseEditable(phase), fetch: leaseFetch };
}

export function DesignLeaseBanner({ lease, onExit }: { lease: DesignLease; onExit: () => void }) {
  const banner = leaseBanner(lease.phase);
  if (!banner) return null;
  return (
    <Alert
      type={banner.tone === "self" ? "success" : "warning"}
      showIcon
      style={{ marginBottom: 12 }}
      title={banner.text}
      action={
        banner.tone === "self" ? (
          <Button size="small" onClick={onExit}>
            退出编辑
          </Button>
        ) : undefined
      }
    />
  );
}
