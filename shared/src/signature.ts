// KCP detached signature envelope — RFC-0032 (Signature Envelope and Algorithm
// Registry).
//
// One source for "is this envelope valid", shared between the TypeScript MCP
// bridge (bridge/typescript/src/integrity.ts) and the developer CLI
// (cli/src/render.ts, both its manifest-tiering and RFC-0022 composition call
// sites), which previously each carried their own independent
// `verifyDetachedSig` and disagreed on malformed input (RFC-0032 §1.3).
//
// Three layers (RFC-0032 §4.5 / design review §7.1):
//   1. REGISTRY            — the closed, constant algorithm table (§4).
//   2. verifyCandidate      — pure; looks up a row, checks its exact
//                             encoding, runs its construction (§4.4, §5.2).
//   3. parseEnvelope / verifyEnvelope — strict parsing (§3.3, §6.2) and the
//                             candidate loop (§5.1). Neither function reads
//                             a file: callers (bridge, CLI, CLI's fetch-based
//                             composition resolver) supply the raw bytes,
//                             since not every caller reads from disk.
//
// Track A (this module, PR A3): the registry has exactly one row, EdDSA. No
// post-quantum algorithm, no second construction — see RFC-0032 §13.
//
// Track B, PR B5: registers the second row's construction,
// `rfc10073-mldsa-ed25519` (RFC-0033 §4), the RFC 10073 composite ML-DSA-65 +
// Ed25519 + SHA-512 with KCP's application context. Requires Node >= 24.8
// for `node:crypto`'s ML-DSA support to honour the primitive `context`
// option correctly (RFC-0033 §4.5, §12.1); on an older Node the construction
// is still correct code — it is exercised directly by unit tests — but the
// load-time self-test below makes `isAlgorithmImplemented` report `false`
// for it there, never a crash and never a false accept. `verifyCandidate`'s
// dispatch (below) consults the same self-test through
// `isConstructionImplemented` before it runs any construction, so "not
// implemented here" always surfaces as "unsupported" (RFC-0032 §5.1/§6.3),
// never as a spurious "failed" on real, validly-signed vectors (CI's Node 22
// job, OpenSSL 3.5.9, found exactly this gap: the self-test already said
// "not implemented" correctly, but nothing downstream was asking it).

