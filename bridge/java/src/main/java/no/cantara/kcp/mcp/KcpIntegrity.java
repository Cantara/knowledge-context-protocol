package no.cantara.kcp.mcp;

import no.cantara.kcp.model.ContentHash;
import no.cantara.kcp.model.KnowledgeUnit;
import org.yaml.snakeyaml.LoaderOptions;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.SafeConstructor;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * KCP bridge content-integrity gate (RFC-0018 / RFC-0019 / RFC-0032) — Java port.
 *
 * {@code kcp render} already verifies a manifest's detached signature, recomputes
 * per-unit content_hash digests, and fails closed on {@code kind: skill}/{@code service}/
 * {@code executable} units (NEVER_LOAD_KINDS, S4.3a). None of that ran in the Java
 * bridge's serving path. This mirrors bridge/typescript/src/integrity.ts (same tier
 * semantics) — not the full tier/origin-pinning model, which stays CLI-only.
 *
 * The {@code <manifest>.sig} envelope itself — strict parsing, the algorithm registry,
 * allowlist binding and {@code additional_signatures} — is RFC-0032; see
 * {@link KcpSignatureEnvelope} and {@link KcpSignatureRegistry}. {@code trusted-keys.yaml}
 * (the allowlist) is unaffected by RFC-0032 and stays YAML.
 */
final class KcpIntegrity {

    private KcpIntegrity() {}

    static final Path DEFAULT_KEYS_PATH =
        Path.of(System.getProperty("user.home"), ".kcp", "trusted-keys.yaml");

    /** Governed kinds `kcp render` never marks load-eligible (S4.3a, S16.3 C4).
     *  No manifest field overrides this. */
    static final Set<String> NEVER_LOAD_KINDS = Set.of("service", "executable", "skill");

    static boolean isNeverLoadKind(String kind) {
        return kind != null && NEVER_LOAD_KINDS.contains(kind);
    }

    enum Tier { TRUSTED, KNOWN, UNSIGNED, FAILED }

    /**
     * {@code algorithm}/{@code quantumSafe} (RFC-0033 S9) describe the DETERMINING
     * candidate — mirrors {@code cli/src/render.ts}'s {@code trust.signature.algorithm}/
     * {@code .quantum_safe}. Both are {@code null} whenever {@code tier} is
     * {@code UNSIGNED} or {@code FAILED} (no determining candidate exists). This bridge
     * implements neither scopes nor origin pinning (S6.5 is CLI-only), so there is no
     * quantum-safe PIN to report here — only whether the signature that actually
     * determined this tier happens to be quantum-safe.
     */
    record SignatureStatus(Tier tier, String keyId, String reason, String algorithm, Boolean quantumSafe) {
        SignatureStatus(Tier tier, String keyId, String reason) {
            this(tier, keyId, reason, null, null);
        }
    }

    private static Yaml yamlReader() {
        return new Yaml(new SafeConstructor(new LoaderOptions()));
    }

