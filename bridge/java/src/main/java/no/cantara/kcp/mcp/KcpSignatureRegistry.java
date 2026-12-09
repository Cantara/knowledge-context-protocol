package no.cantara.kcp.mcp;

import org.bouncycastle.crypto.params.MLDSAParameters;
import org.bouncycastle.crypto.params.MLDSAPublicKeyParameters;
import org.bouncycastle.crypto.params.ParametersWithContext;
import org.bouncycastle.crypto.signers.MLDSASigner;

import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.function.BooleanSupplier;

/**
 * KCP Signature Algorithm Registry (RFC-0032 S4).
 *
 * The registry is a closed, data-driven table: an {@code algorithm} name that is not a row
 * MUST be rejected, and a verifier MUST NOT infer the algorithm from the key material (S4.1,
 * S5.2). This PR (A5) registers exactly one row, {@code EdDSA} / construction
 * {@code ed25519-pure} (S4.3) -- the same algorithm the Java bridge has always verified, now
 * reached through table lookup instead of a hardcoded {@code "EdDSA".equals(...)} /
 * {@code KeyFactory.getInstance("Ed25519")} pair of checks. No post-quantum or second
 * algorithm is added here (Track A; see RFC-0032 Summary).
 *
 * {@link #verifyCandidate} is a pure function of an explicit table, never implicitly the
 * production one, so it can also run against a test-only table (RFC-0032 S10 "Dispatch
 * test", S4.6) without that table ever being reachable from production code.
 */
final class KcpSignatureRegistry {

    private KcpSignatureRegistry() {}

    /** One row of the registry (RFC-0032 S4.2). */
    record AlgorithmRow(
            String name,
            boolean quantumSafe,
            byte[] spkiPrefix,
            int publicKeyLen,
            int signatureLen,
            String construction) {
    }

    /**
     * The production registry. MUST equal, row for row, the one row of
     * {@code conformance/registry/signature-algorithms.json} (RFC-0032 S4.5 "each
     * implementation has a test that compares its table ... with the shared registry
     * file") -- see KcpSignatureRegistryTest#tableMatchesSharedRegistryFile. An
     * implementation MUST NOT load this from disk or the network at run time (S4.5); it
     * is a constant in code.
     */
    static final List<AlgorithmRow> PRODUCTION_TABLE = List.of(
            new AlgorithmRow(
                    "EdDSA",
                    false,
                    hexToBytes("302a300506032b6570032100"),
                    44,
                    64,
                    "ed25519-pure"),
            new AlgorithmRow(
                    "ML-DSA-65-Ed25519",
                    true,
                    hexToBytes("308207d1300a06082b06010505070630038207c100"),
                    2005,
                    3373,
                    "rfc10073-mldsa-ed25519"));

    static AlgorithmRow lookup(List<AlgorithmRow> table, String algorithm) {
        for (AlgorithmRow row : table) {
            if (row.name().equals(algorithm)) {
                return row;
            }
        }
        return null;
    }

    /**
     * A construction's actual verification procedure (RFC-0032 S4.4): decode-then-verify
     * over an already length/prefix-checked key and signature. Mirrors
     * {@code ConstructionFn} in {@code shared/src/signature.ts} and the {@code _CONSTRUCTIONS}
     * dict in {@code bridge/python/kcp_mcp/integrity.py}.
     */
    @FunctionalInterface
    private interface ConstructionVerifier {
        boolean verify(byte[] publicKeyDer, byte[] message, byte[] signature);
    }

    /**
     * Closed set of verification procedures a registry row may name (RFC-0032 S4.4). This
     * is the SINGLE source both {@link #verifyCandidate} (dispatch) and
     * {@link #isAlgorithmImplemented} (capability detection) read -- not two independently
     * maintained lists. A construction with no entry here is {@code UNSUPPORTED} no matter
     * what any row says (RFC-0032 S4.5: "a later RFC may register a row that some runtimes
     * cannot implement"). RFC-0033 (PR B4) wires the second row, {@code ML-DSA-65-Ed25519} /
     * construction {@code rfc10073-mldsa-ed25519}, in through
     * {@link #verifyRfc10073MldsaEd25519Production} -- this is now the ONLY path that
     * reaches it; there is no second, parallel dispatch for the hybrid algorithm anywhere
     * in this bridge.
     */
    private static final Map<String, ConstructionVerifier> CONSTRUCTIONS = Map.of(
            "ed25519-pure", KcpSignatureRegistry::verifyEd25519Pure,
            "rfc10073-mldsa-ed25519", KcpSignatureRegistry::verifyRfc10073MldsaEd25519Production);

