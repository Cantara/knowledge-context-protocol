package no.cantara.kcp.mcp;

import java.security.KeyFactory;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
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
                    "ed25519-pure"));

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
     * cannot implement"). RFC-0033 registers a second row, {@code ML-DSA-65-Ed25519} /
     * construction {@code rfc10073-mldsa-ed25519}, but this PR (Track B, PR B2) adds no
     * entry for it here: per-language verification is PRs B3-B5. Until then this map
     * correctly has no entry for it, so {@link #isAlgorithmImplemented} reports it as not
     * implemented in this runtime.
     */
    private static final Map<String, ConstructionVerifier> CONSTRUCTIONS = Map.of(
            "ed25519-pure", KcpSignatureRegistry::verifyEd25519Pure);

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
     * <p>Deliberately generic, not a per-algorithm hardcoded skip list: the PR that wires
     * {@code rfc10073-mldsa-ed25519} into {@link #CONSTRUCTIONS} (B3) makes
     * {@link #isAlgorithmImplemented} start reporting it as implemented with no change to
     * any fixture or caller -- the capability-gated serving fixtures added by this PR (B2)
     * read exactly this method. If that construction's correctness depends on a JDK/Bouncy
     * Castle combination that can mis-handle it (the Java analogue of the Node version split
     * S4.5 documents), B3 registers a self-test here too, so a build that dispatches to it
     * but gets it wrong is still reported as not implemented.
     */
    private static final Map<String, BooleanSupplier> CONSTRUCTION_SELF_TESTS = Map.of();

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
