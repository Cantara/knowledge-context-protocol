# RFC-0033: Hybrid Post-Quantum Signature Registration

**Status:** Accepted — promoted to SPEC.md §3.2, §16.2, §16.2a, new §16.2b and §16.5 (C26–C28) by Track B PR B10. Reviewed 2026-12-08 on two lenses: cryptographic soundness (sound) and scope/backward-compatibility (approve). Decision 1 (ML-DSA-65 vs. ML-DSA-44, §14) was confirmed as ML-DSA-65 by the maintainer on 2026-12-08, with the corrected (margin-only, not ecosystem-alignment) reasoning in view; see ## Review Log. The algorithm this RFC registers is implemented and verified across all four runners — TypeScript bridge, CLI, Python bridge, Java bridge — as of Track B PRs B2–B9; `conformance/registry/signature-algorithms.json` now carries both rows (§3.2 below is a historical record of this draft's state on 2026-12-08, before PR B2 added the row — it is superseded by Track B and left unchanged as evidence of what the draft proposed).
**Author:** Thor Henning Hetland (eXOReaction AS)
**Created:** 2026-12-08
**Promoted:** SPEC.md §3.2, §16.2, §16.2a, new §16.2b, §16.5 (`kcp_version` moved to `"0.34"` at promotion, as a version-lockstep side effect, not because this RFC adds manifest surface — see CHANGELOG.md's `[0.34.0]` entry)
**Depends on:** RFC-0032 (Signature Envelope and Algorithm Registry), RFC-0018 (Trusted Render Pipeline), RFC-0004 (Trust and Compliance)
**Amended, at promotion (§16, applied by PR B10):** RFC-0032 (§4.3 gains a row, §4.4 a construction, §5.4 the determining-candidate rule; §14 question 2 is answered), RFC-0018 (§2 adds T13 and T14; §4.1 gains the quantum-safe pin; §5.2 and §9), RFC-0019 (§3.3), SPEC.md §3.2, §16.2, §16.2a, new §16.2b, §16.5. Track B's implementation PRs (B2–B9) landed the mechanism without touching RFC or SPEC text, per this section's own stated practice; PR B10 applies the amendments §16 lists.
**Related:** RFC-0019 (Unit Content Integrity), RFC-0022 (Composition Integrity), RFC 10073 (Composite ML-DSA)

Evidence labels used in this document:

- **[verified]** — run or read for this draft on 2026-12-08. Appendix A says how.
- **[reasoned]** — follows from verified facts; not executed.
- **[unverified]** — believed, not checked here. Treat as a question.

---

## Summary

RFC-0032 made the signature algorithm a row in a closed registry and left
the registry with one row, `EdDSA`. After it, every KCP signature is still
Ed25519. This RFC adds the second row and the consumer-side rule that makes
the second row matter:

1. **One new algorithm** (§3): `ML-DSA-65-Ed25519`, the RFC 10073 composite
   `id-MLDSA65-Ed25519-SHA512` with the application context
   `KCP-MANIFEST-SIG-V1`. `EdDSA` is unchanged and stays mandatory to
   implement.
2. **One new construction** (§4): `rfc10073-mldsa-ed25519`. A signature is
   valid only if the ML-DSA-65 component **and** the Ed25519 component both
   verify. The procedure is written as two verification calls joined by a
   boolean AND.
3. **`quantum_safe` gets a meaning** (§6.1). RFC-0032 put the field in the
   row schema with no behaviour. Here it is `true` for the new row and
   drives the next two items.
4. **Quantum-safe pin** (§6). An allowlist entry for a quantum-safe
   algorithm that has a `scope` requires a quantum-safe signature for every
   origin in that scope. A manifest from such an origin that is unsigned,
   or signed only with `EdDSA`, is `failed`. It is not demoted to `known`.
5. **Policy vocabulary** (§7): `policy.require_quantum_safe` in the
   allowlist file, and a reserved bridge option. This RFC defines the names
   and meanings; it does not require the bridge option to be built.
6. **A deprecation rule for `EdDSA`-only signatures that deprecates
   nothing** (§11): `EdDSA` stays accepted, and the RFC states what a later
   RFC would have to show to change that.

What this RFC does not give: protection for a consumer who does not pin. A
dual-signed manifest read by a consumer without a quantum-safe pin is
accepted on its Ed25519 signature, exactly as today (§15, R3).

---

## 1. Problem Statement

### 1.1 Every KCP signature is Ed25519

RFC-0032 §13 says so in its own words: "No new cryptographic strength."
The registry, the fail-closed rules, the allowlist binding and the
`additional_signatures` container exist and are tested with one algorithm.
A forged Ed25519 signature under an allowlisted key yields tier `trusted`
in every verifier.

### 1.2 Why add a second algorithm now

Three inputs motivated the work. None of them is relied on as fact by this
RFC, and the design holds if all three turn out to be wrong.

| Input | Status |
|-------|--------|
| A quantum computer able to run Shor's algorithm breaks Ed25519 | An established future risk with no date. |
| A reported classical weakness in 256-bit curves | Unconfirmed and contested. Known to the author only through secondary reporting. **[unverified]** |
| A December 2026 NSA advisory said to list EdDSA as not approved under CNSA 2.0 | Not read for this draft. The design review before it reports that every attempt to fetch it failed, and it was not attempted again here. **[unverified]** |

What can be said without them: a manifest signature is checked long after
it is made, the allowlist is long-lived configuration, and changing the
algorithm of a deployed signature takes a producer change, a consumer
change and an overlap period. Track A built the overlap mechanism. This
RFC uses it while Ed25519 is still unbroken, which is the only time a
migration can be done without a flag day.

### 1.3 What RFC-0032 left for this RFC

- A second registry row and, with it, the first test of dispatch between
  two different constructions (RFC-0032 §10, last paragraph).
- Behaviour for `quantum_safe` (RFC-0032 §14, question 2).
- Downgrade from a stronger algorithm to a weaker one (RFC-0032 §2, "out
  of scope").
- Whether a consumer can require a particular additional signature
  (RFC-0032 §6.4, last sentence).

---

## 2. Threat Model Additions

Two rows are added to RFC-0018 §2 at promotion:

| # | Threat | Vector |
|---|--------|--------|
| T13 | Signature downgrade | A manifest that carries, or should carry, a quantum-safe signature is presented with only a classical one: the hybrid entry is removed from `additional_signatures`, the envelope is replaced by an `EdDSA`-only one, or the `.sig` file is deleted. A verifier that accepts whatever is present settles for the weaker algorithm. |
| T14 | Break of the classical algorithm | Cryptanalysis of Ed25519, classical or quantum, lets an attacker forge `EdDSA` signatures under a key that consumers still allowlist. |

Mitigation, stated with its limit:

- T13 and T14 end in tier `failed` **only for an origin that the consumer
  has quantum-safe pinned** (§6), and only in a verifier that implements
  this RFC and applies scope pinning. Today that is the renderer.
- `policy.require_quantum_safe` (§7.1) limits both to tier `known` for
  every origin, for a consumer who sets it.
- For every other consumer, T14 is not mitigated at all by anything a
  producer publishes.
- At a bridge, both remain open: bridges do not implement scopes and serve
  unsigned manifests (RFC-0032 §13). §7.2 reserves the option that would
  close this.

Out of scope: a break of ML-DSA together with a break of Ed25519; a break
of SHA-512 collision resistance; compromise of a signing key.

---

## 3. Registered Algorithm

### 3.1 The row

This RFC adds exactly one row to the KCP Signature Algorithm Registry. The
`EdDSA` row of RFC-0032 §4.3 is not changed in any field.

| `name` | Requirement | `quantum_safe` | `public_key` after base64 decoding | `signature` after base64 decoding | `construction` |
|--------|-------------|----------------|-------------------------------------|------------------------------------|----------------|
| `EdDSA` | Mandatory to implement for verifiers (unchanged) | `false` | exactly 44 bytes: `302a300506032b6570032100` followed by the 32-byte key | exactly 64 bytes | `ed25519-pure` |
| `ML-DSA-65-Ed25519` | Optional for verifiers (§3.5) | `true` | exactly 2005 bytes: `308207d1300a06082b06010505070630038207c100` followed by the 1952-byte ML-DSA-65 public key and the 32-byte Ed25519 public key | exactly 3373 bytes: the 3309-byte ML-DSA-65 signature followed by the 64-byte Ed25519 signature | `rfc10073-mldsa-ed25519` |

The new row in the registry's data format:

```json
{
  "name": "ML-DSA-65-Ed25519",
  "quantum_safe": true,
  "spki_prefix_hex": "308207d1300a06082b06010505070630038207c100",
  "public_key_len": 2005,
  "signature_len": 3373,
  "construction": "rfc10073-mldsa-ed25519",
  "params": {
    "mldsa_parameter_set": "ML-DSA-65",
    "mldsa_public_key_len": 1952,
    "mldsa_signature_len": 3309,
    "label": "COMPSIG-MLDSA65-Ed25519-SHA512",
    "context": "KCP-MANIFEST-SIG-V1"
  }
}
```

`label` and `context` are ASCII strings; an implementation converts them
to bytes by their ASCII values. `params` holds what differs between rows
that could share this construction. What the construction itself fixes is
in §4.1.

The lengths must be consistent: `public_key_len` minus the prefix length
minus `mldsa_public_key_len` is 32, and `signature_len` minus
`mldsa_signature_len` is 64. A row for which that does not hold is not a
valid row for this construction.

### 3.2 The registry file is not changed by this draft

> **Superseded by Track B, promoted (PR B10).** This section is left as
> written on 2026-12-08: a record of why the draft did not add the row
> itself. PR B2 added the row to the file below and loosened the four
> registry tests from "table equals file" to "every row the
> implementation claims equals the file's row" (RFC-0032 §4.5), exactly
> as §10.5 planned; PRs B2–B9 then wired real verification for the row in
> all four implementations. `conformance/registry/signature-algorithms.json`
> now has two rows, and the vector file's `proposed_registry_row` is read
> by those tests.

RFC-0032 §4.2 names `conformance/registry/signature-algorithms.json` as
the normative machine-readable form. This draft does **not** add the row
to that file. Reason: each of the four implementations has a test that
compares its table with the file, and all four compare the whole file,
not "every row it claims to support" as RFC-0032 §4.5 words it. With the
row added and nothing else changed, all four tests fail **[verified,
Appendix A.6]**.

Until the conformance change that follows this RFC adds the row to the
file (§10.5), the table and the JSON block in §3.1 are the definition, and
the same row is carried as `proposed_registry_row` in
`conformance/vectors/signature/ml-dsa-65-ed25519.json`, which no test
reads yet.

### 3.3 Key encoding

`public_key` is the DER SubjectPublicKeyInfo of the composite key:

```
30 82 07 d1                      SEQUENCE, 2001 bytes
   30 0a                         SEQUENCE, 10 bytes   (AlgorithmIdentifier, no parameters)
      06 08 2b 06 01 05 05 07 06 30     OID 1.3.6.1.5.5.7.6.48  (id-MLDSA65-Ed25519-SHA512)
   03 82 07 c1 00                BIT STRING, 1985 bytes, 0 unused bits
      <1952-byte ML-DSA-65 public key> <32-byte Ed25519 public key>
```

The OID, the absence of parameters and the concatenation order are from
RFC 10073 §4.1, §5.1 and §6 **[verified by reading]**. The 21-byte prefix
is confirmed by a parser this repository did not write: Bouncy Castle's
composite `KeyFactory` loads a key built this way and rejects the same
bytes with the OID arc changed or the length off by one **[verified,
Appendix A.2]**. In base64 the key is 2676 characters and begins
`MIIH0TAKBggrBgEFBQcGMAOCB8EA`.

As for `EdDSA`, a verifier confirms the key with the constant prefix and
the exact length. It does not run a DER parser over it.

### 3.4 The name

`ML-DSA-65-Ed25519` follows the naming pattern of
`draft-ietf-jose-pq-composite-sigs`, but it is a KCP registry name and not
a JOSE `alg` value:

- Revision 07 of that draft (23 November 2026, the current revision)
  defines five composites. The only one with Ed25519 is
  `ML-DSA-44-Ed25519`; there is no `ML-DSA-65-Ed25519` **[verified]**.
- That draft requires the application context to be the empty string
  **[verified]**. The KCP algorithm uses a non-empty one (§4.3), so a
  signature valid under one is invalid under the other even where the
  parameter sets agree.

If a later JOSE revision registers the same name with an empty context,
the two will differ in meaning. RFC-0032 §3.5 already says the envelope is
not a JWS; this is one more place where that matters.

### 3.5 Requirement level

`ML-DSA-65-Ed25519` is optional for verifiers in the version that promotes
this RFC. A verifier that does not implement it, or implements it but
cannot run it in the current runtime (§4.5), behaves as RFC-0032 §5
already requires for an algorithm it does not implement: `failed` at the
top level, "unsupported" and reported as an additional signature.

It is optional because one supported runtime cannot implement it without a
dependency this RFC declines (§12.1, Decision 4). Making it mandatory is a
later step and depends on the same evidence as §11.

---

## 4. Construction `rfc10073-mldsa-ed25519`

### 4.1 Definition

The construction is Composite ML-DSA as specified in RFC 10073 §3.3, for a
composite whose traditional component is Ed25519 and whose pre-hash is
SHA-512. Fixed by the construction:

| Constant | Value |
|----------|-------|
| `Prefix` | the 32 ASCII bytes `CompositeAlgorithmSignatures2025` (RFC 10073 §2.2) |
| Pre-hash `PH` | SHA-512 |
| Traditional component | Ed25519, RFC 8032 pure mode; 32-byte public key, 64-byte signature |
| ML-DSA mode | FIPS 204 pure ML-DSA (`ML-DSA.Verify`, Algorithm 3), not HashML-DSA |

Taken from the row's `params`: the ML-DSA parameter set and its two
lengths, the `Label`, and the application context `ctx`.

For the row of §3.1, with `M` the signed message of RFC-0032 §3.4 (the
exact bytes of the manifest file):

```
Prefix = "CompositeAlgorithmSignatures2025"             32 bytes
Label  = "COMPSIG-MLDSA65-Ed25519-SHA512"               30 bytes
ctx    = "KCP-MANIFEST-SIG-V1"                          19 bytes
M'     = Prefix || Label || 0x13 || ctx || SHA-512(M)   146 bytes
```

`0x13` is the length of `ctx` as one unsigned byte.

### 4.2 Verification

`pk` and `sig` are the decoded `public_key` and `signature`. RFC-0032 §5.1
has already checked the prefix and both total lengths before this runs;
the checks are repeated in the construction because it is a function that
tests call directly.

```
rfc10073-mldsa-ed25519.verify(row, pk, M, sig) -> boolean:

  p = row.params
  if not pk.starts_with(row.spki_prefix)
     or len(pk)  != row.public_key_len
     or len(sig) != row.signature_len:
      return false

  raw       = pk[len(row.spki_prefix) : ]                 # 1984 bytes
  mldsa_pk  = raw[0 : p.mldsa_public_key_len]             # 1952 bytes
  ed_pk     = raw[p.mldsa_public_key_len : ]              #   32 bytes
  mldsa_sig = sig[0 : p.mldsa_signature_len]              # 3309 bytes
  ed_sig    = sig[p.mldsa_signature_len : ]               #   64 bytes

  M' = Prefix || p.label || byte(len(p.context)) || p.context || SHA-512(M)

  # Call 1. FIPS 204 ML-DSA.Verify, pure mode. Its context argument is the
  # Label. It is NOT p.context (§4.3).
  mldsa_ok = ML-DSA-65.Verify(mldsa_pk, M', mldsa_sig, ctx = p.label)

  # Call 2. RFC 8032 Ed25519 verification, pure mode, no context.
  ed_ok = Ed25519.Verify(ed_pk, M', ed_sig)

  return mldsa_ok AND ed_ok
```

Rules:

- The result is the conjunction of two separate verifications. A verifier
  MUST NOT accept when only one of them succeeds, and there is no input,
  option or policy under which one component is enough.
- An error raised by either primitive, including "algorithm not
  supported", makes that component's result `false`. It is never an
  unhandled error (RFC-0032 §5.2).
- The construction returns one boolean. Which component failed MUST NOT
  change the tier or the render output. An implementation may log it.
- RFC 10073 §3.3 permits returning early after the first failure. Either
  order and either strategy is conformant; no secret is involved.
- First-party implementations write this as two calls to their library's
  ML-DSA and Ed25519 primitives. Where a library also offers a single
  composite operation (Bouncy Castle does), it is used as a test oracle
  and not on the verification path (§12.3). The reason is review: the AND
  is then a line in this repository's code in all three languages, and
  the same line.

### 4.3 Where the context string applies

There are two context values in the construction and they are not the
same thing. RFC 10073 §3.2, in its own words: "there are two different
context strings ctx at play" **[verified by reading]**.

| Context | Value | Where it goes |
|---------|-------|---------------|
| Application context `ctx` | `KCP-MANIFEST-SIG-V1` | Into `M'`, preceded by its length byte. `M'` is the message that **both** components sign, so the application context is bound by the ML-DSA signature and by the Ed25519 signature. |
| ML-DSA primitive context `mldsa_ctx` | the `Label`, `COMPSIG-MLDSA65-Ed25519-SHA512` | The `ctx` argument of FIPS 204 `ML-DSA.Sign` / `ML-DSA.Verify`. Fixed by RFC 10073 for the composite algorithm. An application cannot set it. |

So the KCP context is **not** applied "to the ML-DSA component only", and
it is **not** the value passed to the ML-DSA primitive's context
parameter. That reading is natural, because FIPS 204 has a context
parameter and Ed25519 in pure mode has none, and it is wrong. A signature
made that way is rejected by all three library stacks tested (vector
`mldsa-primitive-context-is-application-context`) **[verified]**.

What the application context buys:

- **Domain separation.** A signature made for a KCP manifest is not a
  valid RFC 10073 signature under an empty context or under another
  protocol's context, and the reverse. JOSE uses the empty context
  (§3.4); X.509 use does as well by default. Vectors
  `empty-application-context`, `other-application-context` and the two
  RFC 10073 cross-context vectors show both directions rejected
  **[verified]**.
- **A version handle.** `V1` lets a later RFC change what is signed
  without changing the key encoding.

What it does not buy: it is no defence against reuse of a component key
on its own (§5.3). RFC 10073 §9.3 says a context "somewhat" mitigates key
reuse and does not endorse relying on it.

### 4.4 What a verifier must reject

Each line is a vector in
`conformance/vectors/signature/ml-dsa-65-ed25519.json`, and each was
rejected by every library configuration in Appendix A.2 **[verified]**.

| Input | Vector |
|-------|--------|
| ML-DSA component altered, Ed25519 component valid | `kcp-mldsa-half-flipped` |
| Ed25519 component altered, ML-DSA component valid | `kcp-ed25519-half-flipped`, `kcp-last-byte-flipped` |
| Either half of the public key altered | `kcp-mldsa-key-flipped`, `kcp-ed25519-key-flipped` |
| Valid signature, different message | `kcp-wrong-message` |
| Valid RFC 10073 signature with an empty application context | `empty-application-context` |
| Valid signature under another application context | `other-application-context` |
| ML-DSA primitive called with an empty context | `mldsa-primitive-context-empty` |
| ML-DSA primitive called with the application context | `mldsa-primitive-context-is-application-context` |
| Both components sign `M` directly instead of `M'` | `components-over-raw-message`, `components-over-raw-message-with-label` |
| Components in the wrong order | `halves-swapped` |
| Signature or key one byte short or long; raw key without the prefix; another composite's OID | `signature-one-byte-*`, `public-key-one-byte-*`, `public-key-raw-not-spki`, `public-key-wrong-oid` |
| A valid ML-DSA-44 composite labelled as this algorithm | `wrong-parameter-set-mldsa44` |

The first two rows are the ones that tell AND from OR. A verifier that
checked only one component passes one of them and fails the other.

### 4.5 "Implemented in the current runtime"

RFC-0032 §5 makes a verifier's behaviour depend on whether it implements
an algorithm "in the current runtime". For this row that is decided by a
**known-answer self-test**, run once before the first verification:

1. A positive vector, held as a constant in the implementation, verifies.
2. The same key and message with the ML-DSA component signed under an
   empty primitive context does **not** verify.
3. The positive vector with one bit of the Ed25519 component changed does
   **not** verify.

The row is implemented in the current runtime only if all three hold. Any
other outcome, including an import error, a missing backend or an
exception, means it is not. The self-test vectors are constants in the
code, for the reason RFC-0032 §4.5 gives for the registry itself.

A version check, or "the key imported", is not a substitute. Two runtimes
show why **[verified, Appendix A.3]**:

- Node 22.23.5 (OpenSSL 3.5.9) imports an ML-DSA-65 key, reports its type
  as `undefined`, and ignores the `context` option: a signature made with
  an empty primitive context verifies when the Label is requested.
- Node 24.7.0 (OpenSSL 3.5.2) does the same and reports the key type as
  `ml-dsa-65`. A check on the key type passes there. Run on that runtime
  without the self-test, the procedure of §4.2 rejects every valid
  signature and accepts vector `mldsa-primitive-context-empty`.

Step 2 is what catches both.

### 4.6 Signing

Out of scope for conformance, which is about verifiers. For producers:

- Signing follows RFC 10073 §3.2 with the constants of §4.1.
- ML-DSA signing is randomized by default. Signing the same manifest twice
  gives two different, equally valid `.sig` files **[verified on
  pyca/cryptography 48.0.0 and Node 24.14.1: two signatures of one
  message with one key differ]**.
- KCP relies on existential unforgeability only. Two different valid
  signatures for one manifest are harmless: the envelope is not itself
  authenticated (RFC-0032 §3.4), and nothing depends on the signature
  bytes being unique. RFC 10073 §9.2.2 explains why the composite is not
  strongly unforgeable against a quantum adversary; nothing here needs it
  to be.

---

## 5. Use in the Envelope

No member is added to the envelope and no parsing rule of RFC-0032 §3
changes.

### 5.1 Hybrid only

```json
{
  "key_id": "cantara-repos-2027-pq",
  "algorithm": "ML-DSA-65-Ed25519",
  "public_key": "MIIH0TAKBggrBgEFBQcGMAOCB8EA…",
  "signature": "…"
}
```

2676 and 4500 base64 characters; the file is about 7.3 KB **[verified:
7281 bytes as generated]**. RFC-0032 §6.2 rule 1 is unchanged, so this
envelope cannot carry `additional_signatures`.

Every verifier that does not implement the algorithm assigns `failed`.
For a bridge that means it does not start. Appendix A.4 shows this for
the four verifiers at `93c8542` and for the published releases back to
the ones that predate the December 2026 fix **[verified]**.

### 5.2 Dual: `EdDSA` at the top, hybrid as an additional signature

```json
{
  "key_id": "cantara-repos-2026",
  "algorithm": "EdDSA",
  "public_key": "MCowBQYDK2VwAyEA…",
  "signature": "…",
  "additional_signatures": [
    {
      "key_id": "cantara-repos-2027-pq",
      "algorithm": "ML-DSA-65-Ed25519",
      "public_key": "MIIH0TAKBggrBgEFBQcGMAOCB8EA…",
      "signature": "…"
    }
  ]
}
```

About 7.6 KB **[verified: 7581 bytes]**. The largest envelope RFC-0032
allows, an `EdDSA` top level with four hybrid entries, is about 30 KB and
inside the 65 536-byte limit **[reasoned from the measured sizes]**.

- A verifier without the algorithm verifies the top level as it always
  has and reports the hybrid entry as unsupported (RFC-0032 §6.3).
- A verifier with the algorithm verifies both; if the hybrid entry fails,
  the tier is `failed` (RFC-0032 §6.3, unchanged).
- This is the migration form. It protects nobody who has not pinned (§6).

### 5.3 Key independence

The Ed25519 key inside a hybrid key MUST NOT be used as an `EdDSA` key,
and neither component key may be used in any other key or on its own.
RFC 10073 §9.3 states it as a MUST and gives the reason: reuse
"fundamentally undermines the security of the hybrid scheme".

- A signer MUST refuse to produce a dual envelope in which the hybrid
  key's Ed25519 component equals the top-level `EdDSA` key.
- A verifier SHOULD warn when it sees that equality in one envelope, or
  between a hybrid allowlist entry and an `EdDSA` allowlist entry.
  Whether it should refuse is open question 4.

What the construction itself prevents: the Ed25519 component signs `M'`,
which starts with `Prefix`, so it cannot be lifted out and presented as an
`EdDSA` signature over the manifest. All verifiers tested reject that
attempt, and the same for the ML-DSA component (Appendix A.4, H7 and H8)
**[verified]**.

### 5.4 Which candidate determines the tier

RFC-0032 §5.4 picks the first candidate with allowlist standing, in
envelope order. In a dual envelope that is the `EdDSA` signature even
when the hybrid one also has standing, and the output would then say the
tier rests on `EdDSA`. This RFC changes the rule:

> The candidate that determines the tier is the first verified candidate,
> in envelope order with the top level first, that has allowlist standing
> and whose algorithm is quantum-safe. If there is none, RFC-0032 §5.4
> applies unchanged.

For an envelope with no verified quantum-safe candidate the result is
identical to RFC-0032's, so nothing that verifies today changes.

---

## 6. `quantum_safe` and the Quantum-Safe Pin

### 6.1 What `quantum_safe: true` means

A row is quantum-safe if a valid signature under it cannot be forged by
an attacker who can break every classical component of the row, including
with a quantum computer, as long as the post-quantum component and the
pre-hash hold. It is a property of the row, set by the RFC that registers
it, and the same in every implementation. It says nothing about the
strength of a particular key or about the runtime.

`ML-DSA-65-Ed25519` is quantum-safe because the construction requires the
ML-DSA-65 component to verify (§4.2). RFC 10073 §9.2.1 gives the security
statement: the composite is unforgeable if at least one component is and
SHA-512 is collision resistant.

The field drives three things: the pin (§6.2), the policy of §7, and the
render output (§9). This answers RFC-0032 §14, question 2: the field
stays.

### 6.2 The rule

RFC-0018 §4.1 says a `scope` on an allowlist entry creates a signing
expectation for the origins it covers. This RFC extends it one step:

> An allowlist entry whose `algorithm` is a quantum-safe registry row and
> which has a `scope` makes every origin that scope covers **quantum-safe
> pinned**. A manifest from a quantum-safe-pinned origin MUST carry a
> verified signature in a quantum-safe algorithm that has allowlist
> standing (RFC-0032 §5.3). If it does not, the tier is `failed`.

- The pin is automatic. There is no flag on the entry (Decision 6).
- It is created by the entry's place in the registry, not by what the
  runtime can verify. A runtime that cannot verify the algorithm still
  sees the pin, and fails (§6.4).
- An entry without a `scope` creates no pin, as in RFC-0018 §4.1.
- `failed` means what it means everywhere in RFC-0018: the render is
  refused and nothing is emitted. There is no demotion to `known` or
  `unsigned`, no warning-and-continue, and no fallback to an allowlisted
  `EdDSA` key.

### 6.3 Procedure

This replaces the last line of RFC-0032 §5.1 ("tier = tier rules of §5.4
over the verified candidates"). Everything before it, including strict
parsing and "any implemented candidate that fails is fatal", is unchanged.

```
qs(x)        = the registry row named by x.algorithm has quantum_safe = true
covers(e)    = entry e has a scope and it covers the manifest's origin
standing(c)  = RFC-0032 §5.3                       # key_id, algorithm, public_key, scope

pinned       = some allowlist entry e has covers(e)            # RFC-0018 §4.1
qs_pinned    = some allowlist entry e has covers(e) and qs(e)

if qs_pinned:
    d = first verified candidate c, in envelope order, with qs(c) and standing(c)
    if there is no such c:
        -> failed                                  # also when there is no .sig file at all
    determining = d
else:
    determining = first verified candidate c with qs(c) and standing(c),
                  else as RFC-0032 §5.4            # §5.4 of this RFC
    if not standing(determining):
        -> failed if pinned, else known            # RFC-0018 §4.1, unchanged

tier = trusted, subject to the existing caps (C13 origin evidence, C22 serving binding)
if policy.require_quantum_safe and not qs(determining):         # §7.1
    tier = known, reason signature_not_quantum_safe
```

The check for an absent `.sig` file at the start of RFC-0032 §5.1 already
yields `failed` for a pinned origin. A quantum-safe-pinned origin is a
pinned origin, so that line needs no change.

### 6.4 Outcomes for a quantum-safe-pinned origin

| The manifest carries | Tier |
|----------------------|------|
| No `.sig` | `failed` |
| `EdDSA` only, from an allowlisted key whose scope covers the origin | `failed` |
| Dual; the hybrid signature verifies and has standing | `trusted`, determined by the hybrid candidate |
| Dual with the hybrid entry removed | `failed` (it is now the row above) |
| Dual; the hybrid signature verifies but its key has no standing | `failed` |
| Dual; the hybrid signature does not verify | `failed` (already so under RFC-0032 §6.3) |
| Hybrid only; verifies and has standing | `trusted` |
| Any signature at all, in a runtime that cannot verify the hybrid algorithm | `failed`: a hybrid top level is unsupported, and in a dual envelope there is no verified quantum-safe candidate |

When the tier is `failed` because of the pin, the reason MUST say that a
quantum-safe signature was required for the origin and MUST name the
`key_id` of an allowlist entry that created the pin. Without that an
operator cannot tell this failure from a broken signature.

### 6.5 Where it applies

Wherever scope pinning is applied. In this repository that is the
renderer (`kcp render`); the bridges do not implement scopes (RFC-0032
§5.1). A bridge that gains scope pinning later MUST apply this rule with
it, and for a bridge `failed` means it does not serve the manifest.

Until then a bridge serves an `EdDSA`-only manifest from an origin that
the same allowlist file pins in the renderer. That is the limit RFC-0018
§4.1 already has at bridges, not a new one. §7.2 is the proposed way to
close it.

### 6.6 What the pin does not do

- It does nothing in a verifier that predates this RFC. The Track A
  renderer treats an entry with `algorithm: ML-DSA-65-Ed25519` as matching
  nothing, counts its scope as an ordinary pin, and gives an `EdDSA`-only
  manifest `trusted` when an `EdDSA` entry also covers the origin
  **[verified, Appendix A.5]**. The pin protects a consumer only from the
  release that implements it. `trust.quantum_safe_pinned` in the output
  (§9) is how a consumer confirms it was evaluated.
- It does not let a consumer allowlist a hybrid key for one origin
  without pinning that origin. The only unpinned form is an entry with no
  scope, which trusts the key for every origin. That is the cost of the
  automatic rule (open question 3).

---

## 7. Policy Vocabulary

This section defines names and meanings so that the changes that use them
need no further RFC. §7.1 is implemented by the renderer change in this
RFC's series. §7.2 is reserved: a bridge without it conforms to this RFC.

### 7.1 `policy.require_quantum_safe` (allowlist file)

An optional top-level `policy` mapping in the allowlist file, with one
defined member:

| Member | Type | Default | Meaning |
|--------|------|---------|---------|
| `require_quantum_safe` | boolean | `false` | When `true`, a manifest whose determining candidate (§5.4) is not quantum-safe never tiers above `known`, with `reason: signature_not_quantum_safe`. It applies to every origin, pinned or not. |

- This is a cap, not a refusal. It follows the pattern of C13 and C22: the
  conditions for `trusted` are met and escalation is withheld. Unsigned
  manifests and unknown keys are unaffected, because they were never
  above `known`.
- It is independent of the pin. The pin is per origin and yields
  `failed`; the policy is global and yields `known`.
- A `require_quantum_safe` value that is present and is not a boolean is a
  configuration error. The verifier MUST refuse (tier `failed`) and MUST
  NOT guess.
- A verifier MUST ignore other members of `policy` and SHOULD warn about
  them.
- A verifier that reads the allowlist and does not enforce a
  `require_quantum_safe: true` it finds there MUST say so in a warning on
  standard error. For a bridge, tier `known` serves exactly like
  `trusted`, so the cap by itself changes nothing a bridge does; the
  warning is what keeps the setting from being silently without effect.

### 7.2 Bridge option `--require-signature` (reserved, not required)

Reserved for the three bridges, with these values and meanings:

| Value | The bridge refuses to start unless |
|-------|-------------------------------------|
| `any` | a verified candidate has allowlist standing |
| `quantum-safe` | a verified candidate in a quantum-safe algorithm has allowlist standing |

Default: absent, which is today's behaviour. This is the option an
operator would use to require quantum-safe signatures at a bridge
regardless of allowlist pins. It also closes the limit that a bridge
serves a manifest whose `.sig` was deleted (RFC-0032 §13).

Status: **designed, not built**, and not decided. Whether the bridges gain
this option is open question 5. This RFC fixes the vocabulary only, so
that if it is built, the three bridges cannot each name it differently.

---

## 8. Allowlist Format

Additions to RFC-0032 §7. Every existing allowlist file keeps its
meaning.

```yaml
# ~/.kcp/trusted-keys.yaml
policy:                                  # optional (§7.1)
  require_quantum_safe: false            # optional, default false
keys:
  - key_id: "cantara-repos-2026"
    algorithm: EdDSA                     # optional; absent means EdDSA (RFC-0032)
    public_key: "MCowBQYDK2VwAyEA…"
    scope:
      domains: ["github.com/Cantara"]
  - key_id: "cantara-repos-2027-pq"
    algorithm: ML-DSA-65-Ed25519         # required for a hybrid key: absent means EdDSA
    public_key: "MIIH0TAKBggrBgEFBQcGMAOCB8EA…"   # 2676 chars: canonical base64 of the 2005-byte key
    scope:                               # scope + quantum-safe algorithm = quantum-safe pin (§6.2)
      domains: ["github.com/Cantara"]
```

- `ML-DSA-65-Ed25519` becomes a registered value of `algorithm`.
- There is no `pin`, `quantum_safe` or similar member on an entry. Whether
  an entry is quantum-safe comes from the registry row its `algorithm`
  names; whether it pins comes from `scope`.
- With both entries above, a dual-signed manifest from `github.com/Cantara`
  is `trusted` through the hybrid candidate and an `EdDSA`-only one is
  `failed`. The `EdDSA` entry may stay. Under the pin it cannot produce
  `trusted` for that origin by itself.
- A hybrid entry written without `algorithm` is an `EdDSA` entry with a
  2005-byte key. It matches nothing and creates no quantum-safe pin; its
  scope still creates an ordinary pin. A verifier SHOULD warn about an
  entry whose `public_key` does not have the length its algorithm
  requires.

---

## 9. Render Output Changes

Additions to the `trust` block of RFC-0018 §5.2 as revised by RFC-0032 §8:

```yaml
trust:
  pinned: true
  quantum_safe_pinned: true          # new: the decision of §6, recorded like `pinned`
  signature:
    method: jws
    algorithm: ML-DSA-65-Ed25519     # the candidate that determined the tier (§5.4)
    quantum_safe: true               # new: that algorithm's registry value
    key_id: "cantara-repos-2027-pq"
    key_source: "allowlist:~/.kcp/trusted-keys.yaml"
    status: valid
    additional:
      - { key_id: "cantara-repos-2026", algorithm: EdDSA, quantum_safe: false, status: valid }
```

- `trust.quantum_safe_pinned` is always present. `false` means the rule
  was evaluated and no pin applied. A consumer that expects a pin and
  sees the field missing is reading the output of a renderer that
  predates this RFC.
- `trust.signature.quantum_safe` is present whenever `algorithm` is.
- Each `additional` entry gains `quantum_safe`, taken from the registry;
  it is absent for an entry whose algorithm is not a registered name.
- These are render-schema changes and bump the render schema version.

**State of the renderer today.** `cli/src/render.ts` at `93c8542` emits no
`additional` block and discards the list of unsupported candidates that
the shared verification function returns. For a dual envelope it renders
`trusted` with `algorithm: EdDSA` and no trace of the hybrid entry, and
returns no warning **[verified by reading and by probe, Appendix A.4]**.
That is a gap against RFC-0032 §6.3, §8 and C25, which require an
unsupported candidate to be recorded in render output. It exists before
this RFC and is not caused by it. It matters more once hybrid candidates
exist: on a runtime without the algorithm, the renderer would drop the
hybrid signature without a word. The renderer change in this RFC's series
implements `additional` together with the fields above (§10.5).

A bridge has no render output. It reports an unsupported hybrid
candidate as it reports any unsupported candidate (RFC-0032 §8), and adds
the warning of §7.1.

---

## 10. Compatibility and Migration

### 10.1 What does not change

- `EdDSA` signatures, envelopes and allowlist entries: nothing. The
  `EdDSA` registry row is untouched.
- A consumer whose allowlist has no quantum-safe entry and no `policy`
  gets the same tier for every manifest as before, with one visible
  difference: two new fields in the render output.
- Envelope parsing rules, the container's shape rules and the
  allowlist-binding rule are RFC-0032's.

### 10.2 Order of migration

| Step | Producer | Consumer | Leaves this step when |
|------|----------|----------|------------------------|
| 1 | nothing | upgrades to a release that implements this RFC | the verifiers it runs report the algorithm as supported |
| 2 | generates an independent hybrid key; signs dual (§5.2); publishes the hybrid public key | nothing required | **every** manifest under the producer's scope is dual-signed |
| 3 | keeps signing dual | adds the hybrid key with the scope: the origin is now quantum-safe pinned | the consumers that matter have pinned |
| 4 (optional) | drops the `EdDSA` signature and signs hybrid only (§5.1) | must already implement the algorithm | producer's decision |

Step 2 must be complete before step 3. A consumer who pins while one
repository in scope is still `EdDSA`-only gets `failed` for that
repository (§15, R4). Step 4 turns every verifier without the algorithm,
including every Node 20 and 22 installation, from "verifies the classical
signature" into "refuses".

### 10.3 Releases that predate the December 2026 fix

`kcp-mcp` before 0.32.6 and `@cantara.no/kcp` before 0.32.8 check neither
the declared algorithm nor the key type. RFC-0032 Appendix A probed the
Track A wire format. The same method was applied here to the hybrid wire
format, against the published npm artifacts `kcp-mcp@0.32.5` and
`@cantara.no/kcp@0.32.7`, unmodified, on five Node versions (Appendix
A.4).

What was run, and the result **[verified]**:

| Input | 0.32.5 bridge and 0.32.7 CLI |
|-------|-------------------------------|
| Hybrid only (§5.1) | refused, on every Node version |
| The same, relabelled `EdDSA`; with `algorithm` removed; a plain RFC 10073 signature (empty context) labelled `EdDSA` | refused |
| The hybrid's Ed25519 component presented alone as `EdDSA` | refused |
| The hybrid's ML-DSA component presented alone under a plain ML-DSA key, labelled `EdDSA` | refused |
| Dual (§5.2) | `trusted` through the top-level `EdDSA` signature, as designed |
| Dual with the hybrid entry damaged | `trusted`: these releases ignore the container (RFC-0032 §6.4) |

What those releases get wrong whatever this RFC does **[verified]**:

- A genuine **pure ML-DSA-65** signature labelled `EdDSA` is accepted on
  Node 22.23.5, 24.7.0, 24.8.0 and 24.14.1 (refused on Node 20.20.2). This
  is the December defect with one more key type. It is not a forgery, and
  it does not involve the hybrid format.
- A genuine `EdDSA` signature relabelled `ML-DSA-65-Ed25519` is accepted,
  because the `algorithm` member is not read at all.

What could not be run **[reasoned — not verified, and not a guarantee]**:

- Those releases on an OpenSSL that understands the composite OID
  natively. None was available to test: OpenSSL 3.0.19, 3.5.2, 3.5.5 and
  3.5.9 (through Node) and 3.5.5, 4.0.0 and 4.1.1 (through
  pyca/cryptography) all refuse to load the composite key **[verified,
  Appendix A.2]**. On such a build an old release would
  attempt whatever verification the library offers for that key type.
  The expectation is that this is a composite verification with an empty
  application context and that it fails against `KCP-MANIFEST-SIG-V1`.
  The nearest evidence is the row above where the ML-DSA component alone
  is refused by releases that do accept plain ML-DSA keys. That is an
  argument, not a test. Operators MUST NOT rely on it.

Guidance: upgrade these releases before a producer you trust publishes
hybrid or dual signatures. The reason is the defect they already have,
not the hybrid format.

Not probed: Python and Java bridge releases before 0.33.0, and any
release older than the two named.

### 10.4 Runtimes that cannot verify the algorithm

| Runtime | `ML-DSA-65-Ed25519` | Hybrid only | Dual | Quantum-safe-pinned origin |
|---------|---------------------|-------------|------|----------------------------|
| Node >= 24.8 | supported | verified | both verified | works |
| Node 20, Node 22, Node 24 before 24.8 | not supported (§4.5) | `failed` | `EdDSA` verified, hybrid reported unsupported | `failed` |
| Python, `cryptography` >= 48 on OpenSSL >= 3.5 | supported | verified | both verified | (bridges do not pin) |
| Python, `cryptography` built against OpenSSL < 3.5 | not supported | `failed` | `EdDSA` verified, hybrid reported unsupported | — |
| Java 17+, Bouncy Castle >= 1.85 | supported | verified | both verified | (bridges do not pin) |

The Node rows were run on 20.20.2, 22.23.5, 24.7.0, 24.8.0 and 24.14.1
(Appendix A.3). Other releases of those lines were not run; the self-test
decides for them, not this table.

The same package version behaves differently by runtime. It is always
fail-closed and never fail-open, and it has to be in the release notes.

### 10.5 Rollout

Docs first, then data, then one change per language. Nothing is released
between the first language change and the last.

| Change | Content |
|--------|---------|
| This RFC | Text, and the vector file. No behaviour. |
| Conformance data | The row is added to the shared registry file. **Before or with that**, the four registry tests change from "table equals file" to what RFC-0032 §4.5 says: every row the implementation claims equals the file's row, and `EdDSA` is always present. Serving fixtures for hybrid and dual envelopes, each with the outcome for a runner that supports the algorithm and for one that does not. |
| Verification, per language | Python, Java, TypeScript (bridge and CLI share one module). Each adds the construction, the self-test and its capability. |
| Signer | `kcp sign` for hybrid and dual; key generation. |
| Renderer | The pin (§6), `policy.require_quantum_safe` (§7.1), the output fields (§9) including RFC-0032's missing `additional`. |
| Bridges | `--require-signature`, only if open question 5 says yes. |
| Promotion | SPEC.md and the amendments of §16. |

---

## 11. `EdDSA`-Only Signatures Are Not Deprecated

This RFC deprecates nothing. `EdDSA` remains registered and mandatory to
implement (RFC-0032 §4.3), an `EdDSA`-only manifest from an unpinned
origin tiers exactly as before, and the default of
`policy.require_quantum_safe` is `false`.

Verification of Ed25519 cannot be removed in any case: the hybrid
construction needs it, and an old signature stays a fact that can be
checked. What can change later is what an `EdDSA`-only signature is worth
by default.

A future RFC that proposes to stop accepting `EdDSA`-only signatures by
default, at any strength, has to show the following.

**A. A reason.** At least one of:

1. A publicly documented attack on Ed25519 or on the discrete-logarithm
   problem in Curve25519, classical or quantum, that has been
   independently reproduced or is accepted by the standards body that
   maintains the algorithm, and that puts forgery within reach of a
   realistic attacker. A report, a preprint or a press article is not
   enough.
2. A requirement, binding on an identified group of KCP adopters, that
   disallows EdDSA-only signatures from a stated date. The RFC must name
   the document and quote it. A summary of it is not enough.
3. Neither of the above, and instead evidence that the change costs
   almost nothing: B below holds in full and has held for a year.

**B. Readiness.** All of:

1. Every first-party verifier supports `ML-DSA-65-Ed25519` on every
   runtime it declares support for. As long as a supported Node line
   reports the algorithm as unsupported (§10.4), this does not hold.
2. That has been true for at least two minor releases.
3. First-party producers sign hybrid or dual, and the RFC says how that
   was checked.
4. The verifiers outside this repository (§15, R6) support the algorithm,
   or the RFC says plainly that they are left behind.
5. A count, with its method, of known manifests that are still
   `EdDSA`-only.

**C. A staged mechanism.** The first step is the default of
`policy.require_quantum_safe` becoming `true`, which caps `EdDSA`-only
manifests at `known` and which a consumer can switch back. Refusal
(`failed`) is a separate, later step with its own RFC.

With A.1 a future RFC may proceed without B. It must then state what
breaks.

---

## 12. Library Choices

Each choice below was run for this draft with the ML-DSA-65 parameter
set, a throwaway key, the KCP context, the RFC 10073 Appendix E vectors
and the negative vectors of §4.4. Appendix A.2 has versions and commands.
All 26 vectors gave the expected result in every configuration listed as
supported **[verified]**.

### 12.1 TypeScript: `node:crypto`, Node >= 24.8, no new dependency

- ML-DSA-65 and Ed25519 keys are imported as SubjectPublicKeyInfo DER
  built from constant prefixes. `crypto.verify(null, M', { key, context:
  Label }, mldsaSig)` and `crypto.verify(null, M', edKey, edSig)` are the
  two calls.
- Run on Node 24.8.0 (OpenSSL 3.5.2) and 24.14.1 (OpenSSL 3.5.5):
  26 of 26. Signing with `node:crypto` and verifying in Python also works.
- Node 24.7.0 and 22.23.5 ignore `context`; Node 20.20.2 cannot import the
  key (§4.5). On these the self-test fails and the algorithm is reported
  as not implemented.
- `engines` stays `>=20`: `EdDSA` verification works there as before.

### 12.2 Python: `cryptography >= 48.0.0`, for every installation

- `cryptography.hazmat.primitives.asymmetric.mldsa.MLDSA65PublicKey`,
  `verify(signature, data, context)`.
- Run on 48.0.0 (bundled OpenSSL 4.0.0) and 51.0.1 (OpenSSL 4.1.1):
  26 of 26.
- 47.0.0 has the module and reports `mldsa_supported() == False`;
  `from_public_bytes` raises `UnsupportedAlgorithm`, which is not
  `InvalidSignature`. 46.0.5 has no `mldsa` module. An implementation must
  therefore treat every exception as a failed verification, as RFC-0032
  §5.2 already requires.
- The floor moves from `>=41.0.0` to `>=48.0.0` for everyone (Decision 5).
  The existing Python bridge test suite passes unchanged on 48.0.0 and on
  51.0.1 (256 tests each). `cryptography` 48 requires Python >= 3.9; the
  bridge requires >= 3.10.
- A build linked against a system OpenSSL older than 3.5 reports ML-DSA
  as unsupported and fails closed by the self-test **[reasoned; no such
  build was available]**.

### 12.3 Java: Bouncy Castle `bcprov-jdk18on >= 1.85`, lightweight API

- `org.bouncycastle.crypto.signers.MLDSASigner` initialised with
  `ParametersWithContext(MLDSAPublicKeyParameters(ml_dsa_65, key), Label)`
  for the ML-DSA call; the JDK's own `Ed25519` `Signature` for the other.
  No provider is registered with `java.security.Security`.
- Run with 1.85 and 1.87, compiled with `--release 17`, on JDK 17.0.21,
  24.0.2 and 25.0.5: 26 of 26.
- The JDK's own ML-DSA cannot be used: on all three JDKs it is present and
  rejects every parameter ("The ML-DSA algorithm does not take any
  parameters"), so the Label cannot be passed as the context.
- **Cross-check oracle: yes.** Bouncy Castle's built-in composite
  `Signature` (`MLDSA65-Ed25519-SHA512`, key through the composite
  `KeyFactory`, application context through `ContextParameterSpec`) gave
  the same answer as the two-call procedure on all 26 vectors, with the
  KCP context, with an empty context and with RFC 10073's own context. It
  is an implementation of the whole construction that nobody here wrote,
  and the Java tests should run every vector through both.
- 1.84 also passed all 26. The floor stays at 1.85 as decided; whether it
  could be lower is a detail for the Java change, not for this RFC.
- The bridge has no Bouncy Castle dependency today. The jar is 10.3 MB
  (1.85) or 7.3 MB (1.87). It is a signed jar (`META-INF/BCRSA204.SF`,
  `.RSA`) **[verified]**, so the shaded bridge jar will need those files
  filtered out **[reasoned; the shade build was not run]**.

### 12.4 Not chosen

`@noble/post-quantum` (Decision 4); `liboqs` bindings (a native build in
every language); the JDK's ML-DSA (§12.3); a library's single composite
call on the verification path (§4.2).

---

## 13. Conformance

Extending RFC-0018 §10 / SPEC §16.5, after C25. A verifier that does not
implement `ML-DSA-65-Ed25519` conforms without C26; it is then bound by
C23 to treat the algorithm as one it does not implement. C27 binds every
verifier that applies scope pinning and C28 every verifier that reads the
allowlist, with or without the algorithm.

- **C26** (composite verification). For `ML-DSA-65-Ed25519`: confirms the
  registry's key and signature encoding; rebuilds the message
  representative exactly as §4.1 defines it, with the application context
  `KCP-MANIFEST-SIG-V1`; accepts only if the ML-DSA-65 component verifies
  with the Label as its context **and** the Ed25519 component verifies;
  rejects a component presented alone, a signature made under another or
  an empty application context, an ML-DSA component made under a context
  other than the Label, and a signature for another parameter set. Treats
  the algorithm as implemented in the current runtime only when the
  self-test of §4.5 passes.
- **C27** (quantum-safe pin). Wherever it applies scope pinning: treats
  an origin covered by the scope of an allowlist entry whose algorithm is
  quantum-safe as quantum-safe pinned; assigns `failed`, and never
  `known` or `unsigned`, to a manifest from that origin unless a verified
  candidate in a quantum-safe algorithm has allowlist standing, including
  when the verifier cannot verify that algorithm in the current runtime;
  names the pin and a pinning `key_id` in the reason; records
  `quantum_safe_pinned` and the determining candidate's `quantum_safe`.
- **C28** (policy). Determines the tier from the first verified
  quantum-safe candidate with standing when there is one (§5.4); when
  `policy.require_quantum_safe` is `true`, never tiers a manifest above
  `known` unless that candidate is quantum-safe, with
  `reason: signature_not_quantum_safe`; refuses on a non-boolean value;
  reports, and never silently ignores, a `require_quantum_safe: true` that
  it does not enforce.

Test corpus.

- **Exists with this draft:**
  `conformance/vectors/signature/ml-dsa-65-ed25519.json`, 26
  function-level vectors: two KCP signatures made by two different
  libraries, the rejections of §4.4, and the RFC 10073 Appendix E vectors
  for this algorithm under their own contexts and under the wrong ones.
  No test reads the file yet.
- **Planned, none exists:** the registry row in the shared file and the
  loosened registry tests (§10.5); serving fixtures for hybrid-only, each
  half tampered, empty context, a component presented as `EdDSA`, wrong
  parameter set, wrong lengths, mislabelling in both directions, the
  empty-primitive-context case, dual clean, dual with the hybrid entry
  tampered, dual with the top level tampered, each with the outcome for a
  runner that lacks the algorithm; renderer tests for every row of §6.4
  and for §7.1; a Java test that runs every vector through Bouncy
  Castle's composite implementation as well.

What this corpus still cannot show: that an implementation is correct on
inputs nobody thought of. The RFC 10073 vectors and the Bouncy Castle
oracle are the two checks here that do not come from this repository.

---

## 14. Decisions Taken

Decisions 1–6 were taken by the maintainer before this draft was written.
They are recorded with their reasons, and where checking a reason for this
draft turned something up, that is recorded too.

**Decision 1 — ML-DSA-65 with Ed25519, not ML-DSA-44.**

- Reason that holds: margin. ML-DSA-65 is NIST security category 3,
  ML-DSA-44 is category 2 **[from FIPS 204; not re-read for this draft]**.
  The cost is size, 3373 against 2484 signature bytes and 1984 against
  1344 key bytes **[verified against RFC 10073 Appendix A and by
  generating both]**, and size does not matter for a detached file that
  is verified once per start or render.
- RFC 10073 §10.4 does not settle it. It recommends
  `id-MLDSA65-Ed25519-SHA512` for "applications that require the
  signature primitive to provide SUF-CMA", and
  `id-MLDSA44-Ed25519-SHA512` as one of two picks for applications that
  are "performance and bandwidth sensitive" **[verified by reading]**.
  KCP is neither: it does not need strong unforgeability (§4.6) and it is
  not bandwidth sensitive. Both are profiled algorithms of the RFC.
- **A reason that was given and does not survive checking.** The decision
  came with a second reason: that ML-DSA-65 matches OpenSSH's December
  2026 choice and the direction of the JOSE draft. Checked for this
  draft, both chose ML-DSA-**44** with Ed25519:
  - OpenSSH's release notes name the hybrid scheme
    `ssh-mldsa44-ed25519`, first as experimental and then enabled. The
    newest release listed is 10.6p2 of 2026-11-05; no ML-DSA-65 scheme
    appears **[verified against openssh.com/releasenotes.html]**.
  - The one report found on the December change says the hybrid
    "ML-DSA-44/Ed25519" moved to the front of the signature preference
    order, that the default key type generated became ECDSA P-384, and
    that these changes are not in a stable release yet **[verified
    against one secondary source]**.
  - `draft-ietf-jose-pq-composite-sigs-07` pairs Ed25519 only with
    ML-DSA-44 (§3.4) **[verified]**.
- **Confirmed by the maintainer, 2026-12-08, with the corrected reasoning
  in view.** Told explicitly that ML-DSA-65 diverges from both OpenSSH's
  and the JOSE draft's choice of ML-DSA-44, the maintainer kept ML-DSA-65
  for the margin alone — not for ecosystem alignment, which this RFC no
  longer claims. This is a deliberate, informed trade of interop
  convenience (a future tool built against those other specs would need
  its own ML-DSA-44 support to interoperate) for a full NIST security
  category step. Not an open question.

  So this RFC's algorithm matches neither. The decision is recorded as
  taken and rests on margin. Ecosystem alignment is a cost of it, not a
  reason for it. Because the stated reason and the checked facts
  disagree, the choice is open question 1, to be confirmed by the
  maintainer before this RFC is accepted.
- What the alternative would cost: one registry row. `ML-DSA-44-Ed25519`
  uses the same construction with lengths 1365 and 2484, the Label
  `COMPSIG-MLDSA44-Ed25519-SHA512` and OID arc 39 **[lengths and Label
  from RFC 10073 §6 and Appendix A; a key and signature of those sizes
  were generated for vector `wrong-parameter-set-mldsa44`; the row itself
  was not verified as a row]**. No verifier code differs.

**Decision 2 — CNSA 2.0 alignment is not a goal.** CNSA 2.0 is a
requirement on US National Security Systems and their suppliers. KCP is
developed in Norway for commercial use and no known adopter is bound by
it **[the scope of CNSA 2.0 is stated from general knowledge and was not
re-read; the December advisory was not read at all]**. Consequences:

- A pure `ML-DSA-87` row, which CNSA 2.0 would require, is out of scope.
- The algorithm registered here does not satisfy CNSA 2.0 and must not be
  described as doing so: the parameter set is 65, and the construction
  contains Ed25519.
- The registry does not prevent such a row. It would be another RFC, one
  row, and a new construction.

**Decision 3 — a KCP application context, `KCP-MANIFEST-SIG-V1`.** Not the
empty context. Reason: a signature made for this construction must not
verify under another protocol's use of the same composite algorithm, and
the reverse (§4.3). The recommended string was kept; no reason to choose
another was found. It is ASCII, 19 bytes against a limit of 255, names
the protocol, the object signed and a version. Cost: a generic tool that
only produces empty-context composites cannot produce KCP signatures, so
KCP needs its own signer.

**Decision 4 — Node >= 24.8, and older Node fails closed.** No
`@noble/post-quantum`. Reasons: Track A added no cryptographic dependency
and this RFC keeps to that; the library states that it has not been
independently audited **[from the design review of 2026-12-08; not
re-read for this draft]**; and "an older runtime cannot verify the new
algorithm yet" is a smaller harm than a second, unaudited implementation
of it inside two published packages. Cost: Node 20 and 22 never verify a
hybrid signature, and under a quantum-safe pin they refuse (§10.4). The
floor of 24.8 is confirmed: 24.8.0 passes and 24.7.0 does not (§4.5).

**Decision 5 — `cryptography >= 48.0.0` for everyone.** No optional extra
and no second code path. Reason: it is already a mandatory dependency, so
raising its floor is a smaller change than splitting the dependency
surface, and one path is one thing to test. Cost: an environment pinned
below 48 cannot install the release. Checked: the existing suite passes
on 48.0.0 (§12.2).

**Decision 6 — the pin is automatic and scoped.** No per-entry opt-in
flag. Reason: it is how scopes already work in RFC-0018 §4.1, where a
scope creates the signing expectation without a flag; a second mechanism
next to it would be one more thing to get wrong. Cost: the pin footgun
(§15, R4) and no scoped-but-unpinned form (§6.6).

Decided in this draft:

- **The application context goes into `M'`; the ML-DSA context is the
  Label** (§4.3). This is what RFC 10073 specifies, not a choice.
- **The row is not added to the shared registry file yet** (§3.2).
- **Amendments to other documents are applied at promotion** (§16).
- **A quantum-safe candidate with standing determines the tier** (§5.4).
- **The global policy caps at `known`; the pin yields `failed`** (§7.1).
- **Conformance clauses are numbered C26–C28**, continuing RFC-0032's
  contiguous numbering (Appendix B).

---

## 15. Risks and Limits

- **R1 — Young code.** Every post-quantum code path used here is under
  two years old. The hybrid is the mitigation: a false accept in an
  ML-DSA verifier leaves an Ed25519 signature's strength, not nothing.
- **R2 — Support depends on the runtime** (§10.4). Always fail-closed.
- **R3 — Dual signing read as protection.** A dual-signed manifest gives
  a consumer without a pin no quantum safety at all. Documentation for
  dual signing has to say so first, and the output has to show which
  algorithm determined the tier (§9).
- **R4 — The pin footgun.** Adding a scoped hybrid key makes every
  manifest in that scope require a quantum-safe signature at once. If the
  producer has not yet re-signed everything in scope, the manifests not
  yet re-signed stop rendering. The same happens if the consumer's own
  runtime cannot verify the algorithm: on Node 22, pinning an origin
  breaks every render from it. Both are the rule working as written.
  Mitigations: the order in §10.2; the reason required by §6.4, which
  names the pin and the entry; and a dry-run that reports what a pin
  would do before it is added, which is a suggestion and is not specified
  here. None of them removes the risk.
- **R5 — A pin that is not there.** A consumer who adds the hybrid entry
  and still runs a pre-RFC-0033 renderer has no quantum-safe pin and gets
  no warning (§6.6).
- **R6 — Verifiers outside this repository.** `kcp-agent` has three
  verifiers that report an unknown algorithm as `unverifiable`, which is
  fatal only under an option **[from the design review; not re-read]**.
  They are not covered by anything here.
- **R7 — Tooling for composite keys.** RFC 10073 is a month old. Whether
  a KMS or HSM can hold a composite key and sign with a context is not
  known to the author **[unverified]**.
- **R8 — Background claims.** §1.2. Nothing in this RFC may be quoted as
  confirming the curve weakness or the content of the advisory.
- **R9 — Bridges.** No scopes, no pin, and an unsigned manifest is
  served. Unchanged unless §7.2 is built.
- **R10 — Fetching the key.** A hybrid public key is still fetched over
  TLS authenticated with classical algorithms, once, and reviewed by a
  person. That step is not post-quantum.
- **R11 — Ed25519 edge cases** (RFC-0032 §13) are inherited by the hybrid
  and were not probed.

---

## 16. Amendments to Other Documents

**Applied by Track B PR B10 (the final PR in this RFC's implementation
series).** None was applied by this draft itself. RFC-0032 edited four
accepted documents ahead of SPEC.md and recorded that as a deviation
(RFC-0032 §12.1). This RFC returned to the earlier practice: the
amendments were listed here and are now applied, verbatim where this
table gives exact wording, by the promotion change.

| Document | Change at promotion |
|----------|---------------------|
| RFC-0032 §4.3, §4.4 | Second row; construction `rfc10073-mldsa-ed25519`. |
| RFC-0032 §5.4 | Determining-candidate rule of §5.4 above. |
| RFC-0032 §14, question 2 | Answered: the field stays and has the meaning of §6.1. |
| RFC-0018 §2 | T13 and T14. |
| RFC-0018 §4.1 | The quantum-safe pin (§6.2). |
| RFC-0018 §4.2 | The hybrid algorithm; "every component MUST verify". |
| RFC-0018 §5.2, §9 | Output fields (§9); allowlist additions (§8). |
| RFC-0019 §3.3 | One informative sentence: a `content_verified` claim is as strong as the signature that determined the tier. |
| SPEC.md §3.2 | The signature profile names the second algorithm as optional. |
| SPEC.md §16.2 | `failed` row gains the quantum-safe-pin case. |
| SPEC.md §16.2a | Registry table gains the row; the construction. |
| SPEC.md new §16.2b | The pin and `policy.require_quantum_safe`. |
| SPEC.md §16.5 | C26–C28. |

RFC-0022 needs no change. Its signer pin already requires the allowlist
entry to equal the candidate in `algorithm` (RFC-0032 §5.4), so an
`expected_signer` that names a hybrid entry is not satisfied by an
`EdDSA` signature.

---

## 17. Open Questions

1. **RESOLVED 2026-12-08.** ML-DSA-65, confirmed by the maintainer with
   the corrected reasoning in view (the ecosystem-alignment half of the
   original justification does not hold; margin is the reason that
   stands). No longer open.
2. **Is the self-test enough as a capability check**, or should the
   TypeScript implementation also refuse by version below 24.8? The
   self-test is the rule here because the version was not what failed.
3. **Scoped but not pinning.** Decision 6 leaves no way to allowlist a
   hybrid key for one origin without requiring it there. Accept that, or
   add a per-entry opt-out later?
4. **Component key reuse seen by a verifier** (§5.3): warn, or `failed`?
   Refusing is stricter and gives every implementation one more rule to
   agree on.
5. **Do the bridges gain `--require-signature`** (§7.2)? Without it a
   hybrid signature at a bridge is evidence of tampering only while the
   `.sig` file is there.
6. **Should a non-boolean `require_quantum_safe` refuse**, as written, or
   be read as `true` with a warning?
7. **The renderer's missing `additional` block** (§9): fixed in this
   RFC's renderer change as proposed, or separately and sooner as a
   Track A correction?
8. **Key custody.** Where the hybrid private key lives and who runs the
   first key ceremony. Not a specification question; it blocks step 2 of
   §10.2.
9. **`kcp-agent`** (R6).

---

## 18. Relationship to Prior Work

- **RFC-0032** built the envelope, the registry, the binding rule and the
  container, with one row. This RFC adds a row and a construction through
  the mechanism of RFC-0032 §4.6, attaches behaviour to a field RFC-0032
  reserved, and changes one rule of it (§5.4). No envelope member and no
  parsing rule changes.
- **RFC-0018** defined tiers and scope pinning. The quantum-safe pin is
  the same mechanism with one more condition.
- **RFC-0019**: content hashes are inside the signed manifest and covered
  by whichever signature determines the tier.
- **RFC-0022**: unchanged (§16).
- **RFC 10073** defines the construction. KCP selects one of its
  algorithms and one application context, and adds nothing to the
  cryptography.

---

## Appendix A: Evidence

Run on 2026-12-08 on one Linux x86-64 machine, from a scratch directory
outside the repository, against commit `93c8542` (`origin/main`). All
keys were throwaway keys generated in memory for these probes; no private
key was written to disk. The repository was read and built. This draft
adds this document and the vector file to it and edits
`conformance/README.md`; nothing else is changed.

### A.1 RFC 10073

`https://www.rfc-editor.org/rfc/rfc10073.txt`, fetched the same day
(661 708 bytes; "Request for Comments: 10073", Standards Track, November
2026). Read: §2.2, §3.2, §3.3, §4.1, §4.3, §5.1, §6, §9.2, §9.3, §10.4,
Appendix A, Appendix D. The Appendix E test vectors for
`id-MLDSA65-Ed25519-SHA512` were extracted by script; their sizes are
1984 (key), 3373 (both signatures) and 64 (private key), as Appendix A of
the RFC says.

### A.2 Libraries

One vector file, generated with pyca/cryptography 51.0.1 plus one vector
signed with `node:crypto`, verified by a small program in each language.
Each program applies the row's prefix and length checks and then makes
the two calls of §4.2. The file is now
`conformance/vectors/signature/ml-dsa-65-ed25519.json` (26 vectors: 4
expected valid, 22 expected invalid).

| Stack | Version | Result |
|-------|---------|--------|
| pyca/cryptography | 48.0.0 (OpenSSL 4.0.0), Python 3.12.14 | 26 of 26 |
| pyca/cryptography | 51.0.1 (OpenSSL 4.1.1), Python 3.12.14 | 26 of 26 |
| pyca/cryptography | 47.0.0 (OpenSSL 4.0.0) | `mldsa_supported()` is `False`; `MLDSA65PublicKey.from_public_bytes` raises `UnsupportedAlgorithm` |
| pyca/cryptography | 46.0.5 | no `mldsa` module (`ImportError`) |
| `node:crypto` | Node 24.14.1 (OpenSSL 3.5.5) | 26 of 26 |
| `node:crypto` | Node 24.8.0 (OpenSSL 3.5.2) | 26 of 26 |
| Bouncy Castle lightweight API + JDK Ed25519 | `bcprov-jdk18on` 1.85 and 1.87, `javac --release 17`, run on JDK 17.0.21, 24.0.2 and 25.0.5 | 26 of 26 in all six combinations |
| Bouncy Castle composite `Signature` SPI (oracle) | same six combinations | agrees with the two-call result on 26 of 26; for the five malformed-key vectors it refuses the key (`InvalidKeySpecException`, `InvalidKeyException`) |
| Bouncy Castle | 1.84, JDK 24.0.2 | 26 of 26, oracle agrees |
| JDK `Signature.getInstance("ML-DSA-65")` | JDK 17.0.21, 24.0.2, 25.0.5 | present; `setParameter` throws "The ML-DSA algorithm does not take any parameters" |
| Loading the 2005-byte composite key with the library's own SPKI parser | Node 20.20.2, 22.23.5, 24.7.0, 24.8.0, 24.14.1 (`createPublicKey`); `cryptography` 46.0.5, 48.0.0, 51.0.1 (`load_der_public_key`) | refused in all eight: Node "Failed to read asymmetric key" (`ERR_OSSL_EVP_DECODE_ERROR` on 20.20.2); `cryptography` `ValueError` on 46.0.5, `UnsupportedAlgorithm` on 48.0.0 and 51.0.1 |

Commands, with `$S` the scratch directory and `$V` the vector file:

```
uv venv --python 3.12 venv-48.0.0 && uv pip install --python venv-48.0.0/bin/python cryptography==48.0.0
venv-48.0.0/bin/python -I verify_py.py $V            # likewise 51.0.1, 47.0.0, 46.0.5
node verify_node.mjs vectors $V                      # Node 24.14.1
$S/node/v24.8.0/bin/node verify_node.mjs vectors $V  # from nodejs.org/dist/v24.8.0, SHA-256 checked
javac --release 17 -cp bcprov-jdk18on-1.85.jar -d out-1.85 VerifyBc.java
/usr/lib/jvm/zulu17-ca-amd64/bin/java -cp out-1.85:bcprov-jdk18on-1.85.jar VerifyBc vectors.tsv
```

The Bouncy Castle jars are from Maven Central; their SHA-1 matched the
published `.sha1` files. Cross-direction: a key pair generated and a
manifest signed with `node:crypto` on 24.14.1 and on 24.8.0 verifies in
Python on 48.0.0 and 51.0.1.

The existing Python bridge suite, unmodified, with `mcp` 1.30.0:
`python -m pytest -q` in `bridge/python` gives 256 passed on
`cryptography` 48.0.0 and 256 passed on 51.0.1.

### A.3 Runtime capability

The ML-DSA-65 primitive alone, with the vector file's key, over `M'`.
"Label signature" was made with the Label as primitive context; "empty
signature" with an empty one.

| Check | 24.14.1 | 24.8.0 | 24.7.0 | 22.23.5 | 20.20.2 |
|-------|---------|--------|--------|---------|---------|
| Import ML-DSA-65 SPKI; `asymmetricKeyType` | `ml-dsa-65` | `ml-dsa-65` | `ml-dsa-65` | `undefined` | `ERR_OSSL_EVP_DECODE_ERROR` |
| Label signature, `context: Label` (must be `true`) | `true` | `true` | **`false`** | **`false`** | — |
| Label signature, another context (must be `false`) | `false` | `false` | `false` | `false` | — |
| Empty signature, `context: Label` (must be `false`) | `false` | `false` | **`true`** | **`true`** | — |
| Empty signature, no context (must be `true`) | `true` | `true` | `true` | `true` | — |
| OpenSSL | 3.5.5 | 3.5.2 | 3.5.2 | 3.5.9 | 3.0.19 |

The full procedure of §4.2, including its key-type check, on the three
unsupported versions: 24.7.0 gives 21 of 26, rejecting the four valid
vectors and **accepting `mldsa-primitive-context-empty`**; 22.23.5 and
20.20.2 give 22 of 26, rejecting the four valid vectors and accepting
nothing they should not.

### A.4 Envelope probes

Twelve envelopes over one manifest, each with its own allowlist file.
Verifiers:

- **HEAD**: the worktree at `93c8542`. TypeScript bridge
  `bridge/typescript/dist/integrity.js` (`verifyManifestSignature`) and
  CLI `cli/dist/render.js` (`renderManifest`), built with the repository's
  `tsc`; Python `bridge/python/kcp_mcp/integrity.py` loaded directly, on
  `cryptography` 46.0.5, 48.0.0 and 51.0.1 with PyYAML 6.0.4; Java
  `bridge/java/target/classes`, built with `mvn -o compile`, driven by a
  small class in the same package on JDK 17.0.21.
- **Published, after the fix**: `kcp-mcp@0.32.8` and
  `@cantara.no/kcp@0.32.8` from the npm registry, installed with
  `--ignore-scripts`, `dist/` used unmodified.
- **Published, before the fix**: `kcp-mcp@0.32.5` and
  `@cantara.no/kcp@0.32.7`, same way. Neither `dist/integrity.js` nor
  `dist/render.js` contains the string `asymmetricKeyType`.

All six TypeScript artifacts ran on Node 20.20.2, 22.23.5, 24.7.0, 24.8.0
and 24.14.1. The bridges are observed at the signature function, not at
server startup. "refused" means tier `failed` (bridges) or no render
output (CLI). Where one cell covers several configurations, they agreed.

| # | `.sig` content (allowlist holds the presented key) | HEAD: TS bridge, CLI, Python, Java | Published 0.32.8, bridge and CLI | Published 0.32.5 bridge, 0.32.7 CLI |
|---|-----------------------------------------------------|------------------------------------|-----------------------------------|--------------------------------------|
| H0 | Valid `EdDSA` (control) | trusted | trusted | trusted |
| H1 | Hybrid only | refused | refused | refused |
| H2 | H1 relabelled `EdDSA` | refused | refused | refused |
| H3 | H1 with `algorithm` removed | refused | refused | refused |
| H4 | Plain RFC 10073 signature, empty context, labelled `EdDSA` | refused | refused | refused |
| H5 | Dual: `EdDSA` top, hybrid additional; legacy key allowlisted | trusted; bridges report the hybrid entry as unsupported, **the CLI reports nothing** | trusted | trusted |
| H5b | H5 with one bit of the hybrid signature changed | trusted, same reporting | trusted | trusted |
| H5c | H5, only the hybrid key allowlisted | known | known | known |
| H6 | Genuine pure ML-DSA-65 key and signature over `M`, labelled `EdDSA` | refused | refused | refused on Node 20.20.2; **trusted on 22.23.5, 24.7.0, 24.8.0, 24.14.1** |
| H7 | The hybrid's Ed25519 key and component signature, as `EdDSA` | refused | refused | refused |
| H8 | The hybrid's ML-DSA key as a plain ML-DSA SPKI, with its component signature, labelled `EdDSA` | refused | refused | refused |
| H9 | Genuine `EdDSA` key and signature, labelled `ML-DSA-65-Ed25519` | refused | refused | **trusted** |

Reading it:

- The hybrid wire format is refused in every variant by every verifier
  generation on every runtime tried (H1–H4, H7, H8).
- H5b is RFC-0032's deliberate asymmetry (§6.4 there). Today every
  verifier is on the "does not implement the entry's algorithm" side of
  it.
- H6 and H9 are the December defect in the releases that predate its
  fix. Neither involves a forged signature.
- H5 in the CLI is the gap described in §9.

### A.5 A scoped hybrid entry in the Track A renderer

HEAD CLI, origin `probe.invalid/rfc-0033`, scope `probe.invalid`.

| # | Manifest | Allowlist | Result at `93c8542` | Under this RFC |
|---|----------|-----------|----------------------|----------------|
| K1 | Dual | legacy (scoped) + hybrid (scoped) | trusted, `pinned: true`, `algorithm: EdDSA` | trusted through the hybrid candidate |
| K2 | `EdDSA` only | legacy (scoped) + hybrid (scoped) | **trusted** | `failed` |
| K3 | Dual | hybrid (scoped) only | failed: "valid signature from non-allowlisted key on pinned origin" | trusted |
| K4 | Hybrid only | hybrid (scoped) only | failed: unsupported algorithm | trusted |
| K5 | Unsigned | hybrid (scoped) only | failed: unsigned from pinned origin | `failed` |
| K6 | `EdDSA` only | legacy (unscoped) + hybrid (scoped) | **trusted** | `failed` |

No case produced a warning about the allowlist entry whose algorithm the
renderer does not know. The right-hand column is this RFC's rule applied
by hand; nothing implements it.

### A.6 The registry tests

With the row of §3.1 appended to
`conformance/registry/signature-algorithms.json` in the worktree and
nothing else changed (the file was restored afterwards):

| Test | Result |
|------|--------|
| `cli`: `npx vitest run src/render.test.ts -t "matches the shared registry file"` | fails |
| `bridge/typescript`: `npx vitest run tests/integrity.test.ts -t "matches the shared registry file"` | fails |
| `bridge/python`: `pytest tests/test_integrity.py` | 1 failed (`test_matches_shared_registry_file`), 61 passed |
| `bridge/java`: `mvn -o test -Dtest=KcpSignatureRegistryTest` | 1 failure: "registry file is expected to have exactly one row in Track A" |

No test reads a directory listing of `conformance/vectors/`; each names
its files. Adding a file there affects no test **[verified by search]**.

### A.7 Sources for Decision 1 and §3.4

- `https://www.openssh.com/releasenotes.html`, fetched 2026-12-08.
- `https://linuxiac.com/openssh-adopts-new-cryptographic-defaults/`,
  fetched 2026-12-08; secondary reporting, the only source found for the
  December change.
- `draft-ietf-jose-pq-composite-sigs-07`, 23 November 2026; the
  datatracker lists 07 as the current revision.

### A.8 Not checked

- Any OpenSSL that loads the composite key natively (§10.3).
- `cryptography` linked against OpenSSL older than 3.5.
- Node 24.x releases other than 24.7.0, 24.8.0 and 24.14.1; Node 22
  releases other than 22.23.5.
- The bridges at their real server entry points; only the signature
  functions were driven.
- Python and Java releases before 0.33.0; npm releases other than the
  four named.
- `kcp-agent`, `@noble/post-quantum`, and the two documents of §1.2.
- Signing in Java; key generation tooling; PKCS#8 encoding of the
  private key.
- Ed25519 edge-case vectors.

## Appendix B: Numbering Relative to the Design Review

The design review of 2026-12-08 numbered clauses for both RFCs together.
RFC-0032 renumbered its own contiguously (Appendix B there). This RFC
continues from where RFC-0032 stopped.

| Design review | This RFC | Note |
|---------------|----------|------|
| T13 signature downgrade, T14 break of the classical algorithm | T13, T14 | Same. |
| C24 composite verification | C26 | Renumbered; gains the self-test. |
| C25, pinning part | C27 | Renumbered. |
| `require_quantum_safe`, no clause | C28 | New clause; includes the determining-candidate rule. |
| Allowlist `version: 2` | — | Dropped: no implementation reads `version` (RFC-0032 §7). |

---

## Review Log

**2026-12-08.** Two independent reviews ran against commit `6158ebb`
(this draft's first commit), each on its own lens, each re-verifying
claims itself rather than trusting this draft's Appendix: real test
runs, real library probes against three languages, and the real RFC
10073 and OpenSSH/JOSE source texts, not the draft's summaries of them.

### Crypto-soundness review — verdict: sound (one item held open, not fixed)

Independently reproduced: hybrid sign/verify round trips in Node
24.14.1, written from scratch; a genuine cross-library interop check —
signed in Node, verified independently in Python (`cryptography`
48.0.0) and Java (Bouncy Castle 1.85, plus the JDK's own `Ed25519`); a
from-scratch re-implementation of the §4.2 verify algorithm, in Node,
Python and two Bouncy Castle versions, run against all 26 committed
vectors (26/26 in every implementation, including the two vectors that
distinguish AND from OR); the AND-only semantics of every pseudocode
block in the draft; the §4.3 context-placement claim against the
fetched RFC 10073 text itself (§2.2, §3.2, §3.3); the Node
context-ignoring footgun of §4.5, reproduced live on Node 22.23.5 and
24.7.0; and the evidence-labelling discipline of §12.3 and Appendix A.8,
found honest rather than inflated.

No cryptographic, construction, or evidence-discipline defect was
found. The reviewer's one substantive finding — that Decision 1's
second, ecosystem-alignment justification for ML-DSA-65 is false,
independently confirmed against OpenSSH's actual 10.6/10.6p2 release
notes (`ssh-mldsa44-ed25519`, no 65 variant) and the current
`draft-ietf-jose-pq-composite-sigs-07` (Ed25519 paired only with
ML-DSA-44) — is exactly what §14 Decision 1 and §17 open question 1
already state, labelled and sourced the same way. **Resolution: no
document change.** The reviewer's own recommendation is to hold this
for the maintainer rather than have an agent resolve it, so it is left
open here by design; see "Outstanding" below.

### Scope / backward-compatibility review — verdict: approve

Independently confirmed by running commands, not by reading the diff:
`git diff 93c8542 6158ebb --stat` touches exactly the three files this
draft claims (the RFC, the new vector file, and a 21-line addition to
`conformance/README.md`) and nothing under `cli/`, `bridge/typescript/`,
`bridge/python/` or `bridge/java/`; all four implementation suites pass
unchanged against the merge-base (CLI 261/261, TypeScript bridge
321/321, Python bridge 256/256, Java bridge 252/252); appending the
`proposed_registry_row` from the vector file into the live registry
file and rerunning the CLI suite reproduces exactly the one
whole-file-equality failure §3.2 predicts (`render.test.ts`, `expect(
REGISTRY).toEqual(fileRegistry)`), then reverts clean; the `EdDSA`
registry row stays byte-identical to RFC-0032's; the pin footgun (R4)
is a disclosed, named risk in §15, not a glossed-over one; and no test
currently reads the new vector file, matching `conformance/README.md`'s
own claim.

No scope or backward-compatibility defect was found. **Resolution: no
document or data-file change.** This review also surfaces Decision 1,
explicitly as a content question outside its own lens, and recommends
the same thing the crypto review does: hold for the maintainer before
Track B's PR B2 (the registry row), not something a scope/compat check
resolves.

### Resolved — Decision 1

Both reviews independently re-derived the same fact §14 Decision 1 and
§17 open question 1 already disclosed: the ecosystem-alignment half of
Decision 1's original justification for ML-DSA-65 over ML-DSA-44 does
not hold, because OpenSSH 10.6/10.6p2 and
`draft-ietf-jose-pq-composite-sigs-07` both pair Ed25519 with ML-DSA-44,
not ML-DSA-65. The margin-based reason (NIST category 3 over category
2) stands untouched by either review.

Both reviewers were explicit that this is a decision for the
maintainer, not something a review resolves by fixing text or rebutting
with evidence. The maintainer was given the corrected reasoning and
confirmed ML-DSA-65 on 2026-12-08 (§14, §17 Q1) — a deliberate trade of
ecosystem alignment for a full NIST security category step. This
review pass makes no change to Decision 1 or to the registered
algorithm: open question 1 stays open, and this RFC should not proceed
to adversarial content review or to Track B's PR B2 (the registry row)
until the maintainer confirms ML-DSA-65 or switches the row to
ML-DSA-44.

---

*Drafted by ExoCortex on 2026-12-08 from the design review of the same
date and from the probes in Appendix A. Reviewed 2026-12-08 on the
crypto-soundness and scope/backward-compatibility lenses (## Review
Log); this repository's practice is an adversarial review before an RFC
is merged, and that step, plus Track B PR B2, still waits on the
maintainer's call on Decision 1.*
