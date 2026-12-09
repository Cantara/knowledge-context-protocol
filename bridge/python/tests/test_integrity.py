"""Tests for kcp_mcp.integrity — RFC-0018/0019 signature + content_hash gate."""
import base64
import json
from pathlib import Path

import pytest
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.rsa import generate_private_key as generate_rsa_key
from cryptography.hazmat.primitives.asymmetric import padding
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from kcp.model import ContentHash, KnowledgeUnit

from kcp_mcp.integrity import (
    REGISTRY,
    EnvelopeError,
    _CONSTRUCTIONS,
    _has_allowlist_standing,
    _REGISTRY_IMPLEMENTATION_ONLY_FIELDS,
    _strict_parse_envelope,
    _verify_candidate,
    is_never_load_kind,
    verify_manifest_signature,
    verify_unit_content_hash,
)

# conformance/ is three levels up from bridge/python/tests/ — same layout
# test_serving_conformance.py already relies on for FIXTURES_ROOT.
_REPO_ROOT = Path(__file__).resolve().parents[3]
_REGISTRY_FILE = _REPO_ROOT / "conformance" / "registry" / "signature-algorithms.json"
_ENVELOPE_VECTORS_FILE = _REPO_ROOT / "conformance" / "vectors" / "envelope" / "strict-parsing.json"
_EDDSA_VECTORS_FILE = _REPO_ROOT / "conformance" / "vectors" / "signature" / "eddsa.json"
_DISPATCH_VECTOR_FILE = _REPO_ROOT / "conformance" / "vectors" / "signature" / "dispatch-synthetic-row.json"

_ENVELOPE_VECTORS = (
    json.loads(_ENVELOPE_VECTORS_FILE.read_text(encoding="utf-8"))["vectors"]
    if _ENVELOPE_VECTORS_FILE.is_file()
    else []
)
_EDDSA_VECTORS = (
    json.loads(_EDDSA_VECTORS_FILE.read_text(encoding="utf-8"))["vectors"] if _EDDSA_VECTORS_FILE.is_file() else []
)


def make_unit(**kwargs) -> KnowledgeUnit:
    defaults = dict(
        id="doc",
        path="doc.md",
        intent="test",
        scope="global",
        audience=["human", "agent"],
        depends_on=[],
        triggers=[],
    )
    defaults.update(kwargs)
    return KnowledgeUnit(**defaults)


def sign_manifest(manifest_path: Path, key_id: str = "test-key-1") -> dict:
    private_key = Ed25519PrivateKey.generate()
    public_key = private_key.public_key()
    manifest_bytes = manifest_path.read_bytes()
    signature = private_key.sign(manifest_bytes)
    public_key_der = public_key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
    sig = {
        "key_id": key_id,
        "algorithm": "EdDSA",
        "public_key": base64.b64encode(public_key_der).decode("ascii"),
        "signature": base64.b64encode(signature).decode("ascii"),
    }
    manifest_path.with_name(manifest_path.name + ".sig").write_text(json.dumps(sig))
    return sig


def sign_entry(manifest_bytes: bytes, key_id: str) -> dict:
    """Like sign_manifest, but returns a signature-envelope member dict
    (RFC-0032 §3.2 shape) without writing a file -- for building a top-level
    envelope and additional_signatures entries (RFC-0032 §6) by hand, each
    over its own independent key."""
    private_key = Ed25519PrivateKey.generate()
    public_key = private_key.public_key()
    signature = private_key.sign(manifest_bytes)
    public_key_der = public_key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
    return {
        "key_id": key_id,
        "algorithm": "EdDSA",
        "public_key": base64.b64encode(public_key_der).decode("ascii"),
        "signature": base64.b64encode(signature).decode("ascii"),
    }


class TestIsNeverLoadKind:
    def test_true_for_skill_service_executable(self):
        assert is_never_load_kind("skill") is True
        assert is_never_load_kind("service") is True
        assert is_never_load_kind("executable") is True

    def test_false_for_knowledge_or_none(self):
        assert is_never_load_kind("knowledge") is False
        assert is_never_load_kind(None) is False