    /**
     * Capability detection (RFC-0033 S4.5). "Implemented in the current runtime" MUST come
     * from a known-answer self-test, never from a version check or from whether a key merely
     * imports (S4.5's two Node builds that import an ML-DSA key fine and still get
     * verification wrong, in opposite directions) -- and never from "the dispatch switch/map
     * has a case for the construction name" alone being hand-duplicated into a second list,
     * since that second list can drift from what actually dispatches. A construction
     * registers its self-test here as a zero-arg supplier returning true only if every one
     * of its known-answer vectors comes out the way S4.5 requires. A construction with an
     * entry in {@link #CONSTRUCTIONS} but no self-test here (every one today) needs nothing
     * further -- true for {@code ed25519-pure} on every supported JDK, so EdDSA needs no
     * self-test to stay mandatory-to-implement (RFC-0032 S4.5). Mirrors
     * {@code CONSTRUCTION_SELF_TESTS} in {@code shared/src/signature.ts} and
     * {@code _CONSTRUCTION_SELF_TESTS} in {@code bridge/python/kcp_mcp/integrity.py}.
     *
     * <p>Deliberately generic, not a per-algorithm hardcoded skip list: wiring
     * {@code rfc10073-mldsa-ed25519} into {@link #CONSTRUCTIONS} (this PR, B4) makes
     * {@link #isAlgorithmImplemented} start reporting it as implemented with no change to
     * any fixture or caller -- the capability-gated serving fixtures added by PR B2
     * (e.g. {@code conformance/fixtures/serving/ml-dsa-65-ed25519-hybrid-only}) read
     * exactly this method and now take their main branch instead of {@code if_unsupported}.
     * {@code rfc10073-mldsa-ed25519} registers its self-test below
     * ({@link #RFC10073_SELF_TEST}), per RFC-0033 S4.5: "implemented in the current
     * runtime" is decided by a known-answer self-test, run once, never by "the Bouncy
     * Castle jar is on the classpath" or a version check alone -- a build that dispatches
     * to this construction but gets it wrong (wrong JDK/BC combination, a classpath
     * missing the lightweight API classes, etc.) must still be reported as not implemented.
     */
    private static final Map<String, BooleanSupplier> CONSTRUCTION_SELF_TESTS = Map.of(
            "rfc10073-mldsa-ed25519", KcpSignatureRegistry::rfc10073MldsaEd25519SelfTest);

    static boolean isAlgorithmImplemented(List<AlgorithmRow> table, String algorithm) {
        AlgorithmRow row = lookup(table, algorithm);
        if (row == null || !CONSTRUCTIONS.containsKey(row.construction())) {
            return false;
        }
        BooleanSupplier selfTest = CONSTRUCTION_SELF_TESTS.get(row.construction());
        return selfTest == null || selfTest.getAsBoolean();
    }

    enum VerifyResult {
        /** The row was found, the key/signature encoding matched, and the signature verified. */
        VALID,
        /** The row was found but the candidate failed an encoding or cryptographic check. */
        INVALID,
        /** No row names this algorithm, or this runtime does not implement its construction. */
        UNSUPPORTED
    }

    /**
     * RFC-0032 S5.1/S5.2/S4.5: look {@code candidate.algorithm()} up in {@code table}; if
     * there is no row (or this runtime does not implement its construction), the result is
     * {@link VerifyResult#UNSUPPORTED} -- the caller decides what that means (fatal for the
     * top-level candidate, merely unimplemented and ignorable for an additional one, S6.3).
     * If there is a row, the decoded key and signature MUST have exactly the row's prefix
     * and lengths before any cryptographic verification runs (S5.2); a candidate is never
     * dispatched by its key's own type.
     */
    static VerifyResult verifyCandidate(List<AlgorithmRow> table, KcpSignatureEnvelope.Candidate candidate, byte[] message) {
        AlgorithmRow row = lookup(table, candidate.algorithm());
        if (row == null) {
            return VerifyResult.UNSUPPORTED;
        }
        byte[] pk;
        byte[] sig;
        try {
            pk = strictBase64Decode(candidate.publicKeyB64());
            sig = strictBase64Decode(candidate.signatureB64());
        } catch (IllegalArgumentException e) {
            // Envelope parsing already requires canonical base64 (RFC-0032 S3.3 rule 7), so
            // this is not expected to be reachable in production; treated as INVALID, not an
            // unhandled error, for defense in depth (S5.2's general fail-closed rule).
            return VerifyResult.INVALID;
        }
        if (!startsWith(pk, row.spkiPrefix()) || pk.length != row.publicKeyLen() || sig.length != row.signatureLen()) {
            return VerifyResult.INVALID;
        }
        ConstructionVerifier verifier = CONSTRUCTIONS.get(row.construction());
        if (verifier == null) {
            // A construction this row names that this runtime does not implement
            // (RFC-0032 S4.5 "a later RFC may register a row that some runtimes cannot
            // implement"). Not reachable for the one row this PR registers. Same map
            // {@link #isAlgorithmImplemented} reads -- not a second, independently
            // maintained dispatch path.
            return VerifyResult.UNSUPPORTED;
        }
        return verifier.verify(pk, message, sig) ? VerifyResult.VALID : VerifyResult.INVALID;
    }

