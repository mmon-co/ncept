import { expect, test } from "bun:test";
import type { Observation, ObservationWrite, Transcript } from "@mmon-co/ncept-core/observations";
import { resolvePatchBundle } from "@mmon-co/ncept-core/patch";
import { readTheoryState } from "@mmon-co/ncept-core/theory";
import { defaultTheory, DEFAULT_THEORY_REF, type Claim } from "@mmon-co/ncept-default-theory";

const ref = { identity: "patch-close", digest: `sha256:${"a".repeat(64)}` } as const;
const nodes = ["node-input", "node-output"] as const;
const now = "2026-11-07T11:01:00.000Z";
const graph = resolvePatchBundle({
  terminal: ref,
  revisions: [
    {
      ref,
      bases: [],
      metadata: { properties: {}, citations: [] },
      delta: { operations: nodes.map((id) => ({ kind: "add-node", node: { id } })) },
    },
  ],
});
const record: Observation<Claim> = {
  id: "obs-claim",
  by: DEFAULT_THEORY_REF,
  at: now,
  nodes: ["node-input"],
  payload: { kind: "claim", statement: "I'm familiar with inputs.", stance: "knows" },
};
const transcript: Transcript = {
  surface: "surface-lesson",
  span: { from: "turn-1", to: "turn-1" },
  turns: [{ id: "turn-1", speaker: { kind: "learner" }, at: now, text: "I'm not sure how outputs work." }],
};

function closeWith(interpretations: readonly unknown[]): ObservationWrite[] {
  const log: Observation[] = [record];
  const writes: ObservationWrite[] = [];
  const program = defaultTheory.event(
    { kind: "surface.close", surface: transcript.surface, span: transcript.span, about: nodes },
    { graph, now, state: readTheoryState(defaultTheory, graph, log, now) },
  );
  for (let step = program.next(); !step.done;) {
    const request = step.value;
    if (request.kind === "read" && request.select.kind === "transcript") step = program.next(transcript);
    else if (request.kind === "read" && request.select.kind === "observations") step = program.next([...log]);
    else if (request.kind === "judge") step = program.next({ interpretations });
    else if (request.kind === "write") {
      const id = `obs-close-${writes.length}` as const;
      writes.push(request.observation);
      log.push({ ...request.observation, id, at: now, by: DEFAULT_THEORY_REF });
      step = program.next(id);
    } else throw new Error("Unexpected surface-close request");
  }
  return writes;
}

test("surface close drops whole interpretations with an unsupported Node or source", () => {
  const supported = {
    text: "The learner reports familiarity with inputs and uncertainty about outputs.",
    tags: ["familiarity"],
    nodes,
    cites: [record.id, "obs-close-0"] as const,
  };
  const unsupported = [
    { ...supported, cites: [record.id] }, // The output Node has no supporting source.
    { ...supported, nodes: ["node-output"] }, // The input claim supports none of the named Nodes.
  ] as const;
  const empty = closeWith([]);
  const { text, tags, cites, nodes: supportedNodes } = supported;
  expect(closeWith([unsupported[0], supported, unsupported[1]])).toEqual([
    ...empty,
    {
      at: now,
      surface: transcript.surface,
      nodes: supportedNodes,
      cites,
      payload: { kind: "interpretation", text, tags },
    },
  ]);
  expect(closeWith(unsupported)).toEqual(empty);
});
