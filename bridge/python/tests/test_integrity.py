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

import kcp_mcp.integrity as integrity_module
from kcp_mcp.integrity import (
    REGISTRY,
    EnvelopeError,
    _CONSTRUCTIONS,
    _CONSTRUCTION_SELF_TESTS,
    _has_allowlist_standing,
    _mldsa_ed25519_self_test,
    _REGISTRY_IMPLEMENTATION_ONLY_FIELDS,
    _strict_parse_envelope,
    _verify_candidate,
    _verify_rfc10073_mldsa_ed25519,
    is_algorithm_implemented,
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
_MLDSA_ED25519_VECTORS_FILE = _REPO_ROOT / "conformance" / "vectors" / "signature" / "ml-dsa-65-ed25519.json"

_ENVELOPE_VECTORS = (
    json.loads(_ENVELOPE_VECTORS_FILE.read_text(encoding="utf-8"))["vectors"]
    if _ENVELOPE_VECTORS_FILE.is_file()
    else []
)
_EDDSA_VECTORS = (
    json.loads(_EDDSA_VECTORS_FILE.read_text(encoding="utf-8"))["vectors"] if _EDDSA_VECTORS_FILE.is_file() else []
)
_MLDSA_ED25519_VECTORS = (
    json.loads(_MLDSA_ED25519_VECTORS_FILE.read_text(encoding="utf-8"))["vectors"]
    if _MLDSA_ED25519_VECTORS_FILE.is_file()
    else []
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
            # Any name with no REGISTRY row at all, so this candidate is
            # "unsupported" (§6.3) rather than "implemented and failing"
            # (§5.1, fatal). Was "ML-DSA-65-Ed25519" before RFC-0033 (PR B3)
            # gave that name a REGISTRY row in THIS bridge -- these 44 zero
            # bytes are not a valid ML-DSA-65-Ed25519 key under that row
            # (wrong prefix, wrong length), so once the row exists this
            # candidate is "implemented but fails verification", which
            # RFC-0032 §5.1 makes fatal, not "unsupported": the premise this
            # test exercises needs a name that stays unregistered.
            "algorithm": "ML-DSA-87",  # RFC-0033 §14 Decision 2: explicitly out of scope, never registered here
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


class TestMldsaEd25519SignatureVectors:
    """Function-level vectors (conformance/vectors/signature/ml-dsa-65-ed25519.json,
    RFC-0033 §3-§4 / §12, §13 C26) for construction `rfc10073-mldsa-ed25519`, run
    through _verify_rfc10073_mldsa_ed25519 directly -- all 26 vectors: the two real
    KCP signatures, every rejection RFC-0033 §4.4 lists, and the RFC 10073 Appendix E
    vectors (an oracle this repository did not write) under their own context and
    under the wrong one.

    Each vector's `context_b64` is a TEST INPUT ONLY (the file's own $schema_note):
    a production verifier always uses the registry row's application context,
    KCP-MANIFEST-SIG-V1, and has no way to be given another -- _CONSTRUCTIONS
    dispatch (_verify_candidate) never supplies anything but (public_key, message,
    signature). Passing a vector's own context_b64 here, through the keyword-only
    `application_context` parameter nothing else in this codebase can reach, is
    what lets this same function be checked against RFC 10073's own vectors."""

    @pytest.mark.parametrize("vector", _MLDSA_ED25519_VECTORS, ids=lambda v: v["name"])
    def test_vector_matches_expected_result(self, vector):
        public_key = base64.b64decode(vector["public_key"])
        message = base64.b64decode(vector["message_b64"])
        signature = base64.b64decode(vector["signature"])
        context = base64.b64decode(vector["context_b64"])
        result = _verify_rfc10073_mldsa_ed25519(public_key, message, signature, application_context=context)
        assert result is (vector["expect"] == "valid"), vector["name"]

    def test_vectors_file_was_found(self):
        assert _MLDSA_ED25519_VECTORS, f"no ML-DSA-65-Ed25519 vectors found at {_MLDSA_ED25519_VECTORS_FILE}"

    def test_vectors_file_has_26_vectors(self):
        # RFC-0033 §13: "26 function-level vectors". Pins the count so a
        # future edit to the shared file that silently drops a vector is
        # caught here, not just by a smaller-than-expected parametrize run.
        assert len(_MLDSA_ED25519_VECTORS) == 26

    def test_production_dispatch_matches_the_direct_call_for_the_kcp_vectors(self):
        # The two vectors whose context_b64 IS KCP-MANIFEST-SIG-V1 (the two
        # real KCP signatures) must give the same answer run through the
        # REAL registry row and _verify_candidate as run directly above --
        # proving the registered row's own params agree with this
        # construction's hardcoded constants, not just that the construction
        # is correct in isolation.
        row = REGISTRY["ML-DSA-65-Ed25519"]
        for name in ("kcp-valid", "kcp-valid-signed-with-node-crypto"):
            vector = next(v for v in _MLDSA_ED25519_VECTORS if v["name"] == name)
            candidate = {"public_key": vector["public_key"], "signature": vector["signature"]}
            message = base64.b64decode(vector["message_b64"])
            assert _verify_candidate(row, candidate, message) is True, name


class TestMldsaEd25519SelfTest:
    """RFC-0033 §4.5: the known-answer self-test that decides 'implemented
    in the current runtime', and is_algorithm_implemented()'s use of it."""

    def test_self_test_passes_on_this_runtime(self):
        # This repo's floor is cryptography>=48.0.0 (pyproject.toml); on any
        # environment meeting it, all three §4.5 checks must hold.
        assert _mldsa_ed25519_self_test() is True

    def test_is_algorithm_implemented_true_for_the_registered_row(self):
        assert is_algorithm_implemented("ML-DSA-65-Ed25519") is True

    def test_registered_in_the_shared_construction_dispatch_table(self):
        # RFC-0033 §4.5 / conformance/README.md: capability comes from the
        # SAME map _verify_candidate dispatches through, never a second,
        # independently maintained list.
        assert _CONSTRUCTIONS["rfc10073-mldsa-ed25519"] is _verify_rfc10073_mldsa_ed25519
        assert _CONSTRUCTION_SELF_TESTS["rfc10073-mldsa-ed25519"] is _mldsa_ed25519_self_test

    def test_self_test_fails_if_the_positive_vector_itself_is_tampered(self, monkeypatch):
        # Pins the self-test's own sensitivity: feed it a public key that is
        # not the one its stored valid signature was made for, and it must
        # report False, not raise and not pass by accident.
        from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA65PrivateKey

        bogus_key = base64.b64encode(MLDSA65PrivateKey.generate().public_key().public_bytes_raw()).decode("ascii")
        monkeypatch.setattr(integrity_module, "_MLDSA_ED25519_SELF_TEST_PUBLIC_KEY_B64", bogus_key, raising=False)
        # The stored key is a full SPKI-prefixed composite key, not a raw
        # ML-DSA-only key, so this isn't expected to parse as a valid
        # composite at all -- the point is only that it must not silently
        # verify, by construction (prefix check) or otherwise.
        assert _mldsa_ed25519_self_test() is False


class TestQuantumSafeCapabilityGating:
    """RFC-0033 §4.5/§5.1/§6.3: a REGISTRY row whose construction is in
    _CONSTRUCTIONS but whose self-test does NOT pass on this runtime must be
    treated exactly like an unregistered algorithm name by
    verify_manifest_signature -- fatal if it is the top-level candidate
    (§5.2, never skipped), unsupported-and-surfaced (never fatal on its own)
    if it is an additional one (§6.3). This is what tells "registered but
    not implemented here" (not this runtime's fault, §10.4) apart from
    "registered, implemented, and the signature is simply wrong" (fatal
    either way, §5.1) -- a real ML-DSA-65-Ed25519 signature is used in both
    tests below specifically so a bug that fell back to "attempt
    verification anyway" would still see a VALID signature, and so could
    only be caught by checking the tier/fatality, not by a signature
    happening to fail."""

    _KCP_VALID_VECTOR = next(v for v in _MLDSA_ED25519_VECTORS if v["name"] == "kcp-valid") if _MLDSA_ED25519_VECTORS else None

    @pytest.fixture
    def force_mldsa_ed25519_unimplemented(self, monkeypatch):
        """Simulates a runtime whose self-test fails (old `cryptography`,
        RFC-0033 §4.5) WITHOUT touching REGISTRY or _CONSTRUCTIONS -- both
        still declare the row, exactly as this module's source always does
        regardless of the installed library version."""
        monkeypatch.setitem(_CONSTRUCTION_SELF_TESTS, "rfc10073-mldsa-ed25519", lambda: False)
        integrity_module._capability_cache.clear()
        yield
        integrity_module._capability_cache.clear()

    def test_top_level_hybrid_only_is_failed_not_verification_attempted(
        self, tmp_path, force_mldsa_ed25519_unimplemented
    ):
        vector = self._KCP_VALID_VECTOR
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_bytes(base64.b64decode(vector["message_b64"]))
        sig = {
            "key_id": "conformance-key-pq-1",
            "algorithm": "ML-DSA-65-Ed25519",
            "public_key": vector["public_key"],
            "signature": vector["signature"],
        }
        manifest_path.with_name("knowledge.yaml.sig").write_text(json.dumps(sig))

        status = verify_manifest_signature(manifest_path, tmp_path / "nonexistent-keys.yaml")
        assert status.tier == "failed"
        assert "unimplemented" in status.reason

    def test_additional_entry_is_unsupported_not_fatal_when_self_test_fails(
        self, tmp_path, capsys, force_mldsa_ed25519_unimplemented
    ):
        vector = self._KCP_VALID_VECTOR
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_bytes(base64.b64decode(vector["message_b64"]))
        manifest_bytes = manifest_path.read_bytes()

        top = sign_entry(manifest_bytes, "top-key")
        additional = {
            "key_id": "conformance-key-pq-1",
            "algorithm": "ML-DSA-65-Ed25519",
            "public_key": vector["public_key"],
            "signature": vector["signature"],
        }
        envelope = dict(top, additional_signatures=[additional])
        manifest_path.with_name("knowledge.yaml.sig").write_text(json.dumps(envelope))

        keys_path = tmp_path / "trusted-keys.yaml"
        keys_path.write_text(f'keys:\n  - key_id: {top["key_id"]}\n    public_key: "{top["public_key"]}"\n')

        status = verify_manifest_signature(manifest_path, keys_path)
        assert status.tier == "trusted"
        assert status.key_id == top["key_id"]
        assert "conformance-key-pq-1" in capsys.readouterr().err


class TestQuantumSafeDeterminingCandidate:
    """RFC-0033 §5.4 (revising RFC-0032 §5.4): the candidate that
    determines the tier/report is the first verified candidate, envelope
    order, that has allowlist standing AND is quantum-safe -- even when an
    earlier (top-level) candidate also has standing. This bridge has no
    scope pin to enforce (RFC-0033 §6.5 confines the pin itself to the
    renderer), but must still rank candidates the same way `kcp render`
    does, so `SignatureStatus.algorithm`/`.quantum_safe` agree across every
    implementation for the same envelope -- and must surface them at all,
    which is the other half of what this test class checks."""

    skip_unimplemented = pytest.mark.skipif(
        not is_algorithm_implemented("ML-DSA-65-Ed25519"),
        reason="ML-DSA-65-Ed25519 not implemented on this runtime (RFC-0033 §4.5)",
    )

    @skip_unimplemented
    def test_hybrid_additional_candidate_determines_tier_over_standing_eddsa_top_level(self, tmp_path):
        vector = next(v for v in _MLDSA_ED25519_VECTORS if v["name"] == "kcp-valid")
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_bytes(base64.b64decode(vector["message_b64"]))
        manifest_bytes = manifest_path.read_bytes()

        top = sign_entry(manifest_bytes, "top-key")
        hybrid = {
            "key_id": "pq-key",
            "algorithm": "ML-DSA-65-Ed25519",
            "public_key": vector["public_key"],
            "signature": vector["signature"],
        }
        envelope = dict(top, additional_signatures=[hybrid])
        manifest_path.with_name("knowledge.yaml.sig").write_text(json.dumps(envelope))

        # BOTH keys allowlisted -- the top-level EdDSA key has standing on
        # its own, exactly like the hybrid additional key.
        keys_path = tmp_path / "trusted-keys.yaml"
        keys_path.write_text(
            "keys:\n"
            f'  - key_id: {top["key_id"]}\n    public_key: "{top["public_key"]}"\n'
            f'  - key_id: {hybrid["key_id"]}\n    algorithm: ML-DSA-65-Ed25519\n'
            f'    public_key: "{hybrid["public_key"]}"\n'
        )

        status = verify_manifest_signature(manifest_path, keys_path)
        assert status.tier == "trusted"
        # The hybrid candidate determines the tier, even though it comes
        # SECOND in the envelope and the top-level EdDSA key also has
        # standing on its own.
        assert status.key_id == "pq-key"
        assert status.algorithm == "ML-DSA-65-Ed25519"
        assert status.quantum_safe is True

    @skip_unimplemented
    def test_eddsa_only_reports_quantum_safe_false(self, tmp_path):
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        sig = sign_manifest(manifest_path)
        keys_path = tmp_path / "trusted-keys.yaml"
        keys_path.write_text(f'keys:\n  - key_id: {sig["key_id"]}\n    public_key: "{sig["public_key"]}"\n')

        status = verify_manifest_signature(manifest_path, keys_path)
        assert status.tier == "trusted"
        assert status.algorithm == "EdDSA"
        assert status.quantum_safe is False

    def test_known_tier_also_reports_algorithm_and_quantum_safe(self, tmp_path):
        manifest_path = tmp_path / "knowledge.yaml"
        manifest_path.write_text("project: x\n")
        sign_manifest(manifest_path)  # no allowlist entry at all -> known

        status = verify_manifest_signature(manifest_path, tmp_path / "nonexistent-keys.yaml")
        assert status.tier == "known"
        assert status.algorithm == "EdDSA"
        assert status.quantum_safe is False
