// Run from the checkout: bun packages/core/examples/resolve-partial-overlay.mjs
// Resolves Notebooks whose direct bases include partial (sparse-import) closures through
// resolveNotebookOverlay and through resolveSparsePatch, prints both verdicts and the stored
// base pages the overlay read, and exits 1 if any pair disagrees. All fixtures are in memory.
import { contentDigest } from "../src/digest.ts";
import {
  candidateRevision,
  deriveBaseResolution,
  emptyPatch,
  extractSparseClosure,
  notebookReplayRequest,
  patchDirectoryKeyHash,
  prepareNotebookReplay,
  readOverlaidGraph,
  resolveNotebookOverlay,
  resolveSparsePatch,
  sparseStoreFromBundle,
  sparseStoreFromContents,
} from "../src/patch/index.ts";

const rev = (identity, bases, operations, properties = {}) =>
  candidateRevision(identity, {
    ...emptyPatch(),
    bases,
    delta: { operations },
    metadata: { ...emptyPatch().metadata, properties },
  });
const node = (id) => ({ kind: "add-node", node: { id } });
const material = (id) => ({
  kind: "add-material",
  material: {
    playground: "notes",
    id,
    type: "note",
    about: [],
    meta: {},
    content: { kind: "blob", hash: contentDigest(id), mediaType: "text/plain" },
  },
});
const union = (...stores) => ({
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
const imported = async (terminal, closure) =>
  sparseStoreFromBundle(
    await extractSparseClosure(terminal.ref, sparseStoreFromContents([terminal, ...closure]), {
      completeTerminal: true,
    }),
  );
async function verdict(run) {
  try {
    return { value: await run() };
  } catch (e) {
    return { error: { code: e.code, message: String(e.message) } };
  }
}
function describe({ value, error }) {
  if (error) return "refused " + error.code + ": " + error.message;
  const { graph } = value;
  const ids = graph.nodes.map((n) => n.id);
  return (
    "ok: nodes [" +
    (ids.length > 10 ? ids.slice(0, 3) + ", … " + ids.length + " total" : ids) +
    "] materials [" +
    graph.materials.map((m) => (m.meta.title ? m.id + " (" + m.meta.title + ")" : m.id)) +
    "] tags [" +
    graph.tags.map((t) => t.name + "{nodes=" + t.nodes + "; sets=" + t.metadataSets + "}") +
    "]"
  );
}
let disagreements = 0;
async function run(label, bases, ops, whole, partial) {
  const own = rev("patch-notebook", bases, ops);
  const ownStore = sparseStoreFromContents([own]),
    wholeStore = sparseStoreFromContents(whole);
  const held = new Set(whole.map((r) => r.ref.digest));
  const set = { bases: bases.filter((b) => held.has(b.digest)) };
  const { summary, pages } = await deriveBaseResolution(set, wholeStore);
  const stored = new Map(pages),
    reads = new Set();
  const reader = { summary, page: async (k) => (reads.add(k), stored.get(k)) };
  // What the base-set derivation prepares from the request: it reads only whole closures.
  const request = await notebookReplayRequest(own.ref, union(ownStore, ...partial), reader);
  const prepared = request && (await prepareNotebookReplay(set, request, wholeStore));
  reads.clear();
  // Count replay reads separately from reading the whole graph back for comparison.
  let overlayReads;
  const overlay = await verdict(async () => {
    const result = await resolveNotebookOverlay(own.ref, union(ownStore, ...partial), reader, prepared);
    overlayReads = reads.size;
    return { graph: await readOverlaidGraph(reader, result), staleMasks: result.staleMasks };
  });
  overlayReads ??= reads.size;
  const sparse = await verdict(async () => {
    const { graph, staleMasks } = await resolveSparsePatch(own.ref, union(ownStore, ...partial, wholeStore), {
      selection: new Map(bases.map((b) => [b.identity, b])),
    });
    return { graph, staleMasks };
  });
  const agree = Bun.deepEquals(overlay, sparse);
  if (!agree) disagreements++;
  console.log({
    case: label,
    replayOrder: overlay.value?.graph.patchOrder.map((r) => r.identity),
    sharedRoots: set.bases.map((r) => r.identity),
    overlay: describe(overlay),
    sparse: describe(sparse),
    agree,
    storedPages: pages.length, // Requests include index keys the set never stored (they read undefined).
    overlayPageRequests: overlayReads,
  });
}

const r = rev("patch-r", [], [node("node-r")]);
const w = rev("patch-w", [r.ref], [node("node-w"), material("w")]);
const a = rev("patch-a", [], [node("node-a"), material("a")]);
const p = rev("patch-p", [a.ref], [node("node-p")]);
const partialP = await imported(p, [a]);
await run("partial before whole", [p.ref, w.ref], [], [r, w], [partialP]);
await run("partial after whole", [w.ref, p.ref], [], [r, w], [partialP]);
const adds = rev("patch-adds", [], [material("x")]);
const imports = rev("patch-imports", [adds.ref], []);
await run(
  "partial base adds notes/x; Notebook removes it",
  [imports.ref, w.ref],
  [{ kind: "remove-material", playground: "notes", id: "x" }],
  [r, w],
  [await imported(imports, [adds])],
);

// First probe: A's Material page is physically absent; whole W removes notes/x after it.
const removes = rev("patch-removes", [], [node("node-q"), { kind: "remove-material", playground: "notes", id: "x" }]);
const full = sparseStoreFromContents([adds]);
const withheld = new Set((await full.getManifest(adds.ref.digest)).sharedMaterialIndex.unattached);
const absent = {
  getManifest: (d) => full.getManifest(d),
  getChunk: async (d, o) => (withheld.has(d) ? undefined : full.getChunk(d, o)),
};
await run("withheld partial page, later whole removal", [adds.ref, removes.ref], [], [removes], [absent]);

// Second probe: a whole tag's nonexistent member hashing into the partial base's unreached bucket.
let k = 0,
  id;
do id = "metadata-hidden-" + k++;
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
const partialNeeds = await imported(needs, [hidden]);
for (const member of ["metadata-0", "metadata-4"]) {
  const tagged = rev(
    "patch-w",
    [],
    [{ kind: "define-tag", tag: { name: "check", nodes: [], edges: [], metadataSets: [member] } }],
  );
  await run(
    "tag member " + member + " (bucket " + patchDirectoryKeyHash(member)[0] + ")",
    [needs.ref, tagged.ref],
    [],
    [tagged],
    [partialNeeds],
  );
}
async function withoutMetadataPage(revision, closure) {
  const store = await imported(revision, closure);
  const [[, page]] = (await sparseStoreFromContents([hidden]).getManifest(hidden.ref.digest)).metadataSetIndex;
  if (await store.getChunk(page, hidden.ref.digest))
    throw new Error("expected a physically absent MetadataSet directory page");
  return store;
}

// P reaches Y before the direct X base. X's Material edit wins in the mixed order.
const note = (kind, title) => ({ kind, material: { ...material("winner").material, meta: { title } } });
const root = rev("patch-root", [], [note("add-material", "root")]);
const left = rev("patch-x", [root.ref], [note("edit-material", "x")]);
const right = rev("patch-y", [root.ref], [note("edit-material", "y")]);
const early = rev("patch-reorder", [right.ref, { ...hidden.ref, take: "needed" }], []);
await run(
  "P reaches Y first, with a MetadataSet page absent",
  [early.ref, left.ref, right.ref],
  [],
  [root, left, right],
  [await withoutMetadataPage(early, [root, right, hidden])],
);

// P sees just node-x. The Notebook also sees X and its descendant Y as shared whole roots.
const x = rev("patch-x", [], [node("node-other"), node("node-x")]);
const selective = rev(
  "patch-selective",
  [
    { ...x.ref, take: { kind: "only", nodes: ["node-x"] } },
    { ...hidden.ref, take: "needed" },
  ],
  [],
  { "patch:kept": true },
);
const partialSelective = await withoutMetadataPage(selective, [x, hidden]);
console.log("Diamond fixture: MetadataSet directory page absent from the partial import");
for (const count of [1, 1024]) {
  const y = rev(
    "patch-y",
    [x.ref],
    Array.from({ length: count }, (_, i) => node("node-y-" + i)),
  );
  await run(
    "prepared diamond [P, X, Y], Y=" + count + " Nodes",
    [selective.ref, x.ref, y.ref],
    [],
    [x, y],
    [partialSelective],
  );
}

console.log(disagreements ? disagreements + " case(s) disagree" : "all cases agree");
process.exit(disagreements ? 1 : 0);
