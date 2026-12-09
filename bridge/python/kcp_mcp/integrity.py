"""
KCP bridge content-integrity gate (RFC-0018 / RFC-0019 / RFC-0032) — Python port.

`kcp render` already verifies a manifest's detached signature, recomputes
per-unit content_hash digests, and fails closed on kind: skill/service/
executable units (NEVER_LOAD_KINDS, S4.3a). None of that ran in the Python
bridge's serving path. This mirrors bridge/typescript/src/integrity.ts and
bridge/java/.../KcpIntegrity.java exactly (same wire format for
<manifest>.sig and trusted-keys.yaml, same tier semantics) — not the full
tier/origin-pinning model, which stays CLI-only (bridges implement neither
scopes nor origin pinning, RFC-0032 §5.1).

RFC-0032 replaces RFC-0018 §4.2's "detached JWS" description with the format
actually deployed: a strictly-parsed JSON envelope (§3), a closed algorithm
registry expressed as a data table (§4), fail-closed dispatch that never
infers the algorithm from the key (§5.2), allowlist standing bound to
(key_id, algorithm, public_key) together (§5.3), and an optional
additional_signatures container (§6). This module implements all of that for
the one registered algorithm, EdDSA — Track A registers no second algorithm.
"""
import base64
import binascii
import hashlib
import json
import sys
from pathlib import Path
from typing import Callable, NamedTuple, Optional

import yaml
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import load_der_public_key

DEFAULT_KEYS_PATH = Path.home() / ".kcp" / "trusted-keys.yaml"

# Governed kinds `kcp render` never marks load-eligible (S4.3a, S16.3 C4).
# No manifest field overrides this.
NEVER_LOAD_KINDS = frozenset({"service", "executable", "skill"})

_HASH_ALGORITHMS = {"sha256": hashlib.sha256, "sha384": hashlib.sha384, "sha512": hashlib.sha512}

# --------------------------------------------------------------------------
# RFC-0032 §4: the KCP Signature Algorithm Registry.
#
# This is a constant table, not data loaded from disk at run time (§4.5: "An
# implementation MUST NOT load the registry from disk or from the network at
# run time"). It is kept field-for-field identical to the shared,
# machine-readable copy at conformance/registry/signature-algorithms.json —
# tests/test_integrity.py has a test that asserts that equality, as §4.5
# requires ("a test that compares its table, row by row, with the shared
# registry file").
#
# Track A (this PR) registers exactly one row. A later RFC that registers a
# second algorithm adds a row here and, if it needs one, an entry in
# _CONSTRUCTIONS — never a new dispatch path (§4.5: "There is no other
# dispatch, and no step that derives the algorithm from the key").
# --------------------------------------------------------------------------
_EDDSA_SPKI_PREFIX_HEX = "302a300506032b6570032100"


def _verify_ed25519_pure(public_key_der: bytes, message: bytes, signature: bytes) -> bool:
    """RFC-0032 §4.4 `ed25519-pure`: RFC 8032 §5.1.7 verification, pure mode
    (no context, no pre-hash). Dispatch (_verify_candidate) has already
    confirmed public_key_der starts with the registry's fixed prefix and
    has the registry's exact length BEFORE this is ever called — per §4.2,
    that prefix+length check is what actually rules out an unrecognised
    key OID (the Ed25519 SPKI prefix fully encodes its AlgorithmIdentifier,
    so nothing with a different OID can match it); the parse below is a
    second, redundant confirmation using the real library on an input whose
    shape is already known-good, kept so the construction still goes
    through the same `cryptography` call this bridge has always used for
    it (gate PR G3's defensive pattern: ANY exception this raises is still
    caught by _verify_candidate's except Exception, never propagated)."""
    public_key = load_der_public_key(public_key_der)
    if not isinstance(public_key, Ed25519PublicKey):
        return False
    public_key.verify(signature, message)
    return True


_CONSTRUCTIONS = {
    "ed25519-pure": _verify_ed25519_pure,
}

