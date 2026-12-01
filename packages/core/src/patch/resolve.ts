import { satisfiesVersionRange } from "../version_range.js";
import { maskSensitiveQuery, takeBase } from "./select.js";
import { notebookTakeOperands, relocateOperation } from "./copy.js";
import { relocateMissionSuggestions } from "./missions.js";
import {
  NO_NOTEBOOK_ALIASES,
  metadataAliasCandidates,
  notebookBaseSelection,
  relativeNodeId,
  type NotebookAliases,
  type NotebookAliasInput,
  type NotebookAliasScope,
  type PatchSelection,
} from "./node-aliases.js";
import { joinExport, narrowExport, type Export } from "./base-export.js";
import { canonicalJson } from "../digest.js";
import { candidateRevision } from "./release.js";
import {
  canonicalMaterial,
  materialBodyError,
  reachableMaterials,
  requireAcyclicMaterialDependencies,
  validateMaterialDependencies,
} from "./material.js";
import { discoveryTags, metadataSubjectKey, sameMetadataSubjects, validateMetadataProperties } from "./metadata.js";
import { EdgeEndpointConflict, PatchCompileError, StaleMaskTargetError } from "./errors.js";
import type {
  BaseRef,
  ClosedPatchBundle,
  ContributionProvenance,
  ProvenanceEntries,
  EdgeId,
  ExactContributionMask,
  ExactPatchRef,
  MetadataSet,
  MetadataSetId,
  Material,
  NodeId,
  PatchId,
  PatchMetadata,
  PatchRevision,
  ResolvedGraph,
  StructureEdge,
  StructureNode,
  GraphTag,
  TaggedSet,
  SemanticOperation,
} from "./model.js";
import { contributionKey, exactPatchRefKey, maskedPropertyKey, materialKey, sameExactPatchRef } from "./model.js";

function sorted<T extends { id: string }>(values: Iterable<T>): T[] {
  return [...values].sort((left, right) => left.id.localeCompare(right.id));
}

function exactRelease(ref: ExactPatchRef): string {
  return ref.digest;
}

export function orderRevisions(
  bundle: ClosedPatchBundle,
  roots: readonly ExactPatchRef[] = [bundle.terminal],
  selection?: ReadonlyMap<PatchId, ExactPatchRef>,
): {
  readonly revisions: PatchRevision[];
  readonly closure: ReadonlyMap<string, ReadonlySet<string>>;
} {
  const revisions = new Map<string, PatchRevision>();
  for (const revision of bundle.revisions) {
    const key = exactPatchRefKey(revision.ref);
    if (revisions.has(key))
      throw new PatchCompileError(
        "invalid-bundle",
        `closed Patch bundle repeats exact revision ${revision.ref.identity}@${exactRelease(revision.ref)}`,
      );
    revisions.set(key, revision);
  }
  const terminals = roots.map((ref) => {
    const revision = revisions.get(exactPatchRefKey(ref));
    if (!revision) throw new PatchCompileError("invalid-bundle", "terminal Patch revision is missing");
    return revision;
  });

  // A supplied bundle may retain the authored closure alongside its replacement.
  const substitutedClosure = new Set<string>();
  const retainAuthoredClosure = (ref: ExactPatchRef): void => {
    const key = exactPatchRefKey(ref);
    if (substitutedClosure.has(key)) return;
    substitutedClosure.add(key);
    revisions.get(key)?.bases.forEach(retainAuthoredClosure);
  };
  const selectedByIdentity = new Map<PatchId, ExactPatchRef>();
  const active = new Set<string>();
  const applied = new Set<string>();
  const ordered: PatchRevision[] = [];
  const closure = new Map<string, ReadonlySet<string>>();
  const visit = (revision: PatchRevision): void => {
    const key = exactPatchRefKey(revision.ref);
    if (active.has(key))
      throw new PatchCompileError(
        "dependency-cycle",
        `Patch dependency cycle reaches ${revision.ref.identity}@${exactRelease(revision.ref)}`,
      );
    const selected = selectedByIdentity.get(revision.ref.identity);
    if (selected !== undefined && !sameExactPatchRef(selected, revision.ref))
      throw new PatchCompileError(
        "incompatible-revision",
        `Patch ${revision.ref.identity} resolves to both ${exactRelease(selected)} and ${exactRelease(revision.ref)}`,
      );
    if (applied.has(key)) return;

    selectedByIdentity.set(revision.ref.identity, revision.ref);
    active.add(key);
    const dependencyClosure = new Set<string>();
    for (const base of revision.bases) {
      const selectedBase = selection?.get(base.identity) ?? base;
      if (!sameExactPatchRef(base, selectedBase)) retainAuthoredClosure(base);
      const dependencyKey = exactPatchRefKey(selectedBase);
      const dependency = revisions.get(dependencyKey);
      if (dependency === undefined)
        throw new PatchCompileError(
          "unresolvable-dependency",
          `Patch revision ${selectedBase.identity}@${selectedBase.digest} is missing`,
        );
      visit(dependency);
      for (const member of closure.get(dependencyKey) ?? []) dependencyClosure.add(member);
    }
    active.delete(key);
    dependencyClosure.add(key);
    closure.set(key, dependencyClosure);
    applied.add(key);
    ordered.push(revision);
  };
  terminals.forEach(visit);
  if ([...revisions.keys()].some((key) => !applied.has(key) && !substitutedClosure.has(key)))
    throw new PatchCompileError("invalid-bundle", "closed Patch bundle contains unused revisions");
  return { revisions: ordered, closure };
}

function describeMask(mask: ExactContributionMask): string {
  const property = mask.property === undefined ? "" : ` property '${mask.property}'`;
  return `${mask.source.identity}@${exactRelease(mask.source)} operation ${mask.operationIndex} ${mask.entity.kind} '${mask.entity.id}'${property}`;
}

export function staleMask(owner: ExactPatchRef, mask: ExactContributionMask, reason: string): never {
  throw new StaleMaskTargetError(
    owner,
    `Patch ${owner.identity}@${exactRelease(owner)} has stale mask target ${describeMask(mask)}: ${reason}`,
  );
}

function validateMaskTarget(
  owner: ExactPatchRef,
  mask: ExactContributionMask,
  appliedRevisions: ReadonlyMap<string, PatchRevision>,
  aliases: NotebookAliases,
  operationCount?: ResolutionPlanHooks["operationCount"],
): void {
  const source = appliedRevisions.get(exactPatchRefKey(mask.source));
  if (source === undefined) staleMask(owner, mask, "the exact source is not available earlier in scope");
  if (!Number.isInteger(mask.operationIndex) || mask.operationIndex < 0)
    staleMask(owner, mask, "the operation index is invalid");
  if (mask.operationIndex >= (operationCount?.(source) ?? source.delta.operations.length))
    staleMask(owner, mask, "the source operation does not exist");
  const operation = source.delta.operations[mask.operationIndex];
  // Sparse planning leaves unread metadata operations as holes. It reads every page of a masked
  // metadata set, so an unread operation contributes some other entity.
  if (operation === undefined) staleMask(owner, mask, "the source operation contributes to a different entity");

  const matches = matchesMask(operation, mask, aliases);
  if (!matches) staleMask(owner, mask, "the source operation contributes to a different entity");
  if (mask.property === undefined) return;
  if (operation.kind !== "add-metadata-set" || !Object.hasOwn(operation.metadataSet.properties, mask.property))
    staleMask(owner, mask, "the source operation does not contribute that metadata property");
}

function replacementMask(
  mask: ExactContributionMask,
  revision: PatchRevision | undefined,
  aliases?: NotebookAliases,
): ExactContributionMask | undefined {
  const index = revision?.delta.operations.findIndex(
    (op, i, ops) =>
      Object.hasOwn(ops, i) &&
      matchesMask(op, mask, aliases) &&
      (mask.property === undefined ||
        (op.kind === "add-metadata-set" && Object.hasOwn(op.metadataSet.properties, mask.property))),
  );
  return revision && index !== undefined && index >= 0
    ? { ...mask, source: revision.ref, operationIndex: index }
    : undefined;
}

