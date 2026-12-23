import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  candidateRevision,
  composePatch,
  emptyPatch,
  extractSparseClosure,
  relocateMissionSuggestions,
  relocateReifiedEntities,
  relocateOperations,
  sparseStoreFromContents,
  verifySparseBundle,
  type Mission,
  type NodeId,
  type PatchId,
} from "@mmon-co/ncept-core";
import { defaultTheory, DEFAULT_THEORY_REQUIREMENT, graphDraftBatch } from "@mmon-co/ncept-default-theory";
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
function chart(reversed = false) {
  return composePatch(
    emptyPatch(),
    graphDraftBatch.compile(
      {
        nodes: [
          { id: prerequisite, label: "Clap steadily" },
          { id: target, label: "Clap a short pattern" },
        ],
        edges: [reversed ? { ...edge, from: target, to: prerequisite } : edge],
      },
      { nodes: [], edges: [] },
      [],
    ).operations,
  );
}
const content = chart();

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
          const relocated = relocateReifiedEntities(original, caller);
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
    qualifiedOther: qualify(otherNamespace),
    prerequisite,
    target,
    edge,
    noEdge: composePatch(emptyPatch(), [{ kind: "add-node", node: { id: target } }]),
    // Legacy publishers qualified Nodes but left Edge and MetadataSet IDs relative.
    legacyOwn: { ...content, delta: { operations: relocateOperations(content.delta, qualified) } },
    stranger: relocateReifiedEntities(chart(true), otherNamespace),
    async close() {
      await site.stop(true);
      await rm(root, { recursive: true, force: true });
    },
  };
}

if (import.meta.main) {
  // Labeled checkpoints so a driver can observe each case without reading the test.
  const fixture = await selfAdoptionFixture();
  const { readdir, readFile } = await import("node:fs/promises");
  const files = async (dir: string) =>
    new Map(
      await Promise.all(
        (await readdir(dir, { recursive: true, withFileTypes: true }))
          .filter((entry) => entry.isFile())
          .map(
            async (entry) =>
              [
                join(entry.parentPath, entry.name),
                (await readFile(join(entry.parentPath, entry.name))).toString("base64"),
              ] as const,
          ),
      ),
    );
  const same = (a: Map<string, string>, b: Map<string, string>) =>
    a.size === b.size && [...a].every(([path, bytes]) => b.get(path) === bytes);
  const refusal = (pull: Promise<unknown>) =>
    pull.then(
      () => "adopted",
      (error: unknown) => String(error),
    );
  async function checkpoint(label: string, name: string) {
    const host = await openHost(fixture.options(name));
    const { manifest, graph } = await host.profile.read();
    const mission = (await host.missions.list()).find(({ mission }) => mission.source)?.mission;
    console.log(
      label +
        ": " +
        JSON.stringify({
          nodeNamespaces: manifest.nodeNamespaces,
          nodes: graph.nodes.map(({ id }) => id).sort(),
          edges: graph.edges,
          metadataSets: graph.metadataSets,
          missionTargets: mission?.targets.map(({ node }) => node),
          guidanceNodes: mission?.guidance?.flatMap(({ nodes }) => nodes ?? []),
        }),
    );
    return host;
  }
  try {
    const { host, release } = await fixture.share("writer", "publisher");
    const { host: reader } = await fixture.open("reader");
    const before = await files(reader.profile.dir);
    console.log("anonymous own release: " + (await refusal(reader.hub.pull(release.url))));
    console.log("  profile byte-identical: " + same(before, await files(reader.profile.dir)));
    await fixture.releaseContent("patch-legacy-beat", fixture.legacyOwn);
    console.log("anonymous legacy own release: " + (await refusal(reader.hub.pull("patch-legacy-beat@0.1.0"))));
    console.log("  profile byte-identical: " + same(before, await files(reader.profile.dir)));
    await fixture.releaseContent("patch-stranger", fixture.stranger);
    const { host: strangerReader } = await fixture.open("stranger-reader");
    await strangerReader.hub.pull("patch-stranger@0.1.0");
    await checkpoint("anonymous stranger release (reversed Edge)", "stranger-reader");
    const { host: signedReader } = await fixture.open("signed-reader");
    await fixture.credentials("signed-reader", "other");
    await signedReader.hub.pull(release.url);
    await checkpoint("signed-in stranger release (same-direction Edge)", "signed-reader");
    await fixture.credentials("reader", "publisher");
    await reader.hub.pull(release.url);
    await checkpoint("reader after publisher sign-in retry", "reader");
    await host.hub.pull(release.url);
    await checkpoint("writer signed in", "writer");
    await fixture.credentials("writer");
    const signedOut = await checkpoint("writer signed out", "writer");
    await unpackDirectory(await signedOut.profile.pack(), fixture.options("moved").profileDir, [defaultTheory]);
    await checkpoint("tar unpacked into a fresh Profile", "moved");
    const { release: other } = await fixture.share("other", "other");
    await fixture.credentials("writer", "other");
    const swapped = await checkpoint("writer signed in as another account", "writer");
    await swapped.hub.pull(other.url);
    await swapped.hub.pull("patch-retained-beat@0.1.0");
    await checkpoint("writer after adopting the other account's and a retained release", "writer");
    const { host: anonymous } = await fixture.open("anonymous", fixture.noEdge);
    await anonymous.hub.pull(release.url);
    await checkpoint("unknown namespace, only Nodes overlap", "anonymous");
  } finally {
    await fixture.close();
  }
}
