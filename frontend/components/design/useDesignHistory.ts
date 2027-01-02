"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Edge } from "@xyflow/react";
import type { CanvasSnapshot } from "./designHelpers";
import type { OperatorFlowNode } from "@/lib/dagFlow";
import {
  EDIT_BATCH_MS,
  pushFutureSnapshot,
  pushPastSnapshot,
} from "@/lib/editHistory";
import type { TaskVariable } from "@/lib/runInputs";

export function useDesignHistory({
  nodes,
  edges,
  variables,
  selectedId,
  onApplySnapshot,
}: {
  nodes: OperatorFlowNode[];
  edges: Edge[];
  variables: TaskVariable[];
  selectedId: string | null;
  onApplySnapshot: (snapshot: CanvasSnapshot) => void;
}) {
  const [past, setPast] = useState<CanvasSnapshot[]>([]);
  const [future, setFuture] = useState<CanvasSnapshot[]>([]);
  const editBatchOpenRef = useRef(false);
  const editBatchTimerRef = useRef<number | null>(null);

  const closeEditBatch = useCallback(() => {
    if (editBatchTimerRef.current !== null) {
      window.clearTimeout(editBatchTimerRef.current);
      editBatchTimerRef.current = null;
    }
    editBatchOpenRef.current = false;
  }, []);

  useEffect(() => {
    closeEditBatch();
  }, [closeEditBatch, selectedId]);

  useEffect(() => {
    return () => {
      if (editBatchTimerRef.current !== null) {
        window.clearTimeout(editBatchTimerRef.current);
      }
    };
  }, []);

  const currentSnapshot = (): CanvasSnapshot => ({ nodes, edges, variables, selectedId });

  const pushHistory = () => {
    closeEditBatch();
    setPast((current) => pushPastSnapshot(current, currentSnapshot()));
    setFuture([]);
  };

  /** Record the first change of a 400ms typing burst; later keystrokes share it. */
  const beginEditBatch = () => {
    if (!editBatchOpenRef.current) {
      pushHistory();
      editBatchOpenRef.current = true;
    }
    if (editBatchTimerRef.current !== null) {
      window.clearTimeout(editBatchTimerRef.current);
    }
    editBatchTimerRef.current = window.setTimeout(() => {
      editBatchOpenRef.current = false;
      editBatchTimerRef.current = null;
    }, EDIT_BATCH_MS);
  };

  const undo = (blocked: boolean) => {
    if (blocked || past.length === 0) return;
    closeEditBatch();
    const previous = past[past.length - 1];
    setPast(past.slice(0, -1));
    setFuture(pushFutureSnapshot(future, currentSnapshot()));
    onApplySnapshot(previous);
  };

  const redo = (blocked: boolean) => {
    if (blocked || future.length === 0) return;
    closeEditBatch();
    const next = future[0];
    setFuture(future.slice(1));
    setPast(pushPastSnapshot(past, currentSnapshot()));
    onApplySnapshot(next);
  };

  const resetHistory = useCallback(() => {
    closeEditBatch();
    setPast([]);
    setFuture([]);
  }, [closeEditBatch]);

  return {
    past,
    future,
    closeEditBatch,
    pushHistory,
    beginEditBatch,
    undo,
    redo,
    resetHistory,
  };
}
