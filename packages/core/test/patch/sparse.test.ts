import { expect, test } from "bun:test";
import { readReadyPrefix, variantLayerFixture } from "./variant-layer";
import {
  candidateRevision,
  contentDigest,
  patchDirectoryKeyHash,
  emptyPatch,
  packPatchContent,
  readSparsePatchTranslation,
  resolvePatchBundle,
  reifyView,
  reifySparseView,
  MAX_PATCH_CHUNK_BYTES,
  resolveSparsePatch,
  extractSparseClosure,
  verifySparseBundle,
  resolveSparseBundle,
  resolvedGraphAttachmentHashes,
  resolveSparseVariantBundle,
  resolveSparseVariantStack,
  resolveSparsePatchWithVariants,
  resolveAvailableSparsePatchGraph,
  deriveVariantPrefix,
  readOverlaidGraph,
  tryWorkingVariantReading,
  variantPrefixSets,
  NO_NODE_ALIASES,
  materialKey,
  provenanceOf,
  sparseNotebookSelection,
  sparseStoreFromPacked,
  deriveBaseResolution,
  readBaseRootExport,
  exactPatchRefKey,
  type EdgeId,
  type PatchId,
  type SparsePatchStore,
  type ContentDigest,
  type SemanticOperation as Op,
  type BaseRef,
  type NodeId,
  type MetadataSetId,
  type PatchRevision,
  type SparseResolutionOptions,
} from "../../src";
const rev = (id: PatchId, bases: BaseRef[], ops: Op[], properties = {}) =>
  candidateRevision(id, { ...emptyPatch({ properties, citations: [] }), bases, delta: { operations: ops } });
const node = (id: NodeId): Op => ({ kind: "add-node", node: { id } });
const tag = (name: string, nodes: NodeId[] = []): Op => ({
  kind: "define-tag",
  tag: { name, nodes, edges: [], metadataSets: [] },
});
const ref = (id: string) => ({ playground: "notes", id });
const mat = (id: string, about: NodeId[], depends: string[] = []): Op => ({
  kind: "add-material",
  material: {
    ...ref(id),
    type: "note",
    about,
    content: { kind: "blob", hash: contentDigest(id), mediaType: "text/plain" },
    meta: {},
    ...(depends.length ? { dependsOn: depends.map(ref) } : {}),
  },
});
const mset = (id: MetadataSetId, names: string[], label: string = id): Op => ({
  kind: "add-metadata-set",
  metadataSet: { id, properties: { "display:label": label }, subjects: names.map((name) => ({ kind: "tag", name })) },
});
const marker = (id: NodeId): Op => ({
  kind: "add-metadata-set",
  metadataSet: { id: `metadata-${id}`, properties: {}, subjects: [{ kind: "node", id }] },
});
test("shared sparse chunks are fetched under every reading revision", async () => {
  const a = rev("patch-a", [], [mat("shared", [])]);
  const b = rev("patch-b", [], [mat("shared", [])], { "display:label": "B" });
  const top = rev("patch-top", [a.ref, b.ref], []);
  const revisions = [a, b, top];
  const packed = revisions.map(packPatchContent);
  const backing = sparseStoreFromPacked(packed);
  const shared = packed[0]?.manifest.materialProjection;
  if (!shared) throw new Error("fixture needs a shared projection");
  const reads = new Set<ContentDigest>();
  const store: SparsePatchStore = {
    ...backing,
    getChunk(d, owner) {
      expect(revisions.some((r, i) => r.ref.digest === owner && packed[i]?.chunks.has(d))).toBe(true);
      if (d === shared && owner) reads.add(owner);
      return backing.getChunk(d, owner);
    },
  };
  const result = await resolveSparsePatch(top.ref, store);
  for (const r of [a, b]) expect(result.reachedChunksByOwner.get(r.ref.digest)?.has(shared)).toBe(true);
  const owners = new Set([a.ref.digest, b.ref.digest]);
  expect(reads).toEqual(owners);
  reads.clear();
  await extractSparseClosure(top.ref, store);
  expect(reads).toEqual(owners);
  reads.clear();
  await resolveAvailableSparsePatchGraph(
    top.ref,
    store,
    [a, b].map(({ ref: terminal }) => ({ terminal, store })),
  );
  expect(reads).toEqual(owners);
});

test("an editable terminal justifies its own omitted chunks but no extra base chunks", async () => {
  const base = rev("patch-base", [], [node("node-x"), mat("hidden", ["node-x"])]);
  const top = rev(
    "patch-top",
    [{ ...base.ref, take: "needed" }],
    [mat("deleted", []), { kind: "remove-material", ...ref("deleted") }],
  );
  const options = { selection: new Map([[base.ref.identity, base.ref]]), completeTerminal: true };
  const store = sparseStoreFromPacked([base, top].map(packPatchContent));
  const bundle = await extractSparseClosure(top.ref, store, options);
  const verified = await verifySparseBundle(bundle, options);
  const own = new Set(packPatchContent(top).chunks.keys());
  expect(verified.reachedChunksByOwner.get(top.ref.digest)).toEqual(own);
  expect(await verifySparseBundle(bundle, { selection: options.selection }).then(() => "", String)).toContain("unused");
  for (const d of own)
    expect(
      await verifySparseBundle({ ...bundle, chunks: bundle.chunks.filter(([k]) => k !== d) }, options).then(
        () => "",
        String,
      ),
    ).toContain("chunk");
  const extra = [...packPatchContent(base).chunks].find(([d]) => !verified.reachedChunks.has(d));
  if (!extra) throw new Error("fixture needs an unreached base chunk");
  expect(
    await verifySparseBundle({ ...bundle, chunks: [...bundle.chunks, extra] }, options).then(() => "", String),
  ).toContain("unused");
});