    /** Construction {@code ed25519-pure} (RFC-0032 S4.4): RFC 8032 S5.1.7 Ed25519
     *  verification, pure mode (no context, no pre-hash), over the exact manifest bytes. */
    private static boolean verifyEd25519Pure(byte[] publicKeyDer, byte[] message, byte[] signatureBytes) {
        try {
            KeyFactory kf = KeyFactory.getInstance("Ed25519");
            PublicKey publicKey = kf.generatePublic(new X509EncodedKeySpec(publicKeyDer));
            Signature verifier = Signature.getInstance("Ed25519");
            verifier.initVerify(publicKey);
            verifier.update(message);
            return verifier.verify(signatureBytes);
        } catch (Exception e) {
            // RFC-0032 S5.2: "A verifier MUST treat every error raised by its cryptographic
            // library during these steps as a failed verification, not as an unhandled error."
            return false;
        }
    }

    // ---------------------------------------------------------------------------------
    // Construction rfc10073-mldsa-ed25519 (RFC-0033 S4). Composite ML-DSA as specified
    // in RFC 10073 S3.3, for the composite whose traditional component is Ed25519 and
    // whose pre-hash is SHA-512, with the KCP application context KCP-MANIFEST-SIG-V1.
    // ---------------------------------------------------------------------------------

    /** RFC-0033 S3.1 row encoding, repeated here because S4.2 requires it: "the checks
     *  are repeated in the construction because it is a function that tests call
     *  directly." Not read from {@link AlgorithmRow} because this is the only row that
     *  names this construction (RFC-0032 S4.4's "params" generality is not needed yet). */
    private static final byte[] RFC10073_SPKI_PREFIX =
            hexToBytes("308207d1300a06082b06010505070630038207c100");
    private static final int RFC10073_PUBLIC_KEY_LEN = 2005;
    private static final int RFC10073_SIGNATURE_LEN = 3373;
    private static final int RFC10073_MLDSA_PUBLIC_KEY_LEN = 1952;
    private static final int RFC10073_MLDSA_SIGNATURE_LEN = 3309;

    /** RFC 10073 S2.2 "CompositeAlgorithmSignatures2025" -- fixed by RFC 10073, not by
     *  KCP (RFC-0033 S4.1). */
    private static final byte[] RFC10073_PREFIX =
            "CompositeAlgorithmSignatures2025".getBytes(StandardCharsets.US_ASCII);

    /** RFC-0033 S3.1 {@code params.label} -- the FIPS 204 {@code ctx} argument passed to
     *  {@code ML-DSA.Verify} (S4.2 "Call 1"). This is NOT the KCP application context
     *  (S4.3's table: two different context values; mixing them up is exactly what
     *  vector {@code mldsa-primitive-context-is-application-context} catches). */
    private static final byte[] RFC10073_LABEL =
            "COMPSIG-MLDSA65-Ed25519-SHA512".getBytes(StandardCharsets.US_ASCII);

    /** RFC-0033 S3.1 {@code params.context} -- the KCP application context, folded into
     *  {@code M'} (S4.1/S4.3), used on every production dispatch through
     *  {@link #CONSTRUCTIONS}. A verifier "has no way to be told another one"
     *  (conformance/vectors/signature/ml-dsa-65-ed25519.json "$schema_note"): the
     *  per-vector {@code context_b64} the conformance tests exercise is a parameter of
     *  {@link #verifyRfc10073MldsaEd25519}, never of this production-facing wrapper. */
    private static final byte[] KCP_APPLICATION_CONTEXT =
            "KCP-MANIFEST-SIG-V1".getBytes(StandardCharsets.US_ASCII);

    /**
     * The {@link #CONSTRUCTIONS} entry for {@code rfc10073-mldsa-ed25519}: the
     * construction of {@link #verifyRfc10073MldsaEd25519}, always under the KCP
     * application context. This is the one and only path by which a production
     * candidate reaches the hybrid construction -- {@link #verifyCandidate} dispatches
     * here through {@link #CONSTRUCTIONS} exactly as it does for {@code ed25519-pure},
     * never through a second lookup.
     */
    private static boolean verifyRfc10073MldsaEd25519Production(byte[] publicKeyDer, byte[] message, byte[] signatureBytes) {
        return verifyRfc10073MldsaEd25519(publicKeyDer, message, signatureBytes, KCP_APPLICATION_CONTEXT);
    }

