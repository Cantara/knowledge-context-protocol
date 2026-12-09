// Tests for kcp sign (RFC-0018 §4.2 detached profile, RFC-0019 §3.1 hash refresh,
// RFC-0033 §4.6/§5.1 hybrid detached profile — PR B6)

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
