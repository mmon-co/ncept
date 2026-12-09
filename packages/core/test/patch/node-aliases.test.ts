import { expect, test } from "bun:test";
import { attachmentDigest } from "../../src/digest";
import {
  NO_NODE_ALIASES,
  candidateRevision,
  extractSparseClosure,
  notebookNodeAliases,
  notebookSelection,
  packPatchContent,
  provenanceOf,
  publisherNamespaces,
  relativeNodeId,
  resolvePatchBundle,
  resolveSparsePatch,
  sparseNotebookSelection,
  sparseStoreFromContents,
  sparseStoreFromBundle,
  type BaseTake,
  type Material,
  type NodeId,
  type PatchContent,
  type SemanticOperation,
  type SparsePatchStore,
} from "../../src/patch";

const namespace = "node-abc-" as const;

test("a Notebook's own published Nodes read by their short IDs", () => {
  const aliases = notebookNodeAliases(namespace, ["node-clap-a-beat"], []);
  expect(relativeNodeId(aliases, "node-abc-clap-a-beat")).toBe("node-clap-a-beat");
  expect(relativeNodeId(aliases, "node-abc-other")).toBe("node-abc-other");
  expect(relativeNodeId(aliases, "node-def-clap-a-beat")).toBe("node-def-clap-a-beat");
});

test("a short ID a base also declares keeps its qualified twin distinct", () => {
  const aliases = notebookNodeAliases(namespace, ["node-clap-a-beat"], ["node-clap-a-beat"]);
  expect(relativeNodeId(aliases, "node-abc-clap-a-beat")).toBe("node-abc-clap-a-beat");
});

test("a publisher's Edge and MetadataSet namespaces share its Node namespace's key", () => {
  expect(publisherNamespaces(namespace)).toEqual({ edge: "edge-abc-", metadataSet: "metadata-abc-" });
});

test("without a namespace nothing is relative", () => {
  expect(notebookNodeAliases(undefined, ["node-x"], [])).toBe(NO_NODE_ALIASES);
  expect(notebookNodeAliases(namespace, ["node-abc-x"], []).size).toBe(0);
});

const node = (id: NodeId): SemanticOperation => ({ kind: "add-node", node: { id } });
const edge = (from: NodeId, to: NodeId): SemanticOperation => ({
  kind: "add-edge",
  edge: { id: "edge-pattern", from, to },
});
function problem(about: NodeId, body: string): Material {
  return {
    id: "beat-problem",
    type: "problem",
    playground: "quizzes",
    about: [about],
    content: { kind: "blob", hash: attachmentDigest(new TextEncoder().encode(body)), mediaType: "application/json" },
    meta: {},
  };
}