    /**
     * Construction {@code rfc10073-mldsa-ed25519} (RFC-0033 S4.2), with the application
     * context as an explicit parameter so that
     * {@code conformance/vectors/signature/ml-dsa-65-ed25519.json} -- which varies it,
     * per vector, to exercise RFC 10073's own vectors and the cross-context rejections
     * -- can call this function directly, exactly as S4.2 says a test must be able to.
     * Production code (RFC-0032 S5) never varies it: only
     * {@link #verifyRfc10073MldsaEd25519Production} is reachable through
     * {@link #CONSTRUCTIONS}.
     *
     * <p>Two explicit, auditable verify calls joined by a boolean AND -- never one
     * opaque "verifyComposite()" -- so a failure is attributable to the component that
     * failed (RFC-0033 S4.2: "An implementation may log it"; which component failed
     * MUST NOT otherwise change the tier or the render output). Bouncy Castle's own
     * composite {@code Signature}/{@code KeyFactory} SPI (also in this dependency) is
     * deliberately NOT called here -- it is a test-only differential oracle
     * ({@code KcpMlDsa65Ed25519Test}), never on this path (RFC-0033 S4.2, S12.3).
     */
    static boolean verifyRfc10073MldsaEd25519(byte[] publicKeyDer, byte[] message, byte[] signatureBytes, byte[] applicationContext) {
        // RFC-0032 S5.1 already checked this before verifyCandidate ever calls the
        // CONSTRUCTIONS entry; repeated here per S4.2 because this function is also
        // called directly by tests, bypassing that caller.
        if (!startsWith(publicKeyDer, RFC10073_SPKI_PREFIX)
                || publicKeyDer.length != RFC10073_PUBLIC_KEY_LEN
                || signatureBytes.length != RFC10073_SIGNATURE_LEN) {
            return false;
        }

        byte[] raw = Arrays.copyOfRange(publicKeyDer, RFC10073_SPKI_PREFIX.length, publicKeyDer.length);
        byte[] mldsaPublicKey = Arrays.copyOfRange(raw, 0, RFC10073_MLDSA_PUBLIC_KEY_LEN);
        byte[] ed25519PublicKey = Arrays.copyOfRange(raw, RFC10073_MLDSA_PUBLIC_KEY_LEN, raw.length);
        byte[] mldsaSignature = Arrays.copyOfRange(signatureBytes, 0, RFC10073_MLDSA_SIGNATURE_LEN);
        byte[] ed25519Signature = Arrays.copyOfRange(signatureBytes, RFC10073_MLDSA_SIGNATURE_LEN, signatureBytes.length);

        byte[] messageRepresentative;
        try {
            // RFC-0033 S4.1: M' = Prefix || Label || byte(len(ctx)) || ctx || SHA-512(M).
            // applicationContext.length fits one unsigned byte: RFC 10073's context is
            // capped at 255 bytes and KCP_APPLICATION_CONTEXT is 19.
            MessageDigest sha512 = MessageDigest.getInstance("SHA-512");
            byte[] messageHash = sha512.digest(message);
            messageRepresentative = concat(
                    RFC10073_PREFIX,
                    RFC10073_LABEL,
                    new byte[]{(byte) applicationContext.length},
                    applicationContext,
                    messageHash);
        } catch (Exception e) {
            // RFC-0032 S5.2: every library error is a failed verification.
            return false;
        }

        // Call 1 (RFC-0033 S4.2): FIPS 204 ML-DSA.Verify, pure mode, over M', with the
        // FIPS 204 context argument set to the Label -- never to the application
        // context (S4.3).
        boolean mldsaOk = verifyMldsa65Component(mldsaPublicKey, messageRepresentative, mldsaSignature);
        // Call 2 (RFC-0033 S4.2): RFC 8032 Ed25519 verification, pure mode, no context,
        // over the SAME M'.
        boolean ed25519Ok = verifyEd25519Component(ed25519PublicKey, messageRepresentative, ed25519Signature);

        // RFC-0033 S4.2: "A verifier MUST NOT accept when only one of them succeeds."
        return mldsaOk && ed25519Ok;
    }

    /** RFC-0033 S4.2 Call 1: Bouncy Castle lightweight API, {@code ML-DSA-65}, FIPS 204
     *  pure mode, context = the Label (RFC-0033 S4.1/S4.3; S12.3's chosen library/API). */
    private static boolean verifyMldsa65Component(byte[] mldsaPublicKey, byte[] messageRepresentative, byte[] mldsaSignature) {
        try {
            MLDSASigner signer = new MLDSASigner();
            MLDSAPublicKeyParameters publicKeyParameters =
                    new MLDSAPublicKeyParameters(MLDSAParameters.ml_dsa_65, mldsaPublicKey);
            signer.init(false, new ParametersWithContext(publicKeyParameters, RFC10073_LABEL));
            signer.update(messageRepresentative, 0, messageRepresentative.length);
            return signer.verifySignature(mldsaSignature);
        } catch (Exception e) {
            // RFC-0032 S5.2: every library error -- including "algorithm not
            // supported" -- is a failed verification for this component, never an
            // unhandled error and never a reason to skip the other component's call.
            return false;
        }
    }

