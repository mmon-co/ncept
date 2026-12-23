/** First-use surface: bun packages/core/test/patch/variant-layer.ts [1.6.0|2.0.0] [remove]
 * Stored prefix sets: bun packages/core/test/patch/variant-layer.ts prefixes [ready] [remove]
 * Narrowing working variant over a ready prefix: bun packages/core/test/patch/variant-layer.ts narrowing [available]
 * Pending working variant: bun packages/core/test/patch/variant-layer.ts working [stacked|narrowed|stale] [remove] */
import {
  deriveVariantPrefix,
  packPatchContent,
  readOverlaidGraph,
  resolveSparsePatchWithVariants,
  tryVariantPrefixOverlay,
  type BaseRef,
  type VariantPrefixReading,
  type PatchRevision,
  resolveAvailableSparsePatchGraph,
  tryWorkingVariantReading,
  sparseStoreFromPacked,
  variantPrefixSets,
  type SparsePatchStore,
  candidateRevision,
  emptyPatch,
  resolveSparseVariantBundle,
  type PatchContent,
  type NodeId,
  type SemanticOperation,
} from "../../src/patch";
import { attachmentDigest } from "../../src/digest";

const label = (id: "a" | "b", text: string): SemanticOperation => ({
  kind: "add-metadata-set",
  metadataSet: {
    id: `metadata-${id}`,
    subjects: [{ kind: "node", id: `node-${id}` }],
    properties: { "display:label": text },
  },
});
const document = (text: string): SemanticOperation => ({
  kind: "add-material",
  material: {
    id: "lesson",
    playground: "document",
    type: "markdown",
    about: ["node-a"],
    content: { kind: "blob", hash: attachmentDigest(new TextEncoder().encode(text)), mediaType: "text/markdown" },
    meta: {},
  },
});
export function variantLayerFixture(remove = false) {
  const old: PatchContent = {
    ...emptyPatch(),
    delta: {
      operations: [
        { kind: "add-node", node: { id: "node-a" } },
        { kind: "add-node", node: { id: "node-b" } },
        label("a", "Alpha"),
        label("b", "Beta"),
        document("Original lesson"),
      ],
    },
  };
  const base = candidateRevision("patch-source", old);
  const translation: PatchContent = {
    bases: [base.ref],
    metadata: { properties: { "patch:variant-of": "patch-source@^1.4.0", "patch:locale": "zh-CN" }, citations: [] },
    delta: {
      operations: [
        ...([2, 3, 4] as const).map((operationIndex): SemanticOperation => ({
          kind: "mask-contribution",
          mask: {
            source: base.ref,
            operationIndex,
            entity:
              operationIndex === 4
                ? { kind: "material", playground: "document", id: "lesson" }
                : { kind: "metadata-set", id: operationIndex === 2 ? "metadata-a" : "metadata-b" },
            ...(operationIndex === 4 ? {} : { property: "display:label" }),
          },
        })),
        label("a", "甲"),
        label("b", "乙"),
        document("译文"),
        {
          kind: "add-metadata-set",
          metadataSet: {
            id: "metadata-variant-note",
            subjects: [{ kind: "node", id: "node-b" }],
            properties: { note: "译者注" },
          },
        },
        {
          kind: "add-material",
          material: {
            id: "variant-note",
            playground: "document",
            type: "markdown",
            about: ["node-b"],
            content: {
              kind: "blob",
              hash: attachmentDigest(new TextEncoder().encode("补充")),
              mediaType: "text/markdown",
            },
            meta: {},
          },
        },
      ],
    },
  };
  const variant = candidateRevision("patch-zh", translation);
  const updated: PatchContent = {
    ...emptyPatch(),
    delta: {
      operations: [
        { kind: "add-node", node: { id: "node-new" } },
        { kind: "add-node", node: { id: "node-a" } },
        ...(remove ? [] : [{ kind: "add-node", node: { id: "node-b" } } as const, label("b", "Beta revised")]),
        label("a", "Alpha"),
        document("Original lesson"),
      ],
    },
  };
  const current = candidateRevision("patch-source", updated);
  return { base, variant, current };
}

export function readVariant({ base, variant, current }: ReturnType<typeof variantLayerFixture>, version: string) {
  const store = sparseStoreFromPacked([base, variant, current].map(packPatchContent));
  return resolveSparseVariantBundle({ terminal: current.ref, store }, { terminal: variant.ref, store }, version);
}

export async function readReadyPrefix(
  notebook: PatchRevision,
  store: SparsePatchStore,
  prefixes: readonly (VariantPrefixReading | undefined)[],
  available?: readonly BaseRef[],
) {
  const original = { bases: available ?? notebook.bases };
  for (const prefix of prefixes.toReversed()) {
    if (!prefix) continue;
    const reading = await tryVariantPrefixOverlay(notebook.ref, store, original, prefix, available);
    if (reading) return reading;
  }
  throw new Error("No readable prefix");
}

