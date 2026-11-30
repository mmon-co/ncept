import { canonicalJson, contentDigest } from "../digest.js";
import { PatchCompileError, type PatchCompileErrorCode } from "./errors.js";
import type { Export } from "./base-export.js";
import { evaluateBaseQuery, maskSensitiveQuery, tagMembersFragment } from "./select.js";
import type { EdgeId, NodeId, MaterialRef, GraphTag, PatchRevision } from "./model.js";
import { emptyPatch } from "./release.js";
import { detachMissionSuggestions, detachedMissionSuggestions, restoreMissionSuggestions } from "./missions.js";
import { manifestDigest, packPatchContent, type PatchManifest } from "./merkle.js";
import { inspectSparseBase, maskComparable, sparseLookupDemand, type SparsePatchStore } from "./sparse.js";
import { sparseNotebookSelection } from "./sparse-bundles.js";
import {
  materialKey,
  contributionKey,
  exactPatchRefKey,
  sameExactPatchRef,
  type ContributionProvenance,
  type BaseRef,
  type ExactPatchRef,
  type PatchId,
  type ResolvedGraph,
  type SemanticOperation,
  type MetadataSubject,
  type ExactContributionMask,
} from "./model.js";
import { metadataSubjectKey, discoveryTags, validateAuthoredOpenings, type OpeningTarget } from "./metadata.js";

/**
 * A Notebook's base set: the direct bases (exact refs, with any take) its own operations resolve
 * over, which also select the version every reached identity resolves at. Notebooks with the same
 * base set read the same base graph, so a host derives its resolution once, stores it, and resolves
 * each Notebook's own operations over the stored form.
 */
export interface BaseSet {
  readonly bases: readonly BaseRef[];
}

/**
 * The stored form of a base set's resolution: a summary plus pages addressed by index. A host
 * stores both as they are and hands them back through a BaseResolutionReader; only Core reads
 * inside them. Every summary and page is a JSON value a host row can hold: under
 * MAX_BASE_RESOLUTION_PAGE_BYTES of canonical JSON, no object with more than 1,024 fields, no key
 * starting with "$" or "_".
 */
export interface StoredBaseResolution {
  readonly summary: BaseResolutionSummary;
  readonly pages: readonly (readonly [index: string, page: BaseResolutionPage])[];
}
export const MAX_BASE_RESOLUTION_PAGE_BYTES = 512 * 1024;
export const BASE_RESOLUTION_VERSION = 11;
export interface BaseResolutionSummary {
  readonly version: typeof BASE_RESOLUTION_VERSION;
  readonly directories: number;
  readonly pages: number;
}
export interface BaseResolutionPage {
  readonly fragment: string;
  readonly more?: true;
}
/** Point reads into one stored resolution. A page the resolution did not store reads undefined. */
export interface BaseResolutionReader {
  readonly summary: BaseResolutionSummary;
  page(index: string): Promise<BaseResolutionPage | undefined>;
  /** Read the exact authored manifest, under the same authority as these pages. Needed only
   * when a full graph or closure includes detached Mission suggestions. */
  manifest?(ref: ExactPatchRef): Promise<Pick<PatchManifest, "metadata"> | undefined>;
}

/** The base set's own terminal: an empty Notebook over its bases, under a fixed identity. */
export function baseSetTerminal(set: BaseSet) {
  const packed = packPatchContent({ ...emptyPatch(), bases: set.bases });
  const identity: PatchId = "patch-base-set";
  const ref: ExactPatchRef = { identity, digest: manifestDigest(packed.manifest) };
  return { ref, packed };
}

export type BaseEntityKind = "nodes" | "edges" | "metadataSets" | "materials" | "tags";
type Entity = ResolvedGraph[BaseEntityKind][number];
type Refusal = {
  code: PatchCompileErrorCode;
  message: string;
  contributionPatch?: ExactPatchRef;
  material?: ResolvedGraph["materials"][number];
};
export interface BaseEntityEntry {
  kind: BaseEntityKind;
  id: string;
  contributions: {
    provenance: ContributionProvenance;
    operation: SemanticOperation;
    inheritedSubjects?: [ContributionProvenance, readonly MetadataSubject[]][];
  }[];
  /** Original source targets, including those narrowed away by takes. */
  targets: {
    provenance: ContributionProvenance;
    about?: readonly NodeId[];
    subjects?: readonly MetadataSubject[];
    properties?: string[];
    /** The authored operation (a projection for Material operations), when no contribution
     * carries it unchanged, so a rebased mask's target compares without its source's chunks. */
    operation?: SemanticOperation;
  }[];
  masks: ExactContributionMask[];
  /** The entity as the base set's own replay left it. When the state records refusals, a
   * Notebook's operations must repair them before any value counts as resolved. */
  value?: Entity;
  conflicted?: true;
  chain?: readonly ContributionProvenance[];
  /** Rank of each property's last source in this set's patchOrder. Reordering bases can
   * change a cascade without changing either competing MetadataSet's value or chain. */
  propertyRanks?: Record<string, number>;
  propertyChains?: ResolvedGraph["provenance"]["metadataProperties"][number][1];
}
type EntityId<K extends BaseEntityKind> = ResolvedGraph[K][number] extends { id: infer I extends string } ? I : string;
export type StoredBaseEntity<K extends BaseEntityKind = BaseEntityKind> = {
  [P in K]: Omit<BaseEntityEntry, "kind" | "id" | "value"> & {
    kind: P;
    id: EntityId<P>;
    value?: ResolvedGraph[P][number];
  };
}[K];
/** setsBySubject takes metadataSubjectKey; tagsBySubject takes kind + NUL + id;
 * discoveryByContribution takes contributionKey. Reverse indexes include masked candidates. */
export type BaseIndex =
  | "edgesByEndpoint"
  | "materialsByAbout"
  | "materialsByDependency"
  | "resolvedTagsByNode"
  | "setsBySubject"
  | "tagsBySubject"
  | "discoveryByContribution";
