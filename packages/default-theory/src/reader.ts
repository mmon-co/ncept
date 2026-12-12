import { DEFAULT_THEORY_REF, initDefaultState } from "./state.js";
import { projectDefault } from "./tags.js";
import { pathDefault, suggestDefault } from "./path.js";
import { progressDefault, estimateDefault, prepareEstimateDefault } from "./reading.js";

/** Session confirmations only need path calculations. The Profile reader also projects evidence. */
export const defaultPathTheory = {
  progress: progressDefault,
  estimate: estimateDefault,
  prepareEstimate: prepareEstimateDefault,
  path: pathDefault,
};

export const reader = {
  id: DEFAULT_THEORY_REF.theory,
  version: DEFAULT_THEORY_REF.version,
  initState: initDefaultState,
  project: projectDefault,
  ...defaultPathTheory,
  suggest: suggestDefault,
};
