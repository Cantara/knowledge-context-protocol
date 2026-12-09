/**
 * KCP Serving Conformance Suite — CLI (`kcp render`) side.
 *
 * Reads the SAME shared fixtures as the TypeScript bridge
 * (`conformance/runners/typescript/serving_conformance_runner.ts`), Java
 * (`ServingConformanceTest`), and Python (`test_serving_conformance.py`)
 * serving-conformance checks (`conformance/fixtures/serving/`, two levels
 * above this package's own `src/`) and checks the same `server_startup`
 * question those check (RFC-0018 §4.2 signature verification). This bridge
 * and the CLI are separate published artifacts with independently
 * implemented verification — this file exists so a future divergence
 * between them gets caught by `npm test` here, not only by the standalone
 * `conformance/runners/cli/serving_conformance_runner.ts` script. Added
 * 2026-12-08 after discovering `render.ts` had the exact wrong-algorithm-
 * signature gap the bridge's v0.32.6 fix never touched (fixed in v0.32.8).
 *
 * `reads` is checked too, but against render()'s `invocation`/
 * `content_verified` fields rather than its `load_eligible` field — see
 * the standalone runner's header comment for why `load_eligible` (which
 * additionally requires trust tier === "trusted", RFC-0018's *standing-
 * context eligibility*) is a stricter, different question from "would a
 * read request for this unit be refused" (RFC-0019's content-integrity
 * gate, checked by the bridges at every tier).
 *
 * Pytest-style parametrized test (same shape as Python's
 * test_serving_conformance.py), so this runs as part of this package's
 * normal `npm test` — a real regression gate, not just a report.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "js-yaml";

import { renderManifest } from "./render.js";
import { isAlgorithmImplemented } from "./signature.js";

interface ExpectedServing {
  server_startup: "ok" | "refused";
  reads: Record<string, "served" | "refused">;
  /** RFC-0032 PR A6: optional. See conformance/runners/cli/serving_conformance_runner.ts's
   *  header comment for why this is checked against `trust.signature.status`,
   *  not `trust.tier` (which is capped by RFC-0019 origin evidence at
   *  origin="unknown" and so can never read "trusted" here). */
  signature_tier?: "trusted" | "known" | "unsigned";
  /** RFC-0032 PR A2 schema, first used by RFC-0033 (PR B2). See the
   *  TypeScript bridge's serving-conformance.test.ts for the full doc
   *  comment — same meaning here. PR B9 adds a `"pin:<name>"` capability
   *  kind, CLI-only — see `hasRequiredCapabilities` below. */
  requires?: string[];
  if_unsupported?: { server_startup: "ok" | "refused"; signature_tier?: "trusted" | "known" | "unsigned" };
  /** Added 2026-12-09 (2nd Node 20/22 CI fix round): which runner family
   *  `if_unsupported` describes — "cli" or "bridge". Absent means "every
   *  runner family" (the schema's original, still-default meaning). Needed
   *  because a capability gap can have two different correct answers: the
   *  CLI's own pin/origin logic (RFC-0033 §6.5, CLI-only) can make it refuse
   *  on an unsupporting runtime where every bridge, having no pin concept,
   *  still succeeds (or vice versa) — one shared `if_unsupported` block
   *  can't hold both answers, so a runner outside the named family ignores
   *  `if_unsupported` entirely and is held to the main expectation instead,
   *  regardless of its own capability support. See
   *  ml-dsa-65-ed25519-dual-signed-trusted/expected.json's `_note` for the
   *  motivating case. */
  if_unsupported_runner_family?: "cli" | "bridge";
  /** PR B9: asserted origin for `renderManifest` (default "unknown", same
   *  as before this field existed — "unknown" never matches a `scope`, so
   *  no fixture could exercise RFC-0033 §6 scope pinning without it). The
   *  three bridges have no origin/scope concept and never read this field. */
  origin?: string;
  /** PR B9: CLI-only (RFC-0033 §9 `trust.quantum_safe_pinned`; the three
   *  bridges' `SignatureStatus` has no equivalent — RFC-0033 §6.5). */
  trust_quantum_safe_pinned?: boolean;
  /** PR B9: CLI-only — RFC-0033 §5.4's determining candidate, checked
   *  against the rendered `trust.signature.algorithm`. */
  trust_signature_algorithm?: string;
}