export function matchesMask(
  operation: SemanticOperation,
  mask: ExactContributionMask,
  aliases = NO_NOTEBOOK_ALIASES,
): boolean {
  return (
    (operation.kind === "add-node" &&
      mask.entity.kind === "node" &&
      relativeNodeId(aliases.nodes, operation.node.id) === relativeNodeId(aliases.nodes, mask.entity.id)) ||
    (operation.kind === "add-edge" &&
      mask.entity.kind === "edge" &&
      relativeNodeId(aliases.edges, operation.edge.id) === relativeNodeId(aliases.edges, mask.entity.id)) ||
    (operation.kind === "add-metadata-set" &&
      mask.entity.kind === "metadata-set" &&
      relativeNodeId(aliases.metadataSets, operation.metadataSet.id) ===
        relativeNodeId(aliases.metadataSets, mask.entity.id)) ||
    ((operation.kind === "add-material" || operation.kind === "edit-material") &&
      mask.entity.kind === "material" &&
      materialKey(operation.material) === materialKey(mask.entity)) ||
    (operation.kind === "remove-material" &&
      mask.entity.kind === "material" &&
      materialKey(operation) === materialKey(mask.entity))
  );
}

function registerMask(
  owner: ExactPatchRef,
  mask: ExactContributionMask,
  appliedRevisions: ReadonlyMap<string, PatchRevision>,
  maskedContributions: Set<string>,
  maskedProperties: Set<string>,
  aliases: NotebookAliases,
  operationCount?: ResolutionPlanHooks["operationCount"],
): void {
  validateMaskTarget(owner, mask, appliedRevisions, aliases, operationCount);
  if (mask.property === undefined) {
    maskedContributions.add(contributionKey(mask.source, mask.operationIndex));
    return;
  }
  maskedProperties.add(maskedPropertyKey(mask.source, mask.operationIndex, mask.property));
}

export interface VariantResolution {
  readonly graph: ResolvedGraph;
  /** Original authored masks, suitable for a translator's to-do list. */
  readonly staleMasks: readonly ExactContributionMask[];
  readonly aliases?: NotebookAliases;
}

export function contributedValue(operation: SemanticOperation, mask: ExactContributionMask): unknown {
  if (operation.kind === "add-metadata-set") {
    if (mask.property === undefined) return operation.metadataSet;
    const value = operation.metadataSet.properties[mask.property];
    return value === undefined ? undefined : { subjects: operation.metadataSet.subjects, value };
  }
  if (operation.kind === "add-material" || operation.kind === "edit-material")
    return canonicalMaterial(operation.material);
  return operation;
}

export function variantClaimMatches(metadata: PatchMetadata, source: PatchId, version: string): boolean {
  const claim = metadata.properties["patch:variant-of"];
  const prefix = `${source}@`;
  return (
    typeof claim === "string" && claim.startsWith(prefix) && satisfiesVersionRange(version, claim.slice(prefix.length))
  );
}

export function rebaseVariantOperations(
  owner: PatchRevision,
  base: ExactPatchRef,
  original: PatchRevision,
  current: PatchRevision,
  oldNodes: readonly StructureNode[],
  currentNodes: ReadonlySet<NodeId>,
) {
  const staleMasks: ExactContributionMask[] = [];
  const operations = new Map<number, SemanticOperation | null>();
  owner.delta.operations.forEach((operation, index) => {
    if (operation.kind !== "mask-contribution" || !sameExactPatchRef(operation.mask.source, base)) return;
    const mask = operation.mask;
    const old = original.delta.operations[mask.operationIndex];
    if (!old) staleMask(owner.ref, mask, "the source operation does not exist");
    const candidates = current.delta.operations
      .map((value, operationIndex) => ({ value, operationIndex }))
      .filter(({ value }) => matchesMask(value, mask) && contributedValue(value, mask) !== undefined);
    const target = candidates.length === 1 ? candidates[0] : undefined;
    const value = target && contributedValue(target.value, mask);
    if (target && value !== undefined && canonicalJson(value) === canonicalJson(contributedValue(old, mask))) {
      operations.set(index, {
        kind: "mask-contribution",
        mask: { ...mask, source: current.ref, operationIndex: target.operationIndex },
      });
    } else {
      staleMasks.push(mask);
      operations.set(index, null);
    }
  });

  const removedNodes = new Set(oldNodes.filter(({ id }) => !currentNodes.has(id)).map(({ id }) => id));
  // Nodes authored by the variant itself are not removed source Nodes.
  for (const operation of owner.delta.operations)
    if (operation.kind === "add-node") removedNodes.delete(operation.node.id);
  owner.delta.operations.forEach((originalOperation, index) => {
    if (originalOperation.kind === "mask-contribution") return;
    let operation = originalOperation;
    const about =
      operation.kind === "add-metadata-set"
        ? operation.metadataSet.subjects.filter((subject) => subject.kind === "node").map(({ id }) => id)
        : operation.kind === "add-material" || operation.kind === "edit-material"
          ? operation.material.about
          : [];
    if (about.some((id) => removedNodes.has(id))) {
      operations.set(index, null);
      return;
    }
    for (const mask of staleMasks) {
      if (!matchesMask(operation, mask)) continue;
      if (mask.property !== undefined && operation.kind === "add-metadata-set") {
        const properties = { ...operation.metadataSet.properties };
        delete properties[mask.property];
        if (Object.keys(properties).length === 0) {
          operations.set(index, null);
          return;
        }
        operation = { ...operation, metadataSet: { ...operation.metadataSet, properties } };
      } else {
        operations.set(index, null);
        return;
      }
    }
    operations.set(index, operation);
  });

  return {
    staleMasks,
    operations: owner.delta.operations.flatMap((operation, index) => {
      if (!operations.has(index)) return [operation];
      const replacement = operations.get(index);
      return replacement === null || replacement === undefined ? [] : [replacement];
    }),
  };
}

function variantOverlayBundle(
  source: ClosedPatchBundle,
  variant: ClosedPatchBundle,
  sourceVersion: string,
  availablePlaygrounds?: ReadonlySet<string>,
): { readonly bundle: ClosedPatchBundle; readonly staleMasks: ExactContributionMask[]; readonly applied: boolean } {
  const sourceGraph = resolvePatchBundle(source, availablePlaygrounds);
  const owner = variant.revisions.find(({ ref }) => sameExactPatchRef(ref, variant.terminal));
  if (!owner) throw new PatchCompileError("invalid-bundle", "terminal variant Patch revision is missing");
  if (!variantClaimMatches(owner.metadata, source.terminal.identity, sourceVersion))
    return { bundle: source, staleMasks: [], applied: false };

  const base = owner.bases.find(({ identity }) => identity === source.terminal.identity);
  if (!base) throw new PatchCompileError("invalid-bundle", "patch:variant-of must name a direct base");
  const oldGraph = resolvePatchBundle(variant, availablePlaygrounds);
  if (sameExactPatchRef(base, source.terminal)) return { bundle: variant, staleMasks: [], applied: true };
  const original = variant.revisions.find(({ ref }) => sameExactPatchRef(ref, base));
  const current = source.revisions.find(({ ref }) => sameExactPatchRef(ref, source.terminal));
  if (!original || !current) throw new PatchCompileError("invalid-bundle", "variant source revision is missing");

  const { staleMasks, operations } = rebaseVariantOperations(
    owner,
    base,
    original,
    current,
    oldGraph.nodes,
    new Set(sourceGraph.nodes.map(({ id }) => id)),
  );
  const revisions = new Map(
    [...variant.revisions, ...source.revisions].map((revision) => [exactPatchRefKey(revision.ref), revision]),
  );
  revisions.set(exactPatchRefKey(owner.ref), {
    ...owner,
    bases: owner.bases.map((ref) => (sameExactPatchRef(ref, base) ? { ...ref, ...source.terminal } : ref)),
    delta: {
      ...owner.delta,
      operations: operations,
    },
  });
  const closure = new Map<string, PatchRevision>();
  const visit = (ref: ExactPatchRef): void => {
    const key = exactPatchRefKey(ref);
    if (closure.has(key)) return;
    const revision = revisions.get(key);
    if (!revision)
      throw new PatchCompileError("unresolvable-dependency", `missing Patch ${ref.identity}@${ref.digest}`);
    closure.set(key, revision);
    revision.bases.forEach(visit);
  };
  visit(owner.ref);
  return {
    bundle: { terminal: owner.ref, revisions: [...closure.values()] },
    staleMasks,
    applied: true,
  };
}

