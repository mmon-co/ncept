import {
  effectiveObservations,
  read,
  write,
  isObservationId,
  type AssessmentRequest,
  type Grader,
  type Observation,
  type ObservationId,
  type Program,
} from "@mmon-co/ncept-core/observations";
import {
  ASSESSMENT_GUIDANCE_INSTRUCTIONS,
  isNodeId,
  nodeAssessmentGuidance,
  NODE_CRITERION_PROPERTY,
  metadataSetsForEntity,
  type NodeId,
  type ResolvedGraph,
} from "@mmon-co/ncept-core/patch";
import type { ChatContext, Tool } from "@mmon-co/ncept-core/theory";
import {
  electedObservations,
  isDefaultObservation,
  isDemonstration,
  assertDefaultRetraction,
  type DefaultState,
  type Demonstration,
} from "./state.js";

type Ctx = ChatContext<DefaultState>;
interface Check {
  readonly node: NodeId;
  readonly criteria: readonly string[];
}
interface Specification<G = Grader | "tutor"> {
  readonly task: string;
  readonly rubric: readonly Check[];
  readonly unaided: boolean;
  readonly grader: G;
}
interface Watch {
  readonly kind: "evaluation-watch";
  readonly specification: Specification;
}
interface CriterionResult {
  readonly criterion: string;
  readonly probability: number;
}
interface Verdict {
  readonly kind: "evaluation-verdict";
  readonly message?: string;
  readonly check?: ObservationId;
  readonly attempted: number;
  readonly dontKnow: number;
  readonly results: readonly {
    readonly node: NodeId;
    readonly criteria: readonly CriterionResult[];
    readonly record?: ObservationId;
  }[];
}
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function text(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error("Expected nonempty text");
  return value;
}
function args(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!object(raw) || Object.keys(raw).some((key) => !allowed.includes(key)))
    throw new Error("Invalid evaluation arguments");
  return raw;
}
const practiceKeys = ["task", "rubric", "grader"];
const specKeys = [...practiceKeys, "unaided"];
function specification(raw: Record<string, unknown>, ctx: Ctx): Specification {
  const grader = raw.grader;
  if (
    grader !== "decision" &&
    grader !== "tutor" &&
    !(object(grader) && Object.keys(grader).length === 1 && typeof grader.model === "string")
  )
    throw new Error("Grader must be tutor, decision or {model: provider/model}");
  if (typeof raw.unaided !== "boolean") throw new Error("Decide unaided when posing the check");
  if (!Array.isArray(raw.rubric) || raw.rubric.length === 0) throw new Error("Supply a per-Node rubric");
  const rubric = raw.rubric.map((entry): Check => {
    if (
      !object(entry) ||
      Object.keys(entry).some((key) => !["node", "criteria"].includes(key)) ||
      !isNodeId(entry.node) ||
      !ctx.graph.nodes.some(({ id }) => id === entry.node) ||
      !Array.isArray(entry.criteria) ||
      entry.criteria.length === 0
    )
      throw new Error("Rubric requires an existing Node and nonempty criteria");
    return { node: entry.node, criteria: entry.criteria.map(text) };
  });
  if (new Set(rubric.map(({ node }) => node)).size !== rubric.length) throw new Error("Duplicate rubric Node");
  return {
    task: text(raw.task),
    rubric,
    unaided: raw.unaided,
    grader: typeof grader === "string" ? grader : { model: text(grader.model) },
  };
}
function own(ctx: Ctx): readonly Observation[] {
  return effectiveObservations(electedObservations(ctx.state.observations), ctx.now).filter(
    (observation) => isDefaultObservation(observation) && observation.surface === ctx.surface,
  );
}
/** Control projection for host admission; non-controls are undefined, stop is null. */
export function evaluationControl(observation: Observation): Grader | null | undefined {
  if (!isDefaultObservation(observation) || !object(observation.payload)) return undefined;
  if (observation.payload.kind === "evaluation-stop") return null;
  if (observation.payload.kind === "evaluation-watch" && object(observation.payload.specification)) {
    const grader = observation.payload.specification.grader;
    if (grader === "tutor") return null;
    if (grader === "decision") return grader;
    if (object(grader) && typeof grader.model === "string") return { model: grader.model };
  }
  return undefined;
}
function isPose(observation: Observation): observation is Observation<Watch> {
  return (
    isDefaultObservation(observation) && object(observation.payload) && observation.payload.kind === "evaluation-watch"
  );
}
export function evaluationWatch(ctx: Ctx): Observation<Watch> | undefined {
  return own(ctx).findLast(isPose);
}

