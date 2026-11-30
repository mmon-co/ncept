import { expect, test } from "bun:test";
import { contentDigest } from "../../src/digest";
import {
  candidateRevision,
  deriveBaseResolution,
  emptyPatch,
  extractSparseClosure,
  notebookReplayRequest,
  patchDirectoryKeyHash,
  PatchCompileError,
  prepareNotebookReplay,
  readOverlaidGraph,
  resolveNotebookOverlay,
  resolveSparsePatch,
  sparseStoreFromBundle,
  sparseStoreFromContents,
  type BaseRef,
  type Material,
  type NodeId,
  type PatchRevision,
  type SemanticOperation,
  type SparsePatchStore,
} from "../../src/patch";

// A Notebook over whole bases (in its stored set) and partial ones (imported sparse closures):
// base plus overlay equals resolveSparsePatch of the same Notebook over the same store.
const rev = (identity: BaseRef["identity"], bases: BaseRef[], operations: SemanticOperation[]) =>
  candidateRevision(identity, { ...emptyPatch(), bases, delta: { operations } });
const node = (id: NodeId): SemanticOperation => ({ kind: "add-node", node: { id } });
const material = (id: string, about: NodeId[] = []): Extract<SemanticOperation, { kind: "add-material" }> => {
  const body: Material = {
    playground: "notes",
    id,
    type: "note",
    about,
    meta: {},
    content: { kind: "blob", hash: contentDigest(id), mediaType: "text/plain" },
  };
  return { kind: "add-material", material: body };
};
const union = (...stores: SparsePatchStore[]): SparsePatchStore => ({
  async getManifest(d) {
    for (const s of stores) {
      const v = await s.getManifest(d);
      if (v) return v;
    }
  },
  async getChunk(d, o) {
    for (const s of stores) {
      const v = await s.getChunk(d, o);
      if (v) return v;
    }
  },
});
async function imported(terminal: PatchRevision, closure: PatchRevision[]) {
  return sparseStoreFromBundle(
    await extractSparseClosure(terminal.ref, sparseStoreFromContents([terminal, ...closure]), {
      completeTerminal: true,
    }),
  );
}
async function verdict<T>(fn: () => Promise<T>) {
  try {
    return { value: await fn() };
  } catch (error) {
    if (!(error instanceof PatchCompileError)) throw error;
    return { error: { code: error.code, message: error.message } };
  }
}
/** whole: the stored set's closure; partial: the imported closures' stores. */
async function compare(
  bases: BaseRef[],
  ops: SemanticOperation[],
  whole: PatchRevision[],
  partial: SparsePatchStore[],
) {
  const own = rev("patch-notebook", bases, ops);
  const wholeStore = sparseStoreFromContents(whole),
    ownStore = sparseStoreFromContents([own]);
  const store = union(ownStore, ...partial, wholeStore);
  const held = new Set(whole.map((r) => r.ref.digest));
  const set = { bases: bases.filter((b) => held.has(b.digest)) };
  const stored = await deriveBaseResolution(set, wholeStore);
  const pages = new Map(stored.pages),
    reader = { summary: stored.summary, page: async (i: string) => pages.get(i) };
  // The overlay reads only the Notebook and its partial closures.
  const actual = await verdict(async () => {
    const notebook = union(ownStore, ...partial);
    const request = await notebookReplayRequest(own.ref, notebook, reader);
    const prepared = request && (await prepareNotebookReplay(set, request, wholeStore));
    const overlay = await resolveNotebookOverlay(own.ref, notebook, reader, prepared);
    return { graph: await readOverlaidGraph(reader, overlay), staleMasks: overlay.staleMasks };
  });
  const selection = new Map(bases.map((b) => [b.identity, b]));
  const expected = await verdict(async () => {
    const r = await resolveSparsePatch(own.ref, store, { selection });
    return { graph: r.graph, staleMasks: r.staleMasks };
  });
  expect(actual).toEqual(expected);
  return expected;
}

