import { expect } from "bun:test";
import {
  baseSetTerminal,
  packPatchContent,
  manifestDigest,
  type SparsePatchStore,
  deriveBaseResolution,
  effectiveNotebookBases,
  notebookBaseSelection,
  type NotebookAliasInput,
  exactPatchRefKey,
  materialKey,
  notebookReplayRequest,
  PatchCompileError,
  prepareNotebookReplay,
  readBaseGraph,
  readBaseResolutionState,
  readOverlaidGraph,
  resolveAvailableSparsePatchGraph,
  resolveNotebookOverlay,
  resolveWithheldNotebookOverlay,
  resolvePatchBundle,
  resolveSparsePatch,
  sparseNotebookSelection,
  unpackPatchContentAsync,
  type BaseRef,
  type ExactPatchRef,
  type PatchRevision,
  type ResolvedGraph,
} from "../../src/patch";
import { baseSetOf, harvestedResolutionCases, selectedBasesOf, type ResolutionCase } from "./resolution-oracle-cases";

async function verdict<T>(fn: () => T | Promise<T>) {
  try {
    return { value: await fn() };
  } catch (error) {
    if (!(error instanceof PatchCompileError)) throw error;
    return { error };
  }
}
async function compare(input: ResolutionCase) {
  let { terminal, store } = input;
  const set = await baseSetOf(input);
  const selected = selectedBasesOf(input);
  if (input.authoredTerminal || selected.some((b, i) => b.digest !== input.bases[i]?.digest)) {
    let content = input.authoredTerminal;
    if (!content) {
      const manifest = await store.getManifest(terminal.digest);
      if (!manifest) return "missing terminal";
      content = await unpackPatchContentAsync(manifest, (d) => store.getChunk(d, terminal.digest));
    }
    const packed = packPatchContent({ ...content, bases: selected });
    terminal = { identity: terminal.identity, digest: manifestDigest(packed.manifest) };
    const source: SparsePatchStore = {
      getManifest: async (d) => (d === terminal.digest ? packed.manifest : input.store.getManifest(d)),
      getChunk: async (d, owner) => (owner === terminal.digest ? packed.chunks.get(d) : input.store.getChunk(d, owner)),
    };
    store = source;
  }
  const manifest = await store.getManifest(terminal.digest);
  if (!manifest) return "missing terminal";
  const aliases = input.options.selection?.aliases;
  const selection = sparseNotebookSelection(manifest, aliases),
    revisions = new Map<string, PatchRevision>();
  const missing = Symbol();
  async function visit(ref: ExactPatchRef) {
    const key = exactPatchRefKey(ref);
    if (revisions.has(key)) return;
    const m = await store.getManifest(ref.digest);
    if (!m) throw missing;
    const rev = {
      ref: { identity: ref.identity, digest: ref.digest },
      ...(await unpackPatchContentAsync(m, async (d) => {
        const c = await store.getChunk(d, ref.digest);
        if (!c) throw missing;
        return c;
      })),
    };
    revisions.set(key, rev);
    for (const b of rev.bases) await visit(selection.get(b.identity) ?? b);
  }
  try {
    await visit(terminal);
  } catch (e) {
    if (e === missing || (e instanceof Error && e.message.startsWith("missing or invalid Patch chunk: ")))
      return comparePartial(terminal, store, manifest.bases, selection);
    throw e;
  }
  await compareWithheld(terminal, store, manifest.bases, manifest.bases, aliases);
  const { ref, packed } = baseSetTerminal(set);
  const baseRevisions = [...revisions.values()].filter((r) => exactPatchRefKey(r.ref) !== exactPatchRefKey(terminal));
  const baseExpected = await verdict(() =>
    resolvePatchBundle(
      { terminal: ref, revisions: [...baseRevisions, { ref, ...unpackBase() }] },
      undefined,
      sparseNotebookSelection(packed.manifest),
    ),
  );
  function unpackBase() {
    return { metadata: packed.manifest.metadata, bases: set.bases, delta: { operations: [] } };
  }
  const stored = await verdict(() => deriveBaseResolution(set, store));
  if (stored.error) {
    expect(baseExpected.error?.code).toBe(stored.error.code);
    return "base derivation refused";
  }
  const pages = new Map(stored.value.pages),
    reader = { summary: stored.value.summary, page: async (i: string) => pages.get(i) };
  const state = await readBaseResolutionState(reader);
  const actual = await verdict(() =>
    resolveNotebookOverlay(terminal, store, reader, undefined, undefined, undefined, undefined, aliases),
  );
  expect(state.firstError?.code).toBe(baseExpected.error?.code);
  const expected = await verdict(() =>
    resolvePatchBundle({ terminal, revisions: [...revisions.values()] }, undefined, selection),
  );
  expect(expected.error?.code).toBe(actual.error?.code);
  if (expected.error) {
    expect(actual.error?.message).toBe(expected.error.message);
    const sparse = await verdict(() => resolveSparsePatch(terminal, store, { selection }));
    expect(sparse.error?.code).toBe(expected.error.code);
    expect(sparse.error?.message).toBe(expected.error.message);
    return "delta: " + expected.error.code;
  }
  if (!actual.value) throw new Error("missing verdict");
  const graph = await readOverlaidGraph(reader, actual.value);
  expect(graph).toEqual(expected.value);
  const sparse = await resolveSparsePatch(terminal, store, { selection });
  expect(graph).toEqual(sparse.graph);
  expect(actual.value.staleMasks).toEqual(sparse.staleMasks);
  if (state.firstError) return "repaired base";
  const before = await readBaseGraph(reader);
  function key(v: ResolvedGraph["materials" | "nodes" | "edges" | "metadataSets" | "tags"][number]) {
    return "playground" in v ? materialKey(v) : "name" in v ? v.name : v.id;
  }
  for (const kind of ["materials", "nodes", "edges", "metadataSets", "tags"] as const) {
    const a = new Map(before[kind].map((v) => [key(v), v])),
      b = new Map(graph[kind].map((v) => [key(v), v]));
    for (const id of new Set([...a.keys(), ...b.keys()]))
      if (!Bun.deepEquals(a.get(id), b.get(id)))
        expect(actual.value.changes.find((c) => c.kind === kind && c.id === id)?.value).toEqual(b.get(id) ?? null);
  }
  return [...revisions.values()].some((r) =>
    r.delta.operations.some((op) => op.kind === "define-tag" && op.tag.metadataSets.length),
  )
    ? "equal graph: tags with metadata sets"
    : graph.materials.some((m) => m.dependsOn?.length)
      ? "equal graph: Material dependencies"
      : "equal graph";
}
/** Bases whose closures the store holds whole form the stored set; the others replay sparsely. */
async function comparePartial(
  terminal: ExactPatchRef,
  store: SparsePatchStore,
  bases: readonly BaseRef[],
  selection: ReturnType<typeof sparseNotebookSelection>,
) {
  async function unpacks(ref: ExactPatchRef) {
    const m = await store.getManifest(ref.digest);
    if (!m) return undefined;
    try {
      await unpackPatchContentAsync(m, async (d) => {
        const c = await store.getChunk(d, ref.digest);
        if (!c) throw new Error("missing");
        return c;
      });
      return m;
    } catch {
      return undefined;
    }
  }
  const whole = new Map<string, boolean>();
  async function complete(ref: ExactPatchRef): Promise<boolean> {
    const key = exactPatchRefKey(ref);
    const known = whole.get(key);
    if (known !== undefined) return known;
    whole.set(key, false);
    const m = await unpacks(ref);
    let full = !!m;
    for (const b of m?.bases ?? []) if (!(await complete(selection.get(b.identity) ?? b))) full = false;
    whole.set(key, full);
    return full;
  }
  const held: BaseRef[] = [];
  for (const b of bases) if (await complete(b)) held.push(b);
  if (held.length === bases.length || !(await unpacks(terminal))) return "partial terminal";
  const aliases = selection.aliases;
  await compareWithheld(terminal, store, bases, held, aliases);
  const set = { bases: effectiveNotebookBases(held, aliases) };
  const stored = await verdict(() => deriveBaseResolution(set, store));
  if (stored.error) return "partial: base derivation refused";
  const pages = new Map(stored.value.pages),
    reader = { summary: stored.value.summary, page: async (i: string) => pages.get(i) };
  const actual = await verdict(async () => {
    const request = await notebookReplayRequest(terminal, store, reader);
    const prepared = request && (await prepareNotebookReplay(set, request, store));
    const overlay = await resolveNotebookOverlay(
      terminal,
      store,
      reader,
      prepared,
      undefined,
      undefined,
      undefined,
      aliases,
    );
    return { graph: await readOverlaidGraph(reader, overlay), staleMasks: overlay.staleMasks };
  });
  const expected = await verdict(async () => {
    const { graph, staleMasks } = await resolveSparsePatch(terminal, store, { selection });
    return { graph, staleMasks };
  });
  expect(actual.error?.code).toBe(expected.error?.code);
  if (expected.error) {
    expect(actual.error?.message).toBe(expected.error.message);
    return "partial: " + expected.error.code;
  }
  expect(actual.value).toEqual(expected.value);
  return "partial: equal graph";
}
const withheld = { whole: 0, mixed: 0, needed: 0, only: 0, refusals: 0 };

