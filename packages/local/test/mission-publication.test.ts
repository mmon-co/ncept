import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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
  MISSION_SUGGESTIONS_PROPERTY,
  publisherNamespaces,
  withPatchMissionPointers,
  type Mission,
} from "@mmon-co/ncept-core";
import { defaultTheory, DEFAULT_THEORY_REQUIREMENT } from "@mmon-co/ncept-default-theory";
import { init, openHost, openLearningReader, unpackDirectory, type Confirm } from "../src";
import { selfAdoptionFixture } from "./fixtures/self-adoption";
import { hubRequest } from "./fixtures/scripted-hub";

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
  const fixture = await selfAdoptionFixture();
  const {
    options,
    credentials,
    open,
    share,
    namespace,
    otherNamespace,
    qualified,
    qualifiedOther,
    prerequisite,
    target,
    edge,
  } = fixture;
  try {
    const { host: writer, mission, release } = await share("writer", "publisher");
    expect((await writer.profile.read()).manifest.nodeNamespaces).toEqual([namespace]);
    const { host: reader } = await open("reader");
    const snapshot = async () => {
      const dir = reader.profile.dir;
      return new Map(
        await Promise.all(
          (await readdir(dir, { recursive: true, withFileTypes: true }))
            .filter((entry) => entry.isFile())
            .map(async (entry) => {
              const file = join(entry.parentPath, entry.name);
              return [file, await readFile(file)] as const;
            }),
        ),
      );
    };
    const before = await snapshot();
    const ownRefusal = await reader.hub.pull(release.url).catch((error: unknown) => error);
    expect(ownRefusal).toMatchObject({
      message:
        "Cannot adopt Hub release anonymously: edge 'edge-beat' matches your Notebook. If this is your release, sign in as its publisher and retry.",
    });
    expect(await snapshot()).toEqual(before);
    await fixture.releaseContent("patch-legacy-beat", fixture.legacyOwn);
    const legacyRefusal = await reader.hub.pull("patch-legacy-beat@0.1.0").catch((error: unknown) => error);
    expect(legacyRefusal).toMatchObject({
      message:
        "Cannot adopt Hub release: edge 'edge-beat' cannot change endpoints. If this is your release, sign in as its publisher and retry.",
    });
    expect(await snapshot()).toEqual(before);

    const nodeSets = [target, prerequisite].map(
      (id) => ({ id: `metadata-${id}`, subjects: [{ kind: "node", id }] }) as const,
    );
    const assertStrangerPair = async (
      host: typeof reader,
      publisher: typeof namespace,
      qualify: typeof qualified,
      reversed: boolean,
    ) => {
      const { graph } = await host.profile.read();
      const names = publisherNamespaces(publisher);
      expect(graph.edges).toHaveLength(2);
      expect(graph.edges).toEqual(
        expect.arrayContaining([
          edge,
          {
            id: `${names.edge}beat`,
            from: qualify(reversed ? target : prerequisite),
            to: qualify(reversed ? prerequisite : target),
          },
        ]),
      );
      expect(graph.metadataSets).toHaveLength(4);
      expect(graph.metadataSets.map(({ id, subjects }) => ({ id, subjects }))).toEqual(
        expect.arrayContaining([
          ...nodeSets,
          ...[prerequisite, target].map((id) => ({
            id: `${names.metadataSet}${id}`,
            subjects: [{ kind: "node", id: qualify(id) }],
          })),
        ]),
      );
    };
    await fixture.releaseContent("patch-stranger", fixture.stranger);
    const { host: strangerReader } = await open("stranger-reader");
    await strangerReader.hub.pull("patch-stranger@0.1.0");
    await assertStrangerPair(strangerReader, otherNamespace, qualifiedOther, true);
    const { host: signedReader } = await open("signed-reader");
    await credentials("signed-reader", "other");
    await signedReader.hub.pull(release.url);
    await assertStrangerPair(signedReader, namespace, qualified, false);

    await credentials("reader", "publisher");
    await reader.hub.pull(release.url);
    expect((await reader.profile.read()).manifest.nodeNamespaces).toEqual([namespace]);
    await writer.hub.pull(release.url);
    await credentials("writer");
    const readNotebook = async (name: string) =>
      (await openLearningReader(options(name).profileDir, [defaultTheory])).reading();
    const assertRelative = async (name: string) => {
      const { graph } = await readNotebook(name);
      expect(graph.nodes.map(({ id }) => id).sort()).toEqual([target, prerequisite]);
      expect(graph.edges).toEqual([edge]);
      expect(graph.metadataSets.map(({ id, subjects }) => ({ id, subjects }))).toEqual(nodeSets);
      const reopened = await openHost(options(name));
      const imported = (await reopened.missions.list()).find(
        ({ mission }) => mission.source?.patch.identity === release.ref.identity,
      )?.mission;
      expect(imported?.targets).toEqual([{ node: target, provenance: release.ref }]);
      expect(imported?.guidance).toEqual(mission.guidance);
      return reopened;
    };
    await assertRelative("reader");
    const signedOut = await assertRelative("writer");
    const archive = await signedOut.profile.pack();
    await unpackDirectory(archive, options("moved").profileDir, [defaultTheory]);
    await assertRelative("moved");

    const { release: otherRelease } = await share("other", "other");
    await credentials("writer", "other");
    const changedAccount = await assertRelative("writer");
    await changedAccount.hub.pull(otherRelease.url);
    await changedAccount.hub.pull("patch-retained-beat@0.1.0");
    expect((await changedAccount.profile.read()).manifest.nodeNamespaces).toEqual([namespace, otherNamespace]);
    await assertRelative("writer");

    const { host: anonymous } = await open("anonymous", fixture.noEdge);
    await anonymous.hub.pull(release.url);
    const { graph, manifest } = await anonymous.profile.read();
    expect(manifest.nodeNamespaces).toBeUndefined();
    expect(graph.nodes.map(({ id }) => id).sort()).toEqual([qualified(target), qualified(prerequisite), target]);
    expect((await anonymous.missions.list())[0]?.mission.targets).toEqual([
      { node: qualified(target), provenance: release.ref },
    ]);
  } finally {
    await fixture.close();
  }
});