async function compare(
  r: PatchRevision,
  bases: PatchRevision[],
  absent: readonly string[] = [],
  options: SparseResolutionOptions = {},
) {
  const revisions = [...bases, r],
    store = sparseStoreFromPacked(revisions.map(packPatchContent));
  const result = await resolveSparsePatch(
    r.ref,
    { ...store, getChunk: (d) => (absent.includes(d) ? Promise.resolve(undefined) : store.getChunk(d)) },
    options,
  );
  const graph = resolvePatchBundle({ terminal: r.ref, revisions }, options.availablePlaygrounds, options.selection);
  expect(result.graph).toEqual(
    options.includeMaterials === false
      ? { ...graph, materials: [], unavailablePlaygrounds: [], provenance: { ...graph.provenance, materials: [] } }
      : graph,
  );
  return result;
}
test("path-local only and needed exports rejoin a full adoption without reading omitted payloads", async () => {
  const edge = { kind: "add-edge", edge: { id: "edge-xy", from: "node-x", to: "node-y" } } as const;
  const a = rev(
    "patch-a",
    [],
    [
      node("node-x"),
      node("node-y"),
      node("node-z"),
      edge,
      marker("node-x"),
      marker("node-z"),
      tag("empty"),
      mset("metadata-tag", ["empty"]),
      mat("M", ["node-x"]),
      mat("loose", []),
    ],
  );
  const manifest = packPatchContent(a).manifest;
  const b = rev(
    "patch-b",
    [
      {
        ...a.ref,
        take: {
          kind: "only",
          nodes: ["node-x", "node-y"],
          edges: [],
          materials: [],
          metadataSets: ["metadata-tag"],
          tagSubjects: ["empty"],
        },
      },
    ],
    [],
  );
  const c = rev(
    "patch-c",
    [{ ...a.ref, take: "needed" }],
    [
      {
        kind: "add-metadata-set",
        metadataSet: { id: "metadata-edge", properties: {}, subjects: [{ kind: "edge", id: "edge-xy" }] },
      },
    ],
  );
  const excluded = manifest.nodeMetadataChunks.flatMap(([n, ds]) => (n === "node-z" ? ds : []));
  await compare(
    b,
    [a],
    [...excluded, ...manifest.nodeMaterialChunks.flatMap(([, ds]) => ds), ...manifest.sharedMaterialIndex.unattached],
  );
  await compare(c, [a], [...excluded, ...manifest.sharedMaterialIndex.unattached]);
  await compare(rev("patch-join", [b.ref, c.ref], []), [b, c, a], excluded);
  await compare(rev("patch-full", [b.ref, c.ref, a.ref], []), [b, c, a]);
  const mats = [
    ...(manifest.materialProjection ? [manifest.materialProjection] : []),
    ...manifest.materialIndex.map(([, d]) => d),
    ...manifest.nodeMaterialChunks.flatMap(([, ds]) => ds),
    ...manifest.sharedMaterialIndex.unattached,
  ];
  await compare(rev("patch-map", [b.ref, c.ref, a.ref], []), [b, c, a], mats, { includeMaterials: false });
  const store = sparseStoreFromPacked([a, b].map(packPatchContent));
  expect(
    await resolveSparsePatch(b.ref, { ...store, getManifest: async () => manifest }).then(() => "", String),
  ).toContain("invalid Patch manifest");
  expect(
    await resolveSparsePatch(b.ref, { ...store, getChunk: async () => ({ kind: "fragment", data: "tampered" }) }).then(
      () => "",
      String,
    ),
  ).toContain("invalid Patch chunk");
});
test("selection rebinds Edge masks before needed traverses prerequisites", async () => {
  const edge = { kind: "add-edge", edge: { from: "node-x", to: "node-y", id: "edge-xy" } } as const;
  const a = rev("patch-a", [], [node("node-x"), node("node-y"), edge]);
  const selected = rev("patch-a", [], [marker("node-x"), ...a.delta.operations]);
  const b = rev(
    "patch-b",
    [{ ...a.ref, take: "needed" }],
    [
      mat("Y", ["node-y"]),
      {
        kind: "mask-contribution",
        mask: { source: a.ref, operationIndex: 2, entity: { kind: "edge", id: "edge-xy" } },
      },
    ],
  );
  const options = { selection: new Map([[a.ref.identity, selected.ref]]) };
  const result = await compare(
    b,
    [a, selected],
    packPatchContent(selected).manifest.nodeMetadataChunks.flatMap(([, ds]) => ds),
    options,
  );
  expect(result.graph.nodes).toEqual([{ id: "node-y" }]);
});
test("a dependency reaches a fragmented cross-Node Material through a spilled directory bucket", async () => {
  const keys: string[] = [];
  for (let i = 0; keys.length < 2000; i++) {
    const id = String(i);
    if (patchDirectoryKeyHash(JSON.stringify(["notes", id]))[0] === "a") keys.push(id);
  }
  const target = keys.pop() ?? "target";
  const library = mat(target, ["node-y"]);
  if (library.kind !== "add-material") throw new Error("invalid fixture");
  const a = rev(
    "patch-a",
    [],
    [
      node("node-x"),
      node("node-y"),
      node("node-z"),
      mat("M", ["node-x"], [target]),
      { ...library, material: { ...library.material, type: "large".repeat(70000) } },
      ...keys.map((k) => mat(k, ["node-y"])),
      mat("unused", ["node-z"]),
    ],
  );
  const b = rev("patch-b", [{ ...a.ref, take: { kind: "only", nodes: ["node-x"] } }], []);
  const packed = packPatchContent(a);
  const result = await compare(
    b,
    [a],
    packed.manifest.nodeMaterialChunks.flatMap(([n, ds]) =>
      ds.filter((d) => {
        const c = packed.chunks.get(d);
        return (
          n === "node-z" || (n === "node-y" && c?.kind === "operations" && !c.operations.some((e) => e.index === 4))
        );
      }),
    ),
  );
  expect([...result.reachedChunks].some((d) => packed.chunks.get(d)?.kind === "directory-branch")).toBe(true);
  expect(result.graph.materials).toHaveLength(2);
});
test("a Material mask validates the original operation without opening the edit that moved it", async () => {
  const moved = mat("M", ["node-y"]);
  if (moved.kind !== "add-material") throw new Error();
  const a = rev(
    "patch-a",
    [],
    [node("node-x"), node("node-y"), mat("M", ["node-x"]), { ...moved, kind: "edit-material" }],
  );
  const b = rev(
    "patch-b",
    [{ ...a.ref, take: { kind: "only", nodes: ["node-x"] } }],
    [
      {
        kind: "mask-contribution",
        mask: { source: a.ref, operationIndex: 2, entity: { kind: "material", ...ref("M") } },
      },
    ],
  );
  await compare(
    b,
    [a],
    packPatchContent(a).manifest.nodeMaterialChunks.flatMap(([n, ds]) => (n === "node-y" ? ds : [])),
  );
  const c = rev(
    "patch-c",
    [{ ...a.ref, take: { kind: "only", nodes: ["node-x"], materials: [] } }],
    [{ kind: "edit-material", material: { ...moved.material, about: [] } }],
  );
  await compare(c, [a]);
});
test("an intermediate Material alone can retain a dependency exported through a later take", async () => {
  for (const own of [false, true])
    for (const dep of [false, true]) {
      const m = mat("M", ["node-y"], dep ? ["T"] : []);
      const a = rev("patch-a", [], [mat("T", []), ...(own ? [] : [node("node-y"), m])]);
      const b = rev(
        "patch-b",
        [{ ...a.ref, take: { kind: "only", nodes: own ? [] : ["node-y"] } }],
        own ? [node("node-y"), m] : [],
      );
      const c = rev("patch-c", [{ ...b.ref, take: { kind: "only", nodes: [], materials: [ref("T")] } }], []);
      const result = await compare(
        c,
        [a, b],
        packPatchContent(own ? b : a).manifest.nodeMaterialChunks.flatMap(([, ds]) => ds),
      );
      expect(result.graph.materials.map((m) => m.id)).toEqual(dep ? ["T"] : []);
    }
});
test("discovery can join set identities even when a subsequent take drops every indexed Node", async () => {
  const pair = (id: MetadataSetId): Op => ({
    kind: "add-metadata-set",
    metadataSet: {
      id,
      subjects: [
        { kind: "node", id: "node-x" },
        { kind: "node", id: "node-y" },
      ],
      properties: {},
    },
  });
  const a = rev("patch-a", [], [node("node-x"), node("node-y"), pair("metadata-m")]);
  const b = rev("patch-b", [{ ...a.ref, take: { kind: "only", nodes: ["node-x"] } }], [], { "patch:label": true });
  for (const same of [false, true]) {
    const d = rev("patch-d", [], [node("node-x"), node("node-y"), pair(same ? "metadata-m" : "metadata-n")]);
    const r = rev("patch-r", [b.ref, d.ref], []);
    const c = rev("patch-c", [{ ...r.ref, take: { kind: "needed", include: { tag: "patch:patch-b:label" } } }], []);
    const top = rev("patch-top", [{ ...c.ref, take: { kind: "only", nodes: ["node-y"] } }], []);
    const missing = same
      ? []
      : [a, d].flatMap((r) => packPatchContent(r).manifest.sharedMetadataIndex.nodes.flatMap(([, ds]) => ds));
    const result = await compare(top, [a, b, d, r, c], missing);
    expect(result.graph.nodes.map((n) => n.id)).toEqual(same ? ["node-y"] : []);
  }
});
test("a discovery Tag follows surviving set identity across narrowing and independent adoption", async () => {
  for (const independent of [false, true])
    for (const swap of [false, true]) {
      const a = rev(
        "patch-a",
        [],
        [
          tag("T"),
          tag("U"),
          ...(independent
            ? [mset("metadata-m", ["T", "U"])]
            : [mset("metadata-m", [swap ? "U" : "T"]), mset("metadata-n", [swap ? "T" : "U"])]),
        ],
        { "patch:label": true },
      );
      const b = rev(
        "patch-b",
        [
          {
            ...a.ref,
            take: {
              kind: "only",
              nodes: [],
              ...(independent ? { tagSubjects: ["T"] } : { metadataSets: ["metadata-m"], tagSubjects: ["T", "U"] }),
            },
          },
        ],
        [],
      );
      const d = rev("patch-d", [], [tag("T"), tag("U"), mset(swap ? "metadata-n" : "metadata-m", ["T", "U"], "D")]);
      const r = rev("patch-r", independent ? [b.ref, d.ref] : [b.ref], [
        node("node-x"),
        node("node-y"),
        node("node-z"),
        tag("T", ["node-x"]),
        tag("U", ["node-y"]),
        marker("node-x"),
        marker("node-y"),
        marker("node-z"),
      ]);
      const c = rev("patch-c", [{ ...r.ref, take: { kind: "needed", include: { tag: "patch:patch-a:label" } } }], []);
      const kept: NodeId[] = independent ? (swap ? ["node-x"] : ["node-x", "node-y"]) : [swap ? "node-y" : "node-x"];
      const missing = packPatchContent(r).manifest.nodeMetadataChunks.flatMap(([n, ds]) =>
        kept.includes(n) ? [] : ds,
      );
      if (!independent)
        missing.push(
          ...packPatchContent(a).manifest.tagMetadataChunks.flatMap(([t, ds]) => (t === (swap ? "T" : "U") ? ds : [])),
        );
      const result = await compare(c, independent ? [a, b, d, r] : [a, b, r], missing);
      expect(result.graph.nodes.map((n) => n.id)).toEqual(kept);
    }
});