/** See `conformance/runners/cli/serving_conformance_runner.ts`'s matching
 *  function for the full rationale: `"pin:<name>"` (PR B9) is unconditionally
 *  true here because this is the one place in the repository that implements
 *  scope pinning (RFC-0033 §6.5) — it is a statement of which runner family a
 *  fixture's main expectation targets, not a capability this file might someday
 *  gain. The three bridges' own copies of this function are unchanged by PR B9:
 *  `kind === "signature"` is already false for `"pin:..."`, so they fall
 *  through to `if_unsupported` with no code change there at all. */
function hasRequiredCapabilities(requires: string[] | undefined): boolean {
  if (!requires) return true;
  return requires.every((cap) => {
    const [kind, name] = cap.split(":", 2);
    if (kind === "pin") return true;
    return kind === "signature" && isAlgorithmImplemented(name);
  });
}

const STATUS_TO_TIER: Record<string, "trusted" | "known" | "unsigned" | "invalid"> = {
  valid: "trusted",
  "unknown-key": "known",
  absent: "unsigned",
  invalid: "invalid",
};

const FIXTURES_ROOT = resolve(import.meta.dirname, "..", "..", "conformance", "fixtures", "serving");

const SCENARIO_DIRS = existsSync(FIXTURES_ROOT)
  ? readdirSync(FIXTURES_ROOT)
      .map((entry) => join(FIXTURES_ROOT, entry))
      .filter((full) => statSync(full).isDirectory() && existsSync(join(full, "expected.json")))
      .sort()
  : [];

describe("kcp render — serving conformance (shared fixtures)", () => {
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
        raw.if_unsupported_runner_family === undefined || raw.if_unsupported_runner_family === "cli";
      const expected: ExpectedServing =
        !appliesToThisFamily || hasRequiredCapabilities(raw.requires) || !raw.if_unsupported
          ? raw
          : { ...raw, server_startup: raw.if_unsupported.server_startup, signature_tier: raw.if_unsupported.signature_tier };

      const result = renderManifest({
        manifestPath,
        keysPath: existsSync(keysPath) ? keysPath : undefined,
        origin: raw.origin ?? "unknown",
      });
      const startup: "ok" | "refused" = result.ok ? "ok" : "refused";
      expect(startup, result.ok ? undefined : result.reason).toBe(expected.server_startup);

      if (startup !== "ok" || expected.server_startup !== "ok" || !result.ok) return;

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
        expect(tier, `signature_tier (trust.signature.status: ${status})`).toBe(expected.signature_tier);
      }

      if (raw.trust_quantum_safe_pinned !== undefined) {
        expect(doc.trust?.quantum_safe_pinned, "trust_quantum_safe_pinned").toBe(raw.trust_quantum_safe_pinned);
      }

      if (raw.trust_signature_algorithm !== undefined) {
        expect(doc.trust?.signature?.algorithm, "trust_signature_algorithm").toBe(raw.trust_signature_algorithm);
      }

      const units = doc.units ?? [];
      for (const [unitId, want] of Object.entries(expected.reads)) {
        const unit = units.find((u) => u.id === unitId);
        expect(unit, `reads[${unitId}]: no such unit in render output`).toBeDefined();
        const outcome: "served" | "refused" =
          unit!.invocation === "explicit" || unit!.content_verified === "mismatch"
            ? "refused"
            : "served";
        expect(outcome, `reads[${unitId}]`).toBe(want);
      }
    }
  );
});