    /**
     * Verify a manifest's detached {@code <manifest>.sig} against a trusted-keys
     * allowlist (RFC-0032 S5 verification procedure). Fails closed: a {@code .sig}
     * present but malformed, unregistered, or cryptographically invalid is
     * {@code FAILED}, never silently ignored and never an unhandled error (S3.3). An
     * absent {@code .sig} is {@code UNSIGNED}, not an error — matches render.ts's
     * no-pinning-info default. This bridge does not implement origin scope pinning
     * (RFC-0018 S4.1 is CLI-only), so the tier is always TRUSTED or KNOWN once a
     * signature is present and verifies — never the pinned-origin FAILED case.
     */
    static SignatureStatus verifyManifestSignature(Path manifestPath, Path keysPath) {
        Path sigPath = manifestPath.resolveSibling(manifestPath.getFileName() + ".sig");
        if (!Files.exists(sigPath)) {
            return new SignatureStatus(Tier.UNSIGNED, null, null);
        }

        KcpSignatureEnvelope.ParsedEnvelope envelope;
        try {
            envelope = KcpSignatureEnvelope.parse(Files.readAllBytes(sigPath));
        } catch (KcpSignatureEnvelope.Malformed e) {
            return new SignatureStatus(Tier.FAILED, null, "malformed signature envelope: " + e.getMessage());
        } catch (Exception e) {
            // RFC-0032 S3.3: "A verifier MUST reach [malformed] without raising an
            // unhandled error" — any other failure reading the file is FAILED, not a crash.
            return new SignatureStatus(Tier.FAILED, null, "unreadable signature file: " + e.getMessage());
        }

        byte[] manifestBytes;
        try {
            manifestBytes = Files.readAllBytes(manifestPath);
        } catch (IOException e) {
            return new SignatureStatus(Tier.FAILED, envelope.top().keyId(), "unreadable manifest: " + e.getMessage());
        }

        List<KcpSignatureEnvelope.Candidate> candidates = new ArrayList<>();
        candidates.add(envelope.top());
        candidates.addAll(envelope.additional());

        // RFC-0032 S5.1/S5.4: evaluate every candidate, top level first, in envelope
        // order. The top level is never skipped: an unregistered/unimplemented or
        // cryptographically invalid top-level signature is fatal (FAILED). An
        // additional candidate this runtime does not implement is recorded and
        // surfaced (S6.3) but never fatal and never contributes to the tier; an
        // additional candidate this runtime DOES implement is fatal if it fails,
        // exactly like the top level. Every verified candidate with allowlist
        // standing is collected (not just the first) so the ranking below — RFC-0033
        // S5.4 — can prefer a later quantum-safe one over an earlier classical one.
        List<KcpSignatureEnvelope.Candidate> standing = new ArrayList<>();
        for (int idx = 0; idx < candidates.size(); idx++) {
            KcpSignatureEnvelope.Candidate c = candidates.get(idx);
            boolean isTop = idx == 0;
            KcpSignatureRegistry.VerifyResult result =
                    KcpSignatureRegistry.verifyCandidate(KcpSignatureRegistry.PRODUCTION_TABLE, c, manifestBytes);

            if (result == KcpSignatureRegistry.VerifyResult.UNSUPPORTED) {
                if (isTop) {
                    return new SignatureStatus(Tier.FAILED, c.keyId(),
                            "unregistered or unimplemented algorithm: " + c.algorithm());
                }
                System.err.println("kcp: additional signature algorithm '" + c.algorithm()
                        + "' (key_id=" + c.keyId() + ") is not implemented by this verifier"
                        + " and was not verified (RFC-0032 S6.3)");
                continue;
            }
            if (result == KcpSignatureRegistry.VerifyResult.INVALID) {
                return new SignatureStatus(Tier.FAILED, c.keyId(),
                        isTop ? "signature verification failed"
                              : "additional signature verification failed (key_id=" + c.keyId() + ")");
            }

            // result == VALID
            if (isAllowlisted(keysPath, c.keyId(), c.algorithm(), c.publicKeyB64())) {
                standing.add(c);
            }
        }

        // RFC-0033 S5.4: the first candidate with standing that is ALSO
        // quantum-safe; else the first with standing at all (RFC-0032's original
        // rule, unchanged) — mirrors cli/src/render.ts's `determineCandidate` and
        // kcp_mcp.integrity.verify_manifest_signature's equivalent ranking, so all
        // three agree on which candidate a dual-signed manifest is reported under.
        KcpSignatureEnvelope.Candidate determining = null;
        for (KcpSignatureEnvelope.Candidate c : standing) {
            if (isQuantumSafe(c.algorithm())) {
                determining = c;
                break;
            }
        }
        if (determining == null && !standing.isEmpty()) {
            determining = standing.get(0);
        }

        if (determining != null) {
            return new SignatureStatus(Tier.TRUSTED, determining.keyId(), null,
                    determining.algorithm(), isQuantumSafe(determining.algorithm()));
        }
        String topAlgorithm = envelope.top().algorithm();
        return new SignatureStatus(Tier.KNOWN, envelope.top().keyId(), null,
                topAlgorithm, isQuantumSafe(topAlgorithm));
    }

    /** True if {@code algorithm} names a PRODUCTION_TABLE row whose {@code quantumSafe}
     *  field is {@code true} (RFC-0033 S3.1/S6.1). False for an unregistered name. */
    private static boolean isQuantumSafe(String algorithm) {
        KcpSignatureRegistry.AlgorithmRow row =
                KcpSignatureRegistry.lookup(KcpSignatureRegistry.PRODUCTION_TABLE, algorithm);
        return row != null && row.quantumSafe();
    }

