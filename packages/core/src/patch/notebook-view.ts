import type { BaseEntityEntry, BaseEntityKind, BaseIndex, BaseResolutionReader } from "./base-resolution.js";
import { readBaseEntity, readBaseIndex, readBasePrerequisites, readBaseResolutionState } from "./base-resolution.js";
import { PatchCompileError } from "./errors.js";
import { metadataSubjectKey } from "./metadata.js";
import { materialKey, NODE_LABEL_PROPERTY, type MetadataSet, type NodeId, type ResolvedGraph } from "./model.js";
import type { NotebookOverlay } from "./notebook-overlay.js";

/** A resolved entity as point reads see it: its value and the provenance graph consumers read. */
export type NotebookViewEntity<K extends BaseEntityKind = BaseEntityKind> = {
  value: ResolvedGraph[K][number];
  chain?: BaseEntityEntry["chain"];
  propertyChains?: BaseEntityEntry["propertyChains"];
};
/** The reverse indexes a view answers: every BaseIndex keyed by a resolved value. */
export type NotebookViewIndex = Exclude<BaseIndex, "discoveryByContribution">;

/**
 * Point reads into one Notebook's resolved graph (a stored base set's resolution, with an
 * overlay applied when given) without materializing it: what acceptance and its consumers read
 * for the entities a change reaches. Reads only the pages it is asked about.
 */
export interface NotebookGraphView {
  readonly patchOrder: () => Promise<ResolvedGraph["patchOrder"]>;
  /** Resolved incoming edges in graph order. */
  prerequisites(node: NodeId): Promise<readonly ResolvedGraph["edges"][number][]>;
  /** Resolved tags containing the Node, without reading the tags' other members. */
  tagsOfNode(node: NodeId): Promise<string[]>;
  /** The entity's resolved value, or undefined when the graph has none. */
  entity<K extends BaseEntityKind>(kind: K, id: string): Promise<NotebookViewEntity<K> | undefined>;
  /**
   * Ids of a superset of the entities of the index's kind whose resolved value has key (base
   * indexes include masked candidates); filter them through entity(). Keys are those of
   * BaseIndex: an edge's endpoints, a Material's about and dependsOn (materialKey), a tag's
   * resolved Node members, a MetadataSet's metadataSubjectKey, and kind + NUL + id for a tag's
   * members of each kind.
   */
  candidates(index: NotebookViewIndex, key: string): Promise<string[]>;
}

const indexKind = {
  edgesByEndpoint: "edges",
  materialsByAbout: "materials",
  materialsByDependency: "materials",
  resolvedTagsByNode: "tags",
  setsBySubject: "metadataSets",
  tagsBySubject: "tags",
} as const satisfies Record<NotebookViewIndex, BaseEntityKind>;

function keysOf(index: NotebookViewIndex, value: ResolvedGraph[BaseEntityKind][number]): string[] {
  switch (index) {
    case "edgesByEndpoint":
      return "from" in value ? [value.from, value.to] : [];
    case "materialsByAbout":
      return "playground" in value ? [...value.about] : [];
    case "materialsByDependency":
      return "playground" in value ? (value.dependsOn ?? []).map(materialKey) : [];
    case "resolvedTagsByNode":
      return "name" in value ? [...value.nodes] : [];
    case "setsBySubject":
      return "subjects" in value ? value.subjects.map(metadataSubjectKey) : [];
    case "tagsBySubject":
      return "name" in value
        ? (["nodes", "edges", "metadataSets"] as const).flatMap((kind) => value[kind].map((id) => kind + "\0" + id))
        : [];
  }
}

/**
 * visualGraph's refusals (a Node without a display label, a dependency cycle) over the overlaid graph,
 * reading only what the overlay can affect: the base set's resolution compiles on its own.
 */
