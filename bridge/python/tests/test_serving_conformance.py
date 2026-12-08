"""
KCP Serving Conformance Suite — Python side.

Reads the SAME shared fixtures as the TypeScript (serving_conformance_runner.ts)
and Java (ServingConformanceTest) serving-conformance runners
(conformance/fixtures/serving/, two levels above this bridge's own tests/) and
checks the same two questions those check: does the bridge refuse to start for
a manifest whose signature doesn't validate (RFC-0018 S4.2), and does it refuse
to read a unit whose content_hash doesn't match the file on disk (RFC-0019 S3.3)
or whose kind is in NEVER_LOAD_KINDS (S4.3a)?

Unlike TypeScript/Java, this is pytest-native (parametrized over the shared
fixture directories) rather than a standalone script, so it runs as part of
this bridge's normal `pytest tests/` — same treatment Java's ServingConformanceTest
got once the Java bridge passed 4/4: a real regression gate, not just a report.

Drives the real server entry point (PQC design review, gate G3 / §8.1 item 8,
§0 item 10 of .claude/pqc-design/design-v1.md): until this change, this suite
called `verify_manifest_signature` and `parse` directly rather than
`create_server`, which is exactly the entry point `kcp-mcp` actually starts the
bridge with — the same gap the design review found for the TypeScript bridge's
missing test. `server_startup` is now observed by calling `create_server` itself
(mirroring Java's `KcpServer.buildResources` in ServingConformanceTest and the
TypeScript runner's planned `createKcpServer` call); `reads` is observed through
the real `ReadResourceRequest` handler `create_server` registers on the returned
`mcp.server.Server` (the same handler `kcp-mcp`'s stdio transport dispatches to,
and the same call shape `tests/test_server.py` already uses), not by calling
`read_resource_content` standalone. `parse()` is still used, but only as a
test-only helper to recover the manifest's project slug for building each
unit's URI — the actual signature/content-hash/NEVER_LOAD_KINDS checks exercised
by this suite all happen inside `create_server`/the registered handler.
"""
import asyncio
import json
from pathlib import Path

import pytest
from kcp import parse
from mcp.types import ReadResourceRequest, ReadResourceRequestParams
from pydantic import AnyUrl

from kcp_mcp.integrity import verify_manifest_signature
from kcp_mcp.mapper import project_slug, unit_uri
from kcp_mcp.server import create_server

FIXTURES_ROOT = Path(__file__).resolve().parents[3] / "conformance" / "fixtures" / "serving"
SCENARIO_DIRS = sorted(p for p in FIXTURES_ROOT.iterdir() if p.is_dir()) if FIXTURES_ROOT.is_dir() else []


async def _read_via_handler(server, uri: str):
    handler = server.request_handlers[ReadResourceRequest]
    result = await handler(
        ReadResourceRequest(
            method="resources/read",
            params=ReadResourceRequestParams(uri=AnyUrl(uri)),
        )
    )
    return result.root.contents


@pytest.mark.parametrize("scenario_dir", SCENARIO_DIRS, ids=lambda p: p.name)
def test_serving_scenario(scenario_dir: Path):
    manifest_path = scenario_dir / "knowledge.yaml"
    keys_path = scenario_dir / "trusted-keys.yaml"
    expected = json.loads((scenario_dir / "expected.json").read_text())

    try:
        server = create_server(manifest_path, warn_on_validation=False, keys_path=keys_path)
        startup = "ok"
    except Exception:
        server = None
        startup = "refused"

    assert startup == expected["server_startup"], f"server_startup for {scenario_dir.name}"

    # RFC-0032 PR A6 (optional field): "trusted" | "known" | "unsigned" — see
    # conformance/README.md's "signature_tier" section. create_server() above
    # (the real entry point) doesn't expose trust tier at all — NEVER_LOAD_KINDS
    # and content_hash gate every tier identically (RFC-0018 §4.3a, RFC-0019
    # §3.3) — so this is checked via verify_manifest_signature() directly,
    # only for the fixtures (allowlist binding, additional_signatures) where
    # server_startup/reads alone can't observe the difference.
    expected_tier = expected.get("signature_tier")
    if expected_tier is not None:
        sig_status = verify_manifest_signature(manifest_path, keys_path)
        assert sig_status.tier == expected_tier, f"signature_tier for {scenario_dir.name}"

    if startup != "ok" or expected["server_startup"] != "ok":
        return  # nothing left to read once startup has (correctly or incorrectly) refused

    # parse() here is a test-only helper to recover the project slug for URI
    # construction — not a second, parallel verification path. create_server()
    # above has already run (and, for every scenario in this suite, already
    # succeeded at) the real signature check before this line runs.
    manifest = parse(manifest_path)
    slug = project_slug(manifest.project)

    for unit_id, want in expected.get("reads", {}).items():
        assert unit_id in {u.id for u in manifest.units}, (
            f"reads[{unit_id}]: no such unit in manifest ({scenario_dir.name})"
        )
        uri = unit_uri(slug, unit_id)
        try:
            asyncio.run(_read_via_handler(server, uri))
            outcome = "served"
        except Exception:
            outcome = "refused"
        assert outcome == want, f"reads[{unit_id}] for {scenario_dir.name}"


def test_fixtures_were_found():
    assert SCENARIO_DIRS, f"no serving-conformance fixtures found at {FIXTURES_ROOT}"
