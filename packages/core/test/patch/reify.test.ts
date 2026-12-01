import { expect, test } from "bun:test";
import {
  reifyView,
  relocateReifiedEntities,
  resolvePatchBundle,
  type Citation,
  type ExactPatchRef,
  type PatchContent,
  type PatchRevision,
} from "../../src/patch";
import { evaluateView } from "../../src/patch/view";

function ref(identity: `patch-${string}`, fill: string): ExactPatchRef {
  return {
    identity,

    digest: `sha256:${fill.repeat(64)}`,
  };
}

test("reification creates an independent root from exactly the View result", () => {
  const foundation: PatchRevision = {
    ref: ref("patch-foundation", "1"),
    bases: [],

    delta: {
      operations: [
        { kind: "add-node", node: { id: "node-foundation" } },
        {
          kind: "add-metadata-set",
          metadataSet: {
            id: "metadata-foundation",
            subjects: [{ kind: "node", id: "node-foundation" }],
            properties: { "display:label": "Foundation" },
          },
        },
      ],
    },
    metadata: { properties: { "patch:title": "Foundation" }, citations: [] },
  };
  const source: PatchRevision = {
    ref: ref("patch-source", "2"),
    bases: [foundation.ref],

    delta: {
      operations: [
        { kind: "add-node", node: { id: "node-source" } },
        { kind: "add-node", node: { id: "node-outside-view" } },
        {
          kind: "add-metadata-set",
          metadataSet: {
            id: "metadata-outside-view",
            subjects: [{ kind: "node", id: "node-outside-view" }],
            properties: { "display:label": "Outside View" },
          },
        },
        {
          kind: "add-edge",
          edge: {
            id: "edge-source-foundation",
            from: "node-source",
            to: "node-foundation",
          },
        },
        {
          kind: "define-tag",
          tag: {
            name: "topic:complete",
            nodes: ["node-foundation", "node-source"],
            edges: ["edge-source-foundation"],
            metadataSets: ["metadata-foundation"],
          },
        },
      ],
    },
    metadata: {
      properties: { "patch:title": "Source", "patch:curriculum": true },
      citations: [],
    },
  };
  const sourceBundle = { terminal: source.ref, revisions: [source, foundation] };
  const resolvedSource = resolvePatchBundle(sourceBundle);
  const selected = evaluateView(resolvedSource, {
    id: "view-publication",
    name: "Publication",
    createdAt: "2026-09-02T00:00:00.000Z",
    query: { tag: "topic:complete" },
    metadata: {},
  });

  const target = {
    metadata: {
      properties: {
        "patch:title": "Independent",
        "patch:author": "Ada",
        "patch:curriculum": true,
      },
      citations: [],
    },
  };
  const reified = reifyView(selected, target);
  const targetRevision: PatchRevision = {
    ref: ref("patch-independent", "3"),
    bases: reified.bases,

    delta: reified.delta,
    metadata: reified.metadata,
  };
  const resolvedTarget = resolvePatchBundle({
    terminal: targetRevision.ref,
    revisions: [targetRevision],
  });

  expect(reified.bases).toEqual([]);
  expect({
    nodes: resolvedTarget.nodes,
    edges: resolvedTarget.edges,
    metadataSets: resolvedTarget.metadataSets,
    tags: resolvedTarget.tags.filter((tag) => tag.name === "topic:complete"),
  }).toEqual({
    nodes: selected.nodes,
    edges: selected.edges,
    metadataSets: selected.metadataSets,
    tags: selected.tags.filter((tag) => tag.name === "topic:complete"),
  });
  expect(resolvedSource.nodes.map(({ id }) => id)).toContain("node-outside-view");
  expect(selected.nodes.map(({ id }) => id)).not.toContain("node-outside-view");
  expect(resolvedTarget.nodes.map(({ id }) => id)).not.toContain("node-outside-view");
  expect(resolvedTarget.tags.map((tag) => tag.name)).toContain("patch:patch-independent:curriculum");
  expect(resolvedTarget.tags.map((tag) => tag.name)).not.toContain("patch:patch-source:curriculum");
  expect(Object.hasOwn(reified, "identity")).toBe(false);
  expect(reified.metadata.citations).toEqual([
    {
      kind: "reified_from",
      source: source.ref,
      formerBases: [foundation.ref],
      entities: {
        nodes: [
          { source: "node-foundation", target: "node-foundation" },
          { source: "node-source", target: "node-source" },
        ],
        edges: [{ source: "edge-source-foundation", target: "edge-source-foundation" }],
        metadataSets: [{ source: "metadata-foundation", target: "metadata-foundation" }],
        materials: [],
      },
    },
  ]);
});

