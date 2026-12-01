import type {
  BaseEntityKind,
  BaseEntityEntry,
  BaseResolutionReader,
  BaseResolutionState,
  StoredBaseEntity,
} from "./base-resolution.js";
import {
  readBaseGraphSnapshot,
  readBasePatchMetadata,
  operationEntity,
  readBaseDirectory,
  readBaseEntity,
  readBaseIndex,
  readBaseLookupDemand,
  readBaseMaskTarget,
  readBaseResolutionState,
  readBaseOpeningViolations,
  readBaseRootExport,
  importsWholeClosure,
} from "./base-resolution.js";
import { metadataSubjectKey, openingConflict, openingForms, validateOpeningProperties } from "./metadata.js";
import type { MetadataSet, NodeId, ExactPatchRef, ResolvedGraph } from "./model.js";
import {
  readSparseManifest,
  resolveSparseOverStandIns,
  sparseTakeDemand,
  UnsupportedStandIns,
  type PreparedBasePath,
  type SparsePatchStore,
} from "./sparse.js";
import type { PatchManifest } from "./merkle.js";
import { unpackPatchContentAsync } from "./merkle.js";
import { validateMaterialDependencies } from "./material.js";
import { PatchCompileError } from "./errors.js";
import { resolveOrdered, staleMask } from "./resolve.js";
import { discoveryTags, validateMetadataProperties } from "./metadata.js";
import {
  contributionKey,
  exactPatchRefKey,
  materialKey,
  sameExactPatchRef,
  type BaseRef,
  type ContributionProvenance,
  type ExactContributionMask,
  type PatchRevision,
  type SemanticOperation,
} from "./model.js";
import { applyTakes } from "./notebook-demand.js";
import type { Export } from "./base-export.js";
import {
  metadataAliasCandidates,
  notebookAliasScope,
  notebookBaseSelection,
  type NotebookAliasInput,
  type NotebookAliases,
  type NotebookAliasScope,
} from "./node-aliases.js";
import { notebookTakeOperands } from "./copy.js";
export type { PreparedBasePath } from "./sparse.js";

type EntityId<K extends BaseEntityKind> = ResolvedGraph[K][number] extends { id: infer I extends string } ? I : string;

/** One entity whose resolved value under the Notebook differs from the stored base set's. */
export type NotebookOverlayChange = {
  [K in BaseEntityKind]: {
    kind: K;
    id: EntityId<K>;
    /** The Notebook's resolved value, or null when the Notebook removes it (directly or by cascade). */
    value: ResolvedGraph[K][number] | null;
    firstContribution?: ContributionProvenance;
    chain?: BaseEntityEntry["chain"];
    propertyChains?: BaseEntityEntry["propertyChains"];
  };
}[BaseEntityKind];

/**
 * A Notebook's graph as its stored base set's resolution plus what its own operations change.
 * changes holds every entity whose resolved value differs from the base set's (it may also hold
 * touched entities whose value is unchanged); every other entity reads as the base set stored it.
 */
export interface NotebookOverlay extends Pick<ResolvedGraph, "terminal" | "patchOrder" | "patchMetadata"> {
  staleMasks: BaseResolutionState["staleMasks"];
  aliases?: NotebookAliases;
  changes: readonly NotebookOverlayChange[];
}

/** Notebook-specific input prepared for a particular set of selected bases. */
export interface PreparedNotebookReplay {
  /** One export per edge where a non-terminal sparse revision adopts a stored revision.
   * The export is already narrowed by the owner's take and demand. */
  readonly paths: readonly PreparedBasePath[];
  /** Additional stored rows whose resolution changes with the mixed replay order. */
  readonly reorderedRows: readonly { readonly kind: BaseEntityKind; readonly id: string }[];
}

/**
 * Replay the Notebook and its partial bases from the sparse store beside touched rows of the
 * whole base set. Prepared exports supply the portion of a whole revision a partial path sees.
 * bases, when given, stand in for the Notebook's own (a variant prefix's replaced sources).
 */
export async function resolveNotebookOverlay(
  terminal: ExactPatchRef,
  store: SparsePatchStore,
  base: BaseResolutionReader,
  prepared?: PreparedNotebookReplay,
  bases?: readonly BaseRef[],
  working?: ExactPatchRef,
  workingManifest?: PatchManifest,
  aliases?: NotebookAliasInput,
): Promise<NotebookOverlay> {
  const state = await readBaseResolutionState(base);
  const manifest = await readSparseManifest(store, terminal);
  const own = await unpackPatchContentAsync(manifest, (d) => store.getChunk(d, terminal.digest));
  const revision = { ...own, ...(bases && { bases }), ref: terminal };
  const replayed = working && { ref: working, manifest, variant: workingManifest };
  return resolveOverlay(revision, store, base, state, prepared, undefined, replayed, notebookAliasScope(aliases));
}

/** An incomplete reading: only the available roots replay, using the Notebook's demand.
 * Pass their original takes, in reading order, and a stored set of just the whole roots. */
export async function resolveWithheldNotebookOverlay(
  terminal: ExactPatchRef,
  store: SparsePatchStore,
  base: BaseResolutionReader,
  availableBases: readonly BaseRef[],
  prepared?: PreparedNotebookReplay,
  working?: ExactPatchRef,
  workingManifest?: PatchManifest,
  aliases?: NotebookAliasInput,
): Promise<NotebookOverlay> {
  const state = await readBaseResolutionState(base);
  const manifest = await readSparseManifest(store, terminal);
  const demand = await sparseTakeDemand(store, terminal, manifest);
  const own = { ref: terminal, bases: availableBases, metadata: manifest.metadata, delta: { operations: [] } };
  const replayed = working && { ref: working, manifest, variant: workingManifest };
  return resolveOverlay(own, store, base, state, prepared, demand, replayed, notebookAliasScope(aliases));
}

