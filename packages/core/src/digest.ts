import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/** Pure sha256 hex so Core's digests run in Convex functions and browsers, not only Node. */
export function sha256Hex(text: string): string {
  return bytesToHex(sha256(utf8ToBytes(text)));
}

/** Shared content identity for JSON values. Owners choose which data is content. */
export type ContentDigest = `sha256:${string}`;

/** SHA-256 of raw bytes, not JSON; text attachments supply their UTF-8 encoding. */
export function attachmentDigest(bytes: Uint8Array): ContentDigest {
  return `sha256:${bytesToHex(sha256(bytes))}`;
}

type Measured = { json: string; bytes: number };

function canonicalValue(value: unknown, memo?: WeakMap<object, Measured>): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonical content cannot contain non-finite numbers");
    return JSON.stringify(value);
  }
  if (memo && typeof value === "object") {
    const encoded = memo.get(value);
    if (encoded !== undefined) return encoded.json;
  }
  // Plain loops and concatenation: a large Patch's content is canonicalized inside Convex
  // transactions with a one-second budget, where the entries/map/join chain cost about twice as much.
  if (Array.isArray(value)) {
    let json = "[";
    for (let index = 0; index < value.length; index++) {
      if (index > 0) json += ",";
      json += canonicalValue(value[index], memo);
    }
    return json + "]";
  }
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
      throw new TypeError("canonical content must contain plain JSON objects");
    // The default sort compares UTF-16 code units, as the canonical order requires.
    let json = "{";
    for (const key of Object.keys(value).sort()) {
      if (json.length > 1) json += ",";
      json += JSON.stringify(key) + ":" + canonicalValue(Reflect.get(value, key), memo);
    }
    return json + "}";
  }
  throw new TypeError(`canonical content cannot contain ${typeof value}`);
}

export function canonicalJson(value: unknown): string {
  return canonicalValue(value);
}

/** Reuse measured immutable entries when encoding their containing pages. */
export function measureCanonicalJson() {
  const memo = new WeakMap<object, Measured>();
  const encoder = new TextEncoder();
  return {
    encode: (value: unknown) => canonicalValue(value, memo),
    measure: (value: object) => {
      let measured = memo.get(value);
      if (!measured) {
        const json = canonicalValue(value, memo);
        memo.set(value, (measured = { json, bytes: encoder.encode(json).length }));
      }
      return measured.bytes;
    },
  };
}

export function contentDigest(value: unknown): ContentDigest {
  return `sha256:${sha256Hex(canonicalJson(value))}`;
}

export function isContentDigest(value: unknown): value is ContentDigest {
  return typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
}
