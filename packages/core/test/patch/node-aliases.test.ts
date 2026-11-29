import { expect, test } from "bun:test";
import { NO_NODE_ALIASES, notebookNodeAliases, relativeNodeId } from "../../src/patch";

const namespace = "node-abc-" as const;

test("a Notebook's own published Nodes read by their short IDs", () => {
  const aliases = notebookNodeAliases(namespace, ["node-clap-a-beat"], []);
  expect(relativeNodeId(aliases, "node-abc-clap-a-beat")).toBe("node-clap-a-beat");
  expect(relativeNodeId(aliases, "node-abc-other")).toBe("node-abc-other");
  expect(relativeNodeId(aliases, "node-def-clap-a-beat")).toBe("node-def-clap-a-beat");
});

test("a short ID a base also declares keeps its qualified twin distinct", () => {
  const aliases = notebookNodeAliases(namespace, ["node-clap-a-beat"], ["node-clap-a-beat"]);
  expect(relativeNodeId(aliases, "node-abc-clap-a-beat")).toBe("node-abc-clap-a-beat");
});

test("without a namespace nothing is relative", () => {
  expect(notebookNodeAliases(undefined, ["node-x"], [])).toBe(NO_NODE_ALIASES);
  expect(notebookNodeAliases(namespace, ["node-abc-x"], []).size).toBe(0);
});