/** A working variant replayed in place of its source; variant overrides its authored manifest. */
interface Replayed {
  readonly ref: ExactPatchRef;
  readonly manifest: PatchManifest;
  readonly variant?: PatchManifest;
}
function resolveOverlay(
  own: PatchRevision,
  store: SparsePatchStore,
  base: BaseResolutionReader,
  state: BaseResolutionState,
  prepared?: PreparedNotebookReplay,
  rootDemand?: readonly SemanticOperation[],
  working?: Replayed,
  aliases: NotebookAliasScope = notebookAliasScope(),
) {
  const held = new Set(state.patchOrder.slice(0, -1).map(exactPatchRefKey));
  if (own.bases.some((b) => !held.has(exactPatchRefKey(b))))
    return resolvePartialBases(own, store, base, state, prepared, rootDemand, working, aliases);
  return resolveTouchedEntities(own, base, state, rootDemand, aliases);
}

/**
 * The bases the stored set does not hold are partial: their closures replay sparsely, as
 * resolveSparsePatch replays them, beside each whole revision's touched stored rows. The stored
 * set's lookup demand stands in for whole-side lookups into partial directories.
 */
async function resolvePartialBases(
  own: PatchRevision,
  store: SparsePatchStore,
  reader: BaseResolutionReader,
  state: BaseResolutionState,
  prepared?: PreparedNotebookReplay,
  rootDemand?: readonly SemanticOperation[],
  working?: Replayed,
  aliases: NotebookAliasScope = notebookAliasScope(),
): Promise<NotebookOverlay> {
  const terminal = own.ref;
  const pages = new Map<string, ReturnType<BaseResolutionReader["page"]>>();
  // Later passes re-expand from the same rows.
  const base = {
    ...reader,
    page(index: string) {
      const value = pages.get(index) ?? reader.page(index);
      pages.set(index, value);
      return value;
    },
  };
  const touch = touchedRows(base),
    { rows, row } = touch;
  const whole = new Map<string, PatchRevision>();
  for (const ref of state.patchOrder.slice(0, -1)) {
    const key = exactPatchRefKey(ref),
      metadata = state.patchMetadata[ref.identity];
    const authored = state.patchBases[key];
    if (!metadata || !authored) throw new Error("Missing Notebook overlay source");
    const bases = authored.map((b) => ({ identity: b.identity, digest: b.digest }));
    whole.set(key, { ref, metadata, bases, delta: { operations: [] } });
  }
  const labelsOf = ({ ref, metadata }: Pick<PatchRevision, "ref" | "metadata">) =>
    discoveryTags(metadata.properties).map((label) => "patch:" + ref.identity + ":" + label);
  const baseLabels = new Set([...whole.values()].flatMap(labelsOf));
  const ownLabels = new Set<string>(),
    discoveries = new Map<string, string[]>();
  const preparedOps = prepared?.paths.flatMap((path) =>
    path.revisions.flatMap(({ ref, operations }) =>
      operations.filter((op) => !op.targetOnly).map(({ index, operation }) => ({ ref, index, operation })),
    ),
  );
  // A replayed variant's discovery owns its source's export. A narrowed source stores it; a
  // source importing its whole closure falls back to closure membership.
  const variant = working && (working.variant ?? (await readSparseManifest(store, working.ref)));
  const workingLabels = new Set(working && variant ? labelsOf({ ref: working.ref, metadata: variant.metadata }) : []);
  const [workingSource] = variant?.bases ?? [];
  const narrowed = workingSource && !importsWholeClosure(state.patchBases, workingSource);
  const stored = narrowed ? await readBaseRootExport(base, workingSource) : undefined;
  if (narrowed && !stored) throw new UnsupportedStandIns("missing stored export of the working variant's source");
  const exported =
    stored && new Map(Object.entries(stored).map(([owner, ops]) => [owner, new Set(ops.map(([i]) => i))]));
  const ownsDiscovery = (name: string, source: ContributionProvenance) => {
    if (baseLabels.has(name)) return !!discoveries.get(keyOf(source))?.includes(name);
    if (!exported || !workingLabels.has(name) || !working) return undefined;
    return (
      sameExactPatchRef(source.patch, working.ref) ||
      !!exported.get(exactPatchRefKey(source.patch))?.has(source.operationIndex)
    );
  };
  let first = true;
  const selection = notebookBaseSelection(own.bases, aliases);
  const resolution = await resolveSparseOverStandIns(
    terminal,
    store,
    {
      selection,
      ...(rootDemand && {
        // Stored direct paths already apply their takes via applyTakes below.
        roots: own.bases.map((b) => whole.get(exactPatchRefKey(b))?.ref ?? b),
        rootDemand,
      }),
    },
    {
      revisions: whole,
      paths: prepared?.paths,
      working: working?.ref,
      discoveryOwns: (prepared || working) && ownsDiscovery,
      demand: (lower, upper) => readBaseLookupDemand(base, lower, upper),
      async fill(sparse) {
        if (first) {
          first = false;
          for (const { kind, id } of state.refusals) await row(kind, id, true);
          for (const { kind, id } of prepared?.reorderedRows ?? []) await row(kind, id, true);
          for (const key of state.cycleRegion) await row("materials", key, true);
          await touchAliases(base, touch, aliases, own.delta.operations);
          if (state.takes?.length) {
            const ops = notebookTakeOperands(aliases).demand(rootDemand ?? own.delta.operations);
            await applyTakes(
              base,
              state.takes,
              ops,
              rootDemand
                ? await withheldTakeMasks(ops, selection, row)
                : ops.flatMap((op) => (op.kind === "mask-contribution" ? [op.mask] : [])),
              (kind, id) => row(kind, id, true),
            );
          }
        }
        for (const r of rows.values()) r.own = [];
        const masked = new Set<string>(),
          defineTags: SemanticOperation[] = [];
        for (const { ref, index, operation } of preparedOps ?? []) {
          const [kind, id] = operationEntity(operation);
          const r = await row(kind, id, true);
          if (operation.kind === "define-tag") defineTags.push(operation);
          if (operation.kind === "mask-contribution") {
            if (operation.mask.property === undefined)
              masked.add(contributionKey(operation.mask.source, operation.mask.operationIndex));
          } else r.own.push({ operation, provenance: { patch: ref, operationIndex: index } });
        }
        let scanDiscovery = !rootDemand && labelsOf(own).length > 0;
        for (const revision of sparse) {
          const labels = labelsOf(revision);
          if (working && sameExactPatchRef(revision.ref, working.ref) && labels.length) scanDiscovery = true;
          for (const label of labels) ownLabels.add(label);
          for (const [i, op] of revision.delta.operations.entries()) {
            if (!Object.hasOwn(revision.delta.operations, i)) continue;
            const [kind, id] = operationEntity(op);
            const r = await row(kind, id, true);
            if (op.kind !== "mask-contribution") {
              if (op.kind === "define-tag") defineTags.push(op);
              r.own.push({ operation: op, provenance: { patch: revision.ref, operationIndex: i } });
              continue;
            }
            const { mask } = op;
            if (mask.property === undefined) masked.add(contributionKey(mask.source, mask.operationIndex));
            // A stand-in holds only touched rows' operations; one the set never had is not a hole.
            if (
              whole.has(exactPatchRefKey(mask.source)) &&
              Number.isInteger(mask.operationIndex) &&
              mask.operationIndex >= 0 &&
              !(await readBaseMaskTarget(base, mask.source, mask.operationIndex))
            )
              staleMask(revision.ref, mask, "the source operation does not exist");
          }
        }
        // Discovery on the Notebook or a replayed whole-source variant may name members
        // from the stored set, beyond the rows that their operations touch.
        await expandTouched(
          base,
          touch,
          masked,
          defineTags,
          ownLabels,
          baseLabels,
          discoveries,
          (rootDemand || prepared || working) && { scanDiscovery, whole },
        );
        const operations = new Map<string, SemanticOperation[]>(),
          masks: ExactContributionMask[] = [];
        for (const r of rows.values()) {
          masks.push(...r.masks);
          for (const { provenance, operation } of r.contributions) {
            const key = exactPatchRefKey(provenance.patch);
            if (!whole.has(key)) continue;
            let ops = operations.get(key);
            if (!ops) operations.set(key, (ops = []));
            ops[provenance.operationIndex] = operation;
          }
        }
        return { operations, masks };
      },
    },
    working &&
      new Map([
        [exactPatchRefKey(terminal), { ...working.manifest, bases: own.bases }],
        ...(working.variant ? [[exactPatchRefKey(working.ref), working.variant] as const] : []),
      ]),
  );
  const { graph, aliases: appliedAliases } = resolution;
  const changes = emitChanges(touch, graph, ownLabels, baseLabels, appliedAliases);
  return {
    terminal,
    patchOrder: graph.patchOrder,
    patchMetadata: graph.patchMetadata,
    staleMasks: [...state.staleMasks, ...resolution.staleMasks],
    aliases: appliedAliases,
    changes,
  };
}