/** Layer a variant's terminal Patch on a source release. The host supplies that release's
 * version: release names are not part of content identity. `patch:variant-of` is `<PatchId>@<range>`.
 * Outside the claim's range (or without a claim), return the source unchanged. */
export function resolveVariantBundle(
  source: ClosedPatchBundle,
  variant: ClosedPatchBundle,
  sourceVersion: string,
  availablePlaygrounds?: ReadonlySet<string>,
): VariantResolution {
  const layer = variantOverlayBundle(source, variant, sourceVersion, availablePlaygrounds);
  return {
    graph: resolvePatchBundle(layer.applied ? layer.bundle : source, availablePlaygrounds),
    staleMasks: layer.staleMasks,
  };
}

/** The ordered variant layers selected for one adopted source, highest priority last. */
export interface PatchVariantLayer {
  readonly source: ClosedPatchBundle;
  readonly variants: readonly ClosedPatchBundle[];
  readonly sourceVersion: string;
}

/** Rebase each mask against the source, never against another translation. A higher layer
 * also masks the lower layers' contributions to that same entity/property, so partial
 * translations retain lower-layer text and Materials do not become conflicting additions. */
function stackVariantBundles(
  source: ClosedPatchBundle,
  variants: readonly ClosedPatchBundle[],
  sourceVersion: string,
  availablePlaygrounds?: ReadonlySet<string>,
): { readonly bundle: ClosedPatchBundle; readonly staleMasks: ExactContributionMask[] } {
  let bundle = source;
  const staleMasks: ExactContributionMask[] = [];
  const sourceRefs = new Set(source.revisions.map(({ ref }) => exactPatchRefKey(ref)));
  for (const variant of variants) {
    try {
      const layer = variantOverlayBundle(source, variant, sourceVersion, availablePlaygrounds);
      if (!layer.applied) continue;
      const owner = layer.bundle.revisions.find(({ ref }) => sameExactPatchRef(ref, layer.bundle.terminal));
      if (!owner || bundle.revisions.some(({ ref }) => sameExactPatchRef(ref, owner.ref))) continue;
      const masks = owner.delta.operations.flatMap((operation) =>
        operation.kind === "mask-contribution" ? [operation.mask] : [],
      );
      const overrides: SemanticOperation[] = bundle.revisions
        .filter(({ ref }) => !sourceRefs.has(exactPatchRefKey(ref)))
        .flatMap((revision) =>
          revision.delta.operations.flatMap((operation, operationIndex) =>
            masks
              .filter((mask) => matchesMask(operation, mask) && contributedValue(operation, mask) !== undefined)
              .map((mask): SemanticOperation => ({
                kind: "mask-contribution",
                mask: { ...mask, source: revision.ref, operationIndex },
              })),
          ),
        );
      const stacked = {
        ...owner,
        bases: owner.bases.map((ref) =>
          sameExactPatchRef(ref, source.terminal) ? { ...ref, ...bundle.terminal } : ref,
        ),
        delta: { ...owner.delta, operations: [...owner.delta.operations, ...overrides] },
      };
      const revisions = new Map(
        [...bundle.revisions, ...layer.bundle.revisions].map((revision) => [exactPatchRefKey(revision.ref), revision]),
      );
      revisions.set(exactPatchRefKey(stacked.ref), stacked);
      const next = { terminal: stacked.ref, revisions: [...revisions.values()] };
      resolvePatchBundle(next, availablePlaygrounds);
      bundle = next;
      staleMasks.push(...layer.staleMasks);
    } catch (error) {
      if (!(error instanceof PatchCompileError)) throw error;
    }
  }
  return { bundle, staleMasks };
}

/** A source release read through a stack of variant layers, as a template copy takes its words.
 * A layer that does not compile over the source gives way, as in a Notebook reading. */
export function resolveVariantStack(
  source: ClosedPatchBundle,
  variants: readonly ClosedPatchBundle[],
  sourceVersion: string,
  availablePlaygrounds?: ReadonlySet<string>,
) {
  return resolvePatchBundle(
    stackVariantBundles(source, variants, sourceVersion, availablePlaygrounds).bundle,
    availablePlaygrounds,
  );
}

function composeVariantLayer(
  notebook: ClosedPatchBundle,
  source: ClosedPatchBundle,
  variants: readonly ClosedPatchBundle[],
  sourceVersion: string,
  availablePlaygrounds?: ReadonlySet<string>,
): { readonly bundle: ClosedPatchBundle; readonly staleMasks: ExactContributionMask[] } {
  const layer = stackVariantBundles(source, variants, sourceVersion, availablePlaygrounds);
  if (layer.bundle === source) return { bundle: notebook, staleMasks: [] };
  const terminal = notebook.revisions.find(({ ref }) => sameExactPatchRef(ref, notebook.terminal));
  if (!terminal) throw new PatchCompileError("invalid-bundle", "Notebook terminal revision is missing");
  if (!terminal.bases.some((base) => sameExactPatchRef(base, source.terminal)))
    throw new PatchCompileError("invalid-bundle", "adopted source is not a direct Notebook base");
  const replacement = candidateRevision(terminal.ref.identity, {
    bases: terminal.bases.map((base) =>
      sameExactPatchRef(base, source.terminal) ? { ...base, ...layer.bundle.terminal } : base,
    ),
    delta: terminal.delta,
    metadata: terminal.metadata,
  });
  const revisions = new Map(
    [...notebook.revisions, ...layer.bundle.revisions].map((revision) => [exactPatchRefKey(revision.ref), revision]),
  );
  revisions.set(exactPatchRefKey(replacement.ref), replacement);
  const closure = new Map<string, PatchRevision>();
  const visit = (ref: ExactPatchRef): void => {
    const key = exactPatchRefKey(ref);
    if (closure.has(key)) return;
    const revision = revisions.get(key);
    if (!revision)
      throw new PatchCompileError("unresolvable-dependency", `missing Patch ${ref.identity}@${ref.digest}`);
    closure.set(key, revision);
    revision.bases.forEach(visit);
  };
  visit(replacement.ref);
  return {
    bundle: { terminal: replacement.ref, revisions: [...closure.values()] },
    staleMasks: layer.staleMasks,
  };
}

/** Read an adopted Notebook with its variants layered in their adoption order.
 * A layer that does not compile over its source gives way whole: its learners read the source
 * release rather than losing the graph to one variant's authoring error. */
export function resolvePatchBundleWithVariants(
  notebook: ClosedPatchBundle,
  layers: readonly PatchVariantLayer[],
  availablePlaygrounds?: ReadonlySet<string>,
  selection?: PatchSelection,
): VariantResolution {
  let projected = notebook;
  let resolution = resolveBundle(notebook, availablePlaygrounds, undefined, undefined, selection);
  const staleMasks: ExactContributionMask[] = [];
  for (const layer of layers) {
    try {
      const composed = composeVariantLayer(
        projected,
        layer.source,
        layer.variants,
        layer.sourceVersion,
        availablePlaygrounds,
      );
      if (composed.bundle === projected) continue;
      resolution = resolveBundle(composed.bundle, availablePlaygrounds, undefined, undefined, selection);
      projected = composed.bundle;
      staleMasks.push(...composed.staleMasks);
    } catch (error) {
      if (!(error instanceof PatchCompileError)) throw error;
    }
  }
  return { graph: resolution.graph, staleMasks: [...resolution.staleMasks, ...staleMasks] };
}

