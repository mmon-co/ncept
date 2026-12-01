export * from "./model.js";
export * from "./merkle.js";
export {
  resolveSparsePatch,
  readSparseStructure,
  readSparseManifest,
  sparseStoreFromBundle,
  sparseStoreFromContents,
  sparseStoreFromPacked,
  type SparsePatchBundle,
  type SparsePatchStore,
  type SparsePatchInput,
  type SparseResolution,
  type SparseResolutionOptions,
} from "./sparse.js";
export * from "./sparse-bundles.js";
export * from "./base-resolution.js";
export * from "./notebook-overlay.js";
export { hasDeltaDemand } from "./notebook-demand.js";
export * from "./prepared-replay.js";
export * from "./notebook-view.js";
export * from "./sparse-variants.js";
export { canonicalDelta } from "./material.js";
export * from "./attachments.js";
export * from "./metadata.js";
export * from "./guidance.js";
export * from "./capabilities.js";
export * from "./errors.js";
export {
  type VariantResolution,
  type PatchVariantLayer,
  resolveVariantBundle,
  resolveVariantStack,
  resolvePatchBundleWithVariants,
  resolvePatchBundleWithVariant,
  notebookSelection,
  orderRevisions,
  resolvePatchBundle,
  resolveAvailablePatchGraph,
} from "./resolve.js";
export * from "./reify.js";
export * from "./missions.js";
export {
  relocateOperations,
  relocateOperation,
  relocateBaseTake,
  effectiveNotebookBases,
  unscopedCopyTagName,
  type PatchCopy,
  type PatchInstanceId,
} from "./copy.js";
export {
  parseReference,
  isReferenceContent,
  REFERENCE_CONTENT,
  REFERENCE_MEDIA_TYPE,
  type ReferenceDraft,
  type ReferenceRecord,
} from "./references.js";
export * from "./node-aliases.js";
export * from "./select.js";
export * from "./project.js";
export * from "./compile.js";
export * from "./release.js";
export * from "./view.js";
export * from "./variants.js";
export * from "./route.js";
export * from "./translation.js";
