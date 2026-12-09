// KCP detached signature envelope — RFC-0032 (Signature Envelope and Algorithm
// Registry).
//
// One source for "is this envelope valid", shared between the TypeScript MCP
// bridge (bridge/typescript/src/integrity.ts) and the developer CLI
// (cli/src/render.ts, both its manifest-tiering and RFC-0022 composition call
// sites), which previously each carried their own independent
// `verifyDetachedSig` and disagreed on malformed input (RFC-0032 §1.3).
//
// Three layers (RFC-0032 §4.5 / design review §7.1):
//   1. REGISTRY            — the closed, constant algorithm table (§4).
//   2. verifyCandidate      — pure; looks up a row, checks its exact
//                             encoding, runs its construction (§4.4, §5.2).
//   3. parseEnvelope / verifyEnvelope — strict parsing (§3.3, §6.2) and the
//                             candidate loop (§5.1). Neither function reads
//                             a file: callers (bridge, CLI, CLI's fetch-based
//                             composition resolver) supply the raw bytes,
//                             since not every caller reads from disk.
//
// Track A (this module, PR A3): the registry has exactly one row, EdDSA. No
// post-quantum algorithm, no second construction — see RFC-0032 §13.

import { createPublicKey, verify as cryptoVerify } from "node:crypto";

// --- 1. Algorithm registry (RFC-0032 §4) -----------------------------------

/** One row of the KCP Signature Algorithm Registry. Mirrors the shape of
 *  conformance/registry/signature-algorithms.json exactly (RFC-0032 §4.2);
 *  a dedicated test in each package compares this table against that file. */
export interface RegistryRow {
  name: string;
  quantum_safe: boolean;
  spki_prefix_hex: string;
  public_key_len: number;
  signature_len: number;
  construction: string;
  params: Record<string, unknown>;
}

/**
 * The KCP Signature Algorithm Registry (RFC-0032 §4.3). Kept as a constant
 * table per §4.5 — never loaded from disk or the network at run time. Track A
 * registers exactly one row; a later RFC adds a row, never edits this one.
 */
export const REGISTRY: readonly RegistryRow[] = [
  {
    name: "EdDSA",
    quantum_safe: false,
    spki_prefix_hex: "302a300506032b6570032100",
    public_key_len: 44,
    signature_len: 64,
    construction: "ed25519-pure",
    params: {},
  },
];

type ConstructionFn = (publicKeyDer: Buffer, message: Buffer, signature: Buffer) => boolean;

/** Closed set of verification procedures a registry row may name (RFC-0032 §4.4).
 *  RFC-0033 registers a second row, `ML-DSA-65-Ed25519` / construction
 *  `rfc10073-mldsa-ed25519` (see conformance/registry/signature-algorithms.json),
 *  but this PR (Track B, PR B2) adds no entry for it here: per-language
 *  verification is PRs B3-B5. Until then `isAlgorithmImplemented` below
 *  correctly reports it as not implemented in this runtime, and every
 *  envelope naming it is `unsupported`/`failed` exactly as RFC-0033 §3.5
 *  requires for an optional algorithm no verifier yet has. */
const CONSTRUCTIONS: Record<string, ConstructionFn> = {
  "ed25519-pure": (pk, message, sig) => {
    try {
      const pub = createPublicKey({ key: pk, format: "der", type: "spki" });
      // Belt-and-suspenders: the exact spki_prefix_hex match already done by
      // verifyCandidate before this runs makes this always true in practice,
      // but costs nothing to assert (RFC-0032 §5.2's "never infer the
      // algorithm from the key" is about dispatch, not about re-checking it).
      if (pub.asymmetricKeyType !== "ed25519") return false;
      return cryptoVerify(null, message, pub, sig);
    } catch {
      return false;
    }
  },
};

// --- Capability detection (RFC-0033 §4.5) -----------------------------------
//
// "Implemented in the current runtime" MUST be decided by a known-answer
// self-test, never by a version check or by whether a key merely imports
// (§4.5 gives two Node builds that import an ML-DSA key fine and still get
// verification wrong in opposite ways). A construction registers its
// self-test here, as a function that returns true only if every one of its
// known-answer vectors comes out the way §4.5 requires. A construction with
// no entry (every one today) has nothing further to check beyond "this
// runtime has a CONSTRUCTIONS entry for it at all" — true for `ed25519-pure`
// on every supported Node version, so `EdDSA` needs no self-test to stay
// mandatory-to-implement (RFC-0032 §4.5).
//
// This is deliberately generic, not a per-algorithm hardcoded skip list: a
// later PR (B3) that wires `rfc10073-mldsa-ed25519` into CONSTRUCTIONS and
// registers its self-test here makes `isAlgorithmImplemented` start
// reporting it as implemented without any fixture or caller needing to
// change — the capability-gated serving fixtures this PR adds read exactly
// this function.
const CONSTRUCTION_SELF_TESTS: Record<string, () => boolean> = {};

