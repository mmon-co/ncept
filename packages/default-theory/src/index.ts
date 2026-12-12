import { implementation } from "./implementation.js";
import { reader } from "./reader.js";
import { theoryContent } from "./release.js";

export { defaultPathTheory } from "./reader.js";

/** Build metadata identifies the Theory's source and dependencies; semver ranges ignore it. */
const version = `${reader.version}+${theoryContent}`;
export const defaultReadingTheory = { ...reader, version };
// Mark the spread as pure so bundlers can drop the tutor and Skills from the reading worker.
export const defaultTheory = /* @__PURE__ */ (() => ({ ...implementation, version }))();
/** The range a new Profile accepts: the default Theory's current minor, which a patch deploy keeps. */
export const DEFAULT_THEORY_REQUIREMENT = { theory: defaultReadingTheory.id, range: "~1.4" } as const;
export * from "./path.js";
export * from "./reading.js";
export * from "./timing.js";
export * from "./diagnosis.js";
export * from "./diagnostics.js";
export * from "./messages.js";
export * from "./state.js";
export * from "./completion.js";
export * from "./tags.js";
export * from "./outcomes.js";
export { recallToAttemptMigration, reviewScheduleMigration } from "./migrations.js";
export * from "./roleplay.js";
export * from "./chat.js";
export * from "./opening.js";
export * from "./tools.js";
export * from "./skills.js";
export * from "./catalog-contract.js";
export * from "./catalog.js";
export { graphDraftBatch, type GraphDraftBatchInput } from "./graph-draft-batch.js";
export * from "./evaluation.js";
