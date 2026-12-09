/**
 * KCP Serving Conformance Runner — standalone CLI implementation.
 *
 * Unlike the python/java/typescript serving-conformance runners (which check
 * an MCP bridge's content-serving path: does it refuse to start for a bad
 * signature, does it refuse to hand back tampered or governed-kind content),
 * this runner checks `cli/src/render.ts` — a SEPARATE published artifact
 * (`@cantara.no/kcp`) with its own independent signature-verification and
 * trust-tier logic, not wired to any of the three bridges. It was added
 * 2026-12-08 after discovering that `render.ts` had the exact
 * wrong-algorithm-signature gap the `bridge/typescript` fix (v0.32.6) never
 * touched (fixed in v0.32.8) — this runner exists so that class of
 * divergence gets caught by the shared conformance suite going forward,
 * instead of only by `render.ts`'s own separate unit tests.
 *
 * Reads the SAME shared fixtures as the three bridge runners
 * (conformance/fixtures/serving/<scenario>/{knowledge.yaml,expected.json}).
 *
 * `server_startup` maps directly: render() refuses (ok: false, tier: failed)
 * exactly when a bridge would refuse to start — both gate on the same
 * detached-signature verification outcome (RFC-0018 §4.2).
 *
 * `reads` maps to render()'s per-unit output using the same two primitives
 * the bridges' content.ts/content.py/KcpIntegrity check, read back out of
 * render's already-computed fields rather than re-verified here:
 *   - `invocation === "explicit"` — the unconditional NEVER_LOAD_KINDS /
 *     unknown-kind gate (RFC-0018 §4.3a), independent of trust tier.
 *   - `content_verified === "mismatch"` — the content_hash check (RFC-0019
 *     §3.3), also independent of trust tier.
 * Deliberately NOT using render()'s `load_eligible` field directly: that
 * field additionally requires trust tier === "trusted" (RFC-0018's
 * *standing-context eligibility*, i.e. "should an agent auto-load this"),
 * which is a stricter, different question from "would a read request for
 * this unit be refused" (RFC-0019's content-integrity gate, which the
 * bridges enforce at every tier). Mapping `load_eligible` 1:1 onto `reads`
 * would wrongly report every unit as "refused" in an unsigned-but-otherwise-
 * clean fixture (e.g. governed-kind-gate's plain-doc), since render never
 * reaches `trusted` tier there.
 *
 * Usage: npx tsx serving_conformance_runner.ts [fixtures-dir]
 */

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { renderManifest } from "../../../cli/src/render.js";
import { isAlgorithmImplemented } from "../../../shared/src/signature.js";

// js-yaml is only needed here (render.ts has its own copy, resolved fine via
// its own ancestry under cli/node_modules); this script's own location has
// no node_modules ancestor, so resolve it the same way render.ts's imports
// do, anchored at render.ts's directory rather than this file's.
const cliSrcDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "cli", "src");
const yaml = createRequire(join(cliSrcDir, "noop.js"))("js-yaml") as typeof import("js-yaml");

interface ExpectedServing {
  server_startup: "ok" | "refused";
  reads: Record<string, "served" | "refused">;
  /** RFC-0032 PR A6: optional. "trusted" | "known" | "unsigned" — see
   *  conformance/README.md's "signature_tier" section. The CLI's own
   *  render() output has a `trust.tier` field, but at origin="unknown" (what
   *  this runner always passes) RFC-0019's origin-evidence cap (§4.2/C13)
   *  means it can NEVER read "trusted", even when the determining candidate
   *  has allowlist standing — so the equivalent, uncapped signal here is
   *  `trust.signature.status` (RFC-0032 §8): "valid" (standing) maps to
   *  "trusted", "unknown-key" (verified, no standing) maps to "known",
   *  "absent" maps to "unsigned". */
  signature_tier?: "trusted" | "known" | "unsigned";
  /** RFC-0032 PR A2 schema, first used by RFC-0033 (PR B2). See
   *  conformance/README.md "Serving conformance". A `"pin:<name>"`
   *  capability (added by PR B9, see `hasRequiredCapabilities` below) is
   *  CLI-only: RFC-0033 §6.5 says scope pinning is implemented nowhere
   *  else, so it is never a "not yet" gap the three bridges will close —
   *  a fixture that `requires` it always routes them to `if_unsupported`. */
  requires?: string[];
  if_unsupported?: { server_startup: "ok" | "refused"; signature_tier?: "trusted" | "known" | "unsigned" };
  /** Added 2026-12-09. See cli/src/serving-conformance.test.ts's doc comment
   *  and ml-dsa-65-ed25519-dual-signed-trusted/expected.json's `_note`. */
  if_unsupported_runner_family?: "cli" | "bridge";
  /** PR B9: the origin asserted to `renderManifest` (RFC-0018 §4.1's
   *  `--origin`, "asserted" evidence), instead of this runner's previous
   *  hardcoded `"unknown"`. Default unchanged ("unknown", which — per
   *  render.ts's `originIsPinned`/`originIsQuantumSafePinned` — can never
   *  match a `scope`, so no fixture before PR B9 could exercise scope
   *  pinning at all). Only the CLI takes an origin; the three bridges
   *  have no concept of it and ignore this field entirely. */
  origin?: string;
  /** PR B9: optional, CLI-only (RFC-0033 §9's `trust.quantum_safe_pinned`
   *  — a field only `kcp render`'s output has; none of the three bridges'
   *  `SignatureStatus` exposes it, by the same §6.5 scoping as `origin`
   *  above). Checked against the rendered `trust.quantum_safe_pinned`. */
  trust_quantum_safe_pinned?: boolean;
  /** PR B9: optional, CLI-only — RFC-0033 §5.4's determining candidate,
   *  checked against the rendered `trust.signature.algorithm`. */
  trust_signature_algorithm?: string;
  _note?: string;
}