test.each(["dense", "sparse"])(
  "%s Notebook resolution merges only the owner's published contributions",
  async (mode) => {
    const alpha = "node-abc-x" as const;
    const published = problem(alpha, "published");
    const original = problem("node-x", "original");
    const revised = problem("node-x", "revised");
    async function read(
      baseOps: readonly SemanticOperation[],
      overlay: (base: ReturnType<typeof candidateRevision>["ref"]) => readonly SemanticOperation[],
      take?: BaseTake,
      publisherNamespace: typeof namespace | false = namespace,
      anotherRoot = false,
    ) {
      const metadata = { properties: {}, citations: [] };
      const baseContent: PatchContent = { metadata, bases: [], delta: { operations: baseOps } };
      const base = candidateRevision("patch-published", baseContent);
      const other = candidateRevision("patch-other", {
        metadata,
        bases: [],
        delta: {
          operations: [node("node-other"), { kind: "add-material", material: problem("node-other", "omitted") }],
        },
      });
      const content: PatchContent = {
        metadata,
        bases: [
          { ...base.ref, ...(take && { take }) },
          ...(anotherRoot ? [{ ...other.ref, take: { kind: "only", nodes: [] } as const }] : []),
        ],
        delta: { operations: [node("node-x"), ...overlay(base.ref)] },
      };
      const notebook = candidateRevision("patch-personal", content);
      const aliases = notebookNodeAliases(
        publisherNamespace || undefined,
        ["node-x"],
        baseOps.flatMap((op) => (op.kind === "add-node" ? [op.node.id] : [])),
      );
      const revisions = [base, ...(anotherRoot ? [other] : []), notebook];
      if (mode === "sparse") {
        const selection = sparseNotebookSelection(packPatchContent(content).manifest, aliases);
        const full = sparseStoreFromContents(revisions);
        if (!anotherRoot) return (await resolveSparsePatch(notebook.ref, full, { selection })).graph;
        const partial = sparseStoreFromBundle(await extractSparseClosure(notebook.ref, full, { selection }));
        const store: SparsePatchStore = {
          ...full,
          getChunk: (d, owner) => (owner === other.ref.digest ? partial.getChunk(d, owner) : full.getChunk(d, owner)),
        };
        return (await resolveSparsePatch(notebook.ref, store, { selection })).graph;
      }
      const bundle = { terminal: notebook.ref, revisions };
      return resolvePatchBundle(bundle, undefined, notebookSelection(bundle, aliases));
    }

    const publishedOps = [node(alpha), node("node-y"), edge(alpha, "node-y")];
    const materialOps = [...publishedOps, { kind: "add-material", material: published } as const];
    const take = { kind: "only", nodes: ["node-x", "node-y"] } as const;
    const set: SemanticOperation = {
      kind: "add-metadata-set",
      metadataSet: { id: "metadata-summary", subjects: [{ kind: "node", id: alpha }], properties: {} },
    };
    for (const held of [namespace, false] as const) {
      const graph = await read([...publishedOps, set], () => [], take, held, true);
      expect(graph.nodes).toEqual([{ id: "node-x" }, { id: "node-y" }]);
      expect(graph.edges).toHaveLength(held ? 1 : 0);
      expect(graph.metadataSets).toHaveLength(held ? 1 : 0);
    }
    const needed = await read(publishedOps, () => [edge("node-x", "node-y")], "needed", namespace, true);
    expect(provenanceOf(needed.provenance.edges, "edge-pattern")).toHaveLength(2);
    for (const [edits, effective] of [
      [[], original],
      [[{ kind: "edit-material", material: revised }], revised],
    ] as const) {
      const graph = await read(
        materialOps,
        () => [edge("node-x", "node-y"), { kind: "add-material", material: original }, ...edits],
        take,
      );
      expect(graph.nodes).toEqual([{ id: "node-x" }, { id: "node-y" }]);
      expect(graph.edges).toEqual([{ id: "edge-pattern", from: "node-x", to: "node-y" }]);
      expect(provenanceOf(graph.provenance.edges, "edge-pattern")).toHaveLength(2);
      expect(graph.materials).toEqual([effective]);
    }
    const masked = await read(
      publishedOps,
      (source) => [
        {
          kind: "mask-contribution",
          mask: { source, operationIndex: 2, entity: { kind: "edge", id: "edge-pattern" } },
        },
        { kind: "mask-contribution", mask: { source, operationIndex: 0, entity: { kind: "node", id: "node-x" } } },
      ],
      take,
    );
    expect(masked.edges).toEqual([]);
    expect(provenanceOf(masked.provenance.nodes, "node-x")).toHaveLength(1);

    const collision = await read([node(alpha), node("node-x"), edge(alpha, "node-x")], () => []);
    expect(collision.nodes).toEqual([{ id: alpha }, { id: "node-x" }]);
    expect(collision.edges).toEqual([{ id: "edge-pattern", from: alpha, to: "node-x" }]);
    const foreign = await read(
      [...publishedOps, { kind: "add-material", material: problem("node-y", "foreign") }],
      () => [{ kind: "add-material", material: original }],
    ).catch(String);
    expect(foreign).toContain("conflicting additions");
  },
);