    /** RFC-0033 S4.2 Call 2: RFC 8032 Ed25519 verification, pure mode, no context, over
     *  the composite's 32-byte raw component key (wrapped in the same SPKI prefix
     *  {@code ed25519-pure} uses, since it is the same RFC 8032 key encoding). */
    private static boolean verifyEd25519Component(byte[] ed25519PublicKey, byte[] messageRepresentative, byte[] ed25519Signature) {
        try {
            byte[] spki = concat(lookup(PRODUCTION_TABLE, "EdDSA").spkiPrefix(), ed25519PublicKey);
            return verifyEd25519Pure(spki, messageRepresentative, ed25519Signature);
        } catch (Exception e) {
            return false;
        }
    }

    private static byte[] concat(byte[]... parts) {
        int length = 0;
        for (byte[] part : parts) {
            length += part.length;
        }
        byte[] out = new byte[length];
        int pos = 0;
        for (byte[] part : parts) {
            System.arraycopy(part, 0, out, pos, part.length);
            pos += part.length;
        }
        return out;
    }

    /**
     * RFC-0033 S4.5 known-answer self-test for {@code rfc10073-mldsa-ed25519}, run once
     * before the first verification (via {@link #isAlgorithmImplemented}). The three
     * vectors are constants in the code, for the same reason RFC-0032 S4.5 gives for the
     * registry itself -- never loaded from the conformance vector file at run time. They
     * are vectors {@code kcp-valid}, {@code mldsa-primitive-context-empty} and
     * {@code kcp-ed25519-half-flipped} of
     * {@code conformance/vectors/signature/ml-dsa-65-ed25519.json}, copied verbatim:
     *
     * <ol>
     *   <li>{@link #RFC10073_SELF_TEST_VALID_SIGNATURE} (vector {@code kcp-valid}) MUST
     *       verify.</li>
     *   <li>The same key and message with {@link #RFC10073_SELF_TEST_EMPTY_PRIMITIVE_CONTEXT_SIGNATURE}
     *       (vector {@code mldsa-primitive-context-empty}: the ML-DSA component signed
     *       under an empty FIPS 204 context instead of the Label) MUST NOT verify -- this
     *       is exactly the check RFC-0033 S4.5 says catches a runtime that ignores the
     *       primitive context option.</li>
     *   <li>{@link #RFC10073_SELF_TEST_ED25519_FLIPPED_SIGNATURE} (vector
     *       {@code kcp-ed25519-half-flipped}: one bit flipped in the Ed25519 component)
     *       MUST NOT verify -- this is what tells AND from OR (RFC-0033 S4.4's first two
     *       rows).</li>
     * </ol>
     *
     * All three hold on Bouncy Castle 1.85+/JDK 17+ (RFC-0033 S12.3); if any does not --
     * including an import error, a missing backend, or any other exception -- the
     * algorithm is reported as not implemented in this runtime (S4.5), never as
     * implemented-but-broken.
     */
    private static boolean rfc10073MldsaEd25519SelfTest() {
        try {
            boolean validVerifies = verifyRfc10073MldsaEd25519(
                    RFC10073_SELF_TEST_PUBLIC_KEY, RFC10073_SELF_TEST_MESSAGE,
                    RFC10073_SELF_TEST_VALID_SIGNATURE, KCP_APPLICATION_CONTEXT);
            boolean emptyPrimitiveContextRejected = !verifyRfc10073MldsaEd25519(
                    RFC10073_SELF_TEST_PUBLIC_KEY, RFC10073_SELF_TEST_MESSAGE,
                    RFC10073_SELF_TEST_EMPTY_PRIMITIVE_CONTEXT_SIGNATURE, KCP_APPLICATION_CONTEXT);
            boolean flippedEd25519Rejected = !verifyRfc10073MldsaEd25519(
                    RFC10073_SELF_TEST_PUBLIC_KEY, RFC10073_SELF_TEST_MESSAGE,
                    RFC10073_SELF_TEST_ED25519_FLIPPED_SIGNATURE, KCP_APPLICATION_CONTEXT);
            return validVerifies && emptyPrimitiveContextRejected && flippedEd25519Rejected;
        } catch (Exception e) {
            return false;
        }
    }

    // Self-test known-answer constants -- vectors kcp-valid / mldsa-primitive-context-empty
    // / kcp-ed25519-half-flipped of conformance/vectors/signature/ml-dsa-65-ed25519.json,
    // copied verbatim (canonical base64, as they appear in that file and as they would in a
    // <manifest>.sig envelope). All three vectors share this public key and message; only
    // the signature differs.

