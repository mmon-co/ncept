import { invalidMaterialBase } from "../fixtures/invalid-material-base";
import { expect, test } from "bun:test";
import {
  candidateRevision,
  materialKey,
  contributionKey,
  sparseStoreFromBundle,
  readBaseEntity,
  readBaseResolutionState,
  readStaticContributions,
  readIncludeNodes,
  readLatentIndex,
  readLatentEntity,
  diffBaseResolutions,
  deriveBaseResolution,
  emptyPatch,
  readBaseGraph,
  resolveSparsePatch,
  sparseNotebookSelection,
  sparseStoreFromContents,
  packPatchContent,
  manifestDigest,
  type BaseResolutionReader,
  type PatchId,
  type BaseRef,
  type SemanticOperation as Op,
} from "../../src/patch";

const metadata = { properties: {}, citations: [] };
const rev = (id: PatchId, bases: BaseRef[], operations: Op[]) =>
  candidateRevision(id, { metadata, bases, delta: { operations } });

test("a stored base set resolution reads back as the graph an empty Notebook over those bases resolves", async () => {
  const a = rev(
    "patch-a",
    [],
    [
      { kind: "add-node", node: { id: "node-p" } },
      { kind: "add-node", node: { id: "node-q" } },
      { kind: "add-edge", edge: { id: "edge-pq", from: "node-p", to: "node-q" } },
      {
        kind: "add-metadata-set",
        // Large enough to span several pages, with a non-BMP character to cross page boundaries.
        metadataSet: {
          id: "metadata-m",
          subjects: [{ kind: "node", id: "node-q" }],
          properties: { note: "𝔵".repeat(200_000) },
        },
      },
    ],
  );
  const b = rev(
    "patch-b",
    [a.ref],
    [
      { kind: "add-node", node: { id: "node-r" } },
      {
        kind: "mask-contribution",
        mask: { source: a.ref, operationIndex: 2, entity: { kind: "edge", id: "edge-pq" } },
      },
    ],
  );
  const store = sparseStoreFromContents([a, b]);
  const set = { bases: [b.ref, a.ref] };
  const stored = await deriveBaseResolution(set, store);
  expect(stored.pages.length).toBeGreaterThan(1);
  const pages = new Map(stored.pages);
  const reader: BaseResolutionReader = { summary: stored.summary, page: async (index) => pages.get(index) };

  expect((await readBaseResolutionState(reader)).takes).toBeUndefined();
  expect([...pages.keys()].filter((k) => /^(latent|static):/.test(k))).toEqual([]);
  const notebook = packPatchContent({ ...emptyPatch(), bases: set.bases });
  const terminal = { identity: "patch-base-set" as const, digest: manifestDigest(notebook.manifest) };
  const expected = await resolveSparsePatch(
    terminal,
    {
      getManifest: async (d) => (d === terminal.digest ? notebook.manifest : store.getManifest(d)),
      getChunk: async (d, owner) => (owner === terminal.digest ? notebook.chunks.get(d) : store.getChunk(d, owner)),
    },
    { selection: sparseNotebookSelection(notebook.manifest) },
  );
  expect(await readBaseGraph(reader)).toEqual(expected.graph);
  expect((await readBaseGraph(reader)).edges).toEqual([]);
});

test("a take checks real Material bodies even when its empty export omits them", async () => {
  for (const take of ["needed", { kind: "only", nodes: [] }] as const) {
    expect(
      await deriveBaseResolution(
        { bases: [{ ...invalidMaterialBase.terminal, take }] },
        sparseStoreFromBundle(invalidMaterialBase),
      ).catch((error: unknown) => error),
    ).toMatchObject({ code: "invalid-bundle", message: 'invalid material ["notes","m"]' });
  }
});