export async function validateOverlayCompiles(base: BaseResolutionReader, overlay: NotebookOverlay): Promise<void> {
  const view = notebookGraphView(base, overlay);
  const labelled = new Set<NodeId>();
  const tagNodes = async (name: string) => [
    ...((await readBaseEntity(base, "tags", name))?.value?.nodes ?? []),
    ...((await view.entity("tags", name))?.value.nodes ?? []),
  ];
  for (const change of overlay.changes) {
    if (change.kind === "nodes" && change.value) labelled.add(change.id);
    else if (change.kind === "tags") (await tagNodes(change.id)).forEach((id) => labelled.add(id));
    else if (change.kind === "metadataSets") {
      const previous = (await readBaseEntity(base, "metadataSets", change.id))?.value;
      for (const subject of [...(previous?.subjects ?? []), ...(change.value?.subjects ?? [])])
        if (subject.kind === "node") labelled.add(subject.id);
        else if (subject.kind === "tag") (await tagNodes(subject.name)).forEach((id) => labelled.add(id));
    }
  }
  const sets = async (key: string) =>
    (
      await Promise.all((await view.candidates("setsBySubject", key)).map((id) => view.entity("metadataSets", id)))
    ).flatMap((set) => (set && set.value.subjects.some((s) => metadataSubjectKey(s) === key) ? [set] : []));
  const labels = (set: { value: MetadataSet; propertyChains?: Record<string, readonly unknown[]> }) =>
    typeof set.value.properties[NODE_LABEL_PROPERTY] === "string" &&
    !!set.propertyChains?.[NODE_LABEL_PROPERTY]?.length;
  for (const id of labelled) {
    if (!(await view.entity("nodes", id))) continue;
    let found = (await sets(metadataSubjectKey({ kind: "node", id }))).some(labels);
    for (const tag of found ? [] : await view.tagsOfNode(id)) {
      if ((found = (await sets(metadataSubjectKey({ kind: "tag", name: tag }))).some(labels))) break;
    }
    if (!found)
      throw new PatchCompileError(
        "missing-display-metadata",
        `node '${id}' is missing ${NODE_LABEL_PROPERTY} metadata`,
      );
  }
  // Only an edge the overlay adds or moves can close a cycle.
  const reached = new Set<string>();
  for (const change of overlay.changes) {
    if (change.kind !== "edges" || !change.value) continue;
    const { from } = change.value;
    const pending = [change.value.to];
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      if (node === from) throw new PatchCompileError("dependency-cycle", "dependency edges contain a cycle");
      if (reached.has(from + "\0" + node)) continue;
      reached.add(from + "\0" + node);
      for (const id of await view.candidates("edgesByEndpoint", node)) {
        const edge = (await view.entity("edges", id))?.value;
        if (edge?.from === node) pending.push(edge.to);
      }
    }
  }
}

/** A view of the base set alone, or of a Notebook over it when overlay is given. */
export function notebookGraphView(base: BaseResolutionReader, overlay?: NotebookOverlay): NotebookGraphView {
  const changes = new Map((overlay?.changes ?? []).map((change) => [change.kind + "\0" + change.id, change]));
  return {
    patchOrder: async () => overlay?.patchOrder ?? (await readBaseResolutionState(base)).patchOrder,
    async prerequisites(node) {
      const edges = (await readBasePrerequisites(base, node)).filter((edge) => !changes.has("edges\0" + edge.id));
      for (const change of changes.values())
        if (change.kind === "edges" && change.value?.to === node) edges.push(change.value);
      return edges.sort((a, b) => a.id.localeCompare(b.id));
    },
    async tagsOfNode(node) {
      const names = (await readBaseIndex(base, "resolvedTagsByNode", node)).filter(
        (name) => !changes.has("tags\0" + name),
      );
      for (const change of changes.values())
        if (change.kind === "tags" && change.value?.nodes.includes(node)) names.push(change.id);
      return names;
    },
    async entity<K extends BaseEntityKind>(kind: K, id: string): Promise<NotebookViewEntity<K> | undefined> {
      const change = changes.get(kind + "\0" + id);
      const entry = change ?? (await readBaseEntity(base, kind, id));
      if (!entry?.value) return undefined;
      // An overlay change and a stored entry of kind K both carry a value of kind K.
      // eslint-disable-next-line typescript/consistent-type-assertions
      const value = entry.value as ResolvedGraph[K][number];
      return {
        value,
        ...(entry.chain && { chain: entry.chain }),
        ...(entry.propertyChains && { propertyChains: entry.propertyChains }),
      };
    },
    async candidates(index, key) {
      const ids = new Set(await readBaseIndex(base, index, key));
      for (const change of changes.values())
        if (change.kind === indexKind[index] && change.value && keysOf(index, change.value).includes(key))
          ids.add(change.id);
      return [...ids];
    },
  };
}
