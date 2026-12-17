import { expect, test } from "bun:test";
import {
  candidateRevision,
  compileGraph,
  compileSparseGraphDiff,
  emptyPatch,
  extractSparseClosure,
  GraphDiffCompileError,
  packPatchContent,
  NO_NODE_ALIASES,
  sparseNotebookSelection,
  resolvePatchBundle,
  resolveSparsePatch,
  sparseStoreFromBundle,
  sparseStoreFromPacked,
} from "../../src/patch";
import { compileDiff } from "./compile-diff";
import type { ClosedPatchBundle, NodeId, PatchRevision, ResolvedGraph, SemanticOperation } from "../../src/patch/model";

const revision: PatchRevision = candidateRevision("patch-linear-algebra", {
  bases: [],

  metadata: {
    properties: {
      "patch:title": "Linear algebra",
      "patch:course": true,
      "patch:author": "Ada",
    },
    citations: [],
  },
  delta: {
    operations: [
      { kind: "add-node", node: { id: "node-vectors" } },
      { kind: "add-node", node: { id: "node-spans" } },
      {
        kind: "add-edge",
        edge: { id: "edge-spans-vectors", from: "node-spans", to: "node-vectors" },
      },
      {
        kind: "add-metadata-set",
        metadataSet: {
          id: "metadata-vectors",
          subjects: [{ kind: "node", id: "node-vectors" }],
          properties: { "display:label": "Vectors", "pedagogy:lesson": "Vector basics" },
        },
      },
      {
        kind: "add-metadata-set",
        metadataSet: {
          id: "metadata-spans",
          subjects: [{ kind: "node", id: "node-spans" }],
          properties: { "display:label": "Spans", "pedagogy:lesson": "Linear spans" },
        },
      },
      {
        kind: "add-metadata-set",
        metadataSet: {
          id: "metadata-dependency",
          subjects: [{ kind: "edge", id: "edge-spans-vectors" }],
          properties: { "graph:role": "dependency" },
        },
      },
      {
        kind: "define-tag",
        tag: {
          name: "patch:course",
          nodes: ["node-spans", "node-vectors"],
          edges: ["edge-spans-vectors"],
          metadataSets: ["metadata-vectors", "metadata-spans", "metadata-dependency"],
        },
      },
    ],
  },
});

const bundle: ClosedPatchBundle = { terminal: revision.ref, revisions: [revision] };

test("a proposed graph diff reports its target cone and suspicious fan-in", async () => {
  const fan = Array.from({ length: 6 }, (_, index) => `node-fan-${index}` as const);
  const operations = fan.flatMap((node, index) => [
    { kind: "add-node" as const, node: { id: node } },
    {
      kind: "add-metadata-set" as const,
      metadataSet: {
        id: `metadata-fan-${index}` as const,
        subjects: [{ kind: "node" as const, id: node }],
        properties: { "display:label": `Fan ${index}` },
      },
    },
    {
      kind: "add-edge" as const,
      edge: {
        id: `edge-fan-${index}` as const,
        from: node,
        to: "node-vectors" as const,
      },
    },
  ]);

  const { report } = await compileDiff(bundle, operations, ["node-vectors"]);

  expect(report).toMatchObject({
    valid: true,
    compiledAgainst: revision.ref,
    cycles: [],
    danglingEndpoints: [],
    missingDisplayLabels: [],
    roots: ["node-fan-0", "node-fan-1", "node-fan-2", "node-fan-3", "node-fan-4", "node-fan-5", "node-spans"],
    cone: {
      targets: ["node-vectors"],
      missingTargets: [],
      nodes: [
        "node-fan-0",
        "node-fan-1",
        "node-fan-2",
        "node-fan-3",
        "node-fan-4",
        "node-fan-5",
        "node-spans",
        "node-vectors",
      ],
      edges: ["edge-fan-0", "edge-fan-1", "edge-fan-2", "edge-fan-3", "edge-fan-4", "edge-fan-5", "edge-spans-vectors"],
      coveredRoots: ["node-fan-0", "node-fan-1", "node-fan-2", "node-fan-3", "node-fan-4", "node-fan-5", "node-spans"],
    },
    highInDegreeThreshold: 5,
    highInDegreeNodes: [{ node: "node-vectors", inDegree: 7 }],
  });
});