test("capture and exact mask lookups leave excluded siblings on a shared metadata page unread", async () => {
  for (const fragmented of [false, true])
    for (const reversed of [false, true]) {
      const pair = (["x", "y"] as const).map((key): Op => ({
        kind: "add-metadata-set",
        metadataSet: {
          id: `metadata-${key}`,
          subjects: [{ kind: "node", id: "node-a" }],
          properties: { text: key.repeat(fragmented ? MAX_PATCH_CHUNK_BYTES : 1) },
        },
      }));
      const a = rev(
        "patch-a",
        [],
        [
          node("node-a"),
          ...(reversed ? pair.toReversed() : pair),
          node("node-out"),
          marker("node-out"),
          { kind: "add-edge", edge: { id: "edge-out", from: "node-a", to: "node-out" } },
          {
            kind: "add-metadata-set",
            metadataSet: { id: "metadata-edge", properties: {}, subjects: [{ kind: "edge", id: "edge-out" }] },
          },
          tag("out"),
          mset("metadata-tag", ["out"]),
          mat("kept", ["node-a"]),
        ],
      );
      const take = { kind: "only", nodes: ["node-a"], metadataSets: [] } as const;
      const b = rev(
        "patch-b",
        [{ ...a.ref, take }],
        [
          {
            kind: "add-metadata-set",
            metadataSet: { id: "metadata-y", subjects: [{ kind: "node", id: "node-a" }], properties: { text: "mine" } },
          },
        ],
      );
      const base = packPatchContent(a);
      const omitted = new Set([
        ...base.manifest.tagMetadataChunks.flatMap(([, ds]) => ds),
        ...base.manifest.edgeMetadataChunks.flatMap(([, ds]) => ds),
        ...base.manifest.nodeMetadataChunks.flatMap(([n, ds]) => (n === "node-out" ? ds : [])),
      ]);
      for (const page of base.chunks.values())
        if (page.kind === "operations")
          for (const e of page.operations)
            if ("keyHash" in e && e.keyHash === patchDirectoryKeyHash("metadata-x") && typeof e.fragments !== "string")
              for (const d of e.fragments) omitted.add(d);
      const materialPages = new Set(base.manifest.nodeMaterialChunks.flatMap(([, ds]) => ds));
      const target = { metadata: b.metadata };
      const bundle = { terminal: b.ref, revisions: [a, b] };
      const view = resolvePatchBundle(bundle);
      const mask = {
        source: a.ref,
        entity: { kind: "metadata-set", id: "metadata-y" },
        operationIndex: reversed ? 1 : 2,
      } as const;
      const dense = reifyView(view, target, { bundle, bases: [a.ref] });
      expect(dense.delta.operations).toContainEqual({ kind: "mask-contribution", mask });
      const variant = rev(
        "patch-v",
        [{ ...a.ref, take: { ...take, metadataSets: ["metadata-y"], materials: [] } }],
        [{ kind: "mask-contribution", mask }],
        { "patch:variant-of": "patch-a@^1.0.0" },
      );
      const next = rev("patch-a", [], [node("node-extra"), ...a.delta.operations]);
      const all = sparseStoreFromPacked([a, b, variant, next].map(packPatchContent));
      const reads = new Set<string>();
      const store = {
        ...all,
        getChunk: (d: Parameters<typeof all.getChunk>[0]) => {
          reads.add(d);
          return all.getChunk(d);
        },
      };
      expect(await reifySparseView(view, target, { bundle: { terminal: b.ref, store }, bases: [a.ref] })).toEqual(
        dense,
      );
      expect([...materialPages].some((d) => reads.has(d))).toBe(false);
      const allowed = rev("patch-only", [...variant.bases], []);
      await compare(allowed, [a], [...omitted]);
      const v = { terminal: variant.ref, store };
      expect((await resolveSparsePatch(variant.ref, store)).graph).toEqual(
        resolvePatchBundle({ terminal: v.terminal, revisions: [variant, a] }),
      );
      expect(await resolveSparseVariantBundle({ terminal: next.ref, store }, v, "1.0.1")).toEqual(
        await resolveSparseVariantBundle(
          { terminal: next.ref, store: all },
          { terminal: variant.ref, store: all },
          "1.0.1",
        ),
      );
      expect([...omitted].filter((d) => reads.has(d))).toEqual([]);
    }
});

