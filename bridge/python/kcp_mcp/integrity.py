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
additional_signatures container (§6). Track A registered one algorithm,
EdDSA; RFC-0033 (Track B) registers a second, `ML-DSA-65-Ed25519`
(construction `rfc10073-mldsa-ed25519`, RFC 10073 composite ML-DSA-65 +
Ed25519) — this module implements both.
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

# cryptography.hazmat.primitives.asymmetric.mldsa, used by
# _verify_mldsa65_component below, is imported there (not here) — see that
# function's docstring for why the import is lazy and per-call rather than
# at module level.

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
# Track A registered exactly one row, EdDSA. RFC-0033 (Track B, this PR)
# adds the second, `ML-DSA-65-Ed25519`, with its own entry in
# _CONSTRUCTIONS below — never a new dispatch path (§4.5: "There is no
# other dispatch, and no step that derives the algorithm from the key").
# --------------------------------------------------------------------------
_EDDSA_SPKI_PREFIX_HEX = "302a300506032b6570032100"

# --------------------------------------------------------------------------
# RFC-0033 §3-§4: `ML-DSA-65-Ed25519`, construction `rfc10073-mldsa-ed25519`.
#
# RFC 10073 Composite ML-DSA (§3.3) for the composite whose traditional
# component is Ed25519 and whose pre-hash is SHA-512
# (id-MLDSA65-Ed25519-SHA512), with the KCP application context
# `KCP-MANIFEST-SIG-V1` (RFC-0033 §4.1, Decision 3). These constants are
# this row's `params` (RFC-0033 §3.1) hardcoded, the same way
# _EDDSA_SPKI_PREFIX_HEX above is hardcoded rather than read from REGISTRY
# at call time -- today exactly one registry row uses this construction, so
# there is nothing yet to look up by name.
# --------------------------------------------------------------------------
_MLDSA_ED25519_SPKI_PREFIX_HEX = "308207d1300a06082b06010505070630038207c100"
_MLDSA_ED25519_SPKI_PREFIX = bytes.fromhex(_MLDSA_ED25519_SPKI_PREFIX_HEX)
_MLDSA_ED25519_PUBLIC_KEY_LEN = 2005  # prefix (21) + ML-DSA-65 pk (1952) + Ed25519 pk (32)
_MLDSA_ED25519_SIGNATURE_LEN = 3373  # ML-DSA-65 sig (3309) + Ed25519 sig (64)
_MLDSA65_PUBLIC_KEY_LEN = 1952
_MLDSA65_SIGNATURE_LEN = 3309
_ED25519_RAW_PUBLIC_KEY_LEN = 32
_ED25519_RAW_SIGNATURE_LEN = 64

# RFC 10073 §2.2: the 32-byte ASCII domain-separation prefix every Composite
# ML-DSA message representative M' starts with, for every composite
# algorithm RFC 10073 defines -- not specific to this row.
_RFC10073_COMPOSITE_PREFIX = b"CompositeAlgorithmSignatures2025"

# RFC-0033 §4.1/§4.3: the construction's two DIFFERENT context values.
# `_MLDSA_ED25519_LABEL` is RFC 10073's own per-algorithm Label; it is the
# FIPS 204 `ctx` argument passed to ML-DSA.Verify (never settable by an
# application -- RFC 10073 fixes it for this composite). `_MLDSA_ED25519_
# APPLICATION_CONTEXT` is KCP's own context, bound into M' itself (never
# passed to either primitive's own context parameter) -- the one and only
# application context a production verifier ever uses (§4.3).
_MLDSA_ED25519_LABEL = b"COMPSIG-MLDSA65-Ed25519-SHA512"
_MLDSA_ED25519_APPLICATION_CONTEXT = b"KCP-MANIFEST-SIG-V1"


def _mldsa65_ed25519_message_representative(message: bytes, application_context: bytes) -> bytes:
    """RFC 10073 §3.2/§3.3: the message representative `M'` that BOTH
    components sign -- `Prefix || Label || len(ctx) || ctx || SHA-512(M)`
    (RFC-0033 §4.1). This is the one and only place the KCP application
    context is applied: into M', not as either primitive's own context
    argument (RFC-0033 §4.3 -- that reading is natural and wrong, and is
    exactly what vector `mldsa-primitive-context-is-application-context`
    exists to catch)."""
    if len(application_context) > 255:
        # RFC 10073 §3.2 encodes ctx's length as one unsigned byte.
        raise ValueError("application context exceeds 255 bytes (RFC 10073 §3.2)")
    return (
        _RFC10073_COMPOSITE_PREFIX
        + _MLDSA_ED25519_LABEL
        + bytes([len(application_context)])
        + application_context
        + hashlib.sha512(message).digest()
    )


