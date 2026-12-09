package no.cantara.kcp.mcp;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.bouncycastle.jcajce.spec.ContextParameterSpec;
import org.bouncycastle.jce.provider.BouncyCastleProvider;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyFactory;
import java.security.Provider;
import java.security.PublicKey;
import java.security.Security;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * RFC-0033 S4 construction {@code rfc10073-mldsa-ed25519}, function-level vectors
 * (conformance/vectors/signature/ml-dsa-65-ed25519.json, 26 vectors: RFC 10073
 * Appendix E vectors, the KCP negative mutations of S4.4, and the self-test pair).
 *
 * Mirrors {@code KcpEddsaConstructionTest} (same shared-fixture pattern), but calls
 * {@link KcpSignatureRegistry#verifyRfc10073MldsaEd25519} directly with the vector's own
 * {@code context_b64} rather than going through {@code verifyCandidate}: per the vector
 * file's own "$schema_note", {@code context_b64} is a TEST INPUT the production
 * dispatch path never varies (it always uses the registry row's fixed
 * {@code KCP-MANIFEST-SIG-V1}), and four of the 26 vectors (the RFC 10073 Appendix E
 * ones and their cross-context rejections) exist specifically to exercise a context
 * other than the KCP one -- a check {@code verifyCandidate}/{@code PRODUCTION_TABLE}
 * cannot express at all.
 *
 * {@link #endToEndThroughProductionDispatch()} separately confirms the single shared
 * dispatch path ({@code CONSTRUCTIONS}/{@code verifyCandidate}/
 * {@code isAlgorithmImplemented}) end to end, under the registry row's real (fixed)
 * context -- not duplicated per vector, since {@code KcpSignatureRegistryTest} already
 * covers generic dispatch mechanics with a synthetic row.
 *
 * {@link #everyVectorAgreesWithBouncyCastlesOwnCompositeImplementation()} is the
 * differential oracle RFC-0033 S12.3 asks for: Bouncy Castle's own composite
 * {@code Signature}/{@code KeyFactory} SPI (an implementation of the whole
 * construction nobody in this repository wrote) must agree with the two-call
 * procedure on every vector. That SPI is NEVER used on the production verification
 * path (see {@code KcpSignatureRegistry#verifyRfc10073MldsaEd25519}'s Javadoc) -- it is
 * test-only, here.
 */
class KcpMlDsa65Ed25519ConstructionTest {

    private static final Path VECTORS_FILE = Path.of("../../conformance/vectors/signature/ml-dsa-65-ed25519.json");
    private static final ObjectMapper JSON = new ObjectMapper();

    private static JsonNode readVectors() throws IOException {
        if (!Files.isRegularFile(VECTORS_FILE)) {
            fail("Shared ML-DSA-65-Ed25519 vectors not found at " + VECTORS_FILE.toAbsolutePath());
        }
        return JSON.readTree(Files.readString(VECTORS_FILE));
    }

    /**
     * Every vector, called directly against {@link KcpSignatureRegistry#verifyRfc10073MldsaEd25519}
     * with its own {@code context_b64} -- the two-call AND-semantics procedure RFC-0033
     * S4.2 specifies, exercised exactly the way S4.2 says a test must be able to: "the
     * checks are repeated in the construction because it is a function that tests call
     * directly."
     */
    @TestFactory
    Stream<DynamicTest> constructionVectors() throws IOException {
        JsonNode root = readVectors();
        List<DynamicTest> tests = new ArrayList<>();
        for (JsonNode v : root.get("vectors")) {
            String name = v.get("name").asText();
            String expect = v.get("expect").asText();
            byte[] publicKey = Base64.getDecoder().decode(v.get("public_key").asText());
            byte[] signature = Base64.getDecoder().decode(v.get("signature").asText());
            byte[] message = Base64.getDecoder().decode(v.get("message_b64").asText());
            byte[] context = Base64.getDecoder().decode(v.get("context_b64").asText());
            tests.add(DynamicTest.dynamicTest(name, () -> {
                boolean result = KcpSignatureRegistry.verifyRfc10073MldsaEd25519(publicKey, message, signature, context);
                boolean expectValid = "valid".equals(expect);
                assertEquals(expectValid, result, "vector '" + name + "'");
            }));
        }
        return tests.stream();
    }

    /**
     * Confirms the one shared dispatch path end to end -- {@code PRODUCTION_TABLE} ->
     * {@code CONSTRUCTIONS} -> {@code verifyRfc10073MldsaEd25519Production}, under the
     * registry row's real, fixed context -- not a second, parallel code path to the
     * construction. Also confirms the self-test wiring:
     * {@code isAlgorithmImplemented} must now report {@code true} for
     * {@code ML-DSA-65-Ed25519}, which is exactly the signal
     * {@code ServingConformanceTest}'s {@code requires}/{@code if_unsupported} fixture
     * branching reads (RFC-0033 S4.5).
     */
    @Test
    void endToEndThroughProductionDispatch() throws IOException {
        assertTrue(KcpSignatureRegistry.isAlgorithmImplemented(KcpSignatureRegistry.PRODUCTION_TABLE, "ML-DSA-65-Ed25519"),
                "self-test must pass and report the algorithm as implemented");

        JsonNode root = readVectors();
        JsonNode byName = null;
        JsonNode wrongMessage = null;
        for (JsonNode v : root.get("vectors")) {
            if ("kcp-valid".equals(v.get("name").asText())) byName = v;
            if ("kcp-wrong-message".equals(v.get("name").asText())) wrongMessage = v;
        }
        assertTrue(byName != null && wrongMessage != null, "fixture vectors not found");

        KcpSignatureEnvelope.Candidate validCandidate = new KcpSignatureEnvelope.Candidate(
                "vector-key", "ML-DSA-65-Ed25519", byName.get("public_key").asText(), byName.get("signature").asText());
        byte[] validMessage = Base64.getDecoder().decode(byName.get("message_b64").asText());
        assertEquals(KcpSignatureRegistry.VerifyResult.VALID,
                KcpSignatureRegistry.verifyCandidate(KcpSignatureRegistry.PRODUCTION_TABLE, validCandidate, validMessage),
                "kcp-valid must verify through the full production dispatch path");

        KcpSignatureEnvelope.Candidate wrongMessageCandidate = new KcpSignatureEnvelope.Candidate(
                "vector-key", "ML-DSA-65-Ed25519", wrongMessage.get("public_key").asText(), wrongMessage.get("signature").asText());
        byte[] wrongMessageBytes = Base64.getDecoder().decode(wrongMessage.get("message_b64").asText());
        assertEquals(KcpSignatureRegistry.VerifyResult.INVALID,
                KcpSignatureRegistry.verifyCandidate(KcpSignatureRegistry.PRODUCTION_TABLE, wrongMessageCandidate, wrongMessageBytes),
                "kcp-wrong-message must be rejected through the full production dispatch path");
    }

    /**
     * RFC-0033 S12.3: Bouncy Castle's own composite {@code Signature}/{@code KeyFactory}
     * must agree with the two-call procedure on all 26 vectors. Using the
     * {@link Provider} overloads of {@code getInstance} (not the provider-name-string
     * ones): with the name-string overloads, {@code Signature} resolves to a
     * {@code Signature$Delegate} whose {@code setParameter} re-derives signing state
     * from a key that {@code initVerify} never populated on that path, throwing a
     * {@code NullPointerException} from Bouncy Castle's
     * {@code CompositeSignatures$SignatureSpi} -- an SPI quirk of the oracle, specific
     * to this cross-check, with no bearing on the production path above (which never
     * touches this SPI at all).
     */
    @Test
    void everyVectorAgreesWithBouncyCastlesOwnCompositeImplementation() throws Exception {
        Provider bc = new BouncyCastleProvider();
        Security.addProvider(bc);
        JsonNode root = readVectors();
        for (JsonNode v : root.get("vectors")) {
            String name = v.get("name").asText();
            byte[] publicKey = Base64.getDecoder().decode(v.get("public_key").asText());
            byte[] signature = Base64.getDecoder().decode(v.get("signature").asText());
            byte[] message = Base64.getDecoder().decode(v.get("message_b64").asText());
            byte[] context = Base64.getDecoder().decode(v.get("context_b64").asText());

            boolean ours = KcpSignatureRegistry.verifyRfc10073MldsaEd25519(publicKey, message, signature, context);
            boolean bouncyCastles = verifyWithBouncyCastleComposite(bc, publicKey, message, signature, context);
            assertEquals(ours, bouncyCastles, "vector '" + name + "': our two-call result disagrees with Bouncy Castle's composite SPI");
        }
    }

    private static boolean verifyWithBouncyCastleComposite(Provider bc, byte[] publicKeyDer, byte[] message, byte[] signature, byte[] context) {
        try {
            KeyFactory keyFactory = KeyFactory.getInstance("COMPOSITE", bc);
            PublicKey publicKey = keyFactory.generatePublic(new X509EncodedKeySpec(publicKeyDer));
            Signature verifier = Signature.getInstance("MLDSA65-Ed25519-SHA512", bc);
            verifier.initVerify(publicKey);
            verifier.setParameter(new ContextParameterSpec(context));
            verifier.update(message);
            return verifier.verify(signature);
        } catch (Exception e) {
            // Same fail-closed rule as the production path: any oracle-side error
            // (rejected key encoding, rejected OID, etc.) means "not valid", not a test
            // error -- several vectors (bad lengths/prefix/OID) are expected to throw
            // here exactly as they are expected to return false from our own checks.
            return false;
        }
    }
}
