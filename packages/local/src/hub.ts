import { idOf, slugged } from "@mmon-co/ncept-core/resource-url";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import metadata from "../package.json" with { type: "json" };
import {
  attachmentDigest,
  EdgeEndpointConflict,
  contentAttachments,
  extractSparseClosure,
  exactPatchRefKey,
  indexedPatchContentAsync,
  isContentDigest,
  isMissionRevision,
  latestMissionRevision,
  notebookBundleForRevision,
  isPatchId,
  migrateTheoryPatchClosure,
  notebookStructuralAliases,
  PATCH_MISSIONS_PROPERTY,
  readReifiedMissions,
  relocateGuidance,
  relativeNodeId,
  NO_NODE_ALIASES,
  type NodeId,
  type NodeNamespace,
  reifyProfileMissions,
  reifySparseView,
  releasePrecedenceKey,
  compareReleaseVersions,
  resolveTheory,
  resolveSparsePatch,
  resolvedGraphAttachments,
  revisionContent,
  theoryPatchNeedsMigration,
  verifySparseBundle,
  sameExactPatchRef,
  selectGraph,
  withReifiedMissions,
  type ContentDigest,
  type ExactPatchRef,
  type Mission,
  type PatchContent,
  type ResolvedGraph,
  type SparsePatchBundle,
  type ReifiedMission,
  type ReifiedMissionOrigin,
  type StructureEdge,
  type TheoryRequirement,
} from "@mmon-co/ncept-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { hubBaseUrl, HubAuth, HubSignInRequired } from "./hub-auth.js";
import { unpackDirectory, type ProfileDirectory } from "./directory.js";
import { PackedPatches } from "./packed.js";
import { object, parsePiSession } from "./sessions.js";
import { isNodeNamespace, validate, unpack, type ConfiguredTheory, type ValidatedProfile } from "./exchange.js";
import type { Confirm, Host, HubOptions } from "./host.js";

/** Package a Mission's cone while keeping its contributing bases at their exact revisions. */
export async function missionBundle(
  { graph, patches }: Pick<Awaited<ReturnType<ProfileDirectory["read"]>>, "graph" | "patches">,
  mission: Mission,
  title: string,
  origin?: ReifiedMissionOrigin,
) {
  const targetNodes = mission.targets.map(({ node }) => node);
  const cone = selectGraph(graph, { cone: { targets: targetNodes } });
  if (!cone.nodes.length) throw new Error("This Mission has no map yet");
  const store = bundleStore(patches);
  const { nodes, edges, materials, metadataSets, metadataProperties } = cone.provenance;
  const contributing = new Set(
    [
      ...nodes,
      ...edges,
      ...materials,
      ...metadataSets,
      ...metadataProperties.flatMap(([, p]) => Object.entries(p)),
    ].flatMap(([, chain]) => chain.map(({ patch }) => exactPatchRefKey(patch))),
  );
  // A direct base also stands for the contributions of its transitive bases.
  const relevant = new Map<string, boolean>();
  const contributes = (ref: ExactPatchRef): boolean => {
    const key = exactPatchRefKey(ref);
    const prior = relevant.get(key);
    if (prior !== undefined) return prior;
    const result = contributing.has(key) || store.manifests.get(ref.digest)?.bases.some(contributes) === true;
    relevant.set(key, result);
    return result;
  };
  const bases = store.manifests.get(graph.terminal.digest)?.bases.filter(contributes) ?? [];
  const metadata = { properties: { "patch:title": title, "patch:description": mission.statement }, citations: [] };
  // Full readings can omit lookup directories. Rebuild them from the authored pages
  // when those pages suffice, checking the packed revision before it can supply any chunk.
  for (const digest of new Set(graph.patchOrder.map((ref) => ref.digest))) {
    const manifest = store.manifests.get(digest);
    if (!manifest?.metadataSetIndex.some(([, root]) => !store.chunks.has(root))) continue;
    const missing = Symbol();
    try {
      const content = await indexedPatchContentAsync(manifest, async (d) => {
        const chunk = store.chunks.get(d);
        if (!chunk) throw missing;
        return chunk;
      });
      const rebuilt = new PackedPatches();
      if (rebuilt.add(content) !== digest) throw new Error("Noncanonical Patch revision: " + digest);
      for (const [d, chunk] of rebuilt.chunks) store.chunks.set(d, chunk);
    } catch (error) {
      if (error !== missing) throw error;
    }
  }
  const reified = await reifySparseView(
    cone,
    { metadata },
    {
      bundle: { terminal: graph.terminal, store },
      bases,
      take: {
        kind: "only",
        nodes: cone.nodes.map(({ id }) => id),
        edges: cone.edges.map(({ id }) => id),
        materials: cone.materials.map(({ id, playground }) => ({ id, playground })),
      },
    },
  );
  // The Hub offers this to whoever opens the link as a Mission they can start.
  const suggestion: ReifiedMission = {
    id: randomUUID(),
    preselected: true,
    statement: mission.statement,
    ...(mission.plan === undefined ? {} : { plan: mission.plan }),
    shortName: title,
    targetNodes,
    ...(mission.guidance?.length ? { guidance: mission.guidance } : {}),
    ...(mission.assessment?.length ? { assessment: mission.assessment } : {}),
    ...(origin === undefined ? {} : { origin }),
  };
  const content: PatchContent = {
    ...reified,
    // The wire carries the retained refs and offers the Mission without the private source graph.
    metadata: withReifiedMissions(metadata, [suggestion]),
  };
  const terminal = { identity: `patch-${randomUUID()}` as const, digest: store.add(content) };
  const bundle = await extractSparseClosure(terminal, store, { completeTerminal: true });
  return { bundle, skills: cone.nodes.length };
}