test("two takes of one source keep independent point-readable demand and static contributions", async () => {
  const n = "node-n",
    q = "node-q",
    edge = "edge-nq",
    id = "metadata-note";
  const subjects = [{ kind: "node", id: q }] as const;
  const m = {
    ...invalidMaterialBase.chunks[0][1].operations[0].operation.material,
    type: "note",
    about: [n, q] as const,
  };
  const lib = { playground: m.playground, id: "lib" };
  const material = { ...m, dependsOn: [lib] };
  const a = candidateRevision("patch-a", {
    metadata: { ...metadata, properties: { "patch:discover": true } },
    bases: [],
    delta: {
      operations: [
        { kind: "add-node", node: { id: n } },
        { kind: "add-node", node: { id: q } },
        { kind: "add-edge", edge: { id: edge, from: n, to: q } },
        { kind: "add-metadata-set", metadataSet: { id, subjects, properties: {} } },
        { kind: "define-tag", tag: { name: "label", nodes: [q], edges: [], metadataSets: [id] } },
        { kind: "add-material", material: { ...m, ...lib, about: [] } },
        { kind: "add-material", material },
        { kind: "remove-material", playground: m.playground, id: m.id },
        { kind: "add-material", material },
      ],
    },
  });
  const b = rev(
    "patch-b",
    [a.ref],
    [
      { kind: "add-metadata-set", metadataSet: { id, subjects, properties: { note: "text" } } },
      { kind: "edit-material", material },
    ],
  );
  const bases: BaseRef[] = [
    { ...b.ref, take: { kind: "needed", include: { cone: { targets: [q] } } } },
    { ...b.ref, take: { kind: "only", nodes: [q] } },
  ];
  const store = sparseStoreFromContents([a, b]);
  const stored = await deriveBaseResolution({ bases }, store),
    pages = new Map(stored.pages);
  const r = { summary: stored.summary, page: async (key: string) => pages.get(key) };
  expect((await readBaseResolutionState(r)).takes).toEqual(
    bases.map((base, baseIndex) => ({ base, baseIndex, maskSensitive: baseIndex === 0 })),
  );
  const p = (operationIndex: number) => ({ patch: a.ref, operationIndex });
  const operation = (revision: typeof a, i: number) => {
    const op = revision.delta.operations[i];
    if (!op) throw new Error("missing fixture operation " + i);
    return op;
  };
  const chain = [contributionKey(a.ref, 2)];
  expect(await readLatentEntity(r, 0, "nodes", n)).toEqual({
    inInclude: true,
    incomingEdges: [],
    outgoingEdges: [{ id: edge, to: q, provenance: chain }],
    contributions: [{ operation: operation(a, 0), provenance: p(0) }],
  });
  expect((await readLatentEntity(r, 0, "nodes", q))?.incomingEdges).toEqual([{ id: edge, from: n, provenance: chain }]);
  expect(await readLatentEntity(r, 0, "edges", edge)).toEqual({
    from: n,
    to: q,
    inInclude: true,
    contributions: [{ operation: operation(a, 2), provenance: p(2) }],
  });
  expect(await readLatentEntity(r, 0, "metadataSets", id)).toEqual({
    subjects,
    contributions: [
      { operation: operation(a, 3), provenance: p(3) },
      {
        operation: operation(b, 0),
        provenance: { patch: b.ref, operationIndex: 0 },
        inheritedSubjects: [[p(3), subjects]],
      },
    ],
  });
  const k = materialKey(m);
  for (const i of [0, 1])
    expect(await readLatentEntity(r, i, "materials", k)).toEqual({
      ...(i === 0 && { about: [n, q] }),
      dependsOn: [lib],
      contributions: [
        ...[6, 7, 8].map((j) => ({ operation: operation(a, j), provenance: p(j) })),
        { operation: operation(b, 1), provenance: { patch: b.ref, operationIndex: 1 } },
      ],
    });
  expect(await readIncludeNodes(r, 0)).toEqual([q, n]);
  expect(await readLatentIndex(r, 0, "latentMaterialsByDependency", materialKey(lib))).toEqual([k]);
  expect(await readLatentIndex(r, 0, "latentMaterialsByAbout", n)).toEqual([k]);
  expect(await readLatentIndex(r, 0, "latentSetsBySubject", "node\0" + q)).toEqual([id]);
  expect(await readLatentEntity(r, 0, "tags", "label")).toEqual({
    nodes: [q],
    edges: [],
    metadataSets: [id],
    inInclude: true,
    fragmentNodes: [q],
    fragmentTags: ["label"],
  });
  expect(await readLatentIndex(r, 0, "latentTagsByNode", q)).toContain("patch:patch-a:discover");
  expect(await readLatentIndex(r, 0, "latentTagsByEdge", edge)).toEqual(["patch:patch-a:discover"]);
  expect(await readLatentIndex(r, 0, "latentDefineTagsByMember", "nodes\0" + q)).toEqual([
    { tagName: "label", provenance: p(4) },
  ]);
  expect((await readBaseEntity(r, "materials", k))?.targets[0]?.about).toEqual([n, q]);
  expect((await readStaticContributions(r, "materials", k))?.at(-1)?.operation).toEqual({
    kind: "edit-material",
    material: { ...material, about: [q] },
  });
  const whole = await deriveBaseResolution({ bases: [b.ref] }, store),
    wholePages = new Map(whole.pages);
  expect(
    await diffBaseResolutions(r, { summary: whole.summary, page: async (key) => wholePages.get(key) }, null, 1000),
  ).toEqual({ changes: [], cursor: null });
});
