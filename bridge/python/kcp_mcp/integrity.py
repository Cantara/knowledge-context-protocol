"""
KCP bridge content-integrity gate (RFC-0018 / RFC-0019) — Python port.

`kcp render` already verifies a manifest's detached signature, recomputes
per-unit content_hash digests, and fails closed on kind: skill/service/
executable units (NEVER_LOAD_KINDS, S4.3a). None of that ran in the Python
bridge's serving path. This mirrors bridge/typescript/src/integrity.ts and
bridge/java/.../KcpIntegrity.java exactly (same wire format for
<manifest>.sig and trusted-keys.yaml, same tier semantics) — not the full
tier/origin-pinning model, which stays CLI-only.
"""
import base64
import hashlib
from pathlib import Path
from typing import NamedTuple, Optional

import yaml
from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import load_der_public_key

DEFAULT_KEYS_PATH = Path.home() / ".kcp" / "trusted-keys.yaml"

# Governed kinds `kcp render` never marks load-eligible (S4.3a, S16.3 C4).
# No manifest field overrides this.
NEVER_LOAD_KINDS = frozenset({"service", "executable", "skill"})

_HASH_ALGORITHMS = {"sha256": hashlib.sha256, "sha384": hashlib.sha384, "sha512": hashlib.sha512}


def is_never_load_kind(kind: Optional[str]) -> bool:
    return kind is not None and kind in NEVER_LOAD_KINDS


class SignatureStatus(NamedTuple):
    tier: str  # "trusted" | "known" | "unsigned" | "failed"
    key_id: Optional[str] = None
    reason: Optional[str] = None


def _verify_detached_sig(manifest_bytes: bytes, sig: dict) -> bool:
    try:
        public_key_b64 = sig.get("public_key")
        signature_b64 = sig.get("signature")
        if not public_key_b64 or not signature_b64:
            return False
        public_key = load_der_public_key(base64.b64decode(public_key_b64))
        if not isinstance(public_key, Ed25519PublicKey):
            return False
        public_key.verify(base64.b64decode(signature_b64), manifest_bytes)
        return True
    except (InvalidSignature, ValueError, TypeError, UnsupportedAlgorithm):
        # load_der_public_key's failure mode for a key whose SPKI OID it does not
        # recognise is version-dependent: `cryptography` < 47 raises ValueError
        # ("Unknown key type: ..."), >= 47 raises UnsupportedAlgorithm instead
        # (PQC design review, G3 / §0 item 10). Both must land here as an ordinary
        # verification failure, like a bad signature or a malformed key — never
        # propagate past this function.
        return False


def _load_allowlist(keys_path: Path) -> list[dict]:
    if not keys_path.exists():
        return []
    try:
        doc = yaml.safe_load(keys_path.read_text(encoding="utf-8"))
    except yaml.YAMLError:
        return []
    if not isinstance(doc, dict):
        return []
    keys = doc.get("keys")
    return keys if isinstance(keys, list) else []


def verify_manifest_signature(
    manifest_path: Path, keys_path: Path = DEFAULT_KEYS_PATH
) -> SignatureStatus:
    """
    Verify a manifest's detached <manifest>.sig against a trusted-keys
    allowlist (RFC-0018 S4.2 EdDSA profile). Fails closed: a .sig file
    present but invalid or unparseable is "failed", never silently
    ignored. An absent .sig is "unsigned", not an error — matches
    render.ts's no-pinning-info default.
    """
    sig_path = manifest_path.with_name(manifest_path.name + ".sig")
    if not sig_path.exists():
        return SignatureStatus(tier="unsigned")

    try:
        sig = yaml.safe_load(sig_path.read_text(encoding="utf-8"))
        if not isinstance(sig, dict):
            return SignatureStatus(tier="failed", reason="unparseable signature file")
    except yaml.YAMLError as e:
        return SignatureStatus(tier="failed", reason=f"unparseable signature file: {e}")

    key_id = sig.get("key_id")
    algorithm = sig.get("algorithm")
    public_key_b64 = sig.get("public_key")
    signature_b64 = sig.get("signature")

    if algorithm != "EdDSA" or not public_key_b64 or not signature_b64:
        return SignatureStatus(tier="failed", key_id=key_id, reason="malformed signature file")

    manifest_bytes = manifest_path.read_bytes()
    if not _verify_detached_sig(manifest_bytes, sig):
        return SignatureStatus(tier="failed", key_id=key_id, reason="signature verification failed")

    allowlist = _load_allowlist(keys_path)
    trusted = any(
        entry.get("key_id") == key_id and entry.get("public_key") == public_key_b64
        for entry in allowlist
        if isinstance(entry, dict)
    )
    return SignatureStatus(tier="trusted" if trusted else "known", key_id=key_id)


class ContentVerification(NamedTuple):
    status: str  # "verified" | "absent" | "mismatch"
    algorithm: Optional[str] = None
    expected: Optional[str] = None
    observed: Optional[str] = None


def verify_unit_content_hash(unit, resolved_path: Path) -> ContentVerification:
    """
    Recompute a unit's declared content_hash against the bytes on disk
    (RFC-0019 S3.3, C11). A unit with no content_hash is "absent" — not
    an error — but "mismatch" must never be treated as servable: it is
    exactly the manifest-relocation / content-swap signal `kcp render`
    demotes to a stripped pointer for.
    """
    declared = getattr(unit, "content_hash", None)
    if declared is None or not declared.algorithm or not declared.value:
        return ContentVerification(status="absent")

    hasher = _HASH_ALGORITHMS.get(declared.algorithm)
    observed = None
    if hasher is not None:
        try:
            observed = hasher(resolved_path.read_bytes()).hexdigest()
        except OSError:
            observed = None

    if observed is None or observed.lower() != declared.value.lower():
        return ContentVerification(
            status="mismatch", algorithm=declared.algorithm, expected=declared.value, observed=observed
        )
    return ContentVerification(
        status="verified", algorithm=declared.algorithm, expected=declared.value, observed=observed
    )
