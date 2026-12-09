package no.cantara.kcp.mcp;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.util.Base64;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * RFC-0033 S5.4 (revising RFC-0032 S5.4): the candidate that determines the
 * tier/report is the first verified candidate, envelope order, that has
 * allowlist standing AND is quantum-safe — even when an earlier (top-level)
 * candidate also has standing. This bridge has no scope pin to enforce
 * (RFC-0033 S6.5 confines the pin itself to the renderer), but must still
 * rank candidates the same way {@code kcp render} does and the Python bridge
 * does, so {@code SignatureStatus.algorithm()}/{@code .quantumSafe()} agree
 * across all three implementations for the same envelope.
 */
class KcpQuantumSafeDeterminingCandidateTest {

    private static final Path VECTORS_FILE = Path.of("../../conformance/vectors/signature/ml-dsa-65-ed25519.json");
    private static final ObjectMapper JSON = new ObjectMapper();

    private static JsonNode kcpValidVector() throws IOException {
        JsonNode root = JSON.readTree(Files.readString(VECTORS_FILE));
        for (JsonNode v : root.get("vectors")) {
            if ("kcp-valid".equals(v.get("name").asText())) {
                return v;
            }
        }
        throw new AssertionError("vector 'kcp-valid' not found in " + VECTORS_FILE);
    }

    private static String b64(byte[] bytes) {
        return Base64.getEncoder().encodeToString(bytes);
    }

    @Test
    void hybridAdditionalCandidateDeterminesTierOverStandingEdDsaTopLevel(@TempDir Path dir) throws Exception {
        assumeAlgorithmImplemented();

        JsonNode vector = kcpValidVector();
        byte[] manifestBytes = Base64.getDecoder().decode(vector.get("message_b64").asText());
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.write(manifestPath, manifestBytes);

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair topPair = kpg.generateKeyPair();
        Signature signer = Signature.getInstance("Ed25519");
        signer.initSign(topPair.getPrivate());
        signer.update(manifestBytes);
        byte[] topSignature = signer.sign();
        String topPublicKeyB64 = b64(topPair.getPublic().getEncoded());

        String sig = String.format(
            "{\"key_id\":\"top-key\",\"algorithm\":\"EdDSA\",\"public_key\":\"%s\",\"signature\":\"%s\"," +
                "\"additional_signatures\":[{\"key_id\":\"pq-key\",\"algorithm\":\"ML-DSA-65-Ed25519\"," +
                "\"public_key\":\"%s\",\"signature\":\"%s\"}]}",
            topPublicKeyB64, b64(topSignature),
            vector.get("public_key").asText(), vector.get("signature").asText());
        Files.writeString(manifestPath.resolveSibling(manifestPath.getFileName() + ".sig"), sig);

        // BOTH keys allowlisted — the top-level EdDSA key has standing on
        // its own, exactly like the hybrid additional key.
        Path keysPath = dir.resolve("trusted-keys.yaml");
        Files.writeString(keysPath,
            "keys:\n" +
                "  - key_id: top-key\n    public_key: \"" + topPublicKeyB64 + "\"\n" +
                "  - key_id: pq-key\n    algorithm: ML-DSA-65-Ed25519\n    public_key: \""
                + vector.get("public_key").asText() + "\"\n");

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, keysPath);
        assertEquals(KcpIntegrity.Tier.TRUSTED, status.tier());
        // The hybrid candidate determines the tier, even though it comes
        // SECOND in the envelope and the top-level EdDSA key also has
        // standing on its own.
        assertEquals("pq-key", status.keyId());
        assertEquals("ML-DSA-65-Ed25519", status.algorithm());
        assertTrue(status.quantumSafe());
    }

    @Test
    void edDsaOnlyReportsQuantumSafeFalse(@TempDir Path dir) throws Exception {
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair pair = kpg.generateKeyPair();
        Signature signer = Signature.getInstance("Ed25519");
        signer.initSign(pair.getPrivate());
        signer.update(Files.readAllBytes(manifestPath));
        byte[] signature = signer.sign();
        String publicKeyB64 = b64(pair.getPublic().getEncoded());

        String sig = String.format(
            "{\"key_id\":\"test-key-1\",\"algorithm\":\"EdDSA\",\"public_key\":\"%s\",\"signature\":\"%s\"}",
            publicKeyB64, b64(signature));
        Files.writeString(manifestPath.resolveSibling(manifestPath.getFileName() + ".sig"), sig);

        Path keysPath = dir.resolve("trusted-keys.yaml");
        Files.writeString(keysPath, "keys:\n  - key_id: test-key-1\n    public_key: \"" + publicKeyB64 + "\"\n");

        var status = KcpIntegrity.verifyManifestSignature(manifestPath, keysPath);
        assertEquals(KcpIntegrity.Tier.TRUSTED, status.tier());
        assertEquals("EdDSA", status.algorithm());
        assertFalse(status.quantumSafe());
    }

    @Test
    void knownTierAlsoReportsAlgorithmAndQuantumSafe(@TempDir Path dir) throws Exception {
        Path manifestPath = dir.resolve("knowledge.yaml");
        Files.writeString(manifestPath, "project: x\n");

        KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
        KeyPair pair = kpg.generateKeyPair();
        Signature signer = Signature.getInstance("Ed25519");
        signer.initSign(pair.getPrivate());
        signer.update(Files.readAllBytes(manifestPath));
        byte[] signature = signer.sign();

        String sig = String.format(
            "{\"key_id\":\"test-key-1\",\"algorithm\":\"EdDSA\",\"public_key\":\"%s\",\"signature\":\"%s\"}",
            b64(pair.getPublic().getEncoded()), b64(signature));
        Files.writeString(manifestPath.resolveSibling(manifestPath.getFileName() + ".sig"), sig);

        // No allowlist entry at all -> known, not trusted.
        var status = KcpIntegrity.verifyManifestSignature(manifestPath, dir.resolve("nonexistent-keys.yaml"));
        assertEquals(KcpIntegrity.Tier.KNOWN, status.tier());
        assertEquals("EdDSA", status.algorithm());
        assertFalse(status.quantumSafe());
    }

    private static void assumeAlgorithmImplemented() {
        org.junit.jupiter.api.Assumptions.assumeTrue(
            KcpSignatureRegistry.isAlgorithmImplemented(KcpSignatureRegistry.PRODUCTION_TABLE, "ML-DSA-65-Ed25519"),
            "ML-DSA-65-Ed25519 not implemented on this runtime/Bouncy Castle version (RFC-0033 S4.5)");
    }
}