test("a sparse closure verifies exactly the pages justifying the selected attachment hashes", async () => {
  const blob = (text: string) => ({ kind: "blob", hash: contentDigest(text), mediaType: "text/plain" }) as const;
  const attachment = (id: NodeId): Op => ({
    kind: "add-metadata-set",
    metadataSet: { id: `metadata-${id}`, subjects: [{ kind: "node", id }], properties: { audio: blob(id) } },
  });
  const base = rev(
    "patch-base",
    [],
    [
      node("node-x"),
      node("node-y"),
      attachment("node-x"),
      attachment("node-y"),
      mat("X", ["node-x"]),
      mat("Y", ["node-y"]),
    ],
    { cover: blob("base") },
  );
  const current = rev("patch-base", [], [...base.delta.operations, node("node-z")], { cover: blob("current") });
  const terminal = rev("patch-take", [{ ...base.ref, take: { kind: "only", nodes: ["node-x"] } }], []);
  const store = sparseStoreFromPacked([base, current, terminal].map(packPatchContent));
  const authored = await extractSparseClosure(terminal.ref, store);
  const options = { selection: new Map([[base.ref.identity, current.ref]]) };
  expect(sparseNotebookSelection(packPatchContent(terminal).manifest, NO_NODE_ALIASES).get(base.ref.identity)).toEqual(
    terminal.bases[0],
  );
  const selected = await extractSparseClosure(terminal.ref, store, options);
  const graph = await resolveSparseBundle(selected, options);
  expect(resolvedGraphAttachmentHashes(graph)).toEqual(new Set(["X", "node-x", "current"].map(contentDigest)));
  const extra = packPatchContent(current).manifest.nodeMaterialChunks.find(([id]) => id === "node-y")?.[1][0];
  if (!extra) throw new Error("expected the excluded Material page");
  expect(selected.chunks.some(([digest]) => digest === extra)).toBe(false);
  const untouched = await store.getChunk(extra);
  if (!untouched) throw new Error("expected the excluded Material payload");
  const refusal = (bundle: unknown, scope?: SparseResolutionOptions) =>
    verifySparseBundle(bundle, scope).then(() => "", String);
  expect(await refusal({ ...selected, chunks: [...selected.chunks, [extra, untouched]] }, options)).toContain("unused");
  const retained = {
    ...selected,
    manifests: [...new Map([...selected.manifests, ...authored.manifests])],
    chunks: [...new Map([...selected.chunks, ...authored.chunks])],
  };
  expect((await verifySparseBundle(retained, options)).graph).toEqual(graph);
  expect(await refusal(retained)).toContain("unused");
  const first = selected.chunks[0];
  if (!first) throw new Error("expected a reached page");
  expect(
    await refusal(
      { ...selected, chunks: [[first[0], { kind: "fragment", data: "tampered" }], ...selected.chunks.slice(1)] },
      options,
    ),
  ).toContain("invalid or repeated Patch chunk");
  expect(
    await refusal({ ...selected, manifests: [[current.ref.digest, packPatchContent(base).manifest]] }, options),
  ).toContain("invalid or repeated Patch manifest");
});

test("sparse translation plans under two human layers with the untaken base pages absent", async () => {
  const { base, variant } = variantLayerFixture();
  const library = rev(
    "patch-library",
    [],
    [node("node-skip"), mat("unreached", ["node-skip"]), ...base.delta.operations],
  );
  const source = rev(base.ref.identity, [{ ...library.ref, take: { kind: "only", nodes: ["node-a", "node-b"] } }], [], {
    "patch:title": "Original title",
  });
  const layers = ["a", "b"].map((id, i) =>
    rev(
      i ? "patch-second" : "patch-first",
      [source.ref],
      [
        {
          kind: "mask-contribution",
          mask: {
            source: library.ref,
            operationIndex: 4 + i,
            entity: { kind: "metadata-set", id: i ? "metadata-b" : "metadata-a" },
            property: "display:label",
          },
        },
        {
          kind: "add-metadata-set",
          metadataSet: {
            id: i ? "metadata-b" : "metadata-a",
            subjects: [{ kind: "node", id: i ? "node-b" : "node-a" }],
            properties: { "display:label": id },
          },
        },
      ],
      variant.metadata.properties,
    ),
  );
  const packed = [library, source, ...layers].map(packPatchContent);
  const store = sparseStoreFromPacked(packed);
  const sparse = await Promise.all([source, ...layers].map(({ ref }) => extractSparseClosure(ref, store)));
  const omitted = packed[0]?.manifest.nodeMaterialChunks.find(([n]) => n === "node-skip")?.[1] ?? [];
  const [sourceBundle, ...humanVariants] = sparse;
  if (!sourceBundle) throw new Error("missing sparse source");
  expect(omitted.length).toBeGreaterThan(0);
  for (const bundle of sparse) expect(bundle.chunks.some(([d]) => omitted.includes(d))).toBe(false);
  const args = { sourceVersion: "1.6.0", locale: "zh-CN" };
  const { plan } = await readSparsePatchTranslation({ ...args, source: sourceBundle, humanVariants });
  expect(plan.texts.map((t) => t.text)).toEqual(["Original title"]);
  expect(plan.documents).toHaveLength(1);
});