import {
  createHash,
  createPublicKey,
  verify as cryptoVerify,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";

// --- 1. Algorithm registry (RFC-0032 §4) -----------------------------------

/** One row of the KCP Signature Algorithm Registry. Mirrors the shape of
 *  conformance/registry/signature-algorithms.json exactly (RFC-0032 §4.2);
 *  a dedicated test in each package compares this table against that file. */
export interface RegistryRow {
  name: string;
  quantum_safe: boolean;
  spki_prefix_hex: string;
  public_key_len: number;
  signature_len: number;
  construction: string;
  params: Record<string, unknown>;
}

/**
 * The KCP Signature Algorithm Registry (RFC-0032 §4.3). Kept as a constant
 * table per §4.5 — never loaded from disk or the network at run time. Track A
 * registers exactly one row; a later RFC adds a row, never edits this one.
 */
export const REGISTRY: readonly RegistryRow[] = [
  {
    name: "EdDSA",
    quantum_safe: false,
    spki_prefix_hex: "302a300506032b6570032100",
    public_key_len: 44,
    signature_len: 64,
    construction: "ed25519-pure",
    params: {},
  },
  {
    name: "ML-DSA-65-Ed25519",
    quantum_safe: true,
    spki_prefix_hex: "308207d1300a06082b06010505070630038207c100",
    public_key_len: 2005,
    signature_len: 3373,
    construction: "rfc10073-mldsa-ed25519",
    params: {
      mldsa_parameter_set: "ML-DSA-65",
      mldsa_public_key_len: 1952,
      mldsa_signature_len: 3309,
      label: "COMPSIG-MLDSA65-Ed25519-SHA512",
      context: "KCP-MANIFEST-SIG-V1",
    },
  },
];

// A construction is given the full row, not just the key/message/signature
// bytes: RFC-0033 §4.1 takes some of what a construction needs ("the ML-DSA
// parameter set and its two lengths, the Label, and the application context
// ctx") from the row's own `params`, specifically so that a later row
// reusing this construction with different parameters (RFC-0033 §14,
// Decision 1 — e.g. a hypothetical `ML-DSA-44-Ed25519` row) needs no
// verifier code change, only a new row. `ed25519-pure` ignores the row; it
// has no parameters (RFC-0032 §4.2, `params: {}`).
type ConstructionFn = (
  row: RegistryRow,
  publicKeyDer: Buffer,
  message: Buffer,
  signature: Buffer
) => boolean;

// --- RFC 10073 composite ML-DSA-65 + Ed25519 (RFC-0033 §4) ------------------

/** RFC 10073 §2.2's fixed 32-byte ASCII prefix of every composite M'. */
const RFC10073_PREFIX = Buffer.from("CompositeAlgorithmSignatures2025", "ascii");

/**
 * SubjectPublicKeyInfo prefix for a STANDALONE (non-composite) ML-DSA-65
 * public key: NIST OID 2.16.840.1.101.3.4.3.18 (`id-ml-dsa-65`), no
 * parameters — SEQUENCE { SEQUENCE { OID }, BIT STRING { 0, <1952 raw
 * bytes> } }. This is a *different* AlgorithmIdentifier from the composite
 * key's own prefix in REGISTRY (OID 1.3.6.1.5.5.7.6.48,
 * `id-MLDSA65-Ed25519-SHA512`): the composite SPKI's 1952-byte ML-DSA-65
 * component is raw key material (RFC-0033 §3.3) that this construction must
 * re-wrap in its own SPKI before `createPublicKey` can import it on its own
 * (RFC-0033 §12.1 — node:crypto only imports a full SubjectPublicKeyInfo,
 * never raw key bytes). Confirmed empirically against the DER
 * `node:crypto`'s own `generateKeyPairSync("ml-dsa-65")` exports (same OID,
 * same 22-byte prefix length for a 1952-byte key).
 */
const MLDSA65_SPKI_PREFIX = Buffer.from(
  "308207b2300b0609608648016503040312038207a100",
  "hex"
);

/**
 * SubjectPublicKeyInfo prefix for a standalone Ed25519 public key
 * (RFC 8410) — the same bytes as the `EdDSA` row's `spki_prefix_hex` above,
 * repeated here as its own literal so this construction's correctness does
 * not depend on REGISTRY's row order or on that row never changing.
 */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** The `params` fields `rfc10073-mldsa-ed25519` reads off a row (RFC-0033 §4.1). */
interface Rfc10073MldsaEd25519Params {
  mldsa_public_key_len: number;
  mldsa_signature_len: number;
  label: string;
  context: string;
}

/**
 * RFC 10073 §3.3's message representative M', signed by *both* components
 * (RFC-0033 §4.1, §4.3): the application context is bound into M' itself —
 * it is never passed as either primitive's own context argument.
 */
/**
 * Exported (PR B6, RFC-0033 §4.1/§4.6) so the signer builds *exactly* the
 * same message representative the verifier above checks — the one risk
 * `kcp sign`'s producer-side code must not take is reimplementing this
 * construction independently and drifting from it by one byte. Nothing in
 * this function's body changes for B6; only its visibility does.
 */
export function rfc10073MPrime(label: string, context: string, message: Buffer): Buffer {
  const labelBytes = Buffer.from(label, "ascii");
  const contextBytes = Buffer.from(context, "ascii");
  if (contextBytes.length > 255) {
    // RFC-0033 §4.1: the context length is encoded as one unsigned byte. No
    // registered row's context comes close to this; refuse rather than
    // silently truncate the length prefix if one ever did.
    throw new RangeError("RFC 10073 application context must be at most 255 bytes");
  }
  const digest = createHash("sha512").update(message).digest();
  return Buffer.concat([
    RFC10073_PREFIX,
    labelBytes,
    Buffer.from([contextBytes.length]),
    contextBytes,
    digest,
  ]);
}

/**
 * Construction `rfc10073-mldsa-ed25519` (RFC-0033 §4.2): Composite ML-DSA
 * per RFC 10073 §3.3, for ML-DSA-65 + Ed25519 + SHA-512. Written as two
 * explicit, named calls — never one opaque "verify the composite" library
 * call on the verification path (RFC-0033 §4.2's last bullet, §12.1 "not
 * chosen": a library's own composite operation is used only as a *test*
 * oracle, never here) — so a failure is attributable to the specific
 * component that produced it, even though the function itself returns only
 * one boolean ("which component failed MUST NOT change the tier or the
 * render output", RFC-0033 §4.2).
 *
 * RFC-0032 §5.1 / `verifyCandidate` below has already checked
 * `row.spki_prefix_hex` and both exact lengths before this runs for every
 * production call; the checks are repeated here because RFC-0033 §4.2 says
 * to ("it is a function that tests call directly") and because this
 * function is itself exported indirectly through `CONSTRUCTION_SELF_TESTS`
 * and through unit tests that call it with a test-only row.
 */
function verifyRfc10073MldsaEd25519(
  row: RegistryRow,
  publicKeyDer: Buffer,
  message: Buffer,
  signature: Buffer
): boolean {
  const p = row.params as unknown as Rfc10073MldsaEd25519Params;
  const prefix = Buffer.from(row.spki_prefix_hex, "hex");

  if (
    publicKeyDer.length !== row.public_key_len ||
    !publicKeyDer.subarray(0, prefix.length).equals(prefix) ||
    signature.length !== row.signature_len
  ) {
    return false;
  }

  const raw = publicKeyDer.subarray(prefix.length);
  const mldsaPublicKeyRaw = raw.subarray(0, p.mldsa_public_key_len);
  const ed25519PublicKeyRaw = raw.subarray(p.mldsa_public_key_len);
  const mldsaSignature = signature.subarray(0, p.mldsa_signature_len);
  const ed25519Signature = signature.subarray(p.mldsa_signature_len);

  const mPrime = rfc10073MPrime(p.label, p.context, message);

  // Call 1: FIPS 204 ML-DSA.Verify, pure mode. Its own context argument is
  // the Label — NEVER the application context (RFC-0033 §4.3: "there are
  // two different context strings ctx at play", and the KCP context is not
  // one of them).
  let mldsaVerified: boolean;
  try {
    const mldsaPublicKey = createPublicKey({
      key: Buffer.concat([MLDSA65_SPKI_PREFIX, mldsaPublicKeyRaw]),
      format: "der",
      type: "spki",
    });
    // Belt-and-suspenders, as `ed25519-pure` does below: re-asserts the key
    // type `createPublicKey` reports, on top of the OID already fixed by
    // MLDSA65_SPKI_PREFIX.
    mldsaVerified =
      mldsaPublicKey.asymmetricKeyType === "ml-dsa-65" &&
      cryptoVerify(
        null,
        mPrime,
        { key: mldsaPublicKey, context: Buffer.from(p.label, "ascii") },
        mldsaSignature
      );
  } catch {
    // RFC-0033 §4.2: "An error raised by either primitive ... makes that
    // component's result false. It is never an unhandled error."
    mldsaVerified = false;
  }

  // Call 2: RFC 8032 Ed25519 verification, pure mode — no context argument
  // (node:crypto's Ed25519 verify rejects a `context` option outright).
  let ed25519Verified: boolean;
  try {
    const ed25519PublicKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, ed25519PublicKeyRaw]),
      format: "der",
      type: "spki",
    });
    ed25519Verified =
      ed25519PublicKey.asymmetricKeyType === "ed25519" &&
      cryptoVerify(null, mPrime, ed25519PublicKey, ed25519Signature);
  } catch {
    ed25519Verified = false;
  }

  // RFC-0033 §4.2: "The result is the conjunction of two separate
  // verifications. A verifier MUST NOT accept when only one of them
  // succeeds, and there is no input, option or policy under which one
  // component is enough."
  return mldsaVerified && ed25519Verified;
}

// --- Producer side: hybrid key encoding and signing (RFC-0033 §4.6, PR B6) -
//
// Verification above is the normative half; §4.6 explicitly puts signing
// "out of scope for conformance" and leaves the key-file format undecided
// (§15 open item 8, §17 Appendix A note at line ~1486). What follows is this
// repository's producer-side implementation of RFC 10073 §3.2's signing
// procedure, built on the exact same `rfc10073MPrime` the verifier above
// calls, and on the same two standalone-SPKI prefixes
// (`MLDSA65_SPKI_PREFIX`, `ED25519_SPKI_PREFIX`) the verifier uses to
// re-import each raw component — so encoding a hybrid public key or
// producing a hybrid signature can never silently drift from what
// `verifyRfc10073MldsaEd25519` / `verifyCandidate` / `verifyEnvelope` accept.