    private static final byte[] RFC10073_SELF_TEST_PUBLIC_KEY = Base64.getDecoder().decode(
            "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");

    private static final byte[] RFC10073_SELF_TEST_MESSAGE = Base64.getDecoder().decode(
            "a2NwX3ZlcnNpb246ICIwLjYiCnByb2plY3Q6IGNvbmZvcm1hbmNlLXNlcnZpbmctY2xlYW4tc2lnbmVkCnZlcnNpb246IDEuMC4wCnVwZGF0ZWQ6ICIyMDI2LTEyLTAzIgpsYW5ndWFnZTogZW4KbGljZW5zZTogIkFwYWNoZS0yLjAiCmluZGV4aW5nOiBvcGVuCgp1bml0czoKICAtIGlkOiBoYXNoZWQtZG9jCiAgICBwYXRoOiBkb2MubWQKICAgIGludGVudDogIkEga25vd2xlZGdlIHVuaXQgd2l0aCBhIGNvcnJlY3QgY29udGVudF9oYXNoLCB1bmRlciBhIHZhbGlkbHkgc2lnbmVkIG1hbmlmZXN0LiIKICAgIHNjb3BlOiBnbG9iYWwKICAgIGF1ZGllbmNlOiBbaHVtYW4sIGFnZW50XQogICAgdHJpZ2dlcnM6IFtoYXNoZWRdCiAgICBraW5kOiBrbm93bGVkZ2UKICAgIGNvbnRlbnRfaGFzaDoKICAgICAgYWxnb3JpdGhtOiBzaGEyNTYKICAgICAgdmFsdWU6ICIzYjZlMDM0ZTk3Zjc2NjA2NDY3ZWVkMDRjMzg0MTZhNDEzNjk2MjA3M2YxODk3OWZhZWVlZjk4MTE4ZTBiZGRhIgo=");

    private static final byte[] RFC10073_SELF_TEST_VALID_SIGNATURE = Base64.getDecoder().decode(
            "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");

    private static final byte[] RFC10073_SELF_TEST_EMPTY_PRIMITIVE_CONTEXT_SIGNATURE = Base64.getDecoder().decode(
            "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");

