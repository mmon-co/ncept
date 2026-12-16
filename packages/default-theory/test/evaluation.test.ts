import { expect, test } from "bun:test";
import type { AssessmentRequest, Observation, Program } from "@mmon-co/ncept-core/observations";
import { resolvePatchBundle, type PatchRevision } from "@mmon-co/ncept-core/patch";
import type { ChatContext } from "@mmon-co/ncept-core/theory";
import {
  DEFAULT_THEORY_REF,
  resolveDefaultCatalogProgram,
  stateDefault,
  type DefaultState,
} from "@mmon-co/ncept-default-theory";
import { evaluateWatchedReply } from "../src/evaluation";

const node = "node-double";
const task = "What is double 6?";
const rubric = [{ node, criteria: ["Answer 12"] }];
const revision: PatchRevision = {
  ref: { identity: "patch-double", digest: `sha256:${"a".repeat(64)}` },
  bases: [],
  metadata: { properties: {}, citations: [] },
  delta: {
    operations: [
      { kind: "add-node", node: { id: node } },
      {
        kind: "add-metadata-set",
        metadataSet: {
          id: "metadata-double",
          subjects: [{ kind: "node", id: node }],
          properties: {
            // Even a completion query that explicitly accepts aid does not read unposed practice.
            "pedagogy:completion": {
              count: 1,
              of: {
                all: [
                  { field: "node", is: "self" },
                  { field: "outcome", is: "success" },
                ],
              },
            },
          },
        },
      },
    ],
  },
};
const graph = resolvePatchBundle({ terminal: revision.ref, revisions: [revision] });

function lesson() {
  const observations: Observation[] = [];
  const assessments: AssessmentRequest[] = [];
  const learnerMessages: { id: string; at: number }[] = [];
  let at = Date.parse("2026-12-16T09:00:00Z");
  let surface: ChatContext<DefaultState>["surface"] = "surface-lesson";
  const context = (): ChatContext<DefaultState> => {
    const now = new Date(at).toISOString();
    return {
      now,
      graph,
      state: stateDefault(graph, observations, now),
      surface,
      mode: "lesson",
      about: [node],
      learnerMessages,
    };
  };
  const run = (program: Program<unknown>) => {
    let step = program.next();
    while (!step.done) {
      const request = step.value;
      if (request.kind === "write") {
        const id = `obs-${observations.length}` as const;
        observations.push({
          ...request.observation,
          id,
          by: DEFAULT_THEORY_REF,
          at: request.observation.at ?? context().now,
        });
        step = program.next(id);
      } else if (request.kind === "read" && request.select.kind === "observations") {
        step = program.next(observations);
      } else if (request.kind === "assess") {
        assessments.push(request);
        step = program.next({
          response: request.input.response,
          probabilities: { attempted: 1, dontKnow: 0, "criterion-0": 1 },
        });
      } else throw new Error(`Unexpected ${request.kind} request`);
    }
    return step.value;
  };
  const call = (raw: unknown) => {
    const { tool, input } = resolveDefaultCatalogProgram("evaluation", raw, "lesson");
    at++;
    return run(tool.run(input, context()));
  };
  return {
    call,
    assessments,
    run,
    context,
    newSitting: () => {
      surface = "surface-next";
      learnerMessages.length = 0;
    },
    reply: (id: string) => {
      learnerMessages.push({ id, at: ++at });
    },
    standing: () => context().state.nodes[node]?.label,
  };
}
const record = (input: object) => ({
  op: "record",
  kind: "demonstration",
  input: { node, outcome: "success", grader: "tutor", response: "12", ...input },
});

test("practice stays in the trail but only a check posed before the reply can move standing", () => {
  const { call, run, context, standing, reply } = lesson();
  reply("practice");
  expect(call(record({ task: "Warm-up: double 6" }))).toMatchObject({
    counted: false,
    reason: "Practice: no posed check cited",
    observation: { payload: { unaided: false } },
  });
  expect(standing()).toBe("unknown");
  const check = "obs-1";
  expect(call({ op: "watch", input: { task, rubric, unaided: true, grader: "tutor" } })).toMatchObject({ check });
  expect(() => call(record({ check }))).toThrow(/posed before the selected learner message/);
  reply("answer");
  expect(run(evaluateWatchedReply(context(), "answer"))).toBeNull();
  expect(call(record({ check }))).toMatchObject({
    counted: true,
    observation: { payload: { task, check, unaided: true } },
  });
  expect(standing()).toBe("demonstrated");
});

test("judge uses a stopped pose's task, rubric, grader and aid in a later sitting", () => {
  const { call, reply, assessments, newSitting } = lesson();
  const check = "obs-0";
  expect(call({ op: "watch", input: { task, rubric, unaided: true, grader: "decision" } })).toMatchObject({ check });
  call({ op: "stop", input: {} });
  newSitting();
  reply("answer");
  expect(call({ op: "judge", input: { check, response: "12" } })).toMatchObject({
    counted: true,
    observations: [{ payload: { check, task, unaided: true, grader: "decision", outcome: "success" } }],
  });
  expect(assessments).toEqual([
    expect.objectContaining({
      grader: "decision",
      input: expect.objectContaining({ task, response: "12" }),
      criteria: expect.objectContaining({ "criterion-0": expect.stringContaining("Answer 12") }),
    }),
  ]);
});
