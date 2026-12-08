package no.cantara.kcp.mcp;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * RFC-0032 S10 "Envelope vectors": one case for every rule of S3.3 and S6.2, shared
 * across all four implementations (conformance/vectors/envelope/strict-parsing.json).
 * Each vector is the exact byte content of a hypothetical {@code <manifest>.sig} file;
 * decoding its base64 and feeding the RAW BYTES to {@link KcpSignatureEnvelope#parse}
 * (not re-encoding as UTF-8 text first) is required by the vector file itself, since
 * several vectors are deliberately not valid UTF-8 or contain a byte-order mark.
 */
class KcpSignatureEnvelopeTest {

    private static final Path VECTORS_FILE = Path.of("../../conformance/vectors/envelope/strict-parsing.json");
    private static final ObjectMapper JSON = new ObjectMapper();

    @TestFactory
    Stream<DynamicTest> strictParsingVectors() throws IOException {
        if (!Files.isRegularFile(VECTORS_FILE)) {
            fail("Shared envelope vectors not found at " + VECTORS_FILE.toAbsolutePath());
        }
        JsonNode root = JSON.readTree(Files.readString(VECTORS_FILE));
        List<DynamicTest> tests = new ArrayList<>();
        for (JsonNode v : root.get("vectors")) {
            String name = v.get("name").asText();
            String expect = v.get("expect").asText();
            byte[] raw = Base64.getDecoder().decode(v.get("sig_file_base64").asText());
            tests.add(DynamicTest.dynamicTest(name, () -> {
                if ("valid".equals(expect)) {
                    KcpSignatureEnvelope.parse(raw); // must not throw
                } else if ("malformed".equals(expect)) {
                    assertThrows(KcpSignatureEnvelope.Malformed.class, () -> KcpSignatureEnvelope.parse(raw),
                            "vector '" + name + "' is expected to be malformed");
                } else {
                    fail("unknown expect value in vector file: " + expect);
                }
            }));
        }
        return tests.stream();
    }

    @Test
    void parsesTopLevelFieldsOfTheBaselineVector() throws IOException {
        JsonNode root = JSON.readTree(Files.readString(VECTORS_FILE));
        JsonNode baseline = null;
        for (JsonNode v : root.get("vectors")) {
            if ("valid-baseline".equals(v.get("name").asText())) {
                baseline = v;
                break;
            }
        }
        if (baseline == null) fail("valid-baseline vector not found");
        byte[] raw = Base64.getDecoder().decode(baseline.get("sig_file_base64").asText());
        KcpSignatureEnvelope.ParsedEnvelope env = KcpSignatureEnvelope.parse(raw);
        assertEquals("conformance-key-1", env.top().keyId());
        assertEquals("EdDSA", env.top().algorithm());
        assertEquals(0, env.additional().size());
    }

    @Test
    void additionalSignaturesCleanVectorHasOneAdditionalCandidate() throws IOException {
        JsonNode root = JSON.readTree(Files.readString(VECTORS_FILE));
        JsonNode clean = null;
        for (JsonNode v : root.get("vectors")) {
            if ("valid-additional-signatures-clean".equals(v.get("name").asText())) {
                clean = v;
                break;
            }
        }
        if (clean == null) fail("valid-additional-signatures-clean vector not found");
        byte[] raw = Base64.getDecoder().decode(clean.get("sig_file_base64").asText());
        KcpSignatureEnvelope.ParsedEnvelope env = KcpSignatureEnvelope.parse(raw);
        assertEquals(1, env.additional().size());
        assertEquals("conformance-key-2-additional", env.additional().get(0).keyId());
    }

    @Test
    void ignoredTopLevelMemberWithDeeplyNestedValueDoesNotFailParsing() {
        // RFC-0032 S3.2: an unknown top-level member must be ignored "whatever its
        // JSON type", and ignoring it "must not change the result" — including when
        // its own nested content would itself look malformed by the strict rules
        // (duplicate key here), since those rules apply to the envelope's own object,
        // not to the inside of a member the spec says to ignore.
        String sig = "{\"key_id\":\"k1\",\"algorithm\":\"EdDSA\","
                + "\"public_key\":\"" + canonicalPublicKey() + "\","
                + "\"signature\":\"" + canonicalSignature() + "\","
                + "\"x_extra\":{\"a\":1,\"a\":2,\"nested\":[1,2,{\"b\":true}]}}";
        KcpSignatureEnvelope.ParsedEnvelope env = KcpSignatureEnvelope.parse(sig.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertEquals("k1", env.top().keyId());
    }

    @Test
    void deeplyNestedIgnoredMemberIsRejectedAsMalformedNotAStackOverflow() {
        // RFC-0032 S3.3: "A verifier MUST reach [malformed] without raising an unhandled
        // error." skipValue/skipObject/skipArray are mutually recursive to walk an
        // ignored top-level member's value (S3.2 requires ignoring it "whatever its JSON
        // type"), so an envelope well within MAX_BYTES can still nest that value deep
        // enough to exhaust the call stack. This must resolve to Malformed, not escape
        // as an uncaught StackOverflowError (a java.lang.Error, which no caller's
        // catch (Malformed e) / catch (Exception e) would catch).
        int depth = 5_000;
        StringBuilder open = new StringBuilder();
        StringBuilder close = new StringBuilder();
        for (int i = 0; i < depth; i++) {
            open.append('[');
            close.append(']');
        }
        String sig = "{\"key_id\":\"k1\",\"algorithm\":\"EdDSA\","
                + "\"public_key\":\"" + canonicalPublicKey() + "\","
                + "\"signature\":\"" + canonicalSignature() + "\","
                + "\"x_extra\":" + open + "1" + close + "}";
        byte[] raw = sig.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        if (raw.length > KcpSignatureEnvelope.MAX_BYTES) {
            fail("test input accidentally exceeds the envelope size cap; shrink `depth`");
        }
        assertThrows(KcpSignatureEnvelope.Malformed.class, () -> KcpSignatureEnvelope.parse(raw),
                "deeply nested ignored member must be rejected as malformed, not crash the JVM");
    }

    @Test
    void emptyAdditionalSignaturesArrayIsTreatedAsAbsentEvenUnderNonEdDsaTopLevelAlgorithm() {
        // RFC-0032 S6.2, final sentence: "An empty array is permitted and is the same as
        // an absent member." That must hold before rule 1 (top-level algorithm must be
        // EdDSA) is even evaluated: an envelope with a non-EdDSA top-level algorithm and
        // additional_signatures: [] is well-formed here, not malformed -- the
        // unregistered algorithm is a KcpIntegrity-time verification failure, not a
        // KcpSignatureEnvelope.parse-time Malformed. Mirrors
        // bridge/typescript/tests/integrity.test.ts (PR #270).
        String sig = "{\"key_id\":\"k\",\"algorithm\":\"FOOBAR\","
                + "\"public_key\":\"" + canonicalPublicKey() + "\","
                + "\"signature\":\"" + canonicalSignature() + "\","
                + "\"additional_signatures\":[]}";
        KcpSignatureEnvelope.ParsedEnvelope env =
                KcpSignatureEnvelope.parse(sig.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        assertEquals(0, env.additional().size());
    }

    @Test
    void nonEmptyAdditionalSignaturesStillAppliesRule1UnderNonEdDsaTopLevelAlgorithm() {
        // Contrast case: a non-empty additional_signatures container is not "the same as
        // absent" -- rule 1 still applies, and this is malformed.
        String sig = "{\"key_id\":\"k\",\"algorithm\":\"FOOBAR\","
                + "\"public_key\":\"" + canonicalPublicKey() + "\","
                + "\"signature\":\"" + canonicalSignature() + "\","
                + "\"additional_signatures\":[{\"key_id\":\"k2\",\"algorithm\":\"EdDSA\","
                + "\"public_key\":\"" + canonicalPublicKey() + "\","
                + "\"signature\":\"" + canonicalSignature() + "\"}]}";
        byte[] raw = sig.getBytes(java.nio.charset.StandardCharsets.UTF_8);
        assertThrows(KcpSignatureEnvelope.Malformed.class, () -> KcpSignatureEnvelope.parse(raw));
    }

    private static String canonicalPublicKey() {
        return "MCowBQYDK2VwAyEA1owoXph9a83snWq/yEKQu8tM8WkD9tgy6qVzFUC1wOM=";
    }

    private static String canonicalSignature() {
        return "bl78wtBvHqC5JLPwKdmpabbd/NMVaH5GXhkVfNOM4Ua0+8m7xPIxrCGdxLAhwv8MbtCISGnKEcVhZQn5wJXUBA==";
    }
}