    private static final byte[] RFC10073_SELF_TEST_ED25519_FLIPPED_SIGNATURE = Base64.getDecoder().decode(
            "2fnxURpOYKUecpqmfpKY9HvRr4eLwxWUwTJO03GYVMmy+9z5UjWLvIzZKO+WV6QiUjsYW13V4aeBluN3wgNA81xCYy8S5BPmgHm27JwgR9pK/ZgC0k/xJLOmSkHPe84ItuF7EjWjZ4ScdRLPj8FCqIGr4XSAugGYiRELCyPgNB1gqgMi8cYs2Yp6iJ/tqPEvaVQulYLqSBHeZmpX/EG5mAHjvg5MoJEet6PjKIYaeRbbc1O+nvxcIwKzOeIeyziiT5F2lsqm40aICT6ELQnC0m7tWFNHxGbnd5Eul78bmRhXuzrOKTnehBDFxoyZlJ2Xxc37KjbuvdYqWq9DEEJ3QTyUmA7pSgdnN8O2UCdliBKpLghu+lcnHNqhWOGhplRGV/ec7hGJW0sdREdL2OCd2FqMehnGqKBfOltzBvNbYOMc/aerG2f69NcePNdByLF8FgzoJoHdyevZ8CmyDgj7s2OD8cNE+bDgZNN3gN9qZymEUC6COOSJLDytoGV343A5MnKyYIm4xBgDjvk16ijVmlaFJesE/XHJprL1megONJMNEhxVQLWqGpznIlBMqzA7wYWt6SeXMv7SZc93mZqvMdRFHYdzzo0pj15UfLwXGhDvCT1owJ7EBCUmiPU1jWx03NSUeJbPaUt60D0aUVGlcPgfBW92h/DqnozUQ7/jZ3zKIAk4xCAN5RFbaTl6s8V1BvqC0fSf1u1GV+Au2rAYK7EAiCFD7voVYpys3eprH2lJGuMPi1AjolFMp9ZfU9mszMqY6AATLPEPOm54OS9II523IlYG9Zq67OuynaYBLg9mVkm3QU/Mq1jgmjoU+E1nNB6Mu/Z/PMTXseGG6LDlmmASqPzvuWhIqgs1CSWYL8/+psa5cO0sEvZMfcxXeA/hI6nI+0fdgdXaChGLXKKTM0xLJzCui2ahrNVF9LN/whDglPRhQ7jkHV0CPTUwXHN34h+LLRAqt8NvBxlLpJKE8rQBxP6KcpsXdlCFZDqrTg/KQ3cIL6U5PK7zldb9KBAuh9F0Vi7I/T5khXT1uU/9dQLHGcK3zrU0FxinkfTq1bVuIdKFn8YFy8iQEwC1KKaUFGEXsWaByclfqGkFd7UyvoBEfweWbWWKHMoEZtF57l2UU9mGkeH9FClLeslMStFZYxfOldx0lgh+GRGg23bVc9f6lwPYUQkJAHgX8e9Uh0URDwSYdi7MWPmtO22OmpVWLpzQUVhoRc3yOR4ayuoxlL6XTRuoy1dkQLTGyKOILoSTntuzUCzjxw6XcehUu02Hoo1GEfp0B6z5UFtiemjQGGrMTjQYnPqKtttIGCA1TAjZ8+ovmoXrOuK/KN5mf5csYx9HBt6ku57bmMcQuYY/WJ1MS6IrlQpYaHQp9QBXjE0ejc20fNbIcFfZ4YnjGRVjAsjZT5flwkdoRFo3xuNRAAdQwQfGNiGGnebRToavAz241b+CjSwSuGTWZVR0wP+WZIHRetc2OyKN3ImsTWfjSYansonYaKKaD3KcAgK14D71JVQlKC42xPELsF8iSTJKatUfA+NOCExzeuQHxYj159N4+JqwIw0tiy7AaDZs8CzBWbYIQTBo28IaKCmTD5K3k7dyzBy40xvbEDvXFHqC1Z4pjTjOEc4nO5+byzF/9ubtQ2CLfjzWRl25I5Fugcp1KbXdemKHrX01qOEWQaHbeoqJRAgkivo0vj7Gyzpj+amxBz7Acf35v08+TUtZatPmmsm2yEq3rBmkJfw08ApGMY3BFoEzxKByBWj3ilhOQGhiDc7UfKcEeal4/QpKHLv3lEurOkCGGJPJ0bJ4zkgUe5jr3rKTUZZzhCPmlclAplChvm2GzJRXWkrKrm17i+n0+vyZpcYMrteKPD6PXVwG+Kzlk0rhkmTFObVg0lM20FyqcwamvazG0f003iZap0CI5dZ7s2fxP3Ly++UiDACiLAY+9D5i/YXpQgayn3GRIywjDbypTacQ/NDnz46RlQL9PAO13UyzljWCZ3V1eINjYOEHNUdUXQWRtl3iXLtH9rKbVQF/7brb98TQir22EQPq2p+lv3EfiUEqKj2c6QDQCCLNMNcYfuSt2aaRLURRa5Aa9aDvHvCr6TxKIiWs8Rozq/xuRrPinBqA6uZYTsE2poLR9sfkR213eC/UrJviy7hSDmnjsbEea8RHVjCqjeuUy/qcIGeRQIDu++EbKvJNS54CR/0pCXi73F7sIQmn0bOL5U/I6JDd/KuW7Npgf59wBTjOdM+af5EZNTKtRFDoTvEYddEowgAWOuCRXfmmXvBvTRxcwg3aAg0LqsvqC7jZ/mi+j7/FizPk6bdKfHl/o1Bry9sYTsVZbCvAbOipJHrWmT4a4+VGzNeQO3ZATohxcMr0p8NKeGayCYgn6UcMxTMytNmLS/ohhC5FtpjMV9GX0nS03jvvHKzSJ3VJoJzA6TIinON/3yWt1DFw1SAwx+m3g0A1tdtzfHOcL8pbEnQYJQ0InTz5eRgGRRnWvz6JRvnfPaTxMyKjiNVr8OoTAGkXY2NJBxj1qMK/T2Afn+KkSpNihcNkijskYCRVQXHu+LgHNiTowbcn1t/4wP1GqAdj2M+jbpZi3rrA9QtqI4E5+deNiko/Qybmwz8Lcuf4EPqrQ9Qa4jytRfi2mMNcbP2ZNnRRc9DgIFRpBsvMm98QOUQJas9Ux8UkwttR7x0ZEvZyzchIVUML2QQXLAV/N8dwvABWqd45utr/cmIdJKzZw2X/TAqUrucBx6gTUNurwlb3q0wAijYTw3GFwuWCmVztR5OUtPG3WVqAvjba90xmwYRxThu9ud8aE7c6eWG6AJDnuyEKTkac478c2TTSWABfGAhRyfNwhnudjKG+TOmcMHFvxsjI6MRYUQ5zuqwCMjJVm2ICgaDwcRqOf2RsWd48DM7pQ9sri8GJS3Zw9jm8MErnWHis9mg54pPBmEbxUJTr/iGg+NpwXZEHpB4cJAOIYx6SGfno/G1NZfAFaW9K6kjfVl1EStVsF6rE0LlYBNuQQArLjS9ZXHEconf/IgKnDP9rtGrwXVbUa3lCokBXy3/Xtkmc0yl3MlmeXR+Kh7zm5Z8D5Mj8hxzeR6PV6fBl5eTIqq4axd0XP8aUff0IteesW6ir/xoHqZS9tOyqNqrhdIJeMWUvebUInRGfoPCdo+01YkcOnh3O3rutk0Vb5ZWRd6NFVD91dMhrExCtkjUYq76xz6SlvOMIDB4aUwt+45FDYL6JuEmvwEpez78mrScV9v52elOV0EGL3FFbiAmmxRbdvS4CpxK/quKCjzLi4JAWvHL7Icc+i8Ew5Eaddv2CPzVlY+gjGAHsXmAGpof4iEvxh8/63j7XWOdFbH2CpU2JzSQcIZ5nhG8GZPAl5JL26YJ7sBbkimAlgNd5QY3oOsC+icFxIokGXxXK2wg9Eq208TZcKw4qbzCCEqdxpWk80hp8DMHe5+no+mvnA8Q3e/Lh+KrTMbAXhXZKaTdYWmiYbcz4uPosHp5i8+KE2iPi5sEZlk53w/Ei7Tdr3GiloRu+gMTsKj8jH9TgavDBVVFXWYV+O8YN9e9K6W8sXCh73+yf6KkLIYB6i+juVokBm2UAmcX9BloN9DT7aHCpqLmmvcLhSswiVKZ1Su1a4e6Bd0P70Nsu2BBZsPCKMXLxgBCui19UW+j/O90HNQr266lggg3kHRnZZzmeTTYcSN4V+QMKwwpoDFlYS7iSfmrjWsQIzTZv2OrEfJNBS/x5HOjU0zYwvocIFrz+O4tpD5UUVk0KGNnktIKMcxWbRPykBhV+2bHDWPhO75nCf4vFQDnrZS2AACdn2YPk/xtwHAzYDnBYw8kwL84K9tnn1NtSQd1fM8D8Kr7ampaYCbZL8uv6PIVrSgfWaMtm504uiJ79IUMrD4sbFCuKmi4q57bWpWC69rZnFuyUNHdr9LjYAaztI/qLm7Hf4su2vTVGeWS5VvQc1O1Rq2SLvOxHLqfXdf4aug/+RyuSNRWJ5ZC8zwmQCix6NmSwOpLtJdhJcdifsdq35sdUnaA0sooeEc65KwpB6Ra0SnQO2KnjcF3++AXn4KBgE8oZSciCjrgC5jtJserRJoAd/d/OoThMLkn/8URQUGEgML7v2CkWcbggebCy0v3Eh3+KU36xPgD4kUS/z/1dfGGoKCXuDj2EG0u/VKOhQHy8b5v91Yh4ZaZAa9IMAr1fPXd61U7lIVivTy4HYrrYaZAcAk/0rBD0BpF++FQqTT4rQDAQ9LY/1uw3KX0ERPTpb0koGiRjU6xEhomPHhfih6Ez4gu+F5IdHoLOZDPRKTUU5HlsG8SC0PAQe0gj2qmlpVDqGYg4wspBUFVxgq71+QcLs77j+AdHbY4lLS5HY2hql6LBw8bN3yJQW3+Ij67I5untCDs8R4eNoMQAAAAACA4SICszxLFJJ59oioPBcx3oRNqNF6RSLm/Bf4Q2fWgyZALW2K3ycvUIlEzWA4wIezBJ574k6EQN33onD/RnQJWo2fftDA==");

