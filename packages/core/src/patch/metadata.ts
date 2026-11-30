import { canonicalJson, isContentDigest } from "../digest.js";
import { PatchCompileError } from "./errors.js";
import { validatePatchMissionPointers } from "./missions.js";
import {
  isPatchSkillEntries,
  isPatchToolEntries,
  PEDAGOGY_SKILLS_PROPERTY,
  PEDAGOGY_TOOLS_PROPERTY,
} from "./capabilities.js";
import {
  isGuidanceEntries,
  GUIDANCE_PROPERTIES,
  PEDAGOGY_OPENING_PROPERTY,
  PEDAGOGY_FIRST_MESSAGE_PROPERTY,
} from "./guidance.js";
import {
  exactPatchRefKey,
  type Attachment,
  type MaterialMeta,
  type ContributionProvenance,
  type MetadataSet,
  type MetadataSubject,
  type EntityMetadataSubject,
  type MetadataValue,
  type PatchContent,
  type ResolvedGraph,
} from "./model.js";

/** Metadata scalars use the last contributing exact Patch, then its operation order.
 * A null contribution is a clear: it is transparent, so the latest non-null value beneath shows.
 * Callers select eligible properties and own value/provenance validation.
 */
export function lastMetadataContribution<T>(
  graph: Pick<ResolvedGraph, "patchOrder">,
  candidates: readonly { readonly value: T; readonly source: ContributionProvenance }[],
  order: ReadonlyMap<string, number> = new Map(graph.patchOrder.map((ref, index) => [exactPatchRefKey(ref), index])),
): { readonly value: T; readonly source: ContributionProvenance } | undefined {
  let selected: (typeof candidates)[number] | undefined;
  for (const candidate of candidates) {
    if (candidate.value === null) continue;
    const patch = order.get(exactPatchRefKey(candidate.source.patch)) ?? -1;
    const prior = selected === undefined ? -1 : (order.get(exactPatchRefKey(selected.source.patch)) ?? -1);
    if (
      selected === undefined ||
      patch > prior ||
      (patch === prior && candidate.source.operationIndex > selected.source.operationIndex)
    )
      selected = candidate;
  }
  return selected;
}

export function metadataSubjectKey(subject: MetadataSubject): string {
  return `${subject.kind}\0${subject.kind === "tag" ? subject.name : subject.id}`;
}

export function metadataSubjectAppliesToEntity(
  graph: Pick<ResolvedGraph, "tags">,
  subject: MetadataSubject,
  entity: EntityMetadataSubject,
): boolean {
  if (subject.kind !== "tag") return subject.kind === entity.kind && subject.id === entity.id;
  const tag = graph.tags.find(({ name }) => name === subject.name);
  return entity.kind === "node" ? tag?.nodes.includes(entity.id) === true : tag?.edges.includes(entity.id) === true;
}

// Callers ask once per entity, so scanning every set each time is quadratic in a large course;
// a graph's sets are indexed by the entities they apply to on the first ask.
const setsByEntity = new WeakMap<Pick<ResolvedGraph, "tags" | "metadataSets">, Map<string, MetadataSet[]>>();
function entitySetIndex(graph: Pick<ResolvedGraph, "tags" | "metadataSets">): Map<string, MetadataSet[]> {
  let index = setsByEntity.get(graph);
  if (index) return index;
  index = new Map();
  // The first tag of a name is the one `metadataSubjectAppliesToEntity` reads.
  const tags = new Map<string, (typeof graph.tags)[number]>();
  for (const tag of graph.tags) if (!tags.has(tag.name)) tags.set(tag.name, tag);
  for (const set of graph.metadataSets) {
    const keys = new Set<string>();
    for (const subject of set.subjects) {
      if (subject.kind !== "tag") keys.add(metadataSubjectKey(subject));
      else {
        const tag = tags.get(subject.name);
        for (const id of tag?.nodes ?? []) keys.add(metadataSubjectKey({ kind: "node", id }));
        for (const id of tag?.edges ?? []) keys.add(metadataSubjectKey({ kind: "edge", id }));
      }
    }
    for (const key of keys) {
      const sets = index.get(key);
      if (sets) sets.push(set);
      else index.set(key, [set]);
    }
  }
  setsByEntity.set(graph, index);
  return index;
}

