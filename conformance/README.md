# KCP Conformance Test Suite

Shared fixtures and expected outcomes for verifying that KCP implementations produce
consistent results across languages, at two different layers:

- **Parsing/validation** (`fixtures/level1`, `level2`, `level3`, `edge-cases`, ...): do
  the three parsers agree on whether a given manifest is valid?
- **Serving** (`fixtures/serving`): do the three MCP bridges agree on what they will
  actually hand to a connected agent? This layer exists because the two questions are
  NOT the same — see "Why a separate `serving/` layer" below.

## Structure

```
conformance/
  fixtures/
    level1/    — minimum viable: id, path, intent, scope, audience
    level2/    — adds depends_on, validated, hints, auth_scope
    level3/    — adds trust, auth.methods, compliance, delegation
    edge-cases/ — unicode IDs, empty units, path traversal, unknown versions
    serving/   — RFC-0018/0019 signature + content_hash + NEVER_LOAD_KINDS gating
                 at the bridges' actual read_resource/get_unit serving path
  runners/
    java/      — standalone Java runner using KcpParser + KcpValidator;
                 serving conformance lives as a JUnit test instead (see below)
    python/    — Python script using kcp.parser + kcp.validator, and a second
                 script for serving conformance
    typescript/ — TypeScript script using bridge parser + validator, and a second
                 script for serving conformance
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

### Running the tests

Each bridge's own test command now runs this suite as part of its normal run (see
the three bullets under "Status" above) — `npm test` (TypeScript), `mvn test`
(Java), `pytest tests/` (Python, after `pip install -e bridge/python[test]`).

TypeScript and Python also expose their serving internals as importable functions,
so each additionally has a standalone script, same shape as the parser/validator
runners — useful for a quick manual check without the rest of that language's suite:

```bash
# TypeScript (after building bridge/typescript, see above)
npx tsx conformance/runners/typescript/serving_conformance_runner.ts conformance/fixtures/serving

# Python (after installing bridge/python's dependencies, including cryptography)
python conformance/runners/python/serving_conformance_runner.py conformance/fixtures/serving
```

Java's `KcpServer`/`KcpContent`/`ResourceSet` are intentionally package-private (tests
invoke handlers directly without a transport — see `KcpAttestationGatingTest`), so there
is no public entrypoint for a standalone runner to call; `ServingConformanceTest` (run
via `mvn test` above, or singled out with `mvn -q -Dtest=ServingConformanceTest test`)
is Java's only way to run this suite.

### Status as of 2026-12-03

| Bridge | Result |
|---|---|
| TypeScript | 4/4 — signature + content_hash + NEVER_LOAD_KINDS wired into `content.ts`/`server.ts` |
| Java | 4/4 — same checks ported to `KcpIntegrity.java`, wired into `KcpServer.buildResources`/the resource-read handler |
| Python | 4/4 — same checks ported to `kcp_mcp/integrity.py`, wired into `create_server`/`read_resource_content` |

All three bridges are now at 4/4, and all three run this suite as part of their normal
test command — not a separate opt-in report:

- TypeScript: `integrity.test.ts` + `server.test.ts` (vitest, `npm test`)
- Java: `ServingConformanceTest` — picked up by Maven's default `**/*Test.java`
  discovery (`mvn test`)
- Python: `test_integrity.py` + `test_serving_conformance.py` (pytest, `pytest tests/`)

None of these were wired into CI as a gate until each language's checks actually
existed — before that it would have blocked every PR on a pre-existing, out-of-scope
gap (this is exactly what happened when `ServingConformanceTest` landed ahead of the
Java port and failed CI on the Java gap it correctly found).

The standalone `serving_conformance_runner.ts`/`.py` scripts and the Java test class
all read the identical shared fixtures in `fixtures/serving/` — the scripts remain
useful for a quick manual check or for a language that hasn't closed its gap yet, but
the pytest/JUnit/vitest test files are now each bridge's actual regression gate.
