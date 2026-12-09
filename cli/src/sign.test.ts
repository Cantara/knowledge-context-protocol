// Tests for kcp sign (RFC-0018 §4.2 detached profile, RFC-0019 §3.1 hash refresh,
// RFC-0033 §4.6/§5.1 hybrid detached profile — PR B6;
// RFC-0033 §5.2 dual composition — PR B6b)

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";

import { refreshContentHashes, signManifestFile } from "./sign.js";
import { generateKeypairFile } from "./keygen.js";
import { renderManifest } from "./render.js";
import { parseFile } from "./parser.js";
import { validate } from "./validator.js";
import { isAlgorithmImplemented, verifyEnvelope } from "./signature.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kcp-sign-test-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeKey(): string {
  const { privateKey } = generateKeyPairSync("ed25519");
  const keyPath = join(dir, "signing.pem");
  writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  return keyPath;
}

const HASHED_MANIFEST = `# top-level comment that must survive
project: test
version: 1.0.0
units:
  - id: setup # inline comment that must survive
    path: docs/setup.md
    intent: "Development environment description"
    content_hash:
      algorithm: sha256
      value: "stale-or-placeholder"
`;

describe("kcp sign", () => {
  it("signs a manifest that kcp render then verifies end-to-end at trusted tier", () => {
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "setup.md"), "# Setup\n");
    const manifestPath = join(dir, "knowledge.yaml");
    writeFileSync(manifestPath, HASHED_MANIFEST);

    const result = signManifestFile({
      manifestPath, keyPath: writeKey(), keyId: "test-org-2026", updateHashes: true,
    });
    expect(result.updatedUnits).toEqual(["setup"]);

    const keysPath = join(dir, "trusted-keys.yaml");
    writeFileSync(keysPath, yaml.dump({
      version: 1,
      keys: [{ key_id: "test-org-2026", method: "jws", algorithm: "EdDSA",
        public_key: result.publicKey }],
    }));

    const render = renderManifest({
      manifestPath, keysPath, origin: "github.com/testorg/repo",
    });
    expect(render.ok).toBe(true);
    if (!render.ok) return;
    const doc = yaml.load(render.text) as Record<string, any>;
    expect(doc.trust.tier).toBe("trusted");
    expect(doc.trust.signature.key_id).toBe("test-org-2026");
    expect(doc.units[0].content_verified).toBe(true);
    expect(doc.units[0].load_eligible).toBe(true);
  });

  it("refreshes hashes in place while preserving comments and formatting", () => {
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "setup.md"), "content v1\n");
    const manifestPath = join(dir, "knowledge.yaml");
    writeFileSync(manifestPath, HASHED_MANIFEST);

    expect(refreshContentHashes(manifestPath)).toEqual(["setup"]);
    const text = readFileSync(manifestPath, "utf8");
    expect(text).toContain("# top-level comment that must survive");
    expect(text).toContain("# inline comment that must survive");
    const digest = createHash("sha256").update("content v1\n").digest("hex");
    expect(text).toContain(digest);
    expect(text).not.toContain("stale-or-placeholder");

    // idempotent: a second refresh changes nothing
    expect(refreshContentHashes(manifestPath)).toEqual([]);
  });

  it("refuses to sign over a malformed content_hash declaration", () => {
    const manifestPath = join(dir, "knowledge.yaml");
    writeFileSync(manifestPath, HASHED_MANIFEST.replace("sha256", "md5"));
    expect(() =>
      signManifestFile({
        manifestPath, keyPath: writeKey(), keyId: "k", updateHashes: true,
      })
    ).toThrow(/algorithm 'md5'/);
  });

  it("refuses non-Ed25519 keys (MTI profile, RFC-0018 §4.2)", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const keyPath = join(dir, "rsa.pem");
    writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
    const manifestPath = join(dir, "knowledge.yaml");
    writeFileSync(manifestPath, "project: test\nversion: 1.0.0\nunits: []\n");
    expect(() =>
      signManifestFile({ manifestPath, keyPath, keyId: "k" })
    ).toThrow(/Ed25519/);
  });
});