export type BaseMaskTarget = readonly [BaseEntityKind, string] | "other";
const targetsPerPage = 128;
const targetPage = (ref: ExactPatchRef, page: number) => address("target", exactPatchRefKey(ref)) + ":" + page;
const readTargetPage = indexPageReader<Record<number, BaseMaskTarget>>();
export async function readBaseMaskTarget(reader: BaseResolutionReader, source: ExactPatchRef, index: number) {
  const key = targetPage(source, Math.floor(index / targetsPerPage));
  const targets = await readTargetPage(reader, key);
  return targets?.[index % targetsPerPage];
}
export interface BaseResolutionState extends Pick<ResolvedGraph, "terminal" | "patchMetadata" | "patchOrder"> {
  takes?: readonly StoredBaseTake[];
  /** Each revision's authored bases, keyed by exactPatchRefKey, so partial bases can order among them. */
  patchBases: Record<string, readonly BaseRef[]>;
  staleMasks: readonly ExactContributionMask[];
  refusals: { kind: BaseEntityKind; id: string; error: Refusal }[];
  /** Kahn residual: every base cycle lies inside these Material keys. */
  cycleRegion: readonly string[];
  firstError?: Refusal;
}
export interface StoredBaseTake {
  baseIndex: number;
  base: BaseRef;
  maskSensitive: boolean;
}
type Contributions = BaseEntityEntry["contributions"];
type Included = { inInclude?: true };
type Link = { id: EdgeId; provenance: string[] };
interface LatentEntries {
  nodes: Included & {
    contributions: Contributions;
    incomingEdges: (Link & { from: NodeId })[];
    outgoingEdges?: (Link & { to: NodeId })[];
  };
  edges: Included & { contributions: Contributions; from: NodeId; to: NodeId };
  metadataSets: { contributions: Contributions; subjects: readonly MetadataSubject[] };
  materials: { contributions: Contributions; about?: readonly NodeId[]; dependsOn: readonly MaterialRef[] };
  tags: Included &
    Pick<GraphTag, "nodes" | "edges" | "metadataSets"> & { fragmentNodes: NodeId[]; fragmentTags?: string[] };
}
interface LatentIndexes {
  latentTagsByNode: string;
  latentTagsByEdge: string;
  latentSetsBySubject: string;
  latentMaterialsByAbout: string;
  latentMaterialsByDependency: string;
  latentDefineTagsByMember: { tagName: string; provenance: ContributionProvenance };
}
const latent = (i: number, kind: string, key: string) => address("latent:" + i + ":" + kind, key);
export const readLatentEntity = <K extends keyof LatentEntries>(
  r: BaseResolutionReader,
  i: number,
  kind: K,
  id: string,
) => get<LatentEntries[K]>(r, latent(i, kind, id));
export const readLatentIndex = async <K extends keyof LatentIndexes>(
  r: BaseResolutionReader,
  i: number,
  kind: K,
  key: string,
) => (await get<LatentIndexes[K][]>(r, latent(i, kind, key))) ?? [];
export const readIncludeNodes = async (r: BaseResolutionReader, i: number) =>
  (await get<NodeId[]>(r, latent(i, "includeNodes", ""))) ?? [];
export const readEmptyTake = (r: BaseResolutionReader, i: number, kind: BaseEntityKind, id: string) =>
  get<Contributions>(r, latent(i, "empty", kind + "\0" + id));
export const readStaticContributions = (r: BaseResolutionReader, kind: BaseEntityKind, id: string) =>
  get<Contributions>(r, address("static:" + kind, id));
/** A root's path export: per exact revision key, its exported operations as that path projects
 * them, by operation index. A mask sits at its authoring revision's index. Stored for every root
 * of the base set, in pages that scale with the export's bytes. */
export const readBaseRootExport = (r: BaseResolutionReader, root: ExactPatchRef) =>
  get<Record<string, [number, SemanticOperation][]>>(r, address("export", exactPatchRefKey(root)));
/** Every stored revision as authored (a variant prefix's as it synthesized them), in patchOrder,
 * so a reading that replaces one of the set's roots can replay the whole closure without its chunks. */
export async function readBaseClosure(r: BaseResolutionReader, state: BaseResolutionState): Promise<PatchRevision[]> {
  const operations = await required<SemanticOperation[][]>(r, "closure");
  return Promise.all(
    state.patchOrder.slice(0, -1).map(async (ref, i) => {
      const metadata = state.patchMetadata[ref.identity],
        bases = state.patchBases[exactPatchRefKey(ref)];
      if (!metadata || !bases || !operations[i])
        throw new PatchCompileError("invalid-bundle", "missing stored revision");
      return {
        ref,
        metadata: await readDetachedMetadata(r, ref, metadata),
        bases,
        delta: { operations: operations[i] },
      };
    }),
  );
}
export function importsWholeClosure(patchBases: Readonly<Record<string, readonly BaseRef[]>>, ref: ExactPatchRef) {
  const seen = new Set<string>();
  for (const stack = [ref]; stack.length;) {
    const key = exactPatchRefKey(stack.pop() ?? ref);
    if (seen.has(key)) continue;
    seen.add(key);
    const bases = patchBases[key];
    if (!bases || bases.some((base) => base.take !== undefined)) return false;
    stack.push(...bases);
  }
  return true;
}
const address = (kind: string, id: string) => kind + ":" + contentDigest(id);
function resolutionWriter(emit: (index: string, page: BaseResolutionPage) => void | Promise<void>) {
  let pages = 0;
  async function put(key: string, value: unknown) {
    const json = canonicalJson(value);
    const limit = MAX_BASE_RESOLUTION_PAGE_BYTES - 128;
    for (let i = 0, n = 0; i < json.length; n++) {
      let end = Math.min(i + limit, json.length);
      // Six bytes per code unit bounds even an escaped control character. Measure only
      // larger fragments, so whole graphs pack near the page limit without taxing point pages.
      if ((end - i) * 6 > limit) {
        let bytes: number;
        while ((bytes = new TextEncoder().encode(JSON.stringify(json.slice(i, end))).length) > limit)
          end = i + Math.floor(((end - i) * limit) / bytes);
      }
      if (end < json.length && /[\uD800-\uDBFF]/.test(json.charAt(end - 1))) end--;
      await emit(n ? key + ":" + n : key, {
        fragment: json.slice(i, end),
        ...(end < json.length && { more: true as const }),
      });
      pages++;
      i = end;
    }
  }
  return { count: () => pages, put };
}
async function get<T>(reader: BaseResolutionReader, key: string): Promise<T | undefined> {
  let json = "";
  for (let n = 0; ; n++) {
    const page = await reader.page(n ? key + ":" + n : key);
    if (!page && !n) return undefined;
    if (!page) throw new PatchCompileError("invalid-bundle", "missing base resolution fragment " + key);
    json += page.fragment;
    if (!page.more) return JSON.parse(json);
  }
}
async function required<T>(reader: BaseResolutionReader, key: string): Promise<T> {
  const result = await get<T>(reader, key);
  if (result === undefined) throw new PatchCompileError("invalid-bundle", "missing base resolution page " + key);
  return result;
}
export const readBaseResolutionState = (reader: BaseResolutionReader) => required<BaseResolutionState>(reader, "state");
export const readBaseOpeningViolations = (reader: BaseResolutionReader) =>
  required<OpeningTarget[]>(reader, "openingViolations");
