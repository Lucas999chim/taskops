export type LeasePhase =
  | { kind: "loading" }
  | { kind: "claiming" }
  | { kind: "syncing"; grantedAt: number }
  | { kind: "editing"; lastOkAt: number }
  | { kind: "watching"; holder: string }
  | { kind: "archive" }
  | { kind: "paused" }
  | { kind: "closed" };

export type ClaimReply =
  | { state: "holding"; holder: string; fresh: boolean; ttlSeconds: number; heartbeatSeconds: number }
  | { state: "watching"; holder: string; ttlSeconds: number; heartbeatSeconds: number };

export type LeaseRejection =
  | { reason: "design_locked"; holder: string; action: "save" | "publish" | "archive" }
  | { reason: "lease_lost" };

export type LeaseEvent =
  | { type: "scope"; inScope: boolean; archived: boolean }
  | { type: "claimReply"; reply: ClaimReply; sentAt: number }
  | { type: "syncDone" }
  | { type: "tick"; now: number; ttlSeconds: number }
  | { type: "rejected"; rejection: LeaseRejection }
  | { type: "leave" };

export type LeaseEffect = "claim" | "release" | "sync" | "none";

export type LeaseStep = { phase: LeasePhase; effect: LeaseEffect };

const LOCAL_MARGIN_SECONDS = 5;

export function leaseStep(phase: LeasePhase, event: LeaseEvent): LeaseStep {
  switch (event.type) {
    case "scope":
      return onScope(phase, event.inScope, event.archived);
    case "claimReply":
      return onClaimReply(phase, event.reply, event.sentAt);
    case "syncDone":
      return phase.kind === "syncing"
        ? { phase: { kind: "editing", lastOkAt: phase.grantedAt }, effect: "none" }
        : stay(phase);
    case "tick":
      return onTick(phase, event.now, event.ttlSeconds);
    case "rejected":
      return onRejected(phase, event.rejection);
    case "leave":
      if (phase.kind === "closed") return stay(phase);
      if (phase.kind === "paused" || phase.kind === "loading" || phase.kind === "archive") {
        return { phase: { kind: "closed" }, effect: "none" };
      }
      return { phase: { kind: "closed" }, effect: "release" };
    default: {
      const unreachable: never = event;
      throw new Error(`unknown lease event ${String(unreachable)}`);
    }
  }
}

export function leaseEditable(phase: LeasePhase): boolean {
  return phase.kind === "editing";
}

export function leaseBanner(phase: LeasePhase): { tone: "other"; text: string } | null {
  switch (phase.kind) {
    case "watching":
      return {
        tone: "other",
        text: `${phase.holder} is editing — canvas is read-only until they leave.`,
      };
    case "loading":
    case "claiming":
    case "syncing":
    case "editing":
    case "archive":
    case "paused":
    case "closed":
      return null;
    default: {
      const unreachable: never = phase;
      throw new Error(`unknown lease phase ${String(unreachable)}`);
    }
  }
}

export function parseClaimReply(body: unknown): ClaimReply | null {
  if (!body || typeof body !== "object") return null;
  const row = body as Record<string, unknown>;
  if (typeof row.holder !== "string") return null;
  if (typeof row.ttl_seconds !== "number" || typeof row.heartbeat_seconds !== "number") return null;
  const timing = { ttlSeconds: row.ttl_seconds, heartbeatSeconds: row.heartbeat_seconds };
  if (row.state === "holding" && typeof row.fresh === "boolean") {
    return { state: "holding", holder: row.holder, fresh: row.fresh, ...timing };
  }
  if (row.state === "watching") return { state: "watching", holder: row.holder, ...timing };
  return null;
}

export function parseLeaseRejection(body: unknown): LeaseRejection | null {
  if (!body || typeof body !== "object" || !("detail" in body)) return null;
  const detail = (body as { detail: unknown }).detail;
  if (!detail || typeof detail !== "object") return null;
  const row = detail as Record<string, unknown>;
  if (row.reason === "lease_lost") return { reason: "lease_lost" };
  if (
    row.reason === "design_locked" &&
    typeof row.holder === "string" &&
    (row.action === "save" || row.action === "publish" || row.action === "archive")
  ) {
    return { reason: "design_locked", holder: row.holder, action: row.action };
  }
  return null;
}

