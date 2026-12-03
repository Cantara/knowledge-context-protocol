package no.cantara.kcp.mcp;

import no.cantara.kcp.model.ContentHash;
import no.cantara.kcp.model.KnowledgeUnit;
import org.yaml.snakeyaml.LoaderOptions;
import org.yaml.snakeyaml.Yaml;
import org.yaml.snakeyaml.constructor.SafeConstructor;

import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * KCP bridge content-integrity gate (RFC-0018 / RFC-0019) — Java port.
 *
 * {@code kcp render} already verifies a manifest's detached signature, recomputes
 * per-unit content_hash digests, and fails closed on {@code kind: skill}/{@code service}/
 * {@code executable} units (NEVER_LOAD_KINDS, S4.3a). None of that ran in the Java
 * bridge's serving path. This mirrors bridge/typescript/src/integrity.ts exactly
 * (same wire format for {@code <manifest>.sig} and {@code trusted-keys.yaml}, same
 * tier semantics) — not the full tier/origin-pinning model, which stays CLI-only.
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

    record SignatureStatus(Tier tier, String keyId, String reason) {}

    private static Yaml yamlReader() {
        return new Yaml(new SafeConstructor(new LoaderOptions()));
    }

    /**
     * Verify a manifest's detached {@code <manifest>.sig} against a trusted-keys
     * allowlist (RFC-0018 S4.2 EdDSA profile). Fails closed: a {@code .sig} present
     * but invalid or unparseable is {@code FAILED}, never silently ignored. An
     * absent {@code .sig} is {@code UNSIGNED}, not an error — matches render.ts's
     * no-pinning-info default.
     */
    @SuppressWarnings("unchecked")
    static SignatureStatus verifyManifestSignature(Path manifestPath, Path keysPath) {
        Path sigPath = manifestPath.resolveSibling(manifestPath.getFileName() + ".sig");
        if (!Files.exists(sigPath)) {
            return new SignatureStatus(Tier.UNSIGNED, null, null);
        }

        Map<String, Object> sig;
        try {
            Object doc = yamlReader().load(Files.readString(sigPath));
            if (!(doc instanceof Map)) {
                return new SignatureStatus(Tier.FAILED, null, "unparseable signature file");
            }
            sig = (Map<String, Object>) doc;
        } catch (Exception e) {
            return new SignatureStatus(Tier.FAILED, null, "unparseable signature file: " + e.getMessage());
        }

        String keyId = asString(sig.get("key_id"));
        String algorithm = asString(sig.get("algorithm"));
        String publicKeyB64 = asString(sig.get("public_key"));
        String signatureB64 = asString(sig.get("signature"));

        if (!"EdDSA".equals(algorithm) || publicKeyB64 == null || signatureB64 == null) {
            return new SignatureStatus(Tier.FAILED, keyId, "malformed signature file");
        }

        boolean valid;
        try {
            byte[] manifestBytes = Files.readAllBytes(manifestPath);
            byte[] publicKeyDer = Base64.getDecoder().decode(publicKeyB64);
            byte[] signatureBytes = Base64.getDecoder().decode(signatureB64);

            KeyFactory kf = KeyFactory.getInstance("Ed25519");
            PublicKey publicKey = kf.generatePublic(new X509EncodedKeySpec(publicKeyDer));

            Signature verifier = Signature.getInstance("Ed25519");
            verifier.initVerify(publicKey);
            verifier.update(manifestBytes);
            valid = verifier.verify(signatureBytes);
        } catch (Exception e) {
            return new SignatureStatus(Tier.FAILED, keyId, "signature verification error: " + e.getMessage());
        }

        if (!valid) {
            return new SignatureStatus(Tier.FAILED, keyId, "signature verification failed");
        }

        boolean trusted = isAllowlisted(keysPath, keyId, publicKeyB64);
        return new SignatureStatus(trusted ? Tier.TRUSTED : Tier.KNOWN, keyId, null);
    }

    @SuppressWarnings("unchecked")
    private static boolean isAllowlisted(Path keysPath, String keyId, String publicKeyB64) {
        if (keysPath == null || !Files.exists(keysPath)) return false;
        try {
            Object doc = yamlReader().load(Files.readString(keysPath));
            if (!(doc instanceof Map<?, ?> docMap)) return false;
            Object keysObj = docMap.get("keys");
            if (!(keysObj instanceof List<?> keys)) return false;
            for (Object k : keys) {
                if (k instanceof Map<?, ?> entry
                        && keyId != null && keyId.equals(asString(entry.get("key_id")))
                        && publicKeyB64.equals(asString(entry.get("public_key")))) {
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