class TestVerifyUnitContentHash:
    def test_absent_when_no_content_hash_declared(self, tmp_path):
        f = tmp_path / "doc.md"
        f.write_text("hello")
        unit = make_unit()
        assert verify_unit_content_hash(unit, f).status == "absent"

    def test_verified_when_hash_matches(self, tmp_path):
        f = tmp_path / "doc.md"
        f.write_text("hello world")
        import hashlib

        digest = hashlib.sha256(b"hello world").hexdigest()
        unit = make_unit(content_hash=ContentHash(algorithm="sha256", value=digest))
        assert verify_unit_content_hash(unit, f).status == "verified"

    def test_mismatch_when_file_tampered_after_signing(self, tmp_path):
        f = tmp_path / "doc.md"
        f.write_text("original content")
        import hashlib

        original_digest = hashlib.sha256(b"original content").hexdigest()
        unit = make_unit(content_hash=ContentHash(algorithm="sha256", value=original_digest))

        f.write_text("tampered content")
        result = verify_unit_content_hash(unit, f)
        assert result.status == "mismatch"
        assert result.expected == original_digest
        assert result.observed != original_digest


class TestVerifyManifestSignature:
    def test_unsigned_when_no_sig_file(self, tmp_path):
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        status = verify_manifest_signature(manifest_path, tmp_path / "nonexistent-keys.yaml")
        assert status.tier == "unsigned"

    def test_trusted_when_signature_valid_and_key_allowlisted(self, tmp_path):
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        sig = sign_manifest(manifest_path)

        keys_path = tmp_path / "trusted-keys.yaml"
        keys_path.write_text(
            f'keys:\n  - key_id: {sig["key_id"]}\n    public_key: "{sig["public_key"]}"\n'
        )

        status = verify_manifest_signature(manifest_path, keys_path)
        assert status.tier == "trusted"

    def test_known_when_signature_valid_but_key_not_allowlisted(self, tmp_path):
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        sign_manifest(manifest_path)

        status = verify_manifest_signature(manifest_path, tmp_path / "nonexistent-keys.yaml")
        assert status.tier == "known"

    def test_fails_closed_when_manifest_edited_after_signing(self, tmp_path):
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        sig = sign_manifest(manifest_path)

        keys_path = tmp_path / "trusted-keys.yaml"
        keys_path.write_text(
            f'keys:\n  - key_id: {sig["key_id"]}\n    public_key: "{sig["public_key"]}"\n'
        )

        # Attacker edits the manifest after it was signed, without re-signing.
        manifest_path.write_text("project: x\nunits:\n  - id: injected\n")

        status = verify_manifest_signature(manifest_path, keys_path)
        assert status.tier == "failed"

    def test_fails_closed_on_unparseable_sig_file(self, tmp_path):
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        manifest_path.with_name(manifest_path.name + ".sig").write_text(": not valid yaml : :")

        status = verify_manifest_signature(manifest_path, tmp_path / "nonexistent-keys.yaml")
        assert status.tier == "failed"

    def test_fails_closed_on_cryptographically_valid_non_eddsa_signature(self, tmp_path):
        # RFC-0018 S4.2 makes EdDSA the only mandatory-to-implement algorithm. A manifest
        # "signed" with an otherwise-valid ECDSA P-256 signature must never reach "known"
        # or "trusted", even though the cryptography itself checks out, and even though
        # the .sig file dishonestly claims algorithm: EdDSA -- the declared algorithm field
        # is attacker-controlled, so the actual key type must be checked too. This is the
        # same gap found and fixed in the TypeScript bridge on 2026-12-08
        # (bridge/typescript/src/integrity.ts): Python's isinstance(Ed25519PublicKey) check
        # already closes it here, confirmed by this test.
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        manifest_bytes = manifest_path.read_bytes()

        private_key = ec.generate_private_key(ec.SECP256R1())
        public_key = private_key.public_key()
        signature = private_key.sign(manifest_bytes, ec.ECDSA(hashes.SHA256()))
        public_key_der = public_key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
        sig = {
            "key_id": "p256-key-1",
            "algorithm": "EdDSA",  # claimed algorithm; the key itself is P-256, not Ed25519
            "public_key": base64.b64encode(public_key_der).decode("ascii"),
            "signature": base64.b64encode(signature).decode("ascii"),
        }
        manifest_path.with_name(manifest_path.name + ".sig").write_text(json.dumps(sig))

        status = verify_manifest_signature(manifest_path, tmp_path / "nonexistent-keys.yaml")
        assert status.tier == "failed"

    def test_fails_closed_on_unrecognized_key_oid_instead_of_raising(self, tmp_path):
        # PQC design review, gate G3 (§0 item 10 / Appendix, probe Q2): with
        # `cryptography` >= 47, load_der_public_key raises UnsupportedAlgorithm
        # (instead of < 47's ValueError) for an SPKI whose algorithm OID the
        # installed library does not recognise at all -- not merely "not Ed25519",
        # but an OID it has no key class for. Before the fix, nothing in
        # _verify_detached_sig caught that exception type, so it propagated out of
        # verify_manifest_signature as an uncaught exception instead of the normal
        # tier="failed" result every other verification failure in this function
        # produces. The envelope is otherwise syntactically valid and claims
        # algorithm: EdDSA (an attacker-controlled field, same as the P-256/RSA
        # cases above), so it passes the early algorithm-string check and reaches
        # the key parser.
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")

        # Hand-built DER SubjectPublicKeyInfo: SEQUENCE { AlgorithmIdentifier {
        # OID 1.2.3.4.5.6.7 (an arbitrary, unregistered arc -- not a key type any
        # version of `cryptography` implements) }, BIT STRING (32 zero bytes,
        # key-shaped padding only) }. Syntactically valid ASN.1; semantically an
        # algorithm OID no installed cryptography version can map to a key class.
        oid = bytes([0x06, 0x06, 0x2A, 0x03, 0x04, 0x05, 0x06, 0x07])
        algorithm_identifier = bytes([0x30, len(oid)]) + oid
        bit_string_content = bytes([0x00]) + bytes(32)
        bit_string = bytes([0x03, len(bit_string_content)]) + bit_string_content
        body = algorithm_identifier + bit_string
        unknown_oid_spki = bytes([0x30, len(body)]) + body

        sig = {
            "key_id": "unknown-oid-key-1",
            "algorithm": "EdDSA",  # claimed; the key's own OID is unrecognized, not Ed25519
            "public_key": base64.b64encode(unknown_oid_spki).decode("ascii"),
            "signature": base64.b64encode(b"\x00" * 64).decode("ascii"),
        }
        manifest_path.with_name(manifest_path.name + ".sig").write_text(json.dumps(sig))

        # Must not raise -- this call itself is the regression check.
        status = verify_manifest_signature(manifest_path, tmp_path / "nonexistent-keys.yaml")
        assert status.tier == "failed"

    def test_fails_closed_on_unsupported_algorithm_regardless_of_cryptography_version(
        self, tmp_path, monkeypatch
    ):
        # Pins the fix to the specific exception type named in the PQC design
        # review (G3): `cryptography` >= 47 raises
        # cryptography.exceptions.UnsupportedAlgorithm for an unrecognized SPKI
        # OID, not ValueError. The installed test-environment `cryptography`
        # version determines which exception the real parser raises (see the
        # hand-built-key test above); this test forces UnsupportedAlgorithm
        # directly so the catch is verified on every `cryptography` version this
        # suite happens to run under, not just whichever one is installed here.
        import kcp_mcp.integrity as integrity_module

        def _raise_unsupported_algorithm(*_args, **_kwargs):
            raise UnsupportedAlgorithm("Unknown key type: 1.2.3.4.5.6.7")

        monkeypatch.setattr(
            integrity_module, "load_der_public_key", _raise_unsupported_algorithm
        )

        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        sig = {
            "key_id": "unknown-oid-key-2",
            "algorithm": "EdDSA",
            "public_key": base64.b64encode(b"\x00" * 44).decode("ascii"),
            "signature": base64.b64encode(b"\x00" * 64).decode("ascii"),
        }
        manifest_path.with_name(manifest_path.name + ".sig").write_text(json.dumps(sig))

        status = verify_manifest_signature(manifest_path, tmp_path / "nonexistent-keys.yaml")
        assert status.tier == "failed"

    def test_fails_closed_when_algorithm_field_declares_non_eddsa_value(self, tmp_path):
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        manifest_bytes = manifest_path.read_bytes()

        private_key = generate_rsa_key(public_exponent=65537, key_size=2048)
        public_key = private_key.public_key()
        signature = private_key.sign(manifest_bytes, padding.PKCS1v15(), hashes.SHA256())
        public_key_der = public_key.public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
        sig = {
            "key_id": "rsa-key-1",
            "algorithm": "RS256",
            "public_key": base64.b64encode(public_key_der).decode("ascii"),
            "signature": base64.b64encode(signature).decode("ascii"),
        }
        manifest_path.with_name(manifest_path.name + ".sig").write_text(json.dumps(sig))

        status = verify_manifest_signature(manifest_path, tmp_path / "nonexistent-keys.yaml")
        assert status.tier == "failed"


