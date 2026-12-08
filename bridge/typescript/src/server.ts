// KCP MCP Server
// Reads a knowledge.yaml and exposes its units as MCP resources, tools, and prompts.

import { dirname, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { parseFile } from "./parser.js";
import { validate, computeGrantCeiling, applyAuthorityCap } from "./validator.js";
import {
  toProjectSlug,
  buildUnitResource,
  buildManifestResource,
  buildManifestUri,
  buildUnitUri,
  manifestToJson,
  type McpResourceMeta,
} from "./mapper.js";
import { readUnitContent } from "./content.js";
import { DEFAULT_KEYS_PATH, verifyManifestSignature } from "./integrity.js";
import type { KnowledgeManifest, KnowledgeUnit, Temporal } from "./model.js";
import type { CommandManifest } from "./commands.js";
import { formatSyntaxBlock, lookupCommand } from "./commands.js";

export interface KcpServerOptions {
  agentOnly?: boolean;
  warnOnValidation?: boolean;
  /** Additional manifest file paths whose units are merged into the primary namespace. */
  subManifests?: string[];
  /** Loaded command manifests map (from --commands-dir). If provided, enables get_command_syntax tool. */
  commandManifests?: Map<string, CommandManifest>;
  /** Trusted-keys allowlist for signature verification (RFC-0018 §4.2). Defaults to ~/.kcp/trusted-keys.yaml. */
  keysPath?: string;
}

export interface KcpMcpServer {
  server: Server;
  manifest: KnowledgeManifest;
  projectSlug: string;
  /** Total units served (primary + all sub-manifests). */
  totalUnits: number;
}

/** Internal: tracks which directory a unit's paths resolve against. */
interface UnitContext {
  unit: KnowledgeUnit;
  manifestDir: string;
  /** The `manifests[].id` of the sub-manifest this unit came from; undefined for primary units. */
  sourceManifestId?: string;
  /** The federation source's validity window (`manifests[].temporal`, §3.6); undefined when none. */
  sourceTemporal?: Temporal;
}

// ── Search scoring ───────────────────────────────────────────────────────────

const SENSITIVITY_ORDER: Record<string, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

interface SearchResult {
  id: string;
  intent: string;
  path: string;
  audience: string[];
  uri: string;
  score: number;
  match_reason: string[];
  token_estimate: number | null;
  summary_unit: string | null;
  caution: string | null;
  requires_attestation?: boolean;
  matched_alias?: string;
}

/**
 * Score a unit against a set of query terms.
 * - trigger match: 5 pts each
 * - intent match: 3 pts each
 * - id/path match: 1 pt each
 * Returns match_reason, token_estimate, summary_unit per RFC-0007.
 */
function scoreUnit(
  unit: KnowledgeUnit,
  terms: string[],
  projectSlug: string
): SearchResult {
  let score = 0;
  const matchReason = new Set<string>();
  const lowerTriggers = unit.triggers.map((t) => t.toLowerCase());
  const lowerIntent = unit.intent.toLowerCase();
  const lowerId = unit.id.toLowerCase();
  const lowerPath = unit.path.toLowerCase();
  const aliases = unit.aliases ?? [];
  // §4.2a (v0.26): an alias is an alternative reference to this unit; a query term that
  // hits one scores like an id match and surfaces the matched alias in the result.
  let matchedAlias: string | undefined;

  for (const term of terms) {
    const lterm = term.toLowerCase();

    // Trigger match — 5 pts per matching trigger
    for (const trig of lowerTriggers) {
      if (trig.includes(lterm)) { score += 5; matchReason.add("trigger"); }
    }

    // Intent match — 3 pts
    if (lowerIntent.includes(lterm)) { score += 3; matchReason.add("intent"); }

    // Id match — 1 pt
    if (lowerId.includes(lterm)) { score += 1; matchReason.add("id"); }

    // Path match — 1 pt
    if (lowerPath.includes(lterm)) { score += 1; matchReason.add("path"); }

    // Alias match — 1 pt; prefer an exact alias hit for matched_alias surfacing (§4.2a).
    for (const alias of aliases) {
      const lalias = alias.toLowerCase();
      if (lalias.includes(lterm)) {
        score += 1;
        matchReason.add("alias");
        if (matchedAlias === undefined || lalias === lterm) matchedAlias = alias;
      }
    }
  }

  const hints = unit.hints as Record<string, unknown> | undefined;
  const tokenEstimate = hints?.token_estimate != null ? Number(hints.token_estimate) : null;
  const summaryUnit = typeof hints?.summary_unit === "string" ? hints.summary_unit : null;

  return {
    id: unit.id,
    intent: unit.intent,
    path: unit.path,
    audience: unit.audience,
    uri: buildUnitUri(projectSlug, unit.id),
    score,
    match_reason: [...matchReason],
    token_estimate: tokenEstimate,
    summary_unit: summaryUnit,
    caution: null,
    ...(matchedAlias !== undefined ? { matched_alias: matchedAlias } : {}),
  };
}

/**
 * Unified bi-temporal inclusion check (§4.22 unit-level / §3.6 source-level, §15.13).
 * Returns true when a `temporal` block is valid on the effective date (YYYY-MM-DD).
 * A null/absent block is always included. One predicate for both unit and source temporal —
 * callers pass `unit.temporal` or `ref.temporal` (was two body-identical twins; issue #98 F7).
 */
function isTemporallyIncluded(t: Temporal | undefined, asOf: string): boolean {
  if (!t) return true;
  if (t.valid_from && t.valid_from > asOf) return false;
  if (t.valid_until && t.valid_until < asOf) return false;
  return true;
}

/** UTC effective date (YYYY-MM-DD). Pinned to UTC so all three bridges agree at a
 *  timezone boundary (issue #98 F6; RFC-0021 §"Resolution behaviour"). */
function effectiveToday(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Validate an `as_of` value as an ISO-8601 date or datetime (issue #98 F3).
 *  Unparseable values are rejected rather than fed into lexicographic comparison. */
function isValidAsOf(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}([T ][0-9:.+\-Z]*)?$/.test(s)) return false;
  const d = new Date(s.length === 10 ? s + "T00:00:00Z" : s);
  return !Number.isNaN(d.getTime());
}

/**
 * §3.6 / C18 manifest-level (federation source) inclusion, with supersession (issue #98 F4).
 * A source is included iff its window is valid on `asOf` AND it is not superseded by another
 * `manifests[]` entry whose own window is active on `asOf` — once a successor is live, the
 * superseded source is dropped, not co-served. `refTemporalById` maps `manifests[].id` →
 * that entry's temporal block.
 */
function isSourceServable(
  t: Temporal | undefined,
  asOf: string,
  refTemporalById: Map<string, Temporal | undefined>
): boolean {
  if (!isTemporallyIncluded(t, asOf)) return false;
  const succ = t?.superseded_by;
  if (succ && refTemporalById.has(succ) && isTemporallyIncluded(refTemporalById.get(succ), asOf)) {
    return false;
  }
  return true;
}

/** Canonical absolute path for matching a `local_mirror` to a loaded sub-manifest. Follows
 *  symlinks and normalises when the file exists, so the association can't silently fail open
 *  on a symlinked or non-canonical path (issue #98 F2). Falls back to a lexical resolve. */
function canonicalPath(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

/** Returns the first not_for phrase matched by any query term, or null (§15.11). */
function matchNotFor(unit: KnowledgeUnit, terms: string[]): string | null {
  if (!unit.not_for || unit.not_for.length === 0) return null;
  for (const phrase of unit.not_for) {
    const lphrase = phrase.toLowerCase();
    for (const term of terms) {
      if (lphrase.includes(term.toLowerCase())) return phrase;
    }
  }
  return null;
}

/**
 * Create an MCP Server that exposes one or more knowledge.yaml manifests as MCP resources,
 * tools, and prompts.
 *
 * Units from all manifests are merged into a single namespace under the primary manifest's
 * project slug.  If two manifests define the same unit id, the primary manifest wins and a
 * warning is emitted.
 *
 * @param manifestPath  Absolute or relative path to the primary knowledge.yaml
 * @param options       agentOnly, warnOnValidation, subManifests, commandManifests
 */
export function createKcpServer(
  manifestPath: string,
  options: KcpServerOptions = {}
): KcpMcpServer {
  const {
    agentOnly = false,
    warnOnValidation = true,
    subManifests = [],
    commandManifests,
    keysPath = DEFAULT_KEYS_PATH,
  } = options;

  // ── Primary manifest ─────────────────────────────────────────────────────
  const resolvedPath = resolve(manifestPath);
  const primaryDir = dirname(resolvedPath);

  // RFC-0018 §4.2: a `<manifest>.sig` that fails to verify is fail-closed —
  // `kcp render` emits nothing for a `failed`-tier manifest (exit 2), and so
  // does this server: it never starts, rather than silently serving content
  // a tampered or forged signature no longer vouches for. An absent `.sig`
  // (unsigned) or a signature from a key outside the allowlist (known) are
  // not errors — they match render.ts's own defaults absent origin pinning,
  // which this bridge does not implement (see integrity.ts header).
  const manifestTrust = verifyManifestSignature(resolvedPath, keysPath);
  if (manifestTrust.tier === "failed") {
    throw new Error(
      `Manifest ${resolvedPath} failed signature verification: ${manifestTrust.reason} ` +
        `(RFC-0018 §4.2) — refusing to serve any unit from it`
    );
  }
  if (warnOnValidation && manifestTrust.tier === "unsigned") {
    process.stderr.write(`  [kcp-mcp] warning: manifest ${resolvedPath} is unsigned (RFC-0018)\n`);
  }
  // RFC-0032 §6.3: an additional_signatures candidate whose algorithm this
  // runtime doesn't implement is surfaced, never silently dropped. A bridge
  // has no render output, so standard error is where it surfaces.
  if (warnOnValidation && manifestTrust.tier !== "unsigned") {
    for (const u of manifestTrust.unsupportedAdditional ?? []) {
      process.stderr.write(
        `  [kcp-mcp] warning: manifest ${resolvedPath} carries an additional signature ` +
          `('${u.key_id}') in algorithm '${u.algorithm}', which this runtime does not implement ` +
          `(RFC-0032 §6.3) — not verified, not counted toward trust\n`
      );
    }
  }

  const manifest = parseFile(resolvedPath);
  // checkContentHashAgainstDisk: false — a stale content_hash is refused per-read
  // by readUnitContent (RFC-0019 §3.3), the same posture already taken toward
  // kind: skill/service/executable (NEVER_LOAD_KINDS); it must not refuse the
  // whole server at startup here, matching the Python and Java bridges, which
  // never run this disk-recompute check in their startup path at all (see
  // shared/src/validator.ts's ValidateOptions doc and
  // conformance/fixtures/serving/content-hash-mismatch).
  const result = validate(manifest, primaryDir, { checkContentHashAgainstDisk: false });

  if (warnOnValidation && result.warnings.length > 0) {
    for (const w of result.warnings) {
      process.stderr.write(`  [kcp-mcp] warning: ${w}\n`);
    }
  }
  if (!result.isValid) {
    throw new Error(
      `Invalid manifest ${resolvedPath}:\n${result.errors.join("\n")}`
    );
  }

  const projectSlug = toProjectSlug(manifest.project);
  const manifestUri = buildManifestUri(projectSlug);

  // ── Build merged unit context map ────────────────────────────────────────
  // Maps unit.id → { unit, manifestDir }.  Primary manifest units take precedence.
  const unitContextMap = new Map<string, UnitContext>(
    manifest.units.map((u) => [u.id, { unit: u, manifestDir: primaryDir }])
  );

  // Associate each federation entry's local_mirror with its manifests[] declaration so a
  // sub-manifest loaded from disk inherits its source id + temporal window (§3.6 / C18).
  // Keyed by the resolved absolute path of the mirror file.
  const mirrorToRef = new Map<string, { id: string; temporal?: Temporal }>();
  for (const ref of manifest.manifests) {
    if (ref.local_mirror) {
      mirrorToRef.set(canonicalPath(resolve(primaryDir, ref.local_mirror)), { id: ref.id, temporal: ref.temporal });
    }
  }

  // Load each sub-manifest and merge its units
  for (const subPath of subManifests) {
    const resolvedSub = resolve(subPath);
    const subDir = dirname(resolvedSub);
    const sourceRef = mirrorToRef.get(canonicalPath(resolvedSub));
    // A federation that declares mirrors but loads a sub-manifest matching none means that
    // sub-manifest's units would bypass temporal filtering — surface it (issue #98 F2).
    if (!sourceRef && mirrorToRef.size > 0) {
      process.stderr.write(
        `  [kcp-mcp] warning: sub-manifest ${resolvedSub} matched no manifests[].local_mirror — ` +
        `its units are not subject to federation temporal filtering (§3.6 / C18)\n`
      );
    }

    let subManifest: KnowledgeManifest;
    try {
      subManifest = parseFile(resolvedSub);
    } catch (e) {
      process.stderr.write(
        `  [kcp-mcp] warning: could not load sub-manifest ${resolvedSub}: ${e}\n`
      );
      continue;
    }

    const subResult = validate(subManifest, subDir, { checkContentHashAgainstDisk: false });
    if (warnOnValidation && subResult.warnings.length > 0) {
      for (const w of subResult.warnings) {
        process.stderr.write(`  [kcp-mcp] warning (${resolvedSub}): ${w}\n`);
      }
    }
    if (!subResult.isValid) {
      process.stderr.write(
        `  [kcp-mcp] warning: skipping invalid sub-manifest ${resolvedSub}:\n` +
          subResult.errors.map((e) => `    ${e}`).join("\n") +
          "\n"
      );
      continue;
    }

    let added = 0;
    for (const unit of subManifest.units) {
      if (unitContextMap.has(unit.id)) {
        process.stderr.write(
          `  [kcp-mcp] warning: duplicate unit id '${unit.id}' in ${resolvedSub} — skipping\n`
        );
        continue;
      }
      unitContextMap.set(unit.id, {
        unit,
        manifestDir: subDir,
        sourceManifestId: sourceRef?.id,
        sourceTemporal: sourceRef?.temporal,
      });
      added++;
    }
    if (warnOnValidation || added > 0) {
      process.stderr.write(
        `  [kcp-mcp] loaded sub-manifest ${resolvedSub} — ${added} unit(s)\n`
      );
    }
  }

  // §4.2a (v0.26): alias → canonical unit id, so get_unit can resolve a declared alias to the
  // same unit as its id. A canonical id always wins over an alias, and the first-loaded unit
  // wins an alias collision (mirrors the duplicate-id rule) — validation already warned on it.
  const aliasToId = new Map<string, string>();
  for (const [id, ctx] of unitContextMap) {
    for (const alias of ctx.unit.aliases ?? []) {
      if (!unitContextMap.has(alias) && !aliasToId.has(alias)) aliasToId.set(alias, id);
    }
  }

  // manifests[].id → temporal, for supersession resolution at query time (issue #98 F4).
  const refTemporalById = new Map<string, Temporal | undefined>(
    manifest.manifests.map((r) => [r.id, r.temporal])
  );

  // A unit is *servable* on a date iff its federation source is servable (window valid AND not
  // superseded by an active successor) AND its own unit-level window is valid. Every retrieval
  // path gates on this, so get_unit / read_resource / list_resources cannot leak temporally
  // excluded content that search_knowledge already hides (issue #98 F1).
  const isUnitServable = (ctx: UnitContext, asOf: string): boolean =>
    isSourceServable(ctx.sourceTemporal, asOf, refTemporalById) &&
    isTemporallyIncluded(ctx.unit.temporal, asOf);

  // §3.2 / C20 (v0.22): attestation gating. The primary manifest may require agents to attest
  // before restricted units are served. The bridge checks that a credential was *presented*
  // (the `attestation` argument); it never calls attestation_url — verification is the agent's.
  const agentReq = manifest.trust?.agent_requirements;
  const requireAttestation = agentReq?.require_attestation === true;
  const unitNeedsAttestation = (unit: KnowledgeUnit): boolean =>
    requireAttestation && unit.access === "restricted";
  const attestationPresented = (args: Record<string, unknown> | undefined): boolean => {
    const a = args?.["attestation"];
    return a !== undefined && a !== null && a !== "";
  };
  const attestationRequirementData = () => ({
    require_attestation: true,
    ...(agentReq?.trusted_providers?.length ? { trusted_providers: agentReq.trusted_providers } : {}),
    ...(agentReq?.attestation_url ? { attestation_url: agentReq.attestation_url } : {}),
  });

  // Build the resource list for a given effective date, omitting non-servable units (F1).
  const buildResourceList = (asOf: string): McpResourceMeta[] => {
    const list: McpResourceMeta[] = [buildManifestResource(manifest, projectSlug)];
    for (const ctx of unitContextMap.values()) {
      if (!isUnitServable(ctx, asOf)) continue;
      const r = buildUnitResource(ctx.unit, projectSlug, agentOnly);
      if (r !== null) list.push(r);
    }
    return list;
  };

  const totalUnits = unitContextMap.size;

  // ── Create MCP server ─────────────────────────────────────────────────────
  const server = new Server(
    { name: `kcp-${projectSlug}`, version: "0.6.0" },
    { capabilities: { resources: {}, tools: {}, prompts: {} } }
  );

  process.stderr.write(
    `[kcp-mcp] Serving '${manifest.project}' — ${totalUnits} unit(s)` +
      (subManifests.length > 0
        ? ` (${manifest.units.length} primary + ${totalUnits - manifest.units.length} from ${subManifests.length} sub-manifest(s))`
        : "") +
      (agentOnly ? " [agent-only]" : "") +
      (commandManifests ? ` + ${commandManifests.size} command(s)` : "") +
      `\n[kcp-mcp] Start with: ${manifestUri}\n`
  );

  // ── Resource handlers ──────────────────────────────────────────────────────

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: buildResourceList(effectiveToday()),
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params.uri;

    // Manifest meta-resource (primary manifest JSON)
    if (uri === manifestUri) {
      return {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: manifestToJson(manifest, projectSlug),
          },
        ],
      };
    }

    // Unit resource — resolve id from URI, look up context
    const prefix = `knowledge://${projectSlug}/`;
    if (!uri.startsWith(prefix)) {
      throw new Error(`Unknown resource URI: ${uri}`);
    }
    const unitId = uri.slice(prefix.length);
    const ctx = unitContextMap.get(unitId);
    if (!ctx) {
      throw new Error(`No unit with id '${unitId}'`);
    }
    // C18: a unit outside its (source or unit) temporal window is not served here either —
    // not just hidden from search (issue #98 F1).
    const today = effectiveToday();
    if (!isUnitServable(ctx, today)) {
      throw new Error(`Unit '${unitId}' is outside its temporal validity window as of ${today}`);
    }
    // C20: a resource read carries no attestation channel — a restricted unit under a manifest
    // requiring attestation is not served here; agents use get_unit with an attestation argument.
    if (unitNeedsAttestation(ctx.unit)) {
      throw new Error(`Unit '${unitId}' requires agent attestation (§3.2); fetch it via the get_unit tool with an 'attestation' argument`);
    }

    const content = readUnitContent(ctx.manifestDir, ctx.unit, uri);

    if (content.type === "text") {
      return {
        contents: [
          { uri: content.uri, mimeType: content.mimeType, text: content.text },
        ],
      };
    } else {
      return {
        contents: [
          { uri: content.uri, mimeType: content.mimeType, blob: content.blob },
        ],
      };
    }
  });

  // ── Tool definitions ───────────────────────────────────────────────────────

  const toolDefinitions = [
    {
      name: "search_knowledge",
      description:
        "Search knowledge units by query. Matches against triggers, intent, and id.",
      inputSchema: {
        type: "object" as const,
        properties: {
          query: {
            type: "string",
            description: "Search terms (space-separated)",
          },
          audience: {
            type: "string",
            description:
              "Filter by audience: agent | developer | architect | operator | human",
          },
          scope: {
            type: "string",
            description: "Filter by scope: global | project | module",
          },
          sensitivity_max: {
            type: "string",
            description:
              "Maximum sensitivity to include: public | internal | confidential | restricted. Units above this level are excluded.",
          },
          exclude_deprecated: {
            type: "boolean",
            description: "Exclude units marked deprecated: true. Default: true.",
          },
          as_of: {
            type: "string",
            description: "ISO 8601 date (YYYY-MM-DD). Return only units active on this date (§15.13). Default: today.",
          },
          include_all_temporal: {
            type: "boolean",
            description: "When true, bypass temporal filtering and return all units regardless of validity window (§15.13). Mutually exclusive with as_of.",
          },
          attestation: {
            type: "string",
            description: "Agent attestation credential (§3.2). When presented, restricted units are not marked requires_attestation. The bridge checks presence only; it does not verify.",
          },
        },
        required: ["query"],
      },
    },
    {
      name: "get_unit",
      description:
        "Fetch the content of a specific knowledge unit by its id.",
      inputSchema: {
        type: "object" as const,
        properties: {
          unit_id: {
            type: "string",
            description: "The unit id from search_knowledge results",
          },
          attestation: {
            type: "string",
            description: "Agent attestation credential (§3.2). Required to fetch access: restricted units when the manifest sets trust.agent_requirements.require_attestation. The bridge checks it is presented; it does not verify it.",
          },
        },
        required: ["unit_id"],
      },
    },
    {
      name: "get_command_syntax",
      description:
        "Get syntax guidance for a CLI command from kcp-commands manifests.",
      inputSchema: {
        type: "object" as const,
        properties: {
          command: {
            type: "string",
            description:
              "Command name e.g. 'git commit', 'mvn', 'docker'",
          },
        },
        required: ["command"],
      },
    },
    {
      name: "list_manifests",
      description:
        "List the sub-manifests declared in this knowledge.yaml federation block.",
      inputSchema: {
        type: "object" as const,
        properties: {
          as_of: {
            type: "string",
            description:
              "ISO 8601 date (YYYY-MM-DD) to evaluate temporally_active against (§3.6). Default: today (UTC).",
          },
        },
        required: [],
      },
    },
    {
      name: "resolve_grant_ceiling",
      description:
        "Resolve this manifest's effective authority ceiling (§3.13, RFC-0025): the MINIMUM " +
        "authority_level across all grant_ceiling sources on the declared authority_level_scale, " +
        "plus the source id(s) that bind it. Optionally supply an action (read | summarize | " +
        "modify | share_externally | execute) and optionally a unit_id to also return that unit's " +
        "declared permission capped by the effective level (the stricter of the two, never widened).",
      inputSchema: {
        type: "object" as const,
        properties: {
          action: {
            type: "string",
            description:
              "Action to cap: read | summarize | modify | share_externally | execute. When given, the response includes the declared and capped permission.",
          },
          unit_id: {
            type: "string",
            description:
              "Unit id whose declared authority permission the action is capped against. Defaults to the manifest-root authority when omitted.",
          },
        },
        required: [],
      },
    },
  ];

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolDefinitions,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    switch (name) {
      case "search_knowledge": {
        const query = String(args?.["query"] ?? "");
        const audienceFilter = args?.["audience"] as string | undefined;
        const scopeFilter = args?.["scope"] as string | undefined;
        const sensitivityMax = args?.["sensitivity_max"] as string | undefined;
        const excludeDeprecated = args?.["exclude_deprecated"] !== false; // default true
        const asOf = args?.["as_of"] as string | undefined;
        const includeAllTemporal = args?.["include_all_temporal"] === true;

        // §15.13: as_of and include_all_temporal are mutually exclusive
        if (asOf && includeAllTemporal) {
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ error: "temporal_query_conflict", message: "as_of and include_all_temporal are mutually exclusive" }) }],
            isError: true,
          };
        }
        // F3: reject an unparseable as_of rather than feeding it to lexicographic comparison.
        if (asOf !== undefined && !isValidAsOf(asOf)) {
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ error: "invalid_as_of", message: `as_of must be an ISO-8601 date (YYYY-MM-DD); got ${JSON.stringify(asOf)}` }) }],
            isError: true,
          };
        }
        const temporalDate = asOf ?? effectiveToday();

        if (!query.trim()) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Please provide a search query.",
              },
            ],
          };
        }

        const terms = query.trim().split(/\s+/);
        const results: SearchResult[] = [];

        for (const ctx of unitContextMap.values()) {
          const unit = ctx.unit;

          // §3.6 / C18: manifest-level (federation source) temporal filter, applied before
          // scoring and before unit-level temporal. A source outside its validity window is
          // skipped entirely — none of its units are scored or returned. Bypassed by
          // include_all_temporal, consistent with the unit-level semantics below.
          if (!includeAllTemporal && !isSourceServable(ctx.sourceTemporal, temporalDate, refTemporalById)) {
            continue;
          }

          // Apply filters
          if (
            audienceFilter &&
            !unit.audience.includes(audienceFilter)
          ) {
            continue;
          }
          if (scopeFilter && unit.scope !== scopeFilter) continue;
          if (excludeDeprecated && unit.deprecated === true) continue;
          if (sensitivityMax !== undefined) {
            const maxLevel = SENSITIVITY_ORDER[sensitivityMax] ?? 99;
            const unitLevel = SENSITIVITY_ORDER[unit.sensitivity ?? "public"] ?? 0;
            if (unitLevel > maxLevel) continue;
          }

          const scored = scoreUnit(unit, terms, projectSlug);
          if (scored.score > 0) {
            results.push(scored);
          }
        }

        // §15.12 / §15.13 temporal filter: applied after scoring, before not_for filter
        const temporalFiltered = includeAllTemporal
          ? results
          : results.filter((r) => {
              const uctx = unitContextMap.get(r.id);
              return uctx ? isTemporallyIncluded(uctx.unit.temporal, temporalDate) : true;
            });

        // §15.11 not_for filter: strict exclusion, soft demotion (score → not_for → top-N per §15.12)
        const finalResults: SearchResult[] = [];
        for (const r of temporalFiltered) {
          const uctx = unitContextMap.get(r.id);
          const matched = uctx ? matchNotFor(uctx.unit, terms) : null;
          if (!matched) { finalResults.push(r); continue; }
          if (uctx!.unit.not_for_strict) continue;
          finalResults.push({ ...r, score: Math.max(1, Math.floor(r.score / 2)), caution: `not_for match: '${matched}'` });
        }

        // F5: when include_all_temporal bypasses the filter, stamp every result with a caution
        // so a bypassed (potentially expired/out-of-window) result is observable, not silent.
        const cautioned = includeAllTemporal
          ? finalResults.map((r) => ({
              ...r,
              caution: r.caution
                ? `${r.caution}; temporal filtering bypassed`
                : "temporal filtering bypassed (include_all_temporal)",
            }))
          : finalResults;

        if (cautioned.length === 0) {
          const ids = [...unitContextMap.keys()].join(", ");
          return {
            content: [
              {
                type: "text" as const,
                text: `No units matched query "${query}". Available units: ${ids}`,
              },
            ],
          };
        }

        // C20: mark restricted units that need attestation, so an agent knows to attest before
        // fetching their content via get_unit. The marker is dropped if attestation was presented.
        const attested = attestationPresented(args as Record<string, unknown> | undefined);
        const marked = cautioned.map((r) => {
          const uctx = unitContextMap.get(r.id);
          if (!attested && uctx && unitNeedsAttestation(uctx.unit)) {
            return { ...r, requires_attestation: true };
          }
          return r;
        });

        // Sort by score descending, take top 5
        marked.sort((a, b) => b.score - a.score);
        const top5 = marked.slice(0, 5);

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(top5, null, 2),
            },
          ],
        };
      }

      case "get_unit": {
        // Exact match, no trimming (parity with the Python + Java bridges); an id/alias can
        // never legitimately carry surrounding whitespace (§4.2 char rules).
        const requestedId = String(args?.["unit_id"] ?? "");
        // §4.2a (v0.26): resolve a declared alias to its canonical unit. The canonical id
        // takes precedence; matchedAlias is set only when the lookup came in via an alias. An
        // empty unit_id never resolves — guard before the alias lookup so a malformed
        // empty-string alias can't match.
        let ctx = requestedId ? unitContextMap.get(requestedId) : undefined;
        let matchedAlias: string | undefined;
        let unitId = requestedId;
        if (!ctx && requestedId) {
          const canonical = aliasToId.get(requestedId);
          if (canonical) {
            ctx = unitContextMap.get(canonical);
            matchedAlias = requestedId;
            unitId = canonical;
          }
        }

        if (!ctx) {
          const ids = [...unitContextMap.keys()].join(", ");
          return {
            content: [
              {
                type: "text" as const,
                text: `Unit not found: "${requestedId}". Available units: ${ids}`,
              },
            ],
            isError: true,
          };
        }
        // C18: refuse to serve a temporally-excluded unit by id, matching search/read_resource
        // (issue #98 F1). The default effective date is today (UTC); historical access is via
        // search_knowledge's as_of, not a bare get_unit.
        const todayGu = effectiveToday();
        if (!isUnitServable(ctx, todayGu)) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: "temporally_unavailable",
                  message: `Unit '${unitId}' is outside its temporal validity window as of ${todayGu}`,
                }),
              },
            ],
            isError: true,
          };
        }
        // C20: refuse restricted-unit content unless the client presented an attestation
        // (the declared credential). The bridge does not verify it — never calls attestation_url.
        if (unitNeedsAttestation(ctx.unit) && !attestationPresented(args)) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({
                  error: "attestation_required",
                  message: `Unit '${unitId}' is access: restricted and this manifest requires attestation (§3.2). Re-call get_unit with an 'attestation' argument.`,
                  agent_requirements: attestationRequirementData(),
                }),
              },
            ],
            isError: true,
          };
        }

        const uri = buildUnitUri(projectSlug, unitId);
        const unitContent = readUnitContent(ctx.manifestDir, ctx.unit, uri);

        // §4.2a (v0.26): when the lookup resolved through an alias, lead with a metadata block
        // surfacing both the matched alias and the canonical id (L2). Direct id lookups are
        // unchanged — the content is the sole item, as before.
        const aliasNote = matchedAlias !== undefined
          ? [{ type: "text" as const, text: JSON.stringify({ matched_alias: matchedAlias, canonical_id: unitId }) }]
          : [];

        if (unitContent.type === "text") {
          return {
            content: [
              ...aliasNote,
              {
                type: "text" as const,
                text: unitContent.text,
              },
            ],
          };
        } else {
          return {
            content: [
              ...aliasNote,
              {
                type: "text" as const,
                text: `[Binary content: ${unitContent.mimeType}, base64 length: ${unitContent.blob.length}]`,
              },
            ],
          };
        }
      }

      case "list_manifests": {
        // F9: temporally_active reflects as_of (else today, UTC), so it can't contradict a
        // search_knowledge call made with the same historical as_of. F4: supersession-aware.
        const lmAsOf = args?.["as_of"] as string | undefined;
        if (lmAsOf !== undefined && !isValidAsOf(lmAsOf)) {
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ error: "invalid_as_of", message: `as_of must be an ISO-8601 date (YYYY-MM-DD); got ${JSON.stringify(lmAsOf)}` }) }],
            isError: true,
          };
        }
        const lmDate = lmAsOf ?? effectiveToday();
        const manifestsList = manifest.manifests.map((m) => ({
          id: m.id,
          url: m.url,
          label: m.label ?? null,
          relationship: m.relationship ?? null,
          has_local_mirror: !!m.local_mirror,
          update_frequency: m.update_frequency ?? null,
          version_pin: m.version_pin ?? null,
          version_policy: m.version_policy ?? null,
          temporal: m.temporal ?? null,
          temporally_active: isSourceServable(m.temporal, lmDate, refTemporalById),
        }));
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(manifestsList, null, 2),
            },
          ],
        };
      }

      case "get_command_syntax": {
        if (!commandManifests) {
          return {
            content: [
              {
                type: "text" as const,
                text: "No command manifests loaded \u2014 start kcp-mcp with --commands-dir",
              },
            ],
            isError: true,
          };
        }

        const cmdQuery = String(args?.["command"] ?? "");
        const found = lookupCommand(commandManifests, cmdQuery);

        if (!found) {
          // Collect unique base command names
          const commands = new Set<string>();
          for (const m of commandManifests.values()) {
            commands.add(m.command);
          }
          const available = [...commands].sort().join(", ");
          return {
            content: [
              {
                type: "text" as const,
                text: `Unknown command: "${cmdQuery}". Available commands: ${available}`,
              },
            ],
            isError: true,
          };
        }

        return {
          content: [
            {
              type: "text" as const,
              text: formatSyntaxBlock(found),
            },
          ],
        };
      }

      case "resolve_grant_ceiling": {
        // §3.13 (RFC-0025): wire the pure computeGrantCeiling / applyAuthorityCap
        // functions to the loaded manifest. The MIN across grant_ceiling sources on
        // the declared scale is the effective ceiling; naming the binding source(s)
        // gives the audit trail. Fail-closed: a source that resolves outside the
        // scale, or an entity with no declared ceiling, is non-binding (absence is
        // not a grant) — that is enforced inside computeGrantCeiling, not here.
        const { effectiveLevel, bindingSourceIds } = computeGrantCeiling(manifest);
        const response: Record<string, unknown> = {
          effective_level: effectiveLevel ?? null,
          binding_source_ids: bindingSourceIds,
          authority_level_scale: manifest.authority_level_scale ?? [],
        };

        const action = args?.["action"] as string | undefined;
        if (action !== undefined) {
          const unitId = args?.["unit_id"] as string | undefined;
          const source =
            unitId !== undefined
              ? manifest.units.find((u) => u.id === unitId)?.authority
              : manifest.authority;
          if (unitId !== undefined && !manifest.units.some((u) => u.id === unitId)) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify({ error: "unknown_unit", message: `No unit with id '${unitId}'` }),
                },
              ],
              isError: true,
            };
          }
          const declared = source?.[action];
          response["action"] = action;
          response["unit_id"] = unitId ?? null;
          response["declared"] = declared ?? null;
          response["capped"] = applyAuthorityCap(declared, action, effectiveLevel) ?? null;
        }

        return {
          content: [
            { type: "text" as const, text: JSON.stringify(response, null, 2) },
          ],
        };
      }

      default:
        return {
          content: [
            {
              type: "text" as const,
              text: `Unknown tool: "${name}"`,
            },
          ],
          isError: true,
        };
    }
  });

  // ── Prompt definitions ─────────────────────────────────────────────────────

  const promptDefinitions = [
    {
      name: "sdd-review",
      description:
        "Review code or architecture using SDD (Skill-Driven Development) methodology",
      arguments: [
        {
          name: "focus",
          description:
            "Focus area: architecture | quality | security | performance",
          required: false,
        },
      ],
    },
    {
      name: "kcp-explore",
      description: "Explore available knowledge units for a topic",
      arguments: [
        {
          name: "topic",
          description:
            "Topic to explore e.g. 'authentication', 'deployment'",
          required: true,
        },
      ],
    },
  ];

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: promptDefinitions,
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    switch (name) {
      case "sdd-review": {
        const focus = (args?.["focus"] as string) || "architecture";

        const focusGuidance: Record<string, string> = {
          architecture: [
            "1. **Intent Clarity**: Does each component have a single, clearly stated purpose?",
            "2. **Component Boundaries**: Are module boundaries clean? Can you describe each module's responsibility in one sentence?",
            "3. **Dependency Direction**: Do dependencies flow from concrete to abstract? Are there circular dependencies?",
            "4. **Knowledge Documentation**: Is there a knowledge.yaml or equivalent that maps the architecture for AI assistants?",
            "5. **Skill Decomposition**: Could an AI agent understand and modify each component independently?",
          ].join("\n"),
          quality: [
            "1. **Test Coverage**: Are critical paths covered? Do tests verify intent, not implementation details?",
            "2. **Error Handling**: Are errors handled at the right level? Do error messages help diagnosis?",
            "3. **Naming**: Do names reflect domain concepts? Would a new developer understand the code from names alone?",
            "4. **Code Duplication**: Are there repeated patterns that should be extracted into shared utilities?",
            "5. **Documentation Freshness**: Does the documentation match the current implementation?",
          ].join("\n"),
          security: [
            "1. **Input Validation**: Are all external inputs validated before use?",
            "2. **Authentication & Authorization**: Are auth boundaries clearly defined and enforced?",
            "3. **Secret Management**: Are secrets externalized? No hardcoded credentials?",
            "4. **Dependency Security**: Are dependencies up to date? Any known CVEs?",
            "5. **Path Traversal**: Are file paths validated against traversal attacks?",
          ].join("\n"),
          performance: [
            "1. **Hot Paths**: Are the most-called code paths optimized? Are there unnecessary allocations?",
            "2. **Caching**: Are expensive computations cached appropriately? Is cache invalidation correct?",
            "3. **I/O Patterns**: Are I/O operations batched where possible? Any N+1 query patterns?",
            "4. **Concurrency**: Are concurrent operations safe? Are there potential deadlocks or race conditions?",
            "5. **Resource Cleanup**: Are resources (connections, file handles, timers) properly cleaned up?",
          ].join("\n"),
        };

        const criteria =
          focusGuidance[focus] ?? focusGuidance["architecture"];

        return {
          messages: [
            {
              role: "user" as const,
              content: {
                type: "text" as const,
                text: [
                  `## SDD Review: ${focus}`,
                  "",
                  "You are reviewing code using the Skill-Driven Development (SDD) methodology.",
                  "SDD emphasizes clear intent, modular components that AI agents can understand,",
                  "and structured knowledge documentation.",
                  "",
                  `### Review Criteria (${focus}):`,
                  "",
                  criteria,
                  "",
                  "### Instructions",
                  "",
                  "Review the code or architecture against these criteria. For each item:",
                  "- State whether it passes, needs improvement, or fails",
                  "- Provide specific examples from the code",
                  "- Suggest concrete improvements where needed",
                  "",
                  "Start by examining the project structure, then drill into the focus area.",
                  "Use `search_knowledge` to find relevant project knowledge units first.",
                ].join("\n"),
              },
            },
          ],
        };
      }

      case "kcp-explore": {
        const topic = String(args?.["topic"] ?? "");

        return {
          messages: [
            {
              role: "user" as const,
              content: {
                type: "text" as const,
                text: [
                  `## Explore Knowledge: ${topic}`,
                  "",
                  `Find and present all knowledge units related to "${topic}".`,
                  "",
                  "### Steps",
                  "",
                  `1. Call the \`search_knowledge\` tool with query: "${topic}"`,
                  "2. For each result, summarize:",
                  "   - **Unit ID** and relevance score",
                  "   - **Intent**: what this unit teaches",
                  "   - **Path**: where to find it",
                  "   - **Audience**: who it is written for",
                  "3. Suggest a reading order based on dependencies (check depends_on fields)",
                  "4. Highlight which units are most relevant to the topic",
                  "",
                  "Present the results as a navigable knowledge map that helps the user",
                  "understand what information is available and where to start.",
                ].join("\n"),
              },
            },
          ],
        };
      }

      default:
        throw new Error(`Unknown prompt: "${name}"`);
    }
  });

  return { server, manifest, projectSlug, totalUnits };
}
