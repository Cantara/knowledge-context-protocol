# Multi-Language Interoperability Test

Verifies that the TypeScript and Python MCP bridges expose identical
resources when given the same manifest, over the real stdio MCP protocol
(not a direct function call — see `conformance/fixtures/serving/` for that
lower-level check). Two scenarios:

- **unsigned** (`knowledge.yaml`) — resource parity on a plain manifest.
- **signed** (`knowledge-signed.yaml` + `trusted-keys.yaml`) — proves both
  bridges reach the SAME trust tier (`trusted`) for an identical valid
  EdDSA signature (RFC-0018 §4.2), not just identical output once signing
  is out of the picture. Added 2026-12-08, after `cli/src/render.ts` (a
  third, independent implementation of this same check) was found to have
  a gap neither bridge's own test suite would have caught if it had been
  a *bridge*-level divergence instead — this scenario exists so a future
  TS-vs-Python disagreement on what counts as a valid signature shows up
  here too, at the live protocol layer, not only in each bridge's own
  isolated tests.

## How it works

1. A shared manifest defines 3 units with triggers, dependencies, and relationships
2. A TypeScript client connects to the TS bridge via stdio, lists all resources, reads each one
3. A Python client connects to the Python bridge via stdio, lists all resources, reads each one
4. `assert_parity.py` compares the results: same URIs, names, and content must appear
5. Both scenarios run through this same sequence — the signed one just adds a
   `--keys-path` pointed at an allowlist for the signing key, and a different
   (identically-shaped) manifest

## What is compared

| Check | Description |
|-------|-------------|
| Resource count | Both bridges expose the same number of resources |
| URIs | Every URI from TS must appear in Python and vice versa |
| Names | Resource names must match |
| Content | File content (markdown) must be identical; manifest JSON is compared structurally |

For the **signed** scenario, this implicitly also checks signature-acceptance
parity: if one bridge refused to start (tier `failed`) while the other
didn't, the client that connected successfully would simply never produce
a comparable result at all — a connection failure on one side is caught by
`run_scenario` throwing (via `set -euo pipefail`), not by `assert_parity.py`.

## Running

```bash
# One-liner (handles all setup, runs both scenarios)
./run-interop.sh

# Or step by step, for one scenario (unsigned shown; the signed one takes an
# extra trusted-keys.yaml argument on each client, see run-interop.sh):

# 1. Build TS bridge
cd ../../bridge/typescript && npm install && npm run build && cd -

# 2. Install Python bridge
pip install -e ../../parsers/python
pip install -e ../../bridge/python

# 3. Run TS client
cd ts-client && npx tsx interop_client.ts ../knowledge.yaml ../ts-results.json && cd ..

# 4. Run Python client
python3 python-client/interop_client.py knowledge.yaml python-results.json

# 5. Compare
python3 assert_parity.py ts-results.json python-results.json
```

## Expected output

```
  PASS  resource_count: 4
  PASS  knowledge://interop-test/auth-guide
  PASS  knowledge://interop-test/env-config
  PASS  knowledge://interop-test/manifest
  PASS  knowledge://interop-test/rate-limiting

Results: 5 passed, 0 failed
All resources match across TypeScript and Python implementations.
```

(The signed scenario's output is identical in shape, with
`interop-test-signed` in place of `interop-test` in each URI.)

## The signing key

`knowledge-signed.yaml.sig` and `trusted-keys.yaml` were generated with a
throwaway Ed25519 keypair created solely for this fixture (see the key id's
date suffix) — it signs nothing else, grants no access to anything, and can
be regenerated at any time by re-signing `knowledge-signed.yaml` with a
fresh keypair and updating `trusted-keys.yaml`'s `public_key` to match.

## CI

The interop test runs in `.github/workflows/interop.yml` on every push to
main, both scenarios.