export const readBaseEntity = <K extends BaseEntityKind>(reader: BaseResolutionReader, kind: K, id: string) =>
  get<StoredBaseEntity<K>>(reader, address(kind, id));
// Hash-prefix pages share both hits and misses across a resolution read. Large buckets
// split on the next digit; an oversized posting list keeps its own fragment chain.
type IndexBucket = Record<string, string[]> | true | string;
const indexPrefix = (key: string) => key.slice(0, key.lastIndexOf(":") + 2);
function indexPageReader<T>() {
  const readers = new WeakMap<BaseResolutionReader, Map<string, Promise<T | undefined>>>();
  return (reader: BaseResolutionReader, key: string) => {
    let cache = readers.get(reader);
    if (!cache) readers.set(reader, (cache = new Map()));
    let page = cache.get(key);
    if (!page) cache.set(key, (page = get<T>(reader, key)));
    return page;
  };
}
const readIndexBucket = indexPageReader<IndexBucket>();
export async function readBaseIndex(reader: BaseResolutionReader, index: BaseIndex, id: string): Promise<string[]> {
  const key = address(index, id);
  for (let length = indexPrefix(key).length; length <= key.length; length++) {
    const bucket = await readIndexBucket(reader, key.slice(0, length));
    if (bucket === true) continue;
    if (typeof bucket === "string") return bucket === key ? required<string[]>(reader, key + "/values") : [];
    return bucket?.[key.slice(length)] ?? [];
  }
  throw new PatchCompileError("invalid-bundle", "invalid base resolution index branch " + key);
}

async function storeBaseIndexes(
  put: (key: string, value: unknown) => Promise<void>,
  indexes: ReadonlyMap<string, Set<string>>,
) {
  type Row = [string, Set<string>];
  const encoder = new TextEncoder();
  function group(rows: Iterable<Row>, prefixOf: (key: string) => string) {
    const groups = new Map<string, Row[]>();
    for (const row of rows) {
      const prefix = prefixOf(row[0]);
      const bucket = groups.get(prefix);
      if (bucket) bucket.push(row);
      else groups.set(prefix, [row]);
    }
    return groups;
  }
  async function store(prefix: string, rows: Row[]): Promise<void> {
    const bucket = Object.fromEntries(rows.map(([key, values]) => [key.slice(prefix.length), [...values]]));
    if (encoder.encode(JSON.stringify(bucket)).length <= 16 * 1024) return put(prefix, bucket);
    const head = rows[0];
    if (head && rows.length === 1) {
      const [key, values] = head;
      await put(prefix, key);
      return put(key + "/values", [...values]);
    }
    await put(prefix, true);
    for (const [child, entries] of group(rows, (key) => key.slice(0, prefix.length + 1))) await store(child, entries);
  }
  for (const [prefix, rows] of group(indexes, indexPrefix)) await store(prefix, rows);
}
/** Resolved incoming edges, in graph order. Outgoing edges cannot affect a prerequisite cone. */
export const readBasePrerequisites = async (reader: BaseResolutionReader, node: NodeId) =>
  (await get<ResolvedGraph["edges"][number][]>(reader, address("prerequisites", node))) ?? [];
// Hex-prefix branches bound a range scan by hash length and the leaves it intersects.
// Leaves hold hashes, including names that have no resolved MetadataSet row anywhere.
async function storeLookupDemand(
  put: (key: string, value: unknown) => Promise<void>,
  prefix: string,
  hashes: string[],
): Promise<void> {
  const key = "lookupDemand:" + prefix;
  if (hashes.length <= 128) return put(key, hashes);
  const groups = new Map<string, string[]>();
  for (const hash of hashes) {
    const digit = hash.charAt(prefix.length);
    const group = groups.get(digit);
    if (group) group.push(hash);
    else groups.set(digit, [hash]);
  }
  await put(key, [...groups.keys()].join(""));
  for (const [digit, group] of groups) await storeLookupDemand(put, prefix + digit, group);
}
/** Sorted metadataSetIndex lookup hashes in [lower, upper); a bucket can use hex prefixes as bounds. */
export async function readBaseLookupDemand(reader: BaseResolutionReader, lower = "", upper = "g") {
  const hashes: string[] = [];
  async function visit(prefix: string) {
    const page = await required<string | string[]>(reader, "lookupDemand:" + prefix);
    if (typeof page === "string") {
      for (const digit of page) {
        const child = prefix + digit;
        if (child < upper && (child >= lower || lower.startsWith(child))) await visit(child);
      }
    } else for (const h of page) if (h >= lower && h < upper) hashes.push(h);
  }
  if (lower < upper) await visit("");
  return hashes;
}