async function resolveTouchedEntities(
  own: PatchRevision,
  base: BaseResolutionReader,
  state: BaseResolutionState,
  rootDemand?: readonly SemanticOperation[],
  aliases: NotebookAliasScope = notebookAliasScope(),
): Promise<NotebookOverlay> {
  const terminal = own.ref;
  const selected = new Map(own.bases.map((b) => [b.identity, b]));
  const baseOrder = state.patchOrder.slice(0, -1);
  const repeated = baseOrder.find((p) => p.identity === terminal.identity);
  if (!rootDemand && repeated)
    throw sameExactPatchRef(repeated, terminal)
      ? new PatchCompileError(
          "dependency-cycle",
          "Patch dependency cycle reaches " + terminal.identity + "@" + terminal.digest,
        )
      : new PatchCompileError(
          "incompatible-revision",
          "Patch " + terminal.identity + " resolves to both " + terminal.digest + " and " + repeated.digest,
        );
  const operands = notebookTakeOperands(aliases);
  const operations = own.delta.operations;
  if (!rootDemand) validateMetadataProperties(own.metadata.properties);
  for (const op of operations)
    if (op.kind === "add-metadata-set") validateMetadataProperties(op.metadataSet.properties);

  const patchOrder = rootDemand ? baseOrder : [...baseOrder, terminal];
  const patchMetadata = { ...state.patchMetadata };
  delete patchMetadata[state.terminal.identity];
  if (!rootDemand) patchMetadata[terminal.identity] = own.metadata;
  const touch = touchedRows(base),
    { rows, changed, row } = touch;
  // Inspection continued past each base refusal. Replay those rows alongside the delta
  // so the same resolution checks see every surviving conflict and every repaired value.
  for (const { kind, id } of state.refusals) await row(kind, id, true);
  for (const key of state.cycleRegion) await row("materials", key, true);
  const metadataAliases = metadataAliasCandidates(aliases, operations);
  await touchAliases(base, touch, aliases, operations);
  const masks: ExactContributionMask[] = [],
    staleMasks = [...state.staleMasks];
  const resolveMetadataMasks: ((aliases: NotebookAliases) => void)[] = [];
  for (const [i, op] of operations.entries()) {
    const [kind, id] = operationEntity(op.kind === "mask-contribution" ? { ...op, mask: operands.mask(op.mask) } : op);
    const r = await row(kind, id);
    if (op.kind !== "mask-contribution") {
      // Full replay checks authored dependency lists during collection, interleaved with mask checks.
      if (op.kind === "add-material" || op.kind === "edit-material") validateMaterialDependencies(op.material);
      changed.add(r);
      r.own.push({ operation: op, provenance: { patch: terminal, operationIndex: i } });
      continue;
    }
    let mask = op.mask;
    const replacement = selected.get(mask.source.identity);
    const qualified =
      mask.entity.kind === "metadata-set"
        ? [...metadataAliases].filter(([, relative]) => relative === id).map(([name]) => name)
        : [];
    if (replacement && !sameExactPatchRef(replacement, mask.source)) {
      if (qualified.length) {
        const alternate = await Promise.all(
          qualified.map(async (name) => [name, await row("metadataSets", name, true)] as const),
        );
        changed.add(r);
        resolveMetadataMasks.push(({ metadataSets }) => {
          const target = [r, ...alternate.flatMap(([name, alt]) => (metadataSets.get(name) === id ? [alt] : []))]
            .flatMap((candidate) => replacementTarget(candidate, mask, replacement) ?? [])
            .sort((a, b) => a.provenance.operationIndex - b.provenance.operationIndex)[0];
          if (target) masks.push({ ...mask, source: replacement, operationIndex: target.provenance.operationIndex });
          else staleMasks.push(mask);
        });
        continue;
      }
      const target = replacementTarget(r, mask, replacement);
      if (!target) {
        staleMasks.push(mask);
        continue;
      }
      mask = { ...mask, source: target.provenance.patch, operationIndex: target.provenance.operationIndex };
    } else {
      if (!baseOrder.some((p) => sameExactPatchRef(p, mask.source)))
        staleMask(terminal, mask, "the exact source is not available earlier in scope");
      if (!Number.isInteger(mask.operationIndex) || mask.operationIndex < 0)
        staleMask(terminal, mask, "the operation index is invalid");
      const locator = await readBaseMaskTarget(base, mask.source, mask.operationIndex);
      if (!locator) staleMask(terminal, mask, "the source operation does not exist");
      const name = locator !== "other" && locator[0] === "metadataSets" && qualified.find((id) => id === locator[1]);
      if (name) {
        const target = (await row("metadataSets", name, true)).targets.find(
          (t) => keyOf(t.provenance) === contributionKey(mask.source, mask.operationIndex),
        );
        resolveMetadataMasks.push(({ metadataSets }) => {
          if (metadataSets.get(name) !== id)
            staleMask(terminal, mask, "the source operation contributes to a different entity");
          if (mask.property !== undefined && !target?.properties?.includes(mask.property))
            staleMask(terminal, mask, "the source operation does not contribute that metadata property");
          masks.push(mask);
        });
        continue;
      }
      if (locator === "other" || locator[0] !== kind || locator[1] !== id)
        staleMask(terminal, mask, "the source operation contributes to a different entity");
      const target = r.targets.find((t) => keyOf(t.provenance) === contributionKey(mask.source, mask.operationIndex));
      if (mask.property !== undefined && !target?.properties?.includes(mask.property))
        staleMask(terminal, mask, "the source operation does not contribute that metadata property");
    }
    changed.add(r);
    masks.push(mask);
  }
  if (state.takes?.length) {
    const pages = new Map<string, ReturnType<BaseResolutionReader["page"]>>();
    const reader = {
      ...base,
      page(index: string) {
        const value = pages.get(index) ?? base.page(index);
        pages.set(index, value);
        return value;
      },
    };
    const demand = operands.demand(rootDemand ?? operations);
    await applyTakes(
      reader,
      state.takes,
      demand,
      rootDemand ? await withheldTakeMasks(demand, selected, row) : masks.map(operands.mask),
      (kind, id) => row(kind, id, true),
    );
    const rank = new Map(patchOrder.map((p, i) => [p.identity, i]));
    for (const r of changed)
      r.contributions.sort(
        ({ provenance: a }, { provenance: b }) =>
          (rank.get(a.patch.identity) ?? 0) - (rank.get(b.patch.identity) ?? 0) || a.operationIndex - b.operationIndex,
      );
  }
  const masked = new Set(
    masks.filter((m) => m.property === undefined).map((m) => contributionKey(m.source, m.operationIndex)),
  );
  const labelsOf = (ref: ExactPatchRef) =>
    discoveryTags(required(patchMetadata[ref.identity]).properties).map(
      (label) => "patch:" + ref.identity + ":" + label,
    );
  const ownLabels = new Set(rootDemand ? [] : labelsOf(terminal)),
    baseLabels = new Set(baseOrder.flatMap(labelsOf));
  const discoveries = new Map<string, string[]>();
  await expandTouched(base, touch, masked, operations, ownLabels, baseLabels, discoveries);

  // Replay just the selected operations, in authored order. Metadata attachment inheritance
  // also needs the original subjects and the subjects each author's own path exported.
  function required<T>(value: T | undefined): T {
    if (value === undefined) throw new Error("Missing Notebook overlay source");
    return value;
  }
  const revisions = patchOrder.map((ref) => ({
    ref,
    bases: [],
    metadata: required(patchMetadata[ref.identity]),
    delta: { operations: new Array<SemanticOperation>() },
  }));
  const owners = new Map(revisions.map((r) => [exactPatchRefKey(r.ref), r]));
  const path: Export = new Map(),
    scopes = new Map<string, Export>();
  function put(scope: Export, owner: PatchRevision, index: number, op: SemanticOperation) {
    let ops = scope.get(owner);
    if (!ops) scope.set(owner, (ops = new Map()));
    ops.set(index, op);
  }
  for (const r of rows.values()) {
    masks.push(...r.masks);
    const projected = new Map<string, SemanticOperation>();
    for (const c of candidates(r)) {
      const { patch, operationIndex: i } = c.provenance,
        op = c.operation,
        key = exactPatchRefKey(patch);
      const owner = required(owners.get(key));
      const authored =
        op.kind === "add-metadata-set" && r.targets.find((t) => keyOf(t.provenance) === keyOf(c.provenance))?.subjects;
      owner.delta.operations[i] = authored ? { ...op, metadataSet: { ...op.metadataSet, subjects: authored } } : op;
      put(path, owner, i, op);
      projected.set(keyOf(c.provenance), op);
      for (const [prior, subjects] of c.inheritedSubjects ?? []) {
        const p = projected.get(keyOf(prior));
        if (p?.kind !== "add-metadata-set") continue;
        let scope = scopes.get(key);
        if (!scope) scopes.set(key, (scope = new Map()));
        put(scope, required(owners.get(exactPatchRefKey(prior.patch))), prior.operationIndex, {
          ...p,
          metadataSet: { ...p.metadataSet, subjects },
        });
      }
    }
  }
  if (!rootDemand) scopes.set(exactPatchRefKey(terminal), path);
  const { graph, aliases: appliedAliases } = resolveOrdered(
    terminal,
    { revisions, closure: new Map() },
    undefined,
    undefined,
    undefined,
    path,
    scopes,
    aliases,
    undefined,
    undefined,
    {
      masks(names) {
        for (const resolve of resolveMetadataMasks) resolve(names);
        return masks;
      },
      discoveryOwns(name, source) {
        return ownLabels.has(name) || !!discoveries.get(keyOf(source))?.includes(name);
      },
    },
  );
  const changes = emitChanges(touch, graph, ownLabels, baseLabels, appliedAliases);
  return { terminal, patchOrder, patchMetadata, staleMasks, changes, aliases: appliedAliases };
}

