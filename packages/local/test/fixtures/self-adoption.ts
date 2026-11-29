import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  candidateRevision,
  composePatch,
  emptyPatch,
  extractSparseClosure,
  relocateMissionSuggestions,
  relocateReifiedNodes,
  sparseStoreFromContents,
  verifySparseBundle,
  type Mission,
  type NodeId,
  type PatchId,
} from "@mmon-co/ncept-core";
import { defaultTheory, DEFAULT_THEORY_REQUIREMENT } from "@mmon-co/ncept-default-theory";
import { clearHubCredentials, init, openHost, unpackDirectory } from "../../src";
import { hubRequest } from "./scripted-hub";

const namespace = `node-${"a".repeat(64)}-` as const;
const otherNamespace = `node-${"b".repeat(64)}-` as const;
const qualify =
  (prefix: typeof namespace) =>
  (id: NodeId): NodeId =>
    `${prefix}${id.slice("node-".length)}`;
const qualified = qualify(namespace);
const prerequisite = "node-steady" as const;
const target = "node-pattern" as const;
const edge = { id: "edge-beat", from: prerequisite, to: target } as const;
const content = composePatch(emptyPatch(), [
  { kind: "add-node", node: { id: prerequisite } },
  { kind: "add-node", node: { id: target } },
  { kind: "add-edge", edge },
]);

export async function selfAdoptionFixture() {
  const root = await mkdtemp(join(tmpdir(), "concept-self-adoption-"));
  const bundles = new Map<string, unknown>();
  async function releaseContent(identity: PatchId, patch: typeof content, bases = [patch]) {
    const { ref } = candidateRevision(identity, patch);
    bundles.set(identity, await extractSparseClosure(ref, sparseStoreFromContents(bases)));
    return ref;
  }
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      const bearer = request.headers.get("Authorization");
      const caller = bearer === "Bearer other" ? otherNamespace : bearer === "Bearer publisher" ? namespace : undefined;
      if (pathname === "/mcp") {
        if (!caller) return new Response(null, { status: 401 });
        return hubRequest(request, async (draft, supplied) => {
          const { completeContents } = await verifySparseBundle(supplied, { completeTerminal: true });
          const original = completeContents.get(draft.digest);
          if (!original) throw new Error("Missing Mission capture");
          const rename = qualify(caller);
          const relocated = relocateReifiedNodes(original, rename);
          const published = { ...relocated, metadata: relocateMissionSuggestions(relocated.metadata, rename) };
          const ref = await releaseContent(
            caller === namespace ? "patch-published-beat" : "patch-other-beat",
            published,
          );
          const descendant = { ...emptyPatch(), bases: [ref] };
          if (caller === namespace) await releaseContent("patch-retained-beat", descendant, [descendant, published]);
          return { ref, nodeNamespace: caller };
        });
      }
      const [, patchId, version] = /^\/hub\/v1\/releases\/([^/]+)\/([^/]+)$/.exec(pathname) ?? [];
      const bundle = patchId && bundles.get(patchId);
      if (!bundle) return new Response(null, { status: 404 });
      return Response.json({
        patchId,
        version,
        bundle,
        theoryRequirement: DEFAULT_THEORY_REQUIREMENT,
        baseTheoryRequirements: [],
        ...(caller && { nodeNamespace: caller }),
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
  async function credentials(name: string, token?: "publisher" | "other") {
    const { hub } = options(name);
    if (token === undefined) await clearHubCredentials(hub.credentialsFile);
    else
      await writeFile(
        hub.credentialsFile,
        JSON.stringify({ [site.url.origin + "/mcp"]: { tokens: { access_token: token, token_type: "Bearer" } } }),
      );
  }
  async function open(name: string, patch = content) {
    const config = options(name);
    await init(config.profileDir);
    const host = await openHost(config);
    const personal = await host.profile.addRevision("patch-personal", patch);
    await host.profile.setPersonal(personal);
    const mission: Mission = {
      id: "mission-beat",
      statement: "Clap a short pattern",
      priority: 1,
      targets: [{ node: target, provenance: personal }],
      guidance: [{ text: "Start slowly.", mode: "append", nodes: [target] }],
    };
    return { host, mission };
  }
  async function share(name: string, token: "publisher" | "other") {
    await credentials(name, token);
    const { host, mission } = await open(name);
    await host.missions.create(mission);
    const release = await host.hub.share({ mission: mission.id, title: "Clapping patterns", signIn: false });
    return { host, mission, release };
  }
  return {
    options,
    credentials,
    open,
    share,
    releaseContent,
    namespace,
    otherNamespace,
    qualified,
    prerequisite,
    target,
    edge,
    noEdge: composePatch(emptyPatch(), [{ kind: "add-node", node: { id: target } }]),
    stranger: relocateReifiedNodes(
      composePatch(emptyPatch(), [
        { kind: "add-node", node: { id: prerequisite } },
        { kind: "add-node", node: { id: target } },
        { kind: "add-edge", edge: { ...edge, from: target, to: prerequisite } },
      ]),
      qualify(otherNamespace),
    ),
    async close() {
      await site.stop(true);
      await rm(root, { recursive: true, force: true });
    },
  };
}

if (import.meta.main) {
  const fixture = await selfAdoptionFixture();
  try {
    const { host, release } = await fixture.share("writer", "publisher");
    const { host: unrecognized } = await fixture.open("unrecognized");
    try {
      await unrecognized.hub.pull(release.url);
    } catch (error) {
      console.log(String(error));
    }
    await fixture.credentials("unrecognized", "publisher");
    await unrecognized.hub.pull(release.url);
    await host.hub.pull(release.url);
    await fixture.credentials("writer");
    const reopened = await openHost(fixture.options("writer"));
    const archive = await reopened.profile.pack();
    const moved = await unpackDirectory(archive, fixture.options("moved").profileDir, [defaultTheory]);
    const { manifest, graph } = await moved.read();
    console.log(
      JSON.stringify(
        {
          nodeNamespaces: manifest.nodeNamespaces,
          nodes: graph.nodes,
          edges: graph.edges,
          adopted: (await reopened.missions.list()).find(({ mission }) => mission.source)?.mission,
        },
        null,
        2,
      ),
    );
  } finally {
    await fixture.close();
  }
}