const capabilityCache = new Map<string, boolean>();

/** True if `algorithm` is a registered name whose construction this runtime
 *  can actually run, per the self-test of RFC-0033 §4.5. Memoized: the
 *  self-test (when one exists) runs at most once per process. */
export function isAlgorithmImplemented(algorithm: string): boolean {
  const cached = capabilityCache.get(algorithm);
  if (cached !== undefined) return cached;

  const row = REGISTRY.find((r) => r.name === algorithm);
  let result: boolean;
  if (!row || !CONSTRUCTIONS[row.construction]) {
    result = false;
  } else {
    const selfTest = CONSTRUCTION_SELF_TESTS[row.construction];
    result = selfTest ? selfTest() : true;
  }
  capabilityCache.set(algorithm, result);
  return result;
}

export type CandidateResult = "verified" | "failed" | "unsupported";

/** A signature candidate — the envelope's top level, or one element of
 *  `additional_signatures` (RFC-0032 §3.2, §6). */
export interface EnvelopeCandidate {
  key_id: string;
  algorithm: string;
  public_key: string;
  signature: string;
}

/**
 * Layer 2 (RFC-0032 §5.1's inner loop body, §5.2): pure, takes an explicit
 * table. Only unit tests ever pass a table other than REGISTRY — see
 * conformance/vectors/signature/dispatch-synthetic-row.json, which this
 * function's own dispatch test (in each package) replays. Verification
 * order per §5.2: look the algorithm up by name (never by key shape), then
 * confirm the registry's exact key/signature encoding, then run the
 * construction. "unsupported" means no row names this algorithm, or the row
 * names a construction this runtime doesn't implement — distinct from
 * "failed" (wrong encoding or a cryptographic verification failure), because
 * the caller treats the two differently for a non-top-level candidate (§5.1).
 */
export function verifyCandidate(
  table: readonly RegistryRow[],
  candidate: EnvelopeCandidate,
  message: Buffer
): CandidateResult {
  const row = table.find((r) => r.name === candidate.algorithm);
  if (!row) return "unsupported";
  const construction = CONSTRUCTIONS[row.construction];
  if (!construction) return "unsupported";

  let pk: Buffer;
  let sig: Buffer;
  try {
    pk = Buffer.from(candidate.public_key, "base64");
    sig = Buffer.from(candidate.signature, "base64");
  } catch {
    return "failed";
  }
  const prefix = Buffer.from(row.spki_prefix_hex, "hex");
  if (pk.length !== row.public_key_len) return "failed";
  if (!pk.subarray(0, prefix.length).equals(prefix)) return "failed";
  if (sig.length !== row.signature_len) return "failed";

  return construction(pk, message, sig) ? "verified" : "failed";
}

// --- 3a. Strict envelope parsing (RFC-0032 §3.3, §6.2) ----------------------

/** A parsed, well-formed envelope (RFC-0032 §3.2). */
export interface ParsedEnvelope extends EnvelopeCandidate {
  additionalSignatures: EnvelopeCandidate[];
}

export type EnvelopeParseResult =
  | { ok: true; envelope: ParsedEnvelope }
  | { ok: false; reason: string };

const MAX_ENVELOPE_BYTES = 65536;

/** RFC 4648 §4 standard alphabet, padded. */
const BASE64_SHAPE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** RFC-0032 §3.3 rule 7: decoding and re-encoding must yield the identical string. */
export function isCanonicalBase64(s: string): boolean {
  if (!BASE64_SHAPE.test(s)) return false;
  return Buffer.from(s, "base64").toString("base64") === s;
}

/** RFC 8259-only UTF-8 validation (Buffer#toString("utf8") silently replaces
 *  invalid sequences with U+FFFD instead of rejecting them, so it cannot be
 *  used for RFC-0032 §3.3 rule 2 on its own). Rejects overlong encodings,
 *  truncated sequences, and surrogate code points. */