test("a proposed graph diff refuses repeated prerequisites only on added Edges", async () => {
  const third: SemanticOperation[] = [
    { kind: "add-node", node: { id: "node-scalars" } },
    {
      kind: "add-metadata-set",
      metadataSet: {
        id: "metadata-scalars",
        subjects: [{ kind: "node", id: "node-scalars" }],
        properties: { "display:label": "Scalars" },
      },
    },
  ];
  const fresh = {
    kind: "add-edge",
    edge: { id: "edge-scalars-vectors", from: "node-scalars", to: "node-vectors" },
  } as const;
  const twin = {
    kind: "add-edge",
    edge: { id: "edge-spans-vectors-copy", from: "node-spans", to: "node-vectors" },
  } as const;
  const targets = ["node-vectors"] as const;

  expect(
    await compileDiff(
      bundle,
      [...third, fresh, { ...fresh, edge: { ...fresh.edge, id: "edge-scalars-vectors-copy" } }],
      targets,
    ).catch(String),
  ).toContain("keep one Edge per prerequisite");
  expect(await compileDiff(bundle, [twin], targets).catch(String)).toContain("repeats edge-spans-vectors");
  expect((await compileDiff(bundle, [...third, fresh], targets)).report.cone.edges).toEqual([
    "edge-scalars-vectors",
    "edge-spans-vectors",
  ]);

  const legacy = candidateRevision(revision.ref.identity, {
    ...revision,
    delta: { operations: [...revision.delta.operations, twin] },
  });
  const { report } = await compileDiff({ terminal: legacy.ref, revisions: [legacy] }, third, targets);
  expect(report.cone.edges).toEqual(["edge-spans-vectors", "edge-spans-vectors-copy"]);
});

test("an invalid proposed graph diff returns structural and target failures together", async () => {
  try {
    await compileDiff(
      bundle,
      [
        { kind: "add-node", node: { id: "node-unlabelled" } },
        {
          kind: "add-edge",
          edge: { id: "edge-cycle", from: "node-vectors", to: "node-spans" },
        },
        {
          kind: "add-edge",
          edge: { id: "edge-dangling", from: "node-unlabelled", to: "node-absent" },
        },
      ],
      ["node-absent"],
    );
    throw new Error("expected graph diff compilation to fail");
  } catch (error) {
    expect(error).toBeInstanceOf(GraphDiffCompileError);
    if (!(error instanceof GraphDiffCompileError)) throw error;
    expect(error.report).toMatchObject({
      valid: false,
      cycles: [["node-spans", "node-vectors"]],
      danglingEndpoints: [{ edge: "edge-dangling", missing: ["node-absent"] }],
      missingDisplayLabels: ["node-unlabelled"],
      cone: { targets: ["node-absent"], missingTargets: ["node-absent"], nodes: [] },
    });
  }
});

