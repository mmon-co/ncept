import {
  baseSetTerminal,
  deriveBaseResolution,
  readBaseClosure,
  importsWholeClosure,
  operationEntity,
  readBaseEntity,
  readBaseResolutionState,
  type BaseResolutionReader,
  type BaseResolutionState,
  type BaseSet,
  type StoredBaseResolution,
} from "./base-resolution.js";
import { PatchCompileError, SparsePatchStoreError } from "./errors.js";
import { prepareNotebookReplay, type NotebookReplayRequest } from "./prepared-replay.js";
import {
  packPatchContent,
  packedPatchReader,
  patchDirectoryKeyHash,
  unpackPatchContentAsync,
  type PatchManifest,
} from "./merkle.js";
import {
  exactPatchRefKey,
  materialKey,
  type NodeId,
  sameExactPatchRef,
  type BaseRef,
  type ExactContributionMask,
  type ExactPatchRef,
  type PatchContent,
  type PatchRevision,
  type SemanticOperation as Op,
} from "./model.js";
import { canonicalJson } from "../digest.js";
import { notebookBaseSelection, type NotebookAliasInput } from "./node-aliases.js";
import {
  contributedValue,
  matchesMask,
  rebaseVariantOperations,
  resolveBundleUncached,
  variantClaimMatches,
  type VariantResolution,
} from "./resolve.js";
import {
  resolveNotebookOverlay,
  resolveWithheldNotebookOverlay,
  type NotebookOverlay,
  type PreparedNotebookReplay,
} from "./notebook-overlay.js";
import {
  maskComparable,
  projectedMaterial,
  UnsupportedStandIns,
  readSparseManifest,
  readSparseOperationPage,
  readSparseStructure,
  resolveSparsePatchView,
  sparseReader,
  sparseTakeDemand,
  type SparsePatchInput,
  type SparsePatchStore,
  type SparseResolutionOptions,
} from "./sparse.js";

export interface SparsePatchVariantLayer {
  readonly source: SparsePatchInput;
  readonly variants: readonly SparsePatchInput[];
  readonly sourceVersion: string;
}
type ReadOptions = Omit<SparseResolutionOptions, "roots" | "rootDemand">;
interface View {
  readonly terminal: ExactPatchRef;
  readonly store: SparsePatchStore;
  readonly overrides: ReadonlyMap<string, PatchManifest>;
}

function view(input: SparsePatchInput): View {
  return {
    ...sparseReader(input),
    overrides: new Map(),
  };
}

function merge(terminal: ExactPatchRef, views: readonly Omit<View, "terminal">[]): View {
  const overrides = new Map<string, PatchManifest>();
  for (const read of views) for (const [key, manifest] of read.overrides) overrides.set(key, manifest);
  return {
    terminal,
    overrides,
    store: {
      async getManifest(d) {
        for (const { store } of views) {
          const value = await store.getManifest(d);
          if (value) return value;
        }
      },
      async getChunk(d, owner) {
        // A later view may carry synthesized chunks under the same owner's exact ref.
        let refusal: SparsePatchStoreError | undefined;
        for (const { store } of views) {
          try {
            const value = await store.getChunk(d, owner);
            if (value) return value;
          } catch (error) {
            if (!(error instanceof SparsePatchStoreError)) throw error;
            refusal ??= error;
          }
        }
        if (refusal) throw refusal;
      },
    },
  };
}

function manifest(read: View, ref = read.terminal) {
  return read.overrides.get(exactPatchRefKey(ref)) ?? readSparseManifest(read.store, ref);
}
function replace(
  read: View,
  ref: ExactPatchRef,
  manifest: PatchManifest,
  chunks?: ReturnType<typeof packPatchContent>["chunks"],
): View {
  return {
    ...read,
    overrides: new Map([...read.overrides, [exactPatchRefKey(ref), manifest]]),
    store: chunks
      ? {
          ...read.store,
          getChunk: async (d, owner) =>
            (owner === undefined || owner === ref.digest ? chunks.get(d) : undefined) ?? read.store.getChunk(d, owner),
        }
      : read.store,
  };
}
function rewrite(read: View, content: PatchContent): View {
  const { manifest, chunks } = packPatchContent(content);
  return replace(read, read.terminal, manifest, chunks);
}
function resolve(read: View, options: SparseResolutionOptions, project = false) {
  return resolveSparsePatchView(read.terminal, read.store, options, read.overrides, project);
}
function invalid(message: string): never {
  throw new PatchCompileError("invalid-bundle", message);
}
async function decodeVariant<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof PatchCompileError || error instanceof SparsePatchStoreError) throw error;
    return invalid(String(error));
  }
}