function isValidUtf8(buf: Buffer): boolean {
  let i = 0;
  const n = buf.length;
  while (i < n) {
    const b0 = buf[i];
    if (b0 <= 0x7f) {
      i += 1;
      continue;
    }
    let len: number;
    let min: number;
    let cp: number;
    if ((b0 & 0xe0) === 0xc0) {
      len = 2;
      min = 0x80;
      cp = b0 & 0x1f;
    } else if ((b0 & 0xf0) === 0xe0) {
      len = 3;
      min = 0x800;
      cp = b0 & 0x0f;
    } else if ((b0 & 0xf8) === 0xf0) {
      len = 4;
      min = 0x10000;
      cp = b0 & 0x07;
    } else {
      return false;
    }
    if (i + len > n) return false;
    for (let k = 1; k < len; k += 1) {
      const b = buf[i + k];
      if ((b & 0xc0) !== 0x80) return false;
      cp = (cp << 6) | (b & 0x3f);
    }
    if (cp < min || cp > 0x10ffff) return false;
    if (cp >= 0xd800 && cp <= 0xdfff) return false;
    i += len;
  }
  return true;
}

// Minimal RFC 8259 JSON parser. JSON.parse() cannot be used for strict
// parsing because it silently keeps only the last of two members with the
// same name (RFC-0032 §11, Appendix A rows R6-R8) — exactly the thing §3.3
// rule 5 / §6.2 rule 5 must detect. This parser tracks, for every object it
// parses, whether any key repeated at that object's own level (not
// recursively) so callers can apply the rule exactly where RFC-0032 scopes
// it: the envelope's top level, and each `additional_signatures` element —
// never inside the value of some other, ignored top-level member.

class JsonSyntaxError extends Error {}

type JsonAst =
  | { kind: "object"; map: Map<string, JsonAst>; duplicateKey: boolean }
  | { kind: "array"; items: JsonAst[] }
  | { kind: "string"; value: string }
  | { kind: "number" }
  | { kind: "true" }
  | { kind: "false" }
  | { kind: "null" };

function parseJsonText(text: string): JsonAst {
  let i = 0;
  const n = text.length;

  const isWs = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r";
  const skipWs = () => {
    while (i < n && isWs(text[i])) i += 1;
  };
  const fail = (msg: string): never => {
    throw new JsonSyntaxError(msg);
  };

  function parseValue(): JsonAst {
    skipWs();
    if (i >= n) return fail("unexpected end of input");
    const c = text[i];
    if (c === "{") return parseObject();
    if (c === "[") return parseArray();
    if (c === '"') return { kind: "string", value: parseStringLiteral() };
    if (c === "-" || (c >= "0" && c <= "9")) {
      parseNumberLiteral();
      return { kind: "number" };
    }
    if (text.startsWith("true", i)) {
      i += 4;
      return { kind: "true" };
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return { kind: "false" };
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return { kind: "null" };
    }
    return fail(`unexpected character '${c}' at offset ${i}`);
  }

  function parseObject(): JsonAst {
    i += 1; // '{'
    const map = new Map<string, JsonAst>();
    let duplicateKey = false;
    skipWs();
    if (text[i] === "}") {
      i += 1;
      return { kind: "object", map, duplicateKey };
    }
    for (;;) {
      skipWs();
      if (text[i] !== '"') return fail("expected a string key");
      const key = parseStringLiteral();
      skipWs();
      if (text[i] !== ":") return fail("expected ':' after object key");
      i += 1;
      const value = parseValue();
      if (map.has(key)) duplicateKey = true;
      map.set(key, value); // last occurrence wins — matches JSON.parse's own default
      skipWs();
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === "}") {
        i += 1;
        break;
      }
      return fail("expected ',' or '}' in object");
    }
    return { kind: "object", map, duplicateKey };
  }

  function parseArray(): JsonAst {
    i += 1; // '['
    const items: JsonAst[] = [];
    skipWs();
    if (text[i] === "]") {
      i += 1;
      return { kind: "array", items };
    }
    for (;;) {
      items.push(parseValue());
      skipWs();
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === "]") {
        i += 1;
        break;
      }
      return fail("expected ',' or ']' in array");
    }
    return { kind: "array", items };
  }

  function parseStringLiteral(): string {
    i += 1; // opening '"'
    let out = "";
    for (;;) {
      if (i >= n) return fail("unterminated string");
      const c = text[i];
      const code = text.charCodeAt(i);
      if (c === '"') {
        i += 1;
        break;
      }
      if (c === "\\") {
        i += 1;
        if (i >= n) return fail("unterminated escape sequence");
        const e = text[i];
        if (e === '"') {
          out += '"';
          i += 1;
        } else if (e === "\\") {
          out += "\\";
          i += 1;
        } else if (e === "/") {
          out += "/";
          i += 1;
        } else if (e === "b") {
          out += "\b";
          i += 1;
        } else if (e === "f") {
          out += "\f";
          i += 1;
        } else if (e === "n") {
          out += "\n";
          i += 1;
        } else if (e === "r") {
          out += "\r";
          i += 1;
        } else if (e === "t") {
          out += "\t";
          i += 1;
        } else if (e === "u") {
          const hex = text.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return fail("invalid \\u escape");
          out += String.fromCharCode(parseInt(hex, 16));
          i += 5;
        } else {
          return fail(`invalid escape '\\${e}'`);
        }
      } else if (code < 0x20) {
        return fail("unescaped control character in string");
      } else {
        out += c;
        i += 1;
      }
    }
    return out;
  }

  function parseNumberLiteral(): void {
    const start = i;
    if (text[i] === "-") i += 1;
    if (text[i] === "0") {
      i += 1;
    } else if (text[i] >= "1" && text[i] <= "9") {
      i += 1;
      while (text[i] >= "0" && text[i] <= "9") i += 1;
    } else {
      return fail("invalid number");
    }
    if (text[i] === ".") {
      i += 1;
      if (!(text[i] >= "0" && text[i] <= "9")) return fail("invalid number");
      while (text[i] >= "0" && text[i] <= "9") i += 1;
    }
    if (text[i] === "e" || text[i] === "E") {
      i += 1;
      if (text[i] === "+" || text[i] === "-") i += 1;
      if (!(text[i] >= "0" && text[i] <= "9")) return fail("invalid number");
      while (text[i] >= "0" && text[i] <= "9") i += 1;
    }
    if (i === start) return fail("invalid number");
  }

  const value = parseValue();
  skipWs();
  if (i !== n) return fail("content after the JSON value");
  return value;
}

