package no.cantara.kcp.mcp;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;
import java.util.List;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * RFC-0032 S4.5 "registry test" and S10 "Dispatch test".
 *
 * Reads the SAME shared conformance data the TypeScript and Python bridges read
 * (one directory up from the serving fixtures), so a registry edit that drifts one
 * language from the others is caught here, not just in a hand-maintained Java-only
 * assertion.
 */
class KcpSignatureRegistryTest {

    private static final Path REGISTRY_FILE = Path.of("../../conformance/registry/signature-algorithms.json");
    private static final Path DISPATCH_VECTORS = Path.of("../../conformance/vectors/signature/dispatch-synthetic-row.json");
    private static final ObjectMapper JSON = new ObjectMapper();

    /**
     * S4.5: "Each implementation has a test that compares its table, row by row, with
     * the shared registry file, for every row it claims to support" -- not a whole-file
     * equality. Since RFC-0033 the shared file can have rows this bridge doesn't (yet)
     * implement (ML-DSA-65-Ed25519, PRs B3-B5): {@code PRODUCTION_TABLE} MAY be a strict
     * subset of the file's rows, capability-gated, but every row it does have MUST be in
     * the file and byte-identical to it -- no silent divergence on what IS implemented,
     * and {@code PRODUCTION_TABLE} must never claim a row the file doesn't have (that
     * would be a superset).
     */
    @Test
    void tableMatchesSharedRegistryFile() throws IOException {
        if (!Files.isRegularFile(REGISTRY_FILE)) {
            fail("Shared registry file not found at " + REGISTRY_FILE.toAbsolutePath());
        }
        JsonNode rows = JSON.readTree(Files.readString(REGISTRY_FILE));

        for (KcpSignatureRegistry.AlgorithmRow javaRow : KcpSignatureRegistry.PRODUCTION_TABLE) {
            JsonNode row = null;
            for (JsonNode candidate : rows) {
                if (candidate.get("name").asText().equals(javaRow.name())) {
                    row = candidate;
                    break;
                }
            }
            assertTrue(row != null, javaRow.name() + " is in PRODUCTION_TABLE but not in the shared registry file");

            assertEquals(row.get("name").asText(), javaRow.name());
            assertEquals(row.get("quantum_safe").asBoolean(), javaRow.quantumSafe());
            assertEquals(row.get("public_key_len").asInt(), javaRow.publicKeyLen());
            assertEquals(row.get("signature_len").asInt(), javaRow.signatureLen());
            assertEquals(row.get("construction").asText(), javaRow.construction());
            assertEquals(row.get("spki_prefix_hex").asText(), toHex(javaRow.spkiPrefix()));
        }
    }

    /**
     * S10 "Dispatch test": a pure verify_candidate(table, candidate, message) function,
     * proven against a TEST-ONLY table that is never the production registry. Confirms
     * (1) dispatch is by algorithm NAME, not by key type or hardcoding, and (2) the
     * row's declared lengths are actually enforced, not assumed.
     */
    @Test
    void dispatchVectors() throws IOException {
        if (!Files.isRegularFile(DISPATCH_VECTORS)) {
            fail("Shared dispatch vectors not found at " + DISPATCH_VECTORS.toAbsolutePath());
        }
        JsonNode root = JSON.readTree(Files.readString(DISPATCH_VECTORS));
        JsonNode cand = root.get("candidate");
        KcpSignatureEnvelope.Candidate candidate = new KcpSignatureEnvelope.Candidate(
                cand.get("key_id").asText(),
                cand.get("algorithm").asText(),
                cand.get("public_key").asText(),
                cand.get("signature").asText());
        byte[] message = Base64.getDecoder().decode(root.get("message_b64").asText());

        JsonNode testRow = root.get("test_only_registry_row");
        List<KcpSignatureRegistry.AlgorithmRow> testTable = List.of(new KcpSignatureRegistry.AlgorithmRow(
                testRow.get("name").asText(),
                testRow.get("quantum_safe").asBoolean(),
                fromHex(testRow.get("spki_prefix_hex").asText()),
                testRow.get("public_key_len").asInt(),
                testRow.get("signature_len").asInt(),
                testRow.get("construction").asText()));

        // "verifies-under-test-table": the synthetic row (same bytes, different name)
        // must verify.
        assertEquals(KcpSignatureRegistry.VerifyResult.VALID,
                KcpSignatureRegistry.verifyCandidate(testTable, candidate, message),
                "candidate must verify under the test-only table that names its algorithm");

        // "refused-under-production-table": 'X-KCP-TEST' MUST NOT be a production row,
        // and the production table MUST NOT recognize it.
        assertEquals(KcpSignatureRegistry.VerifyResult.UNSUPPORTED,
                KcpSignatureRegistry.verifyCandidate(KcpSignatureRegistry.PRODUCTION_TABLE, candidate, message),
                "the synthetic algorithm name must not be reachable through the production table");

        // "refused-on-length-under-mutated-test-table": same candidate/message, but
        // signature_len changed 64 -> 63. The real signature is 64 bytes, so the
        // registry's exact-length check must refuse it before any crypto runs.
        List<KcpSignatureRegistry.AlgorithmRow> mutated = List.of(new KcpSignatureRegistry.AlgorithmRow(
                testRow.get("name").asText(),
                testRow.get("quantum_safe").asBoolean(),
                fromHex(testRow.get("spki_prefix_hex").asText()),
                testRow.get("public_key_len").asInt(),
                63,
                testRow.get("construction").asText()));
        assertEquals(KcpSignatureRegistry.VerifyResult.INVALID,
                KcpSignatureRegistry.verifyCandidate(mutated, candidate, message),
                "a row with the wrong declared signature_len must refuse on length, not verify");
    }

    @Test
    void canonicalBase64RoundTrip() {
        String canonical = Base64.getEncoder().encodeToString(new byte[]{1, 2, 3, 4, 5});
        assertTrue(KcpSignatureRegistry.isCanonicalBase64(canonical));
        assertFalse(KcpSignatureRegistry.isCanonicalBase64(canonical + "!!")); // trailing non-alphabet chars
        assertFalse(KcpSignatureRegistry.isCanonicalBase64(canonical.substring(0, canonical.length() - 1))); // missing padding
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder();
        for (byte b : bytes) sb.append(String.format("%02x", b));
        return sb.toString();
    }

    private static byte[] fromHex(String hex) {
        byte[] out = new byte[hex.length() / 2];
        for (int i = 0; i < out.length; i++) {
            out[i] = (byte) Integer.parseInt(hex.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }
}