test("capture qualifies authored identities and restores retained references to their stored names", () => {
  const citation = {
    kind: "reified_from",
    source: ref("patch-notebook", "8"),
    formerBases: [],
    entities: {
      nodes: [{ source: "node-own", target: "node-own" }],
      edges: [
        { source: "edge-own", target: "edge-own" },
        { source: "edge-kept", target: "edge-kept" },
      ],
      metadataSets: [
        { source: "metadata-own", target: "metadata-own" },
        { source: "metadata-kept", target: "metadata-kept" },
      ],
      materials: [],
    },
  } as const satisfies Citation;
  const capture: PatchContent = {
    bases: [{ ...ref("patch-retained", "9"), take: { kind: "only", nodes: ["node-base"], edges: ["edge-old-kept"] } }],
    delta: {
      operations: [
        { kind: "add-node", node: { id: "node-own" } },
        { kind: "add-edge", edge: { id: "edge-own", from: "node-own", to: "node-base" } },
        {
          kind: "add-metadata-set",
          metadataSet: {
            id: "metadata-own",
            subjects: [
              { kind: "node", id: "node-own" },
              { kind: "edge", id: "edge-own" },
            ],
            properties: {},
          },
        },
        {
          kind: "define-tag",
          tag: {
            name: "topic:group",
            nodes: ["node-own"],
            edges: ["edge-own", "edge-kept"],
            metadataSets: ["metadata-own", "metadata-kept"],
          },
        },
      ],
    },
    metadata: { properties: {}, citations: [citation, citation] },
  };
  const aliases = {
    nodes: new Map<`node-${string}`, `node-${string}`>(),
    edges: new Map([["edge-old-kept", "edge-kept"]] as const),
    metadataSets: new Map([["metadata-old-kept", "metadata-kept"]] as const),
  };
  const relocated = relocateReifiedEntities(capture, "node-abc-", aliases);
  expect(relocated.bases).toEqual(capture.bases);
  expect(relocated.delta.operations).toEqual([
    { kind: "add-node", node: { id: "node-abc-own" } },
    { kind: "add-edge", edge: { id: "edge-abc-own", from: "node-abc-own", to: "node-base" } },
    {
      kind: "add-metadata-set",
      metadataSet: {
        id: "metadata-abc-own",
        subjects: [
          { kind: "node", id: "node-abc-own" },
          { kind: "edge", id: "edge-abc-own" },
        ],
        properties: {},
      },
    },
    {
      kind: "define-tag",
      tag: {
        name: "topic:group",
        nodes: ["node-abc-own"],
        edges: ["edge-abc-own", "edge-old-kept"],
        metadataSets: ["metadata-abc-own", "metadata-old-kept"],
      },
    },
  ]);
  expect(relocated.metadata.citations).toEqual([
    citation,
    {
      ...citation,
      entities: {
        nodes: [{ source: "node-own", target: "node-abc-own" }],
        edges: [
          { source: "edge-own", target: "edge-abc-own" },
          { source: "edge-kept", target: "edge-old-kept" },
        ],
        metadataSets: [
          { source: "metadata-own", target: "metadata-abc-own" },
          { source: "metadata-kept", target: "metadata-old-kept" },
        ],
        materials: [],
      },
    },
  ]);
  for (const entities of [
    { ...citation.entities, edges: [...citation.entities.edges, { source: "edge-abc-own", target: "edge-abc-own" }] },
    {
      ...citation.entities,
      metadataSets: [...citation.entities.metadataSets, { source: "metadata-abc-own", target: "metadata-abc-own" }],
    },
  ] as const) {
    expect(() =>
      relocateReifiedEntities(
        { ...capture, metadata: { ...capture.metadata, citations: [{ ...citation, entities }] } },
        "node-abc-",
        aliases,
      ),
    ).toThrow("would have the same capture identity");
  }
});

test("non-reification Citations never become Patch dependencies", () => {
  const revision: PatchRevision = {
    ref: ref("patch-citing", "4"),
    bases: [],

    delta: { operations: [{ kind: "add-node", node: { id: "node-citing" } }] },
    metadata: {
      properties: { "patch:title": "Citing" },
      citations: [
        { kind: "derived_from", source: ref("patch-derived-source", "5") },
        { kind: "based_on", source: ref("patch-based-source", "6") },
        { kind: "inspired_by", source: ref("patch-inspiration", "7") },
        { kind: "external_source", source: "https://example.com/source" },
      ],
    },
  };

  const resolved = resolvePatchBundle({ terminal: revision.ref, revisions: [revision] });

  expect(resolved.patchOrder).toEqual([revision.ref]);
  expect(resolved.nodes).toEqual([{ id: "node-citing" }]);
});