test("a Personal Notebook keeps effective content when optional theory displays are supplied", () => {
  const course = revision;
  const personal: PatchRevision = {
    ref: {
      identity: "patch-personal",

      digest: `sha256:${"b".repeat(64)}`,
    },
    bases: [course.ref],

    metadata: { properties: { "patch:title": "Personal" }, citations: [] },
    delta: {
      operations: [
        {
          kind: "add-metadata-set",
          metadataSet: {
            id: "metadata-a-notebook",
            subjects: [{ kind: "node", id: "node-vectors" }],
            properties: {
              "display:label": "Vectors from my Notebook",
              "pedagogy:lesson": "My bridge into vectors",
            },
          },
        },
      ],
    },
  };
  const personalBundle: ClosedPatchBundle = {
    terminal: personal.ref,
    revisions: [personal, course],
  };

  const courseLabelled = compileGraph({
    bundle: personalBundle,
    query: { tag: "patch:course" },

    annotations: {},
  });
  const learnerAware = compileGraph({
    bundle: personalBundle,
    appearance: {
      nodes: {
        "node-vectors": [{ tag: "arbitrary", caption: "a theory fact", cites: ["obs-source"] }],
      },
    },
    annotations: {},
  });

  expect(courseLabelled.nodes.map(({ id, label, contentSource }) => ({ id, label, contentSource }))).toEqual(
    learnerAware.nodes.map(({ id, label, contentSource }) => ({ id, label, contentSource })),
  );
  expect(courseLabelled.nodes.find((node) => node.id === "node-vectors")).toMatchObject({
    label: "Vectors from my Notebook",
    tags: [],
    contentSource: personal.ref,
  });
  expect(learnerAware.nodes.find((node) => node.id === "node-vectors")?.tags).toEqual([
    { tag: "arbitrary", caption: "a theory fact", cites: ["obs-source"] },
  ]);
});

test("metadata precedence uses the whole exact Patch ref", () => {
  const first: PatchRevision = {
    ...revision,
    delta: {
      operations: [
        { kind: "add-node", node: { id: "node-shared" } },
        {
          kind: "add-metadata-set",
          metadataSet: {
            id: "metadata-first",
            subjects: [{ kind: "node", id: "node-shared" }],
            properties: { "display:label": "First" },
          },
        },
      ],
    },
  };
  const second: PatchRevision = {
    ...revision,
    ref: { ...revision.ref, identity: "patch-second", digest: `sha256:${"c".repeat(64)}` },
    delta: {
      operations: [
        {
          kind: "add-metadata-set",
          metadataSet: {
            id: "metadata-second",
            subjects: [{ kind: "node", id: "node-shared" }],
            properties: { "display:label": "Second" },
          },
        },
        { kind: "add-node", node: { id: "node-shared" } },
      ],
    },
  };
  const personal: PatchRevision = {
    ...revision,
    ref: { ...revision.ref, identity: "patch-personal", digest: `sha256:${"d".repeat(64)}` },
    bases: [first.ref, second.ref],

    delta: { operations: [] },
  };

  const graph = compileGraph({
    bundle: { terminal: personal.ref, revisions: [first, second, personal] },

    annotations: {},
  });

  expect(graph.nodes[0]?.label).toBe("Second");
});

test("content source follows the effective display label after metadata edits", () => {
  const foundation = revision;
  const contribution: PatchRevision = {
    ...revision,
    ref: { ...revision.ref, identity: "patch-contribution", digest: `sha256:${"f".repeat(64)}` },
    bases: [foundation.ref],

    delta: {
      operations: [
        {
          kind: "add-metadata-set",
          metadataSet: {
            id: "metadata-vectors",
            subjects: [{ kind: "node", id: "node-vectors" }],
            properties: { "display:label": "Vectors, revised" },
          },
        },
      ],
    },
  };

  const graph = compileGraph({
    bundle: { terminal: contribution.ref, revisions: [contribution, foundation] },

    annotations: {},
  });

  expect(graph.nodes.find((node) => node.id === "node-vectors")).toMatchObject({
    label: "Vectors, revised",
    contentSource: contribution.ref,
  });
});

