import type { Material, MaterialMeta, NodeId } from "./model.js";

export const REFERENCE_MEDIA_TYPE = "application/vnd.concept.reference+json";
export const REFERENCE_CONTENT = '{"format":"reference"}';

type ReferenceKind = "book" | "video" | "course" | "site" | "other";
interface ReferenceLocator {
  readonly node: NodeId;
  readonly at: string;
}
export interface ReferenceRecord {
  readonly title: string;
  readonly kind: ReferenceKind;
  readonly url?: string;
  readonly checkedAt?: string;
  readonly check?: { readonly kind: "ok" } | { readonly kind: "failed"; readonly reason: string };
  readonly why: string;
  readonly locators: readonly ReferenceLocator[];
}
export type ReferenceDraft = Omit<ReferenceRecord, "checkedAt" | "check">;

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const entries: [string, unknown][] = Object.keys(value).map((key) => [key, Reflect.get(value, key)]);
  return Object.fromEntries(entries);
}
function isReferenceKind(value: unknown): value is ReferenceKind {
  return value === "book" || value === "video" || value === "course" || value === "site" || value === "other";
}
function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function nodeLocator(value: unknown): value is NodeId {
  return typeof value === "string" && value.startsWith("node-");
}
function checkedUrl(value: unknown): value is string {
  if (!nonempty(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
  } catch {
    return false;
  }
}
function checkedTimestamp(value: unknown): value is string {
  if (!nonempty(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

/** Parse the shared, bounded data shape stored on a Reference Material. */
export function parseReference(value: unknown): ReferenceRecord | undefined {
  const fields = record(value);
  if (!fields) return undefined;
  const allowed = new Set(["title", "kind", "url", "checkedAt", "check", "why", "locators"]);
  if (Object.keys(fields).some((key) => !allowed.has(key))) return undefined;
  const { title, kind, url, checkedAt, check, why, locators } = fields;
  const normalizedUrl = typeof url === "string" && url.trim() === "" ? undefined : url;
  if (!nonempty(title) || !isReferenceKind(kind) || !nonempty(why) || !Array.isArray(locators) || locators.length === 0)
    return undefined;
  if (normalizedUrl !== undefined && !checkedUrl(normalizedUrl)) return undefined;
  if (checkedAt !== undefined && (!checkedTimestamp(checkedAt) || normalizedUrl === undefined)) return undefined;
  let parsedCheck: ReferenceRecord["check"];
  if (check !== undefined) {
    const outcome = record(check);
    if (!outcome || checkedAt === undefined) return undefined;
    if (outcome.kind === "ok" && Object.keys(outcome).length === 1) parsedCheck = { kind: "ok" };
    else if (
      outcome.kind === "failed" &&
      Object.keys(outcome).length === 2 &&
      nonempty(outcome.reason) &&
      outcome.reason.length <= 120
    )
      parsedCheck = { kind: "failed", reason: outcome.reason };
    else return undefined;
  }
  const parsedLocators: ReferenceLocator[] = [];
  for (const locator of locators) {
    const fields = record(locator);
    if (!fields || Object.keys(fields).length !== 2 || !nodeLocator(fields.node) || !nonempty(fields.at))
      return undefined;
    parsedLocators.push({ node: fields.node, at: fields.at });
  }
  return {
    title,
    kind,
    ...(normalizedUrl === undefined ? {} : { url: normalizedUrl }),
    ...(checkedAt === undefined ? {} : { checkedAt }),
    ...(parsedCheck === undefined ? {} : { check: parsedCheck }),
    why,
    locators: parsedLocators,
  };
}

/** Reference content is its typed metadata; the blob only makes it a first-class Material. */
export function isReferenceContent(bytes: Uint8Array, meta: unknown): boolean {
  if (new TextDecoder("utf-8", { fatal: true }).decode(bytes) !== REFERENCE_CONTENT) return false;
  return parseReference(meta) !== undefined;
}
/** Read the exact Reference descriptor using the same Node names as its Material. */
export function relocateReferenceMeta(material: Material, node: (id: NodeId) => NodeId): MaterialMeta {
  if (material.playground !== "references" || material.type !== "reference") return material.meta;
  const reference = parseReference(material.meta);
  return reference
    ? { ...material.meta, locators: reference.locators.map((locator) => ({ ...locator, node: node(locator.node) })) }
    : material.meta;
}