interface ImportPreview {
  status: "confirm" | "imported";
  mainProfileId: string;
  missions: { id: string; statement: string; retired: boolean }[];
}
function releaseAddress(value: string, base: string) {
  const page = value.match(/^(https?:\/\/.+)\/hub\/([^/]+)\/releases\/([^/?#]+)(?:[?#].*)?$/);
  const api = value.match(/^(https?:\/\/.+)\/hub\/v1\/releases\/([^/]+)\/([^/?#]+)(?:[?#].*)?$/);
  const exact = value.match(/^(patch-[0-9a-z-]+)@(.+)$/);
  const match = page ?? api;
  const segment = match ? decodeURIComponent(match[2] ?? "") : exact?.[1];
  const patchId = page && segment ? idOf(segment, "patch") : segment;
  const version = match ? decodeURIComponent(match[3] ?? "") : exact?.[2];
  if (!isPatchId(patchId) || !version) throw new Error("Use a Hub release URL, patch-id@version, or patch-id@digest");
  if (!isContentDigest(version)) releasePrecedenceKey(version);
  return { base: match ? hubBaseUrl(match[1] ?? "") : base, patchId, version };
}
function releasePath(patchId: string, version: string) {
  return "/hub/v1/releases/" + encodeURIComponent(patchId) + "/" + encodeURIComponent(version);
}
async function fetched(url: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error("Hub request failed (" + response.status + "): " + (await response.text()));
  return response;
}
async function fetchReleaseBlobs(endpoint: string, headers: Record<string, string>, graph: ResolvedGraph) {
  const hashes = [...new Set(Array.from(resolvedGraphAttachments(graph), (item) => item.hash))];
  const blobs = new Map<ContentDigest, Uint8Array>();
  function retain(hash: ContentDigest, bytes: Uint8Array) {
    if (attachmentDigest(bytes) !== hash) throw new Error("Hub attachment digest mismatch: " + hash);
    blobs.set(hash, bytes);
  }
  let legacy = false;
  async function batch(group: ContentDigest[]): Promise<void> {
    if (!legacy) {
      const response = await fetch(endpoint + "/attachments", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ hashes: group }),
        signal: AbortSignal.timeout(120_000),
      });
      const batchRoute = response.headers.has("X-Hub-Attachment-Batch");
      if (response.ok && batchRoute) {
        const bytes = await response.arrayBuffer();
        const frame = new DataView(bytes);
        let offset = 0;
        for (const hash of group) {
          const length = frame.getUint32(offset);
          retain(hash, new Uint8Array(bytes, offset + 4, length));
          offset += 4 + length;
        }
        if (offset !== bytes.byteLength) throw new Error("Unexpected Hub attachment frame");
        return;
      }
      if (response.status === 413) {
        if (group.length > 1) {
          const mid = Math.ceil(group.length / 2);
          await batch(group.slice(0, mid));
          await batch(group.slice(mid));
          return;
        }
      } else if (!batchRoute && (response.ok || response.status === 404 || response.status === 405)) {
        await response.body?.cancel();
        legacy = true;
      } else throw new Error("Hub request failed (" + response.status + "): " + (await response.text()));
    }
    for (const hash of group)
      retain(hash, new Uint8Array(await (await fetched(endpoint + "/attachments/" + hash, { headers })).arrayBuffer()));
  }
  for (let i = 0; i < hashes.length; i += 256) await batch(hashes.slice(i, i + 256));
  return blobs;
}

const captureReading = { completeTerminal: true, includeCompleteBases: true };

function bundleStore(bundle: SparsePatchBundle) {
  const store = new PackedPatches();
  store.include(bundle);
  return store;
}

function theoryRequirement(value: unknown): TheoryRequirement {
  if (
    !object(value) ||
    typeof value.theory !== "string" ||
    !value.theory.trim() ||
    typeof value.range !== "string" ||
    !/^~(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value.range)
  )
    throw new Error("Invalid Hub release Theory requirement");
  return { theory: value.theory, range: value.range };
}

const publisherSignIn = " If this is your release, sign in as its publisher and retry.";

function possibleOwnEdge(current: ValidatedProfile, incoming: ResolvedGraph) {
  const own = current.personal.delta.operations;
  const ownEdges = new Set(own.flatMap((op) => (op.kind === "add-edge" ? [op.edge.id] : [])));
  const namespaces = new Set<NodeNamespace>();
  for (const { id } of incoming.edges) {
    const [, key, suffix] = /^edge-([0-9a-f]{64})-(.+)$/.exec(id) ?? [];
    if (!key || !ownEdges.has(`edge-${suffix}`)) continue;
    const namespace: NodeNamespace = `node-${key}-`;
    if (!current.manifest.nodeNamespaces?.includes(namespace)) namespaces.add(namespace);
  }
  if (!namespaces.size) return;
  const declarations = [
    ...incoming.nodes.map((node) => ({ kind: "add-node", node }) as const),
    ...incoming.edges.map((edge) => ({ kind: "add-edge", edge }) as const),
  ];
  for (const namespace of namespaces) {
    const edge = notebookStructuralAliases(namespace, own, declarations).edges.values().next().value;
    if (edge !== undefined) return edge;
  }
}

function couldBeOwnLegacyRelease(current: ValidatedProfile, conflict: EdgeEndpointConflict, incoming: ResolvedGraph) {
  const ownNodes = new Set<NodeId>();
  let ownEdge: StructureEdge | undefined;
  for (const op of current.personal.delta.operations) {
    if (op.kind === "add-node") ownNodes.add(op.node.id);
    if (op.kind === "add-edge" && op.edge.id === conflict.first.id) ownEdge = op.edge;
  }
  const published = incoming.edges.find(({ id }) => id === conflict.first.id);
  if (!ownEdge || !published) return false;
  const same = (a: StructureEdge, b: StructureEdge) => a.from === b.from && a.to === b.to;
  if (
    !(same(ownEdge, conflict.first) && same(published, conflict.other)) &&
    !(same(ownEdge, conflict.other) && same(published, conflict.first))
  )
    return false;
  const missing = new Set<string>();
  for (const [short, qualified] of [
    [ownEdge.from, published.from],
    [ownEdge.to, published.to],
  ] as const) {
    if (short === qualified) continue;
    const suffix = short.slice("node-".length);
    if (!ownNodes.has(short) || !qualified.endsWith(suffix)) return false;
    const prefix = qualified.slice(0, qualified.length - suffix.length);
    if (!isNodeNamespace(prefix) || current.manifest.nodeNamespaces?.includes(prefix)) return false;
    missing.add(prefix);
  }
  return missing.size === 1;
}

export function connectHub(
  profile: ProfileDirectory,
  theories: readonly ConfiguredTheory[],
  confirm: Confirm,
  createMission: Host["missions"]["create"],
  options: HubOptions = {},
): Host["hub"] {
  const base = hubBaseUrl(options.url);
  const resource = base + "/mcp";
  const headers = {
    "User-Agent": (options.userAgent ?? "@mmon-co/ncept-local/" + metadata.version) + " release-alias/1",
  };
  async function connected<T>(
    operation: (call: <R>(name: string, args: Record<string, unknown>) => Promise<R>) => Promise<T>,
  ) {
    const provider = await HubAuth.open(resource, options);
    if (!provider.tokens()) throw new HubSignInRequired();
    const client = new Client({ name: metadata.name, version: metadata.version });
    try {
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(resource), { authProvider: provider }));
      } catch (error) {
        if (error instanceof UnauthorizedError) throw new HubSignInRequired();
        throw error;
      }
      return await operation(async <R>(name: string, args: Record<string, unknown>): Promise<R> => {
        const result = await client.callTool({ name, arguments: args });
        const text = Array.isArray(result.content)
          ? result.content
              .filter((item) => item.type === "text")
              .map((item) => item.text)
              .join("\n")
          : "";
        if (result.isError) throw new Error(text || "Hub tool failed: " + name);
        const parsed: R = JSON.parse(text);
        return parsed;
      });
    } finally {
      await client.close();
    }
  }
  async function upload(
    call: <R>(name: string, args: Record<string, unknown>) => Promise<R>,
    bytes: Uint8Array,
    mediaType: string,
  ) {
    const hash = attachmentDigest(bytes);
    const capability = await call<{ url: string; method: string; headers: Record<string, string>; maxBytes: number }>(
      "upload",
      { hash, mediaType, byteLength: bytes.length },
    );
    if (bytes.length > capability.maxBytes) throw new Error("Upload exceeds the Hub's byte limit");
    await fetched(capability.url, {
      method: capability.method,
      headers: capability.headers,
      body: new Uint8Array(bytes),
    });
    return hash;
  }
  /** Upload supplied content, capture it as a new Hub Patch and release it. */
  async function release(
    bundle: SparsePatchBundle,
    blobs: ReadonlyMap<ContentDigest, Uint8Array>,
    version: string,
    visibility: "public" | "unlisted",
  ) {
    const { completeContents } = await verifySparseBundle(bundle, captureReading);
    const uploads = new Map(
      [...completeContents.values()].flatMap(contentAttachments).map((attachment) => [attachment.hash, attachment]),
    );
    const title = completeContents.get(bundle.terminal.digest)?.metadata.properties["patch:title"];
    return connected(async (call) => {
      for (const [hash, attachment] of uploads) {
        // A complete revision can still come from a sparse reading that omitted some blobs.
        // Capture decides if the Hub can reuse those bytes or requires an upload.
        const bytes = blobs.get(hash);
        if (bytes) await upload(call, bytes, attachment.mediaType);
      }
      const captured = await call<{ ref: ExactPatchRef; nodeNamespace?: unknown }>("capture", { bundle });
      await call("name", { patchId: captured.ref.identity, digest: captured.ref.digest, version });
      await call("publish", { patchId: captured.ref.identity, version, visibility });
      if (isNodeNamespace(captured.nodeNamespace)) await profile.rememberNodeNamespace(captured.nodeNamespace);
      return {
        ref: captured.ref,
        version,
        url:
          base +
          "/hub/" +
          encodeURIComponent(slugged(captured.ref.identity, typeof title === "string" ? title : undefined)) +
          "/releases/" +
          encodeURIComponent(version),
      };
    });
  }
  return {
    async pull(address) {
      const selected = releaseAddress(address, base);
      const endpoint = selected.base + releasePath(selected.patchId, selected.version);
      const provider = selected.base === base ? await HubAuth.open(resource, options) : undefined;
      const token = provider?.tokens()?.access_token;
      const signed = token
        ? await fetch(endpoint, {
            headers: { ...headers, Authorization: "Bearer " + token },
            redirect: "error",
            cache: "no-store",
            signal: AbortSignal.timeout(120_000),
          })
        : undefined;
      const wire =
        signed && signed.status !== 401 && signed.status !== 403 ? signed : await fetched(endpoint, { headers });
      if (!wire.ok) throw new Error("Hub request failed (" + wire.status + "): " + (await wire.text()));
      const response: unknown = await wire.json();
      const pinnedDigest = isContentDigest(selected.version) ? selected.version : undefined;
      if (
        !object(response) ||
        response.patchId !== selected.patchId ||
        typeof response.version !== "string" ||
        (!pinnedDigest && response.version !== selected.version)
      )
        throw new Error("Hub release address mismatch");
      const requirement = theoryRequirement(response.theoryRequirement);
      const { bundle, graph } = await verifySparseBundle(response.bundle);
      if (bundle.terminal.identity !== selected.patchId) throw new Error("Hub release identity mismatch");
      const alias = response.alias;
      let version = response.version;
      let previousDigest: ContentDigest | undefined;
      if (alias !== undefined) {
        if (
          !object(alias) ||
          !isContentDigest(alias.previousDigest) ||
          typeof alias.version !== "string" ||
          alias.version === version ||
          compareReleaseVersions(alias.version, version) !== 0
        )
          throw new Error("Invalid Hub release alias");
        version = alias.version;
        previousDigest = alias.previousDigest;
      }
      if (pinnedDigest && bundle.terminal.digest !== pinnedDigest && previousDigest !== pinnedDigest)
        throw new Error("Hub release digest mismatch");
      const refs = new Set(graph.patchOrder.map(exactPatchRefKey));
      if (!Array.isArray(response.baseTheoryRequirements)) throw new Error("Invalid Hub base Theory requirements");
      const baseRequirements = new Map<string, TheoryRequirement>();
      for (const declaration of response.baseTheoryRequirements) {
        if (
          !object(declaration) ||
          !object(declaration.ref) ||
          !isPatchId(declaration.ref.identity) ||
          !isContentDigest(declaration.ref.digest)
        )
          throw new Error("Invalid Hub base Theory requirement");
        const key = exactPatchRefKey({ identity: declaration.ref.identity, digest: declaration.ref.digest });
        if (!refs.has(key) || baseRequirements.has(key) || key === exactPatchRefKey(bundle.terminal))
          throw new Error("Invalid Hub base Theory requirement");
        baseRequirements.set(key, theoryRequirement(declaration.requirement));
      }
      const namespace = signed?.ok && isNodeNamespace(response.nodeNamespace) ? response.nodeNamespace : undefined;
      const current = await profile.read();
      const theory = resolveTheory(current.manifest.theory, theories);
      let reading = { bundle, graph };
      try {
        const rewrites = [requirement, ...baseRequirements.values()].map((pin) =>
          theoryPatchNeedsMigration(theory, pin),
        );
        if (rewrites.some(Boolean)) {
          // The wire reading carries subject pages, not every keyed lookup directory.
          // Reconstruct authored operations from those pages; the dense bundle checks their exact digests.
          const store = bundleStore(bundle);
          const contents = new Map(
            await Promise.all(
              bundle.manifests.map(
                async ([digest, manifest]) =>
                  [digest, await indexedPatchContentAsync(manifest, store.getChunk)] as const,
              ),
            ),
          );
          const { terminal, revisions } = migrateTheoryPatchClosure(
            theory,
            notebookBundleForRevision(bundle.terminal, contents),
            requirement,
            baseRequirements,
          );
          if (!sameExactPatchRef(terminal.ref, bundle.terminal)) {
            const store = new PackedPatches();
            for (const revision of revisions) store.add(revisionContent(revision));
            reading = await verifySparseBundle(await extractSparseClosure(terminal.ref, store));
          }
        }
      } catch (error) {
        throw new Error(
          "Cannot adopt Hub release; its publisher must republish for the installed Theory: " + String(error),
        );
      }
      // Anonymous adoption cannot establish ownership. Refuse before persisting qualified Mission
      // targets that would stop resolving once this Profile learns its publisher namespace.
      if (namespace === undefined) {
        const edge = possibleOwnEdge(current, reading.graph);
        if (edge !== undefined)
          throw new Error(
            `Cannot adopt Hub release anonymously: edge '${edge}' matches your Notebook.${publisherSignIn}`,
          );
      }
      const blobs = await fetchReleaseBlobs(endpoint, headers, graph);
      const adopted = reading.bundle.terminal;
      const manifest = new Map(reading.bundle.manifests).get(adopted.digest);
      if (!manifest) throw new Error("Missing Hub terminal manifest");
      const personal = current.personal;
      const content: PatchContent = {
        ...personal,
        bases: [...personal.bases.filter((ref) => ref.identity !== adopted.identity), adopted],
      };
      const suggestions = readReifiedMissions(manifest, reading.graph);
      const candidate = await profile
        .adopt({
          prior: current.manifest.personal,
          content,
          bundles: reading.bundle === bundle ? [bundle] : [bundle, reading.bundle],
          blobs,
          namespace,
        })
        .catch((error: unknown) => {
          if (!(error instanceof EdgeEndpointConflict)) throw error;
          const signIn =
            namespace === undefined && couldBeOwnLegacyRelease(current, error, reading.graph) ? publisherSignIn : "";
          throw new Error("Cannot adopt Hub release: " + error.message + "." + signIn, { cause: error });
        });
      const node = (id: NodeId) => relativeNodeId(candidate.selection.aliases?.nodes ?? NO_NODE_ALIASES, id);
      const existing = new Set<string>();
      for (const entry of candidate.log) {
        if (!isMissionRevision(entry)) continue;
        const source = entry.mission.source;
        if (source?.patch.identity === adopted.identity) existing.add(source.suggestionId);
      }
      const selectedMissions: Mission[] = [];
      for (const item of suggestions) {
        if (existing.has(item.id)) continue;
        if (
          await confirm({
            kind: "hub.pull.mission",
            title: "Add the suggested Mission?",
            description: item.statement,
            detail: { statement: item.statement },
            defaultAccepted: item.preselected === true,
          })
        )
          selectedMissions.push({
            id: `mission-${randomUUID()}`,
            statement: item.statement,
            ...(item.plan === undefined ? {} : { plan: item.plan }),
            priority: 1,
            targets: item.targetNodes.map((id) => ({ node: node(id), provenance: adopted })),
            ...(item.guidance === undefined ? {} : { guidance: relocateGuidance(item.guidance, node) }),
            ...(item.assessment === undefined ? {} : { assessment: relocateGuidance(item.assessment, node) }),
            source: {
              patch: bundle.terminal,
              version,
              suggestionId: item.id,
              ...(item.origin === undefined ? {} : { origin: item.origin }),
            },
          });
      }
      for (const mission of selectedMissions) await createMission(mission);
      return adopted;
    },
    async signIn() {
      await (await HubAuth.open(resource, options)).signIn();
    },
    async publish(input) {
      releasePrecedenceKey(input.version);
      const current = await profile.read();
      if (!current.graph.patchOrder.some((ref) => sameExactPatchRef(ref, input.patch)))
        throw new Error("Patch is not in this Profile");
      const store = PackedPatches.fromFiles(await profile.files());
      const terminal = store.content(input.patch);
      const { graph } = sameExactPatchRef(input.patch, current.manifest.personal)
        ? current
        : await resolveSparsePatch(input.patch, store);
      for (const base of graph.patchOrder) {
        const manifest = store.manifests.get(base.digest);
        if (
          !sameExactPatchRef(base, input.patch) &&
          manifest &&
          PATCH_MISSIONS_PROPERTY in manifest.metadata.properties
        )
          throw new Error("Cannot publish a Patch with private Mission pointers in a pinned base");
      }
      const { metadata } = reifyProfileMissions(terminal, current.log, graph, { missionIds: input.missions ?? [] });
      const packaged: PatchContent = {
        ...terminal,
        metadata: {
          ...metadata,
          properties: {
            ...metadata.properties,
            "patch:title": input.title,
            ...(input.description === undefined ? {} : { "patch:description": input.description }),
          },
        },
      };
      const ref = { identity: input.patch.identity, digest: store.add(packaged) };
      const bundle = await extractSparseClosure(ref, store, captureReading);
      if (
        !(await confirm({
          kind: "hub.publish",
          title: "Publish " + input.title + " " + input.version,
          description: "Publish this Patch and its attachments publicly on the Hub.",
          detail: { ...input, bundle },
        }))
      )
        throw new Error("Publication declined");
      return release(bundle, current.blobs, input.version, "public");
    },
    async share(input) {
      const title = input.title.trim();
      if (!title) throw new Error("A shared Mission needs a title");
      const visibility = input.visibility ?? "unlisted";
      const current = await profile.read();
      const revision = latestMissionRevision(current.log, input.mission);
      if (!revision) throw new Error("Unknown Mission");
      const { entry, position } = revision;
      const { mission } = entry;
      const { bundle, skills } = await missionBundle(current, mission, title, {
        missionId: mission.id,
        logEntryId: entry.id,
        logPosition: position,
      });
      if (
        !(await confirm({
          kind: "hub.share",
          title: "Share " + title,
          description:
            visibility === "public"
              ? "List this Mission's map (" + skills + " skills) and its Materials publicly on the Hub."
              : "Publish this Mission's map (" +
                skills +
                " skills) and its Materials at a link. Anyone with the link can read and learn from it; it isn't listed on the Hub.",
          detail: { mission: mission.id, statement: mission.statement, title, visibility, skills: skills },
        }))
      )
        throw new Error("Share declined");
      const provider = await HubAuth.open(resource, options);
      if (!provider.tokens()) {
        if (input.signIn === false) throw new HubSignInRequired();
        await provider.signIn();
      }
      return release(bundle, current.blobs, "0.1.0", visibility);
    },
    async exportTo() {
      const archive = await profile.pack();
      await connected(async (call) => {
        const hash = await upload(call, archive, "application/x-tar");
        const preview = await call<ImportPreview>("import_profile", { hash });
        if (
          !(await confirm({
            kind: "hub.export",
            title: "Replace web Main with this local Profile",
            description: "The old web Main is retained as history.",
            detail: preview,
          }))
        )
          return;
        const result = await call<ImportPreview>("import_profile", {
          hash,
          expectedMainProfileId: preview.mainProfileId,
        });
        if (result.status !== "imported") throw new Error("Web import needs a new preview: " + JSON.stringify(result));
      });
    },
    async importFrom() {
      const archive = await connected(async (call) => {
        const download = await call<{ url: string }>("export_profile", {});
        return new Uint8Array(await (await fetched(download.url)).arrayBuffer());
      });
      const imported = await validate(await unpack(archive, theories), theories);
      const backup = profile.dir + ".backup-" + randomUUID();
      if (
        !(await confirm({
          kind: "hub.import",
          title: "Replace this local Profile with your web Profile",
          description: "Keep the previous directory at " + backup + ". Reopen your Session after importing.",
          detail: { backup, personal: imported.manifest.personal, sessions: [...imported.sessions.keys()] },
        }))
      )
        return { missions: [], sessions: [] };
      const staging = await mkdtemp(join(dirname(profile.dir), "." + basename(profile.dir) + "-import-"));
      try {
        await unpackDirectory(archive, staging, theories);
        await rename(profile.dir, backup);
        try {
          await rename(staging, profile.dir);
        } catch (error) {
          await rename(backup, profile.dir);
          throw error;
        }
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
      // Relocate transcript headers from the staging directory to their final project.
      const { openProfile } = await import("./directory.js");
      await openProfile(profile.dir, theories);
      return {
        missions: [
          ...new Set(
            imported.log.flatMap((entry) =>
              "kind" in entry && entry.kind === "mission.revised" ? [entry.mission.id] : [],
            ),
          ),
        ],
        sessions: [...imported.sessions.values()].map((source) => parsePiSession(source).header.id),
      };
    },
  };
}