type Row = TouchedRow & { stored?: StoredBaseEntity };
interface TouchedRows {
  readonly rows: Map<string, Row>;
  readonly changed: Set<Row>;
  readonly row: (kind: BaseEntityKind, id: string, touch?: boolean) => Promise<Row>;
}
function replacementTarget(row: Row, mask: ExactContributionMask, replacement: ExactPatchRef) {
  return row.targets.find(
    (t) =>
      sameExactPatchRef(t.provenance.patch, replacement) &&
      (mask.property === undefined || t.properties?.includes(mask.property)),
  );
}

// A withheld mask changes take traversal, but it is neither validated nor replayed.
async function withheldTakeMasks(
  demand: readonly SemanticOperation[],
  selection: ReadonlyMap<ExactPatchRef["identity"], ExactPatchRef>,
  row: TouchedRows["row"],
) {
  const masks: ExactContributionMask[] = [];
  for (const op of demand) {
    if (op.kind !== "mask-contribution" || op.mask.entity.kind !== "edge") continue;
    const mask = op.mask;
    const replacement = selection.get(mask.source.identity);
    if (!replacement || sameExactPatchRef(replacement, mask.source)) masks.push(mask);
    else {
      const target = replacementTarget(await row("edges", mask.entity.id), mask, replacement);
      if (target) masks.push({ ...mask, source: replacement, operationIndex: target.provenance.operationIndex });
    }
  }
  return masks;
}