def _verify_mldsa65_component(mldsa_public_key: bytes, message_representative: bytes, mldsa_signature: bytes) -> bool:
    """RFC-0033 §4.2 'Call 1': FIPS 204 `ML-DSA.Verify`, pure mode
    (Algorithm 3, never HashML-DSA), for the ML-DSA-65 component, over
    `M'`, with the FIPS 204 context argument fixed to the Label -- never
    the application context (§4.3). Kept as its own function, called on
    its own, so this component's result is attributable separately from
    the Ed25519 component's (§4.2: 'An implementation may log [which
    component failed]'; RFC-0032's two-calls, never-one-opaque-
    verifyComposite design, §4.2/§12.1).

    The import is local to this call, not at module level: on a
    `cryptography` build below the floor this module's own pyproject.toml
    now declares (>=48.0.0 -- RFC-0033 §12.2, Decision 5), the `mldsa`
    submodule either does not exist at all (<47) or exists but cannot
    produce a working key (47.x: `from_public_bytes` raises
    UnsupportedAlgorithm, not InvalidSignature). Either outcome must only
    ever disable THIS row's capability (is_algorithm_implemented returns
    False via the self-test below) -- it must never make importing
    kcp_mcp.integrity itself fail, which would take EdDSA verification
    down with it for every caller of this module, including every
    environment that has not yet upgraded past the old floor. RFC-0033
    §4.5 says exactly this: 'Any other outcome, including an import
    error ... means it is not [implemented]' -- never an unhandled error
    (RFC-0032 §5.2), same as any other primitive exception caught below.
    """
    try:
        from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA65PublicKey
    except ImportError:
        return False
    try:
        public_key = MLDSA65PublicKey.from_public_bytes(mldsa_public_key)
        public_key.verify(mldsa_signature, message_representative, context=_MLDSA_ED25519_LABEL)
        return True
    except Exception:
        return False


def _verify_ed25519_component(ed25519_public_key: bytes, message_representative: bytes, ed25519_signature: bytes) -> bool:
    """RFC-0033 §4.2 'Call 2': RFC 8032 Ed25519 verification, pure mode,
    no context (Ed25519 has none) -- over the SAME `M'` the ML-DSA
    component signs, not over the raw manifest bytes (that confusion is
    vectors `components-over-raw-message*`). Kept separate from
    _verify_mldsa65_component for the same attribution reason."""
    try:
        public_key = Ed25519PublicKey.from_public_bytes(ed25519_public_key)
        public_key.verify(ed25519_signature, message_representative)
        return True
    except Exception:
        return False


