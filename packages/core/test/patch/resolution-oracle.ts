import { contentDigest } from "../../src/digest";
import { expect } from "bun:test";
import {
  baseSetTerminal,
  candidateRevision,
  emptyPatch,
  sparseStoreFromContents,
  deriveBaseResolution,
  exactPatchRefKey,
  PatchCompileError,
  readBaseGraph,
  resolvePatchBundle,
  type PatchRevision,
  sparseNotebookSelection,
  unpackPatchContentAsync,
  type ExactPatchRef,
  type SparsePatchStore,
} from "../../src/patch";
import { readSparseManifest } from "../../src/patch/sparse";
import { baseSetOf, harvestedResolutionCases, type ResolutionCase } from "./resolution-oracle-cases";
import { conflictCases } from "./resolution-oracle-conflicts";

async function verdict<T>(run: () => Promise<T>) {
  try {
    return { value: await run() };
  } catch (error) {
    if (!(error instanceof PatchCompileError)) throw error;
    return { refusal: { code: error.code, message: error.message } };
  }
}

async function families({ terminal, bases, store, options }: ResolutionCase) {
  const found = new Set<string>();
  const seen = new Set<string>();
  async function visit(ref: ExactPatchRef) {
    const key = exactPatchRefKey(ref);
    if (seen.has(key)) return;
    seen.add(key);
    const manifest = await store.getManifest(ref.digest);
    if (!manifest) return;
    const content = await unpackPatchContentAsync(manifest, (d) => store.getChunk(d, ref.digest)).catch(
      () => undefined,
    );
    for (const op of content?.delta.operations ?? []) {
      if (op.kind === "mask-contribution") {
        found.add("masks");
        if (op.mask.property) found.add("property masks");
      }
      if (op.kind === "remove-material") found.add("removals");
      if (op.kind === "define-tag" && op.tag.metadataSets.length) found.add("tags with metadata sets");
      if ((op.kind === "add-material" || op.kind === "edit-material") && op.material.dependsOn?.length)
        found.add("Material dependencies");
    }
    for (const base of manifest.bases) {
      if (base.take) found.add("shaken takes");
      const selected = options.selection?.get(base.identity) ?? base;
      if (selected.digest !== base.digest) found.add("selection substitutes a version");
      await visit(selected);
    }
  }
  await visit(terminal);
  // The dense fixture's terminal may be synthetic, but its direct bases still identify the set.
  for (const base of bases) await visit(options.selection?.get(base.identity) ?? base);
  return found;
}

async function compare(input: ResolutionCase) {
  const { store } = input;
  // Stored resolution is independent of the host's playgrounds.
  const set = await baseSetOf(input);
  const { ref, packed } = baseSetTerminal(set);
  const source: SparsePatchStore = {
    getManifest: async (d) => (d === ref.digest ? packed.manifest : store.getManifest(d)),
    getChunk: async (d, owner) => (owner === ref.digest ? packed.chunks.get(d) : store.getChunk(d, owner)),
  };
  const selection = sparseNotebookSelection(packed.manifest);
  const revisions = new Map<string, PatchRevision>();
  const partial = Symbol();
  async function load({ identity, digest }: ExactPatchRef) {
    const ref = { identity, digest },
      key = exactPatchRefKey(ref);
    if (revisions.has(key)) return;
    const manifest = await readSparseManifest(source, ref);
    const content = await unpackPatchContentAsync(manifest, async (d) => {
      const chunk = await source.getChunk(d, digest);
      if (!chunk) throw partial;
      return chunk;
    }).catch((e) => {
      if (e === partial) throw e;
      throw new PatchCompileError("invalid-bundle", String(e));
    });
    revisions.set(key, { ...content, ref });
    for (const base of manifest.bases) await load(selection.get(base.identity) ?? base);
  }
  const expected = await verdict(async () => {
    await load(ref);
    return resolvePatchBundle({ terminal: ref, revisions: [...revisions.values()] }, undefined, selection);
  }).catch((error) => {
    if (error !== partial) throw error;
  });
  if (!expected) return { set: ref.digest, result: "partial store" };
  const derivation = await verdict(() => deriveBaseResolution(set, store));
  if (derivation.refusal) {
    // Invalid source chunks may be visited in different orders.
    if (expected.refusal?.message.includes("missing or invalid Patch chunk:")) {
      expect(derivation.refusal.code).toBe(expected.refusal.code);
      expect(derivation.refusal.message).toContain("missing or invalid Patch chunk:");
    } else expect(expected.refusal).toEqual(derivation.refusal);
    return { set: ref.digest, result: "derive: " + derivation.refusal.code };
  }
  const pages = new Map(derivation.value.pages);
  const actual = await verdict(() =>
    readBaseGraph({ summary: derivation.value.summary, page: async (index) => pages.get(index) }),
  );
  expect(actual).toEqual(expected);
  return { set: ref.digest, result: actual.refusal ? "read: " + actual.refusal.code : "equal graph" };
}

export async function checkResolutionCorpus() {
  const counts = new Map<string, number>();
  const count = (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1);
  const sets = new Set<string>();
  const fixtures = new Set<string>();
  const cases = await harvestedResolutionCases();
  for (const input of cases) {
    try {
      const { set, result } = await compare(input);
      if (result !== "partial store") {
        sets.add(set);
        fixtures.add(JSON.stringify([exactPatchRefKey(input.terminal), set]));
      }
      count(result);
      for (const family of await families(input)) count(family);
    } catch (error) {
      throw new Error("Base set of " + exactPatchRefKey(input.terminal) + ": " + JSON.stringify(input.bases), {
        cause: error,
      });
    }
  }
  const material = {
    id: "x",
    playground: "code",
    about: [],
    content: { kind: "blob", hash: contentDigest("x"), mediaType: "text/plain" },
    meta: {},
  } as const;
  const mint = (type: string) =>
    candidateRevision("patch-excluded", {
      ...emptyPatch(),
      delta: { operations: [{ kind: "add-material", material: { ...material, type } }] },
    });
  expect(() => mint(" ")).toThrow('invalid material ["code","x"]');
  const valid = mint("code");
  expect(
    (
      await compare({
        terminal: valid.ref,
        bases: [{ ...valid.ref, take: { kind: "only", nodes: [], materials: [] } }],
        store: sparseStoreFromContents([valid]),
        options: {},
      })
    ).result,
  ).toBe("equal graph");
  for (const { input, code } of conflictCases()) {
    const { result } = await compare(input);
    expect(result).toBe("read: " + code);
    count(result);
  }
  expect(counts.has("equal graph")).toBe(true);
  for (const family of [
    "masks",
    "property masks",
    "removals",
    "tags with metadata sets",
    "Material dependencies",
    "selection substitutes a version",
    "shaken takes",
  ])
    expect(counts.has(family)).toBe(true);
  console.log(
    "Base resolution oracle:",
    JSON.stringify({
      "harvested resolutions": cases.length,
      "comparable terminal/base-set pairs": fixtures.size,
      "distinct pinned base sets": sets.size,
      ...Object.fromEntries(counts),
    }),
  );
}