    private static boolean startsWith(byte[] data, byte[] prefix) {
        if (data.length < prefix.length) {
            return false;
        }
        for (int i = 0; i < prefix.length; i++) {
            if (data[i] != prefix[i]) {
                return false;
            }
        }
        return true;
    }

    /**
     * RFC-0032 S3.3 rule 7: "canonical base64" -- RFC 4648 S4 standard alphabet, padded, no
     * whitespace or other characters, and "decoding the string and encoding the result again
     * yields the identical string." The round-trip check is the authoritative test; it is
     * run in addition to (not instead of) {@code Base64.getDecoder()}'s own strictness, so
     * correctness here does not depend on exactly which non-canonical inputs the JDK decoder
     * happens to reject on its own.
     */
    static byte[] strictBase64Decode(String s) {
        byte[] decoded = Base64.getDecoder().decode(s);
        String reencoded = Base64.getEncoder().encodeToString(decoded);
        if (!reencoded.equals(s)) {
            throw new IllegalArgumentException("not canonical base64");
        }
        return decoded;
    }

    static boolean isCanonicalBase64(String s) {
        try {
            strictBase64Decode(s);
            return true;
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    private static byte[] hexToBytes(String hex) {
        byte[] out = new byte[hex.length() / 2];
        for (int i = 0; i < out.length; i++) {
            out[i] = (byte) Integer.parseInt(hex.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }
}