describe("kcp sign — ML-DSA-65-Ed25519 hybrid (RFC-0033 §4.6/§5.1, PR B6)", () => {
  const skipIfUnimplemented = isAlgorithmImplemented("ML-DSA-65-Ed25519") ? it : it.skip;

  function writeHybridKey(): string {
    const keyPath = join(dir, "pq-key.json");
    generateKeypairFile({ algorithm: "ML-DSA-65-Ed25519", out: keyPath });
    return keyPath;
  }

  skipIfUnimplemented(
    "round trip: keygen -> sign a real manifest -> the EXISTING, unmodified verifyEnvelope accepts it as 'verified'",
    () => {
      mkdirSync(join(dir, "docs"));
      writeFileSync(join(dir, "docs", "setup.md"), "# Setup\n");
      const manifestPath = join(dir, "knowledge.yaml");
      writeFileSync(manifestPath, HASHED_MANIFEST);

      const result = signManifestFile({
        manifestPath, keyPath: writeHybridKey(), keyId: "pq-org-2027", updateHashes: true,
      });
      expect(result.updatedUnits).toEqual(["setup"]);

      const manifestBytes = readFileSync(manifestPath);
      const sigRaw = readFileSync(result.sigPath);
      const envelope = JSON.parse(sigRaw.toString("utf8"));
      expect(envelope.algorithm).toBe("ML-DSA-65-Ed25519");
      expect(envelope.key_id).toBe("pq-org-2027");
      expect(envelope.public_key).toBe(result.publicKey);

      // The round-trip claim: verification goes through shared/src/signature.ts's
      // own verifyEnvelope — the exact function `kcp render` calls — not a
      // parallel check written for this test.
      const verified = verifyEnvelope(manifestBytes, sigRaw);
      expect(verified.outcome).toBe("verified");
      if (verified.outcome !== "verified") return;
      expect(verified.candidates).toHaveLength(1);
      expect(verified.candidates[0].algorithm).toBe("ML-DSA-65-Ed25519");
      expect(verified.candidates[0].key_id).toBe("pq-org-2027");

      // And the full consumer path: kcp render tiers it `trusted` through an
      // allowlist entry naming the hybrid algorithm (RFC-0033 §8).
      const keysPath = join(dir, "trusted-keys.yaml");
      writeFileSync(keysPath, yaml.dump({
        version: 1,
        keys: [{ key_id: "pq-org-2027", algorithm: "ML-DSA-65-Ed25519", public_key: result.publicKey }],
      }));
      const render = renderManifest({ manifestPath, keysPath, origin: "github.com/testorg/repo" });
      expect(render.ok).toBe(true);
      if (!render.ok) return;
      const doc = yaml.load(render.text) as Record<string, any>;
      expect(doc.trust.tier).toBe("trusted");
      expect(doc.trust.signature.algorithm).toBe("ML-DSA-65-Ed25519");
      expect(doc.trust.signature.key_id).toBe("pq-org-2027");
    }
  );

  skipIfUnimplemented(
    "negative: tampering with the signed manifest after signing makes verifyEnvelope report 'failed'",
    () => {
      const manifestPath = join(dir, "knowledge.yaml");
      writeFileSync(manifestPath, "project: test\nversion: 1.0.0\nunits: []\n");

      const result = signManifestFile({ manifestPath, keyPath: writeHybridKey(), keyId: "pq-org-2027" });
      const sigRaw = readFileSync(result.sigPath);

      // Confirms the signature is over the real manifest bytes, not vestigial:
      // the untampered manifest verifies, the tampered one does not.
      expect(verifyEnvelope(readFileSync(manifestPath), sigRaw).outcome).toBe("verified");

      const tamperedManifest = Buffer.from("project: test\nversion: 1.0.0\nunits: [tampered]\n");
      const tampered = verifyEnvelope(tamperedManifest, sigRaw);
      expect(tampered.outcome).toBe("failed");
    }
  );

  it("refuses a malformed hybrid key file", () => {
    const manifestPath = join(dir, "knowledge.yaml");
    writeFileSync(manifestPath, "project: test\nversion: 1.0.0\nunits: []\n");
    const keyPath = join(dir, "bad-key.json");
    writeFileSync(keyPath, JSON.stringify({ algorithm: "ML-DSA-65-Ed25519", mldsa_private_key: "not-base64-der", ed25519_private_key: "also-bad" }));
    expect(() =>
      signManifestFile({ manifestPath, keyPath, keyId: "k" })
    ).toThrow(/hybrid key file is malformed/);
  });

  // Regression (PR #281 review): the capability check must run before the
  // ML-DSA component is ever parsed, so a key whose Ed25519 component is
  // genuinely well-formed is never misdiagnosed as "malformed" just because
  // this runtime can't parse ML-DSA-65 — it must instead get the actionable
  // "does not implement" error. The ML-DSA component's own bytes below are
  // never valid (this repo defines no "well-formed but runtime unsupported"
  // ML-DSA fixture, since generating one requires an ML-DSA-capable Node in
  // the first place — see writeHybridKey() above), which is exactly the
  // point: the capability check must short-circuit before that component is
  // ever touched, so what's in it must not matter.
  const skipIfImplemented = isAlgorithmImplemented("ML-DSA-65-Ed25519") ? it.skip : it;
  skipIfImplemented(
    "on a runtime without ML-DSA-65 support, a well-formed Ed25519 component reports 'does not implement', never 'malformed'",
    () => {
      const manifestPath = join(dir, "knowledge.yaml");
      writeFileSync(manifestPath, "project: test\nversion: 1.0.0\nunits: []\n");
      const { privateKey: ed25519Key } = generateKeyPairSync("ed25519");
      const ed25519Der = ed25519Key.export({ type: "pkcs8", format: "der" }).toString("base64");
      const keyPath = join(dir, "old-runtime-key.json");
      writeFileSync(
        keyPath,
        JSON.stringify({
          algorithm: "ML-DSA-65-Ed25519",
          mldsa_private_key: Buffer.from("not a real ml-dsa-65 key").toString("base64"),
          ed25519_private_key: ed25519Der,
        })
      );
      expect(() =>
        signManifestFile({ manifestPath, keyPath, keyId: "k" })
      ).toThrow(/does not implement/);
      expect(() =>
        signManifestFile({ manifestPath, keyPath, keyId: "k" })
      ).not.toThrow(/malformed/);
    }
  );

  // Complementary case: once the runtime DOES support ML-DSA-65, a genuinely
  // malformed ML-DSA component must still be reported as malformed (the
  // originally-reported bug's case), even though its Ed25519 sibling is fine.
  skipIfUnimplemented(
    "on a runtime with ML-DSA-65 support, a malformed ML-DSA component is still reported as malformed",
    () => {
      const manifestPath = join(dir, "knowledge.yaml");
      writeFileSync(manifestPath, "project: test\nversion: 1.0.0\nunits: []\n");
      const { privateKey: ed25519Key } = generateKeyPairSync("ed25519");
      const ed25519Der = ed25519Key.export({ type: "pkcs8", format: "der" }).toString("base64");
      const keyPath = join(dir, "bad-mldsa-key.json");
      writeFileSync(
        keyPath,
        JSON.stringify({
          algorithm: "ML-DSA-65-Ed25519",
          mldsa_private_key: Buffer.from("not a real ml-dsa-65 key").toString("base64"),
          ed25519_private_key: ed25519Der,
        })
      );
      expect(() =>
        signManifestFile({ manifestPath, keyPath, keyId: "k" })
      ).toThrow(/hybrid key file is malformed/);
    }
  );
});

