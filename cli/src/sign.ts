// kcp sign — producer-side signing (RFC-0018 §4.2 detached EdDSA profile;
// RFC-0033 §4.6/§5.1 detached ML-DSA-65-Ed25519 hybrid profile)
// with per-unit content-hash refresh (RFC-0019 §3.1).
//
// Writes the same detached envelope `kcp render` verifies:
// { key_id, algorithm: "EdDSA" | "ML-DSA-65-Ed25519", public_key: <base64
//   DER SPKI>, signature: <base64> } over the exact manifest bytes.
// Which algorithm is produced is decided by the SHAPE of `--key`'s file,
// never a separate flag: a PEM Ed25519 key signs `EdDSA` exactly as before
// PR B6, and a hybrid key file (`kcp keygen --algorithm ML-DSA-65-Ed25519`,
// see keygen.ts) signs `ML-DSA-65-Ed25519`. That mirrors how the algorithm
// was already "chosen" before this file supported more than one: by what
// key you hand `--key`.
//
// --update-hashes recomputes every declared content_hash.value before
// signing, so the signature covers the digests of the content as it is
// now. The manifest is edited via a CST round-trip that preserves
// comments and formatting; only changed values are rewritten.
//
// Note: the repo's CI workflow (sign-manifests.yml) writes raw-base64
// signatures, a different detached profile predating this command.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createPrivateKey, createPublicKey, sign as cryptoSign, type KeyObject } from "node:crypto";
import { dirname, resolve } from "node:path";
import { isMap, isSeq, parseDocument } from "yaml";
import { computeContentDigest, HASH_ALGORITHMS } from "./render.js";
import { encodeHybridPublicKey, isAlgorithmImplemented, REGISTRY, signRfc10073MldsaEd25519 } from "./signature.js";

const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;

export interface SignOptions {
  manifestPath: string;
  /** Path to an Ed25519 private key, PEM (PKCS#8). */
  keyPath: string;
  /** Allowlist join key (RFC-0018 §9 key_id). */
  keyId: string;
  /** Recompute declared content_hash values before signing (RFC-0019 §3.1). */
  updateHashes?: boolean;
  /** Signature output path. Default: `<manifest>.sig`. */
  out?: string;
}

export interface SignResult {
  sigPath: string;
  keyId: string;
  publicKey: string; // base64 DER SPKI, ready for an allowlist entry
  /** Unit ids whose content_hash.value was refreshed. */
  updatedUnits: string[];
}

/**
 * Refresh every declared content_hash.value in place, preserving the
 * manifest's comments and formatting. Returns the updated unit ids.
 * Throws on malformed declarations — a producer must fix those, not
 * sign over them.
 */
export function refreshContentHashes(manifestPath: string): string[] {
  const text = readFileSync(manifestPath, "utf8");
  const doc = parseDocument(text);
  const units = doc.get("units");
  if (!isSeq(units)) return [];
  const manifestDir = dirname(resolve(manifestPath));
  const updated: string[] = [];
  units.items.forEach((unit, i) => {
    if (!isMap(unit) || !unit.has("content_hash")) return;
    const id = String(unit.get("id") ?? `units[${i}]`);
    const ch = unit.get("content_hash");
    if (!isMap(ch)) {
      throw new Error(`unit '${id}': content_hash must be a map with algorithm and value`);
    }
    const algorithm = String(ch.get("algorithm") ?? "");
    if (!HASH_ALGORITHMS.includes(algorithm)) {
      throw new Error(
        `unit '${id}': content_hash.algorithm '${algorithm}' is not one of ${HASH_ALGORITHMS.join(", ")}`
      );
    }
    const unitPath = unit.get("path");
    if (typeof unitPath !== "string" || unitPath.length === 0) {
      throw new Error(`unit '${id}': content_hash declared but the unit has no path`);
    }
    const digest = computeContentDigest(resolve(manifestDir, unitPath), algorithm);
    if (digest === undefined) {
      throw new Error(`unit '${id}': cannot hash '${unitPath}' (missing or unreadable)`);
    }
    if (ch.get("value") !== digest) {
      ch.set("value", digest);
      updated.push(id);
    }
  });
  if (updated.length > 0) writeFileSync(manifestPath, doc.toString());
  return updated;
}

/** The shape `keygen.ts` writes for `--algorithm ML-DSA-65-Ed25519` (there
 *  is no standard composite PKCS#8 private key, so this repository defines
 *  its own container — see keygen.ts's header comment). */
interface HybridKeyFile {
  algorithm: "ML-DSA-65-Ed25519";
  mldsa_private_key: string;
  ed25519_private_key: string;
}

function isHybridKeyFile(value: unknown): value is HybridKeyFile {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>).algorithm === "ML-DSA-65-Ed25519" &&
    typeof (value as Record<string, unknown>).mldsa_private_key === "string" &&
    typeof (value as Record<string, unknown>).ed25519_private_key === "string"
  );
}

/**
 * `--key`'s file decides the algorithm: a PEM Ed25519 key (unchanged since
 * before PR B6) is not valid JSON and this returns `undefined`, falling
 * through to the existing EdDSA path below untouched; a `keygen.ts` hybrid
 * key file IS valid JSON with this shape, and is detected here by content,
 * exactly as the EdDSA path has always detected its own key by content
 * (`asymmetricKeyType !== "ed25519"`) rather than by a separate flag.
 */
function tryReadHybridKeyFile(raw: string): HybridKeyFile | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return isHybridKeyFile(parsed) ? parsed : undefined;
}