const r = rev("patch-r", [], [node("node-r")]);
const w = rev("patch-w", [r.ref], [node("node-w"), material("w", ["node-w"])]);
const a = rev(
  "patch-a",
  [],
  [
    node("node-a"),
    {
      kind: "add-metadata-set",
      metadataSet: { id: "metadata-a", subjects: [{ kind: "node", id: "node-a" }], properties: { k: "v" } },
    },
    material("a", ["node-a"]),
  ],
);
// P masks A's Material, so its import leaves A's Material page physically absent.
const p = rev(
  "patch-p",
  [a.ref],
  [
    node("node-p"),
    {
      kind: "mask-contribution",
      mask: { entity: { kind: "material", playground: "notes", id: "a" }, source: a.ref, operationIndex: 2 },
    },
  ],
);
const edge = (from: NodeId, to: NodeId): SemanticOperation => ({
  kind: "add-edge",
  edge: { id: `edge-${from}-${to}`, from, to },
});

test("a partial import before and after a whole base", async () => {
  const partial = await imported(p, [a]);
  for (const bases of [
    [p.ref, w.ref],
    [w.ref, p.ref],
  ]) {
    const result = await compare(bases, [edge("node-p", "node-w")], [r, w], [partial]);
    expect(result.value?.graph.nodes.map((n) => n.id)).toEqual(["node-a", "node-p", "node-r", "node-w"]);
    expect(result.value?.graph.materials.map((m) => m.id)).toEqual(["w"]);
  }
});

test("a partial import sharing an ancestor with a whole base", async () => {
  const shared = rev("patch-shared", [r.ref, a.ref], [edge("node-r", "node-a")]);
  const partial = await imported(shared, [r, a]);
  const result = await compare([shared.ref, w.ref], [], [r, w], [partial]);
  expect(result.value?.graph.edges.map((e) => e.id)).toEqual(["edge-node-r-node-a"]);
});

test("whole and partial bases mask each other's contributions", async () => {
  const masking = rev(
    "patch-masking",
    [w.ref, a.ref],
    [
      node("node-m"),
      { kind: "mask-contribution", mask: { entity: { kind: "node", id: "node-w" }, source: w.ref, operationIndex: 0 } },
    ],
  );
  const partial = await imported(masking, [r, w, a]);
  const maskPartial: SemanticOperation = {
    kind: "mask-contribution",
    mask: { entity: { kind: "node", id: "node-m" }, source: masking.ref, operationIndex: 0 },
  };
  for (const bases of [
    [masking.ref, w.ref],
    [w.ref, masking.ref],
  ]) {
    const result = await compare(bases, [maskPartial], [r, w], [partial]);
    expect(result.value?.graph.nodes.map((n) => n.id)).toEqual(["node-a", "node-r"]);
    // notes/w goes with node-w.
    expect(result.value?.graph.materials.map((m) => m.id)).toEqual(["a"]);
  }
  const wholeMask = rev(
    "patch-whole-mask",
    [a.ref],
    [{ kind: "mask-contribution", mask: { entity: { kind: "node", id: "node-a" }, source: a.ref, operationIndex: 0 } }],
  );
  const result = await compare([masking.ref, w.ref, wholeMask.ref], [], [r, w, a, wholeMask], [partial]);
  expect(result.value?.graph.nodes.map((n) => n.id)).toEqual(["node-m", "node-r"]);
});

test("a partial base adds one notes Material; the Notebook removes it", async () => {
  const adds = rev("patch-adds", [], [material("x")]);
  const imports = rev("patch-imports", [adds.ref], []);
  const partial = await imported(imports, [adds]);
  const result = await compare(
    [imports.ref, w.ref],
    [{ kind: "remove-material", playground: "notes", id: "x" }],
    [r, w],
    [partial],
  );
  expect(result.value?.graph.materials.map((m) => m.id)).toEqual(["w"]);
});

