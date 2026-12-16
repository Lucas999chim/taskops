"use client";

import { Button, Modal } from "@/components/ui/kit";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLeaveGuard } from "@/components/LeaveGuard";
import { leavesDesignPath } from "@/lib/designLeave";

type NavigateEventLike = Event & {
  navigationType: string;
  cancelable: boolean;
  destination: { url: string; index: number };
};

type NavigationLike = {
  currentEntry: { index: number } | null;
  addEventListener: (type: "navigate", listener: (event: NavigateEventLike) => void) => void;
  removeEventListener: (type: "navigate", listener: (event: NavigateEventLike) => void) => void;
};

export function DesignLeaveGuard({
  dagId,
  dirty,
  publishing,
  onPublish,
  canPublish = true,
  onSaveDraft,
  savingDraft = false,
}: {
  dagId: string;
  dirty: boolean;
  publishing: boolean;
  onPublish: () => Promise<boolean>;
  canPublish?: boolean;
  onSaveDraft?: () => Promise<boolean>;
  savingDraft?: boolean;
}) {
  const { setBlocker } = useLeaveGuard();
  const [open, setOpen] = useState(false);
  const [trackedDirty, setTrackedDirty] = useState(dirty);
  const pendingRef = useRef<(() => void) | null>(null);
  const pendingTraversalRef = useRef(false);
  const allowLeaveRef = useRef(false);
  const busy = publishing || savingDraft;

  if (dirty !== trackedDirty) {
    setTrackedDirty(dirty);
    if (!dirty) setOpen(false);
  }

  const openLeave = useCallback((proceed: () => void, traversal = false) => {
    pendingRef.current = proceed;
    pendingTraversalRef.current = traversal;
    setOpen(true);
  }, []);

  const stay = useCallback(() => {
    if (busy) return;
    pendingRef.current = null;
    pendingTraversalRef.current = false;
    setOpen(false);
  }, [busy]);

  useEffect(() => {
    setBlocker((href, proceed) => {
      if (!dirty || !leavesDesignPath(href, dagId)) return false;
      openLeave(proceed);
      return true;
    });
    return () => setBlocker(null);
  }, [dagId, dirty, openLeave, setBlocker]);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (allowLeaveRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  useEffect(() => {
    if (!dirty) return;
    const navigation = readNavigation();
    if (navigation) {
      const onNavigate = (event: NavigateEventLike) => {
        if (event.navigationType !== "traverse") return;
        if (allowLeaveRef.current) {
          allowLeaveRef.current = false;
          return;
        }
        if (!leavesDesignPath(event.destination.url, dagId)) return;
        if (!event.cancelable) return;
        event.preventDefault();
        const backward = event.destination.index < (navigation.currentEntry?.index ?? 0);
        openLeave(() => {
          if (backward) window.history.back();
          else window.history.forward();
        }, true);
      };
      navigation.addEventListener("navigate", onNavigate);
      return () => navigation.removeEventListener("navigate", onNavigate);
    }

    const restoreRef = { current: false };
    const onPopState = (event: PopStateEvent) => {
      if (restoreRef.current) {
        restoreRef.current = false;
        event.stopImmediatePropagation();
        return;
      }
      if (allowLeaveRef.current) {
        allowLeaveRef.current = false;
        return;
      }
      if (!leavesDesignPath(window.location.href, dagId)) return;
      event.stopImmediatePropagation();
      restoreRef.current = true;
      openLeave(() => {
        allowLeaveRef.current = true;
        window.history.back();
      });
      window.setTimeout(() => window.history.forward(), 0);
    };
    window.addEventListener("popstate", onPopState, true);
    return () => window.removeEventListener("popstate", onPopState, true);
  }, [dagId, dirty, openLeave]);

  function completeLeave() {
    const proceed = pendingRef.current;
    const traversal = pendingTraversalRef.current;
    pendingRef.current = null;
    pendingTraversalRef.current = false;
    if (traversal) allowLeaveRef.current = true;
    setOpen(false);
    proceed?.();
  }

  function failLeave() {
    pendingRef.current = null;
    pendingTraversalRef.current = false;
    setOpen(false);
  }

  async function saveAndLeave() {
    if (busy || !onSaveDraft) return;
    let saved = false;
    try {
      saved = await onSaveDraft();
    } catch {
      saved = false;
    }
    if (!saved) {
      failLeave();
      return;
    }
    completeLeave();
  }

  async function publishAndLeave() {
    if (busy) return;
    let published = false;
    try {
      published = await onPublish();
    } catch {
      published = false;
    }
    if (!published) {
      failLeave();
      return;
    }
    completeLeave();
  }

  function discardAndLeave() {
    if (busy) return;
    completeLeave();
  }

  return (
    <Modal
      title="Leave this page?"
      open={open}
      onCancel={stay}
      mask={{ closable: !busy }}
      keyboard={!busy}
      closable={!busy}
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={discardAndLeave} disabled={busy}>
            Discard &amp; leave
          </Button>
          {canPublish ? (
            <Button loading={publishing} onClick={() => void publishAndLeave()} disabled={busy}>
              Publish &amp; leave
            </Button>
          ) : null}
          {onSaveDraft ? (
            <Button loading={savingDraft} onClick={() => void saveAndLeave()} disabled={busy}>
              Save draft &amp; leave
            </Button>
          ) : null}
          <Button type="primary" onClick={stay} disabled={busy}>
            Stay
          </Button>
        </div>
      }
    >
      This canvas has unsaved changes.
    </Modal>
  );
}

function readNavigation(): NavigationLike | null {
  const candidate = (window as Window & { navigation?: NavigationLike }).navigation;
  if (!candidate || typeof candidate.addEventListener !== "function") return null;
  return candidate;
}
