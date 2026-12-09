// Run after building Core: node packages/core/examples/read-base-resolution.mjs
import { contentDigest } from "@mmon-co/ncept-core/digest";
import {
  candidateRevision,
  deriveBaseResolution,
  emptyPatch,
  PatchCompileError,
  readBaseGraph,
  readBaseResolutionState,
  sparseStoreFromContents,
} from "@mmon-co/ncept-core/patch";

const mint = (name, operations, bases = []) =>
  candidateRevision(name, { ...emptyPatch(), bases, delta: { operations } });
const set = (id) => ({
  kind: "add-metadata-set",
  metadataSet: { id: "metadata-s", subjects: [{ kind: "node", id }], properties: {} },
});
async function read(bases, revisions) {
  const stored = await deriveBaseResolution({ bases }, sparseStoreFromContents(revisions));
  const pages = new Map(stored.pages);
  const reader = { summary: stored.summary, page: async (index) => pages.get(index) };
  const state = await readBaseResolutionState(reader);
  console.log("Stored firstError:", state.firstError ?? null);
  const graph = await readBaseGraph(reader);
  console.log("Resolved Materials:", graph.materials);
}
for (const type of ["code", " "]) {
  console.log("Mint code/x with type", JSON.stringify(type));
  try {
    const base = mint("patch-code", [
      {
        kind: "add-material",
        material: {
          playground: "code",
          id: "x",
          type,
          meta: {},
          about: [],
          content: { kind: "blob", mediaType: "text/plain", hash: contentDigest("x") },
        },
      },
    ]);
    await read([{ ...base.ref, take: { kind: "only", nodes: [], materials: [] } }], [base]);
  } catch (error) {
    if (!(error instanceof PatchCompileError)) throw error;
    console.log(error.code, error.message);
  }
}
const nodes = ["node-a", "node-b"];
const base = mint("patch-base", [...nodes.map((id) => ({ kind: "add-node", node: { id } })), set(nodes[0])]);
const moved = mint(
  "patch-moved",
  [
    ...nodes.map((id, operationIndex) => ({
      kind: "mask-contribution",
      mask: { source: base.ref, operationIndex, entity: { kind: "node", id } },
    })),
    set(nodes[1]),
  ],
  [base.ref],
);
console.log("Read the base set with metadata-s moved to node-b");
try {
  await read([moved.ref], [base, moved]);
} catch (error) {
  if (!(error instanceof PatchCompileError)) throw error;
  console.log(error.code, error.message);
}
