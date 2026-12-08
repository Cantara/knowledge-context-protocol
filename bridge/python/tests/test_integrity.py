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
    is_never_load_kind,
    verify_manifest_signature,
    verify_unit_content_hash,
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
