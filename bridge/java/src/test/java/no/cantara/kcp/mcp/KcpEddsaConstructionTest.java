package no.cantara.kcp.mcp;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.TestFactory;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * RFC-0032 S4.4 construction {@code ed25519-pure}, function-level vectors
 * (conformance/vectors/signature/eddsa.json). These assume the envelope already
 * parsed and exercise only {@code KcpSignatureRegistry.verifyCandidate} against the
 * production table: encoding/length checks from the row, then the cryptographic
 * check, with no envelope-parsing concerns.
 */
class KcpEddsaConstructionTest {

    private static final Path VECTORS_FILE = Path.of("../../conformance/vectors/signature/eddsa.json");
    private static final ObjectMapper JSON = new ObjectMapper();

    @TestFactory
    Stream<DynamicTest> eddsaVectors() throws IOException {
        if (!Files.isRegularFile(VECTORS_FILE)) {
            fail("Shared EdDSA vectors not found at " + VECTORS_FILE.toAbsolutePath());
        }
        JsonNode root = JSON.readTree(Files.readString(VECTORS_FILE));
        List<DynamicTest> tests = new ArrayList<>();
        for (JsonNode v : root.get("vectors")) {
            String name = v.get("name").asText();
            String expect = v.get("expect").asText();
            byte[] message = Base64.getDecoder().decode(v.get("message_b64").asText());
            KcpSignatureEnvelope.Candidate candidate = new KcpSignatureEnvelope.Candidate(
                    "vector-key", // key_id plays no role in dispatch/verification
                    v.get("algorithm").asText(),
                    v.get("public_key").asText(),
                    v.get("signature").asText());
            tests.add(DynamicTest.dynamicTest(name, () -> {
                KcpSignatureRegistry.VerifyResult result =
                        KcpSignatureRegistry.verifyCandidate(KcpSignatureRegistry.PRODUCTION_TABLE, candidate, message);
                KcpSignatureRegistry.VerifyResult expected =
                        "valid".equals(expect) ? KcpSignatureRegistry.VerifyResult.VALID : KcpSignatureRegistry.VerifyResult.INVALID;
                assertEquals(expected, result, "vector '" + name + "'");
            }));
        }
        return tests.stream();
    }
}