/**
 * Build the composite SubjectPublicKeyInfo RFC-0033 §3.1/§3.3 defines for a
 * row using the `rfc10073-mldsa-ed25519` construction: the row's own SPKI
 * prefix, followed by the raw (non-SPKI) ML-DSA-65 public key bytes, followed
 * by the raw (non-SPKI) Ed25519 public key bytes — mirroring
 * `verifyRfc10073MldsaEd25519`'s parsing of that same layout exactly, just in
 * reverse. Takes each component's own standalone SPKI `KeyObject` (as
 * `generateKeyPairSync("ml-dsa-65")` / `generateKeyPairSync("ed25519")`
 * produce) and strips each one's own standalone SPKI wrapper — a different
 * AlgorithmIdentifier from the composite's — using the fixed component
 * lengths in `row.params`, never a hardcoded prefix length, so this keeps
 * working if a future row reusing this construction changes nothing about
 * the component encodings but is still a different row.
 */
export function encodeHybridPublicKey(
  row: RegistryRow,
  mldsaPublicKey: KeyObject,
  ed25519PublicKey: KeyObject
): Buffer {
  const p = row.params as unknown as Rfc10073MldsaEd25519Params;
  const prefix = Buffer.from(row.spki_prefix_hex, "hex");
  const edRawLen = row.public_key_len - prefix.length - p.mldsa_public_key_len;

  const mldsaDer = mldsaPublicKey.export({ type: "spki", format: "der" }) as Buffer;
  const ed25519Der = ed25519PublicKey.export({ type: "spki", format: "der" }) as Buffer;
  // Slice from the END of each standalone SPKI rather than matching
  // `MLDSA65_SPKI_PREFIX` / `ED25519_SPKI_PREFIX` by hex and stripping that
  // many bytes from the front: both give the same bytes here, but the raw
  // key lengths (FIPS 204 / RFC 8032 fixed sizes, carried in the row) are
  // what RFC-0033 actually specifies, so this does not depend on this
  // repository's own standalone-SPKI prefix constants matching the
  // component's SPKI length byte-for-byte.
  const mldsaRaw = mldsaDer.subarray(mldsaDer.length - p.mldsa_public_key_len);
  const ed25519Raw = ed25519Der.subarray(ed25519Der.length - edRawLen);

  const publicKeyDer = Buffer.concat([prefix, mldsaRaw, ed25519Raw]);
  if (publicKeyDer.length !== row.public_key_len) {
    // Defensive: a key pair of the wrong parameter set would land here
    // with a length mismatch rather than silently producing a malformed
    // composite key that the verifier would then reject for an opaque
    // reason far from the real cause.
    throw new Error(
      `encoded hybrid public key is ${publicKeyDer.length} bytes, expected ${row.public_key_len} (row '${row.name}')`
    );
  }
  return publicKeyDer;
}

/**
 * Produce a composite `rfc10073-mldsa-ed25519` signature (RFC-0033 §4.6,
 * RFC 10073 §3.2) over `message`: both components sign the *same* `M'`
 * (`rfc10073MPrime`, identical to the one `verifyRfc10073MldsaEd25519`
 * recomputes), concatenated ML-DSA-65 signature bytes first, then the
 * Ed25519 signature bytes — the exact layout `verifyRfc10073MldsaEd25519`
 * splits on `p.mldsa_signature_len`.
 *
 * Call 1 passes the Label as the ML-DSA primitive's own `context` option
 * (never the application context — RFC-0033 §4.3, the distinction the
 * verifier's own comment calls out). Call 2 is plain Ed25519 pure-mode
 * signing, no context option (`node:crypto` has none for Ed25519).
 *
 * ML-DSA-65 signing is randomized by default (RFC-0033 §4.6): calling this
 * twice for the same message and keys yields two different, equally valid
 * signatures. That is expected and harmless (RFC-0033 §4.6, RFC 10073
 * §9.2.2) — KCP relies on existential unforgeability only.
 */
export function signRfc10073MldsaEd25519(
  row: RegistryRow,
  mldsaPrivateKey: KeyObject,
  ed25519PrivateKey: KeyObject,
  message: Buffer
): Buffer {
  const p = row.params as unknown as Rfc10073MldsaEd25519Params;
  const mPrime = rfc10073MPrime(p.label, p.context, message);

  const mldsaSignature = cryptoSign(null, mPrime, {
    key: mldsaPrivateKey,
    context: Buffer.from(p.label, "ascii"),
  });
  const ed25519Signature = cryptoSign(null, mPrime, ed25519PrivateKey);

  const signature = Buffer.concat([mldsaSignature, ed25519Signature]);
  if (signature.length !== row.signature_len) {
    throw new Error(
      `produced hybrid signature is ${signature.length} bytes, expected ${row.signature_len} (row '${row.name}')`
    );
  }
  return signature;
}

/** Closed set of verification procedures a registry row may name (RFC-0032 §4.4). */
const CONSTRUCTIONS: Record<string, ConstructionFn> = {
  "ed25519-pure": (_row, pk, message, sig) => {
    try {
      const pub = createPublicKey({ key: pk, format: "der", type: "spki" });
      // Belt-and-suspenders: the exact spki_prefix_hex match already done by
      // verifyCandidate before this runs makes this always true in practice,
      // but costs nothing to assert (RFC-0032 §5.2's "never infer the
      // algorithm from the key" is about dispatch, not about re-checking it).
      if (pub.asymmetricKeyType !== "ed25519") return false;
      return cryptoVerify(null, message, pub, sig);
    } catch {
      return false;
    }
  },
  "rfc10073-mldsa-ed25519": verifyRfc10073MldsaEd25519,
};

// --- Capability detection (RFC-0033 §4.5) -----------------------------------
//
// "Implemented in the current runtime" MUST be decided by a known-answer
// self-test, never by a version check or by whether a key merely imports
// (§4.5 gives two Node builds that import an ML-DSA key fine and still get
// verification wrong in opposite ways). A construction registers its
// self-test here, as a function that returns true only if every one of its
// known-answer vectors comes out the way §4.5 requires. A construction with
// no entry (every one today) has nothing further to check beyond "this
// runtime has a CONSTRUCTIONS entry for it at all" — true for `ed25519-pure`
// on every supported Node version, so `EdDSA` needs no self-test to stay
// mandatory-to-implement (RFC-0032 §4.5).
//
// This is deliberately generic, not a per-algorithm hardcoded skip list:
// `isAlgorithmImplemented` below reads whichever construction a row names,
// so a later row reusing `rfc10073-mldsa-ed25519` needs no new self-test of
// its own, and a future PR replacing this self-test's own logic (not its
// registration) is the only way its answer could change.