/** Resolve one adopted source's read-time variant. */
export function resolvePatchBundleWithVariant(
  notebook: ClosedPatchBundle,
  source: ClosedPatchBundle,
  variant: ClosedPatchBundle,
  sourceVersion: string,
  availablePlaygrounds?: ReadonlySet<string>,
): VariantResolution {
  return resolvePatchBundleWithVariants(
    notebook,
    [{ source, variants: [variant], sourceVersion }],
    availablePlaygrounds,
  );
}
interface Contribution<Value> {
  readonly value: Value;
  readonly provenance: ContributionProvenance;
}

interface ContributionCollection {
  readonly nodes: Map<NodeId, Contribution<StructureNode>[]>;
  readonly edges: Map<EdgeId, Contribution<StructureEdge>[]>;
  readonly metadataSets: Map<MetadataSetId, Contribution<MetadataSet>[]>;
  readonly materials: Map<
    string,
    Contribution<Extract<SemanticOperation, { kind: "add-material" | "edit-material" | "remove-material" }>>[]
  >;
  readonly tags: TaggedSet[];
  readonly operationCount?: ResolutionPlanHooks["operationCount"];
  readonly masked: Set<string>;
  readonly maskedProperties: Set<string>;
  readonly appliedRevisions: Map<string, PatchRevision>;
}

function collectOperation(
  owner: ExactPatchRef,
  operation: PatchRevision["delta"]["operations"][number],
  operationIndex: number,
  collection: ContributionCollection,
  aliases: NotebookAliases,
): void {
  const provenance = { patch: owner, operationIndex };
  if (operation.kind === "add-node") {
    const contributions = collection.nodes.get(operation.node.id) ?? [];
    contributions.push({ value: operation.node, provenance });
    collection.nodes.set(operation.node.id, contributions);
  } else if (operation.kind === "add-edge") {
    const contributions = collection.edges.get(operation.edge.id) ?? [];
    contributions.push({ value: operation.edge, provenance });
    collection.edges.set(operation.edge.id, contributions);
  } else if (operation.kind === "add-metadata-set") {
    const contributions = collection.metadataSets.get(operation.metadataSet.id) ?? [];
    contributions.push({ value: operation.metadataSet, provenance });
    collection.metadataSets.set(operation.metadataSet.id, contributions);
  } else if (
    operation.kind === "add-material" ||
    operation.kind === "edit-material" ||
    operation.kind === "remove-material"
  ) {
    const key = materialKey(operation.kind === "remove-material" ? operation : operation.material);
    const contributions = collection.materials.get(key) ?? [];
    if (operation.kind !== "remove-material") validateMaterialDependencies(operation.material);
    contributions.push({ value: operation, provenance });
    collection.materials.set(key, contributions);
  } else if (operation.kind === "define-tag") {
    collection.tags.push(operation.tag);
  } else {
    registerMask(
      owner,
      operation.mask,
      collection.appliedRevisions,
      collection.masked,
      collection.maskedProperties,
      aliases,
      collection.operationCount,
    );
  }
}

function mergeMetadataProperties(
  contributions: readonly Contribution<MetadataSet>[],
  maskedProperties: ReadonlySet<string>,
): {
  readonly properties: Record<string, MetadataSet["properties"][string]>;
  readonly provenance: Record<string, ContributionProvenance[]>;
} {
  const properties: Record<string, MetadataSet["properties"][string]> = {};
  const provenance: Record<string, ContributionProvenance[]> = {};
  for (const contribution of contributions)
    for (const [key, value] of Object.entries(contribution.value.properties)) {
      if (
        maskedProperties.has(
          maskedPropertyKey(contribution.provenance.patch, contribution.provenance.operationIndex, key),
        )
      )
        continue;
      properties[key] = value;
      (provenance[key] ??= []).push(contribution.provenance);
    }
  return { properties, provenance };
}

const notebookSelections = new WeakMap<ClosedPatchBundle, WeakMap<NotebookAliasInput, PatchSelection>>();

/** Direct Notebook bindings select resolution without rewriting authored history. The same
 * selection identity lets compile, read and acceptance checks share the bundle's resolution. */
export function notebookSelection(bundle: ClosedPatchBundle, aliases: NotebookAliasInput): PatchSelection {
  let selections = notebookSelections.get(bundle);
  if (!selections) notebookSelections.set(bundle, (selections = new WeakMap()));
  const cached = selections.get(aliases);
  if (cached) return cached;
  const terminal = bundle.revisions.find(({ ref }) => sameExactPatchRef(ref, bundle.terminal));
  if (!terminal) throw new Error("Notebook terminal unavailable");
  const selection = notebookBaseSelection(terminal.bases, aliases);
  selections.set(aliases, selection);
  return selection;
}

/** Resolve selected base identities at the host's chosen exact revisions. The bundle
 * must include each reached selection; authored revisions may remain as unused history.
 * A mask for a contribution that its substituted source dropped gives way. */
export function resolvePatchBundle(
  bundle: ClosedPatchBundle,
  availablePlaygrounds?: ReadonlySet<string>,
  selection?: PatchSelection,
): ResolvedGraph {
  return resolveBundle(bundle, availablePlaygrounds, undefined, undefined, selection).graph;
}

/** Read independently authorized direct bases without claiming a closed terminal bundle.
 * If any base is absent, the terminal's own contributions are withheld whole: its overlays,
 * masks, metadata and Material edits have a dependency we cannot establish. No missing-source
 * content is needed to project the remaining complete closures. The terminal is a checkpoint
 * identity, not evidence that this graph is complete or suitable for authoring/export. */
export function resolveAvailablePatchGraph(
  terminal: PatchRevision,
  bases: readonly ClosedPatchBundle[],
  layers: readonly PatchVariantLayer[] = [],
  availablePlaygrounds?: ReadonlySet<string>,
  selection?: PatchSelection,
): ResolvedGraph {
  const direct = new Set(terminal.bases.map(exactPatchRefKey));
  const supplied = new Set(bases.map((base) => exactPatchRefKey(base.terminal)));
  if (supplied.size !== bases.length || bases.some((base) => !direct.has(exactPatchRefKey(base.terminal))))
    throw new PatchCompileError("invalid-bundle", "available bases must be distinct direct terminal bases");
  if (layers.some((layer) => !supplied.has(exactPatchRefKey(layer.source.terminal))))
    throw new PatchCompileError("invalid-bundle", "variant source must be an available base");
  const revisions = (bundles: readonly ClosedPatchBundle[]) => [
    ...new Map(
      bundles.flatMap((base) => base.revisions).map((revision) => [exactPatchRefKey(revision.ref), revision]),
    ).values(),
  ];
  if (supplied.size === direct.size) {
    const bundle = { terminal: terminal.ref, revisions: [...revisions(bases), terminal] };
    const { graph } = resolvePatchBundleWithVariants(bundle, layers, availablePlaygrounds, selection);
    if (sameExactPatchRef(graph.terminal, terminal.ref)) return graph;
    // Variant composition changes only the Notebook's base pointers, not its delta.
    // Its operations still belong to the recorded checkpoint, never the virtual revision.
    const patch = (ref: ExactPatchRef): ExactPatchRef => (sameExactPatchRef(ref, graph.terminal) ? terminal.ref : ref);
    const contributions = (chain: readonly ContributionProvenance[]) =>
      chain.map((contribution) => ({ ...contribution, patch: patch(contribution.patch) }));
    const provenance = <K extends string>(entries: ProvenanceEntries<K, readonly ContributionProvenance[]>) =>
      entries.map(([id, chain]) => [id, contributions(chain)] as const);
    return {
      ...graph,
      terminal: terminal.ref,
      patchOrder: graph.patchOrder.map(patch),
      provenance: {
        nodes: provenance(graph.provenance.nodes),
        edges: provenance(graph.provenance.edges),
        metadataSets: provenance(graph.provenance.metadataSets),
        materials: provenance(graph.provenance.materials),
        metadataProperties: graph.provenance.metadataProperties.map(
          ([id, properties]) =>
            [
              id,
              Object.fromEntries(Object.entries(properties).map(([key, chain]) => [key, contributions(chain)])),
            ] as const,
        ),
      },
    };
  }
  const projected = bases.map((base) => {
    const layer = layers.find((candidate) => sameExactPatchRef(candidate.source.terminal, base.terminal));
    return layer ? stackVariantBundles(base, layer.variants, layer.sourceVersion, availablePlaygrounds).bundle : base;
  });
  const roots = projected.map((closure, i) => ({
    ...terminal.bases.find((ref) => bases[i] && sameExactPatchRef(ref, bases[i].terminal)),
    ...closure.terminal,
  }));
  return resolveBundleUncached(
    { terminal: terminal.ref, revisions: revisions(projected) },
    availablePlaygrounds,
    undefined,
    roots,
    selection,
    terminal.delta.operations,
  ).graph;
}