function signHybrid(
  options: SignOptions,
  hybridKeyFile: HybridKeyFile,
  updatedUnits: string[]
): SignResult {
  const row = REGISTRY.find((r) => r.name === "ML-DSA-65-Ed25519");
  if (!row) throw new Error("registry has no 'ML-DSA-65-Ed25519' row"); // defensive

  // Validate the Ed25519 component's shape FIRST, unconditionally, on every
  // runtime: Ed25519 is supported everywhere this CLI runs, so parsing it
  // is never runtime-dependent, and a malformed Ed25519 component is always
  // a genuine mistake in the key file.
  let ed25519PrivateKey: KeyObject;
  try {
    ed25519PrivateKey = createPrivateKey({
      key: Buffer.from(hybridKeyFile.ed25519_private_key, "base64"),
      format: "der",
      type: "pkcs8",
    });
  } catch (err) {
    throw new Error(
      `hybrid key file is malformed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (ed25519PrivateKey.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `hybrid key file is malformed: expected an ed25519 component, got '${ed25519PrivateKey.asymmetricKeyType}'`
    );
  }

  // Only now ask whether THIS runtime can use ML-DSA-65 at all. Parsing the
  // ML-DSA component is itself the runtime-dependent operation (Node <24.8
  // either doesn't recognize the OID, or recognizes it inconsistently) — so
  // checking capability before attempting that parse keeps a well-formed
  // key on an old runtime from being misdiagnosed as a malformed file. A
  // user on Node 20/22 with a perfectly good hybrid key gets the actionable
  // "upgrade Node" message, not a false "your key file is corrupt" one.
  if (!isAlgorithmImplemented("ML-DSA-65-Ed25519")) {
    throw new Error(
      `cannot sign with ML-DSA-65-Ed25519: this Node runtime (${process.version}) does not implement it ` +
        `correctly (RFC-0033 §4.5's self-test failed); RFC-0033 §12.1 requires Node >=24.8.`
    );
  }

  // The runtime supports ML-DSA-65, so it's now safe to attribute any parse
  // failure on this component to the key file itself, not to the runtime.
  let mldsaPrivateKey: KeyObject;
  try {
    mldsaPrivateKey = createPrivateKey({
      key: Buffer.from(hybridKeyFile.mldsa_private_key, "base64"),
      format: "der",
      type: "pkcs8",
    });
  } catch (err) {
    throw new Error(
      `hybrid key file is malformed: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (mldsaPrivateKey.asymmetricKeyType !== "ml-dsa-65") {
    throw new Error(
      `hybrid key file is malformed: expected an ml-dsa-65 component, got '${mldsaPrivateKey.asymmetricKeyType}'`
    );
  }

  const manifestBytes = readFileSync(options.manifestPath);
  const publicKeyDer = encodeHybridPublicKey(
    row,
    createPublicKey(mldsaPrivateKey),
    createPublicKey(ed25519PrivateKey)
  );
  const signatureBytes = signRfc10073MldsaEd25519(row, mldsaPrivateKey, ed25519PrivateKey, manifestBytes);

  const spki = publicKeyDer.toString("base64");
  const signature = signatureBytes.toString("base64");

  const sigPath = options.out ?? options.manifestPath + ".sig";
  writeFileSync(
    sigPath,
    JSON.stringify(
      { key_id: options.keyId, algorithm: row.name, public_key: spki, signature },
      null,
      2
    ) + "\n"
  );
  return { sigPath, keyId: options.keyId, publicKey: spki, updatedUnits };
}

export function signManifestFile(options: SignOptions): SignResult {
  const updatedUnits = options.updateHashes
    ? refreshContentHashes(options.manifestPath)
    : [];

  const keyFileRaw = readFileSync(options.keyPath, "utf8");
  const hybridKeyFile = tryReadHybridKeyFile(keyFileRaw);
  if (hybridKeyFile) {
    return signHybrid(options, hybridKeyFile, updatedUnits);
  }

  const key = createPrivateKey(readFileSync(options.keyPath));
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `signing key is ${key.asymmetricKeyType}; the mandatory-to-implement algorithm is Ed25519 (RFC-0018 §4.2)`
    );
  }
  const manifestBytes = readFileSync(options.manifestPath);
  const spki = createPublicKey(key)
    .export({ type: "spki", format: "der" })
    .toString("base64");
  const signature = cryptoSign(null, manifestBytes, key).toString("base64");

  const sigPath = options.out ?? options.manifestPath + ".sig";
  writeFileSync(
    sigPath,
    JSON.stringify(
      { key_id: options.keyId, algorithm: "EdDSA", public_key: spki, signature },
      null,
      2
    ) + "\n"
  );
  return { sigPath, keyId: options.keyId, publicKey: spki, updatedUnits };
}

export function runSign(options: SignOptions): void {
  if (!existsSync(options.manifestPath)) {
    process.stderr.write(red(`Error: manifest not found: ${options.manifestPath}\n`));
    process.exit(1);
  }
  let result: SignResult;
  try {
    result = signManifestFile(options);
  } catch (err) {
    process.stderr.write(red(`Error: ${err instanceof Error ? err.message : String(err)}\n`));
    process.exit(1);
  }
  for (const id of result.updatedUnits) {
    process.stdout.write(`${dim("↻")} content_hash refreshed: ${id}\n`);
  }
  process.stdout.write(`${green(`✓ signed`)} ${dim(`→ ${result.sigPath} (key_id: ${result.keyId})`)}\n`);
  process.stdout.write(
    dim(`  allowlist public_key: ${result.publicKey}\n`)
  );
}
