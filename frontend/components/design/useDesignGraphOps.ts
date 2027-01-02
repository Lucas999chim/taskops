"use client";

import { useCallback, useRef } from "react";
import {
  addEdge,
  applyNodeChanges,
  type Connection,
  type Edge,
  type NodeChange,
} from "@xyflow/react";
import type { EnvRow } from "@/components/operators/EnvVarsEditor";
import type { App } from "@/components/ui/kit";
import { autoLayout } from "@/lib/autoLayout";
import type { OperatorConfig } from "@/lib/dagDefinition";
import {
  edgeId,
  freshNode,
  isLabeledBranchNode,
  nextNodeId,
  nextSelectedIdFromChanges,
  pastedNodeData,
  type OperatorFlowNode,
} from "@/lib/dagFlow";
import type { OperatorCatalogEntry } from "@/lib/operatorCatalog";
import type { InputField, TaskVariable } from "@/lib/runInputs";

export function useDesignGraphOps({
  nodes,
  edges,
  selectedId,
  protectedIds,
  nodesRef,
  selectedIdRef,
  catalogById,
  editingBlocked,
  pushHistory,
  beginEditBatch,
  setNodes,
  setEdges,
  setVariables,
  setEnvDraftRowsByNode,
  setSelectedId,
  setFocusField,
  setFitToken,
  selectNode,
  onNodesChange,
  message,
}: {
  nodes: OperatorFlowNode[];
  edges: Edge[];
  selectedId: string | null;
  protectedIds: Set<string>;
  nodesRef: React.RefObject<OperatorFlowNode[]>;
  selectedIdRef: React.RefObject<string | null>;
  catalogById: ReadonlyMap<string, OperatorCatalogEntry>;
  editingBlocked: () => boolean;
  pushHistory: () => void;
  beginEditBatch: () => void;
  setNodes: React.Dispatch<React.SetStateAction<OperatorFlowNode[]>>;
  setEdges: React.Dispatch<React.SetStateAction<Edge[]>>;
  setVariables: React.Dispatch<React.SetStateAction<TaskVariable[]>>;
  setEnvDraftRowsByNode: React.Dispatch<React.SetStateAction<Record<string, EnvRow[]>>>;
  setSelectedId: React.Dispatch<React.SetStateAction<string | null>>;
  setFocusField: React.Dispatch<
    React.SetStateAction<{ nodeId: string; field: string; token: number } | null>
  >;
  setFitToken: React.Dispatch<React.SetStateAction<number>>;
  selectNode: (nodeId: string | null) => void;
  onNodesChange: (changes: NodeChange<OperatorFlowNode>[]) => void;
  message: ReturnType<typeof App.useApp>["message"];
}) {
  const clipboardRef = useRef<OperatorFlowNode | null>(null);
  const insertPointRef = useRef<(() => { x: number; y: number }) | null>(null);

  const registerInsertPoint = useCallback((getPoint: () => { x: number; y: number }) => {
    insertPointRef.current = getPoint;
  }, []);

  const catalogEntry = (operator: string) => catalogById.get(operator) ?? null;

  const addOperator = (operator: string) => {
    if (editingBlocked()) return;
    pushHistory();
    const id = nextNodeId(nodes);
    const index = Number(id.slice(1));
    const node = freshNode(
      operator,
      Number.isFinite(index) ? index : nodes.length + 1,
      catalogEntry(operator),
    );
    node.id = id;
    const center = insertPointRef.current?.();
    if (center) {
      // Drop new nodes into the visible canvas instead of an off-screen grid.
      // Pick the first nearby slot that does not overlap an existing node.
      const candidates = [
        [0, 0],
        [0, 150],
        [240, 0],
        [0, -150],
        [-240, 0],
        [240, 150],
        [-240, 150],
        [240, -150],
        [-240, -150],
      ];
      node.position =
        candidates
          .map(([dx, dy]) => ({ x: center.x - 90 + dx, y: center.y - 20 + dy }))
          .find(
            (point) =>
              !nodes.some(
                (item) =>
                  Math.abs(item.position.x - point.x) < 200 &&
                  Math.abs(item.position.y - point.y) < 110,
              ),
          ) ?? { x: center.x - 90, y: center.y - 20 };
    }
    setNodes((current) => [...current, node]);
    setSelectedId(id);
    setFocusField(null);
  };

  const addOperatorAt = (operator: string, position: { x: number; y: number }) => {
    if (editingBlocked()) return;
    pushHistory();
    const id = nextNodeId(nodes);
    const index = Number(id.slice(1));
    const node = freshNode(
      operator,
      Number.isFinite(index) ? index : nodes.length + 1,
      catalogEntry(operator),
    );
    node.id = id;
    node.position = { x: position.x - 90, y: position.y - 24 };
    setNodes((current) => [...current, node]);
    setSelectedId(id);
    setFocusField(null);
  };

  const quickAddOperator = (
    operator: string,
    position: { x: number; y: number },
    sourceId: string,
    sourceHandle: string | null,
  ) => {
    if (editingBlocked()) return;
    const source = nodes.find((node) => node.id === sourceId);
    if (!source) return;
    const labeled = isLabeledBranchNode(source);
    const handle =
      labeled && (sourceHandle === "true" || sourceHandle === "false") ? sourceHandle : null;
    if (labeled && handle === null) return;
    pushHistory();
    const id = nextNodeId(nodes);
    const index = Number(id.slice(1));
    const node = freshNode(
      operator,
      Number.isFinite(index) ? index : nodes.length + 1,
      catalogEntry(operator),
    );
    node.id = id;
    node.position = position;
    setNodes((current) => [...current, node]);
    setEdges((current) =>
      addEdge(
        {
          id: edgeId(sourceId, id),
          source: sourceId,
          target: id,
          ...(handle ? { label: handle, sourceHandle: handle } : {}),
        },
        current,
      ),
    );
    setSelectedId(id);
    setFocusField(null);
  };

  const layoutCanvas = () => {
    if (editingBlocked()) return;
    const positions = autoLayout(nodes, edges);
    if (positions.size === 0) return;
    pushHistory();
    setNodes((current) =>
      current.map((node) => {
        const position = positions.get(node.id);
        return position ? { ...node, position } : node;
      }),
    );
    setFitToken((value) => value + 1);
  };

  const onConnect = (connection: Connection) => {
    if (editingBlocked() || !connection.source || !connection.target) return;
    const sourceNode = nodes.find((node) => node.id === connection.source);
    const handle = connection.sourceHandle;
    const label =
      isLabeledBranchNode(sourceNode) && (handle === "true" || handle === "false")
        ? handle
        : undefined;
    pushHistory();
    setEdges((current) =>
      addEdge(
        {
          ...connection,
          id: edgeId(connection.source ?? "", connection.target ?? ""),
          label,
          sourceHandle: label,
        },
        current,
      ),
    );
  };

  const updateSelected = (config: OperatorConfig, passOutput: boolean) => {
    if (editingBlocked() || !selectedId) return;
    beginEditBatch();
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, config, passOutput } } : node,
      ),
    );
  };

  const updateDisplayName = (displayName: string) => {
    if (editingBlocked() || !selectedId) return;
    beginEditBatch();
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, displayName } } : node,
      ),
    );
  };

  const updateInputs = (inputs: InputField[]) => {
    if (editingBlocked()) return;
    beginEditBatch();
    setNodes((current) =>
      current.map((node) =>
        node.data.operator === "start" ? { ...node, data: { ...node.data, inputs } } : node,
      ),
    );
  };

  const updateVariables = (next: TaskVariable[]) => {
    if (editingBlocked()) return;
    beginEditBatch();
    setVariables(next);
  };

  const updateDescription = (description: string) => {
    if (editingBlocked() || !selectedId) return;
    beginEditBatch();
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, description } } : node,
      ),
    );
  };

  const updateTriggerRule = (triggerRule: OperatorFlowNode["data"]["triggerRule"]) => {
    if (editingBlocked() || !selectedId) return;
    beginEditBatch();
    setNodes((current) =>
      current.map((node) =>
        node.id === selectedId ? { ...node, data: { ...node.data, triggerRule } } : node,
      ),
    );
  };

  const deleteSelected = () => {
    if (editingBlocked() || !selectedId) return;
    if (nodes.some((node) => node.id === selectedId && node.data.operator === "start")) return;
    pushHistory();
    const id = selectedId;
    setNodes((current) => current.filter((node) => node.id !== id));
    setEdges((current) => current.filter((edge) => edge.source !== id && edge.target !== id));
    setEnvDraftRowsByNode((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    setSelectedId(null);
  };

  const copySelected = () => {
    if (editingBlocked() || !selectedId) return;
    const source = nodes.find((node) => node.id === selectedId);
    const operator = source?.data.operator;
    if (!source || operator === undefined || operator === "start") return;
    clipboardRef.current = source;
    message.success("Node copied");
  };

  const pasteNode = () => {
    if (editingBlocked()) return;
    const source = clipboardRef.current;
    const operator = source?.data.operator;
    if (!source || operator === undefined || operator === "start") return;
    pushHistory();
    const id = nextNodeId(nodes);
    const index = Number(id.slice(1));
    const placed = freshNode(
      operator,
      Number.isFinite(index) ? index : nodes.length + 1,
      catalogEntry(operator),
    );
    const node: OperatorFlowNode = {
      ...placed,
      id,
      position: { x: source.position.x + 48, y: source.position.y + 72 },
      data: pastedNodeData(source),
    };
    setNodes((current) => [...current, node]);
    setSelectedId(id);
    setFocusField(null);
  };

  const handleNodesChange = (changes: NodeChange<OperatorFlowNode>[]) => {
    const allowedChanges = changes.filter(
      (change) => change.type !== "remove" || !protectedIds.has(change.id),
    );
    const prevNodes = nodesRef.current;
    nodesRef.current = applyNodeChanges(allowedChanges, prevNodes);
    onNodesChange(allowedChanges);
    const removedIds = allowedChanges
      .filter((change) => change.type === "remove")
      .map((change) => change.id);
    if (removedIds.length > 0) {
      setEnvDraftRowsByNode((current) => {
        if (!removedIds.some((id) => id in current)) return current;
        const next = { ...current };
        for (const id of removedIds) delete next[id];
        return next;
      });
    }
    const nextSelected = nextSelectedIdFromChanges(
      selectedIdRef.current,
      prevNodes,
      allowedChanges,
    );
    if (nextSelected !== undefined && nextSelected !== selectedIdRef.current) {
      selectNode(nextSelected);
    }
  };

  return {
    registerInsertPoint,
    addOperator,
    addOperatorAt,
    quickAddOperator,
    layoutCanvas,
    onConnect,
    updateSelected,
    updateDisplayName,
    updateInputs,
    updateVariables,
    updateDescription,
    updateTriggerRule,
    deleteSelected,
    copySelected,
    pasteNode,
    handleNodesChange,
  };
}