for (const remove of [false, true])
  test(`sparse variant rebasing and available-layer reads match whole-store reads${remove ? " after Node removal" : ""}`, async () => {
    const fixture = variantLayerFixture(remove);
    const withUnused = (source: PatchRevision) =>
      rev(
        source.ref.identity,
        [],
        [...source.delta.operations, node("node-skip"), marker("node-skip"), mat("unreached", ["node-skip"])],
      );
    const base = withUnused(fixture.base);
    const current = withUnused(fixture.current);
    const take = { kind: "only", nodes: ["node-a", "node-b"] } as const;
    const wider = { ...take, nodes: [...take.nodes, "node-skip"] } as const;
    const makeVariant = (identity: PatchId, selected: NonNullable<BaseRef["take"]> = take) =>
      rev(
        identity,
        [{ ...base.ref, take: selected }],
        fixture.variant.delta.operations.map((op) =>
          op.kind === "mask-contribution" ? { ...op, mask: { ...op.mask, source: base.ref } } : op,
        ),
        fixture.variant.metadata.properties,
      );
    const first = makeVariant("patch-first", wider);
    const second = makeVariant("patch-second");
    const other = rev("patch-other", [], [node("node-other")]);
    const notebook = rev("patch-notebook", [{ ...current.ref, take: wider }, other.ref], [node("node-own")]);
    const packed = [base, current, first, second, other, notebook].map(packPatchContent);
    const excluded = new Set(
      packed.flatMap(({ manifest }) =>
        [...manifest.nodeMaterialChunks, ...manifest.nodeMetadataChunks].flatMap(([n, ds]) =>
          n === "node-skip" ? ds : [],
        ),
      ),
    );
    const all = sparseStoreFromPacked(packed);
    const store = {
      ...all,
      getChunk: (d: Parameters<typeof all.getChunk>[0]) =>
        excluded.has(d) ? Promise.resolve(undefined) : all.getChunk(d),
    };
    const source = { terminal: current.ref, store };
    const variants = [first, second].map(({ ref }) => ({ terminal: ref, store }));
    const complete = (revision: PatchRevision) => ({ terminal: revision.ref, store: all });
    const expected = await resolveSparseVariantBundle(complete(current), complete(second), "1.6.0");
    expect(await resolveSparseVariantBundle(source, { terminal: second.ref, store }, "1.6.0")).toEqual(expected);
    const stacked = await resolveSparseVariantStack(complete(current), [first, second].map(complete), "1.6.0");
    // Both layers apply, and the higher one replaces the lower one's translation.
    expect(stacked.patchOrder).toEqual([current.ref, first.ref, second.ref]);
    const lesson = materialKey({ playground: "document", id: "lesson" });
    expect(provenanceOf(stacked.provenance.materials, lesson)?.map(({ patch }) => patch)).toEqual([second.ref]);
    expect(await resolveSparseVariantStack(source, variants, "1.6.0")).toEqual(stacked);
    const layers = [{ source, variants, sourceVersion: "1.6.0" }];
    const completeLayers = [
      { source: complete(current), variants: [first, second].map(complete), sourceVersion: "1.6.0" },
    ];
    const allBases = [source, { terminal: other.ref, store }];
    const full = await resolveAvailableSparsePatchGraph(
      notebook.ref,
      all,
      [current, other].map(complete),
      completeLayers,
    );
    expect(full.patchOrder).toEqual([current.ref, first.ref, second.ref, other.ref, notebook.ref]);
    const layered = await resolveSparsePatchWithVariants(notebook.ref, store, layers);
    expect(layered.graph).toEqual(full);
    expect(layered.staleMasks).toEqual([...expected.staleMasks, ...expected.staleMasks]);
    expect(await resolveAvailableSparsePatchGraph(notebook.ref, store, allBases, layers)).toEqual(full);
    const partial = await resolveAvailableSparsePatchGraph(notebook.ref, all, [complete(current)], completeLayers);
    expect(partial.patchOrder).toEqual([current.ref, first.ref, second.ref]);
    expect(partial.nodes.map(({ id }) => id)).not.toContain("node-own");
    expect(await resolveAvailableSparsePatchGraph(notebook.ref, store, [source], layers)).toEqual(partial);

    // Stored prefix sets: derived with whole authority, read with only the Notebook's own chunks.
    const exact = rev(
      "patch-exact",
      [{ ...current.ref, take }],
      [{ kind: "add-metadata-set", metadataSet: { id: "metadata-exact", subjects: [], properties: { note: "x" } } }],
      fixture.variant.metadata.properties,
    );
    // A translation of the other base, so the Notebook can break a middle layer but not a later one.
    const otherZh = rev(
      "patch-other-zh",
      [other.ref],
      [{ kind: "add-metadata-set", metadataSet: { id: "metadata-other-zh", subjects: [], properties: { note: "y" } } }],
      { "patch:variant-of": "patch-other@^1.4.0", "patch:locale": "zh-CN" },
    );
    // Its own Material compiles over the source but conflicts with the note first and second add,
    // in the projection, so per-layer skip drops the layer and keeps the next one.
    const conflicting = rev(
      notebook.ref.identity,
      [...notebook.bases],
      [
        {
          kind: "add-material",
          material: {
            playground: "document",
            id: "variant-note",
            type: "note",
            about: ["node-a"],
            content: { kind: "blob", hash: contentDigest("x"), mediaType: "text/plain" },
            meta: {},
          },
        },
      ],
    );
    const whole = sparseStoreFromPacked([...packed, ...[exact, otherZh, conflicting].map(packPatchContent)]);
    const set = { bases: notebook.bases };
    type Layers = [PatchRevision, PatchRevision[]][];
    const on = (variants: PatchRevision[]): Layers => [[current, variants]];
    async function prefixReading(
      terminal: PatchRevision,
      variants: Layers,
      { ready = Infinity, available }: { ready?: number; available?: BaseRef[] } = {},
    ) {
      const layers = variants.map(([source, vs]) => ({
        source: source.ref,
        variants: vs.map((v) => v.ref),
        sourceVersion: "1.6.0",
      }));
      const prefixes = await Promise.all(
        variantPrefixSets(available ? { bases: available } : set, layers).map(async (prefix, i) => {
          if (i > ready) return undefined;
          const stored = await deriveVariantPrefix(prefix, whole);
          const pages = new Map(stored.pages);
          return { base: { summary: stored.summary, page: async (index: string) => pages.get(index) } };
        }),
      );
      const own: SparsePatchStore = {
        getManifest: (d) => whole.getManifest(d),
        getChunk: (d, owner) => (owner === terminal.ref.digest ? whole.getChunk(d, owner) : Promise.resolve(undefined)),
      };
      const { base, overlay } = await readReadyPrefix(terminal, own, prefixes, available);
      return readOverlaidGraph(base, overlay);
    }
    const inline = (variants: Layers) =>
      variants.map(([source, vs]) => ({
        source: { terminal: source.ref, store: whole },
        variants: vs.map((v) => ({ terminal: v.ref, store: whole })),
        sourceVersion: "1.6.0",
      }));
    const withVariants = async (terminal: PatchRevision, variants: Layers) =>
      (await resolveSparsePatchWithVariants(terminal.ref, whole, inline(variants))).graph;
    const [sourceBase] = notebook.bases;
    if (!sourceBase) throw new Error("missing source base");
    for (const terminal of [notebook, conflicting])
      for (const variants of [[first, second], [second], [exact], [first, exact], [exact, first]]) {
        expect(await prefixReading(terminal, on(variants))).toEqual(await withVariants(terminal, on(variants)));
        expect(await prefixReading(terminal, on(variants), { available: [sourceBase] })).toEqual(
          await resolveAvailableSparsePatchGraph(
            terminal.ref,
            whole,
            [{ terminal: current.ref, store: whole }],
            inline(on(variants)),
          ),
        );
      }
    expect(await prefixReading(notebook, on([first, second]), { ready: 1 })).toEqual(
      await withVariants(notebook, on([first])),
    );
    const twoLayers: Layers = [
      [current, [first]],
      [other, [otherZh]],
    ];
    expect(await prefixReading(notebook, twoLayers)).toEqual(await withVariants(notebook, twoLayers));
    // The middle-layer case: per-layer skip keeps the later layer, the prefix reading stops before the broken one.
    const brokenMiddle = await prefixReading(conflicting, twoLayers);
    expect(brokenMiddle).toEqual(await withVariants(conflicting, remove ? twoLayers : []));
    if (!remove) expect(brokenMiddle).not.toEqual(await withVariants(conflicting, twoLayers));
  });

test("a pending whole-source working variant and Notebook replay over a ready prefix in both readings", async () => {
  const source = rev("patch-source", [], [node("node-source"), marker("node-source")]);
  const other = rev("patch-other", [], [node("node-other")]);
  const otherVariant = rev("patch-other-zh", [other.ref], [node("node-other-zh")], {
    "patch:variant-of": "patch-other@^1.0.0",
  });
  const variant = rev(
    "patch-source-zh",
    [source.ref],
    [
      {
        kind: "mask-contribution",
        mask: { source: source.ref, operationIndex: 1, entity: { kind: "metadata-set", id: "metadata-node-source" } },
      },
      {
        kind: "add-metadata-set",
        metadataSet: {
          id: "metadata-node-source",
          subjects: [{ kind: "node", id: "node-source" }],
          properties: { note: "translated" },
        },
      },
      node("node-variant"),
    ],
    { "patch:variant-of": "patch-source@^1.0.0", "patch:machine-translation": true },
  );
  const withheld = rev("patch-withheld", [], [node("node-withheld")]);
  const notebook = rev("patch-notebook", [source.ref, other.ref, withheld.ref], [node("node-own")]);
  const whole = sparseStoreFromPacked([source, other, withheld, variant, otherVariant, notebook].map(packPatchContent));
  const onlyOwn: SparsePatchStore = {
    ...whole,
    getChunk(d, owner) {
      if (owner !== notebook.ref.digest && owner !== variant.ref.digest) throw new Error("read a stored source chunk");
      return whole.getChunk(d, owner);
    },
  };
  const layers = [
    { source: other.ref, variants: [otherVariant.ref], sourceVersion: "1.0.0" },
    { source: source.ref, variants: [variant.ref], sourceVersion: "1.0.0" },
  ];
  const input = (terminal: PatchRevision["ref"]) => ({ terminal, store: whole });
  const inline = layers.map((l) => ({ ...l, source: input(l.source), variants: l.variants.map(input) }));
  for (const available of [undefined, [source.ref, other.ref]]) {
    const [_, lower, target] = variantPrefixSets({ bases: available ?? notebook.bases }, layers);
    if (!lower || !target || !layers[1]) throw new Error("missing working prefix");
    const stored = await deriveVariantPrefix(lower, whole);
    const pages = new Map(stored.pages);
    const base = { summary: stored.summary, page: async (index: string) => pages.get(index) };
    const replay = await tryWorkingVariantReading(
      notebook.ref,
      onlyOwn,
      lower,
      { base },
      layers[1],
      {
        terminal: variant.ref,
        store: onlyOwn,
      },
      available,
    );
    if (!replay || !("overlay" in replay)) throw new Error("working variant did not replay as an overlay");
    const expected = available
      ? await resolveAvailableSparsePatchGraph(notebook.ref, whole, available.map(input), inline)
      : (await resolveSparsePatchWithVariants(notebook.ref, whole, inline)).graph;
    expect(await readOverlaidGraph(base, replay.overlay)).toEqual(expected);
  }
});

