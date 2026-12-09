// kcp keygen — producer-side key generation.
//
// Writes the private-key file `kcp sign --key` reads:
//
//   --algorithm EdDSA (default)
//     A PKCS#8 PEM Ed25519 private key (RFC-0018 §4.2) — the same shape
//     `openssl genpkey -algorithm ed25519` already produces and `kcp sign`
//     has always accepted. This command just gives producers a way to get
//     one without reaching for openssl.
//
//   --algorithm ML-DSA-65-Ed25519
//     RFC-0033 §3/§4's hybrid algorithm. Neither RFC-0033 nor RFC 10073
//     define a composite PKCS#8 *private*-key encoding (RFC-0033 only
//     specifies the composite SubjectPublicKeyInfo, §3.3; the private-key
//     format is explicitly left open — §15 open item 8, and §17 Appendix A
//     lists "key generation tooling; PKCS#8 encoding of the private key"
//     as not done). This repository's shape, since one has to be chosen:
//     a JSON file holding each component's own, individually-standard
//     PKCS#8 private key, base64-encoded:
//
//       { "algorithm": "ML-DSA-65-Ed25519",
//         "mldsa_private_key": "<base64 PKCS#8 DER, ML-DSA-65>",
//         "ed25519_private_key": "<base64 PKCS#8 DER, Ed25519>" }
//
//     `kcp sign` recognizes this shape by content (valid JSON with this
//     `algorithm` value) exactly as it already recognizes a PEM Ed25519
//     key by content — no new flag on `sign` is needed to pick between
//     them; the key file itself says what it is, same as today.
//
// RFC-0033 §5.3 (key independence): the two components below are generated
// independently on every call. Neither is ever reused across invocations or
// derived from the other, and a hybrid key's Ed25519 component is never the
// same key as a separate EdDSA entry's.

import { existsSync, writeFileSync } from "node:fs";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { encodeHybridPublicKey, REGISTRY } from "./signature.js";

const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;

/** Registered values of `--algorithm` for this command (RFC-0032 §4.3, RFC-0033 §3.1). */
export const KEYGEN_ALGORITHMS = ["EdDSA", "ML-DSA-65-Ed25519"] as const;
export type KeygenAlgorithm = (typeof KEYGEN_ALGORITHMS)[number];

const DEFAULT_OUT: Record<KeygenAlgorithm, string> = {
  EdDSA: "signing-key.pem",
  "ML-DSA-65-Ed25519": "signing-key.hybrid.json",
};

export interface KeygenOptions {
  /** Registered algorithm name. Default: "EdDSA" (RFC-0032 §4.3, mandatory to implement). */
  algorithm?: string;
  /** Output path for the private-key file. Default depends on --algorithm. */
  out?: string;
}

export interface KeygenResult {
  algorithm: KeygenAlgorithm;
  keyPath: string;
  /** base64 DER SPKI, ready for an allowlist entry's `public_key` (RFC-0018 §9 / RFC-0033 §8). */
  publicKey: string;
}

function writePrivateKeyFile(path: string, content: string): void {
  if (existsSync(path)) {
    // Mirrors `kcp init`'s existing refusal (init.ts) rather than silently
    // overwriting private key material. Thrown, not printed-and-exited, so
    // `generateKeypairFile` stays a pure function callers (including tests)
    // can call directly — `runKeygen` below is the only place that turns
    // this into a process exit, same split as `signManifestFile`/`runSign`.
    throw new Error(`"${path}" already exists. Delete it first or specify a different path with --out.`);
  }
  // 0o600: a private key file should not be group/world-readable by default.
  writeFileSync(path, content, { mode: 0o600 });
}

function generateEdDSA(outPath: string | undefined): KeygenResult {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyPath = outPath ?? DEFAULT_OUT.EdDSA;
  writePrivateKeyFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }).toString());
  const spki = (publicKey.export({ type: "spki", format: "der" }) as Buffer).toString("base64");
  return { algorithm: "EdDSA", keyPath, publicKey: spki };
}

function generateHybrid(outPath: string | undefined): KeygenResult {
  const row = REGISTRY.find((r) => r.name === "ML-DSA-65-Ed25519");
  if (!row) {
    // Defensive: REGISTRY always has this row today (RFC-0033 §3.1).
    throw new Error("registry has no 'ML-DSA-65-Ed25519' row");
  }

  let mldsa: { publicKey: KeyObject; privateKey: KeyObject };
  try {
    mldsa = generateKeyPairSync("ml-dsa-65");
  } catch (err) {
    throw new Error(
      `this Node runtime cannot generate an ML-DSA-65 key pair (${err instanceof Error ? err.message : String(err)}); ` +
        `RFC-0033 §12.1 requires Node >=24.8 for correct node:crypto ML-DSA support. This process is running ${process.version}.`
    );
  }
  // RFC-0033 §5.3: independent key, never shared with a top-level EdDSA entry.
  const ed25519 = generateKeyPairSync("ed25519");

  const publicKeyDer = encodeHybridPublicKey(row, mldsa.publicKey, ed25519.publicKey);
  const keyFile = {
    algorithm: "ML-DSA-65-Ed25519",
    mldsa_private_key: (mldsa.privateKey.export({ type: "pkcs8", format: "der" }) as Buffer).toString("base64"),
    ed25519_private_key: (ed25519.privateKey.export({ type: "pkcs8", format: "der" }) as Buffer).toString("base64"),
  };
  const keyPath = outPath ?? DEFAULT_OUT["ML-DSA-65-Ed25519"];
  writePrivateKeyFile(keyPath, JSON.stringify(keyFile, null, 2) + "\n");
  return { algorithm: "ML-DSA-65-Ed25519", keyPath, publicKey: publicKeyDer.toString("base64") };
}

export function generateKeypairFile(options: KeygenOptions): KeygenResult {
  const algorithm = options.algorithm ?? "EdDSA";
  if (algorithm === "EdDSA") return generateEdDSA(options.out);
  if (algorithm === "ML-DSA-65-Ed25519") return generateHybrid(options.out);
  throw new Error(
    `unsupported --algorithm '${algorithm}'; registered values are ${KEYGEN_ALGORITHMS.map((a) => `"${a}"`).join(" and ")} (RFC-0032 §4.3, RFC-0033 §3.1)`
  );
}

export function runKeygen(options: KeygenOptions): void {
  let result: KeygenResult;
  try {
    result = generateKeypairFile(options);
  } catch (err) {
    process.stderr.write(red(`Error: ${err instanceof Error ? err.message : String(err)}\n`));
    process.exit(1);
  }
  process.stdout.write(`${green(`✓ generated`)} ${dim(`${result.algorithm} key → ${result.keyPath}`)}\n`);
  process.stdout.write(dim(`  allowlist public_key: ${result.publicKey}\n`));
}
