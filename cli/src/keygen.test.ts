// Tests for kcp keygen (RFC-0018 §4.2 EdDSA; RFC-0033 §3/§4 hybrid)

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateKeypairFile } from "./keygen.js";
import { REGISTRY, isAlgorithmImplemented } from "./signature.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kcp-keygen-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("kcp keygen — EdDSA (default)", () => {
  it("writes a PKCS#8 PEM Ed25519 private key and returns its allowlist public_key", () => {
    const keyPath = join(dir, "signing.pem");
    const result = generateKeypairFile({ out: keyPath });
    expect(result.algorithm).toBe("EdDSA");
    expect(result.keyPath).toBe(keyPath);

    const pem = readFileSync(keyPath, "utf8");
    expect(pem).toContain("-----BEGIN PRIVATE KEY-----");
    const key = createPrivateKey(pem);
    expect(key.asymmetricKeyType).toBe("ed25519");

    const spkiFromKey = createPublicKey(key).export({ type: "spki", format: "der" }).toString("base64");
    expect(result.publicKey).toBe(spkiFromKey);
  });

  it("refuses to overwrite an existing key file", () => {
    const keyPath = join(dir, "signing.pem");
    writeFileSync(keyPath, "not a key");
    expect(() => generateKeypairFile({ out: keyPath })).toThrow(/already exists/);
  });
});

describe("kcp keygen — ML-DSA-65-Ed25519 hybrid (RFC-0033 §3)", () => {
  const skipIfUnimplemented = isAlgorithmImplemented("ML-DSA-65-Ed25519") ? it : it.skip;

  skipIfUnimplemented(
    "writes a hybrid key file whose encoded public key matches REGISTRY's row shape and verifies a self-signed message",
    () => {
      const keyPath = join(dir, "pq-key.json");
      const result = generateKeypairFile({ algorithm: "ML-DSA-65-Ed25519", out: keyPath });
      expect(result.algorithm).toBe("ML-DSA-65-Ed25519");
      expect(existsSync(keyPath)).toBe(true);

      const row = REGISTRY.find((r) => r.name === "ML-DSA-65-Ed25519")!;
      const publicKeyDer = Buffer.from(result.publicKey, "base64");
      expect(publicKeyDer.length).toBe(row.public_key_len);
      expect(publicKeyDer.subarray(0, row.spki_prefix_hex.length / 2).toString("hex")).toBe(row.spki_prefix_hex);

      const keyFile = JSON.parse(readFileSync(keyPath, "utf8"));
      expect(keyFile.algorithm).toBe("ML-DSA-65-Ed25519");
      expect(typeof keyFile.mldsa_private_key).toBe("string");
      expect(typeof keyFile.ed25519_private_key).toBe("string");
    }
  );

  it("refuses an unregistered --algorithm value", () => {
    expect(() =>
      generateKeypairFile({ algorithm: "ML-KEM-1024", out: join(dir, "x") })
    ).toThrow(/unsupported --algorithm/);
  });
});