const ADDITIONAL_SIGNATURE_MEMBERS = ["key_id", "algorithm", "public_key", "signature"] as const;

/**
 * Strict envelope parsing (RFC-0032 §3.3, §6.2). Never throws — a `.sig` that
 * is present but cannot be used always yields `{ ok: false }` ("malformed" /
 * tier `failed` in the caller), never an unhandled error (§3.3, closing the
 * uncaught-TypeError-on-`null`-`.sig` defect of RFC-0032 §1.3/§9.2).
 */
export function parseEnvelope(raw: Buffer): EnvelopeParseResult {
  const fail = (reason: string): EnvelopeParseResult => ({ ok: false, reason });

  if (raw.length > MAX_ENVELOPE_BYTES) {
    return fail(`envelope is larger than ${MAX_ENVELOPE_BYTES} bytes (RFC-0032 §3.3 rule 1)`);
  }
  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    return fail("envelope starts with a UTF-8 byte order mark (RFC-0032 §3.3 rule 2)");
  }
  if (!isValidUtf8(raw)) {
    return fail("envelope is not valid UTF-8 (RFC-0032 §3.3 rule 2)");
  }

  const text = raw.toString("utf8");
  let top: JsonAst;
  try {
    top = parseJsonText(text);
  } catch {
    return fail(
      "envelope is not exactly one well-formed JSON value — not JSON, YAML-only syntax, " +
        "an empty file, or content after the value (RFC-0032 §3.3 rule 3)"
    );
  }

  if (top.kind !== "object") {
    return fail("envelope JSON value is not an object (RFC-0032 §3.3 rule 4)");
  }
  if (top.duplicateKey) {
    return fail("envelope object has a repeated member name (RFC-0032 §3.3 rule 5)");
  }

  const requiredString = (name: string): string | null => {
    const v = top.map.get(name);
    if (!v || v.kind !== "string") return null;
    return v.value;
  };

  const key_id = requiredString("key_id");
  if (key_id === null || key_id === "") {
    return fail("envelope 'key_id' is absent, not a string, or empty (RFC-0032 §3.3 rule 6)");
  }
  const algorithm = requiredString("algorithm");
  if (algorithm === null) {
    return fail("envelope 'algorithm' is absent or not a string (RFC-0032 §3.3 rule 6)");
  }
  const public_key = requiredString("public_key");
  if (public_key === null) {
    return fail("envelope 'public_key' is absent or not a string (RFC-0032 §3.3 rule 6)");
  }
  const signature = requiredString("signature");
  if (signature === null) {
    return fail("envelope 'signature' is absent or not a string (RFC-0032 §3.3 rule 6)");
  }
  if (!isCanonicalBase64(public_key) || !isCanonicalBase64(signature)) {
    return fail("envelope 'public_key' or 'signature' is not canonical base64 (RFC-0032 §3.3 rule 7)");
  }

  const additionalSignatures: EnvelopeCandidate[] = [];
  const additionalAst = top.map.get("additional_signatures");
  // RFC-0032 §6.2, final sentence: "An empty array is permitted and is the
  // same as an absent member." That applies before any of rules 1-5 —
  // including rule 1's top-level-algorithm check — so an empty array must
  // be treated as absent rather than evaluated against those rules.
  const additionalIsEmptyArray =
    additionalAst !== undefined &&
    additionalAst.kind === "array" &&
    additionalAst.items.length === 0;
  if (additionalAst !== undefined && !additionalIsEmptyArray) {
    if (algorithm !== "EdDSA") {
      return fail(
        "additional_signatures is present but the top-level algorithm is not EdDSA (RFC-0032 §6.2 rule 1)"
      );
    }
    if (additionalAst.kind !== "array" || additionalAst.items.length > 4) {
      return fail(
        "additional_signatures is not an array, or has more than 4 elements (RFC-0032 §6.2 rule 2)"
      );
    }
    const allowed = new Set<string>(ADDITIONAL_SIGNATURE_MEMBERS);
    for (const item of additionalAst.items) {
      if (item.kind !== "object") {
        return fail("additional_signatures element is not a JSON object (RFC-0032 §6.2 rule 3)");
      }
      const keys = [...item.map.keys()];
      const hasDisallowed = keys.some((k) => !allowed.has(k));
      const missingRequired = ADDITIONAL_SIGNATURE_MEMBERS.some((k) => !item.map.has(k));
      if (hasDisallowed || missingRequired) {
        return fail(
          "additional_signatures element has a member other than the four allowed, or lacks one " +
            "of them — in particular, an element MUST NOT itself contain additional_signatures " +
            "(no nesting) (RFC-0032 §6.2 rule 4)"
        );
      }
      const entry: Partial<EnvelopeCandidate> = {};
      let nonString = false;
      for (const k of ADDITIONAL_SIGNATURE_MEMBERS) {
        const v = item.map.get(k)!;
        if (v.kind !== "string") {
          nonString = true;
          break;
        }
        entry[k] = v.value;
      }
      if (nonString) {
        return fail("additional_signatures element has a non-string member (RFC-0032 §6.2 rule 4)");
      }
      if (item.duplicateKey) {
        return fail("additional_signatures element has a repeated member name (RFC-0032 §6.2 rule 5)");
      }
      if (entry.key_id === "") {
        return fail("additional_signatures element has an empty key_id (RFC-0032 §6.2 rule 5)");
      }
      if (!isCanonicalBase64(entry.public_key!) || !isCanonicalBase64(entry.signature!)) {
        return fail(
          "additional_signatures element's public_key or signature is not canonical base64 (RFC-0032 §6.2 rule 5)"
        );
      }
      additionalSignatures.push(entry as EnvelopeCandidate);
    }
  }

  return { ok: true, envelope: { key_id, algorithm, public_key, signature, additionalSignatures } };
}