/** A Notebook over the newer source reads the rebased variant through stored prefix sets, with
 * only the first ready prefixes derived and only the Notebook's own chunks readable. */
async function prefixReading(ready: number, remove: boolean) {
  const { base, variant, current } = variantLayerFixture(remove);
  const notebook = candidateRevision("patch-notebook", {
    ...emptyPatch(),
    bases: [current.ref],
    delta: { operations: [{ kind: "add-node", node: { id: "node-own" } }] },
  });
  const whole = sparseStoreFromPacked([base, variant, current, notebook].map(packPatchContent));
  const layer = { source: current.ref, variants: [variant.ref], sourceVersion: "1.6.0" };
  const prefixes = await Promise.all(
    variantPrefixSets({ bases: notebook.bases }, [layer]).map(async (prefix, i) => {
      if (i >= ready) return undefined;
      const stored = await deriveVariantPrefix(prefix, whole);
      const pages = new Map(stored.pages);
      return { base: { summary: stored.summary, page: async (index: string) => pages.get(index) } };
    }),
  );
  const own: SparsePatchStore = {
    getManifest: (d) => whole.getManifest(d),
    getChunk: async (d, owner) => (owner === notebook.ref.digest ? whole.getChunk(d, owner) : undefined),
  };
  const reading = await readReadyPrefix(notebook, own, prefixes);
  const graph = await readOverlaidGraph(reading.base, reading.overlay);
  const inline = await resolveSparsePatchWithVariants(notebook.ref, whole, [
    {
      source: { terminal: current.ref, store: whole },
      variants: [{ terminal: variant.ref, store: whole }],
      sourceVersion: "1.6.0",
    },
  ]);
  return {
    prefixes: prefixes.map((p) => (p ? "ready" : "deriving")),
    patchOrder: graph.patchOrder.map((r) => r.identity),
    labels: graph.metadataSets.map((m) => m.properties["display:label"] ?? null),
    matchesInlineVariantReading: Bun.deepEquals(graph, inline.graph),
  };
}

/** Source Nodes a, b, new; a pending variant takes only a and adds v. Only the Notebook's and
 * the variant's chunks are readable; the reading must equal the inline variant reading. */
async function narrowingReading(available: boolean) {
  const node = (id: `node-${string}`): SemanticOperation => ({ kind: "add-node", node: { id } });
  const rev = (id: `patch-${string}`, content: Partial<PatchContent>) =>
    candidateRevision(id, { ...emptyPatch(), ...content });
  const source = rev("patch-source", { delta: { operations: [node("node-a"), node("node-b"), node("node-new")] } });
  const variant = rev("patch-source-zh", {
    bases: [{ ...source.ref, take: { kind: "only", nodes: ["node-a"] } }],
    metadata: { properties: { "patch:variant-of": "patch-source@^1.0.0", "patch:locale": "zh-CN" }, citations: [] },
    delta: { operations: [node("node-v")] },
  });
  const withheld = rev("patch-withheld", { delta: { operations: [node("node-withheld")] } });
  const notebook = rev("patch-notebook", {
    bases: [source.ref, withheld.ref],
    delta: { operations: [node("node-own")] },
  });
  const whole = sparseStoreFromPacked([source, variant, withheld, notebook].map(packPatchContent));
  let sourceChunkReads = 0;
  const own: SparsePatchStore = {
    getManifest: (d) => whole.getManifest(d),
    getChunk: async (d, owner) => {
      if (owner === notebook.ref.digest || owner === variant.ref.digest) return whole.getChunk(d, owner);
      sourceChunkReads++;
    },
  };
  const layer = { source: source.ref, variants: [variant.ref], sourceVersion: "1.0.0" };
  const bases = available ? [source.ref] : undefined;
  const [ready, pending] = variantPrefixSets({ bases: bases ?? notebook.bases }, [layer]);
  if (!ready || !pending) throw new Error("missing prefix sets");
  const stored = await deriveVariantPrefix(ready, whole);
  const pages = new Map(stored.pages);
  const base = { summary: stored.summary, page: async (index: string) => pages.get(index) };
  const reading = await tryWorkingVariantReading(
    notebook.ref,
    own,
    ready,
    { base },
    layer,
    { terminal: variant.ref, store: own },
    bases,
  );
  const input = (terminal: typeof source.ref) => ({ terminal, store: whole });
  const inline = [{ ...layer, source: input(source.ref), variants: [input(variant.ref)] }];
  const expected = bases
    ? await resolveAvailableSparsePatchGraph(notebook.ref, whole, bases.map(input), inline)
    : (await resolveSparsePatchWithVariants(notebook.ref, whole, inline)).graph;
  const graph = reading && "graph" in reading ? reading.graph : undefined;
  return {
    reading: available ? "available" : "whole",
    replayed: !!reading,
    sourceChunkReads,
    nodes: graph?.nodes.map((n) => n.id),
    matchesInlineVariantReading: Bun.deepEquals(graph, expected),
  };
}