test("a Node's effective display:description projects beside its label", () => {
  const described = (
    identity: `patch-${string}`,
    digit: string,
    description: string,
    bases: PatchRevision[],
  ): PatchRevision => ({
    ...revision,
    ref: { ...revision.ref, identity, digest: `sha256:${digit.repeat(64)}` },
    bases: bases.map((base) => base.ref),
    delta: {
      operations: [
        {
          kind: "add-metadata-set",
          metadataSet: {
            id: "metadata-vectors",
            subjects: [{ kind: "node", id: "node-vectors" }],
            properties: { "display:label": "Vectors", "display:description": description },
          },
        },
      ],
    },
  });
  const first = described("patch-describe", "d", "Arrows you can add and scale.", [revision]);
  const revised = described("patch-describe-again", "e", "Lists of numbers you can add and scale.", [first, revision]);

  const graph = compileGraph({
    bundle: { terminal: revised.ref, revisions: [revised, first, revision] },
    annotations: {},
  });

  expect(graph.nodes.find((node) => node.id === "node-vectors")?.description).toBe(
    "Lists of numbers you can add and scale.",
  );
  expect(graph.nodes.find((node) => node.id === "node-spans")).not.toHaveProperty("description");
});

const templateRevision: PatchRevision = candidateRevision("patch-language-template", {
  bases: [],
  metadata: { properties: { "patch:title": "Language template" }, citations: [] },
  delta: {
    operations: [
      { kind: "add-node", node: { id: "node-lexicon" } },
      { kind: "add-node", node: { id: "node-grammar" } },
      {
        kind: "add-metadata-set",
        metadataSet: {
          id: "metadata-lexicon",
          subjects: [{ kind: "node", id: "node-lexicon" }],
          properties: { "display:label": "Lexicon", "pedagogy:elaborate": true },
        },
      },
      {
        kind: "add-metadata-set",
        metadataSet: {
          id: "metadata-grammar",
          subjects: [{ kind: "node", id: "node-grammar" }],
          properties: { "display:label": "Grammar", "pedagogy:elaborate": false },
        },
      },
      {
        kind: "define-tag",
        tag: { name: "language", nodes: ["node-lexicon", "node-grammar"], edges: [], metadataSets: [] },
      },
      { kind: "define-tag", tag: { name: "strand:lexicon", nodes: ["node-lexicon"], edges: [], metadataSets: [] } },
      { kind: "define-tag", tag: { name: "lesson:first-words", nodes: ["node-lexicon"], edges: [], metadataSets: [] } },
    ],
  },
});
const templateBundle: ClosedPatchBundle = { terminal: templateRevision.ref, revisions: [templateRevision] };

function elaboration(child: NodeId, parent: NodeId): SemanticOperation[] {
  return [
    { kind: "add-node", node: { id: child } },
    {
      kind: "add-metadata-set",
      metadataSet: {
        id: `metadata-${child}`,
        subjects: [{ kind: "node", id: child }],
        properties: { "display:label": child },
      },
    },
    { kind: "add-edge", edge: { id: `edge-${child}`, from: child, to: parent } },
  ];
}

function membership(diff: { graph: ResolvedGraph }, node: NodeId): string[] {
  return diff.graph.tags.filter((tag) => tag.nodes.includes(node)).map(({ name }) => name);
}

test("a new prerequisite of an elaborate Node joins its authored method tags, but not lesson tags", async () => {
  const diff = await compileDiff(
    templateBundle,
    [...elaboration("node-words", "node-lexicon"), ...elaboration("node-verbs", "node-grammar")],
    ["node-lexicon"],
  );
  expect(membership(diff, "node-words")).toEqual(["language", "strand:lexicon"]);
  // Grammar is not marked elaborate, so its new prerequisite has nothing to follow.
  expect(membership(diff, "node-verbs")).toEqual([]);
  // The returned operations alone reproduce the membership.
  expect(membership(await compileDiff(templateBundle, diff.operations, ["node-lexicon"]), "node-words")).toEqual([
    "language",
    "strand:lexicon",
  ]);
});