const keyOf = (p: ContributionProvenance) => contributionKey(p.patch, p.operationIndex);
const candidates = (r: Row) => [...r.contributions, ...r.own];
function touchedRows(base: BaseResolutionReader): TouchedRows {
  const rows = new Map<string, Row>(),
    changed = new Set<Row>();
  async function row(kind: BaseEntityKind, id: string, touch = false) {
    const key = kind + "\0" + id;
    let r = rows.get(key);
    if (!r) {
      const stored = await readBaseEntity(base, kind, id);
      rows.set(key, (r = { ...(stored ?? { kind, id, targets: [], masks: [], contributions: [] }), stored, own: [] }));
    }
    if (touch) changed.add(r);
    return r;
  }
  return { rows, changed, row };
}

/** Read every stored row a change to the touched rows can affect, touching those it may change. */
async function touchAliases(
  base: BaseResolutionReader,
  { row }: TouchedRows,
  aliases: NotebookAliasScope,
  own: readonly SemanticOperation[],
) {
  for (const [qualified, relative] of aliases.nodes) {
    await row("nodes", qualified, true);
    await row("nodes", relative, true);
    for (const id of await readBaseIndex(base, "edgesByEndpoint", qualified)) await row("edges", id, true);
    for (const id of await readBaseIndex(base, "materialsByAbout", qualified)) await row("materials", id, true);
    for (const id of await readBaseIndex(base, "setsBySubject", "node\0" + qualified))
      await row("metadataSets", id, true);
  }
  for (const [qualified, relative] of aliases.edges) {
    await row("edges", qualified, true);
    await row("edges", relative, true);
    for (const id of await readBaseIndex(base, "setsBySubject", "edge\0" + qualified))
      await row("metadataSets", id, true);
  }
  for (const [qualified, relative] of metadataAliasCandidates(aliases, own)) {
    await row("metadataSets", qualified, true);
    await row("metadataSets", relative, true);
  }
}