function precedesReply(pose: Observation<Watch>, ctx: Ctx, message?: string): boolean {
  const reply =
    message === undefined ? ctx.learnerMessages?.at(-1) : ctx.learnerMessages?.find(({ id }) => id === message);
  return reply !== undefined && Date.parse(pose.at) < reply.at;
}

export function* citedPose(ctx: Ctx, check: unknown, message?: string): Program<Observation<Watch>> {
  if (!isObservationId(check)) throw new Error("Expected the posed check's observation id");
  // A stopped or replaced pose remains citable; an abandoned branch never is.
  const pose = (yield* read.observations({ includeSuperseded: true })).find(
    (row): row is Observation<Watch> => row.id === check && isPose(row),
  );
  if (pose === undefined || pose.standing === "abandoned") throw new Error("No selected pose for this check");
  if (!precedesReply(pose, ctx, message))
    throw new Error("Check must have been posed before the selected learner message");
  return pose;
}

export function checkReceipt(check: ObservationId | undefined) {
  return check === undefined ? { counted: false, reason: "Practice: no posed check cited" } : { counted: true, check };
}
function verdictReceipt(check: ObservationId | undefined, attempted: number) {
  return check === undefined || attempted > 0.5 ? checkReceipt(check) : { counted: false, check, reason: "No attempt" };
}

function verdicts(ctx: Ctx): readonly Observation<Verdict>[] {
  return own(ctx).filter(
    (observation): observation is Observation<Verdict> =>
      object(observation.payload) && observation.payload.kind === "evaluation-verdict",
  );
}
export function* evaluationContext(ctx: Ctx): Program<string[]> {
  const watch = evaluationWatch(ctx);
  const latest = verdicts(ctx).slice(-5);
  const earlier =
    ctx.mode !== "lesson" || !ctx.state.observations.some((row) => evaluationControl(row) !== undefined)
      ? []
      : (yield* read.observations({ includeSuperseded: true }))
          .filter(
            (row): row is Observation<Watch> =>
              isPose(row) &&
              row.standing !== "abandoned" &&
              row.id !== watch?.id &&
              Date.parse(row.at) <= Date.parse(ctx.now) &&
              (row.surface === ctx.surface ||
                row.payload.specification.rubric.some(({ node }) => ctx.about.includes(node))),
          )
          .slice(-5);
  return [
    ...(watch === undefined
      ? []
      : ["Active posed check:\n" + JSON.stringify({ check: watch.id, ...watch.payload.specification })]),
    ...(earlier.length === 0
      ? []
      : [
          "Earlier posed checks (cite only for an answer to that check):\n" +
            JSON.stringify(earlier.map(({ id, payload }) => ({ check: id, ...payload.specification }))),
        ]),
    ...(latest.length === 0
      ? []
      : [
          "Delegated verdicts (already recorded by the host; use these criterion probabilities, not another judgment or record; override only a clearly wrong specific Record with a reason):\n" +
            JSON.stringify(
              latest.map(({ id, payload }) => ({
                id,
                ...payload,
                results: payload.results.map((result) => {
                  // An unrecorded result has no Record to correct; undefined must not match every non-override.
                  const replacement =
                    result.record === undefined
                      ? undefined
                      : ctx.state.records.find(
                          ({ payload }) =>
                            isDemonstration(payload) && payload.evaluation?.override?.of === result.record,
                        );
                  return replacement !== undefined && isDemonstration(replacement.payload)
                    ? {
                        ...result,
                        correction: {
                          record: replacement.id,
                          outcome: replacement.payload.outcome,
                          reason: replacement.payload.evaluation?.override?.reason,
                        },
                      }
                    : result;
                }),
              })),
            ),
        ]),
  ];
}
function probability(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1)
    throw new Error("Grader must return every criterion probability between 0 and 1");
  return value;
}

