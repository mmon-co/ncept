import {
  exactPatchRefKey,
  type EdgeId,
  type ExactPatchRef,
  type MetadataSetId,
  type NodeId,
  type PatchId,
  type SemanticOperation,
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

/** Qualified Edge IDs to the Notebook's short IDs, under the rules NodeAliases states. */
export type EdgeAliases = ReadonlyMap<EdgeId, EdgeId>;
/** Qualified MetadataSet IDs to the Notebook's short IDs, under the rules NodeAliases states. */
export type MetadataSetAliases = ReadonlyMap<MetadataSetId, MetadataSetId>;

/** How a principal's own published Nodes, Edges and MetadataSets read inside one of its Notebooks. */
export interface NotebookAliases {
  readonly nodes: NodeAliases;
  readonly edges: EdgeAliases;
  readonly metadataSets: MetadataSetAliases;
}

export const NO_NOTEBOOK_ALIASES: NotebookAliases = {
  nodes: NO_NODE_ALIASES,
  edges: new Map(),
  metadataSets: new Map(),
};

/** Keep the Notebook's Node names with its base bindings wherever a reading is passed on. */
export interface PatchSelection extends ReadonlyMap<PatchId, ExactPatchRef> {
  readonly aliases?: NodeAliases;
}

export function notebookBaseSelection(bases: readonly ExactPatchRef[], aliases: NodeAliases): PatchSelection {
  return Object.assign(new Map(bases.map((ref) => [ref.identity, ref])), { aliases });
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

/** Include masked declarations, but only from revisions selected in this Notebook. */
export async function notebookBaseNodeIds(
  terminal: ExactPatchRef | undefined,
  bases: readonly ExactPatchRef[],
  read: (ref: ExactPatchRef) => Promise<{ nodes: readonly NodeId[]; bases: readonly ExactPatchRef[] }>,
) {
  const selected = new Map(bases.map((base) => [base.identity, base]));
  const seen = new Set(terminal && [exactPatchRefKey(terminal)]);
  const declared = new Set<NodeId>();
  async function visit(ref: ExactPatchRef) {
    const key = exactPatchRefKey(ref);
    if (seen.has(key)) return;
    seen.add(key);
    const header = await read(ref);
    for (const id of header.nodes) declared.add(id);
    for (const base of header.bases) await visit(selected.get(base.identity) ?? base);
  }
  for (const base of bases) await visit(base);
  return declared;
}

/** Resolve Notebook-relative IDs to their stored names when reading a base. */
export function storedNodeLookup(aliases: NodeAliases) {
  const stored = aliases.size
    ? new Map(Array.from(aliases, ([qualified, relative]) => [relative, qualified]))
    : NO_NODE_ALIASES;
  return (id: NodeId) => stored.get(id) ?? id;
}

/** The ID `id` reads as under `aliases`. */
export function relativeNodeId(aliases: NodeAliases, id: NodeId): NodeId {
  return aliases.get(id) ?? id;
}
