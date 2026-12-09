/**
 * KCP Serving Conformance Runner — TypeScript implementation.
 *
 * Unlike conformance_runner.ts (which checks that the three bridges' PARSERS
 * agree on manifest validity), this runner checks that each bridge's SERVING
 * path agrees on what content it will actually hand to a connected agent:
 * does the bridge refuse to start for a manifest with an invalid signature
 * (RFC-0018 S4.2), and does it refuse to read a unit whose content_hash
 * doesn't match the file on disk (RFC-0019 S3.3) or whose kind is in
 * NEVER_LOAD_KINDS (RFC-0018 S4.3a)?
 *
 * Each fixture under conformance/fixtures/serving/<scenario>/ is a real
 * manifest (optionally signed, optionally with a tampered file or a tampered
 * post-signing edit) plus a co-located expected.json describing what a
 * conformant bridge must do:
 *
 *   {
 *     "server_startup": "ok" | "refused",
 *     "reads": { "<unit_id>": "served" | "refused", ... }
 *   }
 *
 * "reads" is only checked when server_startup matches "ok" — a bridge that
 * correctly refuses to start has nothing left to read.
 *
 * Usage: npx tsx serving_conformance_runner.ts [fixtures-dir]
 */

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { parseFile } from "../../../bridge/typescript/src/parser.js";
import { readUnitContent } from "../../../bridge/typescript/src/content.js";
import { verifyManifestSignature } from "../../../bridge/typescript/src/integrity.js";
import { isAlgorithmImplemented } from "../../../shared/src/signature.js";

interface ExpectedServing {
  server_startup: "ok" | "refused";
  reads: Record<string, "served" | "refused">;
  /** RFC-0032 PR A6: optional. "trusted" | "known" | "unsigned" — the tier
   *  verifyManifestSignature() must report, checked in addition to
   *  server_startup/reads. Absent from every fixture server_startup/reads
   *  alone already fully exercises (the vast majority); present on the
   *  allowlist-binding and additional_signatures fixtures, where tier is
   *  the only observable the schema's other two fields can't distinguish
   *  (both "trusted" and "known" start the server and serve every unit). */
  signature_tier?: "trusted" | "known" | "unsigned";
  /** RFC-0032 PR A2 schema, first used by RFC-0033 (PR B2). See
   *  conformance/README.md "Serving conformance". */
  requires?: string[];
  if_unsupported?: { server_startup: "ok" | "refused"; signature_tier?: "trusted" | "known" | "unsigned" };
  /** Added 2026-12-09. See bridge/typescript/tests/serving-conformance.test.ts's
   *  doc comment. */
  if_unsupported_runner_family?: "cli" | "bridge";
  _note?: string;
}

function hasRequiredCapabilities(requires: string[] | undefined): boolean {
  if (!requires) return true;
  return requires.every((cap) => {
    const [kind, name] = cap.split(":", 2);
    return kind === "signature" && isAlgorithmImplemented(name);
  });
}

let passed = 0;
let failed = 0;

function findScenarioDirs(dir: string): string[] {
  return readdirSync(dir)
    .map((entry) => join(dir, entry))
    .filter((full) => statSync(full).isDirectory() && existsSync(join(full, "expected.json")))
    .sort();
}

function relativeName(p: string): string {
  const idx = p.indexOf("fixtures/");
  return idx >= 0 ? p.substring(idx) : p;
}

function runScenario(dir: string): void {
  const label = relativeName(dir);
  const manifestPath = join(dir, "knowledge.yaml");
  const keysPath = join(dir, "trusted-keys.yaml");
  const raw: ExpectedServing = JSON.parse(readFileSync(join(dir, "expected.json"), "utf-8"));
  const appliesToThisFamily =
    raw.if_unsupported_runner_family === undefined || raw.if_unsupported_runner_family === "bridge";
  const expected: ExpectedServing =
    !appliesToThisFamily || hasRequiredCapabilities(raw.requires) || !raw.if_unsupported
      ? raw
      : { ...raw, server_startup: raw.if_unsupported.server_startup, signature_tier: raw.if_unsupported.signature_tier };
  const failures: string[] = [];

  const sigStatus = verifyManifestSignature(manifestPath, keysPath);
  const startup: "ok" | "refused" = sigStatus.tier === "failed" ? "refused" : "ok";

  if (startup !== expected.server_startup) {
    failures.push(
      `server_startup: expected ${expected.server_startup}, got ${startup} (signature tier: ${sigStatus.tier})`
    );
  }

  if (expected.signature_tier !== undefined && sigStatus.tier !== expected.signature_tier) {
    failures.push(`signature_tier: expected ${expected.signature_tier}, got ${sigStatus.tier}`);
  }

  if (startup === "ok" && expected.server_startup === "ok") {
    const manifest = parseFile(manifestPath);
    for (const [unitId, want] of Object.entries(expected.reads)) {
      const unit = manifest.units.find((u) => u.id === unitId);
      if (!unit) {
        failures.push(`reads[${unitId}]: no such unit in manifest`);
        continue;
      }
      let outcome: "served" | "refused";
      try {
        readUnitContent(dir, unit, `kcp://conformance/${unitId}`);
        outcome = "served";
      } catch {
        outcome = "refused";
      }
      if (outcome !== want) {
        failures.push(`reads[${unitId}]: expected ${want}, got ${outcome}`);
      }
    }
  }

  if (failures.length === 0) {
    console.log(`  PASS  ${label}`);
    passed++;
  } else {
    console.log(`  FAIL  ${label}`);
    for (const f of failures) console.log(`        - ${f}`);
    failed++;
  }
}

let fixturesDir = process.argv[2];
if (!fixturesDir) {
  fixturesDir = "conformance/fixtures/serving";
  if (!existsSync(fixturesDir)) fixturesDir = "fixtures/serving";
}

if (!existsSync(fixturesDir)) {
  console.error(`Fixtures directory not found: ${resolve(fixturesDir)}`);
  process.exit(1);
}

console.log("KCP Serving Conformance Runner (TypeScript)");
console.log(`Fixtures: ${resolve(fixturesDir)}`);
console.log("=".repeat(40));

for (const dir of findScenarioDirs(fixturesDir)) runScenario(dir);

console.log("=".repeat(40));
console.log(`Results: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
