import {
  exactPatchRefKey,
  type EdgeId,
  type ExactPatchRef,
  type MetadataSetId,
  type NodeId,
  type PatchId,
  type SemanticOperation,
  type StructureEdge,
} from "./model.js";

export type NodeNamespace = `node-${string}-`;
export type EdgeNamespace = `edge-${string}-`;
export type MetadataSetNamespace = `metadata-${string}-`;

/**
 * A publisher's Edge and MetadataSet namespaces share its Node namespace's key:
 * `node-<key>-` names `edge-<key>-` and `metadata-<key>-`. Profiles and principals store only
 * the Node namespace.
 */
export function publisherNamespaces(namespace: NodeNamespace): {
  edge: EdgeNamespace;
  metadataSet: MetadataSetNamespace;
} {
  const key = namespace.slice("node-".length, -1);
  return { edge: `edge-${key}-`, metadataSet: `metadata-${key}-` };
}

/** Place IDs in a publisher's namespaces. Idempotent: an ID already there stays. */
export function publisherQualifiers(namespace: NodeNamespace) {
  const { edge, metadataSet } = publisherNamespaces(namespace);
  // Each kind's prefix (`node-`, `edge-`, `metadata-`) ends at an ID's first hyphen.
  const rest = (id: string) => id.slice(id.indexOf("-") + 1);
  return {
    node: (id: NodeId): NodeId => (id.startsWith(namespace) ? id : `${namespace}${rest(id)}`),
    edge: (id: EdgeId): EdgeId => (id.startsWith(edge) ? id : `${edge}${rest(id)}`),
    metadataSet: (id: MetadataSetId): MetadataSetId => (id.startsWith(metadataSet) ? id : `${metadataSet}${rest(id)}`),
  };
}

/**
 * How a principal's own published Nodes read inside one of its Notebooks. Capture names a
 * Notebook's Node `node-x` from outside as `<namespace>x`; inside that principal's Notebook the
 * qualified ID reads as `node-x` again, like a Common Lisp package's own symbols reading
 * unqualified at home. Keys are qualified IDs, values the Notebook's short IDs.
 *
 * Only an ID the Notebook's own delta still declares is an alias. A short ID that some base in the
 * same resolution also declares unqualified (an official Node, say) stays ambiguous, so its
 * qualified twin stays qualified and the two remain distinct Nodes. Everything else keeps its
 * stored name. Aliases are a compile-time view: stored revisions, digests and chunks keep their
 * authored IDs.
 */
export type NodeAliases = ReadonlyMap<NodeId, NodeId>;

export const NO_NODE_ALIASES: NodeAliases = new Map();

/** Qualified Edge IDs whose relocated endpoints match the Notebook's own declaration. */
export type EdgeAliases = ReadonlyMap<EdgeId, EdgeId>;
/** Qualified MetadataSet IDs that merge with a short declaration in the selected reading. */
export type MetadataSetAliases = ReadonlyMap<MetadataSetId, MetadataSetId>;

/** How a principal's own published Nodes, Edges and MetadataSets read inside one of its Notebooks. */
export interface NotebookAliases {
  readonly nodes: NodeAliases;
  readonly edges: EdgeAliases;
  readonly metadataSets: MetadataSetAliases;
}

export const NO_NOTEBOOK_ALIASES: NotebookAliasScope = {
  nodes: NO_NODE_ALIASES,
  edges: new Map(),
  metadataSets: new Map(),
};

/** Node and Edge aliases are known before selecting exports. Sets need the selected path. */
export interface NotebookAliasScope extends NotebookAliases {
  readonly metadataNamespaces?: readonly MetadataSetNamespace[];
}

export type NotebookAliasInput = NotebookAliasScope | NodeAliases;

export function notebookAliasScope(input?: NotebookAliasInput): NotebookAliasScope {
  if (!input || input === NO_NODE_ALIASES) return NO_NOTEBOOK_ALIASES;
  return "nodes" in input ? input : { ...NO_NOTEBOOK_ALIASES, nodes: input };
}

export interface PatchSelection extends ReadonlyMap<PatchId, ExactPatchRef> {
  readonly aliases?: NotebookAliasScope;
}

export function notebookBaseSelection(bases: readonly ExactPatchRef[], input?: NotebookAliasInput): PatchSelection {
  return Object.assign(new Map(bases.map((ref) => [ref.identity, ref])), { aliases: notebookAliasScope(input) });
}

/**
 * Aliases for a Notebook with one or more publisher Node namespaces (`node-<key>-`).
 * `own` lists the Node IDs the Notebook's own delta declares with `add-node`; `baseDeclared` the
 * Node IDs any base in the resolution declares.
 */
