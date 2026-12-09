import { contentDigest } from "../../src/digest";
import {
  candidateRevision,
  emptyPatch,
  sparseStoreFromContents,
  type PatchId,
  type SemanticOperation,
} from "../../src/patch";
import type { ResolutionCase } from "./resolution-oracle-cases";

export function conflictCases() {
  const root = candidateRevision("patch-root", {
    ...emptyPatch(),
    delta: {
      operations: [
        { kind: "add-node", node: { id: "node-a" } },
        { kind: "add-node", node: { id: "node-b" } },
      ],
    },
  });
  const set = (id: "node-a" | "node-b"): SemanticOperation => ({
    kind: "add-metadata-set",
    metadataSet: { id: "metadata-s", subjects: [{ kind: "node", id }], properties: {} },
  });
  const ref = (id: string) => ({ playground: "notes", id });
  const material = (id: string, node: "node-a" | "node-b", dependency?: string): SemanticOperation => ({
    kind: "add-material",
    material: {
      ...ref(id),
      about: [node],
      type: "note",
      meta: {},
      content: { kind: "blob", hash: contentDigest(id), mediaType: "text/plain" },
      ...(dependency && { dependsOn: [ref(dependency)] }),
    },
  });
  const side = (id: PatchId, operation: SemanticOperation) =>
    candidateRevision(id, { ...emptyPatch(), bases: [root.ref], delta: { operations: [operation] } });
  const conflicts = [
    { code: "incompatible-contribution", operations: [set("node-a"), set("node-b")] },
    { code: "incompatible-contribution", operations: [material("m", "node-a"), material("m", "node-b")] },
    { code: "material-dependency-cycle", operations: [material("m", "node-a", "n"), material("n", "node-b", "m")] },
  ].map(({ code, operations: [left, right] }) => {
    if (!left || !right) throw new Error("a conflict needs two contributions");
    const a = side("patch-a", left),
      b = side("patch-b", right);
    const bases = [a.ref, b.ref];
    const notebook = candidateRevision("patch-notebook", { ...emptyPatch(), bases });
    const input: ResolutionCase = {
      terminal: notebook.ref,
      bases,
      store: sparseStoreFromContents([root, a, b, notebook]),
      options: {},
    };
    return { code, input };
  });
  const base = candidateRevision("patch-mask-base", {
    ...emptyPatch(),
    delta: { operations: [...root.delta.operations, set("node-a")] },
  });
  const moved = candidateRevision("patch-moved", {
    ...emptyPatch(),
    bases: [base.ref],
    delta: {
      operations: [
        ...(["node-a", "node-b"] as const).map(
          (id, operationIndex) =>
            ({
              kind: "mask-contribution",
              mask: { source: base.ref, operationIndex, entity: { kind: "node", id } },
            }) as const,
        ),
        set("node-b"),
      ],
    },
  });
  conflicts.push({
    code: "incompatible-contribution",
    input: { terminal: moved.ref, bases: [moved.ref], store: sparseStoreFromContents([base, moved]), options: {} },
  });
  return conflicts;
}