class TestStrictEnvelopeParsing:
    """RFC-0032 §3.3/§6.2 ground truth, from the shared vectors file
    conformance/vectors/envelope/strict-parsing.json (§10 'Envelope
    vectors'): one vector per strictness rule. Each vector is the raw,
    base64-encoded byte content of a hypothetical <manifest>.sig file --
    decoded and fed to the parser as bytes, never re-encoded as text first,
    since several vectors are deliberately not valid UTF-8."""

    @pytest.mark.parametrize("vector", _ENVELOPE_VECTORS, ids=lambda v: v["name"])
    def test_vector_matches_expected_parse_result(self, vector):
        raw = base64.b64decode(vector["sig_file_base64"])
        if vector["expect"] == "valid":
            _strict_parse_envelope(raw)  # must not raise
        else:
            assert vector["expect"] == "malformed"
            with pytest.raises(EnvelopeError):
                _strict_parse_envelope(raw)

    def test_vectors_file_was_found(self):
        assert _ENVELOPE_VECTORS, f"no envelope vectors found at {_ENVELOPE_VECTORS_FILE}"

    def test_empty_additional_signatures_array_is_absent_even_under_non_eddsa_top_level(self):
        # Conformance-review nit (2026-12-08): §6.2 says "An empty array is
        # permitted and is the same as an absent member" -- unconditionally,
        # not only under a top-level EdDSA envelope. Rule 1 (additional_
        # signatures only permitted under top-level EdDSA) is a rule about
        # the container's *content*, so it must not fire on an empty
        # container. No vector in strict-parsing.json exercises this exact
        # combination (its only non-EdDSA-top + additional_signatures vector
        # uses a non-empty array), so this is a Python-local regression test
        # rather than a change to the shared vectors file, which other
        # bridges' suites also run against.
        envelope = {
            "key_id": "k1",
            "algorithm": "FOOBAR",  # not EdDSA, and not a registered algorithm either
            "public_key": base64.b64encode(b"\x00" * 44).decode("ascii"),
            "signature": base64.b64encode(b"\x00" * 64).decode("ascii"),
            "additional_signatures": [],
        }
        _strict_parse_envelope(json.dumps(envelope).encode("utf-8"))  # must not raise


