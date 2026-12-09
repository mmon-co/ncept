import { expect, test } from "bun:test";
import { contentDigest } from "../../src/digest";
import {
  candidateRevision,
  deriveBaseResolution,
  emptyPatch,
  materialKey,
  metadataSubjectKey,
  notebookGraphView,
  readBaseGraph,
  readOverlaidGraph,
  resolveNotebookOverlay,
  sparseStoreFromContents,
  type BaseEntityKind,
  type BaseRef,
  type Material,
  type NodeId,
  type NotebookViewIndex,
  type ResolvedGraph,
  type SemanticOperation,
} from "../../src/patch";

const rev = (identity: BaseRef["identity"], bases: BaseRef[], operations: SemanticOperation[]) =>
  candidateRevision(identity, { ...emptyPatch(), bases, delta: { operations } });
const node = (id: NodeId): SemanticOperation => ({ kind: "add-node", node: { id } });
const material = (id: string, about: NodeId[]): Material => ({
  playground: "notes",
  id,
  type: "note",
  about,
  meta: {},
  content: { kind: "blob", hash: contentDigest(id), mediaType: "text/plain" },
});

/** Every entity and index key of graph, read through view, agrees with the materialized graph. */
async function expectViewMatches(view: ReturnType<typeof notebookGraphView>, graph: ResolvedGraph) {
  expect(await view.patchOrder()).toEqual(graph.patchOrder);
  const entities: (readonly [BaseEntityKind, string, ResolvedGraph[BaseEntityKind][number]])[] = [
    ...graph.nodes.map((v) => ["nodes", v.id, v] as const),
    ...graph.edges.map((v) => ["edges", v.id, v] as const),
    ...graph.metadataSets.map((v) => ["metadataSets", v.id, v] as const),
    ...graph.materials.map((v) => ["materials", materialKey(v), v] as const),
    ...graph.tags.map((v) => ["tags", v.name, v] as const),
  ];
  for (const [kind, id, value] of entities) expect((await view.entity(kind, id))?.value).toEqual(value);
  const keyed: (readonly [NotebookViewIndex, string, string])[] = [
    ...graph.edges.flatMap((e) => [e.from, e.to].map((k) => ["edgesByEndpoint", k, e.id] as const)),
    ...graph.materials.flatMap((m) => m.about.map((k) => ["materialsByAbout", k, materialKey(m)] as const)),
    ...graph.tags.flatMap((t) => t.nodes.map((k) => ["resolvedTagsByNode", k, t.name] as const)),
    ...graph.tags.flatMap((t) => t.nodes.map((k) => ["tagsBySubject", "nodes\0" + k, t.name] as const)),
    ...graph.metadataSets.flatMap((s) =>
      s.subjects.map((subject) => ["setsBySubject", metadataSubjectKey(subject), s.id] as const),
    ),
  ];
  for (const [index, key, id] of keyed) expect(await view.candidates(index, key)).toContain(id);
}

test("a Notebook graph view reads the overlaid graph's entities and index candidates", async () => {
  const base = rev(
    "patch-a",
    [],
    [
      node("node-a"),
      node("node-b"),
      { kind: "add-edge", edge: { id: "edge-ab", from: "node-a", to: "node-b" } },
      { kind: "define-tag", tag: { name: "tag-t", nodes: ["node-a"], edges: [], metadataSets: [] } },
      { kind: "add-material", material: material("m-a", ["node-a"]) },
      {
        kind: "add-metadata-set",
        metadataSet: { id: "metadata-a", subjects: [{ kind: "node", id: "node-a" }], properties: { level: 1 } },
      },
    ],
  );
  const own = rev(
    "patch-notebook",
    [base.ref],
    [
      node("node-c"),
      { kind: "add-edge", edge: { id: "edge-bc", from: "node-b", to: "node-c" } },
      {
        kind: "mask-contribution",
        mask: { entity: { kind: "edge", id: "edge-ab" }, source: base.ref, operationIndex: 2 },
      },
      { kind: "define-tag", tag: { name: "tag-t", nodes: ["node-c"], edges: [], metadataSets: [] } },
      { kind: "add-material", material: material("m-c", ["node-c", "node-a"]) },
    ],
  );
  const store = sparseStoreFromContents([base, own]);
  const stored = await deriveBaseResolution({ bases: [base.ref] }, store);
  const pages = new Map(stored.pages);
  const reader = { summary: stored.summary, page: async (i: string) => pages.get(i) };
  const overlay = await resolveNotebookOverlay(own.ref, store, reader);

  await expectViewMatches(notebookGraphView(reader), await readBaseGraph(reader));
  const view = notebookGraphView(reader, overlay);
  const graph = await readOverlaidGraph(reader, overlay);
  await expectViewMatches(view, graph);
  expect(await view.entity("edges", "edge-ab")).toBeUndefined();
  const endpoints = await view.candidates("edgesByEndpoint", "node-a");
  const present = await Promise.all(endpoints.map((id) => view.entity("edges", id)));
  expect(present.filter(Boolean)).toEqual([]);
});