export function notebookNodeAliases(
  namespace: NodeNamespace | readonly NodeNamespace[] | undefined,
  own: Iterable<NodeId>,
  baseDeclared: Iterable<NodeId>,
): NodeAliases {
  const namespaces = typeof namespace === "string" ? [namespace] : (namespace ?? []);
  if (!namespaces.length) return NO_NODE_ALIASES;
  const declared = new Set(baseDeclared);
  const aliases = new Map<NodeId, NodeId>();
  for (const id of own) {
    if (declared.has(id) || namespaces.some((prefix) => id.startsWith(prefix))) continue;
    for (const prefix of namespaces) aliases.set(`${prefix}${id.slice("node-".length)}`, id);
  }
  return aliases;
}

export function declaredNodeIds(operations: Iterable<SemanticOperation>) {
  return Array.from(operations).flatMap((op) => (op.kind === "add-node" ? [op.node.id] : []));
}

export function notebookStructuralAliases(
  namespace: NodeNamespace | readonly NodeNamespace[],
  own: readonly SemanticOperation[],
  bases: readonly SemanticOperation[],
): NotebookAliasScope {
  const namespaces = (typeof namespace === "string" ? [namespace] : namespace).map(publisherNamespaces);
  const nodes = notebookNodeAliases(namespace, declaredNodeIds(own), declaredNodeIds(bases));
  const authored = new Map<EdgeId, StructureEdge[]>();
  for (const op of bases)
    if (op.kind === "add-edge") {
      const group = authored.get(op.edge.id);
      if (group) group.push(op.edge);
      else authored.set(op.edge.id, [op.edge]);
    }
  const edges = new Map<EdgeId, EdgeId>();
  for (const op of own)
    if (op.kind === "add-edge") {
      const { id, from, to } = op.edge;
      if (authored.has(id) || namespaces.some(({ edge }) => id.startsWith(edge))) continue;
      for (const { edge } of namespaces) {
        const qualified: EdgeId = `${edge}${id.slice("edge-".length)}`;
        if (
          authored
            .get(qualified)
            ?.every((e) => relativeNodeId(nodes, e.from) === from && relativeNodeId(nodes, e.to) === to)
        )
          edges.set(qualified, id);
      }
    }
  return { ...NO_NOTEBOOK_ALIASES, nodes, edges, metadataNamespaces: namespaces.map(({ metadataSet }) => metadataSet) };
}

/** Load structural declarations including masked and taken-out ones, in selected revisions. */
export async function notebookBaseStructure(
  terminal: ExactPatchRef | undefined,
  bases: readonly ExactPatchRef[],
  read: (ref: ExactPatchRef) => Promise<{ operations: Iterable<SemanticOperation>; bases: readonly ExactPatchRef[] }>,
) {
  const selected = new Map(bases.map((base) => [base.identity, base]));
  const seen = new Set(terminal && [exactPatchRefKey(terminal)]);
  const declared: SemanticOperation[] = [];
  async function visit(ref: ExactPatchRef) {
    const key = exactPatchRefKey(ref);
    if (seen.has(key)) return;
    seen.add(key);
    const header = await read(ref);
    for (const op of header.operations) if (op.kind === "add-node" || op.kind === "add-edge") declared.push(op);
    for (const base of header.bases) await visit(selected.get(base.identity) ?? base);
  }
  for (const base of bases) await visit(base);
  return declared;
}

/** Possible MetadataSet aliases; resolve them after the selected exports are known. */
export function metadataAliasCandidates(
  scope: NotebookAliasScope,
  own: Iterable<SemanticOperation>,
): MetadataSetAliases {
  if (!scope.metadataNamespaces?.length) return scope.metadataSets;
  const aliases = new Map(scope.metadataSets);
  for (const op of own) {
    if (op.kind !== "add-metadata-set") continue;
    const { id } = op.metadataSet;
    if (scope.metadataNamespaces.some((prefix) => id.startsWith(prefix))) continue;
    for (const prefix of scope.metadataNamespaces) aliases.set(`${prefix}${id.slice("metadata-".length)}`, id);
  }
  return aliases;
}

/** Resolve Notebook-relative IDs to their stored names when reading a base. */
export function storedIdLookup<Id extends string>(aliases: ReadonlyMap<Id, Id>) {
  const stored = new Map(Array.from(aliases, ([qualified, relative]) => [relative, qualified]));
  return (id: Id) => stored.get(id) ?? id;
}

export const storedNodeLookup = storedIdLookup<NodeId>;

/** The ID `id` reads as under `aliases`. */
export function relativeNodeId<Id extends string>(aliases: ReadonlyMap<Id, Id>, id: Id): Id {
  return aliases.get(id) ?? id;
}
