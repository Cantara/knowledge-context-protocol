// kcp sign — producer-side signing (RFC-0018 §4.2 detached EdDSA profile;
// RFC-0033 §4.6/§5.1 detached ML-DSA-65-Ed25519 hybrid profile;
// RFC-0033 §5.2 dual composition, PR B6b)
// with per-unit content-hash refresh (RFC-0019 §3.1).
//
// Single-signature envelope (unchanged since before PR B6b):
// { key_id, algorithm: "EdDSA" | "ML-DSA-65-Ed25519", public_key: <base64
//   DER SPKI>, signature: <base64> } over the exact manifest bytes. Which
// algorithm is produced is decided by the SHAPE of `--key`'s file, never a
// separate flag: a PEM Ed25519 key signs `EdDSA` exactly as before PR B6,
// and a hybrid key file (`kcp keygen --algorithm ML-DSA-65-Ed25519`, see
// keygen.ts) signs `ML-DSA-65-Ed25519`. That mirrors how the algorithm was
// already "chosen" before this file supported more than one: by what key
// you hand `--key`.
//
// Dual envelope (RFC-0033 §5.2, PR B6b): `--additional-key`/
// `--additional-key-id` add a second, independent signature over the same
// manifest bytes in the envelope's `additional_signatures` container
// (RFC-0032 §6). This closes the gap PR B6 left open (its own report:
// "Scope kept to RFC-0033 section 5.1 (hybrid-only envelope), not section
// 5.2 dual"). The shape chosen extends the existing single-key flag pair
// (`--key`/`--key-id`) with a second pair, rather than inventing a merge
// step: it is the one-command migration flow RFC-0033 §10.2 step 2-3
// describes ("signs dual ... publishes the hybrid public key" while
// keeping every existing `EdDSA`-only consumer working). Per RFC-0032
// §6.2 rule 1, `additional_signatures` is only valid when the top-level
// `algorithm` is `EdDSA` — so `--key` MUST be an Ed25519 key when
// `--additional-key` is given, and (the only composition this repository's
// signer builds today, matching RFC-0033 §5.2's own example exactly)
// `--additional-key` MUST be a hybrid key file. RFC-0033 §5.3's key
// independence rule ("MUST refuse to produce a dual envelope in which the
// hybrid key's Ed25519 component equals the top-level EdDSA key") is
// checked before anything is signed.
//
// Both halves of a dual envelope are produced by calling this module's own
// single-signature signing code (`signRfc10073MldsaEd25519` for the hybrid
// half) — never a second, independent implementation of either signing
// procedure.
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
  /** Path to the top-level signing key: an Ed25519 private key (PEM,
   *  PKCS#8), or a `kcp keygen` hybrid key file. */
  keyPath: string;
  /** Allowlist join key (RFC-0018 §9 key_id) for the top-level signature. */
  keyId: string;
  /** Recompute declared content_hash values before signing (RFC-0019 §3.1). */
  updateHashes?: boolean;
  /** Signature output path. Default: `<manifest>.sig`. */
  out?: string;
  /** RFC-0033 §5.2 dual composition: path to a second, independent signing
   *  key whose signature is added to the envelope's `additional_signatures`
   *  array. Must be a `kcp keygen --algorithm ML-DSA-65-Ed25519` hybrid key
   *  file — the only composition this signer builds (RFC-0032 §6.2 rule 1
   *  also requires `keyPath` to resolve to a plain Ed25519 key in this
   *  case). Requires `additionalKeyId`. */
  additionalKeyPath?: string;
  /** Allowlist join key for the additional signature. Required together
   *  with `additionalKeyPath`. */
  additionalKeyId?: string;
}

export interface SignResult {
  sigPath: string;
  keyId: string;
  publicKey: string; // base64 DER SPKI, ready for an allowlist entry
  /** Unit ids whose content_hash.value was refreshed. */
  updatedUnits: string[];
  /** Present only for a dual envelope (RFC-0033 §5.2): the additional
   *  (hybrid) signature's key_id and public key, also ready for an
   *  allowlist entry. */
  additional?: { keyId: string; publicKey: string };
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

/** A fully-formed candidate signature over the manifest bytes — the shape
 *  written at the envelope's top level, and (for a dual envelope) the
 *  shape of its sole `additional_signatures` element (RFC-0032 §3.2, §6.2). */
interface SignedCandidate {
  key_id: string;
  algorithm: string;
  public_key: string; // base64 DER SPKI
  signature: string; // base64
}

/** A loaded, validated Ed25519 signing key (PKCS#8 PEM, RFC-0018 §4.2). */
interface EdDSAKeyMaterial {
  privateKey: KeyObject;
  publicKeySpki: Buffer;
}

function loadEdDSAKey(keyPath: string): EdDSAKeyMaterial {
  const privateKey = createPrivateKey(readFileSync(keyPath));
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error(
      `signing key is ${privateKey.asymmetricKeyType}; the mandatory-to-implement algorithm is Ed25519 (RFC-0018 §4.2)`
    );
  }
  const publicKeySpki = createPublicKey(privateKey).export({ type: "spki", format: "der" }) as Buffer;
  return { privateKey, publicKeySpki };
}

