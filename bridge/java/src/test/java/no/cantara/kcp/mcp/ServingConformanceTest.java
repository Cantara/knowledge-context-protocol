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

    private static Expected readExpected(Path dir) throws IOException {
        JsonNode root = JSON.readTree(Files.readString(dir.resolve("expected.json")));
        String startup = root.get("server_startup").asText();
        Map<String, String> reads = new java.util.LinkedHashMap<>();
        JsonNode readsNode = root.get("reads");
        if (readsNode != null) {
            Iterator<Map.Entry<String, JsonNode>> it = readsNode.fields();
            while (it.hasNext()) {
                Map.Entry<String, JsonNode> e = it.next();
                reads.put(e.getKey(), e.getValue().asText());
            }
        }
        JsonNode tierNode = root.get("signature_tier");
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
