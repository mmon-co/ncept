import { canonicalJson } from "../digest.js";
import type { Export } from "./base-export.js";
import {
  deriveBaseResolution,
  iterateBaseEntities,
  readBaseResolutionState,
  type BaseEntityKind,
  type BaseResolutionReader,
  type BaseSet,
} from "./base-resolution.js";
import { PatchCompileError } from "./errors.js";
import { unpackPatchContentAsync, type PatchManifest } from "./merkle.js";
import {
  exactPatchRefKey,
  type BaseRef,
  type ExactPatchRef,
  type PatchContent,
  type PatchRevision,
  type SemanticOperation,
} from "./model.js";
import type { PreparedNotebookReplay } from "./notebook-overlay.js";
import { emptyPatch } from "./release.js";
import { orderRevisions, resolveBundleUncached } from "./resolve.js";
import { readSparseManifest, sparseTakeDemand, type PreparedBasePath, type SparsePatchStore } from "./sparse.js";

/**
 * What a Notebook over a stored base set needs prepared before its overlay can replay partial
 * bases: every edge from a non-terminal partial revision to a stored revision, with the demand
 * its take narrows by, and the stored revisions' order when the mixed replay changes it. It is
 * computed from content-addressed manifests and chunks, so it names a shared derivation.
 */
export interface NotebookReplayRequest {
  /** The Notebook's direct bases: they select every identity. */
  readonly selection: readonly ExactPatchRef[];
  readonly edges: readonly {
    readonly owner: ExactPatchRef;
    readonly baseIndex: number;
    /** As authored, take included; selection picks the stored revision. */
    readonly base: BaseRef;
    readonly demand: readonly SemanticOperation[];
  }[];
  /** Stored revisions in the mixed replay's order, present only when it differs from the set's. */
  readonly order?: readonly ExactPatchRef[];
}

const plain = ({ identity, digest }: ExactPatchRef): ExactPatchRef => ({ identity, digest });

/** Reads the Notebook's manifest, its partial manifests, and each edge owner's structure and headers.
 * For an incomplete reading, pass the same available roots as resolveWithheldNotebookOverlay;
 * the replay then starts from them instead of the Notebook's manifest. */
export async function notebookReplayRequest(
  terminal: ExactPatchRef,
  store: SparsePatchStore,
  base: BaseResolutionReader,
  availableBases?: readonly BaseRef[],
  readingBases?: readonly BaseRef[],
): Promise<NotebookReplayRequest | undefined> {
  const state = await readBaseResolutionState(base);
  const stored = state.patchOrder.slice(0, -1);
  const held = new Set(stored.map(exactPatchRefKey));
  const bases = readingBases ?? availableBases ?? (await readSparseManifest(store, terminal)).bases;
  if (bases.every((b) => held.has(exactPatchRefKey(b)))) return undefined;
  const selection = new Map(bases.map((b) => [b.identity, plain(b)]));
  const select = (b: BaseRef) => selection.get(b.identity) ?? plain(b);
  const sparse = new Map<string, PatchRevision>();
  const edges: NotebookReplayRequest["edges"][number][] = [];
  async function visit(ref: ExactPatchRef, isTerminal: boolean) {
    const key = exactPatchRefKey(ref);
    if (sparse.has(key) || held.has(key)) return;
    const m = await readSparseManifest(store, ref);
    const direct = isTerminal ? bases : m.bases;
    sparse.set(key, { ref: plain(ref), metadata: m.metadata, bases: direct, delta: { operations: [] } });
    let demand: SemanticOperation[] | undefined;
    for (const [baseIndex, b] of direct.entries()) {
      if (!held.has(exactPatchRefKey(select(b)))) await visit(select(b), false);
      else if (!isTerminal)
        edges.push({
          owner: plain(ref),
          baseIndex,
          base: b,
          demand: (demand ??= await sparseTakeDemand(store, ref, m)),
        });
    }
  }
  const roots = availableBases ? bases : [terminal];
  for (const root of roots) await visit(root, !availableBases);
  const whole = stored.map((ref): PatchRevision => {
    const metadata = state.patchMetadata[ref.identity],
      bases = state.patchBases[exactPatchRefKey(ref)];
    if (!metadata || !bases) throw new Error("Missing Notebook overlay source");
    return { ref, metadata, bases: bases.map(plain), delta: { operations: [] } };
  });
  const order = orderRevisions({ terminal, revisions: [...sparse.values(), ...whole] }, roots, selection)
    .revisions.map((r) => r.ref)
    .filter((r) => held.has(exactPatchRefKey(r)));
  const reordered = order.some((r, i) => exactPatchRefKey(r) !== exactPatchRefKey(stored[i] ?? r));
  return { selection: [...selection.values()], edges, ...(reordered && { order }) };
}

/**
 * Prepare a request from the stored set's whole closures alone: each edge's export narrowed by
 * its own take, and the stored rows whose result changes with the mixed order.
 */