function signEdDSACandidate(manifestBytes: Buffer, key: EdDSAKeyMaterial, keyId: string): SignedCandidate {
  const signature = cryptoSign(null, manifestBytes, key.privateKey).toString("base64");
  return { key_id: keyId, algorithm: "EdDSA", public_key: key.publicKeySpki.toString("base64"), signature };
}

/** A loaded, validated ML-DSA-65-Ed25519 hybrid signing key (RFC-0033 §3/§4.6). */
interface HybridKeyMaterial {
  mldsaPrivateKey: KeyObject;
  ed25519PrivateKey: KeyObject;
  publicKeyDer: Buffer; // composite SPKI (RFC-0033 §3.3)
}

/**
 * Validates and loads a hybrid key file's two components (RFC-0033 §3/§4.6).
 * Shared by the single-signature hybrid path and the dual-composition path
 * so both go through exactly one implementation of "what makes a hybrid key
 * file usable" (component parsing, runtime capability, the self-test of
 * §4.5).
 */
function loadHybridKey(hybridKeyFile: HybridKeyFile): HybridKeyMaterial {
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

  const publicKeyDer = encodeHybridPublicKey(
    row,
    createPublicKey(mldsaPrivateKey),
    createPublicKey(ed25519PrivateKey)
  );
  return { mldsaPrivateKey, ed25519PrivateKey, publicKeyDer };
}

function signHybridCandidate(manifestBytes: Buffer, key: HybridKeyMaterial, keyId: string): SignedCandidate {
  const row = REGISTRY.find((r) => r.name === "ML-DSA-65-Ed25519");
  if (!row) throw new Error("registry has no 'ML-DSA-65-Ed25519' row"); // defensive
  const signatureBytes = signRfc10073MldsaEd25519(row, key.mldsaPrivateKey, key.ed25519PrivateKey, manifestBytes);
  return {
    key_id: keyId,
    algorithm: row.name,
    public_key: key.publicKeyDer.toString("base64"),
    signature: signatureBytes.toString("base64"),
  };
}

/** RFC 8410 SubjectPublicKeyInfo for an Ed25519 key always ends with the
 *  raw 32-byte public key, whatever fixed prefix precedes it — so the last
 *  32 bytes are enough to compare two Ed25519 public keys for equality,
 *  without this module depending on shared/src/signature.ts's internal
 *  (unexported) SPKI-prefix constants. */
function ed25519RawPublicKey(spki: Buffer): Buffer {
  return spki.subarray(spki.length - 32);
}

/**
 * RFC-0033 §5.3 (key independence): "A signer MUST refuse to produce a dual
 * envelope in which the hybrid key's Ed25519 component equals the
 * top-level EdDSA key." Compares the two keys' raw 32-byte Ed25519 public
 * key material, independent of how each is encoded (standalone SPKI for
 * the top-level key, embedded in the composite SPKI for the hybrid key).
 */
function assertKeyIndependence(topKey: EdDSAKeyMaterial, hybridKey: HybridKeyMaterial): void {
  const topRaw = ed25519RawPublicKey(topKey.publicKeySpki);
  const hybridEdRaw = ed25519RawPublicKey(
    createPublicKey(hybridKey.ed25519PrivateKey).export({ type: "spki", format: "der" }) as Buffer
  );
  if (topRaw.equals(hybridEdRaw)) {
    throw new Error(
      "cannot produce a dual signature: the --additional-key hybrid key's Ed25519 component is the " +
        "same key as the --key top-level EdDSA key. RFC-0033 §5.3 requires them to be independent " +
        "(RFC 10073 §9.3: reuse 'fundamentally undermines the security of the hybrid scheme'). " +
        "Generate an independent hybrid key with `kcp keygen --algorithm ML-DSA-65-Ed25519`."
    );
  }
}

