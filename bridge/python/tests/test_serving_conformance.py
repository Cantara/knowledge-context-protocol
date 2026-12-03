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
"""
import json
from pathlib import Path

import pytest
from kcp import parse

from kcp_mcp.content import read_resource_content
from kcp_mcp.integrity import verify_manifest_signature
from kcp_mcp.mapper import resolve_mime

FIXTURES_ROOT = Path(__file__).resolve().parents[3] / "conformance" / "fixtures" / "serving"
SCENARIO_DIRS = sorted(p for p in FIXTURES_ROOT.iterdir() if p.is_dir()) if FIXTURES_ROOT.is_dir() else []


@pytest.mark.parametrize("scenario_dir", SCENARIO_DIRS, ids=lambda p: p.name)
def test_serving_scenario(scenario_dir: Path):
    manifest_path = scenario_dir / "knowledge.yaml"
    keys_path = scenario_dir / "trusted-keys.yaml"
    expected = json.loads((scenario_dir / "expected.json").read_text())

    sig_status = verify_manifest_signature(manifest_path, keys_path)
    if sig_status.tier == "failed":
        startup = "refused"
        manifest = None
    else:
        try:
            manifest = parse(manifest_path)
            startup = "ok"
        except Exception:
            manifest = None
            startup = "refused"

    assert startup == expected["server_startup"], (
        f"server_startup for {scenario_dir.name} (signature tier: {sig_status.tier})"
    )

    if startup != "ok" or expected["server_startup"] != "ok":
        return  # nothing left to read once startup has (correctly or incorrectly) refused

    units_by_id = {u.id: u for u in manifest.units}
    for unit_id, want in expected.get("reads", {}).items():
        unit = units_by_id.get(unit_id)
        assert unit is not None, f"reads[{unit_id}]: no such unit in manifest"
        mime = resolve_mime(unit)
        try:
            read_resource_content(scenario_dir, unit, mime)
            outcome = "served"
        except Exception:
            outcome = "refused"
        assert outcome == want, f"reads[{unit_id}] for {scenario_dir.name}"


def test_fixtures_were_found():
    assert SCENARIO_DIRS, f"no serving-conformance fixtures found at {FIXTURES_ROOT}"