class TestAlgorithmRegistryTable:
    """RFC-0032 §4.5: 'Each implementation has a test that compares its
    table, row by row, with the shared registry file, for every row it
    claims to support.'"""

    def test_matches_shared_registry_file(self):
        shared_rows = {row["name"]: row for row in json.loads(_REGISTRY_FILE.read_text(encoding="utf-8"))}
        assert shared_rows, f"no rows found at {_REGISTRY_FILE}"
        # RFC-0032 §4.5: "a test that compares its table, row by row, with
        # the shared registry file, for every row it claims to support" --
        # not a whole-file equality. Since RFC-0033 the shared file can have
        # rows this bridge doesn't (yet) implement (ML-DSA-65-Ed25519, PRs
        # B3-B5): REGISTRY MAY be a strict subset of the file's rows,
        # capability-gated, but every row REGISTRY does have MUST be in the
        # file and byte-identical to it -- no silent divergence on what IS
        # implemented, and REGISTRY must never claim a row the file doesn't
        # have (that would be a superset).
        for name, implemented in REGISTRY.items():
            assert name in shared_rows, f"{name!r} is in this implementation's table but not in the shared registry"
            implemented_row = {
                field: value
                for field, value in implemented.items()
                if field not in _REGISTRY_IMPLEMENTATION_ONLY_FIELDS
            }
            assert implemented_row == shared_rows[name], f"{name!r} row diverges from {_REGISTRY_FILE}"

    def test_every_row_has_an_implemented_construction(self):
        # §4.5 / §5.2: an algorithm whose row is registered but whose
        # construction has no entry in _CONSTRUCTIONS must still fail
        # closed (_verify_candidate.get(...) is None -> False), never raise
        # KeyError. This test pins the *registry* side of that contract: it
        # fails the moment a row is added here without a matching
        # _CONSTRUCTIONS entry, which is exactly the one-line omission a
        # future Track B PR could otherwise make silently.
        for name, row in REGISTRY.items():
            assert row["construction"] in _CONSTRUCTIONS, (
                f"{name!r} declares construction {row['construction']!r} with no entry in "
                "_CONSTRUCTIONS -- _verify_candidate would fail closed at verify time, but "
                "this gap should be caught here instead of waiting for a signature to arrive"
            )


