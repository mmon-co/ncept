import type { ExactPatchRef, Material, StructureEdge } from "./model.js";

export type PatchCompileErrorCode =
  | "invalid-bundle"
  | "invalid-retraction"
  | "unsupported-bases"
  | "unresolvable-dependency"
  | "incompatible-revision"
  | "incompatible-contribution"
  | "duplicate-entity"
  | "dangling-material"
  | "dangling-edge"
  | "dangling-metadata"
  | "dangling-tag"
  | "invalid-metadata-value"
  | "stale-mask-target"
  | "unknown-tag"
  | "unknown-provenance"
  | "dangling-query"
  | "malformed-query"
  | "missing-display-metadata"
  | "material-dependency-cycle"
  | "dependency-cycle";

export class PatchCompileError extends Error {
  constructor(
    readonly code: PatchCompileErrorCode,
    message: string,
    readonly contributionPatch?: ExactPatchRef,
    /** The Material a `dangling-material` refusal is about. */
    readonly material?: Material,
  ) {
    super(message);
  }
}

/** A backing-store refusal bypasses variant content fallback. */
export class SparsePatchStoreError extends Error {}

export class EdgeEndpointConflict extends PatchCompileError {
  constructor(
    readonly first: StructureEdge,
    readonly other: StructureEdge,
  ) {
    super("incompatible-contribution", `edge '${first.id}' cannot change endpoints`);
  }
}

export class StaleMaskTargetError extends PatchCompileError {
  constructor(
    readonly patch: ExactPatchRef,
    message: string,
  ) {
    super("stale-mask-target", message);
  }
}
