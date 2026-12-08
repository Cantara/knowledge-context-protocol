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
}