class TestRegistryDispatch:
    """RFC-0032 §10 'Dispatch test' / §4.6, from conformance/vectors/signature/
    dispatch-synthetic-row.json: proves the algorithm NAME selects the row
    (not the construction alone), and that the row's declared constants are
    actually enforced. 'X-KCP-TEST' must never be a row in the real,
    production registry -- only ever in a test-only table passed by hand."""

    @pytest.fixture(scope="class")
    @classmethod
    def vector(cls):
        return json.loads(_DISPATCH_VECTOR_FILE.read_text(encoding="utf-8"))

    @staticmethod
    def _row_with_prefix_bytes(row_data: dict) -> dict:
        return {**row_data, "spki_prefix": bytes.fromhex(row_data["spki_prefix_hex"])}

    def test_verifies_under_test_only_table(self, vector):
        row = self._row_with_prefix_bytes(vector["test_only_registry_row"])
        message = base64.b64decode(vector["message_b64"])
        assert _verify_candidate(row, vector["candidate"], message) is True

    def test_x_kcp_test_is_not_a_production_row(self, vector):
        assert vector["candidate"]["algorithm"] not in REGISTRY

    def test_refused_on_length_under_mutated_test_table(self, vector):
        mutated = dict(vector["test_only_registry_row"])
        mutated["signature_len"] = 63
        row = self._row_with_prefix_bytes(mutated)
        message = base64.b64decode(vector["message_b64"])
        assert _verify_candidate(row, vector["candidate"], message) is False

    def test_fails_closed_on_registered_construction_with_no_dispatch_entry(self, vector):
        # Security-review finding (2026-12-08): a REGISTRY row naming a
        # construction absent from _CONSTRUCTIONS must fail closed, not
        # raise KeyError -- the exact "registered but not implemented in
        # this runtime" case RFC-0032 §4.5/§5.2 anticipates for a future
        # Track B row. Mutates the test-only row's construction name to one
        # that is guaranteed not to be in the real dispatch table.
        mutated = dict(vector["test_only_registry_row"])
        mutated["construction"] = "not-a-real-construction"
        row = self._row_with_prefix_bytes(mutated)
        message = base64.b64decode(vector["message_b64"])
        assert _verify_candidate(row, vector["candidate"], message) is False