test("a withheld partial Material page a later whole base removes is never read", async () => {
  const adds = rev("patch-adds", [], [material("x")]);
  const removes = rev("patch-removes", [], [node("node-q"), { kind: "remove-material", playground: "notes", id: "x" }]);
  const full = sparseStoreFromContents([adds]);
  const manifest = await full.getManifest(adds.ref.digest);
  if (!manifest) throw new Error("missing manifest");
  const withheld = new Set(manifest.sharedMaterialIndex.unattached);
  expect(withheld.size).toBe(1);
  const partial: SparsePatchStore = {
    getManifest: (d) => full.getManifest(d),
    getChunk: async (d, o) => (withheld.has(d) ? undefined : full.getChunk(d, o)),
  };
  const result = await compare([adds.ref, removes.ref], [], [removes], [partial]);
  expect(result.value?.graph.materials).toEqual([]);
  expect(result.value?.graph.nodes.map((n) => n.id)).toEqual(["node-q"]);
});

test("prepared paths keep their own selection and replay reordered rows beside an absent partial page", async () => {
  const hidden = rev(
    "patch-hidden",
    [],
    [
      node("node-h"),
      {
        kind: "add-metadata-set",
        metadataSet: { id: "metadata-h", subjects: [{ kind: "node", id: "node-h" }], properties: {} },
      },
    ],
  );
  const note = (kind: "add-material" | "edit-material", title: string): SemanticOperation => {
    const op = material("winner");
    return { kind, material: { ...op.material, meta: { title } } };
  };
  const root = rev("patch-root", [], [note("add-material", "root")]);
  const x = rev("patch-x", [root.ref], [node("node-q"), node("node-x"), note("edit-material", "x")]);
  const directory = (await sparseStoreFromContents([hidden]).getManifest(hidden.ref.digest))?.metadataSetIndex ?? [];
  for (const reorder of [false, true]) {
    const y = rev("patch-y", [reorder ? root.ref : x.ref], [node("node-y"), note("edit-material", "y")]);
    const reached = reorder ? y : x,
      kept = reorder ? "node-y" : "node-x";
    const p = candidateRevision("patch-p", {
      ...emptyPatch(),
      metadata: { ...emptyPatch().metadata, properties: { "patch:kept": true } },
      bases: [
        reorder ? reached.ref : { ...reached.ref, take: { kind: "only", nodes: [kept] } },
        { ...hidden.ref, take: "needed" },
      ],
    });
    const partial = await imported(p, [root, x, y, hidden]);
    expect(await Promise.all(directory.map(([, d]) => partial.getChunk(d, hidden.ref.digest)))).toEqual([undefined]);
    const result = await compare([p.ref, x.ref, y.ref], [], [root, x, y], [partial]);
    expect(result.value?.graph.materials.map((m) => m.meta.title)).toEqual([reorder ? "x" : "y"]);
    expect(result.value?.graph.tags.find((t) => t.name === "patch:patch-p:kept")?.nodes).toEqual([kept]);
  }
});

test("a whole tag member hashing into a partial base's unreached directory subtree refuses", async () => {
  let k = 0,
    id: `metadata-${string}` = "metadata-";
  do id = `metadata-hidden-${k++}`;
  while (patchDirectoryKeyHash(id)[0] !== "0");
  const hidden = rev(
    "patch-probe-a",
    [],
    [
      node("node-a"),
      { kind: "add-metadata-set", metadataSet: { id, properties: {}, subjects: [{ kind: "node", id: "node-a" }] } },
    ],
  );
  const needs = rev("patch-probe-p", [{ ...hidden.ref, take: "needed" }], []);
  const partial = await imported(needs, [hidden]);
  const outcomes = [];
  const members: `metadata-${string}`[] = ["metadata-0", "metadata-4"];
  for (const member of members) {
    const tagged = rev(
      "patch-w",
      [],
      [{ kind: "define-tag", tag: { name: "check", nodes: [], edges: [], metadataSets: [member] } }],
    );
    outcomes.push(await compare([needs.ref, tagged.ref], [], [tagged], [partial]));
  }
  expect(outcomes[0]?.value?.graph.tags).toEqual([
    { name: "check", authority: "patch", nodes: [], edges: [], metadataSets: [] },
  ]);
  expect(outcomes[1]?.error?.code).toBe("invalid-bundle");
  expect(outcomes[1]?.error?.message).toContain("missing or invalid Patch chunk");
});
