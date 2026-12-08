package no.cantara.kcp.mcp;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.util.Base64;

import static org.junit.jupiter.api.Assertions.*;

/**
 * Unit tests for KcpIntegrity — RFC-0018/0019 signature + content_hash gate.
 *
 * Previously this logic had no dedicated unit test in Java at all (only indirect
 * coverage via ServingConformanceTest's shared fixtures). Mirrors the TypeScript
 * (integrity.test.ts) and Python (test_integrity.py) suites so the three bridges
 * carry equivalent coverage, not just equivalent production code.
 */
class KcpIntegrityTest {

    private static String b64(byte[] bytes) {
        return Base64.getEncoder().encodeToString(bytes);
    }

    private static byte[] signEd25519(Path manifestPath, KeyPair pair) throws Exception {
        Signature signer = Signature.getInstance("Ed25519");
        signer.initSign(pair.getPrivate());
        signer.update(Files.readAllBytes(manifestPath));
        return signer.sign();
    }

    private static String writeSig(Path manifestPath, String keyId, String algorithm,
                                    byte[] publicKeyDer, byte[] signature) throws Exception {
        String sig = String.format(
            "{\"key_id\":\"%s\",\"algorithm\":\"%s\",\"public_key\":\"%s\",\"signature\":\"%s\"}",
            keyId, algorithm, b64(publicKeyDer), b64(signature));
        Files.writeString(manifestPath.resolveSibling(manifestPath.getFileName() + ".sig"), sig);
        return sig;
    }

    @Test void isUnsignedWhenNoSigFile(@TempDir Path dir) throws Exception {
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");
        var status = KcpIntegrity.verifyManifestSignature(manifestPath, dir.resolve("nonexistent-keys.yaml"));
        assertEquals(KcpIntegrity.Tier.UNSIGNED, status.tier());
    }