async function expandTouched(
  base: BaseResolutionReader,
  { rows, changed, row }: TouchedRows,
  masked: ReadonlySet<string>,
  operations: readonly SemanticOperation[],
  ownLabels: ReadonlySet<string>,
  baseLabels: ReadonlySet<string>,
  discoveries: Map<string, string[]>,
  prepared?: { scanDiscovery: boolean; whole: ReadonlyMap<string, PatchRevision> },
) {
  const memberKinds = ["nodes", "edges", "metadataSets"] as const;
  const active = (r: Row) => {
    const hidden = new Set(
      r.masks.filter((m) => m.property === undefined).map((m) => contributionKey(m.source, m.operationIndex)),
    );
    return candidates(r).filter((c) => !hidden.has(keyOf(c.provenance)) && !masked.has(keyOf(c.provenance)));
  };
  // Expand backwards only across a change in presence. For validity and cascades in the
  // forward direction read each subject and endpoint, without expanding its other dependents.
  for (const r of changed)
    if (r.kind === "nodes" && !!r.value !== !!active(r).length) {
      for (const id of await readBaseIndex(base, "edgesByEndpoint", r.id)) await row("edges", id, true);
      for (const id of await readBaseIndex(base, "materialsByAbout", r.id)) await row("materials", id, true);
      for (const id of await readBaseIndex(base, "setsBySubject", "node\0" + r.id)) await row("metadataSets", id, true);
    }
  for (const r of changed)
    if (r.kind === "edges") {
      const first = active(r)[0]?.operation;
      let present = first?.kind === "add-edge";
      if (first?.kind === "add-edge")
        for (const id of [first.edge.from, first.edge.to]) {
          const n = await row("nodes", id);
          if (candidates(n).length && !active(n).length) present = false;
        }
      if (!!r.value !== present)
        for (const id of await readBaseIndex(base, "setsBySubject", "edge\0" + r.id))
          await row("metadataSets", id, true);
    }
  for (const r of changed) {
    if (r.kind === "materials" || r.kind === "tags") continue;
    for (const name of await readBaseIndex(base, "tagsBySubject", r.kind + "\0" + r.id)) await row("tags", name, true);
    if (baseLabels.size) {
      const fromPrepared = prepared
        ? r.own.filter(({ provenance }) => prepared.whole.has(exactPatchRefKey(provenance.patch)))
        : [];
      for (const { provenance } of [...r.contributions, ...(r.stored?.contributions ?? []), ...fromPrepared]) {
        const key = keyOf(provenance),
          names = discoveries.get(key) ?? (await readBaseIndex(base, "discoveryByContribution", key));
        discoveries.set(key, names);
        for (const name of names) await row("tags", name, true);
      }
    }
  }
  for (const op of operations)
    if (op.kind === "define-tag") for (const kind of memberKinds) for (const id of op.tag[kind]) await row(kind, id);
  for (const name of ownLabels) await row("tags", name, true);
  if (ownLabels.size && (prepared?.scanDiscovery ?? true)) {
    // Discovery labels are concrete GraphTags: the terminal owns every surviving member.
    for (let i = 0; i < base.summary.directories; i++)
      for (const [kind, id] of await readBaseDirectory(base, i))
        if (kind !== "tags" && kind !== "materials") await row(kind, id);
  }
  // Follow old as well as new outgoing edges: removing the last dependent can drop
  // a whole orphan chain. An orphan may also be kept by another, unchanged dependent.
  // The Set iterator visits each newly reached Material once, including hidden cycles.
  for (const r of rows.values()) {
    let mayBeOrphan = false;
    for (const { operation: op } of candidates(r)) {
      if (op.kind === "add-metadata-set")
        for (const s of op.metadataSet.subjects) {
          if (s.kind === "tag") await row("tags", s.name);
          else await row(s.kind === "node" ? "nodes" : "edges", s.id);
        }
      if (op.kind === "add-material" || op.kind === "edit-material") {
        for (const ref of op.material.dependsOn ?? []) await row("materials", materialKey(ref), true);
        if (Array.isArray(op.material.about)) {
          let allRemoved = op.material.about.length > 0;
          for (const id of op.material.about) {
            const n = await row("nodes", id);
            if (!candidates(n).length || active(n).length) allRemoved = false;
          }
          mayBeOrphan ||= allRemoved;
        }
      }
    }
    if (mayBeOrphan)
      for (const id of await readBaseIndex(base, "materialsByDependency", r.id)) await row("materials", id, true);
  }
  for (const r of rows.values())
    if (r.kind === "edges")
      for (const { operation: op } of candidates(r))
        if (op.kind === "add-edge") {
          await row("nodes", op.edge.from);
          await row("nodes", op.edge.to);
        }
}