test("a working variant over a source that narrows a shared ancestor replays the source's stored export", async () => {
  // P exports only node-x of X; Y imports X whole. The stored rows merge both paths; P's stored
  // export keeps W's discovery tag from widening to node-y.
  const x = rev("patch-x", [], [node("node-x"), node("node-y")]);
  const p = rev("patch-p", [{ ...x.ref, take: { kind: "only", nodes: ["node-x"] } }], [node("node-p")]);
  const y = rev("patch-y", [x.ref], [node("node-yy")]);
  const other = rev("patch-other", [], [node("node-other")]);
  const otherVariant = rev("patch-other-zh", [other.ref], [node("node-other-zh")], {
    "patch:variant-of": "patch-other@^1.0.0",
  });
  const w = rev("patch-p-zh", [p.ref], [node("node-v")], {
    "patch:variant-of": "patch-p@^1.0.0",
    "patch:machine-translation": true,
  });
  const withheld = rev("patch-withheld", [], [node("node-withheld")]);
  const notebook = rev("patch-notebook", [p.ref, y.ref, other.ref, withheld.ref], [node("node-own")]);
  const whole = sparseStoreFromPacked([x, p, y, other, otherVariant, w, withheld, notebook].map(packPatchContent));
  const onlyOwn: SparsePatchStore = {
    ...whole,
    getChunk(d, owner) {
      if (owner !== notebook.ref.digest && owner !== w.ref.digest) throw new Error("read a stored source chunk");
      return whole.getChunk(d, owner);
    },
  };
  const layers = [
    { source: other.ref, variants: [otherVariant.ref], sourceVersion: "1.0.0" },
    { source: p.ref, variants: [w.ref], sourceVersion: "1.0.0" },
  ];
  const input = (terminal: PatchRevision["ref"]) => ({ terminal, store: whole });
  const inline = layers.map((l) => ({ ...l, source: input(l.source), variants: l.variants.map(input) }));
  const expected = (await resolveSparsePatchWithVariants(notebook.ref, whole, inline)).graph;
  expect(expected.tags.find((t) => t.name === "patch:patch-p-zh:machine-translation")?.nodes).toEqual([
    "node-p",
    "node-v",
    "node-x",
  ]);
  for (const available of [undefined, [p.ref, y.ref, other.ref]]) {
    const [_, lower, target] = variantPrefixSets({ bases: available ?? notebook.bases }, layers);
    if (!lower || !target || !layers[1]) throw new Error("missing working prefix");
    const stored = await deriveVariantPrefix(lower, whole);
    const pages = new Map(stored.pages);
    const base = { summary: stored.summary, page: async (index: string) => pages.get(index) };
    const replay = await tryWorkingVariantReading(
      notebook.ref,
      onlyOwn,
      lower,
      { base },
      layers[1],
      { terminal: w.ref, store: onlyOwn },
      available,
    );
    if (!replay || !("overlay" in replay)) throw new Error("working variant did not replay as an overlay");
    expect(await readOverlaidGraph(base, replay.overlay)).toEqual(
      available ? await resolveAvailableSparsePatchGraph(notebook.ref, whole, available.map(input), inline) : expected,
    );
  }
});

