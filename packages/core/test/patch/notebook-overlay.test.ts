import { invalidMaterialBase } from "../fixtures/invalid-material-base";
import { expect, test } from "bun:test";
import { contentDigest } from "../../src/digest";
import {
  candidateRevision,
  deriveBaseResolution,
  emptyPatch,
  readOverlaidGraph,
  type PatchEntity,
  type MetadataSubject,
  resolveNotebookOverlay,
  resolvePatchBundle,
  resolveSparsePatch,
  sparseStoreFromBundle,
  sparseStoreFromContents,
  type SparsePatchStore,
  type PatchRevision,
  type BaseQuery,
  type BaseRef,
  type SemanticOperation,
  type NodeId,
  type Material,
} from "../../src/patch";

const rev = (identity: BaseRef["identity"], bases: BaseRef[], operations: SemanticOperation[]) =>
  candidateRevision(identity, { ...emptyPatch(), bases, delta: { operations } });
const node = (id: NodeId): SemanticOperation => ({ kind: "add-node", node: { id } });
async function fixture(bases: BaseRef[], ops: SemanticOperation[], ...closure: PatchRevision[]) {
  const own = rev("patch-notebook", bases, ops),
    store = sparseStoreFromContents([...closure, own]);
  const stored = await deriveBaseResolution({ bases }, store),
    pages = new Map(stored.pages);
  let reads = 0;
  const base = {
    summary: stored.summary,
    page: async (i: string) => {
      reads++;
      return pages.get(i);
    },
  };
  return { own, store, base, resolve: () => resolveNotebookOverlay(own.ref, store, base), reads: () => reads };
}
test("metadata attachments cannot move even when both subjects disappear", async () => {
  const set = (id: NodeId): SemanticOperation => ({
    kind: "add-metadata-set",
    metadataSet: { id: "metadata-s", subjects: [{ kind: "node", id }], properties: {} },
  });
  const a = rev("patch-a", [], [node("node-a"), node("node-b"), set("node-a")]);
  const f = await fixture(
    [a.ref],
    [
      ...(["node-a", "node-b"] as const).map((id, i): SemanticOperation => ({
        kind: "mask-contribution",
        mask: { entity: { kind: "node", id }, source: a.ref, operationIndex: i },
      })),
      set("node-b"),
    ],
    a,
  );
  for (const resolve of [
    () => resolvePatchBundle({ terminal: f.own.ref, revisions: [a, f.own] }),
    () => resolveSparsePatch(f.own.ref, f.store),
    f.resolve,
  ]) {
    const result = await (async () => resolve())().catch((error: unknown) => error);
    expect(result).toMatchObject({
      code: "incompatible-contribution",
      message: "metadata set 'metadata-s' cannot change attachment subjects",
    });
  }
});
test("a Notebook must repair every recorded refusal before reading the whole graph", async () => {
  const m = { playground: "notes", id: "m" };
  const body: Material = {
    ...m,
    type: "note",
    about: [],
    meta: {},
    content: { kind: "blob", hash: contentDigest("m"), mediaType: "text/plain" },
  };
  const edge = (to: NodeId): SemanticOperation => ({ kind: "add-edge", edge: { id: "edge-e", from: "node-a", to } });
  const set = (subject: MetadataSubject): SemanticOperation => ({
    kind: "add-metadata-set",
    metadataSet: { id: "metadata-s", subjects: [subject], properties: {} },
  });
  const add = (over: Partial<Material> = {}): SemanticOperation => ({
    kind: "add-material",
    material: { ...body, ...over },
  });
  const mask =
    (entity: PatchEntity) =>
    (source: BaseRef): SemanticOperation => ({
      kind: "mask-contribution",
      mask: { source, operationIndex: 0, entity },
    });
  const maskM = mask({ kind: "material", ...m });
  const cases: [SemanticOperation[], SemanticOperation, (source: BaseRef) => SemanticOperation][] = [
    [[edge("node-b")], edge("node-c"), mask({ kind: "edge", id: "edge-e" })],
    [
      [set({ kind: "node", id: "node-a" })],
      set({ kind: "node", id: "node-b" }),
      mask({ kind: "metadata-set", id: "metadata-s" }),
    ],
    [[add()], add({ about: ["node-b"] }), maskM],
    [[], { kind: "edit-material", material: body }, maskM],
    [[], { kind: "remove-material", ...m }, maskM],
    [[add({ id: "n", dependsOn: [m] })], add({ dependsOn: [{ ...m, id: "n" }] }), maskM],
    [[], add({ about: ["node-missing"] }), () => node("node-missing")],
    [[], edge("node-missing"), () => node("node-missing")],
    [[], set({ kind: "node", id: "node-missing" }), () => node("node-missing")],
    [
      [],
      set({ kind: "tag", name: "group" }),
      () => ({ kind: "define-tag", tag: { name: "group", nodes: [], edges: [], metadataSets: [] } }),
    ],
  ];
  const root = rev("patch-root", [], [node("node-a"), node("node-b"), node("node-c")]);
  for (const [ops, conflict, repair] of cases) {
    const left = rev("patch-left", [root.ref], ops),
      right = rev("patch-right", [root.ref], [conflict]);
    for (const repaired of [false, true]) {
      const f = await fixture([left.ref, right.ref], repaired ? [repair(right.ref)] : [], root, left, right);
      if (repaired) {
        expect(await readOverlaidGraph(f.base, await f.resolve())).toEqual(
          (await resolveSparsePatch(f.own.ref, f.store)).graph,
        );
      } else {
        const error = await resolveSparsePatch(f.own.ref, f.store).catch((e: unknown) => e);
        if (!(error instanceof Error && "code" in error)) throw new Error("Expected sparse refusal");
        expect(await f.resolve().catch((e: unknown) => e)).toMatchObject({ code: error.code, message: error.message });
      }
    }
  }
});
test("a mask can repair a previously minted invalid Material body", async () => {
  const source = invalidMaterialBase.terminal,
    bases = [source];
  const legacy = sparseStoreFromBundle(invalidMaterialBase);
  const stored = await deriveBaseResolution({ bases }, legacy),
    pages = new Map(stored.pages);
  const reader = { summary: stored.summary, page: async (key: string) => pages.get(key) };
  for (const repaired of [false, true]) {
    const own = rev(
      "patch-notebook",
      bases,
      repaired
        ? [
            {
              kind: "mask-contribution",
              mask: { source, operationIndex: 0, entity: { kind: "material", playground: "notes", id: "m" } },
            },
          ]
        : [],
    );
    const local = sparseStoreFromContents([own]);
    const store: SparsePatchStore = {
      getManifest: (d) => (d === own.ref.digest ? local : legacy).getManifest(d),
      getChunk: (d, owner) => (owner === own.ref.digest ? local : legacy).getChunk(d, owner),
    };
    const overlay = () => resolveNotebookOverlay(own.ref, store, reader);
    if (repaired)
      expect(await readOverlaidGraph(reader, await overlay())).toEqual(
        (await resolveSparsePatch(own.ref, store)).graph,
      );
    else {
      const sparse = await resolveSparsePatch(own.ref, store).catch((e: unknown) => e);
      if (!(sparse instanceof Error && "code" in sparse)) throw new Error("Expected invalid body");
      expect(await overlay().catch((e: unknown) => e)).toMatchObject({ code: sparse.code, message: sparse.message });
    }
  }
});
test("Notebook Material demand widens direct takes and joins diamond paths", async () => {
  const source = { id: "source", playground: "document" };
  const m: Material = {
    ...source,
    type: "markdown",
    about: ["node-a", "node-b"],
    meta: {},
    content: { kind: "blob", hash: contentDigest("source"), mediaType: "text/plain" },
  };
  const input = { ...source, id: "input" };
  const base = rev(
    "patch-source",
    [],
    [
      node("node-a"),
      node("node-b"),
      { kind: "add-edge", edge: { id: "edge-ab", from: "node-a", to: "node-b" } },
      { kind: "add-material", material: { ...m, ...input, about: [] } },
      { kind: "add-material", material: { ...m, dependsOn: [input] } },
      {
        kind: "add-metadata-set",
        metadataSet: {
          id: "metadata-base",
          properties: {},
          subjects: [
            { kind: "node", id: "node-b" },
            { kind: "edge", id: "edge-ab" },
            { kind: "node", id: "node-a" },
          ],
        },
      },
      {
        kind: "define-tag",
        tag: { name: "base", nodes: ["node-b"], edges: ["edge-ab"], metadataSets: ["metadata-base"] },
      },
    ],
  );
  const dep: SemanticOperation = {
    kind: "add-material",
    material: { ...m, id: "new", about: [], dependsOn: [source] },
  };
  const only = (nodes: NodeId[], materials: (typeof source)[]): BaseRef => ({
    ...base.ref,
    take: { kind: "only", nodes, materials },
  });
  const check = async (bases: BaseRef[], ops: SemanticOperation[], ...more: PatchRevision[]) => {
    const f = await fixture(bases, ops, base, ...more);
    const full = () => resolvePatchBundle({ terminal: f.own.ref, revisions: [base, ...more, f.own] });
    const sparse = () => resolveSparsePatch(f.own.ref, f.store);
    let graph;
    try {
      graph = full();
    } catch (e) {
      if (!(e instanceof Error && "code" in e)) throw e;
      for (const resolve of [sparse, f.resolve])
        expect(await resolve().catch((e: unknown) => e)).toMatchObject({ code: e.code, message: e.message });
      return;
    }
    expect((await sparse()).graph).toEqual(graph);
    expect(await readOverlaidGraph(f.base, await f.resolve())).toEqual(graph);
  };
  await check([{ ...base.ref, take: "needed" }], []);
  for (const take of ["needed", { kind: "needed", include: { nodes: ["node-a"] } }] as const) {
    const bases = [{ ...base.ref, take }];
    for (const subject of [
      { kind: "node", id: "node-b" },
      { kind: "edge", id: "edge-ab" },
      { kind: "tag", name: "base" },
    ] as const) {
      await check(bases, [
        { kind: "add-metadata-set", metadataSet: { id: "metadata-own", properties: {}, subjects: [subject] } },
      ]);
    }
    await check(bases, [{ kind: "add-edge", edge: { id: "edge-new", from: "node-a", to: "node-b" } }]);
    await check(bases, [
      { kind: "define-tag", tag: { name: "own", nodes: [], edges: [], metadataSets: ["metadata-base"] } },
    ]);
    await check(bases, [{ kind: "edit-material", material: { ...m, about: ["node-b"], dependsOn: [input] } }]);
    await check(bases, [
      {
        kind: "mask-contribution",
        mask: { source: base.ref, entity: { kind: "edge", id: "edge-ab" }, operationIndex: 2 },
      },
      { kind: "add-material", material: { ...m, id: "new", about: ["node-b"], dependsOn: [source] } },
    ]);
    await check(bases, [{ kind: "add-edge", edge: { id: "edge-bad", from: "node-a", to: "node-missing" } }]);
  }
  await check([only([], [])], [dep]);
  await check([only([], [])], [{ kind: "edit-material", material: m }]);
  const left = rev("patch-left", [only(["node-a"], [source])], []),
    right = rev("patch-right", [base.ref], []);
  await check(
    [left.ref, { ...right.ref, take: { kind: "only", nodes: ["node-b"], materials: [] } }],
    [dep],
    left,
    right,
  );
  for (const other of [right.ref, { ...right.ref, take: "needed" }] as const)
    await check(
      [only(["node-b"], []), other],
      [{ kind: "add-material", material: { ...m, id: "new", about: ["node-a"], dependsOn: [source] } }],
      right,
    );
  const f = await fixture([only(["node-a", "node-b"], [source])], [{ kind: "edit-material", material: m }], base);
  expect((await f.resolve()).changes.some((c) => c.kind === "materials" && c.value?.id === "source")).toBe(true);
});
test("an edge mask changes a needed include without reading unrelated Nodes", async () => {
  const counts: number[] = [];
  for (const size of [2, 1024]) {
    const ref = (id: string) => ({ playground: "notes", id });
    const material = (id: string, about: NodeId[], ...deps: string[]): SemanticOperation => ({
      kind: "add-material",
      material: {
        ...ref(id),
        about,
        type: "note",
        meta: {},
        dependsOn: deps.map(ref),
        content: { kind: "blob", hash: contentDigest(id), mediaType: "text/plain" },
      },
    });
    const source = rev(
      "patch-source",
      [],
      [
        node("node-a"),
        node("node-b"),
        { kind: "add-edge", edge: { id: "edge-ab", from: "node-a", to: "node-b" } },
        material("orphan", []),
        material("kept", []),
        material("middle", [], "orphan", "kept"),
        material("left", ["node-a"], "middle"),
        material("right", ["node-b"], "kept"),
        { kind: "define-tag", tag: { name: "both", nodes: ["node-a", "node-b"], edges: [], metadataSets: [] } },
        { kind: "define-tag", tag: { name: "left", nodes: ["node-a"], edges: [], metadataSets: [] } },
        {
          kind: "add-metadata-set",
          metadataSet: { id: "metadata-left", subjects: [{ kind: "tag", name: "left" }], properties: {} },
        },
        {
          kind: "add-metadata-set",
          metadataSet: {
            id: "metadata-mixed",
            subjects: [
              { kind: "tag", name: "left" },
              { kind: "node", id: "node-b" },
            ],
            properties: {},
          },
        },
      ],
    );
    // Vary unrelated content without changing the exact contribution keys in the masked cone.
    const unrelated = rev(
      "patch-unrelated",
      [],
      Array.from({ length: size - 2 }, (_, i) => node(`node-extra-${i}`)),
    );
    const left = candidateRevision("patch-left", {
        ...emptyPatch(),
        metadata: { properties: { "patch:sample": true }, citations: [] },
        bases: [source.ref],
        delta: { operations: [node("node-a")] },
      }),
      right = rev(
        "patch-right",
        [{ ...source.ref, take: { kind: "only", nodes: ["node-b"], materials: [] } }],
        [node("node-a")],
      );
    const mask: SemanticOperation = {
      kind: "mask-contribution",
      mask: { entity: { kind: "edge", id: "edge-ab" }, source: source.ref, operationIndex: 2 },
    };
    const cone: BaseQuery = { cone: { targets: ["node-b"] } };
    const check = async (include: BaseQuery, others: BaseRef[], ops: SemanticOperation[]) => {
      const f = await fixture(
        [{ ...left.ref, take: { kind: "needed", include } }, ...others, unrelated.ref],
        [mask, ...ops],
        source,
        left,
        right,
        unrelated,
      );
      const full = () =>
        resolvePatchBundle({
          terminal: f.own.ref,
          revisions: [source, left, ...(others.length ? [right] : []), unrelated, f.own],
        });
      let graph;
      try {
        graph = full();
      } catch (e) {
        if (!(e instanceof Error && "code" in e)) throw e;
        for (const run of [f.resolve, () => resolveSparsePatch(f.own.ref, f.store)])
          expect(await run().catch((x: unknown) => x)).toMatchObject({ code: e.code, message: e.message });
        return;
      }
      const over = await f.resolve();
      const reads = f.reads();
      expect(await readOverlaidGraph(f.base, over)).toEqual(graph);
      expect((await resolveSparsePatch(f.own.ref, f.store)).graph).toEqual(graph);
      return reads;
    };
    const reads = await check(cone, [], [node("node-b")]);
    if (reads === undefined) throw new Error("Expected masked cone to resolve");
    counts.push(reads);
    if (size === 2) {
      await check({ dependents: { targets: ["node-a"] } }, [], []);
      await check({ difference: [{ nodes: ["node-a", "node-b"] }, cone] }, [], []);
      for (const other of [
        right.ref,
        { ...right.ref, take: { kind: "only", nodes: ["node-a"], materials: [] } },
        { ...right.ref, take: { kind: "needed", include: { nodes: ["node-a"] } } },
        { ...right.ref, take: { kind: "needed", include: { cone: { targets: ["node-a"] } } } },
      ] as const)
        await check(cone, [other], [node("node-b")]);
      await check(cone, [], [{ kind: "add-edge", edge: { id: "edge-bad", from: "node-b", to: "node-absent" } }]);
    }
  }
  expect(counts[0]).toBe(counts[1]);
  console.log("Masked include reads (2 and 1024 Nodes):", counts);
});
test("a small Notebook delta point-reads the same pages over a larger base", async () => {
  const counts = [];
  for (const size of [2, 1024]) {
    const base = rev(
      "patch-base",
      [],
      Array.from({ length: size }, (_, i) => node(`node-${i}`)),
    );
    const f = await fixture([base.ref], [node("node-0")], base);
    expect((await f.resolve()).changes).toHaveLength(1);
    const dangling = rev(
      "patch-dangling",
      [base.ref],
      [
        { kind: "add-edge", edge: { id: "edge-x", from: "node-0", to: "node-x" } },
        { kind: "add-edge", edge: { id: "edge-y", from: "node-1", to: "node-y" } },
      ],
    );
    const partial = await fixture([dangling.ref], [node("node-x")], base, dangling);
    expect(await partial.resolve().catch((e: unknown) => e)).toMatchObject({
      code: "dangling-edge",
      message: "edge 'edge-y' has missing endpoints",
    });
    const repaired = await fixture([dangling.ref], [node("node-x"), node("node-y")], base, dangling);
    await repaired.resolve();
    expect(f.reads()).toBe(3);
    const taken = await fixture(
      [{ ...base.ref, take: "needed" }],
      [{ kind: "add-edge", edge: { id: "edge-demand", from: "node-0", to: "node-1" } }],
      base,
    );
    expect((await taken.resolve()).changes).toHaveLength(3);
    counts.push([f.reads(), partial.reads(), repaired.reads(), taken.reads()]);
  }
  expect(counts[0]).toEqual(counts[1]);
  console.log("Notebook point reads (2 and 1024 Nodes):", counts);
});