class TestEddsaSignatureVectors:
    """Function-level Ed25519 vectors (conformance/vectors/signature/eddsa.json),
    run through the real dispatch function with the production EdDSA row."""

    @pytest.mark.parametrize("vector", _EDDSA_VECTORS, ids=lambda v: v["name"])
    def test_vector_matches_expected_result(self, vector):
        row = REGISTRY[vector["algorithm"]]
        message = base64.b64decode(vector["message_b64"])
        candidate = {"public_key": vector["public_key"], "signature": vector["signature"]}
        result = _verify_candidate(row, candidate, message)
        assert result is (vector["expect"] == "valid")

    def test_vectors_file_was_found(self):
        assert _EDDSA_VECTORS, f"no eddsa vectors found at {_EDDSA_VECTORS_FILE}"


class TestAllowlistBinding:
    """RFC-0032 §5.3: allowlist standing requires key_id, algorithm AND
    public_key to all equal one allowlist entry -- the three fields are one
    unit, not key_id+public_key alone."""

    def test_mismatched_algorithm_in_allowlist_entry_yields_known_not_trusted(self, tmp_path):
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        sig = sign_manifest(manifest_path)

        # key_id and public_key match the signature; algorithm does not.
        # RFC-0032 §5.3 must not grant standing on two fields out of three.
        keys_path = tmp_path / "trusted-keys.yaml"
        keys_path.write_text(
            f'keys:\n  - key_id: {sig["key_id"]}\n    algorithm: SomeOtherAlgorithm\n'
            f'    public_key: "{sig["public_key"]}"\n'
        )

        status = verify_manifest_signature(manifest_path, keys_path)
        assert status.tier == "known"

    def test_explicit_eddsa_algorithm_in_allowlist_entry_still_binds(self, tmp_path):
        # An entry that spells `algorithm: EdDSA` out explicitly (forward
        # compatibility, RFC-0032 §7) must bind exactly like one that omits
        # the field.
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        sig = sign_manifest(manifest_path)

        keys_path = tmp_path / "trusted-keys.yaml"
        keys_path.write_text(
            f'keys:\n  - key_id: {sig["key_id"]}\n    algorithm: EdDSA\n    public_key: "{sig["public_key"]}"\n'
        )

        status = verify_manifest_signature(manifest_path, keys_path)
        assert status.tier == "trusted"

    def test_allowlist_binding_is_unit_level_not_just_key_id(self):
        candidate = {"key_id": "k1", "algorithm": "EdDSA", "public_key": "PK=="}
        allowlist = [{"key_id": "k1", "algorithm": "ML-DSA-65-Ed25519", "public_key": "PK=="}]
        assert _has_allowlist_standing(candidate, allowlist) is False

    def test_allowlist_entry_without_algorithm_field_is_read_as_eddsa(self):
        candidate = {"key_id": "k1", "algorithm": "EdDSA", "public_key": "PK=="}
        allowlist = [{"key_id": "k1", "public_key": "PK=="}]  # no `algorithm` member at all
        assert _has_allowlist_standing(candidate, allowlist) is True