/** Page number and offset within this ordered directory form a resumable scan cursor. */
export const readBaseDirectory = (reader: BaseResolutionReader, page: number) =>
  required<[BaseEntityKind, string][]>(reader, "directory:" + page);
export async function* iterateBaseEntities(reader: BaseResolutionReader) {
  for (let i = 0; i < reader.summary.directories; i++) {
    for (const [kind, id] of await readBaseDirectory(reader, i))
      yield await required<StoredBaseEntity>(reader, address(kind, id));
  }
}
/** The resolved fields used by graph consumers. A conflicted side has no resolved value. */
export interface BaseDifferenceSide<K extends BaseEntityKind = BaseEntityKind> {
  value?: ResolvedGraph[K][number];
  chain?: BaseEntityEntry["chain"];
  propertyRanks?: BaseEntityEntry["propertyRanks"];
  propertyChains?: BaseEntityEntry["propertyChains"];
  conflicted?: true;
}
export type BaseEntityDifference = {
  [K in BaseEntityKind]: {
    kind: K;
    id: EntityId<K>;
    before: BaseDifferenceSide<K> | null;
    after: BaseDifferenceSide<K> | null;
  };
}[BaseEntityKind];
interface ScanPosition {
  directory: number;
  offset: number;
  keys?: [BaseEntityKind, string][];
  partial?: { json: string; next: number };
  head?: { kind: BaseEntityKind; id: string; side: BaseDifferenceSide | null };
}
/** JSON continuation belonging to this ordered pair of immutable readers. */
export interface BaseDifferenceCursor {
  before: ScanPosition;
  after: ScanPosition;
}
function scan(reader: BaseResolutionReader, start: ScanPosition, budget: number) {
  const pos = { ...start };
  async function read<T>(key: string): Promise<T | undefined> {
    let { json, next } = pos.partial ?? { json: "", next: 0 };
    while (budget > 0) {
      budget--;
      const page = await reader.page(next ? key + ":" + next : key);
      if (!page) throw new PatchCompileError("invalid-bundle", "missing base resolution page " + key);
      json += page.fragment;
      if (!page.more) {
        delete pos.partial;
        return JSON.parse(json);
      }
      pos.partial = { json, next: ++next };
    }
  }
  async function ready() {
    if (pos.head || pos.directory === reader.summary.directories) return true;
    if (!pos.keys) {
      const keys = await read<[BaseEntityKind, string][]>("directory:" + pos.directory);
      if (!keys) return false;
      pos.keys = keys;
    }
    const key = pos.keys[pos.offset];
    if (!key) throw new PatchCompileError("invalid-bundle", "missing base directory entry");
    const [kind, id] = key;
    const entity = await read<BaseEntityEntry>(address(kind, id));
    if (!entity) return false;
    const { value, chain, propertyChains, propertyRanks } = entity;
    const side = entity.conflicted
      ? { conflicted: true as const }
      : value
        ? {
            value,
            ...(chain && { chain }),
            ...(propertyChains && { propertyChains }),
            ...(propertyRanks && { propertyRanks }),
          }
        : null;
    pos.head = { kind, id, side };
    if (++pos.offset === pos.keys.length) {
      delete pos.keys;
      pos.directory++;
      pos.offset = 0;
    }
    return true;
  }
  return { pos, ready };
}
/** Merge two ordered directories. Each step makes at most pageLimit physical reads per
 * reader, including fragments of a single large entity or directory across steps. */
export async function diffBaseResolutions(
  before: BaseResolutionReader,
  after: BaseResolutionReader,
  cursor: BaseDifferenceCursor | null = null,
  pageLimit = 16,
): Promise<{ changes: BaseEntityDifference[]; cursor: BaseDifferenceCursor | null }> {
  if (!Number.isSafeInteger(pageLimit) || pageLimit < 1) throw new RangeError("expected a positive page limit");
  const start = { directory: 0, offset: 0 };
  const a = scan(before, cursor?.before ?? start, pageLimit);
  const b = scan(after, cursor?.after ?? start, pageLimit);
  const changes: BaseEntityDifference[] = [];
  while ((await a.ready()) && (await b.ready())) {
    const x = a.pos.head,
      y = b.pos.head;
    if (!x && !y) return { changes, cursor: null };
    const key = (h: NonNullable<typeof x>) => h.kind + "\0" + h.id;
    const old = x && (!y || key(x) <= key(y)) ? x : null;
    const next = y && (!x || key(y) <= key(x)) ? y : null;
    const entity = old ?? next;
    if (!entity) throw new Error("empty base difference head");
    if (old) delete a.pos.head;
    if (next) delete b.pos.head;
    if (canonicalJson(old?.side ?? null) !== canonicalJson(next?.side ?? null))
      // Both selected directory heads have the same kind and id.
      // eslint-disable-next-line typescript/consistent-type-assertions
      changes.push({
        kind: entity.kind,
        id: entity.id,
        before: old?.side ?? null,
        after: next?.side ?? null,
      } as BaseEntityDifference);
  }
  return { changes, cursor: { before: a.pos, after: b.pos } };
}
export function operationEntity(op: SemanticOperation): [BaseEntityKind, string] {
  switch (op.kind) {
    case "add-node":
      return ["nodes", op.node.id];
    case "add-edge":
      return ["edges", op.edge.id];
    case "add-metadata-set":
      return ["metadataSets", op.metadataSet.id];
    case "define-tag":
      return ["tags", op.tag.name];
    case "remove-material":
      return ["materials", materialKey(op)];
    case "edit-material":
    case "add-material":
      return ["materials", materialKey(op.material)];
    case "mask-contribution": {
      const e = op.mask.entity;
      return e.kind === "material"
        ? ["materials", materialKey(e)]
        : [e.kind === "node" ? "nodes" : e.kind === "edge" ? "edges" : "metadataSets", e.id];
    }
  }
}
function inherited(
  rev: PatchRevision,
  i: number,
  operation: SemanticOperation,
  previous: Contributions,
  scope?: Export,
): Contributions[number] {
  const provenance = { patch: rev.ref, operationIndex: i };
  const inheritedSubjects: NonNullable<Contributions[number]["inheritedSubjects"]> = [];
  if (operation.kind === "add-metadata-set")
    for (const { provenance: p } of previous)
      for (const [owner, ops] of scope ?? []) {
        if (owner.ref.identity !== p.patch.identity || owner.ref.digest !== p.patch.digest) continue;
        const local = ops.get(p.operationIndex);
        if (local?.kind === "add-metadata-set") inheritedSubjects.push([p, local.metadataSet.subjects]);
      }
  return { provenance, operation, ...(inheritedSubjects.length && { inheritedSubjects }) };
}
function exportContributions(path: Export, order: readonly ExactPatchRef[], scopes: ReadonlyMap<string, Export>) {
  const rows = new Map<string, Contributions>();
  const owners = new Map([...path.keys()].map((r) => [exactPatchRefKey(r.ref), r]));
  for (const ref of order) {
    const key = exactPatchRefKey(ref),
      rev = owners.get(key);
    if (!rev) continue;
    for (const [i, op] of [...(path.get(rev) ?? [])].sort(([a], [b]) => a - b)) {
      if (op.kind === "mask-contribution") continue;
      const id = operationEntity(op).join("\0"),
        chain = rows.get(id) ?? [];
      chain.push(inherited(rev, i, op, chain, scopes.get(key)));
      rows.set(id, chain);
    }
  }
  return rows;
}
const serializeError = ({ code, message, contributionPatch, material }: PatchCompileError): Refusal => ({
  code,
  message,
  ...(contributionPatch && { contributionPatch }),
  ...(material && { material }),
});
type SynthesizedResolution = {
  overrides: ReadonlyMap<string, PatchManifest>;
  staleMasks: readonly ExactContributionMask[];
};