def _verify_rfc10073_mldsa_ed25519(
    public_key_der: bytes,
    message: bytes,
    signature: bytes,
    *,
    application_context: bytes = _MLDSA_ED25519_APPLICATION_CONTEXT,
) -> bool:
    """RFC-0033 §4.2, construction `rfc10073-mldsa-ed25519`: Composite
    ML-DSA (RFC 10073 §3.3) for ML-DSA-65 + Ed25519, pre-hash SHA-512.
    Dispatch (_verify_candidate) has already confirmed public_key_der
    starts with the registry's fixed prefix and both public_key_der and
    signature have the registry's exact lengths; the checks are repeated
    here because, per RFC-0033 §4.2, this is 'a function that tests call
    directly'.

    `application_context` is keyword-only, with the one value a real
    <manifest>.sig envelope can ever bind to as its default
    (KCP-MANIFEST-SIG-V1). `_CONSTRUCTIONS` dispatch calls every
    construction with the same (public_key, message, signature) shape
    _verify_ed25519_pure above has always used -- never a fourth
    positional argument -- so production verification always runs under
    this default; there is no envelope member, registry field or
    allowlist entry that can reach this parameter. Conformance tests
    (conformance/vectors/signature/ml-dsa-65-ed25519.json) pass a
    different value explicitly to check the raw combiner against RFC
    10073's own Appendix E vectors, an oracle this repository did not
    write, and to show a signature made under any other context is
    rejected (§4.3, §12).

    The result is the AND of two independently attributable verifications
    (§4.2): 'A verifier MUST NOT accept when only one of them succeeds,
    and there is no input, option or policy under which one component is
    enough.' Both components are evaluated (not short-circuited) so that,
    if a caller wants to log which one failed, both results are already
    known."""
    if not public_key_der.startswith(_MLDSA_ED25519_SPKI_PREFIX):
        return False
    if len(public_key_der) != _MLDSA_ED25519_PUBLIC_KEY_LEN or len(signature) != _MLDSA_ED25519_SIGNATURE_LEN:
        return False

    raw_key = public_key_der[len(_MLDSA_ED25519_SPKI_PREFIX) :]
    mldsa_public_key = raw_key[:_MLDSA65_PUBLIC_KEY_LEN]
    ed25519_public_key = raw_key[_MLDSA65_PUBLIC_KEY_LEN :]
    mldsa_signature = signature[:_MLDSA65_SIGNATURE_LEN]
    ed25519_signature = signature[_MLDSA65_SIGNATURE_LEN :]

    try:
        message_representative = _mldsa65_ed25519_message_representative(message, application_context)
    except ValueError:
        return False

    # Call 1 and Call 2 (§4.2) -- two explicit, auditable calls, never one
    # opaque composite-verify black box (§4.2, §12.1 Decision: "Where a
    # library also offers a single composite operation ... it is used as a
    # test oracle and not on the verification path").
    mldsa_ok = _verify_mldsa65_component(mldsa_public_key, message_representative, mldsa_signature)
    ed25519_ok = _verify_ed25519_component(ed25519_public_key, message_representative, ed25519_signature)
    return mldsa_ok and ed25519_ok


# RFC-0033 §4.5 known-answer self-test constants. Held as constants in this
# module, never read from conformance/vectors/signature/ml-dsa-65-ed25519.json
# at runtime -- the same reason RFC-0032 §4.5 gives for REGISTRY itself.
# `_MLDSA_ED25519_SELF_TEST_VALID_SIGNATURE_B64` is that file's `kcp-valid`
# vector; `_MLDSA_ED25519_SELF_TEST_INVALID_SIGNATURE_B64` is its
# `mldsa-primitive-context-empty` sibling -- same key, same message, the
# ML-DSA half signed under an empty FIPS 204 primitive context instead of
# the Label (§4.5 step 2: exactly the confusion a version check alone
# misses, per the two Node builds §4.5 names).
_MLDSA_ED25519_SELF_TEST_PUBLIC_KEY_B64 = (
    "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"
    "ONOoj+bVVGMirg=="
)

_MLDSA_ED25519_SELF_TEST_MESSAGE_B64 = (
    "a2NwX3ZlcnNpb246ICIwLjYiCnByb2plY3Q6IGNvbmZvcm1hbmNlLXNlcnZpbmctY2xlYW4tc2ln"
    "bmVkCnZlcnNpb246IDEuMC4wCnVwZGF0ZWQ6ICIyMDI2LTEyLTAzIgpsYW5ndWFnZTogZW4KbGlj"
    "ZW5zZTogIkFwYWNoZS0yLjAiCmluZGV4aW5nOiBvcGVuCgp1bml0czoKICAtIGlkOiBoYXNoZWQt"
    "ZG9jCiAgICBwYXRoOiBkb2MubWQKICAgIGludGVudDogIkEga25vd2xlZGdlIHVuaXQgd2l0aCBh"
    "IGNvcnJlY3QgY29udGVudF9oYXNoLCB1bmRlciBhIHZhbGlkbHkgc2lnbmVkIG1hbmlmZXN0LiIK"
    "ICAgIHNjb3BlOiBnbG9iYWwKICAgIGF1ZGllbmNlOiBbaHVtYW4sIGFnZW50XQogICAgdHJpZ2dl"
    "cnM6IFtoYXNoZWRdCiAgICBraW5kOiBrbm93bGVkZ2UKICAgIGNvbnRlbnRfaGFzaDoKICAgICAg"
    "YWxnb3JpdGhtOiBzaGEyNTYKICAgICAgdmFsdWU6ICIzYjZlMDM0ZTk3Zjc2NjA2NDY3ZWVkMDRj"
    "Mzg0MTZhNDEzNjk2MjA3M2YxODk3OWZhZWVlZjk4MTE4ZTBiZGRhIgo="
)

