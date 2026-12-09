import { link, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { lock, lockSync } from "proper-lockfile";
import {
  attachmentDigest,
  type SparsePatchBundle,
  candidateRevision,
  emptyPatch,
  isPatchId,
  mergeProfileLogs,
  PERSONAL_PATCH_ID,
  resolveTheory,
  sameExactPatchRef,
  type NodeNamespace,
  type ContentDigest,
  type ExactPatchRef,
  type PatchContent,
  type PatchId,
  type ProfileLogEntry,
  type TheoryRequirement,
} from "@mmon-co/ncept-core";
import {
  DEFAULT_THEORY_PACKAGES,
  DEFAULT_THEORY_REQUIREMENT,
  jsonBytes,
  logBytes,
  liveLogPath,
  migrateLessonLog,
  migrateProfileFiles,
  pack,
  parseManifest,
  sessionFilename,
  unpack,
  utf8,
  validate,
  type ConfiguredTheory,
  type ProfileFiles,
  type ProfileManifest,
  type ValidatedProfile,
} from "./exchange.js";
import {
  parsePiSession,
  piSessionFilename,
  relocatePiSession,
  serializePiSession,
  type PiSession,
} from "./sessions.js";

import { PackedPatches, packedFiles } from "./packed.js";

function existsError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
}
async function regular(dir: string, path: string): Promise<Uint8Array> {
  const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : undefined;
  if (parent && !(await lstat(join(dir, parent))).isDirectory()) throw new Error("Not a Profile directory: " + parent);
  if (!(await lstat(join(dir, path))).isFile()) throw new Error("Not a regular Profile file: " + path);
  return readFile(join(dir, path));
}
async function atomic(dir: string, path: string, bytes: Uint8Array): Promise<void> {
  const temp = path + "." + randomUUID() + ".tmp";
  await writeFile(join(dir, temp), bytes, { flag: "wx" });
  await rename(join(dir, temp), join(dir, path));
}
async function immutable(dir: string, path: string, bytes: Uint8Array): Promise<void> {
  // Stage outside the content-addressed directories: an interrupted write must not leave a truncated
  // content-addressed file that prevents reopening even the old live generation.
  const temp = join(dir, "." + randomUUID() + ".tmp");
  try {
    await writeFile(temp, bytes, { flag: "wx" });
    try {
      await link(temp, join(dir, path));
    } catch (error) {
      if (!existsError(error)) throw error;
      const existing = await regular(dir, path);
      if (existing.length !== bytes.length || existing.some((byte, index) => byte !== bytes[index])) {
        // Merkle filenames identify JSON values. Another exchange writer can encode the same value differently.
        if (path.startsWith("manifests/") || path.startsWith("chunks/"))
          PackedPatches.fromFiles(new Map([[path, existing]]));
        else throw new Error("Conflicting immutable Profile file: " + path);
      }
    }
  } finally {
    await rm(temp, { force: true });
  }
}
async function filesAt(dir: string, retries = 3): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  const manifestBytes = await regular(dir, "profile.json");
  const manifest = parseManifest(manifestBytes);
  files.set("profile.json", manifestBytes);
  const logPath = liveLogPath(manifest);
  try {
    files.set(logPath, await regular(dir, logPath));
  } catch (error) {
    // An append may retire this snapshot after we read its manifest, even in
    // another process. Resolve the live generation again, but bound corruption retries.
    if (retries > 0 && error instanceof Error && "code" in error && error.code === "ENOENT")
      return filesAt(dir, retries - 1);
    throw error;
  }
  for (const folder of manifest.format === 1 ? ["patches", "blobs"] : ["manifests", "chunks", "blobs"]) {
    if (!(await lstat(join(dir, folder))).isDirectory()) throw new Error("Not a Profile directory: " + folder);
    for (const name of await readdir(join(dir, folder))) {
      const path = folder + "/" + name;
      files.set(path, await regular(dir, path));
    }
  }
  // Never scan sessions/: pi can write there before project trust is granted.
  for (const name of Object.values(manifest.sessions)) {
    const path = "sessions/" + name;
    files.set(path, await regular(dir, path));
  }
  return files;
}
export interface InitOptions {
  readonly theory?: TheoryRequirement;
  readonly theories?: readonly string[];
}
/** Initialize inside an ordinary project directory without overwriting any Profile files. */
export async function init(dir: string, options: InitOptions = {}): Promise<void> {
  dir = resolve(dir);
  await mkdir(dir, { recursive: true });
  for (const folder of ["manifests", "chunks", "blobs", "sessions", "materials"]) {
    await mkdir(join(dir, folder), { recursive: true });
    if (!(await lstat(join(dir, folder))).isDirectory()) throw new Error("Not a Profile directory: " + folder);
  }
  const patch = candidateRevision(PERSONAL_PATCH_ID, emptyPatch());
  const manifest: ProfileManifest = {
    format: 2,
    personal: patch.ref,
    theory: options.theory ?? DEFAULT_THEORY_REQUIREMENT,
    theories: options.theories ?? DEFAULT_THEORY_PACKAGES,
    sessions: {},
  };
  // Reserve the manifest first: a second init must not erase a learner's log.
  await writeFile(join(dir, "profile.json"), jsonBytes(manifest), { flag: "wx" });
  const packed = new PackedPatches();
  packed.add(emptyPatch());
  for (const [path, data] of packedFiles(packed)) await immutable(dir, path, data);
  await writeFile(join(dir, "log.jsonl"), new Uint8Array(), { flag: "wx" });
}
export interface ProfileDirectory {
  readonly dir: string;
  read(): Promise<ValidatedProfile>;
  files(): Promise<ProfileFiles>;
  /** A conditional append checks the current Profile while holding its write lock. */
  appendLog(entries: readonly ProfileLogEntry[], accept?: (current: ValidatedProfile) => boolean): Promise<void>;
  addRevision(identity: PatchId, content: PatchContent): Promise<ExactPatchRef>;
  rememberNodeNamespace(namespace: NodeNamespace): Promise<void>;
  adopt(input: {
    readonly prior: ExactPatchRef;
    readonly content: PatchContent;
    readonly bundles: readonly SparsePatchBundle[];
    readonly blobs: ReadonlyMap<ContentDigest, Uint8Array>;
    readonly namespace: NodeNamespace | undefined;
  }): Promise<ValidatedProfile>;
  setPersonal(ref: ExactPatchRef): Promise<void>;
  configure(options: InitOptions): Promise<void>;
  addBlob(bytes: Uint8Array): Promise<ContentDigest>;
  /** Front ends call only after accepting project trust; raw pi files are never auto-enrolled. */
  registerSession(surface: string, filename: string, options: { trusted: boolean }): Promise<void>;
  writeSession(surface: string, session: PiSession, options: { trusted: boolean }): Promise<string>;
  pack(): Promise<Uint8Array>;
}
function withNodeNamespace(manifest: ProfileManifest, namespace?: NodeNamespace): ProfileManifest {
  if (namespace === undefined || manifest.nodeNamespaces?.includes(namespace)) return manifest;
  return { ...manifest, nodeNamespaces: [...(manifest.nodeNamespaces ?? []), namespace] };
}

