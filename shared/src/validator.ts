// KCP manifest validator
// Mirrors Python validate() and Java KcpValidator.validate()

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, join } from "node:path";
import type { ActionScope, KnowledgeManifest, Payment, RateLimits, Temporal, ValidationResult } from "./model.js";

// --- Per-unit content digest (RFC-0019 §3.2, draft) ---
// Lives here (not in a render module) so the CLI and bridge validator
// copies stay self-contained and byte-identical.

export const HASH_ALGORITHMS = ["sha256", "sha384", "sha512"];

/** POSIX-relative paths of all regular files under root; symlinks not followed. */
function walkRegularFiles(root: string, rel = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkRegularFiles(join(root, entry.name), entryRel));
    } else if (entry.isFile()) {
      out.push(entryRel);
    }
    // symlinks, sockets, etc. are neither: skipped
  }
  return out;
}

/**
 * RFC-0019 §3.2 digest: a file hashes its raw bytes; a directory hashes
 * the bytewise-sorted concatenation of `relpath \0 hexdigest \n` entries
 * over every regular file beneath it. No exclusions. Returns undefined
 * when the target is missing or unreadable (fails closed at the caller).
 */
export function computeContentDigest(target: string, algorithm: string): string | undefined {
  try {
    const hashFile = (p: string): string =>
      createHash(algorithm).update(readFileSync(p)).digest("hex");
    // readdirSync throws ENOTDIR on files — cheaper than a stat round-trip
    let entries: string[];
    try {
      entries = walkRegularFiles(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOTDIR") return hashFile(target);
      throw err;
    }
    entries.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    const digest = createHash(algorithm);
    for (const e of entries) digest.update(`${e}\0${hashFile(join(target, e))}\n`);
    return digest.digest("hex");
  } catch {
    return undefined;
  }
}

/**
 * §4.3b (v0.29): find a cycle in a playbook's explicit `depends_on` graph, returning
 * the cycle path for the error message, or null if the graph is acyclic.
 *
 * Only explicit edges are walked. The implicit "after the previous step in declaration
 * order" default cannot produce a cycle — declaration order is total — so materialising
 * it here would add edges that are never a defect and would mask which edges the author
 * actually wrote.
 *
 * Iterative rather than recursive: a manifest is untrusted input, and a deep chain
 * should report a cycle, not overflow the stack.
 */
function findStepCycle(steps: { id: string; depends_on?: string[] }[]): string[] | null {
  const edges = new Map<string, string[]>();
  for (const s of steps) edges.set(s.id, s.depends_on ?? []);

  const WHITE = 0, GREY = 1, BLACK = 2;
  const colour = new Map<string, number>();
  for (const s of steps) colour.set(s.id, WHITE);

  for (const root of steps) {
    if (colour.get(root.id) !== WHITE) continue;
    const stack: { id: string; next: number }[] = [{ id: root.id, next: 0 }];
    colour.set(root.id, GREY);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const deps = edges.get(frame.id) ?? [];
      if (frame.next >= deps.length) {
        colour.set(frame.id, BLACK);
        stack.pop();
        continue;
      }
      const dep = deps[frame.next++]!;
      if (!edges.has(dep)) continue;  // dangling; reported separately
      const c = colour.get(dep);
      if (c === GREY) {
        // Grey means dep is on the current stack — slice from it for the path.
        const from = stack.findIndex((f) => f.id === dep);
        return [...stack.slice(from).map((f) => f.id), dep];
      }
      if (c === WHITE) {
        colour.set(dep, GREY);
        stack.push({ id: dep, next: 0 });
      }
    }
  }
  return null;
}

const VALID_SCOPES = new Set(["global", "project", "module"]);
// Alias character rule (§4.2a, v0.26): lowercase letters/digits, then dots/hyphens/underscores.
const ALIAS_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const VALID_KINDS = new Set([
  "knowledge",
  "schema",
  "service",
  "policy",
  "executable",
  "skill",
  "playbook",
]);
const VALID_ON_FAILURE = new Set(["abort", "continue", "escalate"]);
const VALID_REL_TYPES = new Set([
  "enables",
  "context",
  "supersedes",
  "contradicts",
  "depends_on",
  "governs",
]);
const VALID_ACCESS_VALUES = new Set(["public", "authenticated", "restricted"]);
const VALID_SENSITIVITY_VALUES = new Set([
  "public",
  "internal",
  "confidential",
  "restricted",
]);
// human_in_the_loop is an object per spec §3.4 — no HITL enum, validation done inline
const KNOWN_KCP_VERSIONS = new Set([
  "0.1",
  "0.2",
  "0.3",
  "0.4",
  "0.5",
  "0.6",
  "0.7",
  "0.8",
  "0.9",
  "0.10",
  "0.11",
  "0.12",
  "0.13",
  "0.14",
  "0.16",
  "0.17",
  "0.18",
  "0.19",
  "0.20",
  "0.21",
  "0.22",
  "0.23",
  "0.24",
  "0.25",
  "0.26",
  "0.27",
  "0.28",
  "0.29",
  "0.30",
  "0.31",
  "0.32",
  "0.33",
  "0.34",
]);
// content_structure vocabularies (RFC-0016, v0.17). Unknown values warn but pass through.
const VALID_CONTENT_MODALITIES = new Set([
  "prose",
  "table",
  "code",
  "list",
  "diagram",
  "reference",
  "mixed",
]);
const VALID_DENSITY = new Set(["sparse", "normal", "dense"]);
const VALID_MANIFEST_RELATIONSHIPS = new Set([
  "child",
  "foundation",
  "governs",
  "peer",
  "archive",
]);
const VALID_VERSION_POLICIES = new Set(["exact", "minimum", "compatible"]);
const VALID_ON_FAILURE_VALUES = new Set(["skip", "warn", "degrade"]);
const VALID_UPDATE_FREQUENCIES = new Set([
  "hourly",
  "daily",
  "weekly",
  "monthly",
  "rarely",
  "never",
]);
const ID_PATTERN = /^[a-z0-9.\-]+$/;

// --- Temporal validation helpers (§4.22, §3.6 manifests[].temporal) ---

/**
 * Detect cycles in a single-successor (functional) graph — the shape of
 * `superseded_by` chains. Returns the ids that participate in a cycle.
 * Mirrors the depends_on cycle detection in the Python/Java validators.
 */
function supersededCycleIds(successor: Map<string, string>): string[] {
  const cycle = new Set<string>();
  const state = new Map<string, number>(); // 0/undefined = unvisited, 1 = in-path, 2 = done
  for (const start of successor.keys()) {
    if (state.get(start) === 2) continue;
    const path: string[] = [];
    let node: string | undefined = start;
    while (node !== undefined && successor.has(node) && state.get(node) !== 2) {
      if (state.get(node) === 1) {
        for (const id of path.slice(path.indexOf(node))) cycle.add(id);
        break;
      }
      state.set(node, 1);
      path.push(node);
      node = successor.get(node);
    }
    for (const id of path) if (state.get(id) === 1) state.set(id, 2);
  }
  return [...cycle].sort();
}

/**
 * §4.3a (v0.31, RFC-0029): does a skill's `action_scope.deny` deny `token` on
 * `dimension`? Fail-closed override — a deny entry denies the token even when the
 * allowlist grants it. Exact-string match. Exported so a runtime enforcer and the
 * validator's overlap lint share one adjudication rule, the way §4.3a.1 `spend` and
 * the allowlist share one fail-closed default.
 */