_MLDSA_ED25519_SELF_TEST_VALID_SIGNATURE_B64 = (
    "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"
    "D/RnQJWo2fftDA=="
)

_MLDSA_ED25519_SELF_TEST_INVALID_SIGNATURE_B64 = (
    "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"
    "D/RnQJWo2fftDA=="
)


def _mldsa_ed25519_self_test() -> bool:
    """RFC-0033 §4.5: 'Implemented in the current runtime' MUST come from a
    known-answer self-test, run once before the first verification -- never
    a version check or 'the key imported' (§4.5 names two Node builds that
    import an ML-DSA key fine and still get verification wrong, in opposite
    directions). Three checks, all MUST hold:

    1. The positive vector (conformance vector `kcp-valid`) verifies.
    2. The same key and message with the ML-DSA component signed under an
       empty primitive context (vector `mldsa-primitive-context-empty`)
       does NOT verify.
    3. The positive vector with one bit of the Ed25519 component changed
       does NOT verify -- derived here by flipping one bit of the last
       signature byte (inside the Ed25519 half, bytes [3309:3373]) rather
       than stored as a fourth multi-kilobyte constant; this is the same
       mutation as conformance vector `kcp-last-byte-flipped`.

    Any exception anywhere in this function -- including every exception
    _verify_mldsa65_component/_verify_ed25519_component already catch --
    means the self-test fails, exactly like a failing comparison; this
    function never raises to its caller, is_algorithm_implemented(), which
    treats a False return here identically to 'not implemented'."""
    try:
        public_key = base64.b64decode(_MLDSA_ED25519_SELF_TEST_PUBLIC_KEY_B64)
        message = base64.b64decode(_MLDSA_ED25519_SELF_TEST_MESSAGE_B64)
        valid_signature = base64.b64decode(_MLDSA_ED25519_SELF_TEST_VALID_SIGNATURE_B64)
        invalid_signature = base64.b64decode(_MLDSA_ED25519_SELF_TEST_INVALID_SIGNATURE_B64)

        if not _verify_rfc10073_mldsa_ed25519(public_key, message, valid_signature):
            return False  # check 1

        if _verify_rfc10073_mldsa_ed25519(public_key, message, invalid_signature):
            return False  # check 2

        flipped = bytearray(valid_signature)
        flipped[-1] ^= 0x01
        if _verify_rfc10073_mldsa_ed25519(public_key, message, bytes(flipped)):
            return False  # check 3

        return True
    except Exception:
        return False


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
    "rfc10073-mldsa-ed25519": _verify_rfc10073_mldsa_ed25519,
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
# construction with no entry (ed25519-pure) needs nothing beyond "this
# runtime has a _CONSTRUCTIONS entry for it at all" -- true wherever
# `cryptography`'s Ed25519 support exists, so EdDSA needs no self-test to
# stay mandatory-to-implement (RFC-0032 §4.5). rfc10073-mldsa-ed25519 DOES
# register one (_mldsa_ed25519_self_test, RFC-0033 §4.5): its capability
# depends on the installed `cryptography` build actually supporting ML-DSA
# correctly, not merely importing.
#
# Deliberately generic, not a per-algorithm hardcoded skip list: wiring
# rfc10073-mldsa-ed25519 into _CONSTRUCTIONS and registering its self-test
# here is what makes is_algorithm_implemented() report it as implemented,
# with no change to any fixture or caller -- the capability-gated serving
# fixture fixtures/serving/ml-dsa-65-ed25519-hybrid-only/ (PR B2) reads
# exactly this function and now takes its main branch instead of
# if_unsupported.
_CONSTRUCTION_SELF_TESTS: dict[str, Callable[[], bool]] = {
    "rfc10073-mldsa-ed25519": _mldsa_ed25519_self_test,
}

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
    # RFC-0033 §3.1: the second row, byte-identical to this bridge's row in
    # conformance/registry/signature-algorithms.json (TestAlgorithmRegistryTable
    # .test_matches_shared_registry_file enforces that equality).
    "ML-DSA-65-Ed25519": {
        "name": "ML-DSA-65-Ed25519",
        "quantum_safe": True,
        "spki_prefix_hex": _MLDSA_ED25519_SPKI_PREFIX_HEX,
        "spki_prefix": bytes.fromhex(_MLDSA_ED25519_SPKI_PREFIX_HEX),
        "public_key_len": _MLDSA_ED25519_PUBLIC_KEY_LEN,
        "signature_len": _MLDSA_ED25519_SIGNATURE_LEN,
        "construction": "rfc10073-mldsa-ed25519",
        "params": {
            "mldsa_parameter_set": "ML-DSA-65",
            "mldsa_public_key_len": _MLDSA65_PUBLIC_KEY_LEN,
            "mldsa_signature_len": _MLDSA65_SIGNATURE_LEN,
            "label": _MLDSA_ED25519_LABEL.decode("ascii"),
            "context": _MLDSA_ED25519_APPLICATION_CONTEXT.decode("ascii"),
        },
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
    # RFC-0033 S9: the determining candidate's real registry algorithm and
    # its quantum_safe row value — mirrors cli/src/render.ts's
    # `trust.signature.algorithm`/`.quantum_safe`. This bridge implements
    # neither scopes nor origin pinning (S6.5 is CLI-only), so there is no
    # quantum-safe PIN to report here, only whether the signature that
    # actually determined this tier happens to be quantum-safe.
    algorithm: Optional[str] = None
    quantum_safe: Optional[bool] = None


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
    silently dropped (§6.3). Tier is "trusted" if any verified candidate has
    allowlist standing (§5.3); otherwise "known".

    The DETERMINING candidate — the one whose key_id/algorithm/quantum_safe
    is reported — follows RFC-0032 §5.4 as revised by RFC-0033 §5.4: the
    first verified candidate, in envelope order (top level first), that has
    standing AND is quantum-safe; if there is none, the first with standing
    (RFC-0032's original rule); if no candidate has standing at all, the
    top-level candidate. This bridge has no scopes, so there is no
    quantum-safe PIN here (RFC-0033 §6.5 confines the pin to the renderer)
    — only this ranking, which is unconditional and applies whether or not
    anything is pinned anywhere.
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
        # RFC-0033 §4.5: "implemented in the current runtime" is a
        # known-answer self-test result, not mere REGISTRY membership --
        # row is not None the moment a row like ML-DSA-65-Ed25519 is in this
        # module's source, on every runtime this ships to, including one
        # whose installed `cryptography` build can't actually run it. Such a
        # runtime must treat the candidate exactly as it would an
        # unregistered name (§10.4's "not supported" rows): fatal if it's
        # the top level (§5.2, never skipped), unsupported-and-surfaced if
        # it's an additional entry (§6.3) -- never "implemented candidate
        # that fails" (§5.1), which is fatal unconditionally and is the
        # wrong outcome for an algorithm this runtime cannot run at all.
        if row is None or not is_algorithm_implemented(algorithm):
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
    standing = [c for c in verified if _has_allowlist_standing(c, allowlist)]

    def algorithm_info(candidate: dict) -> tuple[Optional[str], Optional[bool]]:
        algorithm = candidate.get("algorithm")
        row = REGISTRY.get(algorithm)
        return algorithm, (bool(row["quantum_safe"]) if row is not None else None)

    # RFC-0033 §5.4: prefer the first candidate with standing that is ALSO
    # quantum-safe over the first with standing that is not — even though
    # this bridge has no pin to enforce, it must still agree with the
    # renderer on WHICH candidate determines the tier, so a dual-signed
    # manifest is reported as determined by its hybrid signature here too,
    # not just in `kcp render`.
    quantum_safe_standing = [c for c in standing if algorithm_info(c)[1]]
    determining = quantum_safe_standing[0] if quantum_safe_standing else (standing[0] if standing else None)

    if determining is not None:
        algorithm, quantum_safe = algorithm_info(determining)
        return SignatureStatus(
            tier="trusted", key_id=determining.get("key_id"), algorithm=algorithm, quantum_safe=quantum_safe
        )

    # §5.4: no verified candidate has standing -> "known", reported under
    # the candidate that determines the tier when none has standing: the
    # top-level candidate.
    algorithm, quantum_safe = algorithm_info(envelope)
    return SignatureStatus(tier="known", key_id=envelope.get("key_id"), algorithm=algorithm, quantum_safe=quantum_safe)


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
