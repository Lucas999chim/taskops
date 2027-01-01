/**
 * Deterministic left-to-right layout for a DAG canvas.
 *
 * Ranks come from the longest path to each node, so a node always sits to the
 * right of every upstream parent. Nodes that share a rank are stacked in their
 * previous vertical order, which keeps manual placement recognisable after a
 * re-layout.
 */

export const AUTO_LAYOUT_COLUMN_GAP = 280;
export const AUTO_LAYOUT_ROW_GAP = 128;
export const AUTO_LAYOUT_ORIGIN_X = 80;
export const AUTO_LAYOUT_ORIGIN_Y = 120;

export type LayoutNode = {
  id: string;
  position: { x: number; y: number };
};

export type LayoutEdge = { source: string; target: string };

export function autoLayout(
  nodes: readonly LayoutNode[],
  edges: readonly LayoutEdge[],
): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>();
  if (nodes.length === 0) return positions;

  const order = new Map<string, number>();
  nodes.forEach((node, index) => order.set(node.id, index));

  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const node of nodes) {
    outgoing.set(node.id, []);
    indegree.set(node.id, 0);
  }
  for (const edge of edges) {
    if (!outgoing.has(edge.source) || !indegree.has(edge.target)) continue;
    outgoing.get(edge.source)?.push(edge.target);
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
  }

  const rank = new Map<string, number>();
  for (const node of nodes) rank.set(node.id, 0);

  // Kahn's algorithm. A cycle leaves its members unranked; they keep rank 0 and
  // are still placed, so a malformed graph never produces NaN positions.
  const queue = nodes
    .filter((node) => (indegree.get(node.id) ?? 0) === 0)
    .map((node) => node.id)
    .sort((left, right) => compareOrder(left, right, order));

  const settled = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (settled.has(id)) continue;
    settled.add(id);
    for (const target of outgoing.get(id) ?? []) {
      rank.set(target, Math.max(rank.get(target) ?? 0, (rank.get(id) ?? 0) + 1));
      const remaining = (indegree.get(target) ?? 0) - 1;
      indegree.set(target, remaining);
      if (remaining === 0) {
        queue.push(target);
        queue.sort((left, right) => compareOrder(left, right, order));
      }
    }
  }

  const layers = new Map<number, string[]>();
  for (const node of nodes) {
    const layer = rank.get(node.id) ?? 0;
    const members = layers.get(layer) ?? [];
    members.push(node.id);
    layers.set(layer, members);
  }

  const sortedLayers = [...layers.entries()].sort(([left], [right]) => left - right);
  const tallest = sortedLayers.reduce((max, [, members]) => Math.max(max, members.length), 1);

  for (const [layer, members] of sortedLayers) {
    const sorted = [...members].sort((left, right) => {
      const leftNode = nodes.find((node) => node.id === left);
      const rightNode = nodes.find((node) => node.id === right);
      const byY = (leftNode?.position.y ?? 0) - (rightNode?.position.y ?? 0);
      if (Math.abs(byY) > 0.5) return byY;
      const byX = (leftNode?.position.x ?? 0) - (rightNode?.position.x ?? 0);
      if (Math.abs(byX) > 0.5) return byX;
      return compareOrder(left, right, order);
    });
    // Center a short layer against the tallest column so the graph reads as a
    // balanced tree instead of clinging to the top edge.
    const offset = (tallest - sorted.length) / 2;
    sorted.forEach((id, index) => {
      positions.set(id, {
        x: AUTO_LAYOUT_ORIGIN_X + layer * AUTO_LAYOUT_COLUMN_GAP,
        y: AUTO_LAYOUT_ORIGIN_Y + (index + offset) * AUTO_LAYOUT_ROW_GAP,
      });
    });
  }

  return positions;
}

/**
 * Deterministic top-to-bottom layout for a read-only run snapshot.
 *
 * Ranks come from the longest path to each node, so every downstream node sits
 * below all of its parents. Nodes sharing a rank are spread horizontally by
 * their previous left-to-right position, leaving enough room for the widest
 * operator card without overlap.
 */
export const AUTO_LAYOUT_VERTICAL_COLUMN_GAP = 300;
export const AUTO_LAYOUT_VERTICAL_ROW_GAP = 160;
export const AUTO_LAYOUT_VERTICAL_ORIGIN_X = 80;
export const AUTO_LAYOUT_VERTICAL_ORIGIN_Y = 40;

export function autoLayoutVertical(
  nodes: readonly LayoutNode[],
  edges: readonly LayoutEdge[],
): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>();
  if (nodes.length === 0) return positions;

  const order = new Map<string, number>();
  nodes.forEach((node, index) => order.set(node.id, index));

  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const node of nodes) {
    outgoing.set(node.id, []);
    indegree.set(node.id, 0);
  }
  for (const edge of edges) {
    if (!outgoing.has(edge.source) || !indegree.has(edge.target)) continue;
    outgoing.get(edge.source)?.push(edge.target);
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
  }

  const rank = new Map<string, number>();
  for (const node of nodes) rank.set(node.id, 0);

  // Kahn's algorithm; cyclic leftovers stay at rank 0 and remain placeable.
  const queue = nodes
    .filter((node) => (indegree.get(node.id) ?? 0) === 0)
    .map((node) => node.id)
    .sort((left, right) => compareOrder(left, right, order));

  const settled = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift() as string;
    if (settled.has(id)) continue;
    settled.add(id);
    for (const target of outgoing.get(id) ?? []) {
      rank.set(target, Math.max(rank.get(target) ?? 0, (rank.get(id) ?? 0) + 1));
      const remaining = (indegree.get(target) ?? 0) - 1;
      indegree.set(target, remaining);
      if (remaining === 0) {
        queue.push(target);
        queue.sort((left, right) => compareOrder(left, right, order));
      }
    }
  }

  const layers = new Map<number, string[]>();
  for (const node of nodes) {
    const layer = rank.get(node.id) ?? 0;
    const members = layers.get(layer) ?? [];
    members.push(node.id);
    layers.set(layer, members);
  }

  const sortedLayers = [...layers.entries()].sort(([left], [right]) => left - right);
  const widest = sortedLayers.reduce((max, [, members]) => Math.max(max, members.length), 1);

  for (const [layer, members] of sortedLayers) {
    const sorted = [...members].sort((left, right) => {
      const leftNode = nodes.find((node) => node.id === left);
      const rightNode = nodes.find((node) => node.id === right);
      const byX = (leftNode?.position.x ?? 0) - (rightNode?.position.x ?? 0);
      if (Math.abs(byX) > 0.5) return byX;
      const byY = (leftNode?.position.y ?? 0) - (rightNode?.position.y ?? 0);
      if (Math.abs(byY) > 0.5) return byY;
      return compareOrder(left, right, order);
    });
    const offset = (widest - sorted.length) / 2;
    sorted.forEach((id, index) => {
      positions.set(id, {
        x: AUTO_LAYOUT_VERTICAL_ORIGIN_X + (index + offset) * AUTO_LAYOUT_VERTICAL_COLUMN_GAP,
        y: AUTO_LAYOUT_VERTICAL_ORIGIN_Y + layer * AUTO_LAYOUT_VERTICAL_ROW_GAP,
      });
    });
  }

  return positions;
}

function compareOrder(left: string, right: string, order: Map<string, number>): number {
  return (order.get(left) ?? 0) - (order.get(right) ?? 0);
}