export function metadataSetsForEntity(
  graph: Pick<ResolvedGraph, "tags" | "metadataSets">,
  entity: EntityMetadataSubject,
): readonly MetadataSet[] {
  return entitySetIndex(graph).get(metadataSubjectKey(entity)) ?? [];
}

/** A Metadata set identifies what it is attached to: contributions may not move it, and a
 * repeated subject is not an attachment either. */
export function sameMetadataSubjects(left: Pick<MetadataSet, "subjects">, right: Pick<MetadataSet, "subjects">) {
  const distinct = (set: Pick<MetadataSet, "subjects">) => [...new Set(set.subjects.map(metadataSubjectKey))].sort();
  const leftKeys = distinct(left);
  const rightKeys = distinct(right);
  return (
    leftKeys.length === left.subjects.length &&
    rightKeys.length === right.subjects.length &&
    leftKeys.length === rightKeys.length &&
    leftKeys.every((value, index) => value === rightKeys[index])
  );
}

/** Portable, bounded JSON object: no host or Playground semantics live in Core. */
export function isMaterialMeta(value: unknown): value is MaterialMeta {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const seen = new Set<object>();
  let members = 0;
  function json(entry: unknown, depth: number): boolean {
    if (entry === null || typeof entry === "string" || typeof entry === "boolean") return true;
    if (typeof entry === "number") return Number.isFinite(entry);
    // Count conjunctions wrap their history-relative predicates in several JSON containers.
    if (typeof entry !== "object" || depth > 16 || seen.has(entry)) return false;
    const prototype = Object.getPrototypeOf(entry);
    if (!Array.isArray(entry) && prototype !== Object.prototype && prototype !== null) return false;
    seen.add(entry);
    const values = Object.getOwnPropertyDescriptors(entry);
    const keys = Object.keys(entry);
    const array = Array.isArray(entry);
    // Arrays have one non-enumerable own property, length; all other properties must be dense indices.
    if (Object.keys(values).length !== keys.length + (array ? 1 : 0)) return false;
    members += keys.length;
    if (members > 1024 || keys.length > 256 || Object.getOwnPropertySymbols(entry).length) return false;
    if (array && (entry.length !== keys.length || keys.some((key, index) => key !== String(index)))) return false;
    for (const key of keys) {
      const property = values[key];
      if (!property || !("value" in property) || !json(property.value, depth + 1)) return false;
    }
    seen.delete(entry);
    return true;
  }
  if (!json(value, 0)) return false;
  try {
    return new TextEncoder().encode(canonicalJson(value)).byteLength <= 16_384;
  } catch {
    return false;
  }
}

/** Byte fetching and authorization belong to the host; Core validates the portable reference. */
export function isAttachment(value: unknown): value is Attachment {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const kind = Reflect.get(value, "kind");
  if (kind === "blob") {
    const mediaType = Reflect.get(value, "mediaType");
    return (
      isContentDigest(Reflect.get(value, "hash")) &&
      typeof mediaType === "string" &&
      mediaType.trim() !== "" &&
      Object.keys(value).every((key) => ["kind", "hash", "mediaType"].includes(key))
    );
  }
  return false;
}

export function isMetadataValue(value: unknown): value is MetadataValue {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    (Array.isArray(value) &&
      (value.every((item) => typeof item === "string") ||
        (value.every(isMaterialMeta) && isMaterialMeta({ entries: value })))) ||
    isAttachment(value) ||
    (isMaterialMeta(value) && value.kind !== "blob")
  );
}

export function validateMetadataProperties(properties: Readonly<Record<string, MetadataValue>>): void {
  for (const [key, value] of Object.entries(properties))
    if (
      !isMetadataValue(value) &&
      !(GUIDANCE_PROPERTIES.some((property) => property === key) && isGuidanceEntries(value))
    )
      throw new PatchCompileError(
        "invalid-metadata-value",
        `metadata property '${key}' is not a scalar, string list, bounded JSON object/object list or Attachment`,
      );
}

export function validateOpeningProperties(properties: Readonly<Record<string, MetadataValue>>): void {
  for (const property of [PEDAGOGY_OPENING_PROPERTY, PEDAGOGY_FIRST_MESSAGE_PROPERTY])
    if (property in properties && (typeof properties[property] !== "string" || !properties[property].trim()))
      throw new PatchCompileError(
        "invalid-metadata-value",
        `metadata property '${property}' must be a nonblank string`,
      );
  if (PEDAGOGY_OPENING_PROPERTY in properties && PEDAGOGY_FIRST_MESSAGE_PROPERTY in properties)
    throw new PatchCompileError("invalid-metadata-value", "Choose either first-turn guidance or a first message");
}