# --------------------------------------------------------------------------
# Capability detection (RFC-0033 §4.5).
#
# "Implemented in the current runtime" MUST come from a known-answer
# self-test, never from a version check or from whether a key merely
# imports (§4.5's two Node builds that import an ML-DSA key fine and still
# get verification wrong, in opposite directions). A construction registers
# its self-test here as a zero-arg callable returning True only if every one
# of its known-answer vectors comes out the way §4.5 requires. A
# construction with no entry (every one today) needs nothing beyond "this
# runtime has a _CONSTRUCTIONS entry for it at all" -- true for
# ed25519-pure wherever `cryptography`'s Ed25519 support exists, so EdDSA
# needs no self-test to stay mandatory-to-implement (RFC-0032 §4.5).
#
# Deliberately generic, not a per-algorithm hardcoded skip list: the PR that
# wires rfc10073-mldsa-ed25519 into _CONSTRUCTIONS and registers its
# self-test here (B3) makes is_algorithm_implemented() start reporting it as
# implemented with no change to any fixture or caller -- the
# capability-gated serving fixtures this PR (B2) adds read exactly this
# function.
_CONSTRUCTION_SELF_TESTS: dict[str, Callable[[], bool]] = {}

_capability_cache: dict[str, bool] = {}


def is_algorithm_implemented(algorithm: str) -> bool:
    """True if `algorithm` is a registered name whose construction this
    runtime can actually run, per the self-test of RFC-0033 §4.5. Memoized:
    a self-test (when one exists) runs at most once per process."""
    cached = _capability_cache.get(algorithm)
    if cached is not None:
        return cached
    row = REGISTRY.get(algorithm)
    if row is None or row["construction"] not in _CONSTRUCTIONS:
        result = False
    else:
        self_test = _CONSTRUCTION_SELF_TESTS.get(row["construction"])
        result = bool(self_test()) if self_test is not None else True
    _capability_cache[algorithm] = result
    return result


REGISTRY: dict[str, dict] = {
    "EdDSA": {
        "name": "EdDSA",
        "quantum_safe": False,
        "spki_prefix_hex": _EDDSA_SPKI_PREFIX_HEX,
        "spki_prefix": bytes.fromhex(_EDDSA_SPKI_PREFIX_HEX),
        "public_key_len": 44,
        "signature_len": 64,
        "construction": "ed25519-pure",
        "params": {},
    },
}

# Members the registry schema itself doesn't carry (derived, implementation-only).
_REGISTRY_IMPLEMENTATION_ONLY_FIELDS = frozenset({"spki_prefix"})

_ADDITIONAL_SIGNATURES_MAX = 4
_MAX_ENVELOPE_BYTES = 65536
_SIGNATURE_MEMBERS = frozenset({"key_id", "algorithm", "public_key", "signature"})


def is_never_load_kind(kind: Optional[str]) -> bool:
    return kind is not None and kind in NEVER_LOAD_KINDS


class SignatureStatus(NamedTuple):
    tier: str  # "trusted" | "known" | "unsigned" | "failed"
    key_id: Optional[str] = None
    reason: Optional[str] = None


class EnvelopeError(ValueError):
    """A <manifest>.sig file violates RFC-0032 §3.3 or §6.2. Always caught
    within this module and turned into tier="failed" — never propagates to
    a caller of verify_manifest_signature()."""


class _DuplicateMember(ValueError):
    """Internal: a JSON object (top-level envelope or an additional_signatures
    element) has the same member name twice. Caught inside _strict_parse and
    re-raised as EnvelopeError (RFC-0032 §3.3 rule 5)."""


def _no_duplicate_object_pairs(pairs: list[tuple[str, object]]) -> dict:
    """object_pairs_hook for json.loads: raises _DuplicateMember instead of
    silently keeping the last occurrence, the json/yaml library default
    RFC-0032 §3.3 rule 5 withdraws permission for. Applied recursively by
    json.loads to every nested object, so this also covers a duplicate
    member inside one additional_signatures element."""
    seen: set[str] = set()
    obj: dict = {}
    for key, value in pairs:
        if key in seen:
            raise _DuplicateMember(f"duplicate member {key!r}")
        seen.add(key)
        obj[key] = value
    return obj