/** Find only exact contribution targets. Source Material bodies are compared by the
 * manifest-committed operation headers; a rebased mask's target is verified on replay. */
async function targets(
  read: View,
  ref: ExactPatchRef,
  masks: readonly ExactContributionMask[],
): Promise<PatchRevision> {
  const m = await manifest(read, ref);
  const reader = packedPatchReader((d) => read.store.getChunk(d, ref.digest));
  const operations: Op[] = [];
  if (masks.some(({ entity }) => entity.kind === "node" || entity.kind === "edge"))
    for (const [i, op] of await readSparseStructure(reader, m)) operations[i] = op;
  const keys = new Set(masks.flatMap(({ entity }) => (entity.kind === "material" ? [materialKey(entity)] : [])));
  if (keys.size)
    for (const h of await reader.projection(m))
      if (keys.has(materialKey(h))) operations[h.index] = projectedMaterial(h);
  for (const id of new Set(masks.flatMap(({ entity }) => (entity.kind === "metadata-set" ? [entity.id] : [])))) {
    const hash = patchDirectoryKeyHash(id);
    for (const d of await reader.lookup(m.metadataSetIndex, hash))
      for (const entry of await readSparseOperationPage(reader, d)) {
        if ("kind" in entry && entry.kind === "add-metadata-set" && entry.keyHash !== hash) continue;
        const op = await reader.decode(entry);
        if (op.kind === "add-metadata-set" && op.metadataSet.id === id) operations[entry.index] = op;
      }
  }
  return { ref, metadata: m.metadata, bases: m.bases, delta: { operations } };
}

function masks(revision: PatchRevision) {
  return revision.delta.operations.flatMap((op) => (op.kind === "mask-contribution" ? [op.mask] : []));
}

async function stackMasks(
  owner: PatchRevision,
  lower: readonly ExactPatchRef[],
  readTargets: (ref: ExactPatchRef, masks: readonly ExactContributionMask[]) => Promise<readonly Op[]>,
): Promise<PatchRevision> {
  const requested = masks(owner);
  if (!requested.length) return owner;
  const operations = [...owner.delta.operations];
  for (const ref of lower)
    (await readTargets(ref, requested)).forEach((op, operationIndex) => {
      for (const mask of requested)
        if (matchesMask(op, mask) && contributedValue(op, mask) !== undefined)
          operations.push({ kind: "mask-contribution", mask: { ...mask, source: ref, operationIndex } });
    });
  return { ...owner, delta: { operations } };
}