// --- 3b. Verification procedure (RFC-0032 §5.1) -----------------------------

export interface VerifiedCandidateInfo {
  key_id: string;
  algorithm: string;
  public_key: string;
  /** True for the envelope's top-level signature, false for one drawn from
   *  `additional_signatures`. Candidates are always in envelope order, top
   *  level first (RFC-0032 §5.4). */
  isTop: boolean;
}

export interface UnsupportedCandidateInfo {
  key_id: string;
  algorithm: string;
}

export type VerifyEnvelopeResult =
  | { outcome: "malformed"; reason: string }
  | { outcome: "failed"; reason: string }
  | {
      outcome: "verified";
      /** Every candidate that cryptographically verified, top level first. */
      candidates: VerifiedCandidateInfo[];
      /** Candidates (always from additional_signatures — RFC-0032 §5.1: "the
       *  top level is never skipped") whose algorithm this runtime does not
       *  implement. Recorded, never silently dropped (RFC-0032 §6.3). */
      unsupported: UnsupportedCandidateInfo[];
    };

/**
 * RFC-0032 §5.1's verify() procedure, minus the caller-specific parts
 * (origin pinning and scope, which only the renderer implements — RFC-0018
 * §4.1 — and allowlist standing itself, §5.3, which depends on a consumer's
 * own allowlist shape). This function answers only "is the envelope
 * well-formed, and which candidates verify" — callers combine that with
 * `allowlistKeyMatch` and their own tiering rules.
 *
 * Does not read `sigPath` itself — the CLI's RFC-0022 composition resolver
 * fetches an included source's `.sig` over HTTP(S) as well as from disk, so
 * only the caller knows how to obtain the bytes.
 */