class TestAdditionalSignatures:
    """RFC-0032 §6: one envelope may carry more than one signature over the
    same manifest."""

    def test_second_key_reaches_trusted_when_only_it_is_allowlisted(self, tmp_path):
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        manifest_bytes = manifest_path.read_bytes()

        top = sign_entry(manifest_bytes, "top-key")
        additional = sign_entry(manifest_bytes, "second-key")
        envelope = dict(top, additional_signatures=[additional])
        manifest_path.with_name("knowledge.yaml.sig").write_text(json.dumps(envelope))

        # Only the second key is allowlisted -- the top-level key has no
        # standing on its own, yet the manifest must still reach "trusted"
        # through the additional candidate (RFC-0032 §5.4/§9.3).
        keys_path = tmp_path / "trusted-keys.yaml"
        keys_path.write_text(
            f'keys:\n  - key_id: {additional["key_id"]}\n    public_key: "{additional["public_key"]}"\n'
        )

        status = verify_manifest_signature(manifest_path, keys_path)
        assert status.tier == "trusted"
        assert status.key_id == additional["key_id"]

    def test_fails_closed_when_an_implemented_additional_entry_does_not_verify(self, tmp_path):
        # RFC-0032 §6.3: "Every additional entry whose algorithm the
        # verifier implements is verified. If one of them fails ... the
        # tier is failed" -- even though the top-level signature is fine.
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        manifest_bytes = manifest_path.read_bytes()

        top = sign_entry(manifest_bytes, "top-key")
        broken_additional = sign_entry(manifest_bytes, "broken-key")
        broken_additional["signature"] = base64.b64encode(b"\x00" * 64).decode("ascii")
        envelope = dict(top, additional_signatures=[broken_additional])
        manifest_path.with_name("knowledge.yaml.sig").write_text(json.dumps(envelope))

        keys_path = tmp_path / "trusted-keys.yaml"
        keys_path.write_text(f'keys:\n  - key_id: {top["key_id"]}\n    public_key: "{top["public_key"]}"\n')

        status = verify_manifest_signature(manifest_path, keys_path)
        assert status.tier == "failed"

    def test_unsupported_additional_algorithm_is_surfaced_not_silently_dropped(self, tmp_path, capsys):
        # RFC-0032 §6.3: an additional entry whose algorithm this verifier
        # does not implement is recorded as unsupported and surfaced (a
        # stderr warning, for a bridge) -- never dropped silently, and never
        # fatal on its own; the top-level signature still determines the tier.
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        manifest_bytes = manifest_path.read_bytes()

        top = sign_entry(manifest_bytes, "top-key")
        unsupported = {
            "key_id": "future-key",
            "algorithm": "ML-DSA-65-Ed25519",  # not a Track-A row; Track B registers it later
            "public_key": base64.b64encode(b"\x00" * 44).decode("ascii"),
            "signature": base64.b64encode(b"\x00" * 64).decode("ascii"),
        }
        envelope = dict(top, additional_signatures=[unsupported])
        manifest_path.with_name("knowledge.yaml.sig").write_text(json.dumps(envelope))

        keys_path = tmp_path / "trusted-keys.yaml"
        keys_path.write_text(f'keys:\n  - key_id: {top["key_id"]}\n    public_key: "{top["public_key"]}"\n')

        status = verify_manifest_signature(manifest_path, keys_path)
        assert status.tier == "trusted"
        assert status.key_id == top["key_id"]
        assert "future-key" in capsys.readouterr().err

    def test_additional_signatures_rejected_under_non_eddsa_top_level(self, tmp_path):
        # RFC-0032 §6.2 rule 1: the container is only permitted under a
        # top-level EdDSA envelope -- the whole envelope is malformed
        # otherwise, not just the container.
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        manifest_bytes = manifest_path.read_bytes()

        fake_top = {
            "key_id": "top-key",
            "algorithm": "ML-DSA-65-Ed25519",
            "public_key": base64.b64encode(b"\x00" * 44).decode("ascii"),
            "signature": base64.b64encode(b"\x00" * 64).decode("ascii"),
        }
        additional = sign_entry(manifest_bytes, "second-key")
        envelope = dict(fake_top, additional_signatures=[additional])
        manifest_path.with_name("knowledge.yaml.sig").write_text(json.dumps(envelope))

        status = verify_manifest_signature(manifest_path, tmp_path / "nonexistent-keys.yaml")
        assert status.tier == "failed"

    def test_empty_additional_signatures_array_is_same_as_absent(self, tmp_path):
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        manifest_bytes = manifest_path.read_bytes()
        top = sign_entry(manifest_bytes, "top-key")
        envelope = dict(top, additional_signatures=[])
        manifest_path.with_name("knowledge.yaml.sig").write_text(json.dumps(envelope))

        keys_path = tmp_path / "trusted-keys.yaml"
        keys_path.write_text(f'keys:\n  - key_id: {top["key_id"]}\n    public_key: "{top["public_key"]}"\n')

        status = verify_manifest_signature(manifest_path, keys_path)
        assert status.tier == "trusted"