interface Overlay {
  readonly read: View;
  readonly staleMasks: readonly ExactContributionMask[];
}
async function overlay(
  source: View,
  variant: View,
  version: string,
  options: ReadOptions,
  stacked: View,
): Promise<Overlay> {
  const m = await manifest(variant);
  if (!variantClaimMatches(m.metadata, source.terminal.identity, version)) return { read: source, staleMasks: [] };
  const base = m.bases.find(({ identity }) => identity === source.terminal.identity);
  if (!base) invalid("patch:variant-of must name a direct base");
  const rebasing = !sameExactPatchRef(base, source.terminal);
  const stacking = !sameExactPatchRef(stacked.terminal, source.terminal);
  const read = merge(variant.terminal, [variant, stacked, source]);
  if (!rebasing && !stacking) return { read, staleMasks: [] };

  let owner: PatchRevision = {
    ...(await unpackPatchContentAsync(m, (d) => variant.store.getChunk(d, variant.terminal.digest))),
    ref: variant.terminal,
  };
  let staleMasks: readonly ExactContributionMask[] = [];
  const sourceGraph = (await resolve(source, options, true)).graph;
  if (rebasing) {
    const authored = (await resolve(variant, options, true)).graph;
    const affected = masks(owner).filter((mask) => sameExactPatchRef(mask.source, base));
    const [original, current] = await Promise.all([
      targets(variant, base, affected),
      targets(source, source.terminal, affected),
    ]);
    const changed = rebaseVariantOperations(
      owner,
      base,
      original,
      current,
      authored.nodes,
      new Set(sourceGraph.nodes.map(({ id }) => id)),
    );
    staleMasks = changed.staleMasks;
    owner = { ...owner, delta: { operations: changed.operations } };
  }
  if (stacking) {
    const sourceRefs = new Set(sourceGraph.patchOrder.map(exactPatchRefKey));
    const lower = (await resolve(stacked, options, true)).graph.patchOrder.filter(
      (ref) => !sourceRefs.has(exactPatchRefKey(ref)),
    );
    if (lower.some((ref) => sameExactPatchRef(ref, owner.ref))) return { read: stacked, staleMasks: [] };
    owner = await stackMasks(
      owner,
      lower,
      async (ref, requested) => (await targets(stacked, ref, requested)).delta.operations,
    );
  }
  owner = {
    ...owner,
    bases: owner.bases.map((ref) => (sameExactPatchRef(ref, base) ? { ...ref, ...stacked.terminal } : ref)),
  };
  return { read: rewrite(read, owner), staleMasks };
}

/** Plan each valid prefix before fetching payloads: a higher layer may hide part of a lower one. */
async function stack(layer: SparsePatchVariantLayer, source: View, options: ReadOptions) {
  let latest: Overlay = { read: source, staleMasks: [] };
  const readings = [latest];
  const scope = { ...options, selection: undefined };
  for (const variant of layer.variants) {
    try {
      const next = await decodeVariant(() => overlay(source, view(variant), layer.sourceVersion, scope, latest.read));
      if (next.read === source || next.read === latest.read) continue;
      await resolve(next.read, scope, true);
      latest = { ...next, staleMasks: [...latest.staleMasks, ...next.staleMasks] };
      readings.push(latest);
    } catch (error) {
      if (!(error instanceof PatchCompileError)) throw error;
    }
  }
  return { latest, readings };
}

async function hydrate(readings: readonly Overlay[], options: ReadOptions): Promise<VariantResolution> {
  for (const candidate of readings.toReversed()) {
    try {
      const resolution = await resolve(candidate.read, options);
      return { graph: resolution.graph, staleMasks: [...resolution.staleMasks, ...candidate.staleMasks] };
    } catch (error) {
      if (!(error instanceof PatchCompileError) || candidate === readings[0]) throw error;
    }
  }
  return invalid("missing Patch reading");
}

export async function resolveSparseVariantBundle(
  source: SparsePatchInput,
  variant: SparsePatchInput,
  sourceVersion: string,
  options: ReadOptions = {},
): Promise<VariantResolution> {
  const from = view(source);
  const next = await decodeVariant(() =>
    overlay(from, view(variant), sourceVersion, { ...options, selection: undefined }, from),
  );
  return hydrate([next], options);
}

export async function resolveSparseVariantStack(
  source: SparsePatchInput,
  variants: readonly SparsePatchInput[],
  sourceVersion: string,
  options: ReadOptions = {},
) {
  const { readings } = await stack({ source, variants, sourceVersion }, view(source), options);
  return (await hydrate(readings, options)).graph;
}

