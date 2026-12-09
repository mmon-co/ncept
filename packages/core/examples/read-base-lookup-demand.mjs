// Run from the checkout: bun packages/core/examples/read-base-lookup-demand.mjs
import {
  candidateRevision,
  deriveBaseResolution,
  emptyPatch,
  patchDirectoryKeyHash,
  readBaseLookupDemand,
  sparseStoreFromContents,
} from "../src/patch/index.ts";

// The tag resolves to no members. Its authored references still reach a foreign directory.
for (const members of [["metadata-0"], ["metadata-4"], Array.from({ length: 2048 }, (_, i) => `metadata-${i}`)]) {
  const whole = candidateRevision("patch-whole", {
    ...emptyPatch(),
    delta: {
      operations: [{ kind: "define-tag", tag: { name: "check", nodes: [], edges: [], metadataSets: members } }],
    },
  });
  const { summary, pages } = await deriveBaseResolution({ bases: [whole.ref] }, sparseStoreFromContents([whole]));
  const stored = new Map(pages),
    reads = [];
  const reader = {
    summary,
    page: async (key) => {
      reads.push(key);
      return stored.get(key);
    },
  };
  const hash = patchDirectoryKeyHash("metadata-hidden");
  const [lower, upper] =
    members.length === 1
      ? [hash[0], (parseInt(hash[0], 16) + 1).toString(16)]
      : [patchDirectoryKeyHash("metadata-4"), patchDirectoryKeyHash("metadata-4") + "0"];
  console.log({
    members: members.length,
    lower,
    upper,
    demand: await readBaseLookupDemand(reader, lower, upper),
    reads,
  });
}