async function locked<T>(dir: string, operation: () => Promise<T>): Promise<T> {
  let release: () => void | Promise<void>;
  try {
    // The uncontended path avoids callback round trips for each filesystem step.
    release = lockSync(dir);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ELOCKED")) throw error;
    release = await lock(dir, {
      retries: { forever: true, minTimeout: 10, maxTimeout: 100, randomize: true },
    });
  }
  try {
    return await operation();
  } finally {
    await release();
  }
}
export async function openProfile(
  dir: string,
  theories: readonly ConfiguredTheory[],
  options: { readOnly?: boolean } = {},
): Promise<ProfileDirectory> {
  dir = resolve(dir);
  if (!options.readOnly)
    await locked(dir, async () => {
      const stored = await filesAt(dir);
      const initial = await migrateProfileFiles(stored, theories);
      const legacy = parseManifest(stored.get("profile.json")).format === 1;
      if (legacy)
        for (const folder of ["manifests", "chunks"]) {
          await mkdir(join(dir, folder), { recursive: true });
          if (!(await lstat(join(dir, folder))).isDirectory()) throw new Error("Not a Profile directory: " + folder);
        }
      // Immutable data first, then a single atomic live-head/log/pin switch. An interruption
      // leaves either the old generation or the complete new one; retry never repeats a step.
      for (const [path, bytes] of initial) {
        if (path !== "profile.json" && !stored.has(path)) await immutable(dir, path, bytes);
      }
      const manifest = initial.get("profile.json");
      if (manifest !== stored.get("profile.json") && manifest) await atomic(dir, "profile.json", manifest);
      if (legacy) await rm(join(dir, "patches"), { recursive: true });
      const current = parseManifest(manifest);
      // A copied or moved Profile must still appear in pi's cwd-filtered /resume list.
      for (const filename of Object.values(current.sessions)) {
        const path = "sessions/" + filename;
        const bytes = initial.get(path);
        if (bytes) {
          const source = new TextDecoder().decode(bytes);
          if (parsePiSession(source).header.cwd !== dir)
            await atomic(dir, path, utf8.encode(relocatePiSession(source, dir)));
        }
      }
    });
  // Queue this handle's writes before contending with other handles and processes.
  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    if (options.readOnly) return Promise.reject(new Error("Cannot write through a read-only Profile"));
    const result = tail.then(() => locked(dir, operation));
    tail = result.catch(() => {});
    return result;
  }
  async function files() {
    const stored = await filesAt(dir);
    if (!options.readOnly) return stored;
    // Learn reads before opening its first writable tutor session, even after init.
    const manifest = parseManifest(stored.get("profile.json"));
    if (manifest.format === 2) {
      try {
        resolveTheory(manifest.theory, theories);
        return migrateLessonLog(stored);
      } catch {
        // An older stored pin can migrate in memory without changing the live files.
      }
    }
    return migrateProfileFiles(stored, theories);
  }
  async function read(): Promise<ValidatedProfile> {
    return validate(await files(), theories);
  }
  async function manifestWith(change: Partial<ProfileManifest>): Promise<void> {
    const files = await filesAt(dir);
    const manifest = { ...parseManifest(files.get("profile.json")), ...change };
    files.set("profile.json", jsonBytes(manifest));
    // A surface re-registered to another file (bb's edit-message rewinds onto a fresh pi session)
    // leaves its previous transcript on disk, outside the exchange.
    const kept = new Set(Object.values(manifest.sessions).map((filename) => "sessions/" + filename));
    for (const path of files.keys()) if (path.startsWith("sessions/") && !kept.has(path)) files.delete(path);
    for (const filename of Object.values(manifest.sessions)) {
      const path = "sessions/" + filename;
      if (!files.has(path)) files.set(path, await regular(dir, path));
    }
    await validate(files, theories);
    const bytes = files.get("profile.json");
    if (bytes) await atomic(dir, "profile.json", bytes);
  }
  async function register(surface: string, filename: string, options: { trusted: boolean }): Promise<void> {
    if (!options.trusted) throw new Error("Project trust is required to register a Session");
    if (!surface || !sessionFilename(filename)) throw new Error("Invalid Session mapping");
    const source = new TextDecoder().decode(await regular(dir, "sessions/" + filename));
    parsePiSession(source);
    await atomic(dir, "sessions/" + filename, utf8.encode(relocatePiSession(source, dir)));
    const current = (await read()).manifest;
    await manifestWith({ sessions: { ...current.sessions, [surface]: filename } });
  }
  return {
    dir,
    read,
    files,
    appendLog: (entries, accept) =>
      serial(async () => {
        const current = await read();
        if (accept && !accept(current)) return;
        const bytes = logBytes(mergeProfileLogs(current.log, entries));
        const manifest = { ...current.manifest, log: attachmentDigest(bytes) };
        await immutable(dir, liveLogPath(manifest), bytes);
        await atomic(dir, "profile.json", jsonBytes(manifest));
        // Only retire the previously live snapshot, never migration history or
        // the unchanged snapshot produced by an empty/duplicate append.
        const previous = liveLogPath(current.manifest);
        if (current.manifest.log !== undefined && previous !== liveLogPath(manifest))
          await rm(join(dir, previous), { force: true });
      }),
    addRevision: (identity, content) =>
      serial(async () => {
        if (!isPatchId(identity)) throw new Error("Invalid Patch identity");
        const revision = candidateRevision(identity, content);
        const files = await filesAt(dir);
        const store = new PackedPatches();
        store.add(content);
        const parts = packedFiles(store);
        for (const [path, data] of parts) files.set(path, data);
        files.set("profile.json", jsonBytes({ ...parseManifest(files.get("profile.json")), personal: revision.ref }));
        await validate(files, theories);
        for (const [path, data] of parts) await immutable(dir, path, data);
        return revision.ref;
      }),
    rememberNodeNamespace: (namespace) =>
      serial(async () => {
        const current = (await read()).manifest;
        const next = withNodeNamespace(current, namespace);
        if (next !== current) await manifestWith(next);
      }),
    adopt: ({ prior, content, bundles, blobs, namespace }) =>
      serial(async () => {
        const files = await filesAt(dir);
        const current = parseManifest(files.get("profile.json"));
        if (!sameExactPatchRef(current.personal, prior))
          throw new Error("Notebook changed while pulling; retry the pull");
        const store = new PackedPatches();
        for (const bundle of bundles) store.include(bundle);
        const personal = { identity: prior.identity, digest: store.add(content) };
        const next = withNodeNamespace({ ...current, format: 2, personal }, namespace);
        const additions = packedFiles(store);
        for (const [hash, bytes] of blobs) additions.set("blobs/" + hash, bytes);
        for (const [path, bytes] of additions) if (!files.has(path)) files.set(path, bytes);
        const manifest = jsonBytes(next);
        files.set("profile.json", manifest);
        // Resolve the entire candidate before persisting even immutable pieces of the release.
        const candidate = await validate(files, theories);
        for (const [path, bytes] of additions) await immutable(dir, path, bytes);
        await atomic(dir, "profile.json", manifest);
        return candidate;
      }),
    setPersonal: (personal) => serial(() => manifestWith({ personal })),
    configure: (options) => serial(() => manifestWith(options)),
    addBlob: (bytes) =>
      serial(async () => {
        const digest = attachmentDigest(bytes);
        await immutable(dir, "blobs/" + digest, bytes);
        return digest;
      }),
    registerSession: (surface, filename, options) => serial(() => register(surface, filename, options)),
    writeSession: (surface, session, options) =>
      serial(async () => {
        if (!options.trusted) throw new Error("Project trust is required to write a Session");
        const filename = piSessionFilename(session.header);
        const path = "sessions/" + filename;
        await immutable(
          dir,
          path,
          utf8.encode(serializePiSession({ ...session, header: { ...session.header, cwd: dir } })),
        );
        await register(surface, filename, options);
        return filename;
      }),
    pack: async () => pack(await files(), theories),
  };
}
/** Unpack into a new Profile, leaving unrelated project files alone and never following links. */
export async function unpackDirectory(
  archive: Uint8Array,
  dir: string,
  theories: readonly ConfiguredTheory[],
): Promise<ProfileDirectory> {
  dir = resolve(dir);
  const files = await unpack(archive, theories, { cwd: dir });
  await mkdir(dir, { recursive: true });
  // Exclusive creation of reserved directories avoids merging with old data or symlink trees.
  for (const folder of ["manifests", "chunks", "blobs", "sessions"]) await mkdir(join(dir, folder));
  for (const [path, bytes] of files) {
    if (path !== "profile.json") await writeFile(join(dir, path), bytes, { flag: "wx" });
  }
  const manifest = files.get("profile.json");
  if (manifest) await writeFile(join(dir, "profile.json"), manifest, { flag: "wx" });
  await mkdir(join(dir, "materials"), { recursive: true });
  return openProfile(dir, theories);
}