export async function resolveSparsePatchWithVariants(
  terminal: ExactPatchRef,
  store: SparsePatchStore,
  layers: readonly SparsePatchVariantLayer[],
  options: ReadOptions = {},
): Promise<VariantResolution> {
  let latest: Overlay = { read: view({ terminal, store }), staleMasks: [] };
  const readings = [latest];
  for (const layer of layers) {
    const source = view(layer.source);
    const before = latest;
    const m = await manifest(before.read);
    if (!m.bases.some((base) => sameExactPatchRef(base, source.terminal))) continue;
    const stackReadings = (await stack(layer, source, options)).readings.slice(1);
    for (const stacked of stackReadings) {
      try {
        // Virtual base pointers change the reading, not the checkpoint or its operation indices.
        const next = replace(merge(terminal, [before.read, stacked.read]), terminal, {
          ...m,
          bases: replaceBase(m.bases, source.terminal, stacked.read.terminal),
        });
        await resolve(next, options, true);
        latest = { read: next, staleMasks: [...before.staleMasks, ...stacked.staleMasks] };
        readings.push(latest);
      } catch (error) {
        if (!(error instanceof PatchCompileError)) throw error;
      }
    }
  }
  return hydrate(readings, options);
}

function replaceBase(bases: readonly BaseRef[], source: ExactPatchRef, replacement: ExactPatchRef) {
  return bases.map((base) => (sameExactPatchRef(base, source) ? { ...base, ...replacement } : base));
}

/** A variant layer by exact refs, so a prefix of layers names a Notebook-independent derivation. */
export interface VariantLayerRefs {
  readonly source: ExactPatchRef;
  readonly variants: readonly ExactPatchRef[];
  readonly sourceVersion: string;
}
/** A stored set with its layers' variants, in order, standing in for their sources. */
export interface VariantPrefixSet extends BaseSet {
  readonly layers: readonly VariantLayerRefs[];
}

/** Each prefix of the layers' variants over set, one variant at a time, shortest first: the first
 * is set itself. Layers whose source set does not name directly read as they would without variants. */
export function variantPrefixSets(set: BaseSet, layers: readonly VariantLayerRefs[]): VariantPrefixSet[] {
  const applied = layers.filter((l) => set.bases.some((b) => sameExactPatchRef(b, l.source)));
  const prefixes: VariantPrefixSet[] = [{ bases: set.bases, layers: [] }];
  applied.forEach((layer, i) => {
    for (let n = 1; n <= layer.variants.length; n++)
      prefixes.push({
        bases: set.bases,
        layers: [...applied.slice(0, i), { ...layer, variants: layer.variants.slice(0, n) }],
      });
  });
  return prefixes;
}

async function variantPrefixView(prefix: VariantPrefixSet, store: SparsePatchStore) {
  let bases = prefix.bases;
  const views: View[] = [],
    staleMasks: ExactContributionMask[] = [];
  for (const layer of prefix.layers) {
    if (!bases.some((b) => sameExactPatchRef(b, layer.source))) continue;
    const source = view({ terminal: layer.source, store });
    const variants = layer.variants.map((terminal) => ({ terminal, store }));
    const { latest } = await stack({ source, variants, sourceVersion: layer.sourceVersion }, source, {});
    if (latest.read === source) continue;
    bases = replaceBase(bases, layer.source, latest.read.terminal);
    views.push(latest.read);
    staleMasks.push(...latest.staleMasks);
  }
  const { overrides, store: read } = merge(baseSetTerminal({ bases }).ref, [...views, { store, overrides: new Map() }]);
  return { set: { bases }, store: read, overrides, staleMasks };
}

/** Store the resolution with each valid stack standing in for its source. */
export async function deriveVariantPrefix(
  prefix: VariantPrefixSet,
  store: SparsePatchStore,
): Promise<StoredBaseResolution> {
  const view = await variantPrefixView(prefix, store);
  return deriveBaseResolution(view.set, view.store, view);
}

/** Prepare sparse import edges against the same virtual revisions the prefix stores. */
export async function prepareVariantPrefixReplay(
  prefix: VariantPrefixSet,
  request: NotebookReplayRequest,
  store: SparsePatchStore,
): Promise<PreparedNotebookReplay> {
  const view = await variantPrefixView(prefix, store);
  return prepareNotebookReplay(view.set, request, view.store, view.overrides);
}

function storedBases(state: BaseResolutionState) {
  return state.patchBases[exactPatchRefKey(state.terminal)] ?? invalid("missing base set bases");
}

