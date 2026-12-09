# KCP Conformance Test Suite

Shared fixtures and expected outcomes for verifying that KCP implementations produce
consistent results across languages, at three different layers:

- **Parsing/validation** (`fixtures/level1`, `level2`, `level3`, `edge-cases`, ...): do
  the three parsers agree on whether a given manifest is valid?
- **Serving** (`fixtures/serving`): do the three MCP bridges — and the standalone CLI,
  a separate published artifact with its own independent verification logic — agree on
  what they will actually hand to a connected agent? This layer exists because the two
  questions are NOT the same — see "Why a separate `serving/` layer" below.
- **Signature algorithm registry and vectors** (`registry/`, `vectors/signature/`,
  `vectors/envelope/`): the closed, machine-readable list of signature algorithms a
  conforming verifier may accept (RFC-0032 §4, now with the second row RFC-0033 §3.1
  registers), and function-level ground truth for the per-language
  signature-verification and envelope-parsing unit tests that consume it. See
  "Signature algorithm registry and vectors (RFC-0032)" below.

## Structure

```
conformance/
  fixtures/
    level1/    — minimum viable: id, path, intent, scope, audience
    level2/    — adds depends_on, validated, hints, auth_scope
    level3/    — adds trust, auth.methods, compliance, delegation
    edge-cases/ — unicode IDs, empty units, path traversal, unknown versions
    serving/   — RFC-0018/0019 signature + content_hash + NEVER_LOAD_KINDS gating
                 at the bridges' actual read_resource/get_unit serving path, plus
                 RFC-0032 algorithm-registry closure (signature envelopes naming an
                 unregistered algorithm)
  registry/
    signature-algorithms.json — the KCP Signature Algorithm Registry (RFC-0032 §4):
                 the complete, closed list of `algorithm` names a conforming verifier
                 may accept in a <manifest>.sig envelope. Two rows: EdDSA and, since
                 RFC-0033 PR B2, ML-DSA-65-Ed25519.
  vectors/
    signature/  — function-level signature-verification vectors (valid/invalid
                 message+key+signature triples), consumed by a unit test in each
                 implementation (wired up for both rows as of RFC-0033 PRs B2–B9)
    envelope/   — function-level envelope-parsing vectors (raw, base64-encoded
                 <manifest>.sig byte sequences, valid/malformed), one per RFC-0032
                 §3.3/§6.2 strictness rule
  runners/
    java/      — standalone Java runner using KcpParser + KcpValidator;
                 serving conformance lives as a JUnit test instead (see below)
    python/    — Python script using kcp.parser + kcp.validator, and a second
                 script for serving conformance
    typescript/ — TypeScript script using bridge parser + validator, and a second
                 script for serving conformance
    cli/       — serving conformance only, for the standalone `kcp render` CLI
                 (`@cantara.no/kcp`) — a separate published artifact from the
                 typescript/ bridge above, with its own independent verification
```

## Fixture format

Each fixture is a pair of files:

- `<name>.yaml` — the KCP manifest to parse and validate
- `<name>.expected.json` — the expected outcome

### Expected JSON shape

```json
{
  "valid": true,
  "errors": [],
  "warnings": ["optional warning text"],
  "unit_count": 2,
  "relationship_count": 1
}
```

For fixtures that should fail at parse time (before validation):

```json
{
  "parse_error": true,
  "errors": ["description of expected error"]
}
```

### Comparison rules

Runners do NOT compare exact error/warning text (implementations phrase messages differently). Instead:

| Field | Rule |
|-------|------|
| `valid` | Exact boolean match |
| `errors` | If `valid` is `false`, actual errors must be non-empty (at least one error) |
| `warnings` | If present and non-empty in expected, actual warnings must be non-empty |
| `parse_error` | If `true`, parsing must throw/raise an exception |
| `unit_count` | Exact integer match |
| `relationship_count` | Exact integer match |

The `_note` field in expected JSON is informational only and ignored by runners.

## Conformance levels

| Level | Fields covered | Description |
|-------|---------------|-------------|
| Level 1 | id, path, intent, scope, audience, kind, format, triggers | Core manifest structure |
| Level 2 | depends_on, validated, hints, auth_scope, sensitivity | Inter-unit references and metadata |
| Level 3 | trust, auth.methods, delegation, compliance | Security, governance, and regulatory |

An implementation may claim **Level N conformance** if it passes all fixtures in levels 1 through N.

## Running the tests

### Java

```bash
cd /path/to/knowledge-context-protocol
cd parsers/java && mvn install -q && cd ../..
javac -cp parsers/java/target/classes \
  conformance/runners/java/ConformanceRunner.java \
  -d conformance/runners/java/
java -cp conformance/runners/java:parsers/java/target/classes:parsers/java/target/dependency/* \
  no.cantara.kcp.conformance.ConformanceRunner conformance/fixtures
```

### Python

```bash
cd /path/to/knowledge-context-protocol
pip install -e parsers/python
python conformance/runners/python/conformance_runner.py conformance/fixtures
```

### TypeScript

```bash
cd /path/to/knowledge-context-protocol
cd bridge/typescript && npm install && npm run build && cd ../..
npx tsx conformance/runners/typescript/conformance_runner.ts conformance/fixtures
```

## Adding new fixtures

1. Create a `<name>.yaml` file in the appropriate level directory
2. Create a matching `<name>.expected.json` with the expected outcome
3. Run all three runners to verify cross-language consistency
4. Commit both files together

## Known cross-implementation differences

Some edge cases have documented differences between implementations:

- **Empty units**: Java/Python treat as error; TypeScript treats as warning
- **Missing audience**: TypeScript requires non-empty audience; Java/Python do not
- **Duplicate IDs**: TypeScript treats as error; Java/Python treat as warning

