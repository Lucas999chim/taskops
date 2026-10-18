import { parseDefinition } from "@/lib/dagDefinition";

/**
 * Entry node plus every downstream node, in the same topological order Clear uses.
 * Returns null when the node is missing or the downstream walk has a cycle.
 */
export function downstreamInOrder(definition: unknown, nodeId: string): string[] | null {
  const parsed = parseDefinition(definition);
  const nodes = parsed.nodes.map((node) => node.id);
  if (!nodes.includes(nodeId)) return null;

  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const id of nodes) {
    outgoing.set(id, []);
    indegree.set(id, 0);
  }
  for (const edge of parsed.edges) {
    outgoing.get(edge.source)?.push(edge.target);
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
  }

  const reachable = new Set<string>();
  const stack = [nodeId];
  while (stack.length > 0) {
    const name = stack.pop();
    if (name === undefined || reachable.has(name)) continue;
    reachable.add(name);
    stack.push(...(outgoing.get(name) ?? []));
  }

  const degree = new Map<string, number>();
  for (const name of reachable) degree.set(name, 0);
  for (const name of reachable) {
    for (const target of outgoing.get(name) ?? []) {
      if (!reachable.has(target)) continue;
      degree.set(target, (degree.get(target) ?? 0) + 1);
    }
  }

  const queue = nodes.filter((name) => reachable.has(name) && degree.get(name) === 0);
  if (queue.length === 0) return null;
  const order: string[] = [];
  while (queue.length > 0) {
    const name = queue.shift();
    if (name === undefined) break;
    order.push(name);
    for (const target of outgoing.get(name) ?? []) {
      if (!reachable.has(target)) continue;
      const next = (degree.get(target) ?? 0) - 1;
      degree.set(target, next);
      if (next === 0) queue.push(target);
    }
  }
  if (order.length !== reachable.size) return null;
  return order;
}