/** The Notebook's own direct takes and partial imports, with the prefix's stored replacements. */
export async function variantReadingBases(
  original: BaseSet,
  prefix: BaseResolutionReader,
  bases: readonly BaseRef[],
): Promise<readonly BaseRef[]> {
  return replaceReadingBases(original, storedBases(await readBaseResolutionState(prefix)), bases);
}

function replaceReadingBases(original: BaseSet, replaced: readonly BaseRef[], bases: readonly BaseRef[]) {
  const replacement = new Map(original.bases.map((b, i) => [exactPatchRefKey(b), replaced[i]]));
  return bases.map((b) => {
    const r = replacement.get(exactPatchRefKey(b));
    return r ? { ...b, identity: r.identity, digest: r.digest } : b;
  });
}

export interface VariantPrefixReading {
  readonly base: BaseResolutionReader;
  readonly prepared?: PreparedNotebookReplay;
}
function resolvePrefixReading(
  terminal: ExactPatchRef,
  store: SparsePatchStore,
  prefix: VariantPrefixReading,
  bases: readonly BaseRef[],
  withheld: boolean,
  working?: ExactPatchRef,
  workingManifest?: PatchManifest,
  aliases?: NotebookAliasInput,
) {
  return withheld
    ? resolveWithheldNotebookOverlay(
        terminal,
        store,
        prefix.base,
        bases,
        prefix.prepared,
        working,
        workingManifest,
        aliases,
      )
    : resolveNotebookOverlay(terminal, store, prefix.base, prefix.prepared, bases, working, workingManifest, aliases);
}

/** Try a ready prefix against an already-compiled untranslated Notebook. */
export async function tryVariantPrefixOverlay(
  terminal: ExactPatchRef,
  store: SparsePatchStore,
  original: BaseSet,
  prefix: VariantPrefixReading,
  availableBases?: readonly BaseRef[],
  aliases?: NotebookAliasInput,
) {
  const bases = availableBases ?? (await readSparseManifest(store, terminal)).bases;
  const replaced = await variantReadingBases(original, prefix.base, bases);
  try {
    const overlay = await resolvePrefixReading(
      terminal,
      store,
      prefix,
      replaced,
      availableBases !== undefined,
      undefined,
      undefined,
      aliases,
    );
    return { ...prefix, overlay };
  } catch (error) {
    if (!(error instanceof PatchCompileError)) throw error;
  }
}

function closureKeys(patchBases: Readonly<Record<string, readonly BaseRef[]>>, roots: readonly ExactPatchRef[]) {
  const seen = new Set<string>();
  for (const stack = [...roots]; stack.length;) {
    const ref = stack.pop();
    if (!ref || seen.has(exactPatchRefKey(ref))) continue;
    seen.add(exactPatchRefKey(ref));
    stack.push(...(patchBases[exactPatchRefKey(ref)] ?? []));
  }
  return seen;
}

/**
 * overlay()'s rebased and stacked owner, from the stored prefix below it instead of whole source
 * and lower-variant reads: stored targets carry the authored operations masks compare, and node
 * rows stand in for the source graph's membership. Only the old base's mask targets are read.
 */