export function verifyEnvelope(manifestBytes: Buffer, sigRaw: Buffer): VerifyEnvelopeResult {
  const parsed = parseEnvelope(sigRaw);
  if (!parsed.ok) return { outcome: "malformed", reason: parsed.reason };

  const { envelope } = parsed;
  const all: EnvelopeCandidate[] = [
    { key_id: envelope.key_id, algorithm: envelope.algorithm, public_key: envelope.public_key, signature: envelope.signature },
    ...envelope.additionalSignatures,
  ];

  const candidates: VerifiedCandidateInfo[] = [];
  const unsupported: UnsupportedCandidateInfo[] = [];

  for (let idx = 0; idx < all.length; idx += 1) {
    const c = all[idx];
    const isTop = idx === 0;
    const result = verifyCandidate(REGISTRY, c, manifestBytes);
    if (result === "unsupported") {
      // §5.1: "the top level is never skipped" — an unregistered or
      // unimplemented algorithm at the top level is `failed`, not recorded
      // as an unsupported candidate (that status only ever applies to an
      // additional candidate, which this loop can legitimately skip).
      if (isTop) {
        return {
          outcome: "failed",
          reason: `unsupported signature algorithm '${c.algorithm}'; not implemented by this runtime's REGISTRY (RFC-0032 §4, RFC-0033 §3.5)`,
        };
      }
      unsupported.push({ key_id: c.key_id, algorithm: c.algorithm });
      continue;
    }
    if (result === "failed") {
      return {
        outcome: "failed",
        reason: isTop
          ? "signature verification failed"
          : `signature verification failed for additional candidate '${c.key_id}'`,
      };
    }
    candidates.push({ key_id: c.key_id, algorithm: c.algorithm, public_key: c.public_key, isTop });
  }

  return { outcome: "verified", candidates, unsupported };
}

// --- Allowlist binding (RFC-0032 §5.3) --------------------------------------

/** The fields of an allowlist entry this module cares about — a subset of
 *  each caller's own (richer) allowlist-entry type. */
export interface AllowlistEntryLike {
  key_id?: string;
  algorithm?: string;
  public_key?: string;
}

/** True if `name` is a row of REGISTRY. */
export function isRegisteredAlgorithm(name: string): boolean {
  return REGISTRY.some((r) => r.name === name);
}

/**
 * RFC-0032 §5.3: a verified candidate has allowlist standing only when
 * `key_id`, `algorithm` and `public_key` all equal one allowlist entry —
 * the three fields are one unit, replacing the `key_id` + `public_key` join
 * every implementation used before this RFC (the gap RFC-0032 T12 names).
 * An entry without `algorithm` is read as an `EdDSA` entry. An entry whose
 * `algorithm` is present and not a registered name matches nothing (the
 * verifier SHOULD warn about it — left to the caller, which has the
 * allowlist-loading context to report a warning meaningfully).
 */
export function allowlistKeyMatch(
  entry: AllowlistEntryLike,
  candidate: { key_id: string; algorithm: string; public_key: string }
): boolean {
  if (!entry.key_id || !entry.public_key) return false;
  if (entry.key_id !== candidate.key_id) return false;
  if (entry.public_key !== candidate.public_key) return false;
  const entryAlgorithm = entry.algorithm ?? "EdDSA";
  if (!isRegisteredAlgorithm(entryAlgorithm)) return false;
  return entryAlgorithm === candidate.algorithm;
}

/**
 * RFC-0032 §5.4: "the candidate that determines the tier" is the first
 * candidate, in envelope order with the top level first, that has standing;
 * if none has, it is the top-level candidate. `candidatesTopFirst` must be
 * non-empty (true whenever `verifyEnvelope` returned `outcome: "verified"`).
 */
export function determineCandidate<T>(
  candidatesTopFirst: readonly T[],
  hasStanding: (c: T) => boolean
): T {
  for (const c of candidatesTopFirst) {
    if (hasStanding(c)) return c;
  }
  return candidatesTopFirst[0];
}