describe("kcp sign — dual composition, --additional-key (RFC-0033 §5.2, PR B6b)", () => {
  const skipIfUnimplemented = isAlgorithmImplemented("ML-DSA-65-Ed25519") ? it : it.skip;

  function writeHybridKey(name = "pq-key.json"): string {
    const keyPath = join(dir, name);
    generateKeypairFile({ algorithm: "ML-DSA-65-Ed25519", out: keyPath });
    return keyPath;
  }

  // For the two CLI-level flag/shape-validation tests below (not gated by
  // skipIfUnimplemented, since that validation must hold on every Node
  // version): signDual() rejects on flag pairing or on the top-level
  // algorithm's SHAPE before it ever reads or parses either key file's
  // actual content (loadEdDSAKey/loadHybridKey are only reached once those
  // checks pass) — see sign.ts's signDual(). So a hand-written JSON file in
  // the same shape `kcp keygen --algorithm ML-DSA-65-Ed25519` produces
  // (algorithm/mldsa_private_key/ed25519_private_key, RFC-0033 §4.6/PR B6),
  // with placeholder non-cryptographic base64 content, exercises the exact
  // same validation path as a real key — without requiring a real ML-DSA-65
  // keygen (writeHybridKey() above), which needs Node >=24.8 and is what
  // made these two tests fail on Node 20/22 (this was a test-fixture gap,
  // not a product bug: the validation itself has no such requirement).
  function writeSyntheticHybridKeyFile(name = "pq-key.json"): string {
    const keyPath = join(dir, name);
    writeFileSync(keyPath, JSON.stringify({
      algorithm: "ML-DSA-65-Ed25519",
      mldsa_private_key: Buffer.from("synthetic-placeholder-mldsa-key-material").toString("base64"),
      ed25519_private_key: Buffer.from("synthetic-placeholder-ed25519-key-material").toString("base64"),
    }));
    return keyPath;
  }

  function writeManifest(): string {
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "setup.md"), "# Setup\n");
    const manifestPath = join(dir, "knowledge.yaml");
    writeFileSync(manifestPath, HASHED_MANIFEST);
    return manifestPath;
  }

  skipIfUnimplemented(
    "round trip: keygen both key types, dual-sign a real manifest, the EXISTING, unmodified " +
      "verifyEnvelope reports BOTH components correctly (top verified via EdDSA, additional via the hybrid)",
    () => {
      const manifestPath = writeManifest();

      const result = signManifestFile({
        manifestPath,
        keyPath: writeKey(),
        keyId: "cantara-repos-2026",
        additionalKeyPath: writeHybridKey(),
        additionalKeyId: "cantara-repos-2027-pq",
        updateHashes: true,
      });
      expect(result.updatedUnits).toEqual(["setup"]);
      expect(result.keyId).toBe("cantara-repos-2026");
      expect(result.additional).toBeDefined();
      expect(result.additional?.keyId).toBe("cantara-repos-2027-pq");

      const envelope = JSON.parse(readFileSync(result.sigPath, "utf8"));
      expect(envelope.algorithm).toBe("EdDSA");
      expect(envelope.key_id).toBe("cantara-repos-2026");
      expect(envelope.public_key).toBe(result.publicKey);
      expect(envelope.additional_signatures).toHaveLength(1);
      expect(envelope.additional_signatures[0].algorithm).toBe("ML-DSA-65-Ed25519");
      expect(envelope.additional_signatures[0].key_id).toBe("cantara-repos-2027-pq");
      expect(envelope.additional_signatures[0].public_key).toBe(result.additional?.publicKey);

      // The round-trip claim: verification goes through shared/src/signature.ts's
      // own verifyEnvelope — the exact function `kcp render` calls — not a
      // parallel check written for this test, and it is not modified by this PR.
      const manifestBytes = readFileSync(manifestPath);
      const sigRaw = readFileSync(result.sigPath);
      const verified = verifyEnvelope(manifestBytes, sigRaw);
      expect(verified.outcome).toBe("verified");
      if (verified.outcome !== "verified") return;
      expect(verified.unsupported).toEqual([]);
      expect(verified.candidates).toHaveLength(2);

      const top = verified.candidates.find((c) => c.isTop);
      const additional = verified.candidates.find((c) => !c.isTop);
      expect(top?.algorithm).toBe("EdDSA");
      expect(top?.key_id).toBe("cantara-repos-2026");
      expect(additional?.algorithm).toBe("ML-DSA-65-Ed25519");
      expect(additional?.key_id).toBe("cantara-repos-2027-pq");

      // And the full consumer path: both keys allowlisted and scoped — the
      // hybrid candidate's scope quantum-safe pins the origin (RFC-0033 §6.2)
      // and determines the tier (§5.4), while the EdDSA signature keeps every
      // pre-RFC-0033 consumer that ignores additional_signatures working.
      const ORIGIN = "github.com/testorg/pqc-dual-sign";
      const keysPath = join(dir, "trusted-keys.yaml");
      writeFileSync(keysPath, yaml.dump({
        version: 1,
        keys: [
          { key_id: "cantara-repos-2026", algorithm: "EdDSA", public_key: result.publicKey,
            scope: { domains: [ORIGIN] } },
          { key_id: "cantara-repos-2027-pq", algorithm: "ML-DSA-65-Ed25519",
            public_key: result.additional?.publicKey, scope: { domains: [ORIGIN] } },
        ],
      }));
      const render = renderManifest({ manifestPath, keysPath, origin: ORIGIN });
      expect(render.ok).toBe(true);
      if (!render.ok) return;
      const doc = yaml.load(render.text) as Record<string, any>;
      expect(doc.trust.tier).toBe("trusted");
      expect(doc.trust.quantum_safe_pinned).toBe(true);
      expect(doc.trust.signature.algorithm).toBe("ML-DSA-65-Ed25519");
      expect(doc.trust.signature.key_id).toBe("cantara-repos-2027-pq");
      expect(doc.trust.signature.quantum_safe).toBe(true);
      // The EdDSA top-level signature is still reported, as `additional`
      // (RFC-0032 §8 / RFC-0033 §9) — not dropped because the hybrid
      // candidate determined the tier.
      expect(doc.trust.signature.additional).toEqual([
        { key_id: "cantara-repos-2026", algorithm: "EdDSA", quantum_safe: false, status: "valid" },
      ]);
    }
  );

  skipIfUnimplemented(
    "tamper independence: damaging ONLY the top-level EdDSA signature still reports the hybrid " +
      "additional candidate as verified (RFC-0032 §6's additional_signatures independence)",
    () => {
      const manifestPath = writeManifest();
      const result = signManifestFile({
        manifestPath,
        keyPath: writeKey(),
        keyId: "ed-key",
        additionalKeyPath: writeHybridKey(),
        additionalKeyId: "hybrid-key",
      });
      const envelope = JSON.parse(readFileSync(result.sigPath, "utf8"));
      // Flip one base64 character in the top-level signature only.
      const sigBytes = Buffer.from(envelope.signature, "base64");
      sigBytes[sigBytes.length - 1] ^= 0xff;
      envelope.signature = sigBytes.toString("base64");
      writeFileSync(result.sigPath, JSON.stringify(envelope));

      const manifestBytes = readFileSync(manifestPath);
      const verified = verifyEnvelope(manifestBytes, readFileSync(result.sigPath));
      // RFC-0032 §6.3: "The top-level signature is never skipped. If the
      // verifier cannot verify it, the tier is `failed`, whatever the
      // additional entries contain" — so the ENVELOPE outcome is `failed`,
      // but the point of this test is that it is failed because of the top
      // level specifically, not because the hybrid half is somehow also
      // broken by a change to an entirely different signature.
      expect(verified.outcome).toBe("failed");

      // Confirm the hybrid half, taken on its own (as `additional_signatures`
      // alone, the shape RFC-0032 §6.2 defines it to be verified in), still
      // verifies — i.e. damaging the EdDSA half did not touch it.
      const hybridOnly = JSON.parse(JSON.stringify(envelope.additional_signatures[0]));
      const hybridOnlyVerified = verifyEnvelope(
        manifestBytes,
        Buffer.from(JSON.stringify(hybridOnly))
      );
      expect(hybridOnlyVerified.outcome).toBe("verified");
    }
  );

  skipIfUnimplemented(
    "tamper independence: damaging ONLY the additional hybrid signature fails the whole envelope, " +
      "while the top-level EdDSA signature on its own (without the broken entry) still verifies " +
      "(RFC-0032 §6's additional_signatures independence, the other direction)",
    () => {
      const manifestPath = writeManifest();
      const result = signManifestFile({
        manifestPath,
        keyPath: writeKey(),
        keyId: "ed-key",
        additionalKeyPath: writeHybridKey(),
        additionalKeyId: "hybrid-key",
      });
      const envelope = JSON.parse(readFileSync(result.sigPath, "utf8"));
      const topOnlySigRaw = Buffer.from(JSON.stringify({
        key_id: envelope.key_id, algorithm: envelope.algorithm,
        public_key: envelope.public_key, signature: envelope.signature,
      }));
      const manifestBytes = readFileSync(manifestPath);
      // The untouched top-level signature verifies on its own.
      expect(verifyEnvelope(manifestBytes, topOnlySigRaw).outcome).toBe("verified");

      // Now damage only the additional hybrid signature in the full envelope.
      const sigBytes = Buffer.from(envelope.additional_signatures[0].signature, "base64");
      sigBytes[sigBytes.length - 1] ^= 0xff;
      envelope.additional_signatures[0].signature = sigBytes.toString("base64");
      writeFileSync(result.sigPath, JSON.stringify(envelope));

      // RFC-0032 §6.3: "Every additional entry whose algorithm the verifier
      // implements is verified. If one of them fails ... the tier is
      // `failed`" — even though the top-level EdDSA signature by itself is
      // fine (just confirmed above).
      const verified = verifyEnvelope(manifestBytes, readFileSync(result.sigPath));
      expect(verified.outcome).toBe("failed");
    }
  );

  skipIfUnimplemented(
    "refuses to produce a dual signature when the hybrid key's Ed25519 component is the same key " +
      "as the top-level EdDSA key (RFC-0033 §5.3 key independence)",
    () => {
      const manifestPath = writeManifest();
      const { privateKey: sharedEd25519 } = generateKeyPairSync("ed25519");
      const edKeyPath = join(dir, "shared.pem");
      writeFileSync(edKeyPath, sharedEd25519.export({ type: "pkcs8", format: "pem" }));

      // Build a hybrid key file whose Ed25519 component is literally the
      // same key as edKeyPath, using real ML-DSA-65 keygen for the other
      // half (keygen.ts always generates an independent one; this
      // hand-assembles a key file to deliberately violate §5.3 for the test).
      const { privateKey: mldsaPrivateKey } = generateKeyPairSync("ml-dsa-65");
      const hybridKeyPath = join(dir, "reused.hybrid.json");
      writeFileSync(hybridKeyPath, JSON.stringify({
        algorithm: "ML-DSA-65-Ed25519",
        mldsa_private_key: (mldsaPrivateKey.export({ type: "pkcs8", format: "der" }) as Buffer).toString("base64"),
        ed25519_private_key: (sharedEd25519.export({ type: "pkcs8", format: "der" }) as Buffer).toString("base64"),
      }));

      expect(() =>
        signManifestFile({
          manifestPath, keyPath: edKeyPath, keyId: "ed-key",
          additionalKeyPath: hybridKeyPath, additionalKeyId: "hybrid-key",
        })
      ).toThrow(/RFC-0033 §5.3/);
    }
  );

  it("refuses --additional-key without an id (programmatic call, mirrors the CLI's own flag pairing)", () => {
    const manifestPath = writeManifest();
    expect(() =>
      signManifestFile({
        manifestPath, keyPath: writeKey(), keyId: "ed-key",
        additionalKeyPath: writeSyntheticHybridKeyFile(),
      })
    ).toThrow(/--additional-key-id/);
  });

  it("refuses --additional-key-id without a path (the other direction of the CLI's flag pairing) " +
    "instead of silently dropping it and falling back to single-signature EdDSA", () => {
    const manifestPath = writeManifest();
    expect(() =>
      signManifestFile({
        manifestPath, keyPath: writeKey(), keyId: "ed-key",
        additionalKeyId: "hybrid-key",
      })
    ).toThrow(/--additional-key/);
  });

  it("refuses a hybrid top-level --key combined with --additional-key (RFC-0032 §6.2 rule 1)", () => {
    const manifestPath = writeManifest();
    expect(() =>
      signManifestFile({
        manifestPath, keyPath: writeSyntheticHybridKeyFile("top.hybrid.json"), keyId: "hybrid-top",
        additionalKeyPath: writeSyntheticHybridKeyFile("additional.hybrid.json"), additionalKeyId: "hybrid-additional",
      })
    ).toThrow(/top-level algorithm to be EdDSA/);
  });

  it("refuses an --additional-key that is not a hybrid key file", () => {
    const manifestPath = writeManifest();
    expect(() =>
      signManifestFile({
        manifestPath, keyPath: writeKey(), keyId: "ed-key",
        additionalKeyPath: writeKey(), additionalKeyId: "another-ed-key",
      })
    ).toThrow(/must be a hybrid key file/);
  });
});