/** Only the graded Nodes' standards, never their teaching guidance or conversation. */
export function assessmentCapabilities(graph: ResolvedGraph, nodes: readonly NodeId[]) {
  return nodes.map((node) => ({
    node,
    criterion: metadataSetsForEntity(graph, { kind: "node", id: node })
      .map((set) => set.properties[NODE_CRITERION_PROPERTY])
      .filter((value) => value !== undefined),
    assessmentGuidance: nodeAssessmentGuidance(graph, node).map(({ text }) => text),
  }));
}

function* assess(
  ctx: Ctx,
  spec: Specification<Grader>,
  source: { response?: string; message?: string },
  pose?: Observation<Watch>,
): Program<unknown> {
  if (source.message !== undefined) {
    const existing = verdicts(ctx).find(
      ({ payload }) => payload.message === source.message && payload.check === pose?.id,
    );
    if (existing !== undefined)
      return { ...verdictReceipt(pose?.id, existing.payload.attempted), verdict: existing, alreadyRecorded: true };
  }
  const criteria: Record<string, string> = {
    attempted:
      "Use the Node criteria to interpret references in the posed task (such as 'write one'). Did the learner supply a candidate answer or try to do the requested work, regardless of correctness? When the task asks the learner to pose a question, posing one is the attempt. Asking about the task without trying it does not count. Count an explicit I don't know as an attempt.",
    dontKnow: "Is the learner explicitly saying they do not know the answer to the posed task?",
  };
  let index = 0;
  const checks = spec.rubric.map((check) => ({
    ...check,
    questions: check.criteria.map((criterion) => {
      const key = "criterion-" + index++;
      criteria[key] =
        ASSESSMENT_GUIDANCE_INSTRUCTIONS +
        " For Node " +
        check.node +
        ": Does the learner's response satisfy this criterion of the posed task? " +
        criterion;
      return key;
    }),
  }));
  const request: AssessmentRequest = {
    kind: "assess",
    grader: spec.grader,
    input: {
      task: spec.task,
      ...(source.response === undefined ? {} : { response: source.response }),
      capabilities: assessmentCapabilities(
        ctx.graph,
        spec.rubric.map(({ node }) => node),
      ),
    },
    criteria,
    ...(source.response !== undefined || source.message === undefined ? {} : { message: source.message }),
  };
  const raw = yield request;
  if (!object(raw) || typeof raw.response !== "string" || !object(raw.probabilities))
    throw new Error("Invalid grader response");
  const probabilities = raw.probabilities;
  for (const key of Object.keys(criteria)) probability(probabilities[key]);
  const attempted = probability(probabilities.attempted);
  const dontKnow = probability(probabilities.dontKnow);
  const results: Verdict["results"][number][] = [];
  const observations = [];
  for (const check of checks) {
    const graded = check.criteria.map((criterion, i) => ({
      criterion,
      probability: probability(probabilities[check.questions[i] ?? ""]),
    }));
    let record: ObservationId | undefined;
    if (attempted > 0.5) {
      const outcome =
        dontKnow > 0.5 ? "dont-know" : graded.every(({ probability }) => probability > 0.5) ? "success" : "failure";
      const payload: Demonstration = {
        kind: "demonstration",
        node: { node: check.node, provenance: ctx.graph.terminal },
        task: spec.task,
        response: raw.response,
        unaided: spec.unaided,
        grader: spec.grader === "decision" ? "decision" : "tutor",
        outcome,
        evaluation: {
          grader: spec.grader,
          criteria: graded,
          ...(source.message === undefined ? {} : { message: source.message }),
        },
        ...(pose === undefined ? { recording: "practice" } : { check: pose.id }),
      };
      const observation = {
        at: ctx.now,
        about: ctx.about,
        nodes: [check.node],
        surface: ctx.surface,
        ...(pose === undefined ? {} : { cites: [pose.id] }),
        payload,
      };
      record = yield* write(observation);
      observations.push({ ...observation, id: record });
    }
    results.push({ node: check.node, criteria: graded, ...(record === undefined ? {} : { record }) });
  }
  const payload: Verdict = {
    kind: "evaluation-verdict",
    attempted,
    dontKnow,
    results,
    ...(source.message === undefined ? {} : { message: source.message }),
    ...(pose === undefined ? {} : { check: pose.id }),
  };
  const id = yield* write({
    at: ctx.now,
    about: ctx.about,
    surface: ctx.surface,
    nodes: spec.rubric.map(({ node }) => node),
    cites: results.flatMap(({ record }) => (record === undefined ? [] : [record])),
    payload,
  });
  // On return the verdict has already been recorded for the tutor; this flag does not mean a retry.
  return { ...verdictReceipt(pose?.id, attempted), verdict: { id, ...payload }, observations, alreadyRecorded: true };
}