export function designLockRejection(body: unknown): string | null {
  const rejection = parseLeaseRejection(body);
  if (!rejection) return null;
  switch (rejection.reason) {
    case "design_locked":
      return rejection.action === "save"
        ? `${rejection.holder} is editing`
        : `${rejection.holder} is editing, so this cannot be published or archived.`;
    case "lease_lost":
      return "Edit lock was lost. Reload the task and try again.";
    default: {
      const unreachable: never = rejection;
      throw new Error(`unknown lease rejection ${String(unreachable)}`);
    }
  }
}

function onScope(phase: LeasePhase, inScope: boolean, archived: boolean): LeaseStep {
  switch (phase.kind) {
    case "loading":
      if (!inScope) return stay(phase);
      return archived
        ? { phase: { kind: "archive" }, effect: "none" }
        : { phase: { kind: "claiming" }, effect: "claim" };
    case "paused":
      if (!inScope) return stay(phase);
      return archived
        ? { phase: { kind: "archive" }, effect: "none" }
        : { phase: { kind: "claiming" }, effect: "claim" };
    case "archive":
      if (!inScope || archived) return stay(phase);
      return { phase: { kind: "claiming" }, effect: "claim" };
    case "claiming":
    case "syncing":
    case "editing":
    case "watching":
      if (!inScope) return { phase: { kind: "paused" }, effect: "release" };
      return archived ? { phase: { kind: "archive" }, effect: "release" } : stay(phase);
    case "closed":
      return stay(phase);
    default: {
      const unreachable: never = phase;
      throw new Error(`unknown lease phase ${String(unreachable)}`);
    }
  }
}

function onClaimReply(phase: LeasePhase, reply: ClaimReply, sentAt: number): LeaseStep {
  const sync: LeaseStep = { phase: { kind: "syncing", grantedAt: sentAt }, effect: "sync" };
  switch (phase.kind) {
    case "loading":
      return stay(phase);
    case "archive":
    case "paused":
    case "closed":
      return { phase, effect: reply.state === "holding" ? "release" : "none" };
    case "claiming":
    case "editing":
      if (reply.state === "watching") return watching(reply.holder);
      return reply.fresh ? sync : { phase: { kind: "editing", lastOkAt: sentAt }, effect: "none" };
    case "syncing":
    case "watching":
      return reply.state === "watching" ? watching(reply.holder) : sync;
    default: {
      const unreachable: never = phase;
      throw new Error(`unknown lease phase ${String(unreachable)}`);
    }
  }
}

function watching(holder: string): LeaseStep {
  return { phase: { kind: "watching", holder }, effect: "none" };
}

function onTick(phase: LeasePhase, now: number, ttlSeconds: number): LeaseStep {
  switch (phase.kind) {
    case "editing": {
      const deadline = phase.lastOkAt + (ttlSeconds - LOCAL_MARGIN_SECONDS) * 1000;
      return now >= deadline
        ? { phase: { kind: "claiming" }, effect: "claim" }
        : { phase, effect: "claim" };
    }
    case "claiming":
    case "syncing":
    case "watching":
      return { phase, effect: "claim" };
    case "loading":
    case "archive":
    case "paused":
    case "closed":
      return stay(phase);
    default: {
      const unreachable: never = phase;
      throw new Error(`unknown lease phase ${String(unreachable)}`);
    }
  }
}

function onRejected(phase: LeasePhase, rejection: LeaseRejection): LeaseStep {
  switch (phase.kind) {
    case "claiming":
    case "syncing":
    case "editing":
    case "watching":
      break;
    case "loading":
    case "archive":
    case "paused":
    case "closed":
      return stay(phase);
    default: {
      const unreachable: never = phase;
      throw new Error(`unknown lease phase ${String(unreachable)}`);
    }
  }
  switch (rejection.reason) {
    case "design_locked":
      return watching(rejection.holder);
    case "lease_lost":
      return { phase: { kind: "claiming" }, effect: "claim" };
    default: {
      const unreachable: never = rejection;
      throw new Error(`unknown lease rejection ${String(unreachable)}`);
    }
  }
}

function stay(phase: LeasePhase): LeaseStep {
  return { phase, effect: "none" };
}