These are tracked with `_note` fields in the expected JSON and the runners handle them gracefully.

## Serving conformance (`fixtures/serving/`)

### Why a separate `serving/` layer

The level1-3/edge-cases suite above calls each language's bare `parse()`/`validate()`
functions directly — it never reaches the actual MCP server, `read_resource`, or
`get_unit` code path. That's a real limitation, discovered the hard way (2026-12-02):
it already has `level2/valid-content-hash.yaml` and
`level2/invalid-content-hash-algorithm.yaml` fixtures, but those only check that a
`content_hash` field is *declared* correctly (right algorithm name, right shape) — not
that the file on disk actually matches it. That's a schema-level check, not the
serve-time, byte-level check RFC-0019 S3.3 actually requires. A bridge could pass
every fixture in this suite at 100% forever while still handing a tampered skill's raw
bytes straight to an agent, because the serving path is a different chokepoint this
suite was never extended to reach. `fixtures/serving/` closes that specific blind spot.

### Fixture format

Each scenario is a directory under `fixtures/serving/<scenario-name>/` containing:

- `knowledge.yaml` — the manifest (optionally `knowledge.yaml.sig` if signed, and
  `trusted-keys.yaml` if the signing key should be treated as trusted)
- one or more content files referenced by the manifest's units
- `expected.json`:

  ```json
  {
    "server_startup": "ok",
    "reads": { "<unit_id>": "served" }
  }
  ```

  `server_startup` is `"refused"` when a conformant bridge must refuse to start at all
  (RFC-0018 S4.2 — an invalid manifest signature). `reads` is only checked when
  `server_startup` is `"ok"`; a bridge that correctly refuses at startup has nothing
  left to read. Each entry in `reads` is `"served"` or `"refused"`.

  **Optional fields added by RFC-0032 (PR A2 — schema only, no runner reads them
  yet):**

  ```json
  {
    "server_startup": "ok",
    "signature_tier": "trusted",
    "reads": { "<unit_id>": "served" },
    "requires": ["signature:ML-DSA-65-Ed25519"],
    "if_unsupported": { "server_startup": "refused", "reads": {} }
  }
  ```

  - `signature_tier` (optional, `"trusted" | "known" | "unsigned"`) — the manifest's
    verified trust tier (RFC-0018 §4 / RFC-0032 §5.4), distinct from `server_startup`.
    A bridge only refuses to start on tier `failed`; `trusted`, `known` and `unsigned`
    all serve, so `server_startup: "ok"` alone can't distinguish a signature that
    verified-but-wasn't-allowlisted (`known`) from one that did (`trusted`). Needed to
    test RFC-0032 C24 (allowlist binding on `key_id` + `algorithm` + `public_key`
    together, not `key_id` + `public_key` alone) — no runner exposes this at its real
    entry point yet, so no fixture in this PR sets it; it lands with the per-language
    PRs that add the observation point, alongside the fixtures that need it (e.g. an
    allowlist entry whose `algorithm` doesn't match the signature's).
  - `requires` (optional, array of strings, e.g. `"signature:<algorithm-name>"`) —
    capabilities a runner must have to be held to the main expectation at all. A
    runner that lacks a required capability must produce `if_unsupported`'s outcome
    instead of failing. Lets a fixture for an algorithm only some runners implement
    land before every runner implements it (RFC-0032 §4.6) — not used by any fixture
    in this PR, since Track A registers only `EdDSA`, which every gated runner already
    implements unconditionally.
  - `if_unsupported` (optional, same shape as the top level minus `requires`) — the
    expected outcome for a runner that declares it lacks a capability named in
    `requires`. May differ from the main expectation only in `server_startup` and
    `signature_tier`, never in `reads` (a fixture whose `reads` would differ between a
    supporting and a non-supporting runner tests two different things and should be
    two fixtures).
  - `if_unsupported_runner_family` (optional, `"cli" | "bridge"`, added 2026-12-09) —
    which runner family `if_unsupported` describes; absent means every family (the
    original, still-default meaning). A capability gap can have two different correct
    answers: the CLI's own pin/origin logic (§6.5) is CLI-only, so an unsupporting
    runtime can make the CLI refuse while every bridge — no pin concept, so it falls
    back to an independently-valid top-level candidate instead — still succeeds, or vice
    versa. One shared `if_unsupported` block can't hold both answers, so a runner
    outside the named family ignores `if_unsupported` entirely and is held to the main
    expectation instead, regardless of its own capability support. See
    `ml-dsa-65-ed25519-dual-signed-trusted/expected.json`'s `_note` below for the fixture
    that needed this and why; all seven `requires`/`if_unsupported` consumers (the CLI's
    and TypeScript bridge's standalone runner and test file, the Python bridge's
    standalone runner and test file, and Java's `ServingConformanceTest`) read it.

  All three fields are optional and absent from every fixture already committed
  before this PR and from every fixture this PR adds; omitting them means exactly
  what an absent field always meant here — this PR changes the schema, not any
  runner's behaviour or any existing fixture's meaning.

### Running the tests

Each bridge's own test command now runs this suite as part of its normal run (see
the four bullets under "Status" below) — `npm test` (TypeScript, and separately
`cli/`), `mvn test` (Java), `pytest tests/` (Python, after
`pip install -e bridge/python[test]`).

TypeScript (both the bridge and the CLI) and Python also expose their serving
internals as importable functions, so each additionally has a standalone script,
same shape as the parser/validator runners — useful for a quick manual check
without the rest of that language's suite:

```bash
# TypeScript bridge (after building bridge/typescript, see above)
npx tsx conformance/runners/typescript/serving_conformance_runner.ts conformance/fixtures/serving

# Standalone CLI (after installing cli/'s dependencies, `npm ci` in cli/)
npx tsx conformance/runners/cli/serving_conformance_runner.ts conformance/fixtures/serving

# Python (after installing bridge/python's dependencies, including cryptography)
python conformance/runners/python/serving_conformance_runner.py conformance/fixtures/serving
```

Java's `KcpServer`/`KcpContent`/`ResourceSet` are intentionally package-private (tests
invoke handlers directly without a transport — see `KcpAttestationGatingTest`), so there
is no public entrypoint for a standalone runner to call; `ServingConformanceTest` (run
via `mvn test` above, or singled out with `mvn -q -Dtest=ServingConformanceTest test`)
is Java's only way to run this suite.

**The CLI's `reads` mapping is not the same comparison as the three bridges.** The CLI
(`cli/src/render.ts`) doesn't serve raw bytes on request the way the bridges do — it
emits a derived, trust-tiered document. Its `runner`/test file derive `served`/`refused`
from `render()`'s `invocation`/`content_verified` per-unit output fields (the same two
primitives — NEVER_LOAD_KINDS gating and content_hash verification — the bridges check),
deliberately NOT from `load_eligible`, which additionally requires trust tier `trusted`
(RFC-0018's *standing-context eligibility*, a stricter and different question from "would
a read request be refused"). See the header comment in
`conformance/runners/cli/serving_conformance_runner.ts` for the full rationale.

### Status as of 2026-12-08 (corrected; see note below)

| Implementation | Result |
|---|---|
| TypeScript bridge | 5/5 (`server_startup` + the four `reads`-mapped scenarios) — signature + content_hash + NEVER_LOAD_KINDS wired into `content.ts`/`server.ts`, exercised through the real `createKcpServer` entry point by `serving-conformance.test.ts` (added 2026-12-08, PR G2 — see note below) |
| Java bridge | 4/4 — same checks ported to `KcpIntegrity.java`, wired into `KcpServer.buildResources`/the resource-read handler |
| Python bridge | 4/4 — same checks ported to `kcp_mcp/integrity.py`, wired into `create_server`/`read_resource_content` |
| CLI (`@cantara.no/kcp`) | 5/5 (`server_startup` + the four `reads`-mapped scenarios) — `render.ts`'s own independent signature check, added 2026-12-08 after it was found to have the exact wrong-algorithm-signature gap the TS bridge's v0.32.6 fix never touched (bridge and CLI are separate published artifacts, not wired to each other) |

All four implementations run this suite as part of their normal test command — not a
separate opt-in report:

- TypeScript bridge: `serving-conformance.test.ts` (vitest, `npm test` in `bridge/typescript/`) — drives the real `createKcpServer` (for `server_startup`) and `readUnitContent` (for `reads`) entry points, not `verifyManifestSignature` in isolation
- Java: `ServingConformanceTest` — picked up by Maven's default `**/*Test.java`
  discovery (`mvn test`)
- Python: `test_integrity.py` + `test_serving_conformance.py` (pytest, `pytest tests/`)
- CLI: `serving-conformance.test.ts` (vitest, `npm test` in `cli/`)

None of these were wired into CI as a gate until each implementation's checks actually
existed — before that it would have blocked every PR on a pre-existing, out-of-scope
gap (this is exactly what happened when `ServingConformanceTest` landed ahead of the
Java port and failed CI on the Java gap it correctly found).

The standalone `serving_conformance_runner.ts`/`.py` scripts, the Java test class, and
the CLI's and TypeScript bridge's test files all read the identical shared fixtures in
`fixtures/serving/` — the scripts remain useful for a quick manual check or for an
implementation that hasn't closed its gap yet, but the pytest/JUnit/vitest test files
are now each implementation's actual regression gate.

**Correction, 2026-12-08 (PQC design review, PR G2).** This section previously claimed
the TypeScript bridge ran this suite via `integrity.test.ts` + `server.test.ts`. That
was false: `integrity.test.ts` reads its own private fixture directory
(`bridge/typescript/tests/fixtures/integrity`), not `conformance/fixtures/serving/`;
`server.test.ts` never mentions the shared directory either; and the standalone
`serving_conformance_runner.ts` script existed but was never run by any workflow or
test command. `bridge/typescript/tests/serving-conformance.test.ts` is the real gate,
added in PR G2. Writing it surfaced a genuine cross-implementation divergence: driven
through its real startup path, the TypeScript bridge refused to **start at all** on the
`content-hash-mismatch` fixture — `createKcpServer` ran the shared manifest validator
with its disk content_hash recompute check active, and a stale hash is a fatal
validation error there — while Python's `create_server`, Java's
`KcpServer.buildResources`, and the CLI's `renderManifest` all start normally and
refuse only the one read whose `content_hash` doesn't match (exactly what this
fixture's `expected.json` has encoded for a while: `server_startup: "ok"`,
`reads.hashed-doc: "refused"`).

**This is not a settled "the TypeScript bridge was simply buggy" fact — it is a
security-relevant policy choice the design doc explicitly flagged as a decision it
could not make alone** (`.claude/pqc-design/design-v1.md` §12, open question 14,
still marked unresolved as of this correction). Before this PR, a stale content_hash
made the TS bridge refuse to start at all (fail-closed: total outage, nothing served).
This PR changes that to match Python/Java's more permissive behaviour: the server now
starts normally and silently serves everything except the one affected unit. The
competing direction — tightening Python and Java to match the TS bridge's prior
fail-closed-at-startup behaviour instead — was not ruled out on technical grounds; it
is the documented alternative in Q14. Which direction is right is for whoever owns
this repo's design decisions to decide and record in Q14, not for a test-fixing PR to
decide by implication. Until that's recorded, treat the "TS bridge is the outlier"
framing as this PR's working hypothesis, not as established fact, and do not merge
this PR on the strength of its test results alone.

