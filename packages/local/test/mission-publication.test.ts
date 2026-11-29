import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  candidateRevision,
  extractSparseClosure,
  packPatchContent,
  sparseStoreFromPacked,
  canonicalJson,
  composePatch,
  emptyPatch,
  latestMissionRevision,
  isContentDigest,
  isPatchId,
  relocateReifiedNodes,
  relocateMissionSuggestions,
  sparseStoreFromContents,
  verifySparseBundle,
  type ExactPatchRef,
  type NodeId,
  MISSION_SUGGESTIONS_PROPERTY,
  withPatchMissionPointers,
  type Mission,
} from "@mmon-co/ncept-core";
import { defaultTheory, DEFAULT_THEORY_REQUIREMENT } from "@mmon-co/ncept-default-theory";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { init, openHost, type Confirm } from "../src";

// Keep the test at the local Host boundary; the loopback Hub records and serves release bundles.
async function hubRequest(
  request: Request,
  capture: (ref: ExactPatchRef, bundle: unknown) => object | Promise<object>,
) {
  const server = new Server({ name: "test Hub", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (params.name === "capture") {
      const bundle = params.arguments?.bundle;
      const ref = bundle && typeof bundle === "object" && "terminal" in bundle ? bundle.terminal : undefined;
      if (
        !ref ||
        typeof ref !== "object" ||
        !("identity" in ref) ||
        !("digest" in ref) ||
        !isPatchId(ref.identity) ||
        !isContentDigest(ref.digest)
      )
        throw new Error("Missing capture terminal");
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(await capture({ identity: ref.identity, digest: ref.digest }, bundle)),
          },
        ],
      };
    }
    if (params.name !== "name" && params.name !== "publish") throw new Error("Unexpected Hub tool");
    return { content: [{ type: "text" as const, text: "{}" }] };
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}