export const openingForms = (set: MetadataSet) =>
  Number(PEDAGOGY_OPENING_PROPERTY in set.properties) + 2 * Number(PEDAGOGY_FIRST_MESSAGE_PROPERTY in set.properties);

export type OpeningTarget =
  | ["set", MetadataSet["id"]]
  | ["subject", string]
  | ["node", ResolvedGraph["nodes"][number]["id"]];

export function openingConflict(target: "subject" | "node", id: string) {
  return new PatchCompileError(
    "invalid-metadata-value",
    target === "subject"
      ? "Choose either first-turn guidance or a first message"
      : "Node '" + id + "' carries both opening forms",
  );
}

/** Validate the effective targets when minting a revision, including tag-to-Node cascades. */
export function validateAuthoredOpenings(
  graph: ResolvedGraph,
  violation: (target: OpeningTarget, error: PatchCompileError) => void = (_, error) => {
    throw error;
  },
): void {
  const subjects = new Map<string, number>();
  for (const set of graph.metadataSets) {
    const forms = openingForms(set);
    if (!forms) continue;
    try {
      validateOpeningProperties(set.properties);
    } catch (error) {
      if (!(error instanceof PatchCompileError)) throw error;
      violation(["set", set.id], error);
    }
    for (const subject of set.subjects) {
      const key = metadataSubjectKey(subject);
      const previous = subjects.get(key) ?? 0;
      subjects.set(key, previous | forms);
      if (previous !== 3 && (previous | forms) === 3) violation(["subject", key], openingConflict("subject", key));
    }
  }
  // Opening validity depends on the presence of each scalar, irrespective of which
  // contribution wins its cascade. A tag contributes to every Node it contains.
  for (const { id } of graph.nodes) {
    const forms = metadataSetsForEntity(graph, { kind: "node", id }).reduce((bits, set) => bits | openingForms(set), 0);
    if (forms === 3) violation(["node", id], openingConflict("node", id));
  }
}

/**
 * Property shapes a new revision must have. Checked when content is minted, not when accepted
 * history is resolved: a revision written under an earlier vocabulary stays readable as history,
 * and a migration overwrites it with a new revision rather than rewriting it.
 */
export function validateAuthoredContent(content: PatchContent): void {
  validatePatchMissionPointers(content.metadata.properties);
  const sets = [
    content.metadata.properties,
    ...content.delta.operations.flatMap((operation) =>
      operation.kind === "add-metadata-set" ? [operation.metadataSet.properties] : [],
    ),
  ];
  for (const properties of sets) {
    validateTranslationPolicy(properties);
    validateOpeningProperties(properties);
    for (const [property, valid] of [
      [PEDAGOGY_SKILLS_PROPERTY, isPatchSkillEntries],
      [PEDAGOGY_TOOLS_PROPERTY, isPatchToolEntries],
    ] as const)
      if (property in properties && !valid(properties[property]))
        throw new PatchCompileError(
          "invalid-metadata-value",
          `metadata property '${property}' must be an ordered additive capability entry list`,
        );
    for (const property of GUIDANCE_PROPERTIES)
      if (property in properties && !isGuidanceEntries(properties[property]))
        throw new PatchCompileError(
          "invalid-metadata-value",
          `metadata property '${property}' must be an ordered guidance entry list`,
        );
  }
  for (const operation of content.delta.operations)
    if (
      (operation.kind === "add-material" || operation.kind === "edit-material") &&
      operation.material.playground === "document"
    )
      validateTranslationPolicy(operation.material.meta);
}

function validateTranslationPolicy(properties: Readonly<Record<string, unknown>>): void {
  if ("patch:translate" in properties && typeof properties["patch:translate"] !== "boolean")
    throw new PatchCompileError("invalid-metadata-value", "metadata property 'patch:translate' must be boolean");
}

/** The discovery tags a revision's metadata declares: the open `patch:<tag>: true` convention
 * authored alongside title, description and author. These are what a Hub collection browses by,
 * and are unrelated to the graph tags a Patch compiles. */
export function discoveryTags(properties: Readonly<Record<string, MetadataValue>>): readonly string[] {
  return Object.entries(properties).flatMap(([key, value]) =>
    key.startsWith("patch:") && value === true ? [key.slice("patch:".length)] : [],
  );
}