test("a pending narrowing working variant replays in place of its source over a ready prefix", async () => {
  const edge = (id: EdgeId, from: NodeId, to: NodeId): Op => ({ kind: "add-edge", edge: { id, from, to } });
  const variantOf = (id: string) => ({ "patch:variant-of": id + "@^1.0.0", "patch:machine-translation": true });
  const only = (r: PatchRevision, take: Extract<BaseRef["take"], { kind: "only" }>): BaseRef => ({ ...r.ref, take });
  /** Both readings of a Notebook over roots, with source's whole root replaced by variant. */
  async function replay(
    revisions: PatchRevision[],
    roots: PatchRevision[],
    source: PatchRevision,
    variant: PatchRevision,
  ) {
    const withheld = rev("patch-withheld", [], [node("node-withheld")]);
    const notebook = rev("patch-notebook", [...roots.map((r) => r.ref), withheld.ref], [node("node-own")]);
    const whole = sparseStoreFromPacked([...revisions, variant, withheld, notebook].map(packPatchContent));
    const onlyOwn: SparsePatchStore = {
      ...whole,
      getChunk(d, owner) {
        if (owner !== notebook.ref.digest && owner !== variant.ref.digest)
          throw new Error("read a stored source chunk");
        return whole.getChunk(d, owner);
      },
    };
    const layer = { source: source.ref, variants: [variant.ref], sourceVersion: "1.0.0" };
    const input = (terminal: PatchRevision["ref"]) => ({ terminal, store: whole });
    const inline = [{ ...layer, source: input(source.ref), variants: [input(variant.ref)] }];
    const graphs = [];
    for (const available of [undefined, roots.map((r) => r.ref)]) {
      const [lower, target] = variantPrefixSets({ bases: available ?? notebook.bases }, [layer]);
      if (!lower || !target) throw new Error("missing working prefix");
      const stored = await deriveVariantPrefix(lower, whole);
      const pages = new Map(stored.pages);
      const base = { summary: stored.summary, page: async (index: string) => pages.get(index) };
      const reading = await tryWorkingVariantReading(
        notebook.ref,
        onlyOwn,
        lower,
        { base },
        layer,
        { terminal: variant.ref, store: onlyOwn },
        available,
      );
      if (!reading || !("graph" in reading)) throw new Error("narrowing working variant did not replay");
      const expected = available
        ? await resolveAvailableSparsePatchGraph(notebook.ref, whole, available.map(input), inline)
        : (await resolveSparsePatchWithVariants(notebook.ref, whole, inline)).graph;
      expect(reading.graph).toEqual(expected);
      graphs.push(expected);
    }
    return graphs;
  }
  const ids = (graph: { nodes: readonly { id: string }[] }) => graph.nodes.map((n) => n.id);

  // The source's Nodes a, b, new; the variant takes only a.
  const s = rev("patch-s", [], [node("node-a"), node("node-b"), node("node-new"), marker("node-b")]);
  const v = rev("patch-s-zh", [only(s, { kind: "only", nodes: ["node-a"] })], [node("node-v")], variantOf("patch-s"));
  for (const graph of await replay([s], [s], s, v)) expect(ids(graph)).not.toContain("node-b");

  // P and Y share X's MetadataSet; the variant's take drops subject b and keeps Y's c.
  const subjects = (nodes: NodeId[]): Op => ({
    kind: "add-metadata-set",
    metadataSet: { id: "metadata-m", properties: {}, subjects: nodes.map((id) => ({ kind: "node", id })) },
  });
  const x = rev(
    "patch-x",
    [],
    [node("node-a"), node("node-b"), node("node-c"), subjects(["node-a", "node-b", "node-c"])],
  );
  const p = rev(
    "patch-p",
    [only(x, { kind: "only", nodes: ["node-a", "node-b"], metadataSets: ["metadata-m"] })],
    [node("node-p")],
  );
  const y = rev("patch-y", [only(x, { kind: "only", nodes: ["node-c"], metadataSets: ["metadata-m"] })], []);
  const w = rev(
    "patch-p-zh",
    [only(p, { kind: "only", nodes: ["node-a"], metadataSets: ["metadata-m"] })],
    [node("node-v")],
    variantOf("patch-p"),
  );
  for (const graph of await replay([x, p, y], [p, y], p, w)) {
    expect(ids(graph)).toContain("node-c");
    expect(graph.metadataSets.find((m) => m.id === "metadata-m")?.subjects).toHaveLength(2);
  }

  // Swapping which sibling masks each prerequisite edge flips what the variant's needed take keeps.
  const e = rev(
    "patch-e",
    [],
    [
      node("node-a"),
      node("node-b"),
      node("node-c"),
      edge("edge-ba", "node-b", "node-a"),
      edge("edge-ca", "node-c", "node-a"),
    ],
  );
  const mask = (operationIndex: number): Op => ({
    kind: "mask-contribution",
    mask: { source: e.ref, operationIndex, entity: { kind: "edge", id: operationIndex === 3 ? "edge-ba" : "edge-ca" } },
  });
  const kept = [];
  for (const [left, right] of [
    [3, 4],
    [4, 3],
  ] as const) {
    const q = rev("patch-q", [e.ref], [mask(left)]);
    const r = rev("patch-r", [e.ref], [mask(right)]);
    const qv = rev(
      "patch-q-zh",
      [{ ...q.ref, take: { kind: "needed", include: { cone: { targets: ["node-a"] } } } }],
      [node("node-v")],
      variantOf("patch-q"),
    );
    const [graph] = await replay([e, q, r], [q, r], q, qv);
    kept.push(graph?.tags.find((t) => t.name === "patch:patch-q-zh:machine-translation")?.nodes);
  }
  expect(kept[0]).not.toEqual(kept[1]);

  // X adds a Material, P edits it; narrowing P drops the edit and shows X's original body.
  const body = (type: string): Op => ({
    kind: "add-material",
    material: {
      playground: "notes",
      id: "M",
      type,
      about: ["node-a"],
      content: { kind: "blob", hash: contentDigest(type), mediaType: "text/plain" },
      meta: {},
    },
  });
  const mx = rev("patch-x", [], [node("node-a"), body("original")]);
  const edited = body("edited");
  if (edited.kind !== "add-material") throw new Error("expected a Material");
  const mp = rev("patch-p", [mx.ref], [{ kind: "edit-material", material: edited.material }]);
  const mw = rev(
    "patch-p-zh",
    [only(mp, { kind: "only", nodes: ["node-a"], materials: [] })],
    [node("node-v")],
    variantOf("patch-p"),
  );
  for (const graph of await replay([mx, mp], [mx, mp], mp, mw)) expect(graph.materials[0]?.type).toBe("original");

  // An intermediate revision's needed take selects a,b or a,c by a prerequisite edge P later drops.
  const material = body("real body");
  const discovered = [];
  for (const from of ["node-b", "node-c"] as const) {
    const dx = rev(
      "patch-x",
      [],
      [node("node-a"), node("node-b"), node("node-c"), edge("edge-prereq", from, "node-a"), material],
    );
    const z = rev(
      "patch-z",
      [{ ...dx.ref, take: { kind: "needed", include: { cone: { targets: ["node-a"] } } } }],
      [],
      {
        "patch:machine-translation": true,
      },
    );
    const dp = rev(
      "patch-p",
      [
        only(z, { kind: "only", nodes: ["node-a"], materials: [{ playground: "notes", id: "M" }] }),
        only(dx, { kind: "only", nodes: ["node-a", "node-b", "node-c"], edges: [] }),
      ],
      [],
    );
    const dw = rev(
      "patch-w",
      [{ ...dp.ref, take: { kind: "needed", include: { tag: "patch:patch-z:machine-translation" } } }],
      [node("node-v")],
      { "patch:variant-of": "patch-p@^1.0.0" },
    );
    const [graph] = await replay([dx, z, dp], [dp], dp, dw);
    discovered.push(graph && ids(graph));
  }
  expect(discovered[0]).not.toEqual(discovered[1]);
});

test("a stored base resolution reads back every root's path export, values and mask authors included", async () => {
  const at = (r: PatchRevision, ops: [number, Op][]) => [exactPatchRefKey(r.ref), ops] as const;
  const whole = (...revisions: PatchRevision[]) =>
    revisions.map((r) =>
      at(
        r,
        r.delta.operations.map((op, i): [number, Op] => [i, op]),
      ),
    );
  const subjects = (ids: NodeId[]): Op => ({
    kind: "add-metadata-set",
    metadataSet: { id: "metadata-m", properties: {}, subjects: ids.map((id) => ({ kind: "node", id })) },
  });
  const mask = (source: PatchRevision, operationIndex: number, id: EdgeId): Op => ({
    kind: "mask-contribution",
    mask: { source: source.ref, operationIndex, entity: { kind: "edge", id } },
  });
  const edge = (id: EdgeId, from: NodeId, to: NodeId): Op => ({ kind: "add-edge", edge: { id, from, to } });
  // P narrows metadata-m to [a, b]; Y keeps Node c, so the joined rows keep subject c.
  const x = rev(
    "patch-x",
    [],
    [node("node-a"), node("node-b"), node("node-c"), subjects(["node-a", "node-b", "node-c"])],
  );
  const only = (nodes: NodeId[]): BaseRef => ({
    ...x.ref,
    take: { kind: "only", nodes, metadataSets: ["metadata-m"] },
  });
  const p = rev("patch-p", [only(["node-a", "node-b"])], [node("node-p")]);
  const y = rev("patch-y", [only(["node-c"])], []);
  const free = rev("patch-free", [], [node("node-free")]);
  // Swapping which sibling masks which edge leaves the stored edge rows identical.
  const e = rev(
    "patch-e",
    [],
    [
      node("node-a"),
      node("node-b"),
      node("node-c"),
      edge("edge-ab", "node-a", "node-b"),
      edge("edge-ac", "node-a", "node-c"),
    ],
  );
  const siblings = (left: number, right: number) => [
    rev("patch-q", [e.ref], [mask(e, left, left === 3 ? "edge-ab" : "edge-ac")]),
    rev("patch-r", [e.ref], [mask(e, right, right === 3 ? "edge-ab" : "edge-ac")]),
  ];
  type Expected = [PatchRevision, ReturnType<typeof whole>][];
  const cases: [PatchRevision[], Expected][] = [
    [
      [x, p, y, free],
      [
        [
          p,
          [
            at(x, [
              [0, node("node-a")],
              [1, node("node-b")],
              [3, subjects(["node-a", "node-b"])],
            ]),
            ...whole(p),
          ],
        ],
        [
          y,
          [
            at(x, [
              [2, node("node-c")],
              [3, subjects(["node-c"])],
            ]),
            ...whole(y),
          ],
        ],
        [free, whole(free)],
      ],
    ],
    ...[siblings(3, 4), siblings(4, 3)].map((roots): [PatchRevision[], Expected] => [
      [e, ...roots],
      roots.map((root) => [root, whole(e, root)]),
    ]),
  ];
  for (const [revisions, roots] of cases) {
    const store = sparseStoreFromPacked(revisions.map(packPatchContent));
    const stored = await deriveBaseResolution({ bases: roots.map(([root]) => root.ref) }, store);
    // The read goes only through the stored pages: no manifest or chunk of any source.
    const pages = new Map(stored.pages);
    const reader = { summary: stored.summary, page: async (index: string) => pages.get(index) };
    for (const [root, expected] of roots)
      expect(await readBaseRootExport(reader, root.ref)).toEqual(Object.fromEntries(expected));
  }
});