export async function prepareNotebookReplay(
  set: BaseSet,
  request: NotebookReplayRequest,
  store: SparsePatchStore,
  overrides?: ReadonlyMap<string, PatchManifest>,
): Promise<PreparedNotebookReplay> {
  const selection = new Map(request.selection.map((ref) => [ref.identity, ref]));
  const contents = new Map<string, PatchContent>();
  async function closure(ref: ExactPatchRef, into: Map<string, PatchRevision>) {
    const key = exactPatchRefKey(ref);
    if (into.has(key)) return;
    const override = overrides?.get(key);
    const contentKey = override ? key : ref.digest;
    let content = contents.get(contentKey);
    if (!content) {
      const m = override ?? (await readSparseManifest(store, ref));
      content = await unpackPatchContentAsync(m, async (d) => {
        const chunk = await store.getChunk(d, ref.digest);
        if (!chunk) throw new PatchCompileError("invalid-bundle", "missing stored Patch chunk: " + d);
        return chunk;
      });
      contents.set(contentKey, content);
    }
    into.set(key, { ...content, ref: plain(ref) });
    for (const b of content.bases) await closure(selection.get(b.identity) ?? plain(b), into);
  }
  const stop = Symbol();
  const paths: PreparedBasePath[] = [];
  for (const edge of request.edges) {
    const revisions = new Map<string, PatchRevision>();
    await closure(selection.get(edge.base.identity) ?? plain(edge.base), revisions);
    const owner: PatchRevision = { ...emptyPatch(), ref: edge.owner, bases: [edge.base] };
    let path: Export | undefined;
    try {
      resolveBundleUncached(
        { terminal: owner.ref, revisions: [...revisions.values(), owner] },
        undefined,
        undefined,
        undefined,
        selection,
        [],
        {
          demand: (r) => (r === owner ? edge.demand : r.delta.operations),
          plan(p) {
            path = p;
            throw stop;
          },
        },
      );
    } catch (e) {
      if (e !== stop) throw e;
    }
    if (!path) throw new PatchCompileError("invalid-bundle", "unplanned prepared export");
    paths.push(preparedPath(edge, path, owner));
  }
  return { paths, reorderedRows: request.order ? await reorderedRows(set, request.order, store, overrides) : [] };
}

function preparedPath(
  { owner, baseIndex }: NotebookReplayRequest["edges"][number],
  path: Export,
  self: PatchRevision,
): PreparedBasePath {
  const byKey = new Map([...path.keys()].map((r) => [exactPatchRefKey(r.ref), r]));
  const targets = new Map<PatchRevision, Set<number>>();
  for (const ops of path.values())
    for (const op of ops.values())
      if (op.kind === "mask-contribution") {
        const target = byKey.get(exactPatchRefKey(op.mask.source));
        if (target && !path.get(target)?.has(op.mask.operationIndex))
          targets.set(target, (targets.get(target) ?? new Set()).add(op.mask.operationIndex));
      }
  return {
    owner,
    baseIndex,
    revisions: [...path]
      .filter(([r]) => r !== self)
      .map(([r, ops]) => {
        const operations: PreparedBasePath["revisions"][number]["operations"][number][] = [...ops].map(
          ([index, operation]) => {
            const authored = r.delta.operations[index];
            const narrowed = authored && canonicalJson(authored) !== canonicalJson(operation);
            return { index, operation, ...(narrowed && { original: authored }) };
          },
        );
        for (const index of targets.get(r) ?? []) {
          const operation = r.delta.operations[index];
          if (operation) operations.push({ index, operation, targetOnly: true });
        }
        return { ref: r.ref, operations: operations.sort((a, b) => a.index - b.index) };
      }),
  };
}

/** Rows holding contributions of two stored revisions the mixed replay applies in the other order. */
async function reorderedRows(
  set: BaseSet,
  order: readonly ExactPatchRef[],
  store: SparsePatchStore,
  overrides?: ReadonlyMap<string, PatchManifest>,
) {
  const resolution = await deriveBaseResolution(set, store, overrides && { overrides, staleMasks: [] });
  const pages = new Map(resolution.pages);
  const reader: BaseResolutionReader = { summary: resolution.summary, page: async (i) => pages.get(i) };
  const storedRank = new Map(
    (await readBaseResolutionState(reader)).patchOrder.map((r, i) => [exactPatchRefKey(r), i] as const),
  );
  const mixedRank = new Map(order.map((r, i) => [exactPatchRefKey(r), i] as const));
  const flipped = (a: string, b: string) =>
    (storedRank.get(a) ?? 0) < (storedRank.get(b) ?? 0) && (mixedRank.get(a) ?? 0) > (mixedRank.get(b) ?? 0);
  const reordered = new Set<string>();
  for (const a of storedRank.keys())
    for (const b of storedRank.keys())
      if (flipped(a, b)) {
        reordered.add(a);
        reordered.add(b);
      }
  const rows: { kind: BaseEntityKind; id: string }[] = [];
  for await (const entry of iterateBaseEntities(reader)) {
    const keys = [...new Set(entry.contributions.map((c) => exactPatchRefKey(c.provenance.patch)))];
    // Metadata precedence also crosses row boundaries, when two sets contribute the same
    // property to a Node. Expose those sets to overlay consumers even if their own value is unchanged.
    if (
      keys.some((a) => keys.some((b) => flipped(a, b))) ||
      (entry.kind === "metadataSets" && keys.some((a) => reordered.has(a)))
    )
      rows.push({ kind: entry.kind, id: entry.id });
  }
  return rows;
}