export async function deriveBaseResolution(
  set: BaseSet,
  store: SparsePatchStore,
  synthesized?: SynthesizedResolution,
): Promise<StoredBaseResolution> {
  const pages: [string, BaseResolutionPage][] = [];
  const summary = await writeBaseResolution(
    set,
    store,
    (index, page) => {
      pages.push([index, page]);
    },
    undefined,
    synthesized,
  );
  return { summary, pages };
}

type ResolvedBaseRows = {
  patchMetadata: ResolvedGraph["patchMetadata"];
  entries: Iterable<BaseEntityEntry>;
  hasValue: (kind: BaseEntityKind, id: string) => boolean;
};

/**
 * Resolve a base set from the closure its bases reach and lay it out for point reads:
 * per entity, its selected contributions (masked ones included), the masks naming it and its
 * resolved value; reverse indexes; and the state page. Refusals a Notebook's own operations could
 * repair are recorded in the state instead of thrown; any other refusal throws. A variant prefix
 * passes the manifests it synthesizes as overrides, and the stale masks their rebasing recorded.
 */
export async function writeBaseResolution(
  set: BaseSet,
  store: SparsePatchStore,
  emit: (index: string, page: BaseResolutionPage) => void | Promise<void>,
  inspect?: (rows: ResolvedBaseRows) => Promise<void>,
  synthesized?: SynthesizedResolution,
): Promise<BaseResolutionSummary> {
  const { ref, packed } = baseSetTerminal(set);
  const source: SparsePatchStore = {
    getManifest: async (d) => (d === ref.digest ? packed.manifest : store.getManifest(d)),
    getChunk: async (d, owner) => (owner === ref.digest ? packed.chunks.get(d) : store.getChunk(d, owner)),
  };
  const { count, put } = resolutionWriter(emit);
  const inspected: Iterable<readonly [string, unknown]>[] = [];
  const entries = new Map<string, BaseEntityEntry>(),
    indexes = new Map<string, Set<string>>();
  function entry(kind: BaseEntityKind, id: string) {
    const k = kind + "\0" + id;
    let e = entries.get(k);
    if (!e) entries.set(k, (e = { kind, id, contributions: [], masks: [], targets: [] }));
    return e;
  }
  function index(name: BaseIndex, key: string, id: string) {
    const k = address(name, key);
    const values = indexes.get(k) ?? new Set<string>();
    values.add(id);
    indexes.set(k, values);
  }
  const takes: StoredBaseTake[] = [];
  const sensitiveEntities = new Map<string, [BaseEntityKind, string]>();
  const refusals: BaseResolutionState["refusals"] = [];
  let cycleRegion: readonly string[] = [];
  const patchBases: Record<string, readonly BaseRef[]> = {};
  const scopes = new Map<string, Export>();
  // Each revision's operations as the inspection read them: Material headers, with the bodies
  // its replay hydrated wherever a root's path reaches them.
  const closure = new Map<string, SemanticOperation[]>();
  const selection = sparseNotebookSelection(packed.manifest);
  // Inspection is synchronous. Capture producers over its replay state, then pull rows with
  // backpressure; serializing into a queue here would retain every page until replay returns.
  function* takenRows(
    baseIndex: number,
    base: BaseRef,
    graph: ResolvedGraph,
    path: Export,
    empty: Export,
    scopes: ReadonlyMap<string, Export>,
  ): Generator<readonly [string, unknown]> {
    const include = typeof base.take === "object" && base.take.kind === "needed" ? base.take.include : undefined;
    const maskSensitive = !!include && maskSensitiveQuery(include);
    if (maskSensitive) {
      for (const [key, chain] of exportContributions(empty, graph.patchOrder, scopes))
        yield [latent(baseIndex, "empty", key), chain];
      for (const ops of empty.values())
        for (const op of ops.values()) {
          if (op.kind === "mask-contribution") continue;
          const entity = operationEntity(op);
          sensitiveEntities.set(entity.join("\0"), entity);
        }
    }
    const contributions = exportContributions(path, graph.patchOrder, scopes);
    const row = (kind: BaseEntityKind, id: string) => contributions.get(kind + "\0" + id) ?? [];
    const page = <K extends keyof LatentEntries>(kind: K, id: string, value: LatentEntries[K]) =>
      [latent(baseIndex, kind, id), value] as const;
    const reverse = new Map<string, unknown[]>();
    const add = <K extends keyof LatentIndexes>(kind: K, id: string, value: LatentIndexes[K]) => {
      const key = latent(baseIndex, kind, id),
        values = reverse.get(key) ?? [];
      values.push(value);
      reverse.set(key, values);
    };
    const only = typeof base.take === "object" && base.take.kind === "only";
    const includedMaterials = new Set<string>();
    if (include)
      for (const ops of empty.values())
        for (const op of ops.values())
          if (op.kind === "add-material" || op.kind === "edit-material")
            includedMaterials.add(materialKey(op.material));
    for (const m of graph.materials) {
      const id = materialKey(m);
      yield page("materials", id, {
        ...(maskSensitive && { about: m.about }),
        contributions: row("materials", id),
        dependsOn: m.dependsOn ?? [],
      });
      if (!only) {
        const about = new Set(m.about);
        // Widen every projected operation of an included Material. A mask on its
        // latest edit can expose an earlier about list during Notebook replay.
        if (includedMaterials.has(id))
          for (const { operation: op } of row("materials", id))
            if (op.kind === "add-material" || op.kind === "edit-material")
              for (const n of op.material.about) about.add(n);
        for (const n of about) add("latentMaterialsByAbout", n, id);
      }
      if (maskSensitive)
        for (const d of new Set(m.dependsOn?.map(materialKey))) add("latentMaterialsByDependency", d, id);
    }
    if (!only) {
      const fragment = include && evaluateBaseQuery(graph, include);
      const nodes = fragment?.nodes ?? new Set<NodeId>();
      const edges = new Set<EdgeId>();
      if (maskSensitive) yield [latent(baseIndex, "includeNodes", ""), [...nodes]];
      const links = new Map<NodeId, LatentEntries["nodes"]>(
        graph.nodes.map((n) => [
          n.id,
          {
            contributions: row("nodes", n.id),
            incomingEdges: [],
            ...(include && { outgoingEdges: [] }),
            ...(nodes.has(n.id) && { inInclude: true }),
          },
        ]),
      );
      const chains = new Map(graph.provenance.edges);
      for (const { id, from, to } of graph.edges) {
        const provenance = (chains.get(id) ?? []).map((p) => contributionKey(p.patch, p.operationIndex));
        links.get(to)?.incomingEdges.push({ id, from, provenance });
        links.get(from)?.outgoingEdges?.push({ id, to, provenance });
        if (nodes.has(from) && nodes.has(to)) edges.add(id);
        yield page("edges", id, {
          from,
          to,
          contributions: row("edges", id),
          ...(edges.has(id) && { inInclude: true }),
        });
      }
      for (const [id, node] of links) yield page("nodes", id, node);
      for (const { id, subjects } of graph.metadataSets) {
        yield page("metadataSets", id, { subjects, contributions: row("metadataSets", id) });
        for (const key of new Set(subjects.map(metadataSubjectKey))) add("latentSetsBySubject", key, id);
      }
      for (const tag of graph.tags) {
        for (const id of tag.nodes) add("latentTagsByNode", id, tag.name);
        for (const id of tag.edges) add("latentTagsByEdge", id, tag.name);
        const inInclude =
          fragment?.tags.has(tag.name) || tag.nodes.some((n) => nodes.has(n)) || tag.edges.some((e) => edges.has(e));
        const members = tagMembersFragment(graph, tag.name, tag);
        yield page("tags", tag.name, {
          nodes: tag.nodes,
          edges: tag.edges,
          metadataSets: tag.metadataSets,
          fragmentNodes: [...members.nodes],
          ...(maskSensitive && { fragmentTags: [...members.tags] }),
          ...(inInclude && { inInclude: true }),
        });
      }
      for (const chain of contributions.values())
        for (const { operation, provenance } of chain) {
          if (operation.kind !== "define-tag") continue;
          for (const kind of ["nodes", "edges", "metadataSets"] as const)
            for (const id of new Set<string>(operation.tag[kind]))
              add("latentDefineTagsByMember", kind + "\0" + id, { tagName: operation.tag.name, provenance });
        }
    }
    yield* reverse;
  }
  function* staticRows(path: Export, order: readonly ExactPatchRef[], scopes: ReadonlyMap<string, Export>) {
    const rows = exportContributions(path, order, scopes);
    for (const [key, [kind, id]] of sensitiveEntities)
      yield [address("static:" + kind, id), rows.get(key) ?? []] as const;
  }
  function* targetRows(rev: PatchRevision) {
    const ops = rev.delta.operations;
    for (let start = 0; start < ops.length; start += targetsPerPage) {
      const targets: Record<number, BaseMaskTarget> = {};
      for (let offset = 0; offset < targetsPerPage && start + offset < ops.length; offset++) {
        const op = ops[start + offset];
        if (!op) continue;
        targets[offset] = op.kind === "mask-contribution" || op.kind === "define-tag" ? "other" : operationEntity(op);
      }
      if (Object.keys(targets).length) yield [targetPage(rev.ref, start / targetsPerPage), targets] as const;
    }
  }
  const { graph, staleMasks: graphStaleMasks } = await inspectSparseBase(
    ref,
    source,
    selection,
    {
      taken(baseIndex, base, graph, path, empty, scopes) {
        const include = typeof base.take === "object" && base.take.kind === "needed" ? base.take.include : undefined;
        takes.push({ baseIndex, base, maskSensitive: !!include && maskSensitiveQuery(include) });
        inspected.push(takenRows(baseIndex, base, graph, path, empty, scopes));
      },
      staticExport(path, order, scopes) {
        inspected.push(staticRows(path, order, scopes));
      },
      revision(rev, scope) {
        if (scope) scopes.set(exactPatchRefKey(rev.ref), scope);
        patchBases[exactPatchRefKey(rev.ref)] = rev.bases;
        closure.set(exactPatchRefKey(rev.ref), [...rev.delta.operations]);
        inspected.push(targetRows(rev));
        rev.delta.operations.forEach((op, i) => {
          if (op.kind === "mask-contribution" || op.kind === "define-tag") return;
          const [kind, id] = operationEntity(op);
          entry(kind, id).targets.push({
            provenance: { patch: rev.ref, operationIndex: i },
            ...((op.kind === "add-material" || op.kind === "edit-material") &&
              takes.length > 0 && { about: op.material.about }),
            ...(op.kind === "add-metadata-set" && {
              subjects: op.metadataSet.subjects,
              properties: Object.keys(op.metadataSet.properties),
            }),
            operation: op,
          });
        });
        for (const label of discoveryTags(rev.metadata.properties)) {
          for (const [owner, ops] of scope ?? [])
            for (const i of ops.keys())
              index(
                "discoveryByContribution",
                contributionKey(owner.ref, i),
                "patch:" + rev.ref.identity + ":" + label,
              );
        }
      },
      operation(rev, i, operation, scope) {
        const [kind, id] = operationEntity(operation),
          e = entry(kind, id);
        const authored = closure.get(exactPatchRefKey(rev.ref));
        const header = authored?.[i];
        if (
          authored &&
          header?.kind === operation.kind &&
          (operation.kind === "add-material" || operation.kind === "edit-material") &&
          (header.kind === "add-material" || header.kind === "edit-material")
        )
          authored[i] = { ...operation, material: { ...operation.material, about: header.material.about } };
        if (operation.kind === "mask-contribution") {
          e.masks.push(operation.mask);
          return;
        }
        if (operation.kind === "add-metadata-set") {
          for (const s of operation.metadataSet.subjects) index("setsBySubject", metadataSubjectKey(s), id);
        } else if (operation.kind === "add-edge") {
          index("edgesByEndpoint", operation.edge.from, id);
          index("edgesByEndpoint", operation.edge.to, id);
        } else if (operation.kind === "add-material" || operation.kind === "edit-material") {
          if (Array.isArray(operation.material.about))
            for (const n of operation.material.about) index("materialsByAbout", n, id);
          for (const d of operation.material.dependsOn ?? []) index("materialsByDependency", materialKey(d), id);
        } else if (operation.kind === "define-tag") {
          for (const [subject, ids] of [
            ["nodes", operation.tag.nodes],
            ["edges", operation.tag.edges],
            ["metadataSets", operation.tag.metadataSets],
          ] as const)
            for (const member of ids) index("tagsBySubject", subject + "\0" + member, id);
        }
        e.contributions.push(inherited(rev, i, operation, e.contributions, scope));
      },
      cycle(error, region) {
        cycleRegion = region;
        refusals.push({ kind: "materials", id: region[0] ?? "", error: serializeError(error) });
      },
      refusal(kind, id, error) {
        refusals.push({ kind, id, error: serializeError(error) });
      },
    },
    synthesized?.overrides,
  );
  for (const rows of inspected) for (const [key, value] of rows) await put(key, value);
  inspected.length = 0;
  for (const root of patchBases[exactPatchRefKey(ref)] ?? []) {
    const scope = scopes.get(exactPatchRefKey(root));
    if (!scope) continue;
    const exported: Record<string, [number, SemanticOperation][]> = {};
    for (const [owner, ops] of scope) exported[exactPatchRefKey(owner.ref)] = [...ops].sort(([a], [b]) => a - b);
    await put(address("export", exactPatchRefKey(root)), exported);
  }
  scopes.clear();
  await put(
    "closure",
    graph.patchOrder.slice(0, -1).map((r) => closure.get(exactPatchRefKey(r)) ?? []),
  );
  closure.clear();
  const staleMasks = [...graphStaleMasks, ...(synthesized?.staleMasks ?? [])];
  const lookup = [...(await sparseLookupDemand(ref, source, selection, synthesized?.overrides))].sort();
  await storeLookupDemand(put, "", lookup);
  const { patchMetadata, patchOrder, terminal } = graph;
  for (const kind of ["edges", "nodes", "metadataSets", "materials", "tags"] as const) {
    for (const value of graph[kind]) {
      const id = "name" in value ? value.name : "playground" in value ? materialKey(value) : value.id;
      entry(kind, id).value = value;
    }
    if (kind !== "tags") for (const [id, chain] of graph.provenance[kind]) entry(kind, id).chain = chain;
  }
  for (const tag of graph.tags) for (const id of tag.nodes) index("resolvedTagsByNode", id, tag.name);
  const incoming = new Map<NodeId, ResolvedGraph["edges"][number][]>();
  for (const edge of graph.edges) {
    const edges = incoming.get(edge.to);
    if (edges) edges.push(edge);
    else incoming.set(edge.to, [edge]);
  }
  for (const [node, edges] of incoming) await put(address("prerequisites", node), edges);
  const openingViolations: OpeningTarget[] = [];
  validateAuthoredOpenings(graph, (target) => openingViolations.push(target));
  await put("openingViolations", openingViolations);
  const ranks = new Map(patchOrder.map((p, i) => [exactPatchRefKey(p), i]));
  for (const [id, properties] of graph.provenance.metadataProperties) {
    const e = entry("metadataSets", id);
    e.propertyChains = properties;
    e.propertyRanks = Object.fromEntries(
      Object.entries(properties).flatMap(([key, chain]) => {
        const source = chain.at(-1);
        return source ? [[key, ranks.get(exactPatchRefKey(source.patch)) ?? -1]] : [];
      }),
    );
  }
  for (const e of entries.values())
    for (const target of e.targets) {
      const { patch, operationIndex } = target.provenance;
      const op = target.operation && maskComparable(operationIndex, target.operation);
      const kept = e.contributions.find(
        ({ provenance: p }) => p.operationIndex === operationIndex && sameExactPatchRef(p.patch, patch),
      )?.operation;
      if (!op || (kept && canonicalJson(maskComparable(operationIndex, kept)) === canonicalJson(op)))
        delete target.operation;
      else target.operation = op;
    }
  for (const { kind, id } of refusals) entry(kind, id).conflicted = true;
  // Inspection visits the same terminal checks in replay order and continues after each refusal.
  const firstError = refusals[0]?.error;
  // Replay order follows the first contribution, even when that contribution is masked.
  const firsts: [string, ContributionProvenance][] = [];
  for (const [key, e] of entries) {
    const first = e.contributions[0]?.provenance,
      active = e.chain?.[0];
    if (
      first &&
      active &&
      contributionKey(first.patch, first.operationIndex) !== contributionKey(active.patch, active.operationIndex)
    )
      firsts.push([key, first]);
  }
  const compact = remapProvenance(graph.provenance, (p): PackedSource => [
    sourceAt(ranks.get(exactPatchRefKey(p.patch))),
    p.operationIndex,
  ]);
  const storedMetadata = Object.fromEntries(
    Object.entries(patchMetadata).map(([id, metadata]) => [id, detachMissionSuggestions(metadata)]),
  );
  await put("graph", {
    ...graph,
    patchMetadata: storedMetadata,
    provenance: compact,
    firsts,
    ...(firstError && { firstError }),
  });
  await put("state", {
    terminal,
    patchOrder,
    patchMetadata: storedMetadata,
    patchBases,
    staleMasks,
    cycleRegion,
    refusals,
    ...(takes.length && { takes }),
    ...(firstError && { firstError }),
  } satisfies BaseResolutionState);
  const keys = [...entries.keys()].sort(),
    size = 128;
  const row = (key: string) => {
    const entry = entries.get(key);
    if (!entry) throw new Error("lost base entity " + key);
    return entry;
  };
  await inspect?.({
    patchMetadata,
    entries: (function* () {
      for (const key of keys) yield row(key);
    })(),
    hasValue: (kind, id) => !!entries.get(kind + "\0" + id)?.value,
  });
  for (let i = 0; i < keys.length; i += size) {
    const directory: [BaseEntityKind, string][] = [];
    for (const key of keys.slice(i, i + size)) {
      const e = row(key);
      directory.push([e.kind, e.id]);
      await put(address(e.kind, e.id), e);
      entries.delete(key);
    }
    await put("directory:" + i / size, directory);
  }
  await storeBaseIndexes(put, indexes);
  return { version: BASE_RESOLUTION_VERSION, directories: Math.ceil(keys.length / size), pages: count() };
}
/**
 * The base set's whole resolved graph, as an empty Notebook over it reads it (its terminal is
 * baseSetTerminal's), or the error that Notebook's resolution throws. For readers that return the
 * whole graph; acceptance reads only what its delta touches.
 */
