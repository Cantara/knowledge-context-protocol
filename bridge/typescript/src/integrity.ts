// KCP bridge content-integrity gate (RFC-0018 / RFC-0019)
//
// `kcp render` already verifies a manifest's detached signature, recomputes
// per-unit content_hash digests, and fails closed on `kind: skill` /
// `service` / `executable` units (NEVER_LOAD_KINDS, §4.3a). None of that
// ran in the MCP-serving path: the bridge parsed knowledge.yaml with a bare
// yaml.load and served whatever bytes `unit.path` pointed at, so a
// manifest-relocation or content-swap attack (T9) that `kcp render` catches
// would still reach a connected agent untouched. This module ports the
// minimal subset of render.ts's checks needed to close that gap at serve
// time — not the full tier/origin-pinning model (origin derivation, scope
// domains, corroboration, composition includes), which stays CLI-only.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { computeContentDigest, HASH_ALGORITHMS } from "./validator.js";
import type { KnowledgeUnit } from "./model.js";
import {
  allowlistKeyMatch,
  determineCandidate,
  isQuantumSafeAlgorithm,
  verifyEnvelope,
  type AllowlistEntryLike,
  type UnsupportedCandidateInfo,
} from "./signature.js";

export { computeContentDigest, HASH_ALGORITHMS };

export const DEFAULT_KEYS_PATH = join(homedir(), ".kcp", "trusted-keys.yaml");

/** Governed kinds that `kcp render` never marks load-eligible (§4.3a, §16.3 C4).
 *  No manifest field overrides this — mirrors render.ts's NEVER_LOAD_KINDS exactly. */
export const NEVER_LOAD_KINDS = ["service", "executable", "skill"];

type AllowlistKey = AllowlistEntryLike;

interface Allowlist {
  keys?: AllowlistKey[];
}

export type ManifestTrustStatus =
  | {
      tier: "trusted" | "known";
      keyId?: string;
      /** The determining candidate's algorithm (RFC-0032 §5.4, revised by
       *  RFC-0033 §5.4) — never hardcoded (RFC-0032 §8). */
      algorithm?: string;
      /** That algorithm's registry `quantum_safe` value (RFC-0033 §9),
       *  present whenever `algorithm` is. This bridge implements neither
       *  scopes nor origin pinning (RFC-0033 §6.5 is CLI-only), so there is
       *  no quantum-safe PIN to report here — only whether the signature
       *  that determined this tier happens to be quantum-safe. */
      quantumSafe?: boolean;
      /** Additional-signature candidates whose algorithm this runtime
       *  doesn't implement, recorded rather than silently dropped
       *  (RFC-0032 §6.3). */
      unsupportedAdditional?: UnsupportedCandidateInfo[];
    }
  | { tier: "unsigned" }
  | { tier: "failed"; reason: string };

function loadAllowlist(keysPath: string): Allowlist {
  if (!existsSync(keysPath)) return { keys: [] };
  const doc = yaml.load(readFileSync(keysPath, "utf8"));
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { keys: [] };
  return doc as Allowlist;
}

/**
 * Verify a manifest's detached `<manifest>.sig` against a trusted-keys
 * allowlist (RFC-0018 §4.2 / RFC-0032's revised envelope and registry).
 * Fails closed: a `.sig` file present but invalid, malformed or
 * unparseable is `failed`, never silently ignored and never an unhandled
 * error (RFC-0032 §3.3). An absent `.sig` is `unsigned`, not an error —
 * matches render.ts's no-pinning-info default (origin pinning, which can
 * promote an absent signature to `failed`, is CLI-only and not replicated
 * here).
 */
export function verifyManifestSignature(
  manifestPath: string,
  keysPath: string = DEFAULT_KEYS_PATH
): ManifestTrustStatus {
  const sigPath = `${manifestPath}.sig`;
  if (!existsSync(sigPath)) return { tier: "unsigned" };

  const sigRaw = readFileSync(sigPath);
  const manifestBytes = readFileSync(manifestPath);
  const verification = verifyEnvelope(manifestBytes, sigRaw);

  if (verification.outcome === "malformed" || verification.outcome === "failed") {
    return { tier: "failed", reason: verification.reason };
  }

  const { candidates, unsupported } = verification;
  const allowlist = loadAllowlist(keysPath);
  const hasStanding = (c: (typeof candidates)[number]) =>
    (allowlist.keys ?? []).some((k) => allowlistKeyMatch(k, c));
  // RFC-0033 §5.4: prefer the first candidate with standing that is ALSO
  // quantum-safe over the first with standing that is not — this bridge
  // has no scope pin to enforce (§6.5), but must still agree with
  // `kcp render` and the Python/Java bridges on which candidate a
  // dual-signed manifest is reported under.
  const isQuantumSafe = (c: (typeof candidates)[number]) => isQuantumSafeAlgorithm(c.algorithm);
  const determining = determineCandidate(candidates, hasStanding, isQuantumSafe);
  const quantumSafe = isQuantumSafe(determining);

  return hasStanding(determining)
    ? { tier: "trusted", keyId: determining.key_id, algorithm: determining.algorithm, quantumSafe, unsupportedAdditional: unsupported }
    : { tier: "known", keyId: determining.key_id, algorithm: determining.algorithm, quantumSafe, unsupportedAdditional: unsupported };
}

export type ContentVerification =
  | { status: "verified" }
  | { status: "absent" }
  | { status: "mismatch"; algorithm: string; expected: string; observed: string | undefined };

/**
 * Recompute a unit's declared content_hash against the bytes on disk
 * (RFC-0019 §3.3, C11). A unit with no content_hash is `absent` — not
 * an error, since content_hash remains optional — but `mismatch` must
 * never be treated as servable: it is exactly the manifest-relocation /
 * content-swap signal `kcp render` demotes to a stripped pointer for.
 */
export function verifyUnitContentHash(
  manifestDir: string,
  unit: KnowledgeUnit,
  resolvedPath: string
): ContentVerification {
  const ch = unit.content_hash;
  if (!ch?.algorithm || !ch.value || !HASH_ALGORITHMS.includes(ch.algorithm)) {
    return { status: "absent" };
  }
  const observed = computeContentDigest(resolvedPath, ch.algorithm);
  if (observed !== ch.value.toLowerCase()) {
    return { status: "mismatch", algorithm: ch.algorithm, expected: ch.value, observed };
  }
  return { status: "verified" };
}

/** True for `kind: skill` / `service` / `executable` — never load-eligible (§4.3a). */
export function isNeverLoadKind(kind: string | undefined): boolean {
  return kind !== undefined && NEVER_LOAD_KINDS.includes(kind);
}
