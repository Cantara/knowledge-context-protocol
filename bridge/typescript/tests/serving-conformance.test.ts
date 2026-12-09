/**
 * KCP Serving Conformance Suite — TypeScript MCP bridge side.
 *
 * Reads the SAME shared fixtures as the CLI (`cli/src/serving-conformance.test.ts`),
 * Java (`ServingConformanceTest`), and Python (`test_serving_conformance.py`)
 * serving-conformance checks (`conformance/fixtures/serving/`, three levels above
 * this package's own `tests/`) and checks the same `server_startup` question those
 * check (RFC-0018 §4.2 signature verification) plus the per-read gates (RFC-0018
 * §4.3a NEVER_LOAD_KINDS, RFC-0019 §3.3 content_hash).
 *
 * Added 2026-12-08 (PQC design review gate G2): `conformance/README.md` previously
 * claimed this bridge ran the shared suite via `integrity.test.ts` + `server.test.ts`,
 * but neither of those reads `conformance/fixtures/serving/` — `integrity.test.ts`
 * uses its own private fixture directory, and this bridge had no test driving the
 * shared fixtures at all. This file is that test, and — unlike the pre-existing
 * standalone `conformance/runners/typescript/serving_conformance_runner.ts` script,
 * which calls `verifyManifestSignature` directly — it drives the REAL server entry
 * point, `createKcpServer` (`server_startup`), and the real per-unit read path,
 * `readUnitContent` (`reads`), so a divergence in the actual startup/serving
 * behavior gets caught by `npm test` here, not only by a script nothing runs in CI.
 *
 * Pytest/vitest-style parametrized test (same it.each-over-scenario-dirs shape as
 * the CLI's `serving-conformance.test.ts`), so this runs as part of this package's
 * normal `npm test` — already covered by `vitest.config.ts`'s
 * `include: ["tests/**\/*.test.ts"]`, no configuration change needed — a real
 * regression gate, not just a report.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { createKcpServer } from "../src/server.js";
import { readUnitContent } from "../src/content.js";
import { verifyManifestSignature } from "../src/integrity.js";
import { isAlgorithmImplemented } from "../src/signature.js";

interface ExpectedServing {
  server_startup: "ok" | "refused";
  reads: Record<string, "served" | "refused">;
  /** RFC-0032 PR A6: optional, checked below via verifyManifestSignature()
   *  directly — createKcpServer()/readUnitContent() (the real entry points
   *  server_startup/reads above drive) don't expose trust tier at all, by
   *  design: a bridge's NEVER_LOAD_KINDS/content_hash gates apply at every
   *  tier (RFC-0018 §4.3a, RFC-0019 §3.3), so "trusted" vs "known" never
   *  changes server_startup or reads here. See conformance/README.md's
   *  "signature_tier" section. */
  signature_tier?: "trusted" | "known" | "unsigned";
  /** RFC-0032 PR A2 schema, first used by RFC-0033 (PR B2): capabilities
   *  ("signature:<algorithm-name>") this runner must have for the main
   *  expectation to apply; otherwise `if_unsupported`'s outcome applies
   *  instead. Capability is decided by `isAlgorithmImplemented`'s
   *  known-answer self-test (RFC-0033 §4.5), never by a hardcoded list. */
  requires?: string[];
  if_unsupported?: { server_startup: "ok" | "refused"; signature_tier?: "trusted" | "known" | "unsigned" };
  /** Added 2026-12-09: which runner family `if_unsupported` describes —
   *  "cli" or "bridge". Absent means every runner family (the schema's
   *  original, still-default meaning). A capability gap can have two
   *  different correct answers (the CLI's pin/origin logic, RFC-0033 §6.5,
   *  is CLI-only, so an unsupporting runtime can refuse for the CLI while
   *  every bridge — no pin concept — still succeeds via a top-level
   *  fallback candidate, or vice versa); a runner outside the named family
   *  ignores `if_unsupported` and is held to the main expectation instead,
   *  regardless of its own capability support. See this fixture's own
   *  ml-dsa-65-ed25519-dual-signed-trusted/expected.json `_note` for the
   *  motivating case (caught by this file's own Node 20/22 run in CI). */
  if_unsupported_runner_family?: "cli" | "bridge";
}

/** `requires: ["signature:<name>", ...]` — true only if every named algorithm
 *  is implemented in this runtime (RFC-0033 §4.5's self-test, not a version
 *  or import check). See conformance/README.md "Serving conformance". */
function hasRequiredCapabilities(requires: string[] | undefined): boolean {
  if (!requires) return true;
  return requires.every((cap) => {
    const [kind, name] = cap.split(":", 2);
    return kind === "signature" && isAlgorithmImplemented(name);
  });
}

const FIXTURES_ROOT = resolve(import.meta.dirname, "..", "..", "..", "conformance", "fixtures", "serving");

const SCENARIO_DIRS = existsSync(FIXTURES_ROOT)
  ? readdirSync(FIXTURES_ROOT)
      .map((entry) => join(FIXTURES_ROOT, entry))
      .filter((full) => statSync(full).isDirectory() && existsSync(join(full, "expected.json")))
      .sort()
  : [];

describe("kcp-mcp (TypeScript bridge) — serving conformance (shared fixtures)", () => {
  it("found the shared fixtures directory", () => {
    expect(SCENARIO_DIRS.length).toBeGreaterThan(0);
  });

  it.each(SCENARIO_DIRS.map((dir) => [dir.split("/").pop(), dir] as const))(
    "%s",
    (_name, dir) => {
      const manifestPath = join(dir, "knowledge.yaml");
      const keysPath = join(dir, "trusted-keys.yaml");
      const raw: ExpectedServing = JSON.parse(readFileSync(join(dir, "expected.json"), "utf-8"));
      const appliesToThisFamily =
        raw.if_unsupported_runner_family === undefined || raw.if_unsupported_runner_family === "bridge";
      const expected: ExpectedServing =
        !appliesToThisFamily || hasRequiredCapabilities(raw.requires) || !raw.if_unsupported
          ? raw
          : { ...raw, server_startup: raw.if_unsupported.server_startup, signature_tier: raw.if_unsupported.signature_tier };

      let startup: "ok" | "refused";
      let startupError: string | undefined;
      let manifestUnits: ReturnType<typeof createKcpServer>["manifest"]["units"] = [];
      try {
        const built = createKcpServer(manifestPath, {
          keysPath: existsSync(keysPath) ? keysPath : undefined,
          warnOnValidation: false,
        });
        manifestUnits = built.manifest.units;
        startup = "ok";
      } catch (e) {
        startup = "refused";
        startupError = e instanceof Error ? e.message : String(e);
      }
      expect(startup, startupError).toBe(expected.server_startup);

      if (expected.signature_tier !== undefined) {
        const sigStatus = verifyManifestSignature(manifestPath, keysPath);
        expect(sigStatus.tier, "signature_tier").toBe(expected.signature_tier);
      }

      if (startup !== "ok" || expected.server_startup !== "ok") return;

      for (const [unitId, want] of Object.entries(expected.reads)) {
        const unit = manifestUnits.find((u) => u.id === unitId);
        expect(unit, `reads[${unitId}]: no such unit in manifest`).toBeDefined();
        let outcome: "served" | "refused";
        try {
          readUnitContent(dir, unit!, `kcp://conformance/${unitId}`);
          outcome = "served";
        } catch {
          outcome = "refused";
        }
        expect(outcome, `reads[${unitId}]`).toBe(want);
      }
    }
  );
});
