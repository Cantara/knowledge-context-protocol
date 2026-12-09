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
import {
  REGISTRY,
  parseEnvelope,
  verifyCandidate,
  verifyEnvelope,
  allowlistKeyMatch,
  type RegistryRow,
} from "../src/signature.js";

const FIXTURE_DIR = join(import.meta.dirname, "fixtures/integrity");
const CONFORMANCE_DIR = join(import.meta.dirname, "../../../conformance");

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

  // --- RFC-0032: strict envelope, registry table, additional_signatures ---

  it("fails closed (not an uncaught exception) when the entire .sig file is JSON null", () => {
    // RFC-0032 §1.3/§9.2: the TypeScript bridge and CLI used to raise an
    // uncaught TypeError when the WHOLE .sig file's JSON value was `null`
    // (distinct from `algorithm: null` — see conformance/fixtures/serving/
    // unregistered-algorithm-null, a different, already-safe scenario).
    tmp = mkdtempSync(join(tmpdir(), "kcp-integrity-"));
    const manifestPath = join(tmp, "knowledge.yaml");
    writeFileSync(manifestPath, "project: x\n");
    writeFileSync(`${manifestPath}.sig`, "null");

    expect(() => verifyManifestSignature(manifestPath, join(tmp, "nonexistent-keys.yaml"))).not.toThrow();
    const status = verifyManifestSignature(manifestPath, join(tmp, "nonexistent-keys.yaml"));
    expect(status.tier).toBe("failed");
  });

  it("fails closed when key_id is absent (RFC-0032 §3.3 rule 6), resolving the Java-vs-TS/Python asymmetry", () => {
    // RFC-0032 Appendix A, row R9: before this RFC, TS/CLI/Python all read an
    // envelope with no key_id (and an allowlist entry also lacking key_id)
    // as `trusted`; Java alone read it as `known`. RFC-0032 §3.3 rule 6
    // settles this uniformly: an absent key_id is malformed, for everyone.
    tmp = mkdtempSync(join(tmpdir(), "kcp-integrity-"));
    const manifestPath = join(tmp, "knowledge.yaml");
    writeFileSync(manifestPath, "project: x\n");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const signature = cryptoSign(null, readFileSync(manifestPath), privateKey).toString("base64");
    const publicKeyB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");
    writeFileSync(
      `${manifestPath}.sig`,
      JSON.stringify({ algorithm: "EdDSA", public_key: publicKeyB64, signature })
    );
    const keysPath = join(tmp, "trusted-keys.yaml");
    writeFileSync(keysPath, `keys:\n  - public_key: "${publicKeyB64}"\n`); // no key_id either

    const status = verifyManifestSignature(manifestPath, keysPath);
    expect(status.tier).toBe("failed");
  });

  it("requires algorithm, not just key_id and public_key, for allowlist standing (RFC-0032 §5.3 / T12)", () => {
    // The gap RFC-0032 T12 names: before this RFC every implementation
    // joined the allowlist on key_id + public_key alone. An allowlist entry
    // for the right key under the WRONG algorithm name must not confer
    // standing — it must read as `known`, not `trusted`.
    tmp = mkdtempSync(join(tmpdir(), "kcp-integrity-"));
    const manifestPath = join(tmp, "knowledge.yaml");
    writeFileSync(manifestPath, "project: x\n");
    const sig = signManifest(manifestPath, "cantara-org-2026");

    const keysPath = join(tmp, "trusted-keys.yaml");
    writeFileSync(
      keysPath,
      `keys:\n  - key_id: ${sig.key_id}\n    algorithm: NOT-A-REAL-ALGORITHM\n    public_key: "${sig.public_key}"\n`
    );

    const status = verifyManifestSignature(manifestPath, keysPath);
    expect(status.tier).toBe("known"); // valid signature, but no allowlist standing
  });

  it("accepts a well-formed additional_signatures container with a second, independent key (RFC-0032 §6)", () => {
    tmp = mkdtempSync(join(tmpdir(), "kcp-integrity-"));
    const manifestPath = join(tmp, "knowledge.yaml");
    writeFileSync(manifestPath, "project: x\n");
    const manifestBytes = readFileSync(manifestPath);

    const top = generateKeyPairSync("ed25519");
    const second = generateKeyPairSync("ed25519");
    const topSig = {
      key_id: "old-key",
      algorithm: "EdDSA",
      public_key: top.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      signature: cryptoSign(null, manifestBytes, top.privateKey).toString("base64"),
    };
    const secondSig = {
      key_id: "new-key",
      algorithm: "EdDSA",
      public_key: second.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      signature: cryptoSign(null, manifestBytes, second.privateKey).toString("base64"),
    };
    writeFileSync(`${manifestPath}.sig`, JSON.stringify({ ...topSig, additional_signatures: [secondSig] }));

    // Rotation scenario (RFC-0032 §9.3): a verifier that implements this RFC
    // reaches `trusted` with either key allowlisted.
    const keysPath = join(tmp, "trusted-keys.yaml");
    writeFileSync(keysPath, `keys:\n  - key_id: new-key\n    public_key: "${secondSig.public_key}"\n`);
    expect(verifyManifestSignature(manifestPath, keysPath).tier).toBe("trusted");
  });

  it("fails closed on a malformed additional_signatures entry, even though the top signature is genuine (R17)", () => {
    // RFC-0032 §9.2: before this RFC, all four implementations ignored
    // additional_signatures entirely, so a garbage entry changed nothing —
    // `trusted` regardless (Appendix A row R17). Under this RFC the whole
    // envelope is `failed`.
    tmp = mkdtempSync(join(tmpdir(), "kcp-integrity-"));
    const manifestPath = join(tmp, "knowledge.yaml");
    writeFileSync(manifestPath, "project: x\n");
    const sig = signManifest(manifestPath, "cantara-org-2026");
    const raw = JSON.parse(readFileSync(`${manifestPath}.sig`, "utf8"));
    raw.additional_signatures = [{ ...sig, key_id: "broken-key", signature: "bm90LWEtcmVhbC1zaWduYXR1cmU=" }];
    writeFileSync(`${manifestPath}.sig`, JSON.stringify(raw));

    const keysPath = join(tmp, "trusted-keys.yaml");
    writeFileSync(keysPath, `keys:\n  - key_id: ${sig.key_id}\n    public_key: "${sig.public_key}"\n`);
    expect(verifyManifestSignature(manifestPath, keysPath).tier).toBe("failed");
  });
});