async function storedOwner(
  base: BaseResolutionReader,
  state: BaseResolutionState,
  reading: View,
  m: PatchManifest,
  authoredBase: ExactPatchRef,
  source: ExactPatchRef,
  stacked: ExactPatchRef,
  lower: readonly ExactPatchRef[],
) {
  const rows = new Map<string, ReturnType<typeof readBaseEntity>>();
  const row = (mask: ExactContributionMask) => {
    const [kind, id] = operationEntity({ kind: "mask-contribution", mask });
    const key = kind + "\0" + id;
    let value = rows.get(key);
    if (!value) rows.set(key, (value = readBaseEntity(base, kind, id)));
    return value;
  };
  // What targets() reads from a whole revision: its authored operations on each mask's entity.
  async function authoredTargets(ref: ExactPatchRef, masks: readonly ExactContributionMask[]) {
    const operations: Op[] = [];
    for (const mask of masks) {
      const entry = await row(mask);
      for (const { provenance: p, operation } of entry?.targets ?? []) {
        if (!sameExactPatchRef(p.patch, ref)) continue;
        if (operation) operations[p.operationIndex] = operation;
        else {
          const kept = entry?.contributions.find(
            ({ provenance: c }) => c.operationIndex === p.operationIndex && sameExactPatchRef(c.patch, ref),
          )?.operation;
          if (!kept) return invalid("missing stored mask target");
          operations[p.operationIndex] = maskComparable(p.operationIndex, kept);
        }
      }
    }
    return operations;
  }
  let owner: PatchRevision = {
    ...(await unpackPatchContentAsync(m, (d) => reading.store.getChunk(d, reading.terminal.digest))),
    ref: reading.terminal,
  };
  let staleMasks: readonly ExactContributionMask[] = [];
  let revisions: PatchRevision[] | undefined;
  const sourceClosure = closureKeys(state.patchBases, [source]);
  if (!sameExactPatchRef(authoredBase, source)) {
    const affected = masks(owner).filter((mask) => sameExactPatchRef(mask.source, authoredBase));
    const original = await targets(reading, authoredBase, affected);
    const current = { ...original, ref: source, delta: { operations: await authoredTargets(source, affected) } };
    const own = new Set(owner.delta.operations.flatMap((op) => (op.kind === "add-node" ? [op.node.id] : [])));
    const mentioned = new Set<NodeId>();
    for (const op of owner.delta.operations)
      for (const id of op.kind === "add-metadata-set"
        ? op.metadataSet.subjects.flatMap((s) => (s.kind === "node" ? [s.id] : []))
        : op.kind === "add-material" || op.kind === "edit-material"
          ? op.material.about
          : [])
        if (!own.has(id)) mentioned.add(id);
    const present = new Set<NodeId>();
    // Joined rows lose the path of a take or mask. Resolve the source alone when
    // membership depends on that path, using the ready prefix rather than source chunks.
    const whole = importsWholeClosure(state.patchBases, source);
    for (const id of mentioned) {
      const entry = whole ? await readBaseEntity(base, "nodes", id) : undefined;
      if (!whole || entry?.masks.length) {
        revisions = await readBaseClosure(base, state);
        const { graph } = resolveBundleUncached({
          terminal: source,
          revisions: revisions.filter((r) => sourceClosure.has(exactPatchRefKey(r.ref))),
        });
        present.clear();
        for (const node of graph.nodes) present.add(node.id);
        break;
      }
      if (entry?.targets.some(({ provenance }) => sourceClosure.has(exactPatchRefKey(provenance.patch))))
        present.add(id);
    }
    const nodes = [...mentioned].map((id) => ({ id }));
    const changed = rebaseVariantOperations(owner, authoredBase, original, current, nodes, present);
    staleMasks = changed.staleMasks;
    owner = { ...owner, delta: { operations: changed.operations } };
  }
  if (!sameExactPatchRef(stacked, source)) {
    const order = new Map(state.patchOrder.map((ref, i) => [exactPatchRefKey(ref), i]));
    const reached = closureKeys(
      state.patchBases,
      lower.filter((ref) => order.has(exactPatchRefKey(ref))),
    );
    const below = state.patchOrder.filter(
      (ref) => reached.has(exactPatchRefKey(ref)) && !sourceClosure.has(exactPatchRefKey(ref)),
    );
    if (below.some((ref) => sameExactPatchRef(ref, owner.ref))) return undefined;
    owner = await stackMasks(owner, below, authoredTargets);
  }
  owner = {
    ...owner,
    bases: owner.bases.map((ref) => (sameExactPatchRef(ref, authoredBase) ? { ...ref, ...stacked } : ref)),
  };
  return { owner, staleMasks, revisions };
}

/**
 * Replay a working variant when either its source or the Notebook's root has a take. The stored
 * closure and the variant's own chunks let the resolver apply the take to the resulting reading.
 */
