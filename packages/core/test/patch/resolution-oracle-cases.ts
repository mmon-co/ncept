import type {
  BaseRef,
  PatchContent,
  BaseSet,
  ClosedPatchBundle,
  ExactPatchRef,
  SparsePatchStore,
  SparseResolutionOptions,
} from "../../src/patch";
import { sameExactPatchRef } from "../../src/patch/model";

export interface ResolutionCase {
  readonly authoredTerminal?: PatchContent;
  readonly terminal: ExactPatchRef;
  readonly bases: readonly BaseRef[];
  readonly store: SparsePatchStore;
  readonly options: SparseResolutionOptions;
}

export function selectedBasesOf({ bases, options }: ResolutionCase): readonly BaseRef[] {
  return bases.map((base) => ({ ...base, digest: options.selection?.get(base.identity)?.digest ?? base.digest }));
}

export async function baseSetOf(input: ResolutionCase): Promise<BaseSet> {
  // Lazy: the oracle preload loads this module first, and a static import of src/patch here
  // initializes its module cycle out of order (translation.ts reads PEDAGOGY_* before init).
  const { effectiveNotebookBases } = await import("../../src/patch");
  return { bases: effectiveNotebookBases(selectedBasesOf(input), input.options.selection?.aliases) };
}

const dense = new Map<ClosedPatchBundle, SparseResolutionOptions[]>();
const sparse = new Map<SparsePatchStore, { terminal: ExactPatchRef; options: SparseResolutionOptions }[]>();
let harvesting = true;

export function recordDense(bundle: ClosedPatchBundle, options: SparseResolutionOptions) {
  if (!harvesting) return;
  const inputs = dense.get(bundle) ?? [];
  if (
    !inputs.some(
      (o) =>
        o.selection === options.selection &&
        o.availablePlaygrounds === options.availablePlaygrounds &&
        o.roots === options.roots,
    )
  ) {
    inputs.push(options);
    dense.set(bundle, inputs);
  }
}

export function recordSparse(terminal: ExactPatchRef, store: SparsePatchStore, options: SparseResolutionOptions) {
  if (!harvesting) return;
  const inputs = sparse.get(store) ?? [];
  if (!inputs.some((o) => sameExactPatchRef(o.terminal, terminal) && o.options === options)) {
    inputs.push({ terminal, options });
    sparse.set(store, inputs);
  }
}

let corpus: Promise<readonly ResolutionCase[]> | undefined;

/** Read the corpus after the fixture tests finish, so extra store reads cannot change their assertions. */
export function harvestedResolutionCases(): Promise<readonly ResolutionCase[]> {
  return (corpus ??= Array.fromAsync(finishHarvest()));
}

async function* finishHarvest(): AsyncGenerator<ResolutionCase> {
  harvesting = false;
  const { sparseStoreFromContents, isPatchManifest, manifestDigest } = await import("../../src/patch");
  for (const [bundle, scopes] of dense) {
    const { terminal, revisions } = bundle;
    const revision = revisions.find(({ ref }) => sameExactPatchRef(terminal, ref));
    if (!revision?.bases.length) continue;
    const store = sparseStoreFromContents(revisions);
    for (const options of scopes) yield { terminal, authoredTerminal: revision, bases: revision.bases, store, options };
  }
  dense.clear();
  for (const [store, inputs] of sparse) {
    for (const { terminal, options } of inputs) {
      const manifest = await store.getManifest(terminal.digest);
      // A missing or corrupt terminal gives us no authenticated direct bases.
      if (isPatchManifest(manifest) && manifestDigest(manifest) === terminal.digest && manifest.bases.length)
        yield { terminal, bases: manifest.bases, store, options };
    }
  }
  sparse.clear();
}