describe("shared/src/signature.ts — RFC-0032 §6.2 empty additional_signatures", () => {
  it("treats an empty additional_signatures array as absent, even under a non-EdDSA top-level algorithm", () => {
    // RFC-0032 §6.2, final sentence: "An empty array is permitted and is the
    // same as an absent member." That must hold before rule 1 (top-level
    // algorithm must be EdDSA) is even evaluated: an envelope with a
    // non-EdDSA top-level algorithm and additional_signatures: [] is
    // well-formed (ok: true) here, not malformed — the unregistered
    // algorithm is a verifyEnvelope-time `failed`, not a parseEnvelope-time
    // `malformed`.
    const envelope = {
      key_id: "k",
      algorithm: "FOOBAR",
      public_key: "AAAA",
      signature: "AAAA",
      additional_signatures: [],
    };
    const result = parseEnvelope(Buffer.from(JSON.stringify(envelope)));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.envelope.additionalSignatures).toEqual([]);
    }
  });

  it("still applies rule 1 when additional_signatures is a non-empty array under a non-EdDSA top-level algorithm", () => {
    // Contrast case: a non-empty additional_signatures container is not
    // "the same as absent" — rule 1 still applies, and this is malformed.
    const envelope = {
      key_id: "k",
      algorithm: "FOOBAR",
      public_key: "AAAA",
      signature: "AAAA",
      additional_signatures: [
        { key_id: "k2", algorithm: "EdDSA", public_key: "AAAA", signature: "AAAA" },
      ],
    };
    const result = parseEnvelope(Buffer.from(JSON.stringify(envelope)));
    expect(result.ok).toBe(false);
  });
});