async function replayNarrowingVariant(
  terminal: ExactPatchRef,
  store: SparsePatchStore,
  state: BaseResolutionState,
  closure: readonly PatchRevision[],
  bases: readonly BaseRef[],
  variant: View,
  withheld: boolean,
  rebasedMasks: readonly ExactContributionMask[],
  aliases?: NotebookAliasInput,
): Promise<VariantResolution> {
  const m = await readSparseManifest(store, terminal);
  const unpack = async (read: View, manifest: PatchManifest) => ({
    ...(await unpackPatchContentAsync(manifest, (d) => read.store.getChunk(d, read.terminal.digest))),
    ref: read.terminal,
  });
  const edition = await unpack(variant, await manifest(variant));
  const notebook = withheld ? undefined : { ...(await unpack({ terminal, store, overrides: new Map() }, m)), bases };
  const demand = withheld ? await sparseTakeDemand(store, terminal, m) : [];
  const revisions = [...closure, edition];
  if (notebook) revisions.push(notebook);
  const { graph, staleMasks } = resolveBundleUncached(
    { terminal, revisions },
    undefined,
    undefined,
    withheld ? bases : undefined,
    aliases ? notebookBaseSelection(bases, aliases) : undefined,
    demand,
  );
  const stale = new Map(
    [...state.staleMasks, ...rebasedMasks, ...staleMasks].map((mask) => [canonicalJson(mask), mask]),
  );
  return { graph, staleMasks: [...stale.values()] };
}

/** Insert a working variant above a ready prefix, then replay the Notebook. With a take,
 * replay the stored closure so the variant's contributions are narrowed along with its source. */
export async function tryWorkingVariantReading(
  terminal: ExactPatchRef,
  store: SparsePatchStore,
  original: VariantPrefixSet,
  prefix: VariantPrefixReading,
  layer: VariantLayerRefs,
  variant: SparsePatchInput,
  availableBases?: readonly BaseRef[],
  aliases?: NotebookAliasInput,
) {
  try {
    let reading = view(variant);
    const m = await manifest(reading);
    const [authoredBase] = m.bases;
    const lower = layer.variants.slice(0, -1);
    const held = original.layers.find((l) => sameExactPatchRef(l.source, layer.source))?.variants ?? [];
    const top = layer.variants.at(-1);
    if (
      !top ||
      !sameExactPatchRef(top, variant.terminal) ||
      held.length !== lower.length ||
      held.some((ref, i) => !lower[i] || !sameExactPatchRef(ref, lower[i])) ||
      m.bases.length !== 1 ||
      !authoredBase ||
      authoredBase.identity !== layer.source.identity ||
      !variantClaimMatches(m.metadata, authoredBase.identity, layer.sourceVersion)
    )
      return;
    const authored = availableBases ?? (await readSparseManifest(store, terminal)).bases;
    const state = await readBaseResolutionState(prefix.base);
    const roots = storedBases(state);
    let revisions: PatchRevision[] | undefined;
    const bases = replaceReadingBases(original, roots, authored);
    const stacked = roots[original.bases.findIndex((b) => sameExactPatchRef(b, layer.source))];
    if (!stacked || !bases.some((base) => sameExactPatchRef(base, stacked))) return;
    let staleMasks: readonly ExactContributionMask[] = [];
    let synthesized: PatchManifest | undefined;
    if (!sameExactPatchRef(authoredBase, stacked)) {
      const read = await storedOwner(prefix.base, state, reading, m, authoredBase, layer.source, stacked, lower);
      if (!read) return;
      staleMasks = read.staleMasks;
      revisions = read.revisions;
      reading = rewrite(reading, read.owner);
      synthesized = reading.overrides.get(exactPatchRefKey(variant.terminal));
    }
    const replaced = replaceBase(bases, stacked, variant.terminal);
    if (authoredBase.take !== undefined || stacked.take !== undefined)
      return await replayNarrowingVariant(
        terminal,
        store,
        state,
        revisions ?? (await readBaseClosure(prefix.base, state)),
        replaced,
        reading,
        availableBases !== undefined,
        staleMasks,
        aliases,
      );
    const combined = merge(terminal, [reading, { store, overrides: new Map() }]);
    const overlay = await resolvePrefixReading(
      terminal,
      combined.store,
      prefix,
      replaced,
      availableBases !== undefined,
      variant.terminal,
      synthesized,
      aliases,
    );
    return { ...prefix, overlay: { ...overlay, staleMasks: [...overlay.staleMasks, ...staleMasks] } };
  } catch (error) {
    if (!(error instanceof PatchCompileError || error instanceof UnsupportedStandIns)) throw error;
  }
}