/**
 * `requires: ["signature:<name>", ...]` is RFC-0032/0033's existing
 * algorithm-capability gate (`isAlgorithmImplemented`'s self-test, RFC-0033
 * §4.5). PR B9 adds `"pin:<name>"`: not a capability this runtime might
 * someday gain, but a statement of which runner family this fixture's main
 * expectation is written for. The CLI (`kcp render`) is the one place in
 * this repository that implements scope pinning at all (RFC-0033 §6.5) —
 * so for the CLI, every `pin:` capability is unconditionally present; for a
 * bridge (whose own copy of `hasRequiredCapabilities` is NOT changed by
 * this PR), `kind === "signature"` is false for `"pin:..."`, so the
 * `.every()` already yields `false` with no code change there at all, and
 * such a fixture's bridges fall straight through to `if_unsupported`.
 */
function hasRequiredCapabilities(requires: string[] | undefined): boolean {
  if (!requires) return true;
  return requires.every((cap) => {
    const [kind, name] = cap.split(":", 2);
    if (kind === "pin") return true; // CLI-only capability — see doc comment above
    return kind === "signature" && isAlgorithmImplemented(name);
  });
}

const STATUS_TO_TIER: Record<string, "trusted" | "known" | "unsigned" | "invalid"> = {
  valid: "trusted",
  "unknown-key": "known",
  absent: "unsigned",
  invalid: "invalid",
};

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
    raw.if_unsupported_runner_family === undefined || raw.if_unsupported_runner_family === "cli";
  const expected: ExpectedServing =
    !appliesToThisFamily || hasRequiredCapabilities(raw.requires) || !raw.if_unsupported
      ? raw
      : { ...raw, server_startup: raw.if_unsupported.server_startup, signature_tier: raw.if_unsupported.signature_tier };
  const failures: string[] = [];

  const result = renderManifest({
    manifestPath,
    keysPath: existsSync(keysPath) ? keysPath : undefined,
    origin: raw.origin ?? "unknown",
  });
  const startup: "ok" | "refused" = result.ok ? "ok" : "refused";

  if (startup !== expected.server_startup) {
    failures.push(
      `server_startup: expected ${expected.server_startup}, got ${startup}` +
        (!result.ok ? ` (${result.reason})` : "")
    );
  }

  if (startup === "ok" && expected.server_startup === "ok" && result.ok) {
    const doc = yaml.load(result.text) as {
      units?: Array<Record<string, unknown>>;
      trust?: {
        signature?: { status?: string; algorithm?: string };
        quantum_safe_pinned?: boolean;
      };
    };

    if (expected.signature_tier !== undefined) {
      const status = doc.trust?.signature?.status;
      const tier = status !== undefined ? STATUS_TO_TIER[status] : undefined;
      if (tier !== expected.signature_tier) {
        failures.push(
          `signature_tier: expected ${expected.signature_tier}, got ${tier} (trust.signature.status: ${status})`
        );
      }
    }

    if (raw.trust_quantum_safe_pinned !== undefined) {
      const got = doc.trust?.quantum_safe_pinned;
      if (got !== raw.trust_quantum_safe_pinned) {
        failures.push(`trust_quantum_safe_pinned: expected ${raw.trust_quantum_safe_pinned}, got ${got}`);
      }
    }

    if (raw.trust_signature_algorithm !== undefined) {
      const got = doc.trust?.signature?.algorithm;
      if (got !== raw.trust_signature_algorithm) {
        failures.push(`trust_signature_algorithm: expected ${raw.trust_signature_algorithm}, got ${got}`);
      }
    }

    const units = doc.units ?? [];
    for (const [unitId, want] of Object.entries(expected.reads)) {
      const unit = units.find((u) => u.id === unitId);
      if (!unit) {
        failures.push(`reads[${unitId}]: no such unit in render output`);
        continue;
      }
      const outcome: "served" | "refused" =
        unit.invocation === "explicit" || unit.content_verified === "mismatch"
          ? "refused"
          : "served";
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

console.log("KCP Serving Conformance Runner (CLI / render.ts)");
console.log(`Fixtures: ${resolve(fixturesDir)}`);
console.log("=".repeat(40));

for (const dir of findScenarioDirs(fixturesDir)) runScenario(dir);

console.log("=".repeat(40));
console.log(`Results: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