export async function readBaseGraph(reader: BaseResolutionReader): Promise<ResolvedGraph> {
  const { graph, firstError } = await readBaseGraphSnapshot(reader);
  if (firstError)
    throw new PatchCompileError(firstError.code, firstError.message, firstError.contributionPatch, firstError.material);
  return { ...graph, patchMetadata: await readBasePatchMetadata(reader, graph) };
}

async function readDetachedMetadata(
  reader: BaseResolutionReader,
  ref: ExactPatchRef,
  metadata: PatchRevision["metadata"],
) {
  if (!detachedMissionSuggestions(metadata)) return metadata;
  const authored = await reader.manifest?.(ref);
  if (!authored) throw new PatchCompileError("invalid-bundle", "Missing exact Mission suggestions manifest");
  return restoreMissionSuggestions(metadata, authored.metadata);
}

export async function readBasePatchMetadata(
  reader: BaseResolutionReader,
  { patchMetadata, patchOrder }: Pick<ResolvedGraph, "patchMetadata" | "patchOrder">,
): Promise<ResolvedGraph["patchMetadata"]> {
  const detached = patchOrder.filter(({ identity }) => detachedMissionSuggestions(sourceAt(patchMetadata[identity])));
  if (!detached.length) return patchMetadata;
  const result = { ...patchMetadata };
  await Promise.all(
    detached.map(async (ref) => {
      result[ref.identity] = await readDetachedMetadata(reader, ref, sourceAt(patchMetadata[ref.identity]));
    }),
  );
  return result;
}