for (const remove of [false, true])
  test(`rebased and stacked working variants replay over the stored prefix below them${remove ? " after Node removal" : ""}`, async () => {
    // W is written against the older source: its Beta label mask goes stale, its Alpha label and
    // lesson masks rebase. L1's take keeps them; L0's take drops both rebased targets from the stored
    // rows' contributions, so W no longer compiles over it and the reading stays at L0's prefix.
    // L3's take drops only the stale Beta target, which T (W without its Beta-node notes) still
    // compiles over: stored targets carry the authored value the staleness comparison needs.
    const { base, current, variant: w } = variantLayerFixture(remove);
    const claim = w.metadata.properties;
    const alpha = current.delta.operations.findIndex(
      (op) => op.kind === "add-metadata-set" && op.metadataSet.id === "metadata-a",
    );
    const maskAlpha: Op = {
      kind: "mask-contribution",
      mask: {
        source: current.ref,
        operationIndex: alpha,
        entity: { kind: "metadata-set", id: "metadata-a" },
        property: "display:label",
      },
    };
    const label = (text: string): Op => ({
      kind: "add-metadata-set",
      metadataSet: {
        id: "metadata-a",
        subjects: [{ kind: "node", id: "node-a" }],
        properties: { "display:label": text },
      },
    });
    const narrowed = (id: PatchId, nodes: NodeId[]) =>
      rev(id, [{ ...current.ref, take: { kind: "only", nodes } }], [marker(nodes[0] ?? "node-a")], claim);
    const l0 = narrowed("patch-l0", ["node-new"]);
    const l1 = narrowed("patch-l1", remove ? ["node-a"] : ["node-a", "node-b"]);
    const l3 = narrowed("patch-l3", ["node-a"]);
    const t = rev("patch-t", [...w.bases], w.delta.operations.slice(0, 6), claim);
    const l2 = rev("patch-l2", [current.ref], [maskAlpha, label("阿")], claim);
    const exact = rev("patch-exact", [current.ref], [maskAlpha, label("甲乙")], claim);
    // Narrowing must replay the synthesized owner too, including its mask on L2's Alpha label.
    const narrow = rev(
      "patch-narrow",
      [{ ...base.ref, take: { kind: "only", nodes: ["node-a"], metadataSets: ["metadata-a"] } }],
      [{ ...maskAlpha, mask: { ...maskAlpha.mask, source: base.ref, operationIndex: 2 } }, label("甲")],
      claim,
    );
    const other = rev("patch-other", [], [node("node-other")]);
    const withheld = rev("patch-withheld", [], [node("node-withheld")]);
    const notebook = rev("patch-notebook", [current.ref, other.ref, withheld.ref], [node("node-own")]);
    const all = [base, current, w, t, l0, l1, l3, l2, exact, narrow, other, withheld, notebook];
    const whole = sparseStoreFromPacked(all.map(packPatchContent));
    const input = (terminal: PatchRevision["ref"]) => ({ terminal, store: whole });
    const cases: [PatchRevision, PatchRevision[]][] = [
      [w, []],
      [w, [l2]],
      [w, [l1]],
      [w, [l1, l2]],
      [w, [l0]],
      [t, [l3]],
      [exact, [l2]],
      [exact, [l1]],
      [narrow, []],
      [narrow, [l2]],
    ];
    for (const [top, lowerVariants] of cases) {
      // Only the Notebook, the working variant and the old base's mask targets are read.
      const readable = new Set([notebook, top, base].map((r) => r.ref.digest));
      const onlyOwn: SparsePatchStore = {
        ...whole,
        getChunk(d, owner) {
          if (!owner || !readable.has(owner)) throw new Error("read a stored source or lower variant chunk");
          return whole.getChunk(d, owner);
        },
      };
      const layers = [
        { source: current.ref, variants: [...lowerVariants, top].map((v) => v.ref), sourceVersion: "1.6.0" },
      ];
      const inline = layers.map((l) => ({ ...l, source: input(l.source), variants: l.variants.map(input) }));
      for (const available of [undefined, [current.ref, other.ref]]) {
        const sets = variantPrefixSets({ bases: available ?? notebook.bases }, layers);
        const lower = sets.at(-2);
        if (!lower || !layers[0]) throw new Error("missing working prefix");
        const stored = await deriveVariantPrefix(lower, whole);
        const pages = new Map(stored.pages);
        const reader = { summary: stored.summary, page: async (index: string) => pages.get(index) };
        const replay = await tryWorkingVariantReading(
          notebook.ref,
          onlyOwn,
          lower,
          { base: reader },
          layers[0],
          { terminal: top.ref, store: onlyOwn },
          available,
        );
        const expected = available
          ? await resolveAvailableSparsePatchGraph(notebook.ref, whole, available.map(input), inline)
          : (await resolveSparsePatchWithVariants(notebook.ref, whole, inline)).graph;
        expect(!!replay).toBe(top !== w || lowerVariants[0] !== l0);
        if (replay) {
          expect(expected.patchOrder).toContainEqual(top.ref);
          expect("graph" in replay ? replay.graph : await readOverlaidGraph(reader, replay.overlay)).toEqual(expected);
          continue;
        }
        // The fallback: the longest ready prefix, the one below the working variant.
        const ready = await Promise.all(
          sets.map(async (set, i) => {
            if (i === sets.length - 1) return undefined;
            const s = await deriveVariantPrefix(set, whole);
            const p = new Map(s.pages);
            return { base: { summary: s.summary, page: async (index: string) => p.get(index) } };
          }),
        );
        const fallback = await readReadyPrefix(notebook, onlyOwn, ready, available);
        expect(expected.patchOrder).not.toContainEqual(top.ref);
        expect(await readOverlaidGraph(fallback.base, fallback.overlay)).toEqual(expected);
      }
    }
  });
test("a mask naming an unread metadata operation as another entity reports it as a different entity", async () => {
  const metadataB: Op = {
    kind: "add-metadata-set",
    metadataSet: { id: "metadata-b", properties: {}, subjects: [{ kind: "node", id: "node-a" }] },
  };
  // [operations, index of metadata-node-a, index of metadata-b]: metadata before and after the Node.
  for (const [ops, staleIndex, validIndex] of [
    [[marker("node-a"), metadataB, node("node-a")], 0, 1],
    [[node("node-a"), marker("node-a"), metadataB], 1, 2],
  ] as const) {
    const base = rev("patch-base", [], [...ops]);
    const stale: Op = {
      kind: "mask-contribution",
      mask: { source: base.ref, operationIndex: staleIndex, entity: { kind: "node", id: "node-a" } },
    };
    const valid: Op = {
      kind: "mask-contribution",
      mask: { source: base.ref, operationIndex: validIndex, entity: { kind: "metadata-set", id: "metadata-b" } },
    };
    for (const masks of [[stale], [stale, valid]]) {
      const top = rev("patch-top", [base.ref], masks);
      const revisions = [base, top];
      const expected = await Promise.resolve()
        .then(() => resolvePatchBundle({ terminal: top.ref, revisions }))
        .then(() => "", String);
      expect(expected).toContain("the source operation contributes to a different entity");
      const store = sparseStoreFromPacked(revisions.map(packPatchContent));
      expect(await resolveSparsePatch(top.ref, store).then(() => "", String)).toBe(expected);
    }
  }
});