/**
 * Read the Notebook through the longest supplied prefix whose overlay with it compiles. prefixes
 * follow variantPrefixSets' order; the first, the Notebook's own set, is required, and an absent
 * one is still deriving or refused. Pass availableBases for a withheld reading, as
 * resolveWithheldNotebookOverlay takes them; the variants stand in for their sources there too.
 */
export async function resolveVariantPrefixOverlay(
  terminal: ExactPatchRef,
  store: SparsePatchStore,
  prefixes: readonly (VariantPrefixReading | undefined)[],
  availableBases?: readonly BaseRef[],
  aliases?: NotebookAliasInput,
): Promise<VariantPrefixReading & { overlay: NotebookOverlay }> {
  const [own, ...longer] = prefixes;
  if (!own) return invalid("missing the Notebook's own base set");
  const original = { bases: storedBases(await readBaseResolutionState(own.base)) };
  for (const prefix of longer.toReversed()) {
    if (!prefix) continue;
    const reading = await tryVariantPrefixOverlay(terminal, store, original, prefix, availableBases, aliases);
    if (reading) return reading;
  }
  const bases = availableBases ?? (await readSparseManifest(store, terminal)).bases;
  return {
    ...own,
    overlay: await resolvePrefixReading(
      terminal,
      store,
      own,
      bases,
      availableBases !== undefined,
      undefined,
      undefined,
      aliases,
    ),
  };
}

/** Resolve authorized direct bases with their original takes. Withhold the terminal delta
 * unless every direct base is available; its demand still determines the surviving slice. */
export async function resolveAvailableSparsePatchGraph(
  terminal: ExactPatchRef,
  store: SparsePatchStore,
  bases: readonly SparsePatchInput[],
  layers: readonly SparsePatchVariantLayer[] = [],
  options: ReadOptions = {},
) {
  const root = await readSparseManifest(store, terminal);
  const direct = new Map(root.bases.map((ref) => [exactPatchRefKey(ref), ref]));
  const supplied = new Set(bases.map((base) => exactPatchRefKey(base.terminal)));
  if (supplied.size !== bases.length || [...supplied].some((key) => !direct.has(key)))
    invalid("available bases must be distinct direct terminal bases");
  if (layers.some((layer) => !supplied.has(exactPatchRefKey(layer.source.terminal))))
    invalid("variant source must be an available base");
  if (supplied.size === direct.size) {
    const authorized = merge(terminal, bases.map(view)).store;
    const closed: SparsePatchStore = {
      getManifest: (d) => (d === terminal.digest ? Promise.resolve(root) : authorized.getManifest(d)),
      getChunk: async (d, owner) => (await authorized.getChunk(d, owner)) ?? store.getChunk(d, owner),
    };
    return (await resolveSparsePatchWithVariants(terminal, closed, layers, options)).graph;
  }
  const roots: BaseRef[] = [];
  const views: View[] = [];
  for (const base of bases) {
    const layer = layers.find(({ source }) => sameExactPatchRef(source.terminal, base.terminal));
    const take = direct.get(exactPatchRefKey(base.terminal)) ?? invalid("missing available base");
    const read = layer ? (await stack(layer, view(base), options)).latest.read : view(base);
    views.push(read);
    roots.push({ ...take, ...read.terminal });
  }
  // Terminal chunks supply root demand, never authority to fetch a missing base manifest.
  const read = merge(terminal, views);
  return (
    await resolve(
      {
        ...read,
        store: {
          ...read.store,
          getChunk: async (d, owner) => (await read.store.getChunk(d, owner)) ?? store.getChunk(d, owner),
        },
      },
      { ...options, roots, rootDemand: root },
    )
  ).graph;
}