def _is_canonical_base64(value: object) -> bool:
    """RFC-0032 §3.3 rule 7: RFC 4648 §4 standard alphabet, padded, no
    whitespace/line breaks, no other characters — "the test is that
    decoding the string and encoding the result again yields the identical
    string." `validate=True` already rejects the URL-safe alphabet,
    embedded newlines/whitespace and trailing non-alphabet characters; the
    re-encode comparison additionally catches a string that is alphabet- and
    length-valid but not the canonical encoding of its own decoded bytes."""
    if not isinstance(value, str):
        return False
    try:
        raw = value.encode("ascii")
    except UnicodeEncodeError:
        return False
    try:
        decoded = base64.b64decode(raw, validate=True)
    except (binascii.Error, ValueError):
        return False
    return base64.b64encode(decoded) == raw


def _has_signature_value_shape(obj: dict) -> bool:
    """The value-level half of RFC-0032 §3.3 rules 6-7: key_id is non-empty
    and public_key/signature are canonical base64. Assumes the caller has
    already confirmed key_id/public_key/signature are present and are
    strings — shared between the top-level envelope (_strict_parse_envelope)
    and each additional_signatures element (§6.2 rules 3-5), since both
    require exactly these two value checks once member presence/type is
    confirmed; keeping it in one place means a future change to either
    rule (e.g. tightening the base64 check) can't be applied to only one
    of the two call sites."""
    return (
        obj["key_id"] != ""
        and _is_canonical_base64(obj["public_key"])
        and _is_canonical_base64(obj["signature"])
    )


def _check_additional_signature_shape(entry: object) -> bool:
    """RFC-0032 §6.2 rules 3-5 for one additional_signatures element: a JSON
    object with exactly the four base members (all strings, no nesting —
    an element that itself carries additional_signatures has a fifth,
    disallowed member and fails the set-equality check below), a non-empty
    key_id, and canonical-base64 public_key/signature. Duplicate members
    inside the element are caught earlier by _no_duplicate_object_pairs."""
    if not isinstance(entry, dict):
        return False
    if set(entry.keys()) != _SIGNATURE_MEMBERS:
        return False
    for member in _SIGNATURE_MEMBERS:
        if not isinstance(entry[member], str):
            return False
    return _has_signature_value_shape(entry)