    @Test void isTrustedWhenSignatureValidAndKeyAllowlisted(@TempDir Path dir) throws Exception {
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair pair = kpg.generateKeyPair();
        byte[] pubDer = pair.getPublic().getEncoded();
        byte[] sig = signEd25519(manifestPath, pair);
        writeSig(manifestPath, "test-key-1", "EdDSA", pubDer, sig);

        Path keysPath = dir.resolve("trusted-keys.yaml");
        Files.writeString(keysPath,
            "keys:\n  - key_id: test-key-1\n    public_key: \"" + b64(pubDer) + "\"\n");

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, keysPath);
        assertEquals(KcpIntegrity.Tier.TRUSTED, status.tier());
    }

    @Test void isKnownWhenSignatureValidButKeyNotAllowlisted(@TempDir Path dir) throws Exception {
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair pair = kpg.generateKeyPair();
        byte[] sig = signEd25519(manifestPath, pair);
        writeSig(manifestPath, "test-key-1", "EdDSA", pair.getPublic().getEncoded(), sig);

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, dir.resolve("nonexistent-keys.yaml"));
        assertEquals(KcpIntegrity.Tier.KNOWN, status.tier());
    }

    @Test void failsClosedWhenManifestEditedAfterSigning(@TempDir Path dir) throws Exception {
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair pair = kpg.generateKeyPair();
        byte[] pubDer = pair.getPublic().getEncoded();
        byte[] sig = signEd25519(manifestPath, pair);
        writeSig(manifestPath, "test-key-1", "EdDSA", pubDer, sig);

        Path keysPath = dir.resolve("trusted-keys.yaml");
        Files.writeString(keysPath,
            "keys:\n  - key_id: test-key-1\n    public_key: \"" + b64(pubDer) + "\"\n");

        // Attacker edits the manifest after it was signed, without re-signing.
        Files.writeString(manifestPath, "project: x\nunits:\n  - id: injected\n");

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, keysPath);
        assertEquals(KcpIntegrity.Tier.FAILED, status.tier());
    }

    @Test void failsClosedOnUnparseableSigFile(@TempDir Path dir) throws Exception {
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");
        Files.writeString(manifestPath.resolveSibling(manifestPath.getFileName() + ".sig"), "not json");

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, dir.resolve("nonexistent-keys.yaml"));
        assertEquals(KcpIntegrity.Tier.FAILED, status.tier());
    }

    @Test void failsClosedOnCryptographicallyValidNonEdDsaSignature(@TempDir Path dir) throws Exception {
        // RFC-0018 S4.2 makes EdDSA the only mandatory-to-implement algorithm. A manifest
        // "signed" with an otherwise-valid ECDSA P-256 signature must never reach KNOWN or
        // TRUSTED, even though the cryptography itself checks out, and even though the .sig
        // file dishonestly claims algorithm: EdDSA. Java's defense here is structural: parsing
        // P-256 DER bytes via KeyFactory.getInstance("Ed25519") throws, since the key formats
        // are incompatible -- confirmed by this test, not assumed from reading the source.
        // Same gap found and fixed in the TypeScript bridge on 2026-12-08.
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("EC");
        kpg.initialize(new ECGenParameterSpec("secp256r1"));
        KeyPair pair = kpg.generateKeyPair();

        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(pair.getPrivate());
        signer.update(Files.readAllBytes(manifestPath));
        byte[] sig = signer.sign();

        writeSig(manifestPath, "p256-key-1", "EdDSA", pair.getPublic().getEncoded(), sig);

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, dir.resolve("nonexistent-keys.yaml"));
        assertEquals(KcpIntegrity.Tier.FAILED, status.tier());
    }

    @Test void failsClosedWhenAlgorithmFieldDeclaresNonEdDsaValue(@TempDir Path dir) throws Exception {
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("RSA");
        kpg.initialize(2048);
        KeyPair pair = kpg.generateKeyPair();

        Signature signer = Signature.getInstance("SHA256withRSA");
        signer.initSign(pair.getPrivate());
        signer.update(Files.readAllBytes(manifestPath));
        byte[] sig = signer.sign();

        writeSig(manifestPath, "rsa-key-1", "RS256", pair.getPublic().getEncoded(), sig);

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, dir.resolve("nonexistent-keys.yaml"));
        assertEquals(KcpIntegrity.Tier.FAILED, status.tier());
    }

    // ---- RFC-0032 regression coverage -------------------------------------------------

    @Test void failsClosedWhenAlgorithmCaseDiffersFromRegisteredName(@TempDir Path dir) throws Exception {
        // RFC-0032 S5.2: "Comparison of algorithm is exact. eddsa, ED25519 and Ed25519
        // are not registered names." Dispatch is now table-driven (point 2 of PR A5);
        // this guards against a table-driven rewrite silently becoming case-insensitive.
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair pair = kpg.generateKeyPair();
        byte[] sig = signEd25519(manifestPath, pair);
        writeSig(manifestPath, "test-key-1", "eddsa", pair.getPublic().getEncoded(), sig);

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, dir.resolve("nonexistent-keys.yaml"));
        assertEquals(KcpIntegrity.Tier.FAILED, status.tier());
    }

    @Test void failsClosedOnSigFileWrittenInYamlSyntax(@TempDir Path dir) throws Exception {
        // RFC-0032 S3.3 rule 3 / S9.2: ".sig in YAML syntax" was accepted by Java before
        // this PR (Appendix A row R18) because KcpIntegrity parsed the envelope with
        // SnakeYAML; it must now be malformed (FAILED), the same as the other three
        // verifiers that already used a JSON-only parser.
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair pair = kpg.generateKeyPair();
        byte[] sig = signEd25519(manifestPath, pair);
        String yaml = "key_id: test-key-1\n"
                + "algorithm: EdDSA\n"
                + "public_key: \"" + b64(pair.getPublic().getEncoded()) + "\"\n"
                + "signature: \"" + b64(sig) + "\"\n";
        Files.writeString(manifestPath.resolveSibling(manifestPath.getFileName() + ".sig"), yaml);

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, dir.resolve("nonexistent-keys.yaml"));
        assertEquals(KcpIntegrity.Tier.FAILED, status.tier());
    }

    @Test void failsClosedOnStrayCharactersAfterBase64Signature(@TempDir Path dir) throws Exception {
        // RFC-0032 S3.3 rule 7 / Appendix A row R11: non-alphabet characters appended
        // after the base64 `signature` were already refused by Java before this PR
        // (unlike the TS/CLI/Python bridges at the time) -- RFC-0032 confirms that
        // refusal is the correct, required behaviour, not a pre-existing bug to fix.
        // Regression-guards that the new strict parser keeps refusing it.
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair pair = kpg.generateKeyPair();
        byte[] sig = signEd25519(manifestPath, pair);
        String withGarbage = String.format(
                "{\"key_id\":\"test-key-1\",\"algorithm\":\"EdDSA\",\"public_key\":\"%s\",\"signature\":\"%s!!\"}",
                b64(pair.getPublic().getEncoded()), b64(sig));
        Files.writeString(manifestPath.resolveSibling(manifestPath.getFileName() + ".sig"), withGarbage);

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, dir.resolve("nonexistent-keys.yaml"));
        assertEquals(KcpIntegrity.Tier.FAILED, status.tier());
    }

    @Test void failsClosedOnAbsentKeyId(@TempDir Path dir) throws Exception {
        // RFC-0032 S3.3 rule 6 / S14 Q1: absent key_id is now malformed, where
        // previously (Appendix A row R9) Java alone returned KNOWN via an explicit
        // null-guard and TS/CLI/Python returned TRUSTED by joining null against an
        // allowlist entry that also lacked key_id. Under RFC-0032 that scenario can no
        // longer be reached at all: the envelope itself is malformed before the
        // allowlist is ever consulted.
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair pair = kpg.generateKeyPair();
        byte[] sig = signEd25519(manifestPath, pair);
        String noKeyId = String.format(
                "{\"algorithm\":\"EdDSA\",\"public_key\":\"%s\",\"signature\":\"%s\"}",
                b64(pair.getPublic().getEncoded()), b64(sig));
        Files.writeString(manifestPath.resolveSibling(manifestPath.getFileName() + ".sig"), noKeyId);

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, dir.resolve("nonexistent-keys.yaml"));
        assertEquals(KcpIntegrity.Tier.FAILED, status.tier());
    }

    @Test void isKnownWhenAllowlistEntryNamesADifferentAlgorithm(@TempDir Path dir) throws Exception {
        // RFC-0032 S5.3 allowlist binding (point 3 of PR A5): key_id, algorithm and
        // public_key are one unit. Before this PR, Java's allowlist join ignored
        // `algorithm` entirely (RFC-0032 S1.4: "the allowlist's algorithm field is
        // decoration") -- an entry naming a different algorithm for the same key_id/
        // public_key would have matched and produced TRUSTED. It must now produce KNOWN.
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair pair = kpg.generateKeyPair();
        byte[] pubDer = pair.getPublic().getEncoded();
        byte[] sig = signEd25519(manifestPath, pair);
        writeSig(manifestPath, "test-key-1", "EdDSA", pubDer, sig);

        Path keysPath = dir.resolve("trusted-keys.yaml");
        Files.writeString(keysPath,
                "keys:\n  - key_id: test-key-1\n    algorithm: SomeOtherAlgorithm\n    public_key: \"" + b64(pubDer) + "\"\n");

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, keysPath);
        assertEquals(KcpIntegrity.Tier.KNOWN, status.tier());
    }

    @Test void isTrustedWhenAllowlistEntryExplicitlyNamesEdDsa(@TempDir Path dir) throws Exception {
        // The matching-algorithm counterpart of the previous test: an explicit
        // `algorithm: EdDSA` entry must still match (S5.3's join is on equality, not on
        // the field being present).
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair pair = kpg.generateKeyPair();
        byte[] pubDer = pair.getPublic().getEncoded();
        byte[] sig = signEd25519(manifestPath, pair);
        writeSig(manifestPath, "test-key-1", "EdDSA", pubDer, sig);

        Path keysPath = dir.resolve("trusted-keys.yaml");
        Files.writeString(keysPath,
                "keys:\n  - key_id: test-key-1\n    algorithm: EdDSA\n    public_key: \"" + b64(pubDer) + "\"\n");

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, keysPath);
        assertEquals(KcpIntegrity.Tier.TRUSTED, status.tier());
    }

    @Test void additionalSignatureCanDetermineTrustedTierWhenTopLevelKeyIsUnknown(@TempDir Path dir) throws Exception {
        // RFC-0032 S6/S9.3: a producer rotating keys signs with the old key at the top
        // level and the new key in additional_signatures. A verifier that implements
        // this PR reaches TRUSTED through either key.
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");
        byte[] manifestBytes = Files.readAllBytes(manifestPath);

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair topPair = kpg.generateKeyPair(); // unknown to the allowlist
        KeyPair additionalPair = kpg.generateKeyPair(); // the one allowlisted key

        byte[] topSig = signEd25519(manifestPath, topPair);
        Signature additionalSigner = Signature.getInstance("Ed25519");
        additionalSigner.initSign(additionalPair.getPrivate());
        additionalSigner.update(manifestBytes);
        byte[] additionalSig = additionalSigner.sign();

        String envelope = String.format(
                "{\"key_id\":\"old-key\",\"algorithm\":\"EdDSA\",\"public_key\":\"%s\",\"signature\":\"%s\","
                        + "\"additional_signatures\":[{\"key_id\":\"new-key\",\"algorithm\":\"EdDSA\","
                        + "\"public_key\":\"%s\",\"signature\":\"%s\"}]}",
                b64(topPair.getPublic().getEncoded()), b64(topSig),
                b64(additionalPair.getPublic().getEncoded()), b64(additionalSig));
        Files.writeString(manifestPath.resolveSibling(manifestPath.getFileName() + ".sig"), envelope);

        Path keysPath = dir.resolve("trusted-keys.yaml");
        Files.writeString(keysPath,
                "keys:\n  - key_id: new-key\n    public_key: \"" + b64(additionalPair.getPublic().getEncoded()) + "\"\n");

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, keysPath);
        assertEquals(KcpIntegrity.Tier.TRUSTED, status.tier());
        assertEquals("new-key", status.keyId());
    }

    @Test void failsClosedWhenAnAdditionalSignatureIsTampered(@TempDir Path dir) throws Exception {
        // RFC-0032 S6.3: "Every additional entry whose algorithm the verifier
        // implements is verified. If one of them fails ... the tier is failed" --
        // even though the top-level signature on its own is perfectly good.
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair topPair = kpg.generateKeyPair();
        KeyPair additionalPair = kpg.generateKeyPair();
        byte[] topSig = signEd25519(manifestPath, topPair);
        byte[] tamperedAdditionalSig = signEd25519(manifestPath, additionalPair);
        tamperedAdditionalSig[0] ^= 0x01;

        String envelope = String.format(
                "{\"key_id\":\"top-key\",\"algorithm\":\"EdDSA\",\"public_key\":\"%s\",\"signature\":\"%s\","
                        + "\"additional_signatures\":[{\"key_id\":\"bad-additional-key\",\"algorithm\":\"EdDSA\","
                        + "\"public_key\":\"%s\",\"signature\":\"%s\"}]}",
                b64(topPair.getPublic().getEncoded()), b64(topSig),
                b64(additionalPair.getPublic().getEncoded()), b64(tamperedAdditionalSig));
        Files.writeString(manifestPath.resolveSibling(manifestPath.getFileName() + ".sig"), envelope);

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, dir.resolve("nonexistent-keys.yaml"));
        assertEquals(KcpIntegrity.Tier.FAILED, status.tier());
    }

    @Test void unsupportedAdditionalAlgorithmIsIgnoredNotFatal(@TempDir Path dir) throws Exception {
        // RFC-0032 S6.3: an additional candidate naming an algorithm this runtime does
        // not implement is "recorded as unsupported and surfaced ... It is never
        // dropped silently, and it never contributes to the tier" -- in particular, it
        // must not make an otherwise-good envelope FAILED. No second algorithm is
        // registered in Track A, so any name other than "EdDSA" is unsupported here.
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair pair = kpg.generateKeyPair();
        byte[] pubDer = pair.getPublic().getEncoded();
        byte[] sig = signEd25519(manifestPath, pair);

        String envelope = String.format(
                "{\"key_id\":\"test-key-1\",\"algorithm\":\"EdDSA\",\"public_key\":\"%s\",\"signature\":\"%s\","
                        + "\"additional_signatures\":[{\"key_id\":\"future-key\",\"algorithm\":\"ML-DSA-65\","
                        + "\"public_key\":\"%s\",\"signature\":\"%s\"}]}",
                b64(pubDer), b64(sig), b64(pubDer), b64(sig));
        Files.writeString(manifestPath.resolveSibling(manifestPath.getFileName() + ".sig"), envelope);

        Path keysPath = dir.resolve("trusted-keys.yaml");
        Files.writeString(keysPath, "keys:\n  - key_id: test-key-1\n    public_key: \"" + b64(pubDer) + "\"\n");

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, keysPath);
        assertEquals(KcpIntegrity.Tier.TRUSTED, status.tier());
    }

    @Test void additionalSignaturesWithTooManyEntriesIsMalformed(@TempDir Path dir) throws Exception {
        // RFC-0032 S6.2 rule 2: more than 4 elements is malformed, independent of
        // whether each element is individually well-formed.
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair pair = kpg.generateKeyPair();
        byte[] pubDer = pair.getPublic().getEncoded();
        byte[] sig = signEd25519(manifestPath, pair);
        String element = String.format(
                "{\"key_id\":\"k\",\"algorithm\":\"EdDSA\",\"public_key\":\"%s\",\"signature\":\"%s\"}",
                b64(pubDer), b64(sig));
        String fiveElements = String.join(",", element, element, element, element, element);
        String envelope = String.format(
                "{\"key_id\":\"test-key-1\",\"algorithm\":\"EdDSA\",\"public_key\":\"%s\",\"signature\":\"%s\","
                        + "\"additional_signatures\":[%s]}",
                b64(pubDer), b64(sig), fiveElements);
        Files.writeString(manifestPath.resolveSibling(manifestPath.getFileName() + ".sig"), envelope);

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, dir.resolve("nonexistent-keys.yaml"));
        assertEquals(KcpIntegrity.Tier.FAILED, status.tier());
    }
}
