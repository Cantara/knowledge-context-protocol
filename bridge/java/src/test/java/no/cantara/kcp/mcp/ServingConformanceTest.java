package no.cantara.kcp.mcp;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import io.modelcontextprotocol.spec.McpSchema;
import no.cantara.kcp.model.KnowledgeUnit;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.TestFactory;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.fail;

/**
 * KCP Serving Conformance Suite — Java side.
 *
 * Reads the SAME shared fixtures as the TypeScript and Python serving-conformance
 * runners (conformance/fixtures/serving/, one directory up from the parser/validator
 * conformance suite's fixtures) and checks the same two questions those runners check:
 *
 *   1. does the bridge refuse to start serving a manifest whose signature doesn't
 *      validate (RFC-0018 S4.2)?
 *   2. does the bridge refuse to read a unit whose content_hash doesn't match the
 *      file on disk (RFC-0019 S3.3), or whose kind is in NEVER_LOAD_KINDS (S4.3a)?
 *
 * Unlike the TypeScript/Python runners (standalone scripts, since those bridges
 * export their serving internals as importable functions), this suite is a JUnit
 * test: {@code KcpServer.buildResources}/{@code ResourceHandler} are package-private
 * by design (tests invoke handlers directly, without a transport — see
 * {@code KcpAttestationGatingTest}), so a same-package JUnit test is the natural
 * place to exercise them, while the fixtures and expected outcomes themselves are
 * the single shared source of truth across all three bridges.
 *
 * As of 2026-12-03, the Java bridge has no signature or content_hash verification
 * at all (see KcpContent.read) — so every scenario in this suite that expects a
 * refusal is EXPECTED TO FAIL here until that gap is closed, same as it was for
 * TypeScript before bridge/typescript/src/integrity.ts was wired in. A failing test
 * here is the gap made visible as a number, not a bug in the test.
 */
class ServingConformanceTest {

    private static final Path FIXTURES_ROOT = Path.of("../../conformance/fixtures/serving");
    private static final ObjectMapper JSON = new ObjectMapper();

    // RFC-0032 PR A6: `signatureTier` is optional ("trusted" | "known" | "unsigned") —
    // see conformance/README.md's "signature_tier" section. KcpServer.buildResources()
    // (the real entry point server_startup/reads below drive) doesn't expose trust
    // tier at all: NEVER_LOAD_KINDS/content_hash gate every tier identically (RFC-0018
    // §4.3a, RFC-0019 §3.3), so "trusted" vs "known" never changes server_startup or
    // reads. Checked, only when present, via KcpIntegrity.verifyManifestSignature()
    // directly (same package, so this needs no production code change) — for the
    // allowlist-binding and additional_signatures fixtures where that's the only
    // observable difference.
    private record Expected(String serverStartup, Map<String, String> reads, String signatureTier, String note) {}

    /**
     * RFC-0032 PR A2 schema, first used by RFC-0033 (PR B2): {@code requires} is a
     * list of {@code "signature:<algorithm-name>"} strings this runner must implement
     * for the fixture's main expectation to apply; otherwise {@code if_unsupported}'s
     * outcome applies instead, overriding only {@code server_startup}/{@code
     * signature_tier} (never {@code reads} -- conformance/README.md). Capability comes
     * from {@link KcpSignatureRegistry#isAlgorithmImplemented}'s known-answer self-test
     * (RFC-0033 §4.5), never a version/import check or a hardcoded per-language skip
     * list.
     */
    private static boolean hasRequiredCapabilities(JsonNode requiresNode) {
        if (requiresNode == null || !requiresNode.isArray()) {
            return true;
        }
        for (JsonNode cap : requiresNode) {
            String s = cap.asText();
            int idx = s.indexOf(':');
            if (idx < 0 || !"signature".equals(s.substring(0, idx))) {
                return false;
            }
            String name = s.substring(idx + 1);
            if (!KcpSignatureRegistry.isAlgorithmImplemented(KcpSignatureRegistry.PRODUCTION_TABLE, name)) {
                return false;
            }
        }
        return true;
    }

    /**
     * Added 2026-12-09: {@code if_unsupported_runner_family} ({@code "cli"} or
     * {@code "bridge"}, absent = every family) says which runner family
     * {@code if_unsupported} describes. A capability gap can have two different
     * correct answers (the CLI's pin/origin logic, RFC-0033 §6.5, is CLI-only, so
     * an unsupporting runtime can refuse for the CLI while every bridge, having
     * no pin concept, still succeeds via a top-level fallback candidate, or vice
     * versa) — a runner outside the named family ignores {@code if_unsupported}
     * and stays on the main expectation regardless of its own capability
     * support. See ml-dsa-65-ed25519-dual-signed-trusted's expected.json
     * {@code _note} for the motivating case (caught by the TypeScript bridge's
     * own Node 20/22 CI run, not by this test, since Bouncy Castle's ML-DSA
     * support doesn't depend on the JDK version this suite runs under).
     */
    private static boolean appliesToThisFamily(JsonNode root) {
        JsonNode family = root.get("if_unsupported_runner_family");
        if (family == null || family.isNull()) {
            return true;
        }
        return "bridge".equals(family.asText());
    }