// A closed bundle is immutable. Compiling its graph and reading it for checks like authored
// openings share a plain resolution per bundle object and argument identity.
const resolutions = new WeakMap<
  ClosedPatchBundle,
  {
    availablePlaygrounds?: ReadonlySet<string>;
    selection?: PatchSelection;
    resolution: VariantResolution;
  }[]
>();

function resolveBundle(
  bundle: ClosedPatchBundle,
  availablePlaygrounds?: ReadonlySet<string>,
  variantOperations?: ReadonlyMap<number, SemanticOperation | null>,
  roots?: readonly ExactPatchRef[],
  selection?: PatchSelection,
): VariantResolution {
  if (variantOperations !== undefined || roots !== undefined)
    return resolveBundleUncached(bundle, availablePlaygrounds, variantOperations, roots, selection);
  const cached = resolutions.get(bundle) ?? [];
  const hit = cached.find(
    (entry) => entry.availablePlaygrounds === availablePlaygrounds && entry.selection === selection,
  );
  if (hit) return hit.resolution;
  const resolution = resolveBundleUncached(bundle, availablePlaygrounds, undefined, undefined, selection);
  resolutions.set(bundle, [...cached, { availablePlaygrounds, selection, resolution }]);
  return resolution;
}

/** Only the derivation replay may keep going past a repairable terminal refusal. */
export interface ResolutionInspection {
  taken?(
    index: number,
    base: BaseRef,
    graph: ResolvedGraph,
    source: Export,
    empty: Export,
    scopes: ReadonlyMap<string, Export>,
  ): void;
  staticExport?(path: Export, order: readonly ExactPatchRef[], scopes: ReadonlyMap<string, Export>): void;
  cycle(this: void, error: PatchCompileError, region: readonly string[]): void;
  revision(revision: PatchRevision, scoped?: Export): void;
  refusal(
    kind: keyof Pick<ResolvedGraph, "edges" | "metadataSets" | "materials" | "tags">,
    id: string,
    error: PatchCompileError,
  ): void;
  operation(revision: PatchRevision, index: number, operation: SemanticOperation, scoped?: Export): void;
}
export interface ResolutionPlanHooks {
  /** Authored index bound when planning with only part of a revision's operations. */
  readonly operationCount?: (source: PatchRevision) => number;
  /** Masks already applied by revisions replay represents only in part (stored base rows). */
  readonly masks?: (terminal: ExactPatchRef) => ExactContributionMask[] | undefined;
  /** A pre-narrowed export for this specific adoption edge. */
  readonly baseExport?: (owner: PatchRevision, baseIndex: number) => Export | undefined;
  /** Projected own operations when the authored array also supplies operations for other paths. */
  readonly ownOperations?: (owner: PatchRevision) => Map<number, SemanticOperation> | undefined;
  readonly discoveryOwns?: (name: string, source: ContributionProvenance) => boolean | undefined;
  readonly inspectTerminal?: ResolutionInspection;
  readonly inspectMetadataSet?: (chain: ContributionProvenance[], reason: "dropped" | "dangling") => void;
  readonly plan?: (path: Export, replay: () => VariantResolution, hydrate: Export[]) => void;
  readonly demand?: (revision: PatchRevision) => readonly SemanticOperation[];
  readonly beforeTake?: (
    graph: ResolvedGraph,
    take: NonNullable<BaseRef["take"]>,
    demand: readonly SemanticOperation[],
  ) => void;
}
export function resolveBundleUncached(
  bundle: ClosedPatchBundle,
  availablePlaygrounds?: ReadonlySet<string>,
  variantOperations?: ReadonlyMap<number, SemanticOperation | null>,
  roots?: readonly BaseRef[],
  selection?: PatchSelection,
  rootDemand: readonly SemanticOperation[] = [],
  hooks?: ResolutionPlanHooks,
): VariantResolution {
  const ordered = orderRevisions(bundle, roots, selection);
  const exports = new Map<string, Export>();
  const aliases = selection?.aliases ?? NO_NOTEBOOK_ALIASES;
  const operands = notebookTakeOperands(aliases);
  const resolve = (terminal: ExactPatchRef, path?: Export, names = aliases, inspect?: ResolutionInspection) =>
    resolveOrdered(
      terminal,
      path ? { ...ordered, revisions: ordered.revisions.filter((r) => path.has(r)) } : ordered,
      availablePlaygrounds,
      variantOperations,
      selection,
      path,
      exports,
      names,
      inspect,
      hooks?.operationCount,
      { masks: hooks?.masks?.(terminal), discoveryOwns: hooks?.discoveryOwns },
      hooks?.inspectMetadataSet,
    );
  if (
    !hooks &&
    !aliases.metadataNamespaces?.length &&
    !roots?.some((b) => b.take !== undefined) &&
    !ordered.revisions.some((r) => r.bases.some((b) => b.take !== undefined))
  )
    return resolve(bundle.terminal);
  const graphs = new Map<string, ResolvedGraph>();
  const selectedRevisions = new Map(ordered.revisions.map((r) => [exactPatchRefKey(r.ref), r]));
  const demand = (ops: readonly SemanticOperation[], names: NotebookAliases) =>
    selection
      ? ops.flatMap((op): SemanticOperation[] => {
          if (op.kind !== "mask-contribution") return [op];
          const source = selection.get(op.mask.source.identity);
          if (!source || sameExactPatchRef(source, op.mask.source)) return [op];
          const mask = replacementMask(op.mask, selectedRevisions.get(exactPatchRefKey(source)), names);
          return mask ? [{ ...op, mask }] : [];
        })
      : ops;
  const narrow = (
    source: Export,
    graph: ResolvedGraph,
    take: NonNullable<BaseRef["take"]>,
    ops: readonly SemanticOperation[],
    names: NotebookAliases,
  ) => {
    const references = demand(ops, names);
    // Narrow paths in authored names. Only the Notebook's own take and demand speak relative IDs.
    const effective = names === aliases ? operands : notebookTakeOperands(names);
    const storedTake = effective.take(take);
    const storedReferences = effective.demand(references);
    hooks?.beforeTake?.(graph, storedTake, storedReferences);
    return narrowExport(source, takeBase(graph, storedTake, storedReferences));
  };
  const terminalBases = selectedRevisions.get(exactPatchRefKey(bundle.terminal))?.bases ?? [];
  const inspect = hooks?.inspectTerminal;
  const sensitive = (b: BaseRef) =>
    typeof b.take === "object" && b.take.kind === "needed" && b.take.include && maskSensitiveQuery(b.take.include);
  const staticPath: Export | undefined = inspect?.staticExport && terminalBases.some(sensitive) ? new Map() : undefined;
  const taken: { index: number; base: BaseRef; ref: ExactPatchRef; source: Export }[] = [];
  for (const revision of ordered.revisions) {
    const path: Export = new Map();
    for (const [index, base] of revision.bases.entries()) {
      const ref = selection?.get(base.identity) ?? base,
        key = exactPatchRefKey(ref),
        source = exports.get(key);
      if (!source) throw new PatchCompileError("invalid-bundle", "missing base export");
      const prepared = hooks?.baseExport?.(revision, index);
      let narrowed = prepared ?? source;
      if (!prepared && base.take !== undefined) {
        const graph = graphs.get(key) ?? resolve(ref, source, NO_NOTEBOOK_ALIASES).graph;
        graphs.set(key, graph);
        narrowed = narrow(
          source,
          graph,
          base.take,
          hooks?.demand?.(revision) ?? revision.delta.operations,
          sameExactPatchRef(revision.ref, bundle.terminal) ? aliases : NO_NOTEBOOK_ALIASES,
        );
        if (inspect?.taken && sameExactPatchRef(revision.ref, bundle.terminal))
          taken.push({ index, base, ref, source });
      }
      joinExport(path, narrowed);
      if (staticPath && sameExactPatchRef(revision.ref, bundle.terminal) && !sensitive(base))
        joinExport(staticPath, narrowed);
    }
    let own = hooks?.ownOperations?.(revision);
    if (!own) {
      const ops = new Map<number, SemanticOperation>();
      revision.delta.operations.forEach((op, i) => ops.set(i, op));
      own = ops;
    }
    path.set(revision, own);
    exports.set(exactPatchRefKey(revision.ref), path);
  }
  const path: Export = new Map();
  const terminals: readonly BaseRef[] = roots ?? [bundle.terminal];
  for (const root of terminals) {
    const source = exports.get(exactPatchRefKey(root));
    if (source)
      joinExport(
        path,
        root.take
          ? narrow(source, resolve(root, source, NO_NOTEBOOK_ALIASES).graph, root.take, rootDemand, aliases)
          : source,
      );
  }
  const replay = () => {
    for (const { index, base, ref, source } of taken) {
      if (!base.take) continue;
      const graph = resolve(ref, source, NO_NOTEBOOK_ALIASES).graph;
      inspect?.taken?.(index, base, graph, source, narrowExport(source, takeBase(graph, base.take, [])), exports);
    }
    if (staticPath)
      inspect?.staticExport?.(
        staticPath,
        ordered.revisions.map((r) => r.ref),
        exports,
      );
    return resolve(bundle.terminal, path, aliases, inspect);
  };
  hooks?.plan?.(path, replay, [...new Set(taken.map((t) => t.source)), ...(staticPath ? [staticPath] : [])]);
  return replay();
}