Implemented (pending that sign-off) by having `createKcpServer` pass
`checkContentHashAgainstDisk: false` to the shared `validate()`
(`shared/src/validator.ts`) — the per-read gate in `content.ts`'s `readUnitContent`
already enforced this correctly (RFC-0019 §3.3) and is unaffected; only the
startup-time, whole-manifest check changes. `kcp validate` and `kcp sign`, which rely
on that same disk recompute to catch a stale hash *before* signing, are unaffected —
they still call `validate()` with the default (`true`).

### New fixture category, 2026-12-08 (PQC design review, PR A2): `unregistered-algorithm-*`

RFC-0032 §4.1 makes the signature algorithm registry closed: an `algorithm` string
that is not a row in `registry/signature-algorithms.json` MUST be rejected. Six
fixtures pin this today, with **no code change** — every one of the four runners
already refuses on the `algorithm` string, by a cruder ad hoc check (`=== "EdDSA"` /
`!= "EdDSA"` / `.equals("EdDSA")`), before RFC-0032's own named parse rules exist in
any implementation:

- `unregistered-algorithm-made-up-name` — a fictitious name (`FOOBAR`)
- `unregistered-algorithm-lowercase` — `eddsa` (registry comparison is case-sensitive)
- `unregistered-algorithm-missing` — the `algorithm` member is absent entirely
- `unregistered-algorithm-null` — `algorithm: null`
- `unregistered-algorithm-number` — `algorithm` is a JSON number, not a string
- `unregistered-algorithm-test-row` — `algorithm: "X-KCP-TEST"`, the synthetic row
  name used only in the dispatch unit-test vectors
  (`vectors/signature/dispatch-synthetic-row.json`); this fixture is the serving-level
  proof that the synthetic row is not reachable in any production binary

Each was verified, before being committed, to already pass on all four gated runners
(TypeScript bridge, CLI, Python, Java) exactly as they exist on `main` — see each
fixture's own `expected.json` `_note` for the specific reasoning. Per RFC-0032 §10,
closing the gap between "refused by a cruder check" and "refused by RFC-0032's own
parse rules" (strict JSON parsing, exact-length checks from the registry row, etc.) is
per-language work for PRs A3–A5, not this one.

Two fixtures from the PQC design review's planned list are deliberately **not**
included here; see "What this PR does not do" below.

### New fixture categories, 2026-12-08 (PR A6 — "parity lock", the final Track A
fixtures PR)

PRs A3–A5 ported RFC-0032's strict envelope, algorithm registry, allowlist binding
and `additional_signatures` into the TypeScript bridge, the Python bridge and the Java
bridge respectively (the CLI, `cli/src/render.ts`, already shared `shared/src/
signature.ts` with the TypeScript bridge from PR A3 on). This PR adds no new
production logic to any of the four; it adds eleven fixtures that lock that ported
behaviour down across all four gated runners at once, closing the three gaps PR A2
explicitly deferred to "per-language work" or to this PR by name:

