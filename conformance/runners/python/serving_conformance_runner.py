#!/usr/bin/env python3
"""KCP Serving Conformance Runner — Python implementation.

Unlike conformance_runner.py (which checks that the three bridges' PARSERS agree
on manifest validity), this runner checks that the bridge's SERVING path agrees
on what content it will actually hand to a connected agent: does it refuse to
start for a manifest with an invalid signature (RFC-0018 S4.2), and does it
refuse to read a unit whose content_hash doesn't match the file on disk
(RFC-0019 S3.3) or whose kind is in NEVER_LOAD_KINDS (RFC-0018 S4.3a)?

Reads the SAME shared fixtures as the TypeScript and Java serving-conformance
runners (conformance/fixtures/serving/<scenario>/{knowledge.yaml,expected.json}).

As of 2026-12-03 the Python bridge's kcp_mcp/integrity.py ports the same checks
as bridge/typescript/src/integrity.ts and bridge/java/.../KcpIntegrity.java, so
this now exercises a real gate, not a known gap. Requires the `cryptography`
and `pyyaml` packages (both are declared dependencies of kcp-mcp/kcp) for
Ed25519 signature verification and YAML parsing.

Deliberately does NOT import kcp_mcp's real __init__.py (which pulls in the
`mcp`/`pydantic` SDK packages, not required just to exercise the pure content/
mapper/integrity logic this runner cares about) — it registers kcp_mcp as a
lightweight package stub in sys.modules first, then imports the submodules it
needs directly.

Usage: python serving_conformance_runner.py [fixtures-dir]
"""
import importlib.util
import json
import sys
import types
from pathlib import Path


def _load_parser(repo_root: Path) -> None:
    parser_dir = repo_root / "parsers" / "python"
    if parser_dir.is_dir():
        sys.path.insert(0, str(parser_dir))


def _load_kcp_mcp_stub(repo_root: Path):
    """Import kcp_mcp.mapper and kcp_mcp.content without running kcp_mcp/__init__.py."""
    bridge_dir = repo_root / "bridge" / "python"
    pkg_dir = bridge_dir / "kcp_mcp"

    stub = types.ModuleType("kcp_mcp")
    stub.__path__ = [str(pkg_dir)]
    sys.modules["kcp_mcp"] = stub

    def _load(name: str):
        spec = importlib.util.spec_from_file_location(f"kcp_mcp.{name}", pkg_dir / f"{name}.py")
        module = importlib.util.module_from_spec(spec)
        sys.modules[f"kcp_mcp.{name}"] = module
        spec.loader.exec_module(module)
        return module

    integrity = _load("integrity")
    mapper = _load("mapper")
    content = _load("content")
    return mapper, content, integrity


_THIS_DIR = Path(__file__).resolve().parent
_REPO_ROOT = _THIS_DIR.parent.parent.parent
_load_parser(_REPO_ROOT)
mapper, content, integrity = _load_kcp_mcp_stub(_REPO_ROOT)

from kcp import parse  # noqa: E402  (after sys.path setup above)

passed = 0
failed = 0


def relative_name(p: Path) -> str:
    s = str(p)
    idx = s.find("fixtures/")
    return s[idx:] if idx >= 0 else s


def has_required_capabilities(requires) -> bool:
    """RFC-0032 PR A2 schema, first used by RFC-0033 (PR B2). See
    conformance/README.md "Serving conformance". Capability comes from
    integrity.is_algorithm_implemented()'s known-answer self-test
    (RFC-0033 §4.5), never a version/import check or a hardcoded
    per-language skip list."""
    if not requires:
        return True
    for cap in requires:
        kind, _, name = cap.partition(":")
        if kind != "signature" or not integrity.is_algorithm_implemented(name):
            return False
    return True


def run_scenario(dir_path: Path) -> None:
    global passed, failed
    manifest_path = dir_path / "knowledge.yaml"
    keys_path = dir_path / "trusted-keys.yaml"
    raw_expected = json.loads((dir_path / "expected.json").read_text())
    if_unsupported = raw_expected.get("if_unsupported")
    # Added 2026-12-09. See bridge/python/tests/test_serving_conformance.py's
    # comment on the same field.
    family = raw_expected.get("if_unsupported_runner_family")
    applies_to_this_family = family is None or family == "bridge"
    if (
        applies_to_this_family
        and not has_required_capabilities(raw_expected.get("requires"))
        and if_unsupported is not None
    ):
        expected = dict(raw_expected)
        expected["server_startup"] = if_unsupported["server_startup"]
        if "signature_tier" in if_unsupported:
            expected["signature_tier"] = if_unsupported["signature_tier"]
        else:
            expected.pop("signature_tier", None)
    else:
        expected = raw_expected
    failures = []

    sig_status = integrity.verify_manifest_signature(manifest_path, keys_path)
    if sig_status.tier == "failed":
        manifest = None
        startup = "refused"
    else:
        try:
            manifest = parse(manifest_path)
            startup = "ok"
        except Exception:
            manifest = None
            startup = "refused"

    if startup != expected["server_startup"]:
        failures.append(
            f"server_startup: expected {expected['server_startup']}, got {startup} "
            f"(signature tier: {sig_status.tier})"
        )

    # RFC-0032 PR A6 (optional): "trusted" | "known" | "unsigned" — see
    # conformance/README.md's "signature_tier" section. Only present on
    # fixtures where server_startup/reads alone can't distinguish allowlist
    # standing (e.g. "trusted" vs "known" both start the server normally).
    expected_tier = expected.get("signature_tier")
    if expected_tier is not None and sig_status.tier != expected_tier:
        failures.append(f"signature_tier: expected {expected_tier}, got {sig_status.tier}")

    if startup == "ok" and expected["server_startup"] == "ok":
        units_by_id = {u.id: u for u in manifest.units}
        for unit_id, want in expected.get("reads", {}).items():
            unit = units_by_id.get(unit_id)
            if unit is None:
                failures.append(f"reads[{unit_id}]: no such unit in manifest")
                continue
            mime = mapper.resolve_mime(unit)
            try:
                content.read_resource_content(dir_path, unit, mime)
                outcome = "served"
            except Exception:
                outcome = "refused"
            if outcome != want:
                failures.append(f"reads[{unit_id}]: expected {want}, got {outcome}")

    label = relative_name(dir_path)
    if not failures:
        print(f"  PASS  {label}")
        passed += 1
    else:
        print(f"  FAIL  {label}")
        for f in failures:
            print(f"        - {f}")
        failed += 1


def main() -> int:
    fixtures_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("conformance/fixtures/serving")
    if not fixtures_dir.is_dir():
        fixtures_dir = Path("fixtures/serving")
    if not fixtures_dir.is_dir():
        print(f"Fixtures directory not found: {fixtures_dir.resolve()}", file=sys.stderr)
        return 1

    print("KCP Serving Conformance Runner (Python)")
    print(f"Fixtures: {fixtures_dir.resolve()}")
    print("=" * 40)

    for scenario_dir in sorted(p for p in fixtures_dir.iterdir() if p.is_dir()):
        if (scenario_dir / "expected.json").exists():
            run_scenario(scenario_dir)

    print("=" * 40)
    print(f"Results: {passed} passed, {failed} failed")
    return 1 if failed > 0 else 0


if __name__ == "__main__":
    sys.exit(main())
