import { DEFAULT_THEORY_REF, initDefaultState } from "./state.js";
import { projectDefault } from "./tags.js";
import { pathDefault, suggestDefault } from "./path.js";
import { progressDefault, estimateDefault, prepareEstimateDefault } from "./reading.js";
import { theoryContent } from "./release.js";
import type { implementation } from "./implementation.js";

/** Keep browser imports independent of the tutor assembly. Its executable digest
 * keys the capability summaries for already accepted Patches. */
export const defaultPathTheory = {
  progress: progressDefault,
  estimate: estimateDefault,
  prepareEstimate: prepareEstimateDefault,
  path: pathDefault,
};

export const defaultReadingTheory = {
  id: DEFAULT_THEORY_REF.theory,
  version: `${DEFAULT_THEORY_REF.version}+${theoryContent}`,
  initState: initDefaultState,
  project: projectDefault,
  ...defaultPathTheory,
  suggest: suggestDefault,
} satisfies Partial<Omit<typeof implementation, "version">> & { version: string };

/** The range a new Profile accepts: the default Theory's current minor, which a patch deploy keeps. */
export const DEFAULT_THEORY_REQUIREMENT = { theory: defaultReadingTheory.id, range: "~1.4" } as const;