/**
 * RFC-0033 §5.2 dual composition: a top-level `EdDSA` signature plus one
 * hybrid signature in `additional_signatures`. Per RFC-0032 §6.2 rule 1,
 * `additional_signatures` requires the top-level `algorithm` to be `EdDSA`
 * — so `options.keyPath` must resolve to a plain Ed25519 key, never a
 * hybrid key file, and the only composition this signer builds is the one
 * RFC-0033 §5.2 itself gives as the migration form: `--additional-key`
 * must be a hybrid key file.
 */
function signDual(
  options: SignOptions,
  manifestBytes: Buffer,
  topKeyFileRaw: string,
  updatedUnits: string[]
): SignResult {
  if (!options.additionalKeyPath) {
    throw new Error("--additional-key-id requires --additional-key");
  }
  if (tryReadHybridKeyFile(topKeyFileRaw)) {
    throw new Error(
      "cannot add --additional-key on top of a hybrid --key: additional_signatures requires the " +
        "top-level algorithm to be EdDSA (RFC-0032 §6.2 rule 1). Pass an Ed25519 PEM key to --key, " +
        "and the hybrid key to --additional-key, for the RFC-0033 §5.2 dual-composition flow."
    );
  }
  if (!options.additionalKeyId) {
    throw new Error("--additional-key requires --additional-key-id");
  }

  const additionalKeyFileRaw = readFileSync(options.additionalKeyPath!, "utf8");
  const additionalHybridFile = tryReadHybridKeyFile(additionalKeyFileRaw);
  if (!additionalHybridFile) {
    throw new Error(
      "--additional-key must be a hybrid key file produced by `kcp keygen --algorithm " +
        "ML-DSA-65-Ed25519`: the dual-composition flow this signer builds (RFC-0033 §5.2) is always " +
        "an EdDSA top-level signature plus one ML-DSA-65-Ed25519 additional signature."
    );
  }

  const topKey = loadEdDSAKey(options.keyPath);
  const hybridKey = loadHybridKey(additionalHybridFile);
  assertKeyIndependence(topKey, hybridKey);

  const topCandidate = signEdDSACandidate(manifestBytes, topKey, options.keyId);
  const additionalCandidate = signHybridCandidate(manifestBytes, hybridKey, options.additionalKeyId);

  const sigPath = options.out ?? options.manifestPath + ".sig";
  writeFileSync(
    sigPath,
    JSON.stringify(
      { ...topCandidate, additional_signatures: [additionalCandidate] },
      null,
      2
    ) + "\n"
  );
  return {
    sigPath,
    keyId: options.keyId,
    publicKey: topCandidate.public_key,
    updatedUnits,
    additional: { keyId: additionalCandidate.key_id, publicKey: additionalCandidate.public_key },
  };
}

export function signManifestFile(options: SignOptions): SignResult {
  const updatedUnits = options.updateHashes
    ? refreshContentHashes(options.manifestPath)
    : [];
  const manifestBytes = readFileSync(options.manifestPath);
  const keyFileRaw = readFileSync(options.keyPath, "utf8");

  if (options.additionalKeyPath || options.additionalKeyId) {
    return signDual(options, manifestBytes, keyFileRaw, updatedUnits);
  }

  const hybridKeyFile = tryReadHybridKeyFile(keyFileRaw);
  if (hybridKeyFile) {
    const hybridKey = loadHybridKey(hybridKeyFile);
    const candidate = signHybridCandidate(manifestBytes, hybridKey, options.keyId);
    const sigPath = options.out ?? options.manifestPath + ".sig";
    writeFileSync(sigPath, JSON.stringify(candidate, null, 2) + "\n");
    return { sigPath, keyId: options.keyId, publicKey: candidate.public_key, updatedUnits };
  }

  const topKey = loadEdDSAKey(options.keyPath);
  const candidate = signEdDSACandidate(manifestBytes, topKey, options.keyId);
  const sigPath = options.out ?? options.manifestPath + ".sig";
  writeFileSync(sigPath, JSON.stringify(candidate, null, 2) + "\n");
  return { sigPath, keyId: options.keyId, publicKey: candidate.public_key, updatedUnits };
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
  if (result.additional) {
    process.stdout.write(
      `${dim(`  + additional signature (key_id: ${result.additional.keyId})`)}\n`
    );
    process.stdout.write(
      dim(`  allowlist public_key: ${result.additional.publicKey}\n`)
    );
  }
}