describe("shared/src/signature.ts — RFC-0032 registry and envelope primitives", () => {
  it("matches the shared registry file row for row (RFC-0032 §4.5, §10 'Registry test')", () => {
    const fileRegistry = JSON.parse(
      readFileSync(join(CONFORMANCE_DIR, "registry/signature-algorithms.json"), "utf8")
    ) as RegistryRow[];
    // RFC-0032 §4.5: "a test that compares its table, row by row, with the
    // shared registry file, for every row it claims to support" — not a
    // whole-file equality. Since RFC-0033 the shared file can have rows this
    // implementation doesn't (yet) implement (ML-DSA-65-Ed25519, PRs B3-B5):
    // REGISTRY MAY be a strict subset of the file's rows, capability-gated,
    // but every row REGISTRY does have MUST be in the file and byte-identical
    // to it — no silent divergence on what IS implemented, and never a row
    // REGISTRY has that the file doesn't (that would be a superset).
    for (const row of REGISTRY) {
      const fileRow = fileRegistry.find((r) => r.name === row.name);
      expect(fileRow, `REGISTRY row '${row.name}' is not in the shared registry file`).toBeDefined();
      expect(row).toEqual(fileRow);
    }
  });

  it("replays conformance/vectors/envelope/strict-parsing.json (RFC-0032 §10 'Envelope vectors')", () => {
    const vectors = JSON.parse(
      readFileSync(join(CONFORMANCE_DIR, "vectors/envelope/strict-parsing.json"), "utf8")
    ).vectors as Array<{ name: string; expect: "valid" | "malformed"; sig_file_base64: string }>;
    expect(vectors.length).toBeGreaterThan(0);
    for (const v of vectors) {
      const raw = Buffer.from(v.sig_file_base64, "base64");
      const result = parseEnvelope(raw);
      expect(result.ok, `vector '${v.name}': expected ${v.expect}`).toBe(v.expect === "valid");
    }
  });

  it("replays conformance/vectors/signature/eddsa.json (RFC-0032 §10 'Envelope vectors' / §4.4)", () => {
    const vectors = JSON.parse(
      readFileSync(join(CONFORMANCE_DIR, "vectors/signature/eddsa.json"), "utf8")
    ).vectors as Array<{
      name: string; algorithm: string; message_b64: string; public_key: string; signature: string; expect: "valid" | "invalid";
    }>;
    expect(vectors.length).toBeGreaterThan(0);
    for (const v of vectors) {
      const message = Buffer.from(v.message_b64, "base64");
      const result = verifyCandidate(
        REGISTRY,
        { key_id: v.name, algorithm: v.algorithm, public_key: v.public_key, signature: v.signature },
        message
      );
      expect(result === "verified", `vector '${v.name}': expected ${v.expect}`).toBe(v.expect === "valid");
    }
  });

  it("replays conformance/vectors/signature/dispatch-synthetic-row.json (RFC-0032 §10 'Dispatch test' / §4.6)", () => {
    const data = JSON.parse(
      readFileSync(join(CONFORMANCE_DIR, "vectors/signature/dispatch-synthetic-row.json"), "utf8")
    );
    const testRow = data.test_only_registry_row as RegistryRow;
    const candidate = data.candidate;
    const message = Buffer.from(data.message_b64, "base64");

    // "verifies-under-test-table"
    expect(verifyCandidate([testRow], candidate, message)).toBe("verified");
    // "refused-under-production-table": X-KCP-TEST is not a row of REGISTRY.
    expect(verifyCandidate(REGISTRY, candidate, message)).toBe("unsupported");
    // "refused-on-length-under-mutated-test-table": real row, wrong declared length.
    const mutatedRow: RegistryRow = { ...testRow, signature_len: 63 };
    expect(verifyCandidate([mutatedRow], candidate, message)).toBe("failed");
  });

  it("verifyEnvelope rejects an envelope with a damaged top-level signature as 'failed', not 'malformed'", () => {
    const manifestBytes = Buffer.from("project: x\n");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const sig = {
      key_id: "k",
      algorithm: "EdDSA",
      public_key: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      signature: cryptoSign(null, Buffer.from("different bytes"), privateKey).toString("base64"),
    };
    const result = verifyEnvelope(manifestBytes, Buffer.from(JSON.stringify(sig)));
    expect(result.outcome).toBe("failed");
  });

  it("allowlistKeyMatch requires key_id, algorithm and public_key together", () => {
    const candidate = { key_id: "k1", algorithm: "EdDSA", public_key: "AAAA" };
    expect(allowlistKeyMatch({ key_id: "k1", public_key: "AAAA" }, candidate)).toBe(true); // absent algorithm = EdDSA
    expect(allowlistKeyMatch({ key_id: "k1", algorithm: "EdDSA", public_key: "AAAA" }, candidate)).toBe(true);
    expect(allowlistKeyMatch({ key_id: "k1", algorithm: "RS256", public_key: "AAAA" }, candidate)).toBe(false);
    expect(allowlistKeyMatch({ key_id: "k1", public_key: "BBBB" }, candidate)).toBe(false);
    expect(allowlistKeyMatch({ public_key: "AAAA" }, candidate)).toBe(false); // no key_id
  });
});