    /**
     * RFC-0032 S5.3 allowlist binding: a candidate has allowlist standing only if
     * {@code key_id}, {@code algorithm} and {@code public_key} all equal one allowlist
     * entry. An entry without {@code algorithm} is read as an {@code EdDSA} entry; an
     * entry that lacks {@code key_id} or {@code public_key} matches nothing (this is
     * now the whole reason a candidate's own {@code key_id} can never be absent either:
     * RFC-0032 S3.3 rule 6 makes an envelope with no {@code key_id} malformed before it
     * ever reaches this method).
     */
    @SuppressWarnings("unchecked")
    private static boolean isAllowlisted(Path keysPath, String keyId, String algorithm, String publicKeyB64) {
        if (keysPath == null || !Files.exists(keysPath)) return false;
        try {
            Object doc = yamlReader().load(Files.readString(keysPath));
            if (!(doc instanceof Map<?, ?> docMap)) return false;
            Object keysObj = docMap.get("keys");
            if (!(keysObj instanceof List<?> keys)) return false;
            for (Object k : keys) {
                if (!(k instanceof Map<?, ?> entry)) continue;
                String entryKeyId = asString(entry.get("key_id"));
                String entryPublicKey = asString(entry.get("public_key"));
                if (entryKeyId == null || entryPublicKey == null) {
                    continue; // S5.3: an entry lacking either matches nothing.
                }
                String entryAlgorithm = asString(entry.get("algorithm"));
                if (entryAlgorithm == null) {
                    entryAlgorithm = "EdDSA"; // S5.3/S7: absent algorithm means an EdDSA entry.
                }
                if (entryKeyId.equals(keyId) && entryAlgorithm.equals(algorithm) && entryPublicKey.equals(publicKeyB64)) {
                    return true;
                }
            }
        } catch (Exception ignored) {
            // Unreadable/malformed allowlist => not trusted; falls through to KNOWN, not FAILED
            // (the signature itself already validated — this only affects the trust tier).
        }
        return false;
    }

    private static String asString(Object o) {
        return o == null ? null : o.toString();
    }

    enum HashStatus { VERIFIED, ABSENT, MISMATCH }

    record ContentVerification(HashStatus status, String algorithm, String expected, String observed) {}

    /**
     * Recompute a unit's declared content_hash against the bytes on disk (RFC-0019
     * S3.3, C11). A unit with no content_hash is {@code ABSENT} — not an error — but
     * {@code MISMATCH} must never be treated as servable: it is exactly the
     * manifest-relocation / content-swap signal {@code kcp render} demotes to a
     * stripped pointer for.
     */
    static ContentVerification verifyUnitContentHash(KnowledgeUnit unit, Path resolvedPath) {
        ContentHash declared = unit.contentHash();
        if (declared == null || declared.algorithm() == null || declared.value() == null) {
            return new ContentVerification(HashStatus.ABSENT, null, null, null);
        }
        String observed;
        try {
            observed = digestHex(resolvedPath, declared.algorithm());
        } catch (Exception e) {
            observed = null;
        }
        if (observed == null || !observed.equalsIgnoreCase(declared.value())) {
            return new ContentVerification(HashStatus.MISMATCH, declared.algorithm(), declared.value(), observed);
        }
        return new ContentVerification(HashStatus.VERIFIED, declared.algorithm(), declared.value(), observed);
    }

    private static String digestHex(Path file, String algorithm) throws Exception {
        String javaAlg = switch (algorithm) {
            case "sha256" -> "SHA-256";
            case "sha384" -> "SHA-384";
            case "sha512" -> "SHA-512";
            default -> throw new IllegalArgumentException("unsupported content_hash algorithm: " + algorithm);
        };
        MessageDigest md = MessageDigest.getInstance(javaAlg);
        byte[] digest = md.digest(Files.readAllBytes(file));
        StringBuilder sb = new StringBuilder();
        for (byte b : digest) sb.append(String.format("%02x", b));
        return sb.toString();
    }
}