// RFC-0033 §4.5's three known-answer checks need one key/message and three
// signatures, pulled verbatim (not read from disk at run time — the same
// reason RFC-0032 §4.5 gives for REGISTRY itself: a file on disk is a file
// whatever wrote it could have gotten wrong, or an attacker with write
// access to it could edit to make this self-test always pass) from
// conformance/vectors/signature/ml-dsa-65-ed25519.json:
//   - 'kcp-valid' / 'kcp-valid-signed-with-node-crypto'  (message, public key,
//     and the valid-signature pair, used as RFC-0033 §4.5 point 1)
//   - 'mldsa-primitive-context-empty' (same key/message; the ML-DSA
//     component signed with an empty primitive context instead of the
//     Label — §4.5 point 2, the exact defect Node 22.23.5/24.7.0 have)
//   - 'kcp-last-byte-flipped' (same key/message/ML-DSA-component; one byte
//     of the Ed25519 component changed — §4.5 point 3)
const MLDSA65_ED25519_SELFTEST_MESSAGE_B64 =
  "a2NwX3ZlcnNpb246ICIwLjYiCnByb2plY3Q6IGNvbmZvcm1hbmNlLXNlcnZpbmctY2xlYW4tc2lnbmVkCnZlcnNpb246IDEuMC4wCnVwZGF0ZWQ6ICIyMDI2LTEyLTAzIgpsYW5ndWFnZTogZW4KbGljZW5zZTogIkFwYWNoZS0yLjAiCmluZGV4aW5nOiBvcGVuCgp1bml0czoKICAtIGlkOiBoYXNoZWQtZG9jCiAgICBwYXRoOiBkb2MubWQKICAgIGludGVudDogIkEga25vd2xlZGdlIHVuaXQgd2l0aCBhIGNvcnJlY3QgY29udGVudF9oYXNoLCB1bmRlciBhIHZhbGlkbHkgc2lnbmVkIG1hbmlmZXN0LiIKICAgIHNjb3BlOiBnbG9iYWwKICAgIGF1ZGllbmNlOiBbaHVtYW4sIGFnZW50XQogICAgdHJpZ2dlcnM6IFtoYXNoZWRdCiAgICBraW5kOiBrbm93bGVkZ2UKICAgIGNvbnRlbnRfaGFzaDoKICAgICAgYWxnb3JpdGhtOiBzaGEyNTYKICAgICAgdmFsdWU6ICIzYjZlMDM0ZTk3Zjc2NjA2NDY3ZWVkMDRjMzg0MTZhNDEzNjk2MjA3M2YxODk3OWZhZWVlZjk4MTE4ZTBiZGRhIgo=";

const MLDSA65_ED25519_SELFTEST_PUBLIC_KEY =
  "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";

const MLDSA65_ED25519_SELFTEST_VALID_SIGNATURE =
  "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";

const MLDSA65_ED25519_SELFTEST_EMPTY_MLDSA_CONTEXT_SIGNATURE =
  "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";

const MLDSA65_ED25519_SELFTEST_TAMPERED_ED25519_SIGNATURE =
  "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";

const CONSTRUCTION_SELF_TESTS: Record<string, () => boolean> = {
  "rfc10073-mldsa-ed25519": () => {
    const row = REGISTRY.find((r) => r.name === "ML-DSA-65-Ed25519");
    if (!row) return false; // defensive; REGISTRY always has this row today

    try {
      const message = Buffer.from(MLDSA65_ED25519_SELFTEST_MESSAGE_B64, "base64");
      const publicKey = Buffer.from(MLDSA65_ED25519_SELFTEST_PUBLIC_KEY, "base64");

      // RFC-0033 §4.5 point 1: a positive vector, held as a constant, verifies.
      const positive = verifyRfc10073MldsaEd25519(
        row,
        publicKey,
        message,
        Buffer.from(MLDSA65_ED25519_SELFTEST_VALID_SIGNATURE, "base64")
      );
      if (!positive) return false;

      // RFC-0033 §4.5 point 2: the same key and message with the ML-DSA
      // component signed under an empty primitive context does NOT verify.
      // This is the specific check that catches a runtime (Node 22.23.5,
      // 24.7.0) that imports the key fine, reports its type correctly, and
      // still silently ignores the `context` option.
      const emptyMldsaContextRejected = !verifyRfc10073MldsaEd25519(
        row,
        publicKey,
        message,
        Buffer.from(MLDSA65_ED25519_SELFTEST_EMPTY_MLDSA_CONTEXT_SIGNATURE, "base64")
      );
      if (!emptyMldsaContextRejected) return false;

      // RFC-0033 §4.5 point 3: the positive vector with one bit (here, one
      // byte) of the Ed25519 component changed does NOT verify — the AND
      // semantics of §4.2 actually hold, not just the ML-DSA half.
      const tamperedEd25519Rejected = !verifyRfc10073MldsaEd25519(
        row,
        publicKey,
        message,
        Buffer.from(MLDSA65_ED25519_SELFTEST_TAMPERED_ED25519_SIGNATURE, "base64")
      );
      return tamperedEd25519Rejected;
    } catch {
      // RFC-0033 §4.5: "Any other outcome, including ... an exception,
      // means it is not [implemented]."
      return false;
    }
  },
};

const capabilityCache = new Map<string, boolean>();

/**
 * True if `construction` (a `CONSTRUCTIONS` key, e.g. `rfc10073-mldsa-ed25519`)
 * is one this runtime can actually run, per the self-test of RFC-0033 §4.5.
 * Memoized by construction name, not by algorithm/row name: the self-test
 * result is a property of the construction's code running against *this*
 * process's crypto backend, and — per the comment on `CONSTRUCTION_SELF_TESTS`
 * above — a later row that reuses an existing construction shares its
 * existing self-test outcome with no new entry needed. Keying by construction
 * also means this is correct for a caller-supplied test table whose row name
 * isn't in `REGISTRY` at all (e.g. `dispatch-synthetic-row.json`'s
 * `X-KCP-TEST`): what matters is which construction the row names, never
 * whether that exact row name happens to appear in the production registry.
 *
 * This is the single gate every verification path must pass through before
 * it runs real cryptography — `isAlgorithmImplemented` below and
 * `verifyCandidate`'s dispatch both call this, so neither can observe a
 * different answer than the other for the same construction.
 */