function emitChanges(
  { rows, changed }: TouchedRows,
  graph: ResolvedGraph,
  ownLabels: ReadonlySet<string>,
  baseLabels: ReadonlySet<string>,
  aliases?: NotebookAliases,
) {
  const changes: NotebookOverlayChange[] = [];
  const emitted = new Set<Row>();
  const properties = new Map(graph.provenance.metadataProperties);
  const rank = new Map(graph.patchOrder.map((p, i) => [exactPatchRefKey(p), i]));
  const order = (p: ContributionProvenance) => (rank.get(exactPatchRefKey(p.patch)) ?? 0) * 2 ** 32 + p.operationIndex;
  const aliasedSources = new Map<string, Row[]>();
  for (const kind of ["nodes", "edges", "metadataSets"] as const)
    for (const [qualified, relative] of aliases?.[kind] ?? []) {
      const source = rows.get(kind + "\0" + qualified);
      const key = kind + "\0" + relative;
      if (source) aliasedSources.set(key, [...(aliasedSources.get(key) ?? []), source]);
    }
  function resolved<K extends BaseEntityKind, I extends string, V>(
    kind: K,
    values: readonly V[],
    identify: (v: V) => I,
    chains: ReadonlyMap<I, BaseEntityEntry["chain"]>,
  ) {
    return values.flatMap((value) => {
      const id = identify(value),
        r = rows.get(kind + "\0" + id);
      if (!r || !changed.has(r)) return [];
      emitted.add(r);
      // A relative row inherits the insertion order of its first contribution, masked or not.
      const sources = aliasedSources.get(kind + "\0" + id) ?? [];
      const firstContribution = [r, ...sources]
        .flatMap(candidates)
        .reduce<ContributionProvenance | undefined>(
          (a, { provenance: p }) => (!a || order(p) < order(a) ? p : a),
          undefined,
        );
      return [{ kind, id, value, firstContribution, chain: chains.get(id) }];
    });
  }
  changes.push(
    ...resolved("nodes", graph.nodes, (v) => v.id, new Map(graph.provenance.nodes)),
    ...resolved("edges", graph.edges, (v) => v.id, new Map(graph.provenance.edges)),
    ...resolved("materials", graph.materials, materialKey, new Map(graph.provenance.materials)),
    ...resolved("metadataSets", graph.metadataSets, (v) => v.id, new Map(graph.provenance.metadataSets)).map((c) => ({
      ...c,
      propertyChains: properties.get(c.id),
    })),
  );
  for (const tag of graph.tags) {
    const r = rows.get("tags\0" + tag.name);
    if (!r || !changed.has(r)) continue;
    emitted.add(r);
    const prior = r.stored?.kind === "tags" ? r.stored.value : undefined;
    function members<I extends string>(kind: BaseEntityKind, previous: readonly I[], replayed: readonly I[]) {
      // Replay covers the touched members; the stored tag still owns the others.
      const kept = previous.filter((id) => {
        const member = rows.get(kind + "\0" + id);
        return !member || !changed.has(member);
      });
      return [...new Set([...kept, ...replayed])].sort(
        baseLabels.has(tag.name) ? (a, b) => a.localeCompare(b) : undefined,
      );
    }
    const value =
      prior && !ownLabels.has(tag.name)
        ? {
            ...tag,
            nodes: members("nodes", prior.nodes, tag.nodes),
            edges: members("edges", prior.edges, tag.edges),
            metadataSets: members("metadataSets", prior.metadataSets, tag.metadataSets),
          }
        : tag;
    changes.push({ kind: "tags", id: tag.name, value });
  }
  for (const r of changed) if (!emitted.has(r) && r.stored?.value) changes.push(removal(r.stored));
  return changes;
}

function removal({ kind, id }: StoredBaseEntity): NotebookOverlayChange {
  const value = null;
  switch (kind) {
    case "nodes":
      return { kind, id, value };
    case "edges":
      return { kind, id, value };
    case "metadataSets":
      return { kind, id, value };
    default:
      return { kind, id, value };
  }
}
type TouchedRow = BaseEntityEntry & { own: BaseEntityEntry["contributions"] };
function entityKey(value: ResolvedGraph[BaseEntityKind][number]) {
  return "playground" in value ? materialKey(value) : "name" in value ? value.name : value.id;
}
/** The Notebook's whole ResolvedGraph: every stored base page with the overlay applied. */
export async function readOverlaidGraph(base: BaseResolutionReader, overlay: NotebookOverlay): Promise<ResolvedGraph> {
  const { patchOrder, terminal } = overlay;
  const { graph, firsts } = await readBaseGraphSnapshot(base);
  const maskedFirsts = new Map(firsts);
  const properties = new Map(graph.provenance.metadataProperties);
  const rows = new Map<string, NotebookOverlayChange>();
  function load<V>(
    values: readonly V[],
    row: (v: V) => NotebookOverlayChange,
    chains: ReadonlyMap<string, BaseEntityEntry["chain"]>,
  ) {
    for (const value of values) {
      const r = row(value),
        key = r.kind + "\0" + r.id,
        chain = chains.get(r.id);
      rows.set(key, { ...r, chain, firstContribution: maskedFirsts.get(key) ?? chain?.[0] });
    }
  }
  load(graph.nodes, (value) => ({ kind: "nodes", id: value.id, value }), new Map(graph.provenance.nodes));
  load(graph.edges, (value) => ({ kind: "edges", id: value.id, value }), new Map(graph.provenance.edges));
  load(
    graph.materials,
    (value) => ({ kind: "materials", id: materialKey(value), value }),
    new Map(graph.provenance.materials),
  );
  load(
    graph.metadataSets,
    (value) => ({ kind: "metadataSets", id: value.id, value, propertyChains: properties.get(value.id) }),
    new Map(graph.provenance.metadataSets),
  );
  for (const tag of graph.tags) rows.set("tags\0" + tag.name, { kind: "tags", id: tag.name, value: tag });
  for (const c of overlay.changes) rows.set(c.kind + "\0" + c.id, c);
  const ranks = new Map(patchOrder.map((p, i) => [exactPatchRefKey(p), i]));
  const ordered = [...rows.values()]
    .filter((r) => r.value)
    .sort((a, b) => {
      const x = a.firstContribution,
        y = b.firstContribution;
      return x && y
        ? (ranks.get(exactPatchRefKey(x.patch)) ?? 0) - (ranks.get(exactPatchRefKey(y.patch)) ?? 0) ||
            x.operationIndex - y.operationIndex
        : Number(!x) - Number(!y);
    });
  function values<V extends ResolvedGraph[BaseEntityKind][number]>(rows: { value?: V | null }[]) {
    return rows.flatMap((r) => (r.value ? [r.value] : [])).sort((a, b) => entityKey(a).localeCompare(entityKey(b)));
  }
  function chains<I extends string>(rows: { id: I; chain?: BaseEntityEntry["chain"] }[]) {
    return rows.flatMap((r) => (r.chain ? [[r.id, r.chain] as const] : []));
  }
  const nodes = ordered.filter((r) => r.kind === "nodes"),
    edges = ordered.filter((r) => r.kind === "edges"),
    materials = ordered.filter((r) => r.kind === "materials"),
    metadataSets = ordered.filter((r) => r.kind === "metadataSets"),
    tags = ordered.filter((r) => r.kind === "tags");
  return {
    terminal,
    patchOrder,
    patchMetadata: await readBasePatchMetadata(base, overlay),
    nodes: values(nodes),
    edges: values(edges),
    metadataSets: values(metadataSets),
    materials: values(materials),
    tags: values(tags),
    unavailablePlaygrounds: [],
    provenance: {
      nodes: chains(nodes),
      edges: chains(edges),
      materials: chains(materials.sort((a, b) => a.id.localeCompare(b.id))),
      metadataSets: chains(metadataSets),
      metadataProperties: metadataSets.flatMap((r) => (r.propertyChains ? [[r.id, r.propertyChains] as const] : [])),
    },
  };
}

