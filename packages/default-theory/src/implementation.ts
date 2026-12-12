import { migrations } from "./migrations.js";
import { chat, modes } from "./chat.js";
import { describeDefaultObservation } from "./history.js";
import { event } from "./event.js";
import { isAttemptOutcome, isQuizOutcome } from "./outcomes.js";
import { isCompletionOutcome } from "./state.js";
import { defaultTags } from "./tags.js";
import { preparePathDefault } from "./path.js";
import { reader } from "./reader.js";

export const implementation = {
  ...reader,
  migrations,
  preparePath: preparePathDefault,
  describeObservation: describeDefaultObservation,
  tags: defaultTags,
  outcomes: {
    completion: isCompletionOutcome,
    quiz: isQuizOutcome,
    attempt: isAttemptOutcome,
  },
  chat,
  modes,
  noEventHook: (input) => input.kind === "surface.open" || input.kind === "object.put" || input.kind === "mission",
  event,
} satisfies import("@mmon-co/ncept-core/theory").Theory<
  import("./state.js").DefaultState,
  {
    completion: import("./state.js").CompletionOutcome;
    quiz: import("./outcomes.js").QuizOutcome;
    attempt: import("./outcomes.js").AttemptOutcome;
  }
>;
