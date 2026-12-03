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
import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { computeContentDigest, HASH_ALGORITHMS } from "./validator.js";
import type { KnowledgeUnit } from "./model.js";

export { computeContentDigest, HASH_ALGORITHMS };

export const DEFAULT_KEYS_PATH = join(homedir(), ".kcp", "trusted-keys.yaml");

/** Governed kinds that `kcp render` never marks load-eligible (§4.3a, §16.3 C4).
 *  No manifest field overrides this — mirrors render.ts's NEVER_LOAD_KINDS exactly. */
export const NEVER_LOAD_KINDS = ["service", "executable", "skill"];

interface AllowlistKey {
  key_id?: string;
  public_key?: string;
}

interface Allowlist {
  keys?: AllowlistKey[];
}

interface DetachedSignature {
  key_id?: string;
  algorithm?: string;
  public_key?: string;
  signature?: string;
}

export type ManifestTrustStatus =
  | { tier: "trusted" | "known"; keyId?: string }
  | { tier: "unsigned" }
  | { tier: "failed"; reason: string };

function loadAllowlist(keysPath: string): Allowlist {
  if (!existsSync(keysPath)) return { keys: [] };
  const doc = yaml.load(readFileSync(keysPath, "utf8"));
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return { keys: [] };
  return doc as Allowlist;
}

function verifyDetachedSig(manifestBytes: Buffer, sig: DetachedSignature): boolean {
  try {
    if (!sig.public_key || !sig.signature) return false;
    const pub = createPublicKey({
      key: Buffer.from(sig.public_key, "base64"),
      format: "der",
      type: "spki",
    });
    return cryptoVerify(null, manifestBytes, pub, Buffer.from(sig.signature, "base64"));
  } catch {
    return false;
  }
}

/**
 * Verify a manifest's detached `<manifest>.sig` against a trusted-keys
 * allowlist (RFC-0018 §4.2 EdDSA profile). Fails closed: a `.sig` file
 * present but invalid or unparseable is `failed`, never silently ignored.
 * An absent `.sig` is `unsigned`, not an error — matches render.ts's
 * no-pinning-info default (origin pinning, which can promote an absent
 * signature to `failed`, is CLI-only and not replicated here).
 */
export function verifyManifestSignature(
  manifestPath: string,
  keysPath: string = DEFAULT_KEYS_PATH
): ManifestTrustStatus {
  const sigPath = `${manifestPath}.sig`;
  if (!existsSync(sigPath)) return { tier: "unsigned" };

  let sig: DetachedSignature;
  try {
    sig = JSON.parse(readFileSync(sigPath, "utf8")) as DetachedSignature;
  } catch {
    return { tier: "failed", reason: "unparseable signature file" };
  }

  const manifestBytes = readFileSync(manifestPath);
  if (!verifyDetachedSig(manifestBytes, sig)) {
    return { tier: "failed", reason: "signature verification failed" };
  }

  const allowlist = loadAllowlist(keysPath);
  const entry = (allowlist.keys ?? []).find(
    (k) => k.key_id === sig.key_id && k.public_key === sig.public_key
  );
  return entry
    ? { tier: "trusted", keyId: sig.key_id }
    : { tier: "known", keyId: sig.key_id };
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
