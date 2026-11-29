import type { ExactPatchRef, NodeId, PatchId } from "./model.js";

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

/** Keep the Notebook's Node names with its base bindings wherever a reading is passed on. */
export interface PatchSelection extends ReadonlyMap<PatchId, ExactPatchRef> {
  readonly aliases?: NodeAliases;
}

export function notebookBaseSelection(bases: readonly ExactPatchRef[], aliases: NodeAliases): PatchSelection {
  return Object.assign(new Map(bases.map((ref) => [ref.identity, ref])), { aliases });
}

/**
 * Aliases for a Notebook of the principal whose Node namespace is `namespace` (`node-<key>-`).
 * `own` lists the Node IDs the Notebook's own delta declares with `add-node`; `baseDeclared` the
 * Node IDs any base in the resolution declares. Pass no namespace when the principal has none
 * (the official publisher, or a local host that hasn't learned its namespace).
 */
export function notebookNodeAliases(
  namespace: `node-${string}-` | undefined,
  own: Iterable<NodeId>,
  baseDeclared: Iterable<NodeId>,
): NodeAliases {
  if (namespace === undefined) return NO_NODE_ALIASES;
  const declared = new Set(baseDeclared);
  const aliases = new Map<NodeId, NodeId>();
  for (const id of own) {
    if (id.startsWith(namespace) || declared.has(id)) continue;
    aliases.set(`${namespace}${id.slice("node-".length)}`, id);
  }
  return aliases;
}

/** The ID `id` reads as under `aliases`. */
export function relativeNodeId(aliases: NodeAliases, id: NodeId): NodeId {
  return aliases.get(id) ?? id;
}
