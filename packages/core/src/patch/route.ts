import { PatchCompileError } from "./errors.js";
import type { NodeId, ResolvedGraph, StructureNode } from "./model.js";

export type RouteResult =
  | { readonly kind: "found"; readonly nodes: readonly StructureNode[] }
  | { readonly kind: "missing-target"; readonly target: NodeId };

/** Returns the target's complete prerequisite cone in stable dependency order. */
export function route(graph: Pick<ResolvedGraph, "nodes" | "edges">, target: NodeId): RouteResult {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  if (!nodes.has(target)) return { kind: "missing-target", target };
  const prerequisites = new Map<NodeId, NodeId[]>();
  for (const { from, to } of graph.edges) {
    const incoming = prerequisites.get(to);
    if (incoming) incoming.push(from);
    else prerequisites.set(to, [from]);
  }

  const ordered: StructureNode[] = [];
  const visited = new Set<NodeId>();
  const active = new Set<NodeId>();
  const visit = (id: NodeId): void => {
    if (visited.has(id)) return;
    if (active.has(id)) throw new PatchCompileError("dependency-cycle", "dependency edges contain a cycle");

    const node = nodes.get(id);
    if (node === undefined) throw new PatchCompileError("dangling-query", `cone targets missing node '${id}'`);
    active.add(id);
    for (const prerequisite of prerequisites.get(id) ?? []) visit(prerequisite);
    active.delete(id);
    visited.add(id);
    ordered.push(node);
  };

  visit(target);
  return { kind: "found", nodes: ordered };
}