/** Called before a web tutor turn; only host-proven learner replies are passed here. */
export function* evaluateWatchedReply(ctx: Ctx, message: string): Program<unknown> {
  const watch = evaluationWatch(ctx);
  if (watch === undefined || !precedesReply(watch, ctx, message)) return null;
  const { grader, ...spec } = watch.payload.specification;
  if (grader === "tutor") return null;
  return yield* assess(ctx, { ...specification({ ...spec, grader }, ctx), grader }, { message }, watch);
}

const posedTask = {
  type: "string",
  description: "The check as posed, verbatim. A question the learner asks alongside the answer is separate.",
};
export const learnerAttempt = {
  type: "string",
  description: "The learner's own answer, verbatim. Leave out any separate question they ask in the same send.",
};

export const checkProperty = {
  type: "string",
  pattern: "^obs-.+",
  description: "Id returned when this check was posed, not a new pose for an answer already given.",
};
export const messageProperty = {
  type: "string",
  minLength: 1,
  description: "Selected learner message id; omit when recording the latest learner reply as text.",
};

const practiceProperties = {
  task: { ...posedTask, minLength: 1 },
  rubric: {
    type: "array",
    description: "Criteria for the posed task alone.",
    minItems: 1,
    items: {
      type: "object",
      additionalProperties: false,
      required: ["node", "criteria"],
      properties: {
        node: { type: "string", pattern: "^node-.+" },
        criteria: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
      },
    },
  },
  grader: {
    anyOf: [
      { const: "decision" },
      {
        type: "object",
        additionalProperties: false,
        required: ["model"],
        properties: { model: { type: "string", minLength: 1 } },
      },
    ],
  },
};
export const evaluationTools: readonly Tool<unknown, unknown, DefaultState>[] = [
  {
    name: "evaluation_watch",
    description:
      "Pose a check before the learner attempts it. Pin the task, per-Node rubric and whether it is unaided. Use grader: tutor to grade by hand; other graders automatically watch chat replies. Materials record their own outcomes.",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ...practiceProperties,
        unaided: { type: "boolean" },
        grader: { anyOf: [{ const: "tutor" }, ...practiceProperties.grader.anyOf] },
      },
      required: specKeys,
    },
    *run(raw, ctx) {
      const spec = specification(args(raw, specKeys), ctx);
      const previous = evaluationWatch(ctx);
      const id = yield* write({
        at: ctx.now,
        about: ctx.about,
        surface: ctx.surface,
        ...(previous === undefined ? {} : { supersedes: previous.id }),
        payload: { kind: "evaluation-watch", specification: spec },
      });
      return { check: id, ...spec };
    },
  },
  {
    name: "evaluation_stop",
    description: "Stop watching replies for the current check. Its pose remains citable.",
    schema: { type: "object", additionalProperties: false, properties: {} },
    *run(raw, ctx) {
      args(raw, []);
      const previous = evaluationWatch(ctx);
      if (previous === undefined) return { stopped: false };
      const id = yield* write({
        at: ctx.now,
        about: ctx.about,
        surface: ctx.surface,
        supersedes: previous.id,
        payload: { kind: "evaluation-stop" },
      });
      return { stopped: true, observation: id };
    },
  },
  {
    name: "evaluation_judge",
    description:
      "Delegate grading using a prior check's pinned specification. Without check, give task, rubric and grader to record practice only. Use response for the learner's answer excerpt, or message alone for original media.",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: { ...practiceProperties, check: checkProperty, response: learnerAttempt, message: messageProperty },
    },
    *run(raw, ctx) {
      const input = args(raw, [...practiceKeys, "check", "response", "message"]);
      const message = input.message === undefined ? undefined : text(input.message);
      const pose = input.check === undefined ? undefined : yield* citedPose(ctx, input.check, message);
      if (pose !== undefined && practiceKeys.some((key) => input[key] !== undefined))
        throw new Error("A cited check supplies its own task, rubric and grader");
      if (input.response === undefined && message === undefined) throw new Error("Supply response or message");
      const spec = specification(
        pose === undefined ? { ...input, unaided: false } : { ...pose.payload.specification },
        ctx,
      );
      const grader = spec.grader;
      if (grader === "tutor") throw new Error("Tutor-graded checks use record_demonstration");
      return yield* assess(
        ctx,
        { ...spec, grader },
        {
          ...(input.response === undefined ? {} : { response: text(input.response) }),
          ...(message === undefined ? {} : { message }),
        },
        pose,
      );
    },
  },
  {
    name: "evaluation_override",
    description:
      "Correct one clearly wrong delegated, mechanically graded or Material Record, retracting and replacing it with a reason. Learner disputes use the records Skill.",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["of", "outcome", "reason"],
      properties: {
        of: { type: "string", pattern: "^obs-.+" },
        outcome: { enum: ["success", "failure", "dont-know"] },
        reason: { type: "string", minLength: 1 },
      },
    },
    *run(raw, ctx) {
      const input = args(raw, ["of", "outcome", "reason"]);
      if (!isObservationId(input.of)) throw new Error("Expected a Record identity");
      const of = input.of;
      const observations = yield* read.observations();
      const active = effectiveObservations(electedObservations(observations), ctx.now);
      assertDefaultRetraction(of, active);
      const original = active.find(({ id }) => id === of);
      if (
        original === undefined ||
        !isDefaultObservation(original) ||
        !isDemonstration(original.payload) ||
        (original.payload.grader !== "mechanical" &&
          original.payload.material === undefined &&
          (original.payload.evaluation === undefined || !("grader" in original.payload.evaluation)))
      )
        throw new Error("Override requires a delegated, mechanically graded or Material demonstration");
      if (input.outcome !== "success" && input.outcome !== "failure" && input.outcome !== "dont-know")
        throw new Error("Invalid override outcome");
      const reason = text(input.reason);
      const retraction = yield* write({
        at: ctx.now,
        surface: ctx.surface,
        about: ctx.about,
        cites: [of],
        payload: { kind: "retraction", of },
      });
      const observation = {
        at: original.at,
        surface: original.surface,
        about: original.about,
        nodes: original.nodes,
        cites: [of, retraction],
        payload: {
          ...original.payload,
          outcome: input.outcome,
          grader: "tutor" as const,
          evaluation: { ...original.payload.evaluation, override: { of, reason } },
        },
      };
      const id = yield* write(observation);
      return {
        observation: { ...observation, nodes: [original.payload.node.node], id },
        record: id,
        retracted: of,
        outcome: input.outcome,
        reason,
        alreadyRecorded: true,
      };
    },
  },
];