function isConstructionImplemented(construction: string): boolean {
  const cached = capabilityCache.get(construction);
  if (cached !== undefined) return cached;

  const selfTest = CONSTRUCTION_SELF_TESTS[construction];
  const result = selfTest ? selfTest() : true;
  capabilityCache.set(construction, result);
  return result;
}

/** True if `algorithm` is a registered name whose construction this runtime
 *  can actually run, per the self-test of RFC-0033 §4.5. */
export function isAlgorithmImplemented(algorithm: string): boolean {
  const row = REGISTRY.find((r) => r.name === algorithm);
  if (!row || !CONSTRUCTIONS[row.construction]) return false;
  return isConstructionImplemented(row.construction);
}

export type CandidateResult = "verified" | "failed" | "unsupported";

/** A signature candidate — the envelope's top level, or one element of
 *  `additional_signatures` (RFC-0032 §3.2, §6). */
export interface EnvelopeCandidate {
  key_id: string;
  algorithm: string;
  public_key: string;
  signature: string;
}

/**
 * Layer 2 (RFC-0032 §5.1's inner loop body, §5.2): pure, takes an explicit
 * table. Only unit tests ever pass a table other than REGISTRY — see
 * conformance/vectors/signature/dispatch-synthetic-row.json, which this
 * function's own dispatch test (in each package) replays. Verification
 * order per §5.2: look the algorithm up by name (never by key shape), then
 * confirm the registry's exact key/signature encoding, then run the
 * construction. "unsupported" means no row names this algorithm, or the row
 * names a construction this runtime doesn't implement — distinct from
 * "failed" (wrong encoding or a cryptographic verification failure), because
 * the caller treats the two differently for a non-top-level candidate (§5.1).
 */
export function verifyCandidate(
  table: readonly RegistryRow[],
  candidate: EnvelopeCandidate,
  message: Buffer
): CandidateResult {
  const row = table.find((r) => r.name === candidate.algorithm);
  if (!row) return "unsupported";
  const construction = CONSTRUCTIONS[row.construction];
  // RFC-0033 §4.5: a row's construction being present in `CONSTRUCTIONS` is
  // not the same question as whether THIS runtime can actually run it
  // correctly — that is decided only by the construction's own known-answer
  // self-test (`isConstructionImplemented`), never by key import succeeding
  // or a version check (§4.5's two Node builds that import an ML-DSA key
  // fine and still get verification wrong in opposite ways). Skipping this
  // check here was the gap: the self-test already answered "not implemented"
  // correctly on such a runtime, but nothing downstream of it consulted that
  // answer, so a real vector was attempted anyway and came back "failed"
  // instead of "unsupported" — fatal for an additional candidate (RFC-0032
  // §5.1/§6.3) that should instead have been recorded and skipped.
  if (!construction || !isConstructionImplemented(row.construction)) return "unsupported";

  let pk: Buffer;
  let sig: Buffer;
  try {
    pk = Buffer.from(candidate.public_key, "base64");
    sig = Buffer.from(candidate.signature, "base64");
  } catch {
    return "failed";
  }
  const prefix = Buffer.from(row.spki_prefix_hex, "hex");
  if (pk.length !== row.public_key_len) return "failed";
  if (!pk.subarray(0, prefix.length).equals(prefix)) return "failed";
  if (sig.length !== row.signature_len) return "failed";

  return construction(row, pk, message, sig) ? "verified" : "failed";
}

// --- 3a. Strict envelope parsing (RFC-0032 §3.3, §6.2) ----------------------

/** A parsed, well-formed envelope (RFC-0032 §3.2). */
export interface ParsedEnvelope extends EnvelopeCandidate {
  additionalSignatures: EnvelopeCandidate[];
}

export type EnvelopeParseResult =
  | { ok: true; envelope: ParsedEnvelope }
  | { ok: false; reason: string };

const MAX_ENVELOPE_BYTES = 65536;

/** RFC 4648 §4 standard alphabet, padded. */
const BASE64_SHAPE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** RFC-0032 §3.3 rule 7: decoding and re-encoding must yield the identical string. */
export function isCanonicalBase64(s: string): boolean {
  if (!BASE64_SHAPE.test(s)) return false;
  return Buffer.from(s, "base64").toString("base64") === s;
}

/** RFC 8259-only UTF-8 validation (Buffer#toString("utf8") silently replaces
 *  invalid sequences with U+FFFD instead of rejecting them, so it cannot be
 *  used for RFC-0032 §3.3 rule 2 on its own). Rejects overlong encodings,
 *  truncated sequences, and surrogate code points. */
function isValidUtf8(buf: Buffer): boolean {
  let i = 0;
  const n = buf.length;
  while (i < n) {
    const b0 = buf[i];
    if (b0 <= 0x7f) {
      i += 1;
      continue;
    }
    let len: number;
    let min: number;
    let cp: number;
    if ((b0 & 0xe0) === 0xc0) {
      len = 2;
      min = 0x80;
      cp = b0 & 0x1f;
    } else if ((b0 & 0xf0) === 0xe0) {
      len = 3;
      min = 0x800;
      cp = b0 & 0x0f;
    } else if ((b0 & 0xf8) === 0xf0) {
      len = 4;
      min = 0x10000;
      cp = b0 & 0x07;
    } else {
      return false;
    }
    if (i + len > n) return false;
    for (let k = 1; k < len; k += 1) {
      const b = buf[i + k];
      if ((b & 0xc0) !== 0x80) return false;
      cp = (cp << 6) | (b & 0x3f);
    }
    if (cp < min || cp > 0x10ffff) return false;
    if (cp >= 0xd800 && cp <= 0xdfff) return false;
    i += len;
  }
  return true;
}

// Minimal RFC 8259 JSON parser. JSON.parse() cannot be used for strict
// parsing because it silently keeps only the last of two members with the
// same name (RFC-0032 §11, Appendix A rows R6-R8) — exactly the thing §3.3
// rule 5 / §6.2 rule 5 must detect. This parser tracks, for every object it
// parses, whether any key repeated at that object's own level (not
// recursively) so callers can apply the rule exactly where RFC-0032 scopes
// it: the envelope's top level, and each `additional_signatures` element —
// never inside the value of some other, ignored top-level member.