/** The learner's own translation, written against the older source, saved as a working revision
 * whose prefix still derives. stacked puts a narrowing lower variant under it; narrowed's take also
 * drops the translation's mask targets, so the reading stays at the lower prefix, as inline; stale's
 * take drops only the stale Beta target under a translation without its Beta-node notes, which replays.
 * Only prefixes below the working variant are stored; source and lower-variant chunks are unreadable. */
async function workingReading(mode: string | undefined, remove: boolean) {
  const { base, variant: authored, current } = variantLayerFixture(remove);
  const variant =
    mode === "stale"
      ? candidateRevision("patch-zh", { ...authored, delta: { operations: authored.delta.operations.slice(0, 6) } })
      : authored;
  const stacked = mode === "stacked" || mode === "narrowed" || mode === "stale";
  const nodes: NodeId[] =
    mode === "narrowed" ? ["node-new"] : remove || mode === "stale" ? ["node-a"] : ["node-a", "node-b"];
  const lower = candidateRevision("patch-lower", {
    bases: [{ ...current.ref, take: { kind: "only", nodes } }],
    metadata: variant.metadata,
    delta: {
      operations: [
        {
          kind: "add-metadata-set",
          metadataSet: {
            id: "metadata-lower",
            subjects: [{ kind: "node", id: nodes[0] ?? "node-a" }],
            properties: { note: "下" },
          },
        },
      ],
    },
  });
  const notebook = candidateRevision("patch-notebook", {
    ...emptyPatch(),
    bases: [current.ref],
    delta: { operations: [{ kind: "add-node", node: { id: "node-own" } }] },
  });
  const whole = sparseStoreFromPacked([base, variant, current, lower, notebook].map(packPatchContent));
  const layer = {
    source: current.ref,
    variants: [...(stacked ? [lower] : []), variant].map((v) => v.ref),
    sourceVersion: "1.6.0",
  };
  const sets = variantPrefixSets({ bases: notebook.bases }, [layer]);
  const below = sets.at(-2);
  if (!below) throw new Error("missing prefix below the working variant");
  const ready = await Promise.all(
    sets.slice(0, -1).map(async (set) => {
      const stored = await deriveVariantPrefix(set, whole);
      const pages = new Map(stored.pages);
      return { base: { summary: stored.summary, page: async (index: string) => pages.get(index) } };
    }),
  );
  const reader = ready.at(-1)?.base;
  if (!reader) throw new Error("missing stored prefix");
  const readable = new Set([notebook, variant, base].map((r) => r.ref.digest));
  let refused = 0;
  const own: SparsePatchStore = {
    getManifest: (d) => whole.getManifest(d),
    getChunk: async (d, owner) => {
      if (owner && readable.has(owner)) return whole.getChunk(d, owner);
      refused++;
      return undefined;
    },
  };
  const replay = await tryWorkingVariantReading(notebook.ref, own, below, { base: reader }, layer, {
    terminal: variant.ref,
    store: own,
  });
  if (replay && !("overlay" in replay)) throw new Error("expected whole-source overlay");
  const reading = replay ?? (await readReadyPrefix(notebook, own, ready));
  const graph = await readOverlaidGraph(reading.base, reading.overlay);
  const input = (terminal: typeof current.ref) => ({ terminal, store: whole });
  const inline = await resolveSparsePatchWithVariants(notebook.ref, whole, [
    { source: input(current.ref), variants: layer.variants.map(input), sourceVersion: "1.6.0" },
  ]);
  return {
    replayed: !!replay,
    patchOrder: graph.patchOrder.map((r) => r.identity),
    labels: graph.metadataSets.map((m) => m.properties["display:label"] ?? null),
    staleMasks: reading.overlay.staleMasks.map((m) => m.entity),
    refusedSourceOrLowerChunkReads: refused,
    matchesInlineVariantReading: Bun.deepEquals(graph, inline.graph),
  };
}

if (import.meta.main && process.argv[2] === "working")
  console.log(JSON.stringify(await workingReading(process.argv[3], process.argv.includes("remove")), null, 2));
else if (import.meta.main && process.argv[2] === "narrowing")
  console.log(JSON.stringify(await narrowingReading(process.argv[3] === "available"), null, 2));
else if (import.meta.main && process.argv[2] === "prefixes")
  console.log(JSON.stringify(await prefixReading(Number(process.argv[3] ?? 2), process.argv[4] === "remove"), null, 2));
else if (import.meta.main) {
  const fixture = variantLayerFixture(process.argv[3] === "remove");
  console.log(JSON.stringify(await readVariant(fixture, process.argv[2] ?? "1.6.0"), null, 2));
}