test("sparse Notebook compilation resolves its candidate and fetches only newly demanded base labels", async () => {
  const full = candidateRevision(templateRevision.ref.identity, templateRevision);
  const base = candidateRevision("patch-base", revision);
  const dependent = candidateRevision("patch-dependent", { ...emptyPatch(), bases: [base.ref] });
  const notebook = candidateRevision("patch-notebook", {
    ...emptyPatch(),
    bases: [full.ref, { ...dependent.ref, take: "needed" }],
    delta: {
      operations: [{ kind: "add-metadata-set", metadataSet: { id: "metadata-old", subjects: [], properties: {} } }],
    },
  });
  const revisions = [full, base, dependent, notebook];
  const bundle = { terminal: notebook.ref, revisions };
  const packed = revisions.map(packPatchContent);
  const store = sparseStoreFromPacked(packed);
  const pages = new Map(packPatchContent(base).manifest.nodeMetadataChunks);
  const fresh = pages.get("node-spans")?.[0];
  const absent = pages.get("node-vectors")?.[0];
  if (!fresh || !absent) throw new Error("expected separate label pages");
  const selection = sparseNotebookSelection(packPatchContent(notebook).manifest, NO_NODE_ALIASES);
  const previous = await extractSparseClosure(notebook.ref, store, { selection });
  expect(new Map(previous.chunks).has(fresh)).toBe(false);
  expect((await resolveSparsePatch(notebook.ref, sparseStoreFromBundle(previous), { selection })).graph).toEqual(
    resolvePatchBundle(bundle, undefined, selection),
  );
  const reads = new Set<string>();
  const input = {
    terminal: notebook.ref,
    store: {
      ...store,
      async getChunk(d: typeof notebook.ref.digest) {
        reads.add(d);
        return d === absent ? undefined : store.getChunk(d);
      },
    },
  };
  const operations: SemanticOperation[] = [
    ...elaboration("node-words", "node-lexicon"),
    { kind: "add-edge", edge: { id: "edge-fresh", from: "node-words", to: "node-spans" } },
  ];
  const args = [
    operations,
    ["node-words"],
    [{ kind: "based_on", source: full.ref }],
    ["metadata-old"],
    selection,
  ] as const;
  const { content, ...diff } = await compileSparseGraphDiff(input, ...args);
  const next = candidateRevision(notebook.ref.identity, content);
  expect(diff.report.compiledAgainst).toEqual(notebook.ref);
  expect(diff.graph).toEqual(
    resolvePatchBundle({ terminal: next.ref, revisions: [full, base, dependent, next] }, undefined, selection),
  );
  expect(membership(diff, "node-words")).toEqual(["language", "strand:lexicon"]);
  expect(reads.has(fresh)).toBe(true);
  expect(reads.has(absent)).toBe(false);

  for (const [invalid, expected] of [
    [[{ kind: "add-node", node: { id: "node-unlabelled" } }], { missingDisplayLabels: ["node-unlabelled"] }],
    [
      [{ kind: "add-edge", edge: { id: "edge-missing", from: "node-words", to: "node-absent" } }],
      { danglingEndpoints: [{ edge: "edge-missing", missing: ["node-absent", "node-words"] }] },
    ],
    [
      [{ kind: "add-edge", edge: { id: "edge-loop", from: "node-lexicon", to: "node-lexicon" } }],
      { cycles: [["node-lexicon"]] },
    ],
  ] satisfies [SemanticOperation[], object][]) {
    const report = async (run: () => unknown) => {
      try {
        await run();
      } catch (e) {
        if (e instanceof GraphDiffCompileError) return e.report;
        throw e;
      }
      throw new Error("expected compilation to fail");
    };
    expect(
      await report(() => compileSparseGraphDiff(input, invalid, [], [], ["metadata-old"], selection)),
    ).toMatchObject({ valid: false, ...expected });
  }
});

test("an explicit tag definition is the complete membership and excludes a prerequisite", async () => {
  const diff = await compileDiff(
    templateBundle,
    [
      ...elaboration("node-words", "node-lexicon"),
      {
        kind: "define-tag",
        tag: { name: "language", nodes: ["node-lexicon", "node-grammar"], edges: [], metadataSets: [] },
      },
    ],
    ["node-lexicon"],
  );
  expect(membership(diff, "node-words")).toEqual(["strand:lexicon"]);
});