test("local publication freezes a Profile Mission and pull adopts the public definition exactly once", async () => {
  const root = await mkdtemp(join(tmpdir(), "concept-mission-publication-"));
  const bundles = new Map<string, unknown>();
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/mcp")
        return hubRequest(request, (ref, bundle) => {
          bundles.set(ref.identity, bundle);
          return { ref };
        });
      const [, patchId, version] = /^\/hub\/v1\/releases\/([^/]+)\/([^/]+)$/.exec(pathname) ?? [];
      const bundle = patchId && bundles.get(patchId);
      if (!bundle) return new Response(null, { status: 404 });
      return Response.json({
        patchId,
        version,
        bundle,
        theoryRequirement: DEFAULT_THEORY_REQUIREMENT,
        baseTheoryRequirements: [],
      });
    },
  });
  const credentialsFile = join(root, "credentials.json");
  const open = async (dir: string, confirm: Confirm) => {
    await init(dir);
    return openHost({
      profileDir: dir,
      theories: [defaultTheory],
      model: async () => {
        throw new Error("Mission publication and adoption need no model");
      },
      confirm,
      hub: { url: site.url.origin, credentialsFile },
    });
  };
  try {
    await writeFile(
      credentialsFile,
      JSON.stringify({ [site.url.origin + "/mcp"]: { tokens: { access_token: "fixture", token_type: "Bearer" } } }),
    );
    const authorDir = join(root, "author");
    const author = await open(authorDir, async () => true);
    const missionId = "mission-author";
    const content = composePatch(emptyPatch(), [{ kind: "add-node", node: { id: "node-addition" } }]);
    const pointed = { ...content, metadata: withPatchMissionPointers(content.metadata, [missionId]) };
    const ref = await author.profile.addRevision("patch-addition", pointed);
    await author.profile.setPersonal(ref);
    const patches = (await readdir(join(authorDir, "manifests"))).sort();
    const publication = { patch: ref, version: "1.2.3", title: "Addition" };
    const refusal = await author.hub.publish(publication).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ message: expect.stringContaining("missing from the Profile log") });
    const mission: Mission = {
      id: missionId,
      statement: "Add two integers",
      priority: 1,
      targets: [{ node: "node-addition", provenance: ref }],
    };
    await author.missions.create(mission);
    const saved = latestMissionRevision((await author.profile.read()).log, missionId);
    if (!saved) throw new Error("Missing Profile Mission revision");
    expect(saved.entry.mission).toEqual(mission);
    const release = await author.hub.publish({ ...publication, missions: [missionId] });
    const origin = { missionId, logEntryId: saved.entry.id, logPosition: saved.position };
    const packed = packPatchContent({
      ...content,
      metadata: {
        ...content.metadata,
        properties: {
          "patch:title": publication.title,
          [MISSION_SUGGESTIONS_PROPERTY]: canonicalJson([
            {
              id: missionId,
              statement: mission.statement,
              shortName: mission.statement,
              targetNodes: ["node-addition"],
              origin,
            },
          ]),
        },
      },
    });
    expect(bundles.get(release.ref.identity)).toEqual(
      await extractSparseClosure(release.ref, sparseStoreFromPacked([packed]), { completeTerminal: true }),
    );

    const revised = { ...mission, statement: "Add three integers" };
    await author.missions.revise(revised);
    const later = latestMissionRevision((await author.profile.read()).log, missionId);
    expect(later?.entry.mission).toEqual(revised);
    expect(later?.position).toBeGreaterThan(saved.position);
    expect((await readdir(join(authorDir, "manifests"))).sort()).toEqual(patches);

    const offers: string[] = [];
    const reader = await open(join(root, "reader"), async ({ description }) => {
      offers.push(description);
      return true;
    });
    await reader.missions.create({ ...mission, statement: "My private Mission", targets: [] });
    const malformed = candidateRevision("patch-malformed", { ...emptyPatch(), metadata: pointed.metadata });
    bundles.set(
      malformed.ref.identity,
      await extractSparseClosure(malformed.ref, sparseStoreFromPacked([packPatchContent(malformed)])),
    );
    await reader.hub.pull("patch-malformed@1.0.0");
    expect(offers).toEqual([]);

    await reader.hub.pull(release.url);
    expect(offers).toEqual([mission.statement]);
    const source = { patch: release.ref, version: release.version, suggestionId: missionId, origin };
    const imported = (await reader.missions.list()).find(({ mission }) => mission.source)?.mission;
    expect(imported?.id).toMatch(/^mission-[0-9a-f-]{36}$/);
    expect(imported?.id).not.toBe(missionId);
    expect(imported?.source).toEqual(source);
    expect(imported?.statement).toBe(mission.statement);
    if (!imported) throw new Error("Missing adopted Mission");
    expect(latestMissionRevision((await reader.profile.read()).log, imported.id)?.entry.mission).toEqual(imported);
    await reader.hub.pull(release.url);
    expect(offers).toEqual([mission.statement]);
  } finally {
    await site.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("a local publisher reads their adopted Mission release under the Notebook's own Node names", async () => {
  const root = await mkdtemp(join(tmpdir(), "concept-self-adoption-"));
  const namespace = `node-${"a".repeat(64)}-` as const;
  const qualified = (id: NodeId): NodeId => `${namespace}${id.slice("node-".length)}`;
  const prerequisite = "node-steady";
  const target = "node-pattern";
  const content = composePatch(emptyPatch(), [
    { kind: "add-node", node: { id: prerequisite } },
    { kind: "add-node", node: { id: target } },
    { kind: "add-edge", edge: { id: "edge-beat", from: prerequisite, to: target } },
  ]);
  const bundles = new Map<string, unknown>();
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      const bearer = request.headers.get("Authorization");
      if (pathname === "/mcp") {
        if (bearer !== "Bearer writer") return new Response(null, { status: 401 });
        return hubRequest(request, async (draft, supplied) => {
          const { completeContents } = await verifySparseBundle(supplied, { completeTerminal: true });
          const original = completeContents.get(draft.digest);
          if (!original) throw new Error("Missing Mission capture");
          const relocated = relocateReifiedNodes(original, qualified);
          const published = { ...relocated, metadata: relocateMissionSuggestions(relocated.metadata, qualified) };
          const { ref } = candidateRevision("patch-published-beat", published);
          bundles.set(ref.identity, await extractSparseClosure(ref, sparseStoreFromContents([published])));
          return { ref, nodeNamespace: namespace };
        });
      }
      const [, patchId, version] = /^\/hub\/v1\/releases\/([^/]+)\/([^/]+)$/.exec(pathname) ?? [];
      const bundle = patchId && bundles.get(patchId);
      if (!bundle) return new Response(null, { status: 404 });
      // The writer has already learned its namespace from capture. Only the reader gets it here.
      if (bearer === "Bearer writer") return new Response(null, { status: 401 });
      return Response.json({
        patchId,
        version,
        bundle,
        theoryRequirement: DEFAULT_THEORY_REQUIREMENT,
        baseTheoryRequirements: [],
        ...(bearer === "Bearer reader" && { nodeNamespace: namespace }),
      });
    },
  });
  const options = (name: string) => ({
    profileDir: join(root, name),
    theories: [defaultTheory],
    model: async () => {
      throw new Error("Mission sharing and adoption need no model");
    },
    confirm: async () => true,
    hub: { url: site.url.origin, credentialsFile: join(root, `${name}.json`) },
  });
  async function open(name: string, patch: typeof content, token?: string) {
    const config = options(name);
    if (token)
      await writeFile(
        config.hub.credentialsFile,
        JSON.stringify({ [site.url.origin + "/mcp"]: { tokens: { access_token: token, token_type: "Bearer" } } }),
      );
    await init(config.profileDir);
    const host = await openHost(config);
    const personal = await host.profile.addRevision("patch-personal", patch);
    await host.profile.setPersonal(personal);
    return { host, personal };
  }
  try {
    const { host: writer, personal } = await open("writer", content, "writer");
    const mission: Mission = {
      id: "mission-beat",
      statement: "Clap a short pattern",
      priority: 1,
      targets: [{ node: target, provenance: personal }],
      guidance: [{ text: "Start slowly.", mode: "append", nodes: [target] }],
    };
    await writer.missions.create(mission);
    const release = await writer.hub.share({ mission: mission.id, title: "Clapping patterns", signIn: false });
    const { host: reader } = await open("reader", content, "reader");
    for (const [name, host] of [
      ["writer", writer],
      ["reader", reader],
    ] as const) {
      await host.hub.pull(release.url);
      const reopened = await openHost(options(name));
      const { graph } = await reopened.profile.read();
      expect(graph.nodes.map(({ id }) => id).sort()).toEqual([target, prerequisite]);
      expect(graph.edges).toEqual([{ id: "edge-beat", from: prerequisite, to: target }]);
      const imported = (await reopened.missions.list()).find(({ mission }) => mission.source)?.mission;
      expect(imported?.targets).toEqual([{ node: target, provenance: release.ref }]);
      expect(imported?.guidance).toEqual(mission.guidance);
    }
    // This Notebook already has the short Node but has never charted the published Edge.
    const { host: anonymous } = await open(
      "anonymous",
      composePatch(emptyPatch(), [{ kind: "add-node", node: { id: target } }]),
    );
    await anonymous.hub.pull(release.url);
    const { graph } = await anonymous.profile.read();
    expect(graph.nodes.map(({ id }) => id).sort()).toEqual([qualified(target), qualified(prerequisite), target]);
    expect((await anonymous.missions.list())[0]?.mission.targets).toEqual([
      { node: qualified(target), provenance: release.ref },
    ]);
  } finally {
    await site.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});
