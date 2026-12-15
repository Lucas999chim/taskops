"use client";

import { Button, Modal, Space } from "@/components/ui/kit";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLeaveGuard } from "@/components/LeaveGuard";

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
}: {
  dagId: string;
  dirty: boolean;
  publishing: boolean;
  onPublish: () => Promise<boolean>;
  canPublish?: boolean;
}) {
  const { setBlocker } = useLeaveGuard();
  const [open, setOpen] = useState(false);
  const [trackedDirty, setTrackedDirty] = useState(dirty);
  const pendingRef = useRef<(() => void) | null>(null);
  const allowLeaveRef = useRef(false);

  if (dirty !== trackedDirty) {
    setTrackedDirty(dirty);
    if (!dirty) setOpen(false);
  }

  const openLeave = useCallback((proceed: () => void) => {
    pendingRef.current = proceed;
    setOpen(true);
  }, []);

  const stay = useCallback(() => {
    if (publishing) return;
    pendingRef.current = null;
    setOpen(false);
  }, [publishing]);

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
        if (allowLeaveRef.current) return;
        if (!leavesDesignPath(event.destination.url, dagId)) return;
        if (!event.cancelable) return;
        event.preventDefault();
        const backward = event.destination.index < (navigation.currentEntry?.index ?? 0);
        openLeave(() => {
          allowLeaveRef.current = true;
          if (backward) window.history.back();
          else window.history.forward();
        });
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
      if (allowLeaveRef.current) return;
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

  async function publishAndLeave() {
    const proceed = pendingRef.current;
    const published = await onPublish();
    if (!published) {
      pendingRef.current = null;
      setOpen(false);
      return;
    }
    pendingRef.current = null;
    allowLeaveRef.current = true;
    setOpen(false);
    proceed?.();
  }

  function discardAndLeave() {
    if (publishing) return;
    const proceed = pendingRef.current;
    pendingRef.current = null;
    allowLeaveRef.current = true;
    setOpen(false);
    proceed?.();
  }

  return (
    <Modal
      title="Leave this page?"
      open={open}
      onCancel={stay}
      mask={{ closable: !publishing }}
      keyboard={!publishing}
      closable={!publishing}
      footer={
        <Space>
          <Button onClick={discardAndLeave} disabled={publishing}>
            Leave
          </Button>
          {canPublish ? (
            <Button loading={publishing} onClick={() => void publishAndLeave()}>
              Publish
            </Button>
          ) : null}
          <Button type="primary" onClick={stay} disabled={publishing}>
            Stay
          </Button>
        </Space>
      }
    >
      This canvas has unsaved changes.
    </Modal>
  );
}

function leavesDesignPath(href: string, dagId: string): boolean {
  try {
    const url = new URL(href, window.location.origin);
    if (url.origin !== window.location.origin) return true;
    return decodeURIComponent(url.pathname) !== `/tasks/${dagId}/design`;
  } catch {
    return true;
  }
}

function readNavigation(): NavigationLike | null {
  const candidate = (window as Window & { navigation?: NavigationLike }).navigation;
  if (!candidate || typeof candidate.addEventListener !== "function") return null;
  return candidate;
}