function sourceAt<T>(value: T | undefined): T {
  if (value === undefined) throw new PatchCompileError("invalid-bundle", "missing graph provenance source");
  return value;
}
type PackedSource = [patchOrderIndex: number, operationIndex: number];
type Chains<I, P> = readonly (readonly [I, readonly P[]])[];
type Provenance<P> = {
  [K in keyof ResolvedGraph["provenance"]]: K extends "metadataProperties"
    ? readonly (readonly [EntityId<"metadataSets">, Readonly<Record<string, readonly P[]>>])[]
    : Chains<ResolvedGraph["provenance"][K][number][0], P>;
};
function remapProvenance<A, B>(provenance: Provenance<A>, map: (p: A) => B): Provenance<B> {
  const chains = <I>(entries: Chains<I, A>) => entries.map(([id, chain]) => [id, chain.map(map)] as const);
  return {
    nodes: chains(provenance.nodes),
    edges: chains(provenance.edges),
    materials: chains(provenance.materials),
    metadataSets: chains(provenance.metadataSets),
    metadataProperties: provenance.metadataProperties.map(([id, props]) => [
      id,
      Object.fromEntries(Object.entries(props).map(([key, chain]) => [key, chain.map(map)])),
    ]),
  };
}
export async function readBaseGraphSnapshot(reader: BaseResolutionReader) {
  const { firstError, firsts, provenance, ...fields } = await required<
    Omit<ResolvedGraph, "provenance"> & {
      provenance: Provenance<PackedSource>;
      firstError?: Refusal;
      firsts: [string, ContributionProvenance][];
    }
  >(reader, "graph");
  const graph: ResolvedGraph = {
    ...fields,
    provenance: remapProvenance(provenance, ([index, operationIndex]) => ({
      patch: sourceAt(fields.patchOrder[index]),
      operationIndex,
    })),
  };
  return { graph, firsts, firstError };
}