class JsonSyntaxError extends Error {}

type JsonAst =
  | { kind: "object"; map: Map<string, JsonAst>; duplicateKey: boolean }
  | { kind: "array"; items: JsonAst[] }
  | { kind: "string"; value: string }
  | { kind: "number" }
  | { kind: "true" }
  | { kind: "false" }
  | { kind: "null" };

function parseJsonText(text: string): JsonAst {
  let i = 0;
  const n = text.length;

  const isWs = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r";
  const skipWs = () => {
    while (i < n && isWs(text[i])) i += 1;
  };
  const fail = (msg: string): never => {
    throw new JsonSyntaxError(msg);
  };

  function parseValue(): JsonAst {
    skipWs();
    if (i >= n) return fail("unexpected end of input");
    const c = text[i];
    if (c === "{") return parseObject();
    if (c === "[") return parseArray();
    if (c === '"') return { kind: "string", value: parseStringLiteral() };
    if (c === "-" || (c >= "0" && c <= "9")) {
      parseNumberLiteral();
      return { kind: "number" };
    }
    if (text.startsWith("true", i)) {
      i += 4;
      return { kind: "true" };
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return { kind: "false" };
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return { kind: "null" };
    }
    return fail(`unexpected character '${c}' at offset ${i}`);
  }

  function parseObject(): JsonAst {
    i += 1; // '{'
    const map = new Map<string, JsonAst>();
    let duplicateKey = false;
    skipWs();
    if (text[i] === "}") {
      i += 1;
      return { kind: "object", map, duplicateKey };
    }
    for (;;) {
      skipWs();
      if (text[i] !== '"') return fail("expected a string key");
      const key = parseStringLiteral();
      skipWs();
      if (text[i] !== ":") return fail("expected ':' after object key");
      i += 1;
      const value = parseValue();
      if (map.has(key)) duplicateKey = true;
      map.set(key, value); // last occurrence wins — matches JSON.parse's own default
      skipWs();
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === "}") {
        i += 1;
        break;
      }
      return fail("expected ',' or '}' in object");
    }
    return { kind: "object", map, duplicateKey };
  }

  function parseArray(): JsonAst {
    i += 1; // '['
    const items: JsonAst[] = [];
    skipWs();
    if (text[i] === "]") {
      i += 1;
      return { kind: "array", items };
    }
    for (;;) {
      items.push(parseValue());
      skipWs();
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === "]") {
        i += 1;
        break;
      }
      return fail("expected ',' or ']' in array");
    }
    return { kind: "array", items };
  }

  function parseStringLiteral(): string {
    i += 1; // opening '"'
    let out = "";
    for (;;) {
      if (i >= n) return fail("unterminated string");
      const c = text[i];
      const code = text.charCodeAt(i);
      if (c === '"') {
        i += 1;
        break;
      }
      if (c === "\\") {
        i += 1;
        if (i >= n) return fail("unterminated escape sequence");
        const e = text[i];
        if (e === '"') {
          out += '"';
          i += 1;
        } else if (e === "\\") {
          out += "\\";
          i += 1;
        } else if (e === "/") {
          out += "/";
          i += 1;
        } else if (e === "b") {
          out += "\b";
          i += 1;
        } else if (e === "f") {
          out += "\f";
          i += 1;
        } else if (e === "n") {
          out += "\n";
          i += 1;
        } else if (e === "r") {
          out += "\r";
          i += 1;
        } else if (e === "t") {
          out += "\t";
          i += 1;
        } else if (e === "u") {
          const hex = text.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return fail("invalid \\u escape");
          out += String.fromCharCode(parseInt(hex, 16));
          i += 5;
        } else {
          return fail(`invalid escape '\\${e}'`);
        }
      } else if (code < 0x20) {
        return fail("unescaped control character in string");
      } else {
        out += c;
        i += 1;
      }
    }
    return out;
  }

  function parseNumberLiteral(): void {
    const start = i;
    if (text[i] === "-") i += 1;
    if (text[i] === "0") {
      i += 1;
    } else if (text[i] >= "1" && text[i] <= "9") {
      i += 1;
      while (text[i] >= "0" && text[i] <= "9") i += 1;
    } else {
      return fail("invalid number");
    }
    if (text[i] === ".") {
      i += 1;
      if (!(text[i] >= "0" && text[i] <= "9")) return fail("invalid number");
      while (text[i] >= "0" && text[i] <= "9") i += 1;
    }
    if (text[i] === "e" || text[i] === "E") {
      i += 1;
      if (text[i] === "+" || text[i] === "-") i += 1;
      if (!(text[i] >= "0" && text[i] <= "9")) return fail("invalid number");
      while (text[i] >= "0" && text[i] <= "9") i += 1;
    }
    if (i === start) return fail("invalid number");
  }

  const value = parseValue();
  skipWs();
  if (i !== n) return fail("content after the JSON value");
  return value;
}

const ADDITIONAL_SIGNATURE_MEMBERS = ["key_id", "algorithm", "public_key", "signature"] as const;

/**
 * Strict envelope parsing (RFC-0032 §3.3, §6.2). Never throws — a `.sig` that
 * is present but cannot be used always yields `{ ok: false }` ("malformed" /
 * tier `failed` in the caller), never an unhandled error (§3.3, closing the
 * uncaught-TypeError-on-`null`-`.sig` defect of RFC-0032 §1.3/§9.2).
 */
