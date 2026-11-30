import { expect, test } from "bun:test";
import {
  candidateRevision,
  deriveBaseResolution,
  readBaseGraph,
  resolveSparsePatch,
  sparseStoreFromContents,
  validateAuthoredOpenings,
  validateOverlayOpenings,
  PatchCompileError,
  type MetadataSet,
  type PatchId,
  type BaseRef,
  type SemanticOperation as Op,
  type NotebookOverlayChange,
  type PatchRevision,
} from "../../src/patch";

const rev = (id: PatchId, bases: BaseRef[], operations: Op[]) =>
  candidateRevision(id, { metadata: { properties: {}, citations: [] }, bases, delta: { operations } });
const node = { kind: "node", id: "node-x" } as const;
const addNode: Op = { kind: "add-node", node: { id: node.id } };
const tag = { kind: "tag", name: "lesson" } as const;
const opening = { "pedagogy:opening": "Greet them" };
const message = { "pedagogy:first-message": "Hello" };
const set = (
  id: MetadataSet["id"],
  subject: MetadataSet["subjects"][number],
  properties: MetadataSet["properties"],
): Op => ({ kind: "add-metadata-set", metadataSet: { id, subjects: [subject], properties } });

async function verdict(check: () => Promise<void> | void) {
  try {
    await check();
    return null;
  } catch (e) {
    if (!(e instanceof PatchCompileError)) throw e;
    return [e.code, e.message];
  }
}

async function compare(bases: PatchRevision[], operations: Op[], expected: string | null) {
  const refs = bases.map((b) => b.ref);
  const notebook = rev("patch-notebook", refs, operations);
  const store = sparseStoreFromContents([...bases, notebook]);
  const stored = await deriveBaseResolution({ bases: refs }, store);
  const pages = new Map(stored.pages);
  let reads = 0;
  const reader = {
    summary: stored.summary,
    page: async (index: string) => {
      reads++;
      return pages.get(index);
    },
  };
  const before = await readBaseGraph(reader);
  const { graph, staleMasks } = await resolveSparsePatch(notebook.ref, store);
  const changes: NotebookOverlayChange[] = [];
  function diff<T, K extends string>(
    left: readonly T[],
    right: readonly T[],
    key: (v: T) => K,
    change: (id: K, value: T | null) => NotebookOverlayChange,
  ) {
    const keyed = (values: readonly T[]) => new Map(values.map((v) => [key(v), v]));
    const previous = keyed(left),
      next = keyed(right);
    for (const id of new Set([...previous.keys(), ...next.keys()]))
      if (JSON.stringify(previous.get(id)) !== JSON.stringify(next.get(id)))
        changes.push(change(id, next.get(id) ?? null));
  }
  diff(
    before.nodes,
    graph.nodes,
    (v) => v.id,
    (id, value) => ({ kind: "nodes", id, value }),
  );
  diff(
    before.tags,
    graph.tags,
    (v) => v.name,
    (id, value) => ({ kind: "tags", id, value }),
  );
  diff(
    before.metadataSets,
    graph.metadataSets,
    (v) => v.id,
    (id, value) => ({ kind: "metadataSets", id, value }),
  );
  const oracle = await verdict(() => validateAuthoredOpenings(graph));
  expect(oracle).toEqual(expected === null ? null : ["invalid-metadata-value", expected]);
  reads = 0;
  expect(await verdict(() => validateOverlayOpenings(reader, { ...graph, staleMasks, changes }))).toEqual(oracle);
  return reads;
}

const conflict = "Choose either first-turn guidance or a first message";
const a = rev("patch-a", [], [addNode, set("metadata-a", node, opening)]);
const b = rev("patch-b", [], [addNode, set("metadata-b", node, message)]);
test("opening checks include base violations and let a Notebook repair one with a property mask", async () => {
  await compare([a, b], [], conflict);
  await compare(
    [a, b],
    [
      {
        kind: "mask-contribution",
        mask: {
          source: b.ref,
          operationIndex: 1,
          entity: { kind: "metadata-set", id: "metadata-b" },
          property: "pedagogy:first-message",
        },
      },
    ],
    null,
  );
});

test("overlay openings agree at set, subject and newly tagged Node", async () => {
  await compare([a], [set("metadata-b", node, { ...message, ...opening })], conflict);
  await compare([a], [set("metadata-b", node, message)], conflict);
  const define = (nodes: readonly (typeof node.id)[], metadataSets: readonly MetadataSet["id"][] = []): Op => ({
    kind: "define-tag",
    tag: { name: tag.name, nodes, edges: [], metadataSets },
  });
  const c = rev("patch-c", [], [define([]), set("metadata-c", tag, message)]);
  await compare([a, c], [define([node.id], ["metadata-a"])], "Node 'node-x' carries both opening forms");
});

test("unrelated base Nodes do not add opening-check page reads", async () => {
  const delta = [set("metadata-b", node, opening)];
  const unrelated = rev(
    "patch-other",
    [],
    Array.from({ length: 500 }, (_, i): Op => ({
      kind: "add-node",
      node: { id: `node-extra-${i}` },
    })),
  );
  expect(await compare([a, unrelated], delta, null)).toBe(await compare([a], delta, null));
});