/** Drop each subset of whole roots, leaving the imported partial roots available. */
async function compareWithheld(
  terminal: ExactPatchRef,
  store: SparsePatchStore,
  bases: readonly BaseRef[],
  whole: readonly BaseRef[],
  aliases?: NotebookAliasInput,
) {
  const partial = bases.filter((b) => !whole.includes(b));
  for (let mask = 0; mask < 2 ** whole.length - 1; mask++) {
    const held = whole.filter((_, i) => Math.floor(mask / 2 ** i) % 2 !== 0);
    const set = { bases: effectiveNotebookBases(held, aliases) };
    const available = bases.filter((b) => held.includes(b) || partial.includes(b));
    const expected = await verdict(() =>
      resolveAvailableSparsePatchGraph(
        terminal,
        store,
        available.map((ref) => ({ terminal: ref, store })),
        [],
        {
          selection: aliases
            ? notebookBaseSelection(available, aliases)
            : new Map(available.map((b) => [b.identity, b])),
        },
      ),
    );
    const actual = await verdict(async () => {
      const stored = await deriveBaseResolution(set, store);
      const pages = new Map(stored.pages),
        reader = { summary: stored.summary, page: async (i: string) => pages.get(i) };
      const state = await readBaseResolutionState(reader);
      const wholeDigests = new Set(state.patchOrder.slice(0, -1).map((ref) => ref.digest));
      const sparse: SparsePatchStore = {
        getManifest(d) {
          expect(wholeDigests.has(d)).toBe(false);
          return store.getManifest(d);
        },
        getChunk(d, owner) {
          if (owner) expect(wholeDigests.has(owner)).toBe(false);
          return store.getChunk(d, owner);
        },
      };
      const request = await notebookReplayRequest(terminal, sparse, reader, available);
      const prepared = request && (await prepareNotebookReplay(set, request, store));
      const overlay = await resolveWithheldNotebookOverlay(
        terminal,
        sparse,
        reader,
        available,
        prepared,
        undefined,
        undefined,
        aliases,
      );
      return readOverlaidGraph(reader, overlay);
    });
    expect(actual.error?.code).toBe(expected.error?.code);
    expect(actual.error?.message).toBe(expected.error?.message);
    expect(actual.value).toEqual(expected.value);
    if (expected.error) withheld.refusals++;
    if (set.bases.length) withheld[partial.length ? "mixed" : "whole"]++;
    for (const { take } of available) {
      if (take === "needed" || (typeof take === "object" && take.kind === "needed")) withheld.needed++;
      if (typeof take === "object" && take.kind === "only") withheld.only++;
    }
  }
}

export async function checkOverlayCorpus() {
  const counts = new Map<string, number>();
  for (const c of await harvestedResolutionCases()) {
    try {
      const result = await compare(c);
      counts.set(result, (counts.get(result) ?? 0) + 1);
    } catch (error) {
      throw new Error("Notebook " + exactPatchRefKey(c.terminal), { cause: error });
    }
  }
  expect(counts.has("equal graph")).toBe(true);
  expect(counts.has("equal graph: tags with metadata sets")).toBe(true);
  expect(counts.has("equal graph: Material dependencies")).toBe(true);
  for (const count of Object.values(withheld)) expect(count).toBeGreaterThan(0);
  console.log("Notebook overlay oracle:", JSON.stringify({ ...Object.fromEntries(counts), withheld }));
}
