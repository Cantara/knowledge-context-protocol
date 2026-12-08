import { describe, it, expect, afterEach } from "vitest";
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, copyFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import {
  verifyManifestSignature,
  verifyUnitContentHash,
  isNeverLoadKind,
} from "../src/integrity.js";
import { parseFile } from "../src/parser.js";

const FIXTURE_DIR = join(import.meta.dirname, "fixtures/integrity");

function signManifest(manifestPath: string, keyId = "test-key-1") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const manifestBytes = readFileSync(manifestPath);
  const signature = cryptoSign(null, manifestBytes, privateKey);
  const publicKeyDer = publicKey.export({ format: "der", type: "spki" });
  const sig = {
    key_id: keyId,
    algorithm: "EdDSA",
    public_key: publicKeyDer.toString("base64"),
    signature: signature.toString("base64"),
  };
  writeFileSync(`${manifestPath}.sig`, JSON.stringify(sig));
  return sig;
}

describe("isNeverLoadKind", () => {
  it("is true for skill, service, executable", () => {
    expect(isNeverLoadKind("skill")).toBe(true);
    expect(isNeverLoadKind("service")).toBe(true);
    expect(isNeverLoadKind("executable")).toBe(true);
  });

  it("is false for knowledge/schema/policy/undefined", () => {
    expect(isNeverLoadKind("knowledge")).toBe(false);
    expect(isNeverLoadKind("schema")).toBe(false);
    expect(isNeverLoadKind(undefined)).toBe(false);
  });
});