export function parseEnvelope(raw: Buffer): EnvelopeParseResult {
  const fail = (reason: string): EnvelopeParseResult => ({ ok: false, reason });

  if (raw.length > MAX_ENVELOPE_BYTES) {
    return fail(`envelope is larger than ${MAX_ENVELOPE_BYTES} bytes (RFC-0032 §3.3 rule 1)`);
  }
  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    return fail("envelope starts with a UTF-8 byte order mark (RFC-0032 §3.3 rule 2)");
  }
  if (!isValidUtf8(raw)) {
    return fail("envelope is not valid UTF-8 (RFC-0032 §3.3 rule 2)");
  }

  const text = raw.toString("utf8");
  let top: JsonAst;
  try {
    top = parseJsonText(text);
  } catch {
    return fail(
      "envelope is not exactly one well-formed JSON value — not JSON, YAML-only syntax, " +
        "an empty file, or content after the value (RFC-0032 §3.3 rule 3)"
    );
  }

  if (top.kind !== "object") {
    return fail("envelope JSON value is not an object (RFC-0032 §3.3 rule 4)");
  }
  if (top.duplicateKey) {
    return fail("envelope object has a repeated member name (RFC-0032 §3.3 rule 5)");
  }

  const requiredString = (name: string): string | null => {
    const v = top.map.get(name);
    if (!v || v.kind !== "string") return null;
    return v.value;
  };

  const key_id = requiredString("key_id");
  if (key_id === null || key_id === "") {
    return fail("envelope 'key_id' is absent, not a string, or empty (RFC-0032 §3.3 rule 6)");
  }
  const algorithm = requiredString("algorithm");
  if (algorithm === null) {
    return fail("envelope 'algorithm' is absent or not a string (RFC-0032 §3.3 rule 6)");
  }
  const public_key = requiredString("public_key");
  if (public_key === null) {
    return fail("envelope 'public_key' is absent or not a string (RFC-0032 §3.3 rule 6)");
  }
  const signature = requiredString("signature");
  if (signature === null) {
    return fail("envelope 'signature' is absent or not a string (RFC-0032 §3.3 rule 6)");
  }
  if (!isCanonicalBase64(public_key) || !isCanonicalBase64(signature)) {
    return fail("envelope 'public_key' or 'signature' is not canonical base64 (RFC-0032 §3.3 rule 7)");
  }

  const additionalSignatures: EnvelopeCandidate[] = [];
  const additionalAst = top.map.get("additional_signatures");
  // RFC-0032 §6.2, final sentence: "An empty array is permitted and is the
  // same as an absent member." That applies before any of rules 1-5 —
  // including rule 1's top-level-algorithm check — so an empty array must
  // be treated as absent rather than evaluated against those rules.
  const additionalIsEmptyArray =
    additionalAst !== undefined &&
    additionalAst.kind === "array" &&
    additionalAst.items.length === 0;
  if (additionalAst !== undefined && !additionalIsEmptyArray) {
    if (algorithm !== "EdDSA") {
      return fail(
        "additional_signatures is present but the top-level algorithm is not EdDSA (RFC-0032 §6.2 rule 1)"
      );
    }
    if (additionalAst.kind !== "array" || additionalAst.items.length > 4) {
      return fail(
        "additional_signatures is not an array, or has more than 4 elements (RFC-0032 §6.2 rule 2)"
      );
    }
    const allowed = new Set<string>(ADDITIONAL_SIGNATURE_MEMBERS);
    for (const item of additionalAst.items) {
      if (item.kind !== "object") {
        return fail("additional_signatures element is not a JSON object (RFC-0032 §6.2 rule 3)");
      }
      const keys = [...item.map.keys()];
      const hasDisallowed = keys.some((k) => !allowed.has(k));
      const missingRequired = ADDITIONAL_SIGNATURE_MEMBERS.some((k) => !item.map.has(k));
      if (hasDisallowed || missingRequired) {
        return fail(
          "additional_signatures element has a member other than the four allowed, or lacks one " +
            "of them — in particular, an element MUST NOT itself contain additional_signatures " +
            "(no nesting) (RFC-0032 §6.2 rule 4)"
        );
      }
      const entry: Partial<EnvelopeCandidate> = {};
      let nonString = false;
      for (const k of ADDITIONAL_SIGNATURE_MEMBERS) {
        const v = item.map.get(k)!;
        if (v.kind !== "string") {
          nonString = true;
          break;
        }
        entry[k] = v.value;
      }
      if (nonString) {
        return fail("additional_signatures element has a non-string member (RFC-0032 §6.2 rule 4)");
      }
      if (item.duplicateKey) {
        return fail("additional_signatures element has a repeated member name (RFC-0032 §6.2 rule 5)");
      }
      if (entry.key_id === "") {
        return fail("additional_signatures element has an empty key_id (RFC-0032 §6.2 rule 5)");
      }
      if (!isCanonicalBase64(entry.public_key!) || !isCanonicalBase64(entry.signature!)) {
        return fail(
          "additional_signatures element's public_key or signature is not canonical base64 (RFC-0032 §6.2 rule 5)"
        );
      }
      additionalSignatures.push(entry as EnvelopeCandidate);
    }
  }

  return { ok: true, envelope: { key_id, algorithm, public_key, signature, additionalSignatures } };
}

// --- 3b. Verification procedure (RFC-0032 §5.1) -----------------------------

export interface VerifiedCandidateInfo {
  key_id: string;
  algorithm: string;
  public_key: string;
  /** True for the envelope's top-level signature, false for one drawn from
   *  `additional_signatures`. Candidates are always in envelope order, top
   *  level first (RFC-0032 §5.4). */
  isTop: boolean;
  /** 0 for the top level, 1-4 for `additional_signatures[position - 1]`
   *  (RFC-0032 §5.1's envelope order). `candidates` and `unsupported` below
   *  are each internally ordered but are two separate arrays, so a caller
   *  that needs the TRUE envelope order across both (RFC-0032/0033 §9's
   *  `additional` render-output block, which must list every other
   *  candidate "as its own entry" without implying an order neither RFC
   *  specifies but that still must be deterministic, C1) sorts on this
   *  field rather than concatenating the two arrays as given. */
  position: number;
}

export interface UnsupportedCandidateInfo {
  key_id: string;
  algorithm: string;
  /** See `VerifiedCandidateInfo.position`. */
  position: number;
}

export type VerifyEnvelopeResult =
  | { outcome: "malformed"; reason: string }
  | { outcome: "failed"; reason: string }
  | {
      outcome: "verified";
      /** Every candidate that cryptographically verified, top level first. */
      candidates: VerifiedCandidateInfo[];
      /** Candidates (always from additional_signatures — RFC-0032 §5.1: "the
       *  top level is never skipped") whose algorithm this runtime does not
       *  implement. Recorded, never silently dropped (RFC-0032 §6.3). */
      unsupported: UnsupportedCandidateInfo[];
    };

/**
 * RFC-0032 §5.1's verify() procedure, minus the caller-specific parts
 * (origin pinning and scope, which only the renderer implements — RFC-0018
 * §4.1 — and allowlist standing itself, §5.3, which depends on a consumer's
 * own allowlist shape). This function answers only "is the envelope
 * well-formed, and which candidates verify" — callers combine that with
 * `allowlistKeyMatch` and their own tiering rules.
 *
 * Does not read `sigPath` itself — the CLI's RFC-0022 composition resolver
 * fetches an included source's `.sig` over HTTP(S) as well as from disk, so
 * only the caller knows how to obtain the bytes.
 */
