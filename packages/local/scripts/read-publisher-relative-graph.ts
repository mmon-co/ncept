import { composePatch, emptyPatch, relocateReifiedEntities, type PatchContent } from "@mmon-co/ncept-core";
import { selfAdoptionFixture } from "../test/fixtures/self-adoption";

const fixture = await selfAdoptionFixture();
try {
  const { prerequisite, target, edge } = fixture;
  function chart(label: string): PatchContent {
    return composePatch(emptyPatch(), [
      { kind: "add-node", node: { id: prerequisite } },
      { kind: "add-node", node: { id: target } },
      { kind: "add-edge", edge },
      {
        kind: "add-metadata-set",
        metadataSet: {
          id: "metadata-node-pattern",
          subjects: [{ kind: "node", id: target }],
          properties: { "display:label": label },
        },
      },
      {
        kind: "add-metadata-set",
        metadataSet: {
          id: "metadata-edge-beat",
          subjects: [{ kind: "edge", id: edge.id }],
          properties: { "display:label": `${label} prerequisite` },
        },
      },
    ]);
  }
  // Supply the new wire shape while Hub capture itself still writes Node-only namespaces.
  const release = await fixture.releaseContent(
    "patch-publisher-relative",
    relocateReifiedEntities(chart("Published pattern"), fixture.namespace),
  );
  const version = "0.1.0";
  const origin = fixture.options("publisher").hub.url;
  const response = await fetch(`${origin}/hub/v1/releases/${release.identity}/${version}`, {
    signal: AbortSignal.timeout(5_000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`Story release is not ready: HTTP ${response.status}`);
  console.log(`READY: ${release.identity}@${version} on the isolated Hub`);

  await fixture.credentials("publisher", "publisher");
  await fixture.credentials("stranger", "other");
  for (const persona of ["publisher", "stranger"]) {
    const { host } = await fixture.open(persona, chart("My pattern"));
    await host.hub.pull(`${release.identity}@${version}`);
    const session = await host.sessions.open({ mode: "authoring" });
    const { tools } = await host.sessions.turn(session, {});
    const read = tools.find(({ name }) => name === "read");
    if (!read) throw new Error("Authoring Session has no read tool");
    const input = { resource: "graph" };
    const { content } = await read.run(input);
    if (typeof content !== "object" || !content || !("edges" in content) || !("metadataSets" in content)) {
      throw new Error("The graph read returned no Edges or MetadataSets");
    }
    console.log(
      JSON.stringify(
        { persona, tool: read.name, input, edges: content.edges, metadataSets: content.metadataSets },
        null,
        2,
      ),
    );
    await host.sessions.close(session);
  }
} finally {
  await fixture.close();
}