def _strict_parse_envelope(raw: bytes) -> dict:
    """
    Parse a <manifest>.sig envelope under RFC-0032 §3.3's strict rules (rule
    numbers in comments below refer to §3.3 unless noted). Raises
    EnvelopeError on any violation; never raises any other exception type —
    this is the one place that turns "a .sig file is present but not usable"
    into a single well-defined failure, so every caller can map it cleanly
    to tier="failed" (§3.3: "A verifier MUST reach it without raising an
    unhandled error").
    """
    # Rule 1: size limit.
    if len(raw) > _MAX_ENVELOPE_BYTES:
        raise EnvelopeError(f"envelope exceeds {_MAX_ENVELOPE_BYTES} bytes")

    # Rule 2: valid UTF-8, no leading byte order mark. Checked before
    # decoding because decode("utf-8") alone does not reject a BOM.
    if raw.startswith(b"\xef\xbb\xbf"):
        raise EnvelopeError("envelope starts with a UTF-8 byte order mark")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as e:
        raise EnvelopeError(f"envelope is not valid UTF-8: {e}") from e

    # Rule 3: exactly one JSON value (RFC 8259), optionally surrounded by
    # JSON whitespace — excludes an empty file, content after the value,
    # comments, and YAML that is not also JSON. json.loads already enforces
    # "no trailing content" (raises on extra data after the value) and
    # rejects an empty file / YAML-only syntax as invalid JSON on its own;
    # using json.loads at all (never a YAML parser) is what rule 3 requires.
    # Rule 5 (no duplicate member names) is enforced inside the hook, for
    # the top level and for every nested object alike.
    try:
        value = json.loads(text, object_pairs_hook=_no_duplicate_object_pairs)
    except _DuplicateMember as e:
        raise EnvelopeError(str(e)) from e
    except json.JSONDecodeError as e:
        raise EnvelopeError(f"envelope is not valid JSON: {e}") from e

    # Rule 4: the JSON value must be an object.
    if not isinstance(value, dict):
        raise EnvelopeError("envelope's JSON value is not an object")

    # Rule 6: key_id, algorithm, public_key, signature present and strings;
    # key_id non-empty. (This is a pure shape check — whether `algorithm`
    # names a *registered* algorithm is a verification-time question, §5.2,
    # not a parse-time one.)
    for member in ("key_id", "algorithm", "public_key", "signature"):
        if not isinstance(value.get(member), str):
            raise EnvelopeError(f"{member} is absent or not a string")

    # Rule 7 (and rule 6's non-empty key_id): shared with the
    # additional_signatures element check below, _has_signature_value_shape.
    if not _has_signature_value_shape(value):
        raise EnvelopeError("key_id is empty, or public_key/signature is not canonical base64")

    # Rule 8 / §6.2: additional_signatures, if present, must have the shape
    # §6.2 requires in full; any violation makes the WHOLE envelope
    # malformed, not just the container.
    if "additional_signatures" in value:
        entries = value["additional_signatures"]
        if not isinstance(entries, list) or len(entries) > _ADDITIONAL_SIGNATURES_MAX:
            raise EnvelopeError(
                f"additional_signatures must be an array of at most {_ADDITIONAL_SIGNATURES_MAX} elements (§6.2 rule 2)"
            )
        # §6.2: "An empty array is permitted and is the same as an absent
        # member." Rule 1 (top-level-EdDSA-only) and the per-element shape
        # checks (rules 3-5) are both about the *content* of the container,
        # so neither applies when it has no content -- checking `entries`
        # first (rather than the top-level algorithm first) is what makes an
        # empty array under a non-EdDSA top level parse the same as that
        # member being absent entirely, instead of being misclassified as
        # malformed on rule 1 before emptiness is even considered.
        if entries:
            if value["algorithm"] != "EdDSA":
                raise EnvelopeError(
                    "additional_signatures is only permitted under a top-level EdDSA envelope (§6.2 rule 1)"
                )
            for entry in entries:
                if not _check_additional_signature_shape(entry):
                    raise EnvelopeError("additional_signatures element has an invalid shape (§6.2 rules 3-5)")

    return value


def _verify_candidate(row: dict, candidate: dict, manifest_bytes: bytes) -> bool:
    """RFC-0032 §5.1/§5.2 for one candidate whose algorithm IS registered:
    decode, confirm the registry's exact key/signature encoding BEFORE any
    cryptographic work (prefix + exact length — never a general DER parse),
    then run the row's construction. Every exception the crypto library can
    raise is caught here and mapped to False, never propagated — the same
    defensive pattern gate PR G3 established for the unknown-OID case,
    extended to the registry dispatch as a whole so no future algorithm can
    reintroduce that failure mode."""
    try:
        public_key = base64.b64decode(candidate["public_key"])
        signature = base64.b64decode(candidate["signature"])
    except (binascii.Error, ValueError):
        return False
    if not public_key.startswith(row["spki_prefix"]):
        return False
    if len(public_key) != row["public_key_len"] or len(signature) != row["signature_len"]:
        return False
    verify = _CONSTRUCTIONS.get(row["construction"])
    if verify is None:
        # Registered (it's a REGISTRY row) but not wired to a construction in
        # this runtime -- the same "known algorithm, not implemented here"
        # case REGISTRY.get(algorithm) is None handles one branch up (§4.5 /
        # §5.2). A future RFC that adds a row without adding its
        # _CONSTRUCTIONS entry must fail closed here, never raise KeyError.
        return False
    try:
        return bool(verify(public_key, manifest_bytes, signature))
    except Exception:
        return False