/**
 * validateAuthoredOpenings over the overlaid graph, reading only the targets the overlay can affect
 * and the opening violations the base set's resolution records. Refuses exactly when
 * validateAuthoredOpenings refuses the whole graph, with its error code (and its message when one
 * violation remains). A set on a tag reads every member of that tag, so one on a discovery tag scans
 * the Notebook's closure.
 */
export async function validateOverlayOpenings(base: BaseResolutionReader, overlay: NotebookOverlay): Promise<void> {
  const sets = new Map<string, MetadataSet | null>();
  const changedTags = new Map<string, ReadonlySet<NodeId>>();
  const expandTags = new Set<string>();
  const extraTags = new Map<NodeId, string[]>();
  const extraForms = new Map<string, number>();
  const checkSets = new Set<string>(),
    checkSubjects = new Set<string>(),
    checkNodes = new Set<NodeId>();
  const removedNodes = new Set<NodeId>();
  for (const [kind, id] of await readBaseOpeningViolations(base)) {
    if (kind === "set") checkSets.add(id);
    else if (kind === "subject") checkSubjects.add(id);
    else checkNodes.add(id);
  }

  for (const change of overlay.changes) {
    if (change.kind === "nodes") {
      if (change.value) checkNodes.add(change.id);
      else removedNodes.add(change.id);
    } else if (change.kind === "tags") {
      const members = new Set(change.value?.nodes);
      changedTags.set(change.id, members);
      if (!members.size) continue;
      const previous = new Set((await readBaseEntity(base, "tags", change.id))?.value?.nodes);
      for (const id of members) {
        if (previous.has(id)) continue;
        checkNodes.add(id);
        const names = extraTags.get(id) ?? [];
        names.push(change.id);
        extraTags.set(id, names);
      }
    } else if (change.kind === "metadataSets") {
      const set = change.value;
      sets.set(change.id, set);
      if (!set) continue;
      checkSets.add(set.id);
      const forms = openingForms(set);
      if (!forms) continue;
      const previous = (await readBaseEntity(base, "metadataSets", change.id))?.value;
      const oldSubjects = new Set(previous?.subjects.map(metadataSubjectKey));
      for (const subject of set.subjects) {
        const key = metadataSubjectKey(subject);
        extraForms.set(key, (extraForms.get(key) ?? 0) | forms);
        // Removing a form cannot introduce a conflict. Repairs are checked via the base violations.
        if (previous && oldSubjects.has(key) && (forms & ~openingForms(previous)) === 0) continue;
        checkSubjects.add(key);
        if (subject.kind === "node") checkNodes.add(subject.id);
        else if (subject.kind === "tag") expandTags.add(subject.name);
      }
    }
  }

  async function readSet(id: string) {
    if (!sets.has(id)) sets.set(id, (await readBaseEntity(base, "metadataSets", id))?.value ?? null);
    return sets.get(id);
  }
  for (const id of checkSets) {
    const set = await readSet(id);
    if (set) validateOpeningProperties(set.properties);
  }
  const subjectForms = new Map<string, number>();
  async function formsFor(key: string) {
    const cached = subjectForms.get(key);
    if (cached !== undefined) return cached;
    let forms = extraForms.get(key) ?? 0;
    for (const id of await readBaseIndex(base, "setsBySubject", key)) {
      const set = await readSet(id);
      if (set?.subjects.some((s) => metadataSubjectKey(s) === key)) forms |= openingForms(set);
    }
    subjectForms.set(key, forms);
    return forms;
  }
  for (const key of checkSubjects) {
    if ((await formsFor(key)) === 3) throw openingConflict("subject", key);
  }
  for (const name of expandTags) {
    const members = changedTags.get(name) ?? (await readBaseEntity(base, "tags", name))?.value?.nodes ?? [];
    for (const id of members) checkNodes.add(id);
  }
  const addedNodes = new Set(overlay.changes.flatMap((c) => (c.kind === "nodes" && c.value ? [c.id] : [])));
  for (const id of checkNodes) {
    if (removedNodes.has(id) || (!addedNodes.has(id) && !(await readBaseEntity(base, "nodes", id))?.value)) continue;
    let forms = await formsFor(metadataSubjectKey({ kind: "node", id }));
    const tags = await readBaseIndex(base, "resolvedTagsByNode", id);
    for (const name of [...tags, ...(extraTags.get(id) ?? [])]) {
      if (changedTags.get(name)?.has(id) === false) continue;
      forms |= await formsFor(metadataSubjectKey({ kind: "tag", name }));
    }
    if (forms === 3) throw openingConflict("node", id);
  }
}