type ReadOperation = (owner: ExactPatchRef, operation: SemanticOperation) => SemanticOperation;

function mergeAttachments(
  active: readonly Contribution<MetadataSet>[],
  revisions: ReadonlyMap<string, PatchRevision>,
  exports: ReadonlyMap<string, Export> | undefined,
  read: ReadOperation,
) {
  const first = active[0],
    last = active.at(-1);
  if (!first || !last) return { subjects: [], compatible: true };
  if (active.every(({ value }) => sameMetadataSubjects(first.value, value)))
    return { subjects: last.value.subjects, compatible: true };

  // An overlay inherits the attachment it saw on its own path. Another adoption can
  // widen that same set without moving it or invalidating the overlay's properties.
  const prior: { owner: PatchRevision; index: number; authored: MetadataSet }[] = [];
  let compatible = true;
  for (const { provenance } of active) {
    const key = exactPatchRefKey(provenance.patch);
    const owner = revisions.get(key);
    const original = owner?.delta.operations[provenance.operationIndex];
    const op = owner && original && read(owner.ref, original);
    if (!exports || !owner || op?.kind !== "add-metadata-set") {
      compatible = false;
      continue;
    }
    const local = prior.flatMap((p) => {
      const inherited = exports.get(key)?.get(p.owner)?.get(p.index);
      if (!inherited) return [];
      const relocated = read(p.owner.ref, inherited);
      return relocated.kind === "add-metadata-set" ? [relocated.metadataSet] : [];
    });
    const expected = local.length
      ? { subjects: local.flatMap((set) => set.subjects) }
      : (prior[0]?.authored ?? op.metadataSet);
    compatible &&= sameMetadataSubjects(expected, op.metadataSet);
    prior.push({ owner, index: provenance.operationIndex, authored: op.metadataSet });
  }
  const kept = new Set(active.flatMap(({ value }) => value.subjects.map(metadataSubjectKey)));
  const subjects = [
    ...new Map(
      prior.flatMap(({ authored }) =>
        authored.subjects
          .filter((s) => kept.has(metadataSubjectKey(s)))
          .map((s) => [metadataSubjectKey(s), s] as const),
      ),
    ).values(),
  ];
  return { subjects, compatible };
}

function selectedNotebookAliases(
  scope: NotebookAliasScope,
  terminal: ExactPatchRef,
  revisions: ReadonlyMap<string, PatchRevision>,
  path: Export | undefined,
  exports: ReadonlyMap<string, Export> | undefined,
  readStructure: (op: SemanticOperation) => SemanticOperation,
): NotebookAliases {
  const own = revisions.get(exactPatchRefKey(terminal));
  if (!own) return scope;
  const ownOps = path ? (path.get(own)?.values() ?? []) : own.delta.operations.filter(Boolean);
  const candidates = metadataAliasCandidates(scope, ownOps);
  if (!candidates.size) return scope;
  const short = new Set(candidates.values());
  const sets = new Map<MetadataSetId, Contribution<MetadataSet>[]>();
  const blocked = new Set<MetadataSetId>();
  const read: ReadOperation = (ref, op) => (sameExactPatchRef(ref, terminal) ? op : readStructure(op));
  for (const revision of revisions.values()) {
    const isOwn = revision === own;
    const ops = path ? (path.get(revision) ?? []) : revision.delta.operations;
    for (const [operationIndex, op] of ops.entries()) {
      if (!path && !Object.hasOwn(revision.delta.operations, operationIndex)) continue;
      if (op.kind !== "add-metadata-set") continue;
      const id = op.metadataSet.id;
      if (!isOwn && short.has(id)) blocked.add(id);
      if (!(isOwn ? short.has(id) : candidates.has(id))) continue;
      const relocated = read(revision.ref, op);
      if (relocated.kind !== "add-metadata-set") continue;
      const group = sets.get(id) ?? [];
      group.push({ value: relocated.metadataSet, provenance: { patch: revision.ref, operationIndex } });
      sets.set(id, group);
    }
  }
  const metadataSets = new Map<MetadataSetId, MetadataSetId>();
  const merged = new Map<MetadataSetId, Contribution<MetadataSet>[]>();
  const order = new Map(Array.from(revisions.keys(), (key, index) => [key, index]));
  for (const [qualified, relative] of candidates) {
    const base = sets.get(qualified),
      own = sets.get(relative);
    if (blocked.has(relative) || !base || !own) continue;
    const group = [...(merged.get(relative) ?? []), ...base].sort(
      (a, b) =>
        (order.get(exactPatchRefKey(a.provenance.patch)) ?? 0) -
          (order.get(exactPatchRefKey(b.provenance.patch)) ?? 0) ||
        a.provenance.operationIndex - b.provenance.operationIndex,
    );
    if (mergeAttachments([...group, ...own], revisions, exports, read).compatible) {
      merged.set(relative, group);
      metadataSets.set(qualified, relative);
    }
  }
  return { nodes: scope.nodes, edges: scope.edges, metadataSets };
}