describe("kcp validate: content_hash (RFC-0019 §3.1)", () => {
  it("recomputes and errors on a stale hash, passes a fresh one", () => {
    mkdirSync(join(dir, "docs"));
    writeFileSync(join(dir, "docs", "setup.md"), "content\n");
    const digest = createHash("sha256").update("content\n").digest("hex");
    const manifestPath = join(dir, "knowledge.yaml");
    writeFileSync(manifestPath, `project: test
version: 1.0.0
units:
  - id: setup
    path: docs/setup.md
    intent: "Docs"
    scope: project
    audience: [agent]
    content_hash:
      algorithm: sha256
      value: "${digest}"
`);
    const fresh = validate(parseFile(manifestPath), dir);
    expect(fresh.errors.filter((e) => e.includes("content_hash"))).toEqual([]);

    writeFileSync(join(dir, "docs", "setup.md"), "edited\n");
    const stale = validate(parseFile(manifestPath), dir);
    expect(stale.errors.some((e) => e.includes("does not match content on disk"))).toBe(true);
  });

  it("errors on bad algorithm and non-hex value", () => {
    const manifestPath = join(dir, "knowledge.yaml");
    writeFileSync(manifestPath, `project: test
version: 1.0.0
units:
  - id: a
    path: docs/a.md
    intent: "Docs"
    scope: project
    audience: [agent]
    content_hash:
      algorithm: md5
      value: "abc"
  - id: b
    path: docs/b.md
    intent: "Docs"
    scope: project
    audience: [agent]
    content_hash:
      algorithm: sha256
      value: "not hex!"
`);
    const result = validate(parseFile(manifestPath), dir);
    expect(result.errors.some((e) => e.includes("content_hash.algorithm"))).toBe(true);
    expect(result.errors.some((e) => e.includes("hex digest"))).toBe(true);
  });
});