/**
 * §4.3a (v0.32.1): glob matching for path patterns. `**` matches across segment
 * boundaries, `*` within a single segment, every other character literally.
 * Path entries in `deny.paths` (and the allowlist) are patterns, not literals —
 * exact-string comparison would never fire the `schema/secrets/**` carve-out the
 * spec promises, leaving the paths dimension of a deny unenforced.
 */
export function pathGlobMatches(pattern: string, path: string): boolean {
  let re = "";
  for (let i = 0; i < pattern.length; ) {
    if (pattern.startsWith("**", i)) {
      re += ".*";
      i += 2;
    } else if (pattern[i] === "*") {
      re += "[^/]*";
      i += 1;
    } else {
      re += pattern[i]!.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp("^" + re + "$").test(path);
}

export function deniesToken(
  scope: ActionScope | undefined,
  dimension: "tools" | "paths" | "capabilities",
  token: string
): boolean {
  const entries = scope?.deny?.[dimension];
  if (!entries) return false;
  // paths are patterns (§4.3a): a requested path is denied when any deny entry
  // glob-matches it. tools/capabilities remain exact tokens.
  if (dimension === "paths") {
    return entries.some((p) => p === token || pathGlobMatches(p, token));
  }
  return entries.includes(token);
}

/**
 * §4.3b (PROPOSED v0.32, RFC-0030): does the UNION of deny lists deny `token` on
 * `dimension`? The effective denylist for a playbook step is the union of the
 * playbook's own `action_scope.deny` and the used skill's — a match in either
 * denies, overriding any allow. Union is the only sound composition: adding a
 * source can only refuse more, never less (the scope-axis mirror of the §3.13
 * lowest-of rule). Exported so runtime enforcers and the validator's
 * self-nullified-step lint share one adjudication rule, like `deniesToken`.
 */
export function effectiveDeniesToken(
  scopes: ReadonlyArray<ActionScope | undefined>,
  dimension: "tools" | "paths" | "capabilities",
  token: string
): boolean {
  return scopes.some((scope) => deniesToken(scope, dimension, token));
}

export interface ValidateOptions {
  /**
   * Whether a unit's declared `content_hash` is recomputed against the file
   * on disk and reported as an ERROR on mismatch (RFC-0019 §3.1). Default
   * `true` — this is what `kcp validate` and `kcp sign --update-hashes`
   * rely on to catch a stale hash before signing, and changing that default
   * would defeat their purpose.
   *
   * The TypeScript bridge (`createKcpServer`, this repo's only caller of this
   * flag) passes `false`: for a server, whether one unit's content_hash
   * matches disk right now is a per-read concern (`content.ts`'s
   * `readUnitContent`, RFC-0019 §3.3 — refuses that one read), not a reason
   * to refuse the whole manifest at startup. That is the same posture
   * `validate()` already takes toward `kind: skill/service/executable`
   * (NEVER_LOAD_KINDS), which it never treats as a parse-time error either —
   * both gates live at the serving chokepoint, not here. Python's
   * `create_server` and Java's `KcpServer.buildResources` are separate
   * implementations that never call this function at all, so they never run
   * this disk-recompute check at startup either way — `false` here keeps the
   * TypeScript bridge's `server_startup` outcome for
   * `conformance/fixtures/serving/content-hash-mismatch` ("ok") in line with
   * those two.
   *
   * This specific direction (loosen TS at startup, rather than tighten
   * Python/Java to match TS's prior fail-closed behavior) is a judgment
   * call the design doc flagged as needing explicit sign-off, not an
   * obvious bug fix — see `.claude/pqc-design/design-v1.md` §12, open
   * question 14, for the status of that decision and the competing
   * alternative.
   */
  checkContentHashAgainstDisk?: boolean;
}

export function validate(
  manifest: KnowledgeManifest,
  manifestDir?: string,
  opts: ValidateOptions = {}
): ValidationResult {
  const { checkContentHashAgainstDisk = true } = opts;
  const errors: string[] = [];
  const warnings: string[] = [];

  // #166: problems the parser noticed and no later stage can reconstruct. Surfaced as
  // warnings rather than errors — a malformed value or an unknown field leaves a valid
  // manifest that simply does not say what its author thought it said.
  for (const d of manifest.parse_diagnostics ?? []) warnings.push(d);

  // Root fields
  if (!manifest.project) errors.push("Root field 'project' is required");
  if (!manifest.version) warnings.push("manifest: 'version' not declared; RECOMMENDED per §6.2");
  if (manifest.units.length === 0) warnings.push("Manifest has no units");

  // kcp_version — RECOMMENDED; warn if absent or unknown (§6.1)
  if (!manifest.kcp_version) {
    warnings.push("manifest: 'kcp_version' not declared; assuming 0.8");
  } else if (!KNOWN_KCP_VERSIONS.has(manifest.kcp_version)) {
    warnings.push(
      `manifest: unknown kcp_version '${manifest.kcp_version}'; processing as 0.8`
    );
  }

  const unitIds = new Set<string>();

  for (const unit of manifest.units) {
    const ctx = `Unit '${unit.id}'`;

    if (!unit.id) {
      errors.push("A unit is missing required field 'id'");
    } else if (unitIds.has(unit.id)) {
      warnings.push(`Duplicate unit id: '${unit.id}'`);
    } else {
      unitIds.add(unit.id);
    }

    if (!unit.path) errors.push(`${ctx}: missing required field 'path'`);
    if (!unit.intent) errors.push(`${ctx}: missing required field 'intent'`);
    if (!unit.scope) errors.push(`${ctx}: missing required field 'scope'`);
    if (!unit.audience || unit.audience.length === 0)
      errors.push(`${ctx}: missing required field 'audience'`);

    if (unit.scope && !VALID_SCOPES.has(unit.scope)) {
      errors.push(
        `${ctx}: 'scope' must be one of [global, module, project], got '${unit.scope}'`
      );
    }

    if (unit.kind && !VALID_KINDS.has(unit.kind)) {
      warnings.push(`${ctx}: unknown kind '${unit.kind}'`);
    }

    // access validation (§4.11)
    if (unit.access && !VALID_ACCESS_VALUES.has(unit.access)) {
      warnings.push(
        `${ctx}: unknown 'access' value '${unit.access}'; treating as 'restricted'`
      );
    }

    // auth_scope validation (§4.11)
    if (unit.auth_scope && unit.access !== "restricted") {
      warnings.push(
        `${ctx}: 'auth_scope' is only meaningful when access is 'restricted'`
      );
    }

    // sensitivity validation (§4.12)
    if (unit.sensitivity && !VALID_SENSITIVITY_VALUES.has(unit.sensitivity)) {
      warnings.push(`${ctx}: unknown 'sensitivity' value '${unit.sensitivity}'`);
    }

    // delegation validation (§3.4)
    if (unit.delegation) {
      const hitl = unit.delegation.human_in_the_loop;
      if (hitl !== undefined) {
        const mech = hitl.approval_mechanism;
        if (mech !== undefined && !["oauth_consent", "uma", "custom"].includes(mech)) {
          errors.push(
            `${ctx}: delegation.human_in_the_loop.approval_mechanism must be one of [oauth_consent, uma, custom], got '${mech}'`
          );
        }
      }
      if (
        manifest.delegation?.max_depth != null &&
        unit.delegation.max_depth != null &&
        unit.delegation.max_depth > manifest.delegation.max_depth
      ) {
        errors.push(
          `${ctx}: unit delegation.max_depth (${unit.delegation.max_depth}) must not exceed root delegation.max_depth (${manifest.delegation.max_depth})`
        );
      }
    }

    // compliance validation (§3.5)
    if (unit.compliance?.sensitivity) {
      if (!VALID_SENSITIVITY_VALUES.has(unit.compliance.sensitivity)) {
        errors.push(
          `${ctx}: compliance.sensitivity must be one of [confidential, internal, public, restricted], got '${unit.compliance.sensitivity}'`
        );
      }
    }

    // hints validation (§4.10)
    if (unit.hints) {
      const h = unit.hints as Record<string, unknown>;
      if (h.summary_available === true && !h.summary_unit) {
        warnings.push(
          `${ctx}: summary_available is true but no summary_unit declared`
        );
      }
      if (typeof h.summary_unit === "string" && !unitIds.has(h.summary_unit)) {
        warnings.push(
          `${ctx}: summary_unit references non-existent unit '${h.summary_unit}'`
        );
      }
      if (typeof h.chunk_of === "string" && !unitIds.has(h.chunk_of)) {
        warnings.push(
          `${ctx}: chunk_of references non-existent unit '${h.chunk_of}'`
        );
      }
      if (h.chunk_index != null && !h.chunk_of) {
        warnings.push(
          `${ctx}: chunk_index is present without chunk_of`
        );
      }
    }

    // authority validation (§4.17)
    if (unit.authority) {
      const KNOWN_AUTHORITY_ACTIONS = new Set([
        "read", "summarize", "modify", "share_externally", "execute",
      ]);
      const VALID_AUTHORITY_VALUES = new Set([
        "initiative", "requires_approval", "denied",
      ]);
      for (const [action, value] of Object.entries(unit.authority)) {
        if (value !== undefined && !VALID_AUTHORITY_VALUES.has(value)) {
          if (KNOWN_AUTHORITY_ACTIONS.has(action)) {
            warnings.push(
              `${ctx}: authority.${action} has unknown value '${value}'; expected initiative, requires_approval, or denied`
            );
          } else {
            warnings.push(
              `${ctx}: authority custom action '${action}' has unknown value '${value}'; expected initiative, requires_approval, or denied`
            );
          }
        }
      }
    }

    // discovery validation (§4.18)
    if (unit.discovery) {
      const disc = unit.discovery;
      if (
        disc.verification_status === "rumored" &&
        disc.confidence !== undefined &&
        disc.confidence >= 0.5
      ) {
        errors.push(
          `${ctx}: discovery.verification_status is 'rumored' but confidence is ${disc.confidence} (MUST be < 0.5, rule: rumored-confidence-ceiling)`
        );
      }
      if (
        disc.verification_status === "declared" &&
        disc.confidence !== undefined &&
        (disc.confidence < 0.5 || disc.confidence >= 0.8)
      ) {
        warnings.push(
          `${ctx}: discovery.verification_status is 'declared' but confidence is ${disc.confidence}; SHOULD be in [0.5, 0.8) per RFC-0018 §5.1`
        );
      }
      if (
        disc.verified_at !== undefined &&
        (disc.verification_status === "rumored" ||
          disc.verification_status === "declared" ||
          disc.verification_status === "observed")
      ) {
        warnings.push(
          `${ctx}: discovery.verified_at is set but verification_status is '${disc.verification_status}'; verified_at implies status should be 'verified'`
        );
      }
      if (disc.contradicted_by !== undefined && !unitIds.has(disc.contradicted_by)) {
        warnings.push(
          `${ctx}: discovery.contradicted_by references unknown unit id '${disc.contradicted_by}'`
        );
      }
    }

    // not_for validation (RFC-0015, v0.17)
    if (unit.not_for_strict !== undefined && (!unit.not_for || unit.not_for.length === 0)) {
      warnings.push(
        `${ctx}: 'not_for_strict' is set but 'not_for' is empty or absent`
      );
    }

    // content_structure validation (RFC-0016, v0.17) — warn on unknown values, pass through
    if (unit.content_structure) {
      const cs = unit.content_structure;
      if (cs.primary !== undefined && !VALID_CONTENT_MODALITIES.has(cs.primary)) {
        warnings.push(
          `${ctx}: content_structure.primary has unknown value '${cs.primary}'; expected one of prose, table, code, list, diagram, reference, mixed`
        );
      }
      if (cs.contains) {
        for (const modality of cs.contains) {
          if (!VALID_CONTENT_MODALITIES.has(modality)) {
            warnings.push(
              `${ctx}: content_structure.contains has unknown value '${modality}'; expected one of prose, table, code, list, diagram, reference, mixed`
            );
          }
        }
      }
      if (cs.density !== undefined && !VALID_DENSITY.has(cs.density)) {
        warnings.push(
          `${ctx}: content_structure.density has unknown value '${cs.density}'; expected one of sparse, normal, dense`
        );
      }
    }

    // content_hash validation (RFC-0019, draft) — shape, then recompute
    // against disk when a manifest directory is available (§3.1: "kcp
    // validate recomputes and compares"). A stale hash is an error, not a
    // warning: signing over it would brick the unit for every consumer.
    if (unit.content_hash) {
      const ch = unit.content_hash;
      if (!ch.algorithm || !HASH_ALGORITHMS.includes(ch.algorithm)) {
        errors.push(
          `${ctx}: content_hash.algorithm must be one of ${HASH_ALGORITHMS.join(", ")}`
        );
      } else if (!ch.value || !/^[0-9a-fA-F]+$/.test(ch.value)) {
        errors.push(`${ctx}: content_hash.value must be a hex digest`);
      } else if (checkContentHashAgainstDisk && manifestDir && unit.path) {
        const resolved = resolve(join(manifestDir, unit.path));
        if (resolved.startsWith(resolve(manifestDir)) && existsSync(resolved)) {
          const observed = computeContentDigest(resolved, ch.algorithm);
          if (observed !== ch.value.toLowerCase()) {
            errors.push(
              `${ctx}: content_hash does not match content on disk ` +
                `(declared ${ch.value.slice(0, 12)}…, observed ${observed ? observed.slice(0, 12) + "…" : "unreadable"}); ` +
                `run kcp sign --update-hashes before signing`
            );
          }
        }
      }
    }

    // File existence check (only if manifestDir is provided)
    if (manifestDir && unit.path) {
      const resolved = resolve(join(manifestDir, unit.path));
      if (!resolved.startsWith(resolve(manifestDir))) {
        errors.push(`${ctx}: path traversal rejected: '${unit.path}'`);
      } else if (!existsSync(resolved)) {
        warnings.push(`${ctx}: file not found on disk: '${unit.path}'`);
      }
    }
  }

  // --- kind: playbook — §4.3b (v0.29, RFC-0027) ---
  //
  // Deliberately a second pass. `uses` may name a unit declared later in the manifest,
  // and unitIds is only complete once the loop above has finished; checking inline
  // would reject forward references that the spec permits.
  const unitKinds = new Map<string, string>();
  for (const u of manifest.units) unitKinds.set(u.id, u.kind ?? "knowledge");

  // §4.3c (RFC-0028): eligibility is a property of the unit that declares it, and it
  // does NOT compose — a grant on a playbook does not reach the units its steps name.
  // Absent means not eligible: a governed procedure fails closed.
  const GOVERNED = new Set(["skill", "playbook"]);
  const isEligible = (id: string): boolean =>
    manifest.units.find((u) => u.id === id)?.load_eligible === true;
  const declaredLevels = new Set(manifest.authority_level_scale ?? []);

  for (const unit of manifest.units) {
    const ctx = `Unit '${unit.id}'`;

    // §4.3c: the grant is defined only for the kinds that act. Declaring it elsewhere
    // is a category error — no renderer may ever mark those kinds eligible (C4), so the
    // author has written something that cannot mean what they intended.
    if (unit.load_eligible !== undefined && !GOVERNED.has(unit.kind ?? "knowledge")) {
      errors.push(
        `${ctx}: 'load_eligible' is only defined for kind: skill and kind: playbook, not '${unit.kind ?? "knowledge"}' (§4.3c)`
      );
    }

    // §4.3c: a granted skill with no action_scope is authorised to act and bounded in
    // nothing it may touch. Deliberately restricted to kind: skill — §4.3b makes a
    // playbook's action_scope declarative rather than a grant, and not computable at
    // all when a step is inline, so demanding one here would require a field that
    // bounds nothing. A playbook is bounded by the units its steps use.
    if (unit.kind === "skill" && unit.load_eligible === true && !unit.action_scope) {
      errors.push(
        `${ctx}: kind 'skill' with 'load_eligible: true' MUST declare an 'action_scope' — it is authorised to act and bounded in nothing (§4.3c)`
      );
    }

    // §4.3a (v0.31, RFC-0029): the explicit negative scope. Two lints, both warnings —
    // a deny never widens anything, so a slip here fails safe, but a slip is still
    // worth naming:
    //  - an empty `deny` prohibits nothing (an authoring slip: the author reached for
    //    a prohibition and declared none);
    //  - a token that is BOTH allowed and forbidden. Deny overrides allow, fail-closed,
    //    so the allow entry is dead — the scope reads wider than it enforces. Naming the
    //    exact contradiction lets the author drop the allow (or the deny). A deny that
    //    is a narrower glob of an allow (schema/** allowed, schema/secrets/** forbidden)
    //    is the intended carve-out and is NOT flagged; only an exact-token collision is.
    const deny = unit.action_scope?.deny;
    if (deny !== undefined) {
      const forbidsAnything =
        (deny.tools?.length ?? 0) > 0 ||
        (deny.paths?.length ?? 0) > 0 ||
        (deny.capabilities?.length ?? 0) > 0;
      if (!forbidsAnything) {
        warnings.push(
          `${ctx}: 'action_scope.deny' is declared but empty — it prohibits nothing (§4.3a)`
        );
      }
      for (const dim of ["tools", "paths", "capabilities"] as const) {
        const allowed = new Set(unit.action_scope?.[dim] ?? []);
        for (const token of deny[dim] ?? []) {
          if (allowed.has(token)) {
            warnings.push(
              `${ctx}: 'action_scope.${dim}' allows '${token}' while 'deny.${dim}' denies it — the allow entry is neutralized; deny overrides allow, fail-closed (§4.3a)`
            );
          }
        }
      }
    }

    if (unit.kind !== "playbook") {
      // steps on a non-playbook is a category error, not a silent no-op: the author
      // declared a composition the protocol will never enact.
      if (unit.steps !== undefined) {
        warnings.push(
          `${ctx}: declares 'steps' but kind is '${unit.kind ?? "knowledge"}'; steps are only enacted for kind: playbook (§4.3b)`
        );
      }
      continue;
    }

    // A playbook MUST declare steps, and the list MUST be non-empty. An empty
    // composition is not a degenerate executable — it is a manifest error.
    if (unit.steps === undefined || unit.steps.length === 0) {
      errors.push(`${ctx}: kind 'playbook' MUST declare a non-empty 'steps' list (§4.3b)`);
      continue;
    }

    const stepIds = new Set<string>();
    for (const step of unit.steps) {
      const sctx = `${ctx} step '${step.id}'`;

      if (stepIds.has(step.id)) {
        errors.push(`${ctx}: duplicate step id '${step.id}' (§4.3b)`);
      }
      stepIds.add(step.id);

      if (step.uses === undefined && step.action === undefined) {
        errors.push(`${sctx}: MUST declare either 'uses' or 'action' (§4.3b)`);
      }

      if (step.uses !== undefined) {
        const target = unitKinds.get(step.uses);
        if (target === undefined) {
          // An error, not a warning: a resolvable `uses` is the whole justification
          // for playbook being a distinct kind. A dangling reference that lints clean
          // reduces the playbook to an executable with worse ergonomics.
          errors.push(
            `${sctx}: 'uses' names unit '${step.uses}', which is not declared in this manifest (§4.3b)`
          );
        } else if (target === "playbook") {
          // Nesting is forbidden pending RFC-0027 Open Question 1. Left as a warning
          // it would be no guard at all: nested playbooks form a combined depends_on
          // graph that the per-playbook cycle check below never sees.
          errors.push(
            `${sctx}: 'uses' names playbook '${step.uses}'; playbook nesting is not permitted (§4.3b, RFC-0027 OQ1)`
          );
        } else if (target === "executable" || target === "service" || !["skill", "knowledge", "policy", "schema"].includes(target)) {
          // These kinds can never be eligible (C4), so such a step can never be
          // enacted — a stronger statement than "should have been a skill".
          errors.push(
            `${sctx}: 'uses' names '${step.uses}' of kind '${target}', which can never be invoke-eligible (§4.3c, C4)`
          );
        } else if (target !== "skill") {
          warnings.push(
            `${sctx}: 'uses' names '${step.uses}' of kind '${target}'; SHOULD name a kind: skill unit (§4.3b)`
          );
        }

        // §4.3c — the rule this RFC exists for. Eligibility does not compose.
        if (unitKinds.has(step.uses) && !isEligible(step.uses)) {
          if (unit.load_eligible === true) {
            errors.push(
              `${sctx}: 'uses' names '${step.uses}', which is not invoke-eligible — a grant on a playbook does not reach the units its steps name, so this playbook cannot be enacted as written (§4.3c)`
            );
          } else {
            // The playbook cannot be enacted at all, so the inner defect is not yet
            // reachable; reporting it as an error would bury the real problem.
            warnings.push(
              `${sctx}: 'uses' names '${step.uses}', which is not invoke-eligible; this playbook is itself ungranted, so fix that first (§4.3c)`
            );
          }
        }
      }

      if (step.on_failure !== undefined && !VALID_ON_FAILURE.has(step.on_failure)) {
        errors.push(
          `${sctx}: 'on_failure' must be one of [abort, continue, escalate], got '${step.on_failure}'`
        );
      }

      // Checked against the manifest's declared scale, not a hardcoded vocabulary —
      // §3.13 makes authority_level_scale a per-manifest declaration, and the v0.27
      // check at the bottom of this function already works that way. A warning, for
      // the same reason it is one there: a manifest that declares no scale has not
      // made an error, it has declined to constrain.
      if (step.authority_level !== undefined && declaredLevels.size > 0
          && !declaredLevels.has(step.authority_level)) {
        warnings.push(
          `${sctx}: 'authority_level' value '${step.authority_level}' is not in the declared 'authority_level_scale' (§3.13)`
        );
      }

      // §4.3b (PROPOSED v0.32, RFC-0030): a step whose used unit's allowlist is
      // entirely contained in the effective deny (playbook deny ∪ skill deny) for a
      // dimension is self-nullified on that dimension — it reads enactable but cannot
      // act. A warning, not an error: denying never widens anything, so the slip
      // fails safe, but a dead step is worth naming.
      if (step.uses !== undefined) {
        const target = manifest.units.find((u) => u.id === step.uses);
        const targetScope = target?.action_scope;
        if (targetScope !== undefined) {
          for (const dim of ["tools", "paths", "capabilities"] as const) {
            const allowed = targetScope[dim] ?? [];
            if (
              allowed.length > 0 &&
              allowed.every((token) =>
                effectiveDeniesToken([unit.action_scope, targetScope], dim, token)
              )
            ) {
              warnings.push(
                `${sctx}: every '${dim}' entry '${step.uses}' allows is denied by the effective deny (playbook ∪ skill) — the step is self-nullified on '${dim}' (§4.3b, RFC-0030)`
              );
            }
          }
        }
      }

      // A step whose unit can mutate but which declares no ceiling is bounded only by
      // the agent's own grant — looser than the author probably intended (§4.3b).
      if (step.authority_level === undefined && step.uses !== undefined) {
        const target = manifest.units.find((u) => u.id === step.uses);
        const scope = target?.action_scope;
        if (scope && ((scope.paths?.length ?? 0) > 0 || (scope.spend !== undefined))) {
          warnings.push(
            `${sctx}: omits 'authority_level' while '${step.uses}' declares a mutating action_scope; the step is bounded only by the enacting agent (§4.3b)`
          );
        }
      }
    }

    // depends_on must reference declared steps, and the graph must be acyclic.
    for (const step of unit.steps) {
      for (const dep of step.depends_on ?? []) {
        if (!stepIds.has(dep)) {
          errors.push(
            `${ctx} step '${step.id}': depends_on names unknown step '${dep}' (§4.3b)`
          );
        }
      }
    }
    const cycle = findStepCycle(unit.steps);
    if (cycle) {
      errors.push(`${ctx}: 'depends_on' graph contains a cycle: ${cycle.join(" -> ")} (§4.3b)`);
    }

    // §4.3b: the step-scope union is computable only when every step uses a unit and
    // every such unit declares an action_scope. Report the declared scope as
    // unverified rather than passing it silently — a declaration that lints clean
    // reads as checked.
    const inline = unit.steps.filter((s) => s.uses === undefined).length;

    // §4.3c: an inline step names no unit, so nothing bounds what it may touch, and a
    // playbook has no computable action_scope of its own. Granting one would make it
    // the only construct in KCP that acts with no scope at all. Inline steps stay legal
    // on an ungranted playbook — §4.3b introduced them for authoring before every step
    // has a unit, and that use is unaffected.
    if (inline > 0 && unit.load_eligible === true) {
      errors.push(
        `${ctx}: an invoke-eligible playbook MUST NOT declare inline ('action') steps — ${inline} found, and an inline step is bounded by nothing (§4.3c)`
      );
    }

    if (inline > 0) {
      warnings.push(
        `${ctx}: ${inline} of ${unit.steps.length} step(s) are inline ('action'); an inline step has no action_scope and is bounded only by its authority_level (§4.3b)`
      );
    }
    if (unit.action_scope !== undefined) {
      const scopeless = unit.steps.filter(
        (s) => s.uses !== undefined && !manifest.units.find((u) => u.id === s.uses)?.action_scope
      ).length;
      if (inline > 0 || scopeless > 0) {
        warnings.push(
          `${ctx}: declared 'action_scope' is UNVERIFIED — the step-scope union is not computable (${inline} inline step(s), ${scopeless} step(s) whose unit declares no action_scope) (§4.3b)`
        );
      }
    }
  }

  // Relationship validation
  for (const rel of manifest.relationships) {
    if (!unitIds.has(rel.from_id)) {
      warnings.push(
        `Relationship references unknown unit id '${rel.from_id}'`
      );
    }
    if (!unitIds.has(rel.to_id)) {
      warnings.push(`Relationship references unknown unit id '${rel.to_id}'`);
    }
    if (rel.type && !VALID_REL_TYPES.has(rel.type)) {
      warnings.push(`Relationship type '${rel.type}' is not in the known set`);
    }
  }

  // depends_on reference check
  for (const unit of manifest.units) {
    for (const dep of unit.depends_on) {
      if (!unitIds.has(dep)) {
        warnings.push(
          `Unit '${unit.id}': depends_on references unknown unit '${dep}'`
        );
      }
    }
  }

  // --- Temporal validation (§4.22 unit-level; §3.6 manifests[].temporal) ---
  // Root-level temporal provides defaults; unit-level overrides field-by-field.
  const today = new Date().toISOString().slice(0, 10);
  const effectiveTemporal = (t?: Temporal): Temporal => {
    const r = manifest.temporal ?? {};
    const u = t ?? {};
    return {
      valid_from: u.valid_from ?? r.valid_from,
      valid_until: u.valid_until ?? r.valid_until,
      recorded_at: u.recorded_at ?? r.recorded_at,
      superseded_by: u.superseded_by ?? r.superseded_by,
    };
  };

  // Per-unit window + verification warnings; collect local superseded edges.
  const unitSuccessor = new Map<string, string>();
  for (const unit of manifest.units) {
    const t = effectiveTemporal(unit.temporal);
    if (t.valid_from && t.valid_until && t.valid_until < t.valid_from) {
      warnings.push(
        `Unit '${unit.id}': temporal.valid_until '${t.valid_until}' precedes valid_from '${t.valid_from}' (empty validity window — the unit can never be active)`
      );
    }
    if (t.valid_until && t.valid_until < today && !t.superseded_by) {
      warnings.push(
        `Unit '${unit.id}': temporal.valid_until '${t.valid_until}' is in the past and no superseded_by is set (stale unit with no successor)`
      );
    }
    // superseded_by may use namespace:id to target an unresolved include (§4.22);
    // only local (non-namespaced) refs are checkable here.
    if (t.superseded_by && !t.superseded_by.includes(":")) {
      if (!unitIds.has(t.superseded_by)) {
        warnings.push(
          `Unit '${unit.id}': temporal.superseded_by references unknown unit '${t.superseded_by}'`
        );
      } else {
        unitSuccessor.set(unit.id, t.superseded_by);
      }
    }
    const disc = unit.discovery;
    if (disc?.verification_status === "verified" && !disc.verified_by) {
      warnings.push(
        `Unit '${unit.id}': discovery.verification_status is 'verified' but discovery.verified_by is absent`
      );
    }
  }
  for (const id of supersededCycleIds(unitSuccessor)) {
    errors.push(`temporal.superseded_by cycle detected involving unit '${id}'`);
  }
  if (
    manifest.discovery?.verification_status === "verified" &&
    !manifest.discovery.verified_by
  ) {
    warnings.push(
      "manifest: discovery.verification_status is 'verified' but discovery.verified_by is absent"
    );
  }

  // Federation: manifests[].temporal (§3.6, RFC-0021).
  const refIds = new Set(manifest.manifests.map((m) => m.id));
  const refSuccessor = new Map<string, string>();
  for (const ref of manifest.manifests) {
    const t = ref.temporal;
    if (!t) continue;
    if (t.valid_from && t.valid_until && t.valid_until < t.valid_from) {
      warnings.push(
        `manifests['${ref.id}']: temporal.valid_until '${t.valid_until}' precedes valid_from '${t.valid_from}' (empty validity window)`
      );
    }
    if (t.valid_until && t.valid_until < today && !t.superseded_by) {
      warnings.push(
        `manifests['${ref.id}']: temporal.valid_until '${t.valid_until}' is in the past and no superseded_by is set (stale federation link)`
      );
    }
    if (t.superseded_by) {
      if (!refIds.has(t.superseded_by)) {
        warnings.push(
          `manifests['${ref.id}']: temporal.superseded_by references unknown manifests[].id '${t.superseded_by}'`
        );
      } else {
        refSuccessor.set(ref.id, t.superseded_by);
      }
    }
  }
  for (const id of supersededCycleIds(refSuccessor)) {
    errors.push(`manifests[].temporal.superseded_by cycle detected involving '${id}'`);
  }

  // Federation: manifests[].context and manifests[].agent_identity (§3.6, RFC-0011, v0.24).
  for (const ref of manifest.manifests) {
    if (ref.context !== undefined && ref.context.length === 0) {
      warnings.push(
        `manifests['${ref.id}']: context is present but empty; an entry valid in no environment is likely a mistake (omit context to mean 'all environments')`
      );
    }
    const ai = ref.agent_identity;
    if (ai) {
      if (ai.required === true && !ai.credential_hint) {
        warnings.push(
          `manifests['${ref.id}']: agent_identity.required is true but no credential_hint is declared (agents are told a credential is needed but not which kind)`
        );
      }
      if (ai.issuer_hint && ai.credential_hint !== undefined && ai.credential_hint !== "oauth2") {
        warnings.push(
          `manifests['${ref.id}']: agent_identity.issuer_hint is only meaningful for credential_hint 'oauth2', got '${ai.credential_hint}'`
        );
      }
    }
  }

  // Root-level delegation validation (§3.4)
  if (manifest.delegation?.human_in_the_loop !== undefined) {
    const hitl = manifest.delegation.human_in_the_loop;
    const mech = hitl.approval_mechanism;
    if (mech !== undefined && !["oauth_consent", "uma", "custom"].includes(mech)) {
      errors.push(
        `manifest: delegation.human_in_the_loop.approval_mechanism must be one of [oauth_consent, uma, custom], got '${mech}'`
      );
    }
  }

  // Root-level compliance validation (§3.5)
  if (manifest.compliance?.sensitivity) {
    if (!VALID_SENSITIVITY_VALUES.has(manifest.compliance.sensitivity)) {
      errors.push(
        `manifest: compliance.sensitivity must be one of [confidential, internal, public, restricted], got '${manifest.compliance.sensitivity}'`
      );
    }
  }

  // Payment + rate_limits validation (§4.14/§4.15, RFC-0005, v0.25) — root and per-unit.
  validateEconomics("manifest", manifest.payment, manifest.rate_limits, warnings);
  for (const unit of manifest.units) {
    validateEconomics(`unit '${unit.id}'`, unit.payment, unit.rate_limits, warnings);
  }

  // Unit aliases validation (§4.2a, RFC-0023, v0.26): char rule, uniqueness across all ids +
  // aliases, and a soft cap warning.
  const seenIdentifiers = new Set<string>();
  for (const unit of manifest.units) if (unit.id) seenIdentifiers.add(unit.id);
  for (const unit of manifest.units) {
    const aliases = unit.aliases ?? [];
    if (aliases.length > 100) {
      warnings.push(`unit '${unit.id}': declares ${aliases.length} aliases (RECOMMENDED max 100)`);
    }
    for (const alias of aliases) {
      if (!ALIAS_PATTERN.test(alias)) {
        warnings.push(`unit '${unit.id}': alias '${alias}' must match ${ALIAS_PATTERN.source} (lowercase letters, digits, dots, hyphens, underscores)`);
      }
      if (seenIdentifiers.has(alias)) {
        warnings.push(`unit '${unit.id}': alias '${alias}' collides with an existing unit id or alias (must be unique across all ids and aliases)`);
      } else {
        seenIdentifiers.add(alias);
      }
    }
  }

  // Serving endpoint binding validation (§3.12, RFC-0024, v0.26): entries MUST be HTTPS.
  const serving = manifest.serving;
  if (serving) {
    for (const [key, list] of [["serving.manifest", serving.manifest], ["serving.mcp", serving.mcp]] as const) {
      for (const url of list ?? []) {
        if (!url.startsWith("https://")) {
          errors.push(`manifest: ${key} entry '${url}' must be an HTTPS URL`);
        }
      }
    }
  }

  // Warn if any unit requires auth but no root-level auth block is present (§7)
  const hasProtected = manifest.units.some(
    (u) => u.access === "authenticated" || u.access === "restricted"
  );
  if (hasProtected && (!manifest.auth || !manifest.auth.methods.length)) {
    warnings.push(
      "manifest: units with access 'authenticated' or 'restricted' exist but no 'auth' block is declared"
    );
  }

  // §4.11: 'access' declares the authentication gate only. An auth block whose only
  // method is 'none' can never satisfy a protected unit — the incoherent pattern a
  // payment-as-access confusion produces (anonymous-paid units belong at access 'public'
  // with a 'payment' block, per the RFC-0005 auth × payment matrix).
  if (
    hasProtected &&
    manifest.auth &&
    manifest.auth.methods.length > 0 &&
    manifest.auth.methods.every((m) => m.type === "none")
  ) {
    warnings.push(
      "manifest: units with access 'authenticated' or 'restricted' exist but the 'auth' block declares only method 'none' — no credential can satisfy the gate. If these units are pay-per-request rather than credential-gated, use access 'public' with a 'payment' block (§4.11/§4.14)"
    );
  }

  // Agent attestation requirements validation (§3.2, v0.22)
  const ar = manifest.trust?.agent_requirements;
  if (ar) {
    if (ar.attestation_url && !ar.attestation_url.startsWith("https://")) {
      warnings.push(
        `manifest: trust.agent_requirements.attestation_url SHOULD use HTTPS, got '${ar.attestation_url}'`
      );
    }
    if (ar.attestation_jwks && !ar.attestation_jwks.startsWith("https://")) {
      warnings.push(
        `manifest: trust.agent_requirements.attestation_jwks SHOULD use HTTPS, got '${ar.attestation_jwks}'`
      );
    }
    if (
      ar.require_attestation &&
      !(ar.trusted_providers && ar.trusted_providers.length) &&
      !ar.attestation_url
    ) {
      warnings.push(
        "manifest: trust.agent_requirements.require_attestation is true but neither trusted_providers nor attestation_url is declared — the requirement cannot be satisfied"
      );
    }
    if (ar.propagate_to_governed) {
      const hasGoverns =
        manifest.relationships.some((r) => r.type === "governs") ||
        manifest.manifests.some((m) => m.relationship === "governs");
      if (!hasGoverns) {
        warnings.push(
          "manifest: trust.agent_requirements.propagate_to_governed is true but the manifest declares no 'governs' relationship — nothing to propagate to"
        );
      }
    }
  }

  // Trust provenance / audit validation (§3.2, v0.23)
  const prov = manifest.trust?.provenance;
  if (prov?.publisher_did && !prov.publisher_did.startsWith("did:")) {
    warnings.push(
      `manifest: trust.provenance.publisher_did SHOULD be a DID (start with 'did:'), got '${prov.publisher_did}'`
    );
  }
  const auditBlock = manifest.trust?.audit;
  if (auditBlock?.provides_access_receipts && !auditBlock.receipt_format) {
    warnings.push(
      "manifest: trust.audit.provides_access_receipts is true but no receipt_format is declared"
    );
  }

  // Federation validation (§3.6)
  const manifestIds = new Set<string>();
  for (const ref of manifest.manifests) {
    const ctx = `manifests['${ref.id}']`;
    if (!ref.id) {
      errors.push("manifests: entry missing required 'id'");
      continue;
    }
    if (!ID_PATTERN.test(ref.id)) {
      errors.push(`${ctx}: 'id' must match ^[a-z0-9.\\-]+$, got '${ref.id}'`);
    }
    if (manifestIds.has(ref.id)) {
      errors.push(`${ctx}: duplicate manifest id`);
    }
    manifestIds.add(ref.id);
    if (!ref.url) {
      errors.push(`${ctx}: 'url' is required`);
    } else if (!ref.url.startsWith("https://")) {
      errors.push(`${ctx}: 'url' must use HTTPS, got '${ref.url}'`);
    }
    if (ref.relationship && !VALID_MANIFEST_RELATIONSHIPS.has(ref.relationship)) {
      warnings.push(`${ctx}: unknown 'relationship' value '${ref.relationship}'`);
    }
    if (ref.update_frequency && !VALID_UPDATE_FREQUENCIES.has(ref.update_frequency)) {
      warnings.push(`${ctx}: unknown 'update_frequency' value '${ref.update_frequency}'`);
    }
    if (ref.version_policy && !VALID_VERSION_POLICIES.has(ref.version_policy)) {
      warnings.push(`${ctx}: unknown 'version_policy' value '${ref.version_policy}'; treating as 'compatible'`);
    }
    if (ref.version_pin && !ref.version_policy) {
      warnings.push(`${ctx}: 'version_pin' is set but 'version_policy' is not declared; defaulting to 'compatible'`);
    }
  }

  // Validate external_depends_on references in units
  for (const unit of manifest.units) {
    const ctx = `Unit '${unit.id}'`;
    for (const extDep of unit.external_depends_on) {
      const ep = `${ctx}.external_depends_on['${extDep.manifest}/${extDep.unit}']`;
      if (!extDep.manifest) {
        errors.push(`${ep}: 'manifest' is required`);
      } else if (!manifestIds.has(extDep.manifest)) {
        warnings.push(`${ep}: references unknown manifest id '${extDep.manifest}'`);
      }
      if (!extDep.unit) {
        errors.push(`${ep}: 'unit' is required`);
      }
      if (extDep.on_failure && !VALID_ON_FAILURE_VALUES.has(extDep.on_failure)) {
        warnings.push(`${ep}: unknown 'on_failure' value '${extDep.on_failure}'; treating as 'skip'`);
      }
    }
  }

  // Validate external_relationships
  for (const extRel of manifest.external_relationships) {
    const ep = `external_relationship['${extRel.from_unit}' -> '${extRel.to_unit}']`;
    if (!extRel.from_unit) {
      errors.push(`${ep}: 'from_unit' is required`);
    }
    if (!extRel.to_unit) {
      errors.push(`${ep}: 'to_unit' is required`);
    }
    if (!extRel.type) {
      errors.push(`${ep}: 'type' is required`);
    }
    if (extRel.from_manifest && !manifestIds.has(extRel.from_manifest)) {
      warnings.push(`${ep}: 'from_manifest' references unknown manifest id '${extRel.from_manifest}'`);
    }
    if (extRel.to_manifest && !manifestIds.has(extRel.to_manifest)) {
      warnings.push(`${ep}: 'to_manifest' references unknown manifest id '${extRel.to_manifest}'`);
    }
  }

  // §3.13 (RFC-0025, v0.27): authority_level_scale, task_types[], agents[], grant_ceiling.
  const knownAuthorityLevels = new Set(manifest.authority_level_scale ?? []);

  const checkAuthorityLevel = (ctx: string, level: string | undefined) => {
    if (level !== undefined && knownAuthorityLevels.size > 0 && !knownAuthorityLevels.has(level)) {
      warnings.push(`${ctx}: 'authority_level' value '${level}' is not in the declared 'authority_level_scale'`);
    }
  };

  const taskTypeIds = new Set<string>();
  for (const tt of manifest.task_types) {
    if (!tt.id) {
      errors.push("A task_types[] entry is missing required field 'id'");
    } else if (taskTypeIds.has(tt.id)) {
      errors.push(`Duplicate task_types[].id: '${tt.id}'`);
    } else {
      taskTypeIds.add(tt.id);
    }
    checkAuthorityLevel(`task_types['${tt.id}']`, tt.authority_level);
    if (
      manifest.authority_level_scale &&
      tt.authority_level === undefined &&
      !manifest.grant_ceiling
    ) {
      warnings.push(
        `task_types['${tt.id}']: authority_ceiling_undeclared — 'authority_level_scale' is declared at manifest root but this task-type declares neither 'authority_level' nor a 'grant_ceiling'`
      );
    }
  }

  const agentIds = new Set<string>();
  for (const agent of manifest.agents) {
    if (!agent.id) {
      errors.push("An agents[] entry is missing required field 'id'");
    } else if (agentIds.has(agent.id)) {
      errors.push(`Duplicate agents[].id: '${agent.id}'`);
    } else {
      agentIds.add(agent.id);
    }
    checkAuthorityLevel(`agents['${agent.id}']`, agent.authority_level);
  }

  for (const unit of manifest.units) {
    checkAuthorityLevel(`Unit '${unit.id}'`, unit.authority_level);
  }

  if (manifest.grant_ceiling) {
    const gc = manifest.grant_ceiling;
    const sourceIds = new Set<string>();
    // Visited-set across the reference chain — mirrors supersededCycleIds' discipline
    // (§4.22, §3.11). In the current schema, unit_ref/task_type_ref/agent_ref resolve to a
    // scalar authority_level with no further chaining, so a cycle cannot yet occur — this
    // guard exists to fail closed if a future extension adds nested grant_ceiling references.
    const visiting = new Set<string>();

    for (const src of gc.sources) {
      const sp = `grant_ceiling.sources`;
      if (!src.id) {
        errors.push(`${sp}: an entry is missing required field 'id'`);
      } else if (sourceIds.has(src.id)) {
        errors.push(`${sp}: duplicate source id '${src.id}'`);
      } else {
        sourceIds.add(src.id);
      }

      const refFields = [src.unit_ref, src.task_type_ref, src.agent_ref].filter(
        (v) => v !== undefined
      );
      if (src.authority_level !== undefined && refFields.length > 0) {
        errors.push(
          `${sp}['${src.id}']: 'authority_level' is mutually exclusive with unit_ref/task_type_ref/agent_ref`
        );
      }
      if (src.authority_level === undefined && refFields.length === 0) {
        errors.push(
          `${sp}['${src.id}']: must declare exactly one of authority_level, unit_ref, task_type_ref, agent_ref`
        );
      }
      checkAuthorityLevel(`${sp}['${src.id}']`, src.authority_level);

      if (src.unit_ref !== undefined) {
        if (visiting.has(`unit:${src.unit_ref}`)) {
          errors.push(`${sp}['${src.id}']: grant_ceiling reference cycle detected at unit '${src.unit_ref}'`);
        } else if (!unitIds.has(src.unit_ref)) {
          errors.push(`${sp}['${src.id}']: 'unit_ref' references unknown unit '${src.unit_ref}'`);
        }
      }
      if (src.task_type_ref !== undefined) {
        if (visiting.has(`task_type:${src.task_type_ref}`)) {
          errors.push(`${sp}['${src.id}']: grant_ceiling reference cycle detected at task_type '${src.task_type_ref}'`);
        } else if (!taskTypeIds.has(src.task_type_ref)) {
          errors.push(`${sp}['${src.id}']: 'task_type_ref' references unknown task_types[].id '${src.task_type_ref}'`);
        }
      }
      if (src.agent_ref !== undefined) {
        if (visiting.has(`agent:${src.agent_ref}`)) {
          errors.push(`${sp}['${src.id}']: grant_ceiling reference cycle detected at agent '${src.agent_ref}'`);
        } else if (!agentIds.has(src.agent_ref)) {
          errors.push(`${sp}['${src.id}']: 'agent_ref' references unknown agents[].id '${src.agent_ref}'`);
        }
      }
    }

    if (gc.mandatory_sources) {
      for (const mandatoryId of gc.mandatory_sources) {
        if (!sourceIds.has(mandatoryId)) {
          errors.push(
            `grant_ceiling.sources: missing mandatory source '${mandatoryId}' declared in grant_ceiling.mandatory_sources`
          );
        }
      }
    }
  }

  return { errors, warnings, isValid: errors.length === 0 };
}

/**
 * Resolve one grant_ceiling source to an authority_level, given the manifest to look up
 * unit_ref/task_type_ref/agent_ref against. Returns undefined if the source is a reference to
 * an entity with no declared authority_level (non-binding — absence is not a grant, §3.13).
 */
function resolveSourceLevel(
  manifest: KnowledgeManifest,
  source: import("./model.js").GrantCeilingSource
): string | undefined {
  if (source.authority_level !== undefined) return source.authority_level;
  if (source.unit_ref !== undefined) {
    return manifest.units.find((u) => u.id === source.unit_ref)?.authority_level;
  }
  if (source.task_type_ref !== undefined) {
    return manifest.task_types.find((t) => t.id === source.task_type_ref)?.authority_level;
  }
  if (source.agent_ref !== undefined) {
    return manifest.agents.find((a) => a.id === source.agent_ref)?.authority_level;
  }
  return undefined;
}

/**
 * Compute the effective authority_level for a manifest's grant_ceiling — the minimum across
 * all resolved sources, with the source(s) that produced it named for the audit trail (§3.13,
 * RFC-0025). Ordering of `authority_level_scale` defines the total order used for the minimum;
 * a source that resolves outside the declared scale is ignored (non-binding), matching the
 * "absence of a declared ceiling is not itself a grant" rule.
 */
export function computeGrantCeiling(
  manifest: KnowledgeManifest
): { effectiveLevel: string | undefined; bindingSourceIds: string[] } {
  const scale = manifest.authority_level_scale ?? [];
  const rank = new Map(scale.map((level, i) => [level, i]));
  const gc = manifest.grant_ceiling;
  if (!gc) return { effectiveLevel: undefined, bindingSourceIds: [] };

  let minRank = Infinity;
  const resolved: { id: string; rank: number }[] = [];
  for (const src of gc.sources) {
    const level = resolveSourceLevel(manifest, src);
    if (level === undefined || !rank.has(level)) continue; // non-binding
    const r = rank.get(level)!;
    resolved.push({ id: src.id, rank: r });
    if (r < minRank) minRank = r;
  }
  if (minRank === Infinity) return { effectiveLevel: undefined, bindingSourceIds: [] };

  return {
    effectiveLevel: scale[minRank],
    bindingSourceIds: resolved.filter((r) => r.rank === minRank).map((r) => r.id),
  };
}

/**
 * Normative §3.13/§4.17 capping table: caps an `authority` action permission by an effective
 * `authority_level`. Returns the stricter of the unit's own declared value and the table's cap
 * (using the denied < requires_approval < initiative order), never widening it.
 */
const AUTHORITY_LEVEL_CAPS: Record<string, Record<string, string>> = {
  observe: { read: "initiative", summarize: "requires_approval", modify: "denied", share_externally: "denied", execute: "denied" },
  explain: { read: "initiative", summarize: "initiative", modify: "denied", share_externally: "denied", execute: "denied" },
  suggest: { read: "initiative", summarize: "initiative", modify: "requires_approval", share_externally: "denied", execute: "denied" },
  prepare: { read: "initiative", summarize: "initiative", modify: "requires_approval", share_externally: "requires_approval", execute: "requires_approval" },
  commit: { read: "initiative", summarize: "initiative", modify: "initiative", share_externally: "initiative", execute: "initiative" },
};
const PERMISSION_RANK: Record<string, number> = { denied: 0, requires_approval: 1, initiative: 2 };

export function applyAuthorityCap(
  declaredValue: string | undefined,
  action: string,
  effectiveLevel: string | undefined
): string | undefined {
  if (effectiveLevel === undefined || !(effectiveLevel in AUTHORITY_LEVEL_CAPS)) return declaredValue;
  const cap = AUTHORITY_LEVEL_CAPS[effectiveLevel][action];
  if (cap === undefined || declaredValue === undefined) return declaredValue;
  const capRank = PERMISSION_RANK[cap] ?? 2;
  const declaredRank = PERMISSION_RANK[declaredValue] ?? 2;
  return declaredRank <= capRank ? declaredValue : cap;
}

// Payment + rate_limits advisory validation (§4.14/§4.15, RFC-0005, v0.25).
const VALID_PAYMENT_METHOD_TYPES = new Set(["free", "x402", "meter", "subscription"]);
const VALID_BACKOFF = new Set(["linear", "exponential", "none"]);
const DECIMAL_STRING = /^\d+(\.\d+)?$/;

function validateEconomics(
  where: string,
  payment: Payment | undefined,
  rateLimits: RateLimits | undefined,
  warnings: string[]
): void {
  if (payment) {
    const methods = payment.methods ?? [];
    for (const m of methods) {
      if (m.type && !VALID_PAYMENT_METHOD_TYPES.has(m.type)) {
        warnings.push(`${where}: payment.methods[] has unknown type '${m.type}' (expected free, x402, meter, or subscription)`);
      }
      if (m.type === "x402") {
        if (!m.currency) warnings.push(`${where}: payment x402 method is missing required 'currency'`);
        if (!m.price_per_request) {
          warnings.push(`${where}: payment x402 method is missing required 'price_per_request'`);
        } else if (!DECIMAL_STRING.test(m.price_per_request)) {
          warnings.push(`${where}: payment x402 price_per_request '${m.price_per_request}' SHOULD be a decimal string (e.g. "0.001")`);
        }
      }
    }
    // A metered/subscription default with no matching method is likely a mistake.
    if (
      (payment.default_tier === "metered" || payment.default_tier === "subscription") &&
      methods.length > 0 &&
      !methods.some((m) => m.type && m.type !== "free")
    ) {
      warnings.push(`${where}: payment.default_tier is '${payment.default_tier}' but no paid method (x402/meter/subscription) is declared`);
    }
  }
  if (rateLimits?.backoff && !VALID_BACKOFF.has(rateLimits.backoff)) {
    warnings.push(`${where}: rate_limits.backoff must be one of [linear, exponential, none], got '${rateLimits.backoff}'`);
  }
}
