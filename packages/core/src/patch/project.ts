import { PatchCompileError } from "./errors.js";
import { lastMetadataContribution, metadataSetsForEntity } from "./metadata.js";
import type { ExactPatchRef, MetadataSet, NodeId, SelectedGraph, VisualGraph, VisualProjectionInput } from "./model.js";
import { provenanceOf, NODE_DESCRIPTION_PROPERTY, NODE_LABEL_PROPERTY } from "./model.js";

function metadataForNode(graph: SelectedGraph, node: NodeId): readonly MetadataSet[] {
  return metadataSetsForEntity(graph, { kind: "node", id: node });
}

function property<T extends string | number>(
  graph: SelectedGraph,
  sets: readonly MetadataSet[],
  key: string,
  accepts: (value: unknown) => value is T,
): { value: T; source: ExactPatchRef } | undefined {
  const selected = lastMetadataContribution(
    graph,
    sets.flatMap((set) => {
      const value = set.properties[key];
      const source = provenanceOf(graph.provenance.metadataProperties, set.id)?.[key]?.at(-1);
      return accepts(value) && source !== undefined ? [{ value, source }] : [];
    }),
  );
  return selected === undefined ? undefined : { value: selected.value, source: selected.source.patch };
}

function stringProperty(graph: SelectedGraph, sets: readonly MetadataSet[], key: string): string | undefined {
  return property(graph, sets, key, (value): value is string => typeof value === "string")?.value;
}

function rankNodes(graph: SelectedGraph): Map<NodeId, number> {
  const dependencies = new Map<NodeId, NodeId[]>();
  for (const node of graph.nodes) dependencies.set(node.id, []);
  for (const edge of graph.edges) dependencies.get(edge.from)?.push(edge.to);
  const ranks = new Map<NodeId, number>();
  const active = new Set<NodeId>();
  const visit = (node: NodeId): number => {
    const known = ranks.get(node);
    if (known !== undefined) return known;
    if (active.has(node)) throw new PatchCompileError("dependency-cycle", "dependency edges contain a cycle");
    active.add(node);
    const rank = Math.max(-1, ...(dependencies.get(node) ?? []).map(visit)) + 1;
    active.delete(node);
    ranks.set(node, rank);
    return rank;
  };
  for (const node of graph.nodes) visit(node.id);
  return ranks;
}

function effectiveSource(graph: SelectedGraph, node: NodeId): ExactPatchRef {
  return (
    property(
      graph,
      metadataForNode(graph, node),
      NODE_LABEL_PROPERTY,
      (value): value is string => typeof value === "string",
    )?.source ??
    provenanceOf(graph.provenance.nodes, node)?.at(-1)?.patch ??
    graph.terminal
  );
}

export function nodeDisplayLabel(graph: SelectedGraph, node: NodeId): string | undefined {
  return stringProperty(graph, metadataForNode(graph, node), NODE_LABEL_PROPERTY);
}

export function projectVisualGraph(input: VisualProjectionInput): VisualGraph {
  const ranks = rankNodes(input.graph);
  const groups = input.graph.patchOrder.map((ref) => {
    const title = input.graph.patchMetadata[ref.identity]?.properties["patch:title"];
    return { id: ref.identity, label: typeof title === "string" ? title : ref.identity };
  });
  const nodes = input.graph.nodes.map((node) => {
    const sets = metadataForNode(input.graph, node.id);
    const label = stringProperty(input.graph, sets, NODE_LABEL_PROPERTY);
    if (label === undefined)
      throw new PatchCompileError(
        "missing-display-metadata",
        `node '${node.id}' is missing ${NODE_LABEL_PROPERTY} metadata`,
      );
    const source = effectiveSource(input.graph, node.id);
    const description = stringProperty(input.graph, sets, NODE_DESCRIPTION_PROPERTY);
    return {
      id: node.id,
      label,
      ...(description === undefined ? {} : { description }),
      groupId: source.identity,
      rank: ranks.get(node.id) ?? 0,
      tags: input.tags?.nodes?.[node.id] ?? [],
      annotations: input.annotations[node.id] ?? [],
      inspectorRef: `${source.identity}@${source.digest}/node/${node.id}`,
      contentSource: source,
    };
  });
  nodes.sort((left, right) => left.id.localeCompare(right.id));
  const edges = input.graph.edges.map((edge) => {
    return {
      id: edge.id,
      from: edge.from,
      to: edge.to,
      role: "dependency" as const,
      tags: input.tags?.edges?.[edge.id] ?? [],
    };
  });
  edges.sort((left, right) => left.id.localeCompare(right.id));
  return { groups, nodes, edges };
}