export function resolveOrdered(
  terminal: ExactPatchRef,
  ordered: ReturnType<typeof orderRevisions>,
  availablePlaygrounds?: ReadonlySet<string>,
  variantOperations?: ReadonlyMap<number, SemanticOperation | null>,
  selection?: PatchSelection,
  path?: Export,
  exports?: ReadonlyMap<string, Export>,
  scope: NotebookAliasScope = NO_NOTEBOOK_ALIASES,
  inspect?: ResolutionInspection,
  operationCount?: ResolutionPlanHooks["operationCount"],
  overlay?: {
    masks?: ExactContributionMask[] | ((aliases: NotebookAliases) => ExactContributionMask[]);
    discoveryOwns?(name: string, source: ContributionProvenance): boolean | undefined;
  },
  inspectMetadataSet?: ResolutionPlanHooks["inspectMetadataSet"],
): VariantResolution {
  const staleMasks: ExactContributionMask[] = [];
  const orderedRevisions = ordered.revisions;
  const collection: ContributionCollection = {
    nodes: new Map(),
    edges: new Map(),
    metadataSets: new Map(),
    materials: new Map(),
    tags: [],
    masked: new Set(),
    maskedProperties: new Set(),
    appliedRevisions: new Map(),
    operationCount,
  };

  const readNode = (id: NodeId) => relativeNodeId(scope.nodes, id);
  const readEdge = (id: EdgeId) => relativeNodeId(scope.edges, id);
  const readStructure = (op: SemanticOperation) => relocateOperation(op, readNode, { edge: readEdge });
  const aliases =
    scope.metadataNamespaces?.length || scope.metadataSets.size
      ? selectedNotebookAliases(
          scope,
          terminal,
          new Map(orderedRevisions.map((r) => [exactPatchRefKey(r.ref), r])),
          path,
          exports,
          readStructure,
        )
      : scope;
  const masks = typeof overlay?.masks === "function" ? overlay.masks(aliases) : overlay?.masks;
  for (const mask of masks ?? []) {
    if (mask.property === undefined) collection.masked.add(contributionKey(mask.source, mask.operationIndex));
    else collection.maskedProperties.add(maskedPropertyKey(mask.source, mask.operationIndex, mask.property));
  }
  const relative = aliases.nodes.size || aliases.edges.size || aliases.metadataSets.size;
  const metadata = (id: MetadataSetId) => relativeNodeId(aliases.metadataSets, id);
  const read: ReadOperation = (owner, op) => {
    if (!relative) return op;
    if (!sameExactPatchRef(owner, terminal)) return relocateOperation(op, readNode, { edge: readEdge, metadata });
    // The Notebook's own tag demanded its authored operands, but displays the selected entities.
    return op.kind === "define-tag" && (aliases.edges.size || aliases.metadataSets.size)
      ? relocateOperation(op, (id) => id, { edge: readEdge, metadata })
      : op;
  };

  for (const revision of orderedRevisions) {
    const own = sameExactPatchRef(revision.ref, terminal);
    const maskAliases = own ? aliases : NO_NOTEBOOK_ALIASES;
    inspect?.revision(revision, exports?.get(exactPatchRefKey(revision.ref)));
    validateMetadataProperties(revision.metadata.properties);
    revision.delta.operations.forEach((operation) => {
      if (operation.kind === "add-metadata-set") validateMetadataProperties(operation.metadataSet.properties);
    });
    revision.delta.operations.forEach((original, index) => {
      const operation =
        own && variantOperations?.has(index)
          ? variantOperations.get(index)
          : path
            ? path.get(revision)?.get(index)
            : original;
      if (operation?.kind === "mask-contribution") {
        const mask = operation.mask;
        const source = selection?.get(mask.source.identity);
        if (source && !sameExactPatchRef(source, mask.source)) {
          const target = collection.appliedRevisions.get(exactPatchRefKey(source));
          const replacement = replacementMask(mask, target, maskAliases);
          if (!replacement) {
            staleMasks.push(mask);
            return;
          }
          inspect?.operation(
            revision,
            index,
            { kind: "mask-contribution", mask: replacement },
            exports?.get(exactPatchRefKey(revision.ref)),
          );
          collectOperation(
            revision.ref,
            { kind: "mask-contribution", mask: replacement },
            index,
            collection,
            maskAliases,
          );
          return;
        }
      }
      if (operation) inspect?.operation(revision, index, operation, exports?.get(exactPatchRefKey(revision.ref)));
      if (operation) collectOperation(revision.ref, read(revision.ref, operation), index, collection, maskAliases);
    });
    collection.appliedRevisions.set(exactPatchRefKey(revision.ref), revision);
  }

  const refuse: ResolutionInspection["refusal"] = (kind, id, error) => {
    if (!inspect) throw error;
    inspect.refusal(kind, id, error);
  };
  const nodeContributions = collection.nodes;
  const edgeContributions = collection.edges;
  const metadataContributions = collection.metadataSets;
  const tagContributions = collection.tags;
  const maskedContributions = collection.masked;
  const maskedProperties = collection.maskedProperties;

  const enabled = (provenance: ContributionProvenance): boolean =>
    !maskedContributions.has(contributionKey(provenance.patch, provenance.operationIndex));
  const nodes = new Map<NodeId, StructureNode>();
  const edges = new Map<EdgeId, StructureEdge>();
  const metadataSets = new Map<MetadataSetId, MetadataSet>();
  let materials: Material[] = [];
  const materialProvenance = new Map<string, ContributionProvenance[]>();
  const tags = new Map<string, GraphTag>();
  const nodeProvenance = new Map<NodeId, ContributionProvenance[]>();
  const edgeProvenance = new Map<EdgeId, ContributionProvenance[]>();
  const metadataProvenance = new Map<MetadataSetId, ContributionProvenance[]>();
  const metadataPropertyProvenance = new Map<MetadataSetId, Record<string, ContributionProvenance[]>>();

  // An entity whose every contribution is masked is removed, and takes what can't stand without it:
  // Edges incident to a removed Node, metadata subjects on removed entities (the set goes when none
  // remain), and Materials' about entries (a dependency of a surviving Material stays).
  // So one mask stays enough as a base revision adds more around the entity.
  const removedNodes = new Set<NodeId>();
  const removedEdges = new Set<EdgeId>();
  for (const [id, contributions] of nodeContributions) {
    const active = contributions.filter(({ provenance }) => enabled(provenance));
    const last = active.at(-1);
    if (last === undefined) {
      removedNodes.add(id);
      continue;
    }
    nodes.set(id, last.value);
    nodeProvenance.set(
      id,
      active.map(({ provenance }) => provenance),
    );
  }
  for (const [id, contributions] of edgeContributions) {
    const active = contributions.filter(({ provenance }) => enabled(provenance));
    const first = active[0];
    const last = active.at(-1);
    if (
      first === undefined ||
      last === undefined ||
      removedNodes.has(first.value.from) ||
      removedNodes.has(first.value.to)
    ) {
      removedEdges.add(id);
      continue;
    }
    const conflict = active.find(({ value }) => value.from !== first.value.from || value.to !== first.value.to);
    if (conflict) refuse("edges", id, new EdgeEndpointConflict(first.value, conflict.value));
    edges.set(id, last.value);
    edgeProvenance.set(
      id,
      active.map(({ provenance }) => provenance),
    );
  }
  for (const [id, contributions] of metadataContributions) {
    const active = contributions.filter(({ provenance }) => enabled(provenance));
    const first = active[0];
    const last = active.at(-1);
    if (first === undefined || last === undefined) continue;
    const { subjects: reached, compatible } = mergeAttachments(active, collection.appliedRevisions, exports, read);
    if (!compatible)
      refuse(
        "metadataSets",
        id,
        new PatchCompileError("incompatible-contribution", `metadata set '${id}' cannot change attachment subjects`),
      );
    const subjects = reached.filter(
      (subject) =>
        !(subject.kind === "node" && removedNodes.has(subject.id)) &&
        !(subject.kind === "edge" && removedEdges.has(subject.id)),
    );
    if (subjects.length === 0 && last.value.subjects.length > 0) {
      inspectMetadataSet?.(
        active.map(({ provenance }) => provenance),
        "dropped",
      );
      continue;
    }
    const merged = mergeMetadataProperties(active, maskedProperties);
    metadataSets.set(id, { ...last.value, subjects, properties: merged.properties });
    metadataProvenance.set(
      id,
      active.map(({ provenance }) => provenance),
    );
    metadataPropertyProvenance.set(id, merged.provenance);
  }

  for (const [key, contributions] of collection.materials) {
    let current: Material | undefined;
    let chain: ContributionProvenance[] = [];
    let ownPublished = true;
    for (const { value, provenance } of contributions.filter(({ provenance }) => enabled(provenance))) {
      if (value.kind === "add-material") {
        const material = canonicalMaterial(value.material);
        const own = sameExactPatchRef(provenance.patch, terminal);
        if (current && !(own && ownPublished) && canonicalJson(current) !== canonicalJson(material))
          refuse(
            "materials",
            key,
            new PatchCompileError("incompatible-contribution", `material ${key} has conflicting additions`),
          );
        // A take can narrow away the Node that marks this published copy as the Notebook's own.
        const original =
          aliases.nodes.size && !own
            ? collection.appliedRevisions.get(exactPatchRefKey(provenance.patch))?.delta.operations[
                provenance.operationIndex
              ]
            : undefined;
        ownPublished &&=
          original?.kind === "add-material" && original.material.about.some((id) => aliases.nodes.has(id));
        current = material;
        chain.push(provenance);
      } else if (value.kind === "edit-material") {
        if (!current)
          refuse(
            "materials",
            key,
            new PatchCompileError("incompatible-contribution", `material ${key} does not exist to edit`),
          );
        current = canonicalMaterial(value.material);
        chain.push(provenance);
      } else {
        if (!current)
          refuse(
            "materials",
            key,
            new PatchCompileError("incompatible-contribution", `material ${key} does not exist to remove`),
          );
        current = undefined;
        chain = [];
        ownPublished = true;
      }
    }
    if (current) {
      materials.push(current);
      materialProvenance.set(key, chain);
    }
  }
  if (removedNodes.size) {
    materials = reachableMaterials(
      materials,
      ({ about }) => !Array.isArray(about) || about.length === 0 || about.some((id) => !removedNodes.has(id)),
    ).map((material) => {
      if (Array.isArray(material.about) && material.about.some((id) => removedNodes.has(id)))
        return { ...material, about: material.about.filter((id) => !removedNodes.has(id)) };
      return material;
    });
  }
  requireAcyclicMaterialDependencies(materials, inspect?.cycle);
  materials.sort((a, b) => materialKey(a).localeCompare(materialKey(b)));
  for (const contribution of tagContributions) {
    const existing = tags.get(contribution.name);
    tags.set(contribution.name, {
      name: contribution.name,
      authority: "patch",
      nodes: [...new Set([...(existing?.nodes ?? []), ...contribution.nodes])].filter((id) => nodes.has(id)).sort(),
      edges: [...new Set([...(existing?.edges ?? []), ...contribution.edges])].filter((id) => edges.has(id)).sort(),
      metadataSets: [...new Set([...(existing?.metadataSets ?? []), ...contribution.metadataSets])]
        .filter((id) => metadataSets.has(id))
        .sort(),
    });
  }
  const orderedNodes = sorted(nodes.values());
  const orderedEdges = sorted(edges.values());
  const orderedMetadataSets = sorted(metadataSets.values());
  for (const revision of orderedRevisions) {
    const labels = discoveryTags(revision.metadata.properties);
    if (labels.length === 0) continue;
    const closure = ordered.closure.get(exactPatchRefKey(revision.ref)) ?? new Set();
    const scoped = exports?.get(exactPatchRefKey(revision.ref));
    const owns = (source: ContributionProvenance) => {
      const stored = overlay?.discoveryOwns?.("patch:" + revision.ref.identity + ":" + labels[0], source);
      if (stored !== undefined) return stored;
      const key = exactPatchRefKey(source.patch);
      const owner = collection.appliedRevisions.get(key);
      return scoped ? owner && scoped.get(owner)?.has(source.operationIndex) : closure.has(key);
    };
    // Every label of this exact revision names the same immutable closure membership.
    const members = {
      nodes: orderedNodes.filter((node) => nodeProvenance.get(node.id)?.some(owns)).map((node) => node.id),
      edges: orderedEdges.filter((edge) => edgeProvenance.get(edge.id)?.some(owns)).map((edge) => edge.id),
      metadataSets: orderedMetadataSets
        .filter((set) => metadataProvenance.get(set.id)?.some(owns))
        .map((set) => set.id),
    };
    for (const label of labels)
      tags.set(`patch:${revision.ref.identity}:${label}`, {
        name: `patch:${revision.ref.identity}:${label}`,
        authority: "patch",
        ...members,
      });
  }

  for (const material of materials) {
    const error = materialBodyError(material);
    if (error) refuse("materials", materialKey(material), error);
    if (
      Array.isArray(material.about) &&
      (new Set(material.about).size !== material.about.length || material.about.some((id) => !nodes.has(id)))
    )
      refuse(
        "materials",
        materialKey(material),
        new PatchCompileError(
          "dangling-material",
          `material ${materialKey(material)} targets missing or repeated Nodes`,
          materialProvenance.get(materialKey(material))?.at(-1)?.patch,
          material,
        ),
      );
  }
  for (const edge of edges.values())
    if (!nodes.has(edge.from) || !nodes.has(edge.to))
      refuse(
        "edges",
        edge.id,
        new PatchCompileError(
          "dangling-edge",
          `edge '${edge.id}' has missing endpoints`,
          edgeProvenance.get(edge.id)?.at(-1)?.patch,
        ),
      );
  for (const set of metadataSets.values())
    for (const subject of set.subjects) {
      const present =
        subject.kind === "tag"
          ? tags.has(subject.name)
          : subject.kind === "node"
            ? nodes.has(subject.id)
            : edges.has(subject.id);
      if (!present) {
        inspectMetadataSet?.(metadataProvenance.get(set.id) ?? [], "dangling");
        refuse(
          "metadataSets",
          set.id,
          new PatchCompileError(
            "dangling-metadata",
            `metadata set '${set.id}' targets missing ${subject.kind} '${subject.kind === "tag" ? subject.name : subject.id}'`,
          ),
        );
      }
    }
  for (const tag of tags.values()) {
    const dangling = [
      ...tag.nodes.filter((id) => !nodes.has(id)),
      ...tag.edges.filter((id) => !edges.has(id)),
      ...tag.metadataSets.filter((id) => !metadataSets.has(id)),
    ];
    if (dangling.length > 0)
      refuse(
        "tags",
        tag.name,
        new PatchCompileError("dangling-tag", `tag '${tag.name}' targets missing entity '${dangling[0]}'`),
      );
  }

  const patchMetadata: Record<PatchId, PatchMetadata> = {};
  for (const { ref, metadata } of orderedRevisions)
    patchMetadata[ref.identity] =
      aliases.nodes.size && !sameExactPatchRef(ref, terminal)
        ? relocateMissionSuggestions(metadata, readNode)
        : metadata;
  const graph: ResolvedGraph = {
    terminal,
    patchOrder: orderedRevisions.map((revision) => revision.ref),
    patchMetadata,
    nodes: orderedNodes,
    edges: orderedEdges,
    metadataSets: orderedMetadataSets,
    materials,
    unavailablePlaygrounds:
      availablePlaygrounds === undefined
        ? []
        : [...new Set(materials.map((m) => m.playground).filter((id) => !availablePlaygrounds.has(id)))].sort(),
    tags: [...tags.values()].sort((left, right) => left.name.localeCompare(right.name)),
    provenance: {
      nodes: [...nodeProvenance],
      edges: [...edgeProvenance],
      metadataSets: [...metadataProvenance],
      materials: materials.map((material) => {
        const key = materialKey(material);
        return [key, materialProvenance.get(key) ?? []] as const;
      }),
      metadataProperties: [...metadataPropertyProvenance],
    },
  };
  return { graph, staleMasks, ...(relative && { aliases }) };
}
