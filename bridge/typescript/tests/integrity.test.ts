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
  isAlgorithmImplemented,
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

describe("shared/src/signature.ts — RFC-0033 ML-DSA-65-Ed25519 (construction rfc10073-mldsa-ed25519, PR B5)", () => {
  const vectorFile = JSON.parse(
    readFileSync(join(CONFORMANCE_DIR, "vectors/signature/ml-dsa-65-ed25519.json"), "utf8")
  ) as {
    proposed_registry_row: RegistryRow;
    vectors: Array<{
      name: string;
      algorithm: string;
      construction: string;
      context_b64: string;
      message_b64: string;
      public_key: string;
      signature: string;
      expect: "valid" | "invalid";
    }>;
  };

  it("REGISTRY has the ML-DSA-65-Ed25519 row, byte-identical to the vector file's proposed_registry_row", () => {
    const row = REGISTRY.find((r) => r.name === "ML-DSA-65-Ed25519");
    expect(row, "REGISTRY must carry the row once B5 wires in the construction").toBeDefined();
    expect(row).toEqual(vectorFile.proposed_registry_row);
  });

  it("isAlgorithmImplemented('ML-DSA-65-Ed25519') is true on this runtime, via the real load-time self-test (RFC-0033 §4.5)", () => {
    // This suite runs on whatever Node this process is — RFC-0033 §4.5's
    // self-test, not a version string, is what must decide the answer.
    // Node >= 24.8 is required for node:crypto's ML-DSA context handling
    // (§4.5, §12.1); on such a runtime the self-test passes and this must
    // be true. The memoized second call must agree with the first.
    const implemented = isAlgorithmImplemented("ML-DSA-65-Ed25519");
    if (process.version.match(/^v(\d+)\.(\d+)/)) {
      const [, maj, min] = process.version.match(/^v(\d+)\.(\d+)/)!;
      const nodeAtLeast24_8 = Number(maj) > 24 || (Number(maj) === 24 && Number(min) >= 8);
      expect(implemented, `process.version=${process.version}`).toBe(nodeAtLeast24_8);
    }
    expect(isAlgorithmImplemented("ML-DSA-65-Ed25519")).toBe(implemented);
  });

  it("replays all 26 vectors of conformance/vectors/signature/ml-dsa-65-ed25519.json (RFC-0033 §4.4, §13 C26)", () => {
    expect(vectorFile.vectors.length).toBe(26);
    const defaultRow = REGISTRY.find((r) => r.name === "ML-DSA-65-Ed25519")!;
    const defaultContext = (defaultRow.params as { context: string }).context;
    // RFC-0033 §4.5/§12.1: on a runtime whose self-test reports this
    // construction as not implemented (Node < 24.8 — §12.1 names 22.23.5
    // and 20.20.2 explicitly), real verification is categorically
    // impossible: `verifyCandidate` must short-circuit to "unsupported" for
    // every one of these 26 vectors, never attempt the cryptography and
    // never answer "verified" or "failed" for any of them (that would mean
    // a real crypto verdict came from a backend the self-test just said
    // can't be trusted). This branch is itself the regression test for the
    // gap found on CI's Node 22 job: self-test said "not implemented",
    // `verifyCandidate` tried anyway, and a validly-signed vector ('kcp-
    // valid') came back "failed" instead of "unsupported".
    const implemented = isAlgorithmImplemented("ML-DSA-65-Ed25519");

    for (const v of vectorFile.vectors) {
      const message = Buffer.from(v.message_b64, "base64");
      const candidate = {
        key_id: v.name,
        algorithm: v.algorithm,
        public_key: v.public_key,
        signature: v.signature,
      };

      // The vector file's own $schema_note: `context_b64` is a TEST INPUT
      // ONLY — "a production verifier always uses the registry row's
      // context ... and has no way to be told another one." Most vectors
      // use KCP's real context and replay through REGISTRY unmodified
      // (exactly like the eddsa.json replay above); the vectors that exist
      // to cross-check RFC 10073's own published vectors, or a KCP
      // signature verified under the *wrong* context, specify a different
      // one — for those we swap in a test-only row with that context
      // (same table-substitution pattern as 'dispatch-synthetic-row.json'
      // above), rather than giving the production construction a context
      // parameter it would never have outside a test.
      const context = Buffer.from(v.context_b64, "base64").toString("latin1");
      const table =
        context === defaultContext
          ? REGISTRY
          : [{ ...defaultRow, params: { ...defaultRow.params, context } }];

      const result = verifyCandidate(table, candidate, message);
      if (!implemented) {
        expect(result, `vector '${v.name}': not implemented on this runtime, so this must be 'unsupported'`).toBe(
          "unsupported"
        );
        continue;
      }
      expect(result === "verified", `vector '${v.name}': expected ${v.expect}, got '${result}'`).toBe(
        v.expect === "valid"
      );
    }
  });

  it("AND semantics (RFC-0033 §4.2, §4.4): a damaged ML-DSA half fails even with a valid Ed25519 half, and vice versa", () => {
    const byName = new Map(vectorFile.vectors.map((v) => [v.name, v]));
    const kcpValid = byName.get("kcp-valid")!;
    const mldsaHalfFlipped = byName.get("kcp-mldsa-half-flipped")!;
    const edHalfFlipped = byName.get("kcp-ed25519-half-flipped")!;
    const message = Buffer.from(kcpValid.message_b64, "base64");

    const verify = (v: (typeof kcpValid)) =>
      verifyCandidate(
        REGISTRY,
        { key_id: "x", algorithm: v.algorithm, public_key: v.public_key, signature: v.signature },
        message
      );

    if (!isAlgorithmImplemented("ML-DSA-65-Ed25519")) {
      // Not implemented on this runtime (RFC-0033 §4.5): every candidate is
      // categorically "unsupported" — not a partial, OR-like crypto verdict
      // on any of them, valid or damaged alike.
      expect(verify(kcpValid)).toBe("unsupported");
      expect(verify(mldsaHalfFlipped)).toBe("unsupported");
      expect(verify(edHalfFlipped)).toBe("unsupported");
      return;
    }

    // Control: the unmodified vector verifies — proves the two mutated
    // vectors below fail *because* of the mutation, not for some other
    // reason (wrong key, wrong message, ...).
    expect(verify(kcpValid)).toBe("verified");
    // ML-DSA half damaged, Ed25519 half still the one from the valid
    // signature: an OR-semantics bug would accept this.
    expect(verify(mldsaHalfFlipped)).toBe("failed");
    // Ed25519 half damaged, ML-DSA half still the one from the valid
    // signature: the other direction of the same bug.
    expect(verify(edHalfFlipped)).toBe("failed");
  });

  it("a hybrid-only envelope verifies end to end through verifyEnvelope and gets allowlist standing", () => {
    const v = vectorFile.vectors.find((vec) => vec.name === "kcp-valid")!;
    const message = Buffer.from(v.message_b64, "base64");
    const sig = { key_id: "pq-1", algorithm: v.algorithm, public_key: v.public_key, signature: v.signature };

    const result = verifyEnvelope(message, Buffer.from(JSON.stringify(sig)));
    if (!isAlgorithmImplemented("ML-DSA-65-Ed25519")) {
      // §5.2: the top-level candidate is never skipped — an unimplemented
      // top-level algorithm is "failed", not silently "verified" and not
      // recorded as unsupported (that status only applies to an additional
      // candidate the loop can legitimately skip).
      expect(result.outcome).toBe("failed");
      return;
    }
    expect(result.outcome).toBe("verified");
    if (result.outcome !== "verified") return;
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({ key_id: "pq-1", algorithm: "ML-DSA-65-Ed25519", isTop: true });
    expect(result.unsupported).toEqual([]);
    expect(
      allowlistKeyMatch(
        { key_id: "pq-1", algorithm: "ML-DSA-65-Ed25519", public_key: v.public_key },
        result.candidates[0]
      )
    ).toBe(true);
  });

  it("a damaged additional (non-top-level) ML-DSA-65-Ed25519 candidate is 'failed' when implemented, or honestly 'unsupported' when it is not — never silently dropped either way (RFC-0032 §6.3)", () => {
    const kcpValid = vectorFile.vectors.find((v) => v.name === "kcp-valid")!;
    const mldsaHalfFlipped = vectorFile.vectors.find((v) => v.name === "kcp-mldsa-half-flipped")!;
    const message = Buffer.from(kcpValid.message_b64, "base64");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const topSig = {
      key_id: "top",
      algorithm: "EdDSA",
      public_key: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      signature: cryptoSign(null, message, privateKey).toString("base64"),
    };
    const envelope = {
      ...topSig,
      additional_signatures: [
        {
          key_id: "pq-1",
          algorithm: mldsaHalfFlipped.algorithm,
          public_key: mldsaHalfFlipped.public_key,
          signature: mldsaHalfFlipped.signature,
        },
      ],
    };
    const result = verifyEnvelope(message, Buffer.from(JSON.stringify(envelope)));
    if (!isAlgorithmImplemented("ML-DSA-65-Ed25519")) {
      // RFC-0032 §5.1/§6.3: a runtime that cannot run this construction at
      // all treats the additional candidate as unsupported-and-surfaced,
      // never as "implemented and failing" — the valid top-level EdDSA
      // candidate alone carries the envelope to "verified".
      expect(result.outcome).toBe("verified");
      if (result.outcome !== "verified") return;
      expect(result.unsupported).toEqual([{ key_id: "pq-1", algorithm: "ML-DSA-65-Ed25519", position: 1 }]);
      return;
    }
    expect(result.outcome).toBe("failed");
  });

  const skipIfUnimplemented = isAlgorithmImplemented("ML-DSA-65-Ed25519") ? it : it.skip;

  skipIfUnimplemented(
    "RFC-0033 §5.4: verifyManifestSignature reports the hybrid additional candidate as " +
      "determining, with quantumSafe true, even when the EdDSA top level also has standing",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "kcp-ts-integrity-qs-"));
      try {
        const v = vectorFile.vectors.find((vec: { name: string }) => vec.name === "kcp-valid")!;
        const manifestPath = join(dir, "knowledge.yaml");
        const manifestBytes = Buffer.from(v.message_b64, "base64");
        writeFileSync(manifestPath, manifestBytes);

        const { publicKey, privateKey } = generateKeyPairSync("ed25519");
        const topPublicKeyB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");
        const topSignature = cryptoSign(null, manifestBytes, privateKey).toString("base64");
        const envelope = {
          key_id: "top-key", algorithm: "EdDSA", public_key: topPublicKeyB64, signature: topSignature,
          additional_signatures: [
            { key_id: "pq-key", algorithm: v.algorithm, public_key: v.public_key, signature: v.signature },
          ],
        };
        writeFileSync(`${manifestPath}.sig`, JSON.stringify(envelope));

        const keysPath = join(dir, "trusted-keys.yaml");
        writeFileSync(
          keysPath,
          `keys:\n  - key_id: top-key\n    public_key: "${topPublicKeyB64}"\n` +
            `  - key_id: pq-key\n    algorithm: ML-DSA-65-Ed25519\n    public_key: "${v.public_key}"\n`
        );

        const status = verifyManifestSignature(manifestPath, keysPath);
        expect(status.tier).toBe("trusted");
        if (status.tier !== "trusted") return;
        // The hybrid candidate determines the tier, even though it comes
        // SECOND in the envelope and the top-level EdDSA key also has
        // standing.
        expect(status.keyId).toBe("pq-key");
        expect(status.algorithm).toBe("ML-DSA-65-Ed25519");
        expect(status.quantumSafe).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it("verifyManifestSignature reports quantumSafe: false for an EdDSA-only trusted manifest", () => {
    const dir = mkdtempSync(join(tmpdir(), "kcp-ts-integrity-qs-"));
    try {
      const manifestPath = join(dir, "knowledge.yaml");
      writeFileSync(manifestPath, "project: x\n");
      const sig = signManifest(manifestPath);
      const keysPath = join(dir, "trusted-keys.yaml");
      writeFileSync(keysPath, `keys:\n  - key_id: ${sig.key_id}\n    public_key: "${sig.public_key}"\n`);

      const status = verifyManifestSignature(manifestPath, keysPath);
      expect(status.tier).toBe("trusted");
      if (status.tier !== "trusted") return;
      expect(status.algorithm).toBe("EdDSA");
      expect(status.quantumSafe).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