- **`malformed-envelope-*` (seven fixtures)** — serving-level confirmations of
  RFC-0032 §3.3's strict-parsing rules, one representative fixture per rule family
  (duplicate JSON member, a bare JSON `null` value, a leading byte-order mark, an
  embedded newline in base64, the URL-safe base64 alphabet, YAML-only syntax, an
  absent `key_id`). Each reuses `fixtures/serving/clean-signed/knowledge.yaml`
  unchanged, with `knowledge.yaml.sig` replaced by the exact, already-verified byte
  content of the matching vector in `conformance/vectors/envelope/strict-parsing.json`
  (decoded from that vector's `sig_file_base64`, not retyped) — these are the
  serving-level counterpart PR A2's own text named as still missing: "No
  implementation's unit tests consume this file yet; wiring it up is per-language work
  for PRs A3–A5" covered the *function-level* vectors reaching each language's own
  parser unit tests; it never covered these bytes reaching a real bridge's *startup*
  path through disk, which these fixtures exercise. Expected outcome for all seven:
  `server_startup: "refused"`.
- **`allowlist-algorithm-mismatch`** — RFC-0032 §5.3's allowlist-binding rule
  (`key_id` + `algorithm` + `public_key` as one join, not `key_id` [+`public_key`]
  alone): an allowlist entry with the signature's real `key_id` and `public_key` but
  a different `algorithm`. This is exactly the fixture PR A2 named and explicitly
  deferred: "No `allowlist-algorithm-mismatch` fixture ... testing it meaningfully
  needs the `signature_tier` field to actually be read by a runner ... it is left for
  A6." See "The `signature_tier` field" below for how that reading now happens.
- **`additional-signature-*` (three fixtures)** — serving-level integration coverage
  for §6 beyond the function-level shape vectors: a genuine second EdDSA signature
  (freshly generated for this PR; see that fixture's own `_note` for why the existing
  `conformance-key-2-additional` vector key could *not* be reused directly — its
  signature is only ever over a fixed placeholder message, by the function-level
  vector's own design, and genuinely fails cryptographic verification against a real
  manifest) that determines the trust tier when the top-level key has no allowlist
  standing (§5.4); a well-formed additional entry naming an unregistered algorithm,
  proving §5.1/§6.3's "unsupported, not fatal, never silently dropped" branch is
  actually reachable on the real startup path, not only in the unit-level dispatch
  vectors; and a malformed additional entry that poisons an otherwise-perfectly-valid
  top-level signature's whole envelope (§3.3 rule 8 / §6.2 rule 4), proving an
  implementation can't quietly skip a damaged non-top candidate and serve on the
  strength of the top level alone.

Every one of these eleven fixtures was run, before being committed, against all four
gated runners exactly as RFC-0032 left them after PRs A2–A5 (TypeScript bridge:
`npm test` in `bridge/typescript/`, both the real-entry-point
`serving-conformance.test.ts` and the standalone
`conformance/runners/typescript/serving_conformance_runner.ts`; CLI: `npm test` in
`cli/`, plus the standalone `conformance/runners/cli/serving_conformance_runner.ts`;
Python: `pytest bridge/python/tests/`, plus the standalone
`conformance/runners/python/serving_conformance_runner.py`; Java: `mvn test
-Dtest=ServingConformanceTest`) — 23/23 scenarios green on every one. No fixture here
was dropped or weakened to make that true; the one real divergence this process found
(the placeholder-message key above) was fixed by generating a correct fixture, not by
deleting the test.

### The `signature_tier` field

`expected.json` gained one more optional field this PR actually wires a runner to
read, beyond the `signature_tier`/`requires`/`if_unsupported` fields PR A2 added to
the schema only:

```json
{ "server_startup": "ok", "signature_tier": "trusted", "reads": { "...": "served" } }
```

`signature_tier` is `"trusted" | "known" | "unsigned"`. It exists because
`server_startup`/`reads` cannot observe RFC-0032 §5.3 allowlist standing at all: a
bridge's `NEVER_LOAD_KINDS` and `content_hash` gates apply identically at every tier
(RFC-0018 §4.3a, RFC-0019 §3.3), so a verified-but-not-allowlisted signature
(`"known"`) and a verified-and-allowlisted one (`"trusted"`) start the server and
serve every unit exactly the same way. Checked only when present (every fixture from
before this PR, and most added by it, omit it and are unaffected):

- **TypeScript bridge, Python bridge, Java bridge** — each exposes tier directly
  (`verifyManifestSignature(...).tier` / `verify_manifest_signature(...).tier` /
  `KcpIntegrity.verifyManifestSignature(...).tier()`), called once more, purely for
  this assertion, alongside the real `createKcpServer`/`create_server`/
  `KcpServer.buildResources` entry point that already drives `server_startup`/`reads`
  — not a parallel verification path, since none of these three bridges implement
  origin pinning or scopes (RFC-0032 §5.1), so tier is never capped by anything else.
- **CLI (`kcp render`)** — has no uncapped `"trusted"` to read at
  `origin: "unknown"` (what every serving fixture uses): RFC-0019 §4.2/C13's
  origin-evidence cap always holds a would-be-`"trusted"` result down to `"known"`
  there, for reasons unrelated to RFC-0032. The uncapped signal is the rendered
  `trust.signature.status` field (RFC-0032 §8): `"valid"` (verified, has standing) is
  read as `"trusted"`, `"unknown-key"` (verified, no standing) as `"known"`, `"absent"`
  as `"unsigned"`. This mapping is implemented identically in
  `conformance/runners/cli/serving_conformance_runner.ts` and
  `cli/src/serving-conformance.test.ts`.

## Signature algorithm registry and vectors (RFC-0032)

Added 2026-12-08, PR A2 ("conformance scaffolding") of the PQC design review's Track
A (`.claude/pqc-design/design-v1.md` §10 — algorithm agility, no post-quantum
algorithm). **This PR is data/scaffolding only: it changes no verifier's behaviour.**
It adds the shared registry file, two layers of function-level vectors, the six
`unregistered-algorithm-*` serving fixtures above, and the `expected.json` schema
fields documented above. Nothing in `bridge/`, `cli/src/render.ts`, or `shared/` was
touched.

**Updated 2026-12-09, PR B2 (Track B, RFC-0033)**: the registry file gains its second
row, `ML-DSA-65-Ed25519` (§3.1 below). Still data/scaffolding only in the sense that
matters most — **no verifier implements the new row yet** (that is PRs B3–B5) — but
unlike PR A2 this one *does* touch `shared/`, `bridge/python`, `bridge/java` and the
four registry-equality tests: see "The registry tests, loosened" and "Capability
detection" below.

### `registry/signature-algorithms.json`

The KCP Signature Algorithm Registry (RFC-0032 §4): the complete, closed list of
`algorithm` names a conforming verifier may accept in a `<manifest>.sig` envelope.
Structure and field meanings are normative in RFC-0032 §4.2; the file is a bare array
of rows, each exactly the shape RFC-0032 §4.3 (`EdDSA`) and RFC-0033 §3.1
(`ML-DSA-65-Ed25519`) specify:

```json
[
  {
    "name": "EdDSA",
    "quantum_safe": false,
    "spki_prefix_hex": "302a300506032b6570032100",
    "public_key_len": 44,
    "signature_len": 64,
    "construction": "ed25519-pure",
    "params": {}
  },
  {
    "name": "ML-DSA-65-Ed25519",
    "quantum_safe": true,
    "spki_prefix_hex": "308207d1300a06082b06010505070630038207c100",
    "public_key_len": 2005,
    "signature_len": 3373,
    "construction": "rfc10073-mldsa-ed25519",
    "params": {
      "mldsa_parameter_set": "ML-DSA-65",
      "mldsa_public_key_len": 1952,
      "mldsa_signature_len": 3309,
      "label": "COMPSIG-MLDSA65-Ed25519-SHA512",
      "context": "KCP-MANIFEST-SIG-V1"
    }
  }
]
```

| Field | Meaning |
|---|---|
| `name` | The exact `algorithm` string, compared byte-for-byte, case-sensitive. |
| `quantum_safe` | Boolean. `false` for `EdDSA`; `true` for `ML-DSA-65-Ed25519` (RFC-0033 §6.1 — a verified signature under the row can't be forged by breaking only the classical component, including with a quantum computer). |
| `spki_prefix_hex` | Constant bytes the decoded `public_key` MUST start with. |
| `public_key_len` | Exact length in bytes of the decoded `public_key`. |
| `signature_len` | Exact length in bytes of the decoded `signature`. |
| `construction` | One identifier from a closed set of verification procedures (RFC-0032 §4.4): `ed25519-pure`, or `rfc10073-mldsa-ed25519` (RFC-0033 §4.1 — the RFC 10073 composite ML-DSA-65+Ed25519, application context `KCP-MANIFEST-SIG-V1`). |
| `params` | Constants for the construction. Empty for `ed25519-pure`; the ML-DSA parameter set, component lengths, `Label` and application context for `rfc10073-mldsa-ed25519`. |

This file is the **normative, machine-readable** form of RFC-0032 §4.3 / RFC-0033
§3.1 and, per RFC-0032 §4.5, each implementation's job is to keep its own constant
table and have a unit test assert that table equals this file row by row **for every
row it claims to support** — an implementation MUST NOT load this file from disk or
the network at runtime, and its table MAY be a strict subset of this file's rows
(never a superset, never a mismatch on a row it does claim). **As of this PR, every
first-party implementation's table is still EdDSA-only** — `ML-DSA-65-Ed25519` is in
the shared file and registered as a name, but not yet implemented anywhere (PRs
B3–B5 add that, per language).

### The registry tests, loosened (RFC-0033 §3.2, PR B2)

Before this PR, each language's registry-equality test asserted its whole table
equalled the whole shared file (`REGISTRY == fileRegistry`, `len(shared) ==
len(REGISTRY)`, "registry file is expected to have exactly one row") — correct only
as long as the file had exactly the rows every implementation had. Adding a row
nothing implements yet would have failed all four **[verified, Appendix A.6 of
RFC-0033]**. Each test now asserts the direction RFC-0032 §4.5 actually specifies:
every row the implementation's own table has is in the shared file and
byte-identical to it (`bridge/typescript/tests/integrity.test.ts`,
`cli/src/render.test.ts`, `bridge/python/tests/test_integrity.py`
`TestAlgorithmRegistryTable.test_matches_shared_registry_file`,
`bridge/java/.../KcpSignatureRegistryTest#tableMatchesSharedRegistryFile`) — never the
reverse, and never a whole-file size/equality check. A language's table may now be a
subset of the file; it may never claim a row the file doesn't have, or diverge from a
row it does implement.

### Capability detection (RFC-0033 §4.5)

RFC-0033 §4.5 requires that "implemented in the current runtime" come from a
known-answer self-test, never a version or import check. `shared/src/signature.ts`
(`isAlgorithmImplemented`), `bridge/python/kcp_mcp/integrity.py`
(`is_algorithm_implemented`), and `bridge/java/.../KcpSignatureRegistry.java`
(`isAlgorithmImplemented`) each add this as a small, generic capability function:
a row's construction must have a verification entry in that language's own table
(`CONSTRUCTIONS` in TypeScript/Java, `_CONSTRUCTIONS` in Python — the same map
`verifyCandidate`/`verify_candidate` dispatches through, not a second,
independently maintained list) before it's even considered, and — once a later
PR wires `rfc10073-mldsa-ed25519` in and registers its self-test alongside it —
the three known-answer vectors of RFC-0033 §4.5 actually run. Nothing here is a
hardcoded "this language doesn't support ML-DSA yet" list: today every
language's function returns `false` for `ML-DSA-65-Ed25519` simply because no
`CONSTRUCTIONS`/`_CONSTRUCTIONS` entry exists for `rfc10073-mldsa-ed25519` yet,
and it starts returning `true` the moment one does, with no further change to
this function, its callers, or the fixtures below.

The new serving fixtures `fixtures/serving/ml-dsa-65-ed25519-hybrid-only/` and
`fixtures/serving/ml-dsa-65-ed25519-dual-additional-unsupported/` read this capability
through the `requires`/`if_unsupported` schema fields RFC-0032 PR A2 already defined
but no fixture had used until now (see "Serving conformance" above): the first is
capability-gated (its outcome genuinely differs — `trusted` once some PR implements
the row, `failed`/refused today, since RFC-0032 §5.1 never skips an unimplemented top
level); the second is capability-*invariant* by construction (the hybrid key is
deliberately not allowlisted, so whether the additional candidate verifies or is
recorded unsupported, the tier is always `trusted` through the top-level `EdDSA`
signature either way) and carries no `requires`. Each bridge's and the CLI's own
`serving-conformance.test.ts`/`test_serving_conformance.py`/`ServingConformanceTest`
(not just the standalone runner scripts) now read `requires`/`if_unsupported` and
substitute `if_unsupported`'s `server_startup`/`signature_tier` when a required
capability is missing — `reads` is never substituted, per the schema's own rule.

### New fixtures, 2026-12-09 (PR B9 — pin, real dual signing, cross-language roundtrip)

Three gaps remained after B2–B7 landed the registry row, per-language verification,
the signer, and the quantum-safe pin itself — each confirmed, before this PR, to have
no existing `fixtures/serving/` coverage:

- **`quantum-safe-pin-refusal`** — RFC-0033 §6.2–§6.4's pin, live at the serving
  layer for the first time. `trusted-keys.yaml` scopes both an `EdDSA` entry (the
  exact, already-verified key/signature pair reused byte-identical from
  `clean-signed/`) and an `ML-DSA-65-Ed25519` entry (a real, validly-shaped key from
  `ml-dsa-65-ed25519-hybrid-only/`'s own vector, never used to sign) to the same
  origin. The manifest's only real signature is the `EdDSA` one — exactly §6.4's
  "`EdDSA` only, from an allowlisted key whose scope covers the origin" row: `failed`,
  never demoted to `known`. This is the first fixture to need a manifest `origin` other
  than `"unknown"` (render.ts's `originIsPinned`/`originIsQuantumSafePinned` special-case
  `"unknown"` to never match a `scope`, so no earlier fixture could reach scope pinning
  at all) and the first to need a capability split not along algorithm support but along
  *runner family*: scope pinning is implemented nowhere but the renderer (§6.5). Both
  additions are schema extensions, CLI-only, and additive:
  - `origin` (optional string, default `"unknown"` — unchanged default behavior):
    asserted to `renderManifest`/`kcp render`'s `--origin`. The three bridges have no
    origin/scope concept and ignore this field.
  - `requires: ["pin:<name>"]`: a new capability *kind* (`requires` already supported
    `"signature:<algorithm>"`, RFC-0032/0033). The CLI's own `hasRequiredCapabilities`
    (`conformance/runners/cli/serving_conformance_runner.ts`,
    `cli/src/serving-conformance.test.ts`) treats every `"pin:..."` capability as
    unconditionally present — it is a statement of which runner family the fixture's
    main expectation targets, not a capability that runtime might someday gain. The
    three bridges' own copies of `hasRequiredCapabilities` are **unchanged**: their
    existing `kind === "signature"` check is already `false` for `"pin:..."`, so they
    fall through to `if_unsupported` with no code change on their side at all.
- **`ml-dsa-65-ed25519-dual-signed-trusted`** — a dual envelope produced for real by
  `kcp sign --key <ed25519 PEM> --key-id ... --additional-key <kcp keygen
  ML-DSA-65-Ed25519 key> --additional-key-id ...` (PR B6b), not hand-assembled JSON,
  over the byte-identical `clean-signed/` manifest. Contrast with the pre-existing
  `ml-dsa-65-ed25519-dual-additional-unsupported/`, whose additional candidate has no
  allowlist standing by design: here both candidates are genuine, verify, and are
  allowlisted and scoped to the same origin, so the hybrid entry's scope quantum-safe
  pins the origin (§6.2) and the verified, standing, quantum-safe candidate — not the
  independently-trusted top-level `EdDSA` one — determines the tier (§5.4's revised
  rule). Two more CLI-only optional fields, read the same way `origin` is (bridges
  ignore them; their `SignatureStatus` has no equivalent), assert the render output
  RFC-0033 §9 specifies directly, rather than only the tier every runner can observe:
  `trust_quantum_safe_pinned` (checked against `trust.quantum_safe_pinned`) and
  `trust_signature_algorithm` (checked against `trust.signature.algorithm`). On an
  unsupporting runtime, this fixture's `if_unsupported` targets the CLI only
  (`if_unsupported_runner_family: "cli"`, added 2026-12-09 — see "Serving
  conformance" above and the fixture's own `_note` for why: every bridge keeps
  succeeding via the top-level `EdDSA` candidate regardless of ML-DSA support,
  since bridges have no pin/origin concept to make them refuse).
- **`ml-dsa-65-ed25519-cross-language-roundtrip`** — Track B's single most important
  cross-language proof point, and the one gap B3–B5 each individually left open: every
  prior hybrid test verified either a hand-built vector or a signature made by that
  *same* language's own signing code. This fixture's `knowledge.yaml.sig` is a real
  `kcp keygen --algorithm ML-DSA-65-Ed25519` + `kcp sign` hybrid-only signature (the
  CLI's TypeScript signer), handed to the Python bridge's and the Java bridge's own,
  independent verifiers (not just the CLI's/TypeScript bridge's shared module) through
  this same conformance harness. All four runners decode the identical 2005-byte
  composite SPKI and 3373-byte composite signature, run the two-call AND (RFC-0033
  §4.2), and agree: `trusted`, `ok`, served.

All three were run, before being committed, against all four gated runners exactly as
RFC-0033 left them after PRs B2–B7 (plus B6b): 28/28 scenarios green identically on the
TypeScript bridge, the standalone CLI runner, Python, and Java (`ServingConformanceTest`,
via `mvn test -Dtest=ServingConformanceTest`). No pre-existing fixture was changed; no
RFC/SPEC text was touched (`refreshContentHashes()` was not needed).

### `vectors/signature/*.json` — function-level signature vectors

Each file is `{ vectors: [ { name, algorithm, construction, message_b64, public_key,
signature, expect: "valid" | "invalid", source }, ... ] }`. Decode the base64 fields
and feed them to the construction named (today, only `ed25519-pure`: plain Ed25519
verification, RFC 8032 §5.1.7, no context, no pre-hash). `expect: "valid"` means
verification MUST succeed; `"invalid"` means it MUST fail — these are
cryptographic-verification vectors, assuming the envelope already parsed, not
parse-time vectors (see `vectors/envelope/` for those).

- `eddsa.json` — one real, already-committed signature (the same key/signature as
  `fixtures/serving/clean-signed/`) plus three negative mutations (tampered
  signature, wrong message, truncated signature) and one freshly generated
  second-key signature used by `vectors/envelope/strict-parsing.json`'s
  `valid-additional-signatures-clean` vector. Every vector was verified against
  `node:crypto` while this file was written (see the generation note in the file
  itself); no implementation runs this file as a test yet — that is PRs A3–A5.
- `dispatch-synthetic-row.json` — the RFC-0032 §10 "Dispatch test": a **test-only**
  registry row (`X-KCP-TEST`, byte-identical to the real `EdDSA` row under another
  name) that MUST NOT exist in any production table, with three cases proving (1) a
  candidate verifies under a table that has this row and not under the production
  table (dispatch is by name), and (2) the same candidate is refused once the
  test-only row's `signature_len` is changed from 64 to 63 even though the signature
  bytes are unchanged (the row's declared constants are what's enforced, not a
  hardcoded length). `fixtures/serving/unregistered-algorithm-test-row/` is the
  serving-level confirmation that no real binary has this row reachable today.
- `ml-dsa-65-ed25519.json` — added 2026-12-08 with the **draft** of RFC-0033 (Track B,
  PR B1); the row it describes landed in `registry/signature-algorithms.json` and the
  four registry tests were loosened to allow it, by PR B2 (2026-12-09, see "The
  registry tests, loosened" above). **No test reads this file yet, and no
  implementation verifies this algorithm yet** — that is PRs B3–B5; the two new
  serving fixtures below exercise the registry row and the envelope/allowlist/tier
  machinery around it, not this file's 26 function-level vectors directly. 26 vectors
  for `ML-DSA-65-Ed25519` (construction `rfc10073-mldsa-ed25519`: the RFC 10073
  composite `id-MLDSA65-Ed25519-SHA512` with application context
  `KCP-MANIFEST-SIG-V1`): two valid KCP signatures made by two different libraries,
  the rejections RFC-0033 §4.4 lists (each half tampered, wrong context at either of
  the two places a context applies, components over the raw message, wrong lengths,
  wrong OID, wrong parameter set), and the RFC 10073 Appendix E vectors for this
  algorithm as an oracle not written here. Two differences from the files above:
  - Each vector has a `context_b64` member: the application context the test passes
    to the construction. It is a test input only. A production verifier always uses
    the row's context and cannot be given another; the vectors with a different
    context exist to check the combiner against RFC 10073's own vectors and to show
    that signatures under any other context are rejected.
  - The file still carries the row as `proposed_registry_row`, left as-is by PR B2 for
    the file's own internal consistency even though the row is no longer merely
    proposed — `status` has been updated to say so; `registry/signature-algorithms.json`
    is the one normative copy.
  - `fixtures/serving/ml-dsa-65-ed25519-hybrid-only/`'s envelope reuses this file's
    `kcp-valid` vector's `public_key`/`signature` verbatim, over the same
    byte-identical manifest already committed at `fixtures/serving/clean-signed/`.

### `vectors/envelope/*.json` — function-level envelope-parsing vectors

`strict-parsing.json` is `{ vectors: [ { name, expect: "valid" | "malformed", rule,
note, sig_file_base64 }, ... ] }`. Each vector is the exact, base64-encoded raw byte
content of a hypothetical `<manifest>.sig` file — decode it to raw bytes and feed
those bytes directly to the parser under test; do **not** re-encode or re-interpret
as UTF-8 text first, since several vectors are deliberately not valid UTF-8 (a
non-UTF-8 byte, a byte order mark) or deliberately not valid JSON (YAML syntax, the
legacy raw-base64 profile). `expect: "malformed"` means `strict_parse()` per RFC-0032
§3.3 MUST assign tier `failed` **without raising** (RFC-0032 §1.3 documents today's
uncaught-exception defect on some of these inputs in some implementations as the
reason this matters); `expect: "valid"` means the envelope is well-formed and parsing
proceeds to signature verification.

25 vectors cover every numbered rule of RFC-0032 §3.3 (file size, UTF-8/BOM, JSON
syntax, trailing content, object-ness, duplicate members, required-member
presence/type, canonical base64) and every shape rule of §6.2
(`additional_signatures`: non-EdDSA top level, wrong array shape, too many entries,
nesting, unknown/missing members, empty `key_id`), each citing the exact rule and, for
the rules in RFC-0032 Appendix A's cross-verifier table (duplicate members, BOM,
newline-in-base64, URL-safe base64, YAML syntax, absent `key_id`, `null`), which of
today's four implementations currently accepts or rejects it — that table is this
file's ground truth, restated as runnable byte sequences instead of prose. **No
implementation's unit tests consume this file yet**; wiring it up is per-language work
for PRs A3–A5, which is also where the behaviour actually changes for the inputs this
file marks `malformed` that at least one implementation accepts today.

### What this PR does not do

- **No post-quantum algorithm, anywhere.** Per this PR's own scope (Track A only): no
  `ML-DSA`/hybrid row, construction, vector, or fixture. The registry has exactly one
  row after this PR. The PQC design doc's plan for PR A2
  (`.claude/pqc-design/design-v1.md` §8.3's "What lands when" table) also lists a
  `pure-mldsa-labelled-eddsa` fixture (a genuine ML-DSA key/signature labelled
  `EdDSA`, to test algorithm-confusion with a foreign key type) as landing in A2. It
  is **not** included here, on the explicit instruction that this PR add no
  post-quantum material of any kind, including as a foreign-key-type example; a
  future PR can add it (it needs no registry row of its own, only a generated ML-DSA
  key, so it does not strictly require Track B — but generating one pulls in a PQC
  code path this PR was told to avoid entirely).
- **No `allowlist-algorithm-mismatch` fixture.** The design doc's plan
  (§8.3's table) places this fixture in PR A6, not A2, because testing it meaningfully
  needs the `signature_tier` field to actually be read by a runner (to distinguish
  `known` from `trusted` when `server_startup` is `"ok"` either way) — no runner
  exposes that observation point yet. Added here, it would be schema-valid but
  wouldn't test anything a runner checks; it is left for A6 as the design doc
  recommends.
- **No runner code changes.** `expected.json`'s new optional fields
  (`signature_tier`, `requires`, `if_unsupported`) are schema only; no test file reads
  them yet. Every fixture added in this PR passes today's runners through the exact
  same `server_startup`/`reads` comparison every other serving fixture already uses.
- **No registry-table code in any bridge or the CLI.** `conformance/registry/
  signature-algorithms.json` is new; no implementation's source has a constant table
  compared against it yet (RFC-0032 §4.5's "each implementation has a test that
  compares its table...row by row" is PRs A3–A5).