export function verifyEnvelope(manifestBytes: Buffer, sigRaw: Buffer): VerifyEnvelopeResult {
  const parsed = parseEnvelope(sigRaw);
  if (!parsed.ok) return { outcome: "malformed", reason: parsed.reason };

  const { envelope } = parsed;
  const all: EnvelopeCandidate[] = [
    { key_id: envelope.key_id, algorithm: envelope.algorithm, public_key: envelope.public_key, signature: envelope.signature },
    ...envelope.additionalSignatures,
  ];

  const candidates: VerifiedCandidateInfo[] = [];
  const unsupported: UnsupportedCandidateInfo[] = [];

  for (let idx = 0; idx < all.length; idx += 1) {
    const c = all[idx];
    const isTop = idx === 0;
    const result = verifyCandidate(REGISTRY, c, manifestBytes);
    if (result === "unsupported") {
      // §5.1: "the top level is never skipped" — an unregistered or
      // unimplemented algorithm at the top level is `failed`, not recorded
      // as an unsupported candidate (that status only ever applies to an
      // additional candidate, which this loop can legitimately skip).
      if (isTop) {
        return {
          outcome: "failed",
          reason: `unsupported signature algorithm '${c.algorithm}'; not implemented by this runtime's REGISTRY (RFC-0032 §4, RFC-0033 §3.5)`,
        };
      }
      unsupported.push({ key_id: c.key_id, algorithm: c.algorithm, position: idx });
      continue;
    }
    if (result === "failed") {
      return {
        outcome: "failed",
        reason: isTop
          ? "signature verification failed"
          : `signature verification failed for additional candidate '${c.key_id}'`,
      };
    }
    candidates.push({ key_id: c.key_id, algorithm: c.algorithm, public_key: c.public_key, isTop, position: idx });
  }

  return { outcome: "verified", candidates, unsupported };
}

// --- Allowlist binding (RFC-0032 §5.3) --------------------------------------

/** The fields of an allowlist entry this module cares about — a subset of
 *  each caller's own (richer) allowlist-entry type. */
export interface AllowlistEntryLike {
  key_id?: string;
  algorithm?: string;
  public_key?: string;
}

/** True if `name` is a row of REGISTRY. */
export function isRegisteredAlgorithm(name: string): boolean {
  return REGISTRY.some((r) => r.name === name);
}

/**
 * True if `name` is a registered row whose `quantum_safe` field is `true`
 * (RFC-0033 §3.1, §6.1). False for an unregistered name — this is a
 * question about the row's own declared property, never a question about
 * whether this runtime can actually verify it (`isAlgorithmImplemented`
 * answers that one); the two are independent (RFC-0033 §6.2: "It is
 * created by the entry's place in the registry, not by what the runtime
 * can verify. A runtime that cannot verify the algorithm still sees the
 * pin, and fails.").
 */
export function isQuantumSafeAlgorithm(name: string): boolean {
  const row = REGISTRY.find((r) => r.name === name);
  return row !== undefined && row.quantum_safe;
}

/**
 * RFC-0032 §5.3: a verified candidate has allowlist standing only when
 * `key_id`, `algorithm` and `public_key` all equal one allowlist entry —
 * the three fields are one unit, replacing the `key_id` + `public_key` join
 * every implementation used before this RFC (the gap RFC-0032 T12 names).
 * An entry without `algorithm` is read as an `EdDSA` entry. An entry whose
 * `algorithm` is present and not a registered name matches nothing (the
 * verifier SHOULD warn about it — left to the caller, which has the
 * allowlist-loading context to report a warning meaningfully).
 */
export function allowlistKeyMatch(
  entry: AllowlistEntryLike,
  candidate: { key_id: string; algorithm: string; public_key: string }
): boolean {
  if (!entry.key_id || !entry.public_key) return false;
  if (entry.key_id !== candidate.key_id) return false;
  if (entry.public_key !== candidate.public_key) return false;
  const entryAlgorithm = entry.algorithm ?? "EdDSA";
  if (!isRegisteredAlgorithm(entryAlgorithm)) return false;
  return entryAlgorithm === candidate.algorithm;
}

/**
 * RFC-0032 §5.4, as revised by RFC-0033 §5.4: "the candidate that
 * determines the tier is the first verified candidate, in envelope order
 * with the top level first, that has allowlist standing and whose
 * algorithm is quantum-safe. If there is none, RFC-0032 §5.4 applies
 * unchanged" — first candidate (top first) with standing; if none has
 * standing, the top-level candidate.
 *
 * `isQuantumSafe` is optional so the one pre-RFC-0033 call site this module
 * still has no reason to change — the RFC-0022 `expected_signer` pin
 * (RFC-0032 §5.4's own words, which RFC-0033 §16 leaves unamended) — keeps
 * its exact two-argument behaviour, byte-for-byte, with no call-site change
 * required. A caller that passes it gets RFC-0033's quantum-safe-first
 * preference instead: `cli/src/render.ts`'s `computeTier` (which is also
 * where the pin itself, RFC-0033 §6, is evaluated — RFC-0032 §5.1 confines
 * scope pinning to the renderer) and `bridge/typescript/src/integrity.ts`'s
 * `verifyManifestSignature` (which has no scope pin to evaluate, but must
 * still rank candidates the same way, so a dual-signed manifest is reported
 * as determined by its hybrid signature there too — RFC-0033 §9, and to
 * agree with the Python/Java bridges' equivalent, independently-implemented
 * ranking). RFC-0033 §5.4 revises the SAME determining-candidate rule §5.4
 * already named, so one function implements both the pinned and unpinned
 * cases without a second, parallel "which candidate wins" rule.
 *
 * `candidatesTopFirst` must be non-empty (true whenever `verifyEnvelope`
 * returned `outcome: "verified"`).
 */
export function determineCandidate<T>(
  candidatesTopFirst: readonly T[],
  hasStanding: (c: T) => boolean,
  isQuantumSafe?: (c: T) => boolean
): T {
  if (isQuantumSafe) {
    for (const c of candidatesTopFirst) {
      if (hasStanding(c) && isQuantumSafe(c)) return c;
    }
  }
  for (const c of candidatesTopFirst) {
    if (hasStanding(c)) return c;
  }
  return candidatesTopFirst[0];
}