describe("verifyUnitContentHash", () => {
  const manifest = parseFile(join(FIXTURE_DIR, "knowledge.yaml"));
  const plainDoc = manifest.units.find((u) => u.id === "plain-doc")!;
  const hashedDoc = manifest.units.find((u) => u.id === "hashed-doc")!;

  it("reports absent when the unit declares no content_hash", () => {
    const resolved = join(FIXTURE_DIR, plainDoc.path);
    expect(verifyUnitContentHash(FIXTURE_DIR, plainDoc, resolved).status).toBe("absent");
  });

  it("reports verified when the declared hash matches the file on disk", () => {
    const resolved = join(FIXTURE_DIR, hashedDoc.path);
    expect(verifyUnitContentHash(FIXTURE_DIR, hashedDoc, resolved).status).toBe("verified");
  });

  it("reports mismatch when the file on disk was tampered with after signing", () => {
    const tmp = mkdtempSync(join(tmpdir(), "kcp-integrity-"));
    try {
      const tamperedPath = join(tmp, "deploy.md");
      writeFileSync(tamperedPath, "# Tampered\n\nNot the original content.\n");
      const result = verifyUnitContentHash(tmp, hashedDoc, tamperedPath);
      expect(result.status).toBe("mismatch");
      if (result.status === "mismatch") {
        expect(result.expected).toBe(hashedDoc.content_hash!.value);
        expect(result.observed).not.toBe(result.expected);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("verifyManifestSignature", () => {
  let tmp: string;

  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it("is unsigned when no .sig file exists", () => {
    tmp = mkdtempSync(join(tmpdir(), "kcp-integrity-"));
    const manifestPath = join(tmp, "knowledge.yaml");
    writeFileSync(manifestPath, "project: x\n");
    expect(verifyManifestSignature(manifestPath, join(tmp, "nonexistent-keys.yaml")).tier).toBe(
      "unsigned"
    );
  });

  it("is trusted when the signature is valid and the key is allowlisted", () => {
    tmp = mkdtempSync(join(tmpdir(), "kcp-integrity-"));
    const manifestPath = join(tmp, "knowledge.yaml");
    writeFileSync(manifestPath, "project: x\n");
    const sig = signManifest(manifestPath);

    const keysPath = join(tmp, "trusted-keys.yaml");
    writeFileSync(
      keysPath,
      `keys:\n  - key_id: ${sig.key_id}\n    public_key: "${sig.public_key}"\n`
    );

    const status = verifyManifestSignature(manifestPath, keysPath);
    expect(status.tier).toBe("trusted");
  });

  it("is known when the signature is valid but the key is not allowlisted", () => {
    tmp = mkdtempSync(join(tmpdir(), "kcp-integrity-"));
    const manifestPath = join(tmp, "knowledge.yaml");
    writeFileSync(manifestPath, "project: x\n");
    signManifest(manifestPath);

    const status = verifyManifestSignature(manifestPath, join(tmp, "nonexistent-keys.yaml"));
    expect(status.tier).toBe("known");
  });

  it("fails closed when the manifest was edited after signing (tamper-detection, RFC-0018)", () => {
    tmp = mkdtempSync(join(tmpdir(), "kcp-integrity-"));
    const manifestPath = join(tmp, "knowledge.yaml");
    writeFileSync(manifestPath, "project: x\n");
    const sig = signManifest(manifestPath);

    const keysPath = join(tmp, "trusted-keys.yaml");
    writeFileSync(
      keysPath,
      `keys:\n  - key_id: ${sig.key_id}\n    public_key: "${sig.public_key}"\n`
    );

    // Attacker edits the manifest after it was signed, without re-signing.
    writeFileSync(manifestPath, "project: x\nunits:\n  - id: injected\n");

    const status = verifyManifestSignature(manifestPath, keysPath);
    expect(status.tier).toBe("failed");
  });

  it("fails closed on an unparseable .sig file", () => {
    tmp = mkdtempSync(join(tmpdir(), "kcp-integrity-"));
    const manifestPath = join(tmp, "knowledge.yaml");
    writeFileSync(manifestPath, "project: x\n");
    writeFileSync(`${manifestPath}.sig`, "not json");

    const status = verifyManifestSignature(manifestPath, join(tmp, "nonexistent-keys.yaml"));
    expect(status.tier).toBe("failed");
  });

  it("fails closed on a cryptographically valid non-EdDSA signature (RFC-0018 §4.2 MTI)", () => {
    // RFC-0018 §4.2 makes EdDSA the only mandatory-to-implement algorithm. A manifest
    // "signed" with an otherwise-valid ECDSA P-256 signature must never reach "known"
    // or "trusted" here, even though the cryptography itself checks out — the Java and
    // Python bridges already reject this; this bridge didn't, until this test existed.
    tmp = mkdtempSync(join(tmpdir(), "kcp-integrity-"));
    const manifestPath = join(tmp, "knowledge.yaml");
    writeFileSync(manifestPath, "project: x\n");

    const manifestBytes = readFileSync(manifestPath);
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const signature = cryptoSign(null, manifestBytes, privateKey);
    const publicKeyDer = publicKey.export({ format: "der", type: "spki" });
    const sig = {
      key_id: "p256-key-1",
      algorithm: "EdDSA", // claimed algorithm; the key itself is P-256, not Ed25519
      public_key: publicKeyDer.toString("base64"),
      signature: signature.toString("base64"),
    };
    writeFileSync(`${manifestPath}.sig`, JSON.stringify(sig));

    const status = verifyManifestSignature(manifestPath, join(tmp, "nonexistent-keys.yaml"));
    expect(status.tier).toBe("failed");
  });

  it("fails closed when sig.algorithm itself declares a non-EdDSA value", () => {
    tmp = mkdtempSync(join(tmpdir(), "kcp-integrity-"));
    const manifestPath = join(tmp, "knowledge.yaml");
    writeFileSync(manifestPath, "project: x\n");

    const manifestBytes = readFileSync(manifestPath);
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const signature = cryptoSign(null, manifestBytes, privateKey);
    const publicKeyDer = publicKey.export({ format: "der", type: "spki" });
    const sig = {
      key_id: "rsa-key-1",
      algorithm: "RS256",
      public_key: publicKeyDer.toString("base64"),
      signature: signature.toString("base64"),
    };
    writeFileSync(`${manifestPath}.sig`, JSON.stringify(sig));

    const status = verifyManifestSignature(manifestPath, join(tmp, "nonexistent-keys.yaml"));
    expect(status.tier).toBe("failed");
  });
});