    private static Expected readExpected(Path dir) throws IOException {
        JsonNode root = JSON.readTree(Files.readString(dir.resolve("expected.json")));
        JsonNode effective = root;
        if (appliesToThisFamily(root) && !hasRequiredCapabilities(root.get("requires"))) {
            JsonNode ifUnsupported = root.get("if_unsupported");
            if (ifUnsupported != null) {
                effective = ifUnsupported;
            }
        }
        String startup = effective.get("server_startup").asText();
        Map<String, String> reads = new java.util.LinkedHashMap<>();
        JsonNode readsNode = root.get("reads");
        if (readsNode != null) {
            Iterator<Map.Entry<String, JsonNode>> it = readsNode.fields();
            while (it.hasNext()) {
                Map.Entry<String, JsonNode> e = it.next();
                reads.put(e.getKey(), e.getValue().asText());
            }
        }
        // signature_tier comes from `effective` too, so if_unsupported's absence of
        // the field (as opposed to the main expectation's presence of it) correctly
        // means "not checked" rather than silently keeping the main expectation's
        // value (conformance/README.md: if_unsupported may differ only in
        // server_startup and signature_tier).
        JsonNode tierNode = effective.get("signature_tier");
        JsonNode note = root.get("_note");
        return new Expected(startup, reads, tierNode == null ? null : tierNode.asText(), note == null ? null : note.asText());
    }

    @TestFactory
    Stream<DynamicTest> servingScenarios() throws IOException {
        if (!Files.isDirectory(FIXTURES_ROOT)) {
            fail("Shared serving-conformance fixtures not found at " + FIXTURES_ROOT.toAbsolutePath());
        }
        List<Path> scenarioDirs = new ArrayList<>();
        try (var stream = Files.list(FIXTURES_ROOT)) {
            stream.filter(Files::isDirectory).sorted().forEach(scenarioDirs::add);
        }
        List<DynamicTest> tests = new ArrayList<>();
        for (Path dir : scenarioDirs) {
            tests.add(DynamicTest.dynamicTest(dir.getFileName().toString(), () -> runScenario(dir)));
        }
        return tests.stream();
    }

    private void runScenario(Path dir) throws Exception {
        Path manifestPath = dir.resolve("knowledge.yaml");
        Expected expected = readExpected(dir);

        Path keysPath = dir.resolve("trusted-keys.yaml");

        KcpServer.ResourceSet rs;
        String startup;
        try {
            rs = KcpServer.buildResources(manifestPath, false, List.of(), keysPath);
            startup = "ok";
        } catch (Exception e) {
            rs = null;
            startup = "refused";
        }

        assertEquals(expected.serverStartup(), startup,
            "server_startup for " + dir.getFileName() + (expected.note() != null ? " (" + expected.note() + ")" : ""));

        if (expected.signatureTier() != null) {
            KcpIntegrity.SignatureStatus sigStatus = KcpIntegrity.verifyManifestSignature(manifestPath, keysPath);
            assertEquals(expected.signatureTier(), sigStatus.tier().name().toLowerCase(),
                "signature_tier for " + dir.getFileName());
        }

        if (!"ok".equals(startup) || !"ok".equals(expected.serverStartup())) {
            return; // nothing left to read once startup has (correctly or incorrectly) refused
        }

        for (Map.Entry<String, String> entry : expected.reads().entrySet()) {
            String unitId = entry.getKey();
            String want = entry.getValue();
            KnowledgeUnit unit = rs.units().get(unitId);
            if (unit == null) {
                fail("reads[" + unitId + "]: no such unit in manifest (" + dir.getFileName() + ")");
            }
            String uri = KcpMapper.unitUri(KcpMapper.projectSlug(rs.primaryManifest().project()), unitId);
            KcpServer.ResourceHandler handler = rs.handlers().get(uri);
            String outcome;
            try {
                McpSchema.ReadResourceResult result = handler.handle(uri);
                outcome = result != null ? "served" : "refused";
            } catch (Exception e) {
                outcome = "refused";
            }
            assertEquals(want, outcome, "reads[" + unitId + "] for " + dir.getFileName());
        }
    }
}