def _has_allowlist_standing(candidate: dict, allowlist: list[dict]) -> bool:
    """RFC-0032 §5.3: allowlist standing requires key_id, algorithm AND
    public_key to all equal one allowlist entry. An entry with no
    `algorithm` member is read as an EdDSA entry (back-compat: every
    existing trusted-keys.yaml predates this field)."""
    for entry in allowlist:
        if not isinstance(entry, dict):
            continue
        entry_key_id = entry.get("key_id")
        entry_public_key = entry.get("public_key")
        if not isinstance(entry_key_id, str) or not isinstance(entry_public_key, str):
            continue
        entry_algorithm = entry.get("algorithm", "EdDSA")
        if entry_algorithm is None:
            entry_algorithm = "EdDSA"
        if not isinstance(entry_algorithm, str):
            continue
        if (
            entry_key_id == candidate.get("key_id")
            and entry_algorithm == candidate.get("algorithm")
            and entry_public_key == candidate.get("public_key")
        ):
            return True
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
    allowlist (RFC-0032 §3-§6). Fails closed: a .sig file present but
    malformed, naming an unregistered algorithm, or cryptographically
    invalid is "failed", never silently ignored and never an unhandled
    exception. An absent .sig is "unsigned", not an error — matches
    render.ts's no-pinning-info default (bridges implement neither scopes
    nor origin pinning, so "failed" here is never produced by pinning).

    Procedure (RFC-0032 §5.1, restricted to what a scope-less bridge needs):
    the top-level candidate is never skipped — an unregistered or
    unimplemented top-level algorithm, or a top-level signature that fails
    verification, is always tier="failed". Every additional_signatures
    candidate whose algorithm IS registered here is also verified, and a
    failing one is equally fatal; one whose algorithm is not registered
    here is recorded as unsupported and surfaced as a warning, never
    silently dropped (§6.3). Tier is "trusted" if any verified candidate,
    in envelope order (top level first), has allowlist standing (§5.3);
    otherwise "known".
    """
    sig_path = manifest_path.with_name(manifest_path.name + ".sig")
    if not sig_path.exists():
        return SignatureStatus(tier="unsigned")

    try:
        envelope = _strict_parse_envelope(sig_path.read_bytes())
    except EnvelopeError as e:
        return SignatureStatus(tier="failed", reason=f"malformed signature envelope: {e}")

    manifest_bytes = manifest_path.read_bytes()
    candidates = [envelope] + list(envelope.get("additional_signatures") or [])

    verified: list[dict] = []
    for index, candidate in enumerate(candidates):
        algorithm = candidate.get("algorithm")
        row = REGISTRY.get(algorithm)
        if row is None:
            if index == 0:
                # §5.2: the top-level algorithm is never skipped. Absent,
                # non-string already excluded at parse time; this is the
                # "not a registered name" / "not implemented here" case.
                return SignatureStatus(
                    tier="failed",
                    key_id=candidate.get("key_id"),
                    reason=f"unregistered or unimplemented algorithm: {algorithm!r}",
                )
            # §6.3: an additional entry whose algorithm isn't implemented
            # here is recorded as unsupported and surfaced, never dropped
            # silently, and never contributes to the tier.
            sys.stderr.write(
                f"  [kcp-mcp] warning: additional_signatures entry "
                f"{candidate.get('key_id')!r} uses algorithm {algorithm!r}, "
                f"which this verifier does not implement — not verified\n"
            )
            continue
        if not _verify_candidate(row, candidate, manifest_bytes):
            # §5.1: "any implemented candidate that fails is fatal" — this
            # applies to the top level and to every implemented additional
            # entry alike.
            return SignatureStatus(
                tier="failed", key_id=candidate.get("key_id"), reason="signature verification failed"
            )
        verified.append(candidate)

    allowlist = _load_allowlist(keys_path)
    for candidate in verified:
        if _has_allowlist_standing(candidate, allowlist):
            return SignatureStatus(tier="trusted", key_id=candidate.get("key_id"))

    # §5.4: no verified candidate has standing -> "known", reported under
    # the candidate that determines the tier when none has standing: the
    # top-level candidate.
    return SignatureStatus(tier="known", key_id=envelope.get("key_id"))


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
