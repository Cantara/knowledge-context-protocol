# RFC-0032: Signature Envelope and Algorithm Registry

**Status:** Accepted — promoted to SPEC.md §3.2, §16.2, §16.2a and §16.5 (C23–C25) by Track A PR A7. Two adversarial reviews ran on 2026-12-08 (style/consistency and correctness); findings resolved, see Review Log. Track A registers no new algorithm — `EdDSA` remains the only entry — and defines no new manifest field: every well-formed `EdDSA` envelope and every existing allowlist file verify exactly as before; the strict-parsing and allowlist-binding changes affect only malformed or legacy inputs. `kcp_version` moved to `"0.33"` at promotion anyway, as a side effect of this repo's version-lockstep CI gate tracking the tooling release's minor bump, not because Track A itself claims new manifest surface (see CHANGELOG.md, "Why `kcp_version` bumped"). That value collides with RFC-0031's own stated "Version target: 0.33" for an unrelated addition — RFC-0031 will need a new target when it is next picked up.
**Author:** Thor Henning Hetland (eXOReaction AS)
**Created:** 2026-12-08
**Promoted:** SPEC.md §3.2, §16.2, §16.2a, §16.5 (`kcp_version` moved to `"0.33"` at promotion, as a version-lockstep side effect — see Status above)
**Depends on:** RFC-0004 (Trust and Compliance), RFC-0018 (Trusted Render Pipeline), RFC-0019 (Unit Content Integrity and Origin Evidence)
**Amends:** RFC-0018 (§2 threat model adds T12; §4.2 signature mechanism replaced; §9 allowlist format), RFC-0004 (signing profile note), RFC-0019 and RFC-0022 (wording: "detached JWS" becomes "detached signature"; the RFC-0022 signer pin binds the algorithm). This RFC's own C23–C25 (§10) are new conformance clauses, not an RFC-0018 amendment; they land in SPEC.md §16.5 at promotion (§12.2, applied by PR A7). SPEC.md §3.2, §16.2 and §16.5 changed at promotion (§12.2, applied by PR A7).
**Related:** RFC-0024 (Serving Endpoint Binding), RFC-0003 (Federation)

---

## Summary

RFC-0018 §4.2 and SPEC.md §3.2 say a manifest signature is "a detached JWS
over the canonical manifest bytes" and that "other JWS algorithms MAY be
supported". Neither statement matches any implementation:

- Every signer and verifier in this repository uses a small JSON file,
  `<manifest>.sig`, with four members. It is not an RFC 7515 serialization,
  and a real JWS in its place is refused by all four verifiers (Appendix A).
- The "other algorithms MAY be supported" sentence let two verifiers pick
  the algorithm from the key instead of from the declaration. That was the
  algorithm-confusion defect fixed in `kcp-mcp` 0.32.6 and
  `@cantara.no/kcp` 0.32.8.

This RFC makes the specification describe the format that is deployed, and
then closes the gaps around it:

1. **Envelope** (§3). The JSON `.sig` file is specified, with strict
   parsing rules, so that all verifiers agree on which files are well
   formed. Today they do not (§1.3).
2. **Algorithm registry** (§4). Signature algorithms come from a closed
   registry that is a data table. It has one row: `EdDSA`. An algorithm
   that is not a row is rejected.
3. **Fail closed** (§5.2). The algorithm is read from the envelope and then
   confirmed against the key bytes. It is never inferred from the key.
4. **Allowlist binding** (§5.3). A signature has allowlist standing only if
   `key_id`, `algorithm` and `public_key` all equal one allowlist entry. A
   trusted `key_id` presented with a different algorithm has no standing.
5. **Additional signatures** (§6). One envelope may carry more than one
   signature, so a producer can sign for old and new verifiers at the same
   time. With one registered algorithm, the only use today is a second
   `EdDSA` key.

What this RFC does not do: it registers no second algorithm, and in
particular no post-quantum algorithm. After it, every KCP signature is
still Ed25519, with exactly the strength it has today. The RFC makes adding
an algorithm a one-row change that every verifier handles the same way; it
does not add one.

---

## 1. Problem Statement

### 1.1 The specification describes a format that is not implemented

`kcp sign` (`cli/src/sign.ts`) writes this file next to the manifest, and
all four verifiers read it:

```json
{
  "key_id": "cantara-repos-2026",
  "algorithm": "EdDSA",
  "public_key": "MCowBQYDK2VwAyEAuipgusnqU9vjf3p2yPVLD/DmERT6tBbLOqEETdxAhMU=",
  "signature": "9Y5V8WFLP29fjyMGGHWWd/6XerTVcgc9u9JMRxuwNfPmQxuZ3rl0MH5wosGH9v25902NsPsRxH3KtAeHJUwaAg=="
}
```

- `public_key` is the base64 of the 44-byte DER SubjectPublicKeyInfo
  (RFC 8410).
- `signature` is the base64 of the 64-byte Ed25519 signature over the
  exact bytes of the manifest file. There is no canonicalization step, no
  protected header and no JWS signing input.

The four verification sites:

| Site | File | Parses `.sig` with | Algorithm check | Key-type check |
|------|------|--------------------|-----------------|----------------|
| TypeScript bridge | `bridge/typescript/src/integrity.ts` | `JSON.parse` | `=== "EdDSA"` | `asymmetricKeyType === "ed25519"` |
| CLI renderer | `cli/src/render.ts` (`computeTier`) | `JSON.parse` | `=== "EdDSA"` | same |
| Python bridge | `bridge/python/kcp_mcp/integrity.py` | `yaml.safe_load` | `== "EdDSA"` | `isinstance(…, Ed25519PublicKey)` |
| Java bridge | `bridge/java/…/KcpIntegrity.java` | SnakeYAML | `"EdDSA".equals(…)` | `KeyFactory.getInstance("Ed25519")` |

A fifth call site, the RFC-0022 `expected_signer` check in
`cli/src/render.ts` (`resolveComposition`), parses the include's `.sig`
with `JSON.parse` and never looks at `algorithm`; it is protected only by
the key-type check inside `verifyDetachedSig`.

None of these contains JOSE code. A genuine detached EdDSA JWS over the
same manifest, in compact, flattened-JSON or general-JSON serialization,
is classified `failed` by all four (Appendix A, rows R1–R3). The word
"JWS" in the specification has never described a file that a KCP verifier
accepts.

`SPEC.md` and RFC-0018 do not describe the `.sig` file anywhere. The only
normative description of the wire format is the code.

### 1.2 "Other JWS algorithms MAY be supported"

RFC-0018 §4.2 allows other algorithms without saying how a verifier
selects one. Two verifiers selected by key type: `crypto.verify(null, …)`
in Node verifies with whatever algorithm the key bytes belong to. An
envelope that said `EdDSA` and carried a P-256 or RSA key and signature
was accepted. The TypeScript bridge was fixed in 0.32.6 and the CLI
renderer in 0.32.8; the shared fixture
`conformance/fixtures/serving/wrong-algorithm-signature` now covers it.

The fix is in the code. The sentence that invited the defect is still in
the specification.

### 1.3 The verifiers disagree on malformed envelopes

Each row below was run against the four verifiers at `0597920`
(Appendix A). In every row the signature bytes are genuine, so none of
these lets a forged signature through. They are differences in what the
same directory does under different bridges.

| Envelope | TS bridge | CLI | Python | Java |
|----------|-----------|-----|--------|------|
| Newline inside the base64 `signature` | accepted | accepted | accepted | **refused** |
| URL-safe, unpadded base64 | accepted | accepted | **refused** | **refused** |
| Non-alphabet characters after the base64 | accepted | accepted | accepted | **refused** |
| `.sig` written in YAML syntax | **refused** | **refused** | accepted | accepted |
| UTF-8 byte order mark before the JSON | **refused** | **refused** | accepted | accepted |
| No `key_id`; allowlist entry also without `key_id` | `trusted` | `trusted` | `trusted` | **`known`** |
| File content is the JSON value `null` | **uncaught exception** | **uncaught exception** | refused | refused |
| A member name appears twice | last one used | last one used | last one used | last one used |

The last row is agreement, not divergence, but it is agreement by library
default: nothing in the specification or the code asks for it, and
RFC 8259 §4 leaves the behaviour undefined.

In the `null` row the process serves nothing, but the outcome is a crash
instead of tier `failed`. The design review that preceded this RFC
reported the same kind of defect in the Python bridge, for a key with an
unknown OID on `cryptography` 47 and later (not rechecked here,
Appendix A.4).

### 1.4 The allowlist's `algorithm` field is decoration

RFC-0018 §9 shows `method: jws` and `algorithm: EdDSA` in each allowlist
entry. No implementation reads either field. The join is string equality
on `key_id` and `public_key`. With one algorithm this is harmless. With
two it is a gap wherever two algorithms accept the same key encoding, and
the specification should not wait for the second algorithm to say so.

### 1.5 One envelope, one signature

A manifest has exactly one signature from exactly one key. A producer that
wants to change key, or later change algorithm, has no overlap period:
every consumer must switch its allowlist at the same moment the producer
re-signs. For a bridge, the cost of being out of step is refusing to
start.

---

## 2. Threat Model Addition

This RFC adds one row to RFC-0018 §2:

| # | Threat | Vector |
|---|--------|--------|
| T12 | Algorithm confusion | The envelope declares one algorithm and carries a key or signature for another; or an allowlisted `key_id` is presented with an algorithm other than the one the consumer allowlisted it for. A verifier that dispatches on key type, or joins the allowlist without the algorithm, accepts it. |

The first half of T12 occurred in two implementations (§1.2). The second
half is not exploitable while `EdDSA` is the only registered algorithm; it
is closed here so that it is closed before a second row exists.

Out of scope for this RFC: a break of Ed25519 itself, and downgrade from a
stronger algorithm to a weaker one. Both need a second algorithm to be
meaningful and belong to the RFC that registers it.

---

## 3. Signature Envelope

### 3.1 Location and form

A manifest's signature is carried in a **detached signature envelope**: a
file whose name is the manifest's file name with `.sig` appended, in the
same location (`knowledge.yaml` → `knowledge.yaml.sig`). For a manifest
retrieved over HTTP(S), the envelope is retrieved from the manifest URL
with `.sig` appended, which is what the renderer already does for
composition includes.

The envelope is one JSON object (RFC 8259), encoded in UTF-8.

### 3.2 Members

| Member | Required | Type | Rule |
|--------|----------|------|------|
| `key_id` | yes | string, non-empty | Allowlist join key (§5.3). It is a lookup hint: the signature does not cover it. |
| `algorithm` | yes | string | A name in the KCP Signature Algorithm Registry (§4), compared byte for byte, case-sensitive. |
| `public_key` | yes | string | Canonical base64 (§3.3) of the DER SubjectPublicKeyInfo of the signing key, in exactly the encoding the registry gives for `algorithm`. |
| `signature` | yes | string | Canonical base64 of the signature bytes, in exactly the encoding the registry gives for `algorithm`. |
| `additional_signatures` | no | array | Further signatures over the same manifest (§6). |

A verifier MUST ignore any other top-level member, whatever its JSON
type, and such a member MUST NOT change the result. Every deployed
verifier already does this (Appendix A, R16), and §6 depends on it.

Because unknown members are ignored, the envelope has no way to mark an
extension as "must understand". The `algorithm` string is the only such
signal: an envelope that an older verifier must not accept needs an
algorithm name that the older verifier does not know. A later RFC MUST
NOT define a top-level member whose being ignored would make a verifier
accept a top-level signature that the member was meant to restrict.

### 3.3 Strict parsing

A verifier MUST treat an envelope as **malformed**, and assign tier
`failed`, if any of the following holds:

1. The file is larger than 65 536 bytes.
2. The file is not valid UTF-8, or starts with a byte order mark.
3. The file content is not exactly one JSON value as defined by RFC 8259,
   optionally surrounded by JSON whitespace. This excludes an empty file,
   content after the value, comments, and YAML that is not also JSON. A
   verifier MUST parse the envelope with a JSON parser, not a YAML parser.
4. The JSON value is not an object.
5. The object contains two members with the same name.
6. `key_id`, `algorithm`, `public_key` or `signature` is absent or is not
   a string, or `key_id` is the empty string.
7. `public_key` or `signature` is not canonical base64: RFC 4648 §4
   standard alphabet, with padding, no whitespace or line breaks, no
   other characters. The test is that decoding the string and encoding
   the result again yields the identical string.
8. `additional_signatures` is present and violates a shape rule of §6.2.

"Malformed" is a parse-time result. A verifier MUST reach it without
raising an unhandled error: a `.sig` file that is present and cannot be
used always yields tier `failed`, never a crash and never `unsigned`.

Member values are compared after JSON string decoding, as sequences of
Unicode code points, with no normalization and no case folding.

`kcp sign` has only ever written files that satisfy these rules: it
serializes with `JSON.stringify`, encodes with padded standard base64, and
requires `--key-id`. Every non-negative `.sig` file committed in this
repository passes them (Appendix A.3).

### 3.4 Signed message

The signed message `M` is the exact byte content of the manifest file as
retrieved. There is no canonicalization step. A signature in
`additional_signatures` is over the same `M`.

The envelope itself is not signed. Nothing in it is authenticated except
through verification of `signature` against `M` with `public_key`, and
through the consumer's allowlist (§5.3).

### 3.5 What the envelope is not

- **Not a JWS.** The envelope borrows the JOSE algorithm name `EdDSA` and
  nothing else. It has no protected header and no JWS signing input. A
  verifier MUST NOT accept an RFC 7515 compact or JSON serialization in
  its place. In JOSE the name `EdDSA` covers both Ed25519 and Ed448,
  selected by the key; in the KCP registry it means Ed25519 only.
- **Not the raw-base64 profile.** Some signing workflows wrote the output
  of `openssl pkeyutl -sign … | base64` directly into the `.sig` file.
  That file has no `algorithm` member and is not JSON. It is outside this
  profile, all four verifiers in this repository already classify it
  `failed` (Appendix A, R15), and it MUST NOT be extended. (`cli/src/sign.ts`'s
  header comment still describes the repo's own `sign-manifests.yml`
  workflow as writing this raw-base64 profile "predating this command";
  `CHANGELOG.md`'s "Dogfooding" entry, closing #78, says that workflow was
  changed to run `kcp sign --update-hashes` — i.e. to emit the JSON
  envelope this RFC profiles. That comment is stale; it is a pre-existing
  doc-drift bug in the repo, not introduced here, and does not change
  which profile is current.)
- **Not declared inside the manifest.** The algorithm of a signature is
  the envelope's `algorithm` member. A field inside `knowledge.yaml`
  naming the algorithm would be covered only by the signature it
  describes, so it could not protect against that signature being
  replaced. `trust.content_integrity.signing.method` keeps its meaning as
  a producer-side hint (§11, question 11).

---

## 4. Algorithm Registry

### 4.1 The registry is closed

The KCP Signature Algorithm Registry is the complete list of algorithms a
conforming verifier may accept. A name that is not a row MUST be rejected.
There are no private-use names, no vendor prefixes and no reserved names.

Open pluggability was considered and rejected. "A verifier may support
other algorithms" is the sentence that produced the defect of §1.2, and
every algorithm that one verifier accepts and another does not is a
directory that starts under one bridge and not under another.

### 4.2 Row schema

The registry is data. Each row has the same fields:

| Field | Meaning |
|-------|---------|
| `name` | The exact `algorithm` string. |
| `quantum_safe` | Boolean. This RFC attaches no behaviour to it; it is part of the row so that the schema does not change when a later RFC needs it (§14, question 2). |
| `spki_prefix_hex` | Constant bytes that the decoded `public_key` MUST start with. |
| `public_key_len` | Exact length in bytes of the decoded `public_key`. |
| `signature_len` | Exact length in bytes of the decoded `signature`. |
| `construction` | One identifier from a closed set of verification procedures (§4.4). |
| `params` | Constants for the construction. Empty for `ed25519-pure`. |

Every registered key encoding has a fixed length, so a verifier confirms
a key with a constant prefix and an exact length. It needs no general DER
parser for this, and two verifiers cannot disagree on how to parse one.

The normative machine-readable form is planned as
`conformance/registry/signature-algorithms.json`. That file does not
exist yet; it is added by the conformance scaffolding that follows this
RFC. Until then the table in §4.3 is the definition.

### 4.3 Registered algorithms

| `name` | Requirement | `quantum_safe` | `public_key` after base64 decoding | `signature` after base64 decoding | `construction` |
|--------|-------------|----------------|-------------------------------------|------------------------------------|----------------|
| `EdDSA` | Mandatory to implement for verifiers | `false` | exactly 44 bytes: `302a300506032b6570032100` followed by the 32-byte key | exactly 64 bytes | `ed25519-pure` |
| `ML-DSA-65-Ed25519` | Optional for verifiers | `true` | exactly 2005 bytes: `308207d1300a06082b06010505070630038207c100` followed by the 1952-byte ML-DSA-65 public key and the 32-byte Ed25519 public key | exactly 3373 bytes: the 3309-byte ML-DSA-65 signature followed by the 64-byte Ed25519 signature | `rfc10073-mldsa-ed25519` |

*(Second row added by [RFC-0033](./RFC-0033-Hybrid-Post-Quantum-Signature-Registration.md) §3, promoted — Track B, PR B10.)*

```json
[
  {
    "name": "EdDSA",
    "quantum_safe": false,
    "spki_prefix_hex": "302a300506032b6570032100",
    "public_key_len": 44,
    "signature_len": 64,
    "construction": "ed25519-pure",
    "params": {}
  },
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
]
```

The `EdDSA` row is what `kcp sign` produces by default and what all four
verifiers accept today; existing `EdDSA` signatures stay valid without
change. `ML-DSA-65-Ed25519` is optional for verifiers
(RFC-0033 §3.5): a verifier that does not implement it, or implements it
but cannot run it in the current runtime, treats it as §5 already
requires for an algorithm it does not implement.

### 4.4 Constructions

| `construction` | Verification |
|----------------|--------------|
| `ed25519-pure` | Ed25519 verification per RFC 8032 §5.1.7 of `signature` over `M`, with the 32 bytes that follow the prefix as the public key. Pure mode: no context, no pre-hash. |
| `rfc10073-mldsa-ed25519` | Composite ML-DSA per RFC 10073 §3.3, for a composite whose traditional component is Ed25519 and whose pre-hash is SHA-512. Verifies only if the row's ML-DSA-65 component **and** its Ed25519 component both verify over the message representative `M' = Prefix \|\| Label \|\| len(ctx) \|\| ctx \|\| SHA-512(M)`; the ML-DSA primitive's own context is the row's `Label`, never the application context `ctx` (RFC-0033 §4.1–§4.3). Added by RFC-0033 §4, promoted — Track B, PR B10. |

The set of constructions is closed in the same way as the set of names. A
row may only name a construction that the registry defines.

### 4.5 Rules for implementations

- An implementation keeps the registry as a constant table in its own
  code. It MUST NOT load the registry from disk or from the network at
  run time: a registry that can be edited where the verifier runs is a
  way to add an algorithm without changing the verifier.
- An implementation looks the `algorithm` string up in its table. If
  there is no row, the algorithm is not registered. If there is a row,
  the verifier checks the prefix and the exact lengths, then runs the
  row's construction. There is no other dispatch, and no step that
  derives the algorithm from the key.
- An implementation MUST support `EdDSA`. A later RFC may register a row
  that some runtimes cannot implement; "implemented in the current
  runtime" in §5 covers that case. For `EdDSA` it is always true.
- Each implementation has a test that compares its table, row by row,
  with the shared registry file, for every row it claims to support.

### 4.6 Registering an algorithm

A row is added only by an RFC that provides the row, the construction if
it is new, and shared conformance fixtures that every gated runner
passes, including runners that do not implement the new algorithm and
must therefore refuse it. If the row uses an existing construction, no
verifier code changes.

---

## 5. Verification

### 5.1 Procedure

The same procedure applies in every implementation. Scope and pinning
steps apply to the renderer; the bridges do not implement scopes
(RFC-0018 §4.1 is CLI-only today).

```
verify(manifest_bytes, sig_path, allowlist, origin):

  if there is no file at sig_path:
      -> unsigned            (failed if the origin is pinned, RFC-0018 §4.1)

  E = strict_parse(sig_path)                     # §3.3; any violation -> failed
  candidates = [top level of E] + entries of E.additional_signatures

  if E.algorithm is not registered,
     or not implemented in the current runtime:
      -> failed                                  # the top level is never skipped

  for c in candidates, in order:
      row = registry row for c.algorithm
      if there is no row, or it is not implemented in the current runtime:
          record c as unsupported; continue      # reachable for additional entries only
      pk  = base64_decode(c.public_key)
      sig = base64_decode(c.signature)
      if pk does not start with row.spki_prefix
         or len(pk) != row.public_key_len
         or len(sig) != row.signature_len:
          -> failed
      if not row.construction.verify(pk, manifest_bytes, sig):
          -> failed                              # any implemented candidate that fails is fatal
      record c as verified

  tier = tier rules of §5.4 over the verified candidates
```

### 5.2 Fail-closed rules

- A verifier MUST assign `failed` when the top-level `algorithm` is
  absent, is not a string, is not a registered name, or names an
  algorithm the verifier does not implement in the current runtime.
- A verifier MUST NOT infer the algorithm from the key material, and MUST
  NOT substitute one algorithm for another.
- A verifier MUST confirm that the decoded key and signature have exactly
  the encoding the registry gives for the declared algorithm before it
  attempts cryptographic verification.
- A verifier MUST treat every error raised by its cryptographic library
  during these steps as a failed verification, not as an unhandled error.
- Comparison of `algorithm` is exact. `eddsa`, `ED25519` and `Ed25519`
  are not registered names.

### 5.3 Allowlist binding

A verified candidate `c` has **allowlist standing** if and only if the
consumer allowlist contains an entry `e` for which all of these hold:

- `e.key_id` equals `c.key_id`;
- `e.algorithm` equals `c.algorithm`, where an entry without `algorithm`
  is an `EdDSA` entry;
- `e.public_key` equals `c.public_key`, compared as strings;
- in the renderer: `e` has no `scope`, or its scope covers the manifest's
  origin (RFC-0018 §4.1, §9).

The three fields are one unit. An entry that lacks `key_id` or
`public_key`, or in which either is not a string, matches nothing. An
entry whose `algorithm` is present and is not a registered name matches
nothing, and the verifier SHOULD warn about it.

Why the algorithm is part of the join: the key bytes do not always
determine the algorithm. Two algorithms can accept the same key encoding
(a pure and a pre-hashed variant of one scheme, or one scheme under two
context strings). Where that is so, an attacker who can obtain a
signature from the key under the weaker of the two could present it under
the consumer's trusted `key_id`. Binding the algorithm in the consumer's
own configuration removes the question. With `EdDSA` as the only row
there is nothing to confuse yet, and every existing allowlist keeps
working unchanged because an absent `algorithm` means `EdDSA`.

### 5.4 Tier

RFC-0018 §4 is unchanged except that "valid signature" now means "at
least one verified candidate", and the allowlist conditions are evaluated
per candidate:

- If at least one verified candidate has allowlist standing, the
  conditions for `trusted` are met. The existing caps still apply (C13
  origin evidence, C22 serving binding).
- Otherwise, if the origin is pinned, the tier is `failed` (RFC-0018
  §4.1): no verified candidate is from a key scoped to that origin.
- Otherwise the tier is `known`.

The candidate that **determines the tier** is the first verified
candidate, in envelope order with the top level first, that has
allowlist standing and whose algorithm is quantum-safe (§4.2,
`quantum_safe`); if there is no such candidate, it is the first
candidate, in envelope order with the top level first, that has
allowlist standing, or the top-level candidate if none has. This choice
is recorded in the output (§8) and is part of the determinism contract
(C1). *(Revised by [RFC-0033](./RFC-0033-Hybrid-Post-Quantum-Signature-Registration.md)
§5.4, promoted — Track B, PR B10. For an envelope with no verified
quantum-safe candidate the result is identical to the original rule, so
nothing that verified before RFC-0033 changes.)*

An envelope in which every candidate verifies but none has standing is
`known`, exactly as a single unknown-key signature is today.

The RFC-0022 signer pin is satisfied when a verified candidate of the
included source's envelope has `key_id` equal to `expected_signer`, and
the allowlist entry with that `key_id` also equals the candidate in
`algorithm` and `public_key`.

---

## 6. Additional Signatures

### 6.1 Purpose

`additional_signatures` lets one envelope carry more than one signature
over the same manifest. A verifier that predates this RFC ignores the
member and verifies the top-level signature as before (Appendix A, R17).
A verifier that implements this RFC verifies every candidate it
implements.

The container is independent of any particular algorithm. It is defined
now, while there is one algorithm, for two reasons:

- It can be tested now, with a second independent `EdDSA` key, in all
  four verifiers. If it were defined together with the first new
  algorithm, the container and the algorithm would be new at the same
  time and a defect in either would be harder to locate.
- When a second algorithm is registered, producers can sign with both
  without a flag day: older verifiers keep verifying the top-level
  `EdDSA` signature, newer ones also verify the additional one.

A side effect is that Ed25519 key rotation gets an overlap period (§9.3).

### 6.2 Shape rules

An envelope is malformed (§3.3, rule 8) if `additional_signatures` is
present and any of these holds:

1. The top-level `algorithm` is not `EdDSA`.
2. The value is not an array, or has more than 4 elements.
3. An element is not a JSON object.
4. An element has a member other than `key_id`, `algorithm`,
   `public_key` and `signature`, lacks one of those four, or has one that
   is not a string. In particular an element that itself contains
   `additional_signatures` is malformed: there is no nesting.
5. An element contains two members with the same name, has an empty
   `key_id`, or has a `public_key` or `signature` that is not canonical
   base64.

An empty array is permitted and is the same as an absent member.

These rules do not depend on the algorithm, so every verifier applies
them to every element, including elements whose algorithm it does not
implement. Elements are stricter than the top level (no unknown members)
because nothing depends on older verifiers tolerating them.

Rule 1 restricts the container to envelopes that older verifiers can
still use. A later RFC may relax it.

### 6.3 Semantics

- The top-level signature is never skipped. If the verifier cannot
  verify it, the tier is `failed`, whatever the additional entries
  contain.
- Every additional entry whose algorithm the verifier implements is
  verified. If one of them fails, on encoding or on the cryptographic
  check, the tier is `failed`.
- An additional entry whose algorithm the verifier does not implement is
  recorded as unsupported and surfaced: in the render output (§8) by the
  renderer, as a warning on standard error by a bridge. It is never
  dropped silently, and it never contributes to the tier.
- Producers SHOULD NOT put two candidates with the same `public_key` in
  one envelope.

### 6.4 A deliberate asymmetry

An envelope with a damaged additional entry is refused by a verifier that
implements that entry's algorithm and accepted, through the top-level
signature, by one that does not. This is intended. The older verifier
accepts a genuine signature that the producer chose to publish, at the
assurance it has always had, and never claims to have checked more.

The consequence for anyone who can write the `.sig` file: adding a broken
entry is a way to make newer verifiers refuse the manifest. The same
person can already do that by damaging the top-level signature. Adding a
valid entry from a key the consumer does not trust gains nothing, because
tier comes from allowlist standing (§5.4), and removing an entry has no
effect under this RFC. Whether a consumer can *require* a particular
additional signature is a policy question for the RFC that registers a
second algorithm.

---

## 7. Allowlist Format

This replaces the example in RFC-0018 §9. The change is backward
compatible. The example below keeps the illustrative `version: 1` member
from RFC-0018 §9, but — like `algorithm` and `method` — no committed
allowlist file in this repository (`tests/interop/trusted-keys.yaml`, the
two `conformance/fixtures/serving/` files) has ever carried a `version`
field, and no code reads one. "Stays `1`" describes an undeployed part of
the illustrative format, not a live default.

```yaml
# ~/.kcp/trusted-keys.yaml
version: 1
keys:
  - key_id: "cantara-org-2026"        # joins against the envelope's key_id
    algorithm: EdDSA                   # optional; an entry without it is an EdDSA entry
    public_key: "MCowBQYDK2VwAyEA…"    # canonical base64 DER SubjectPublicKeyInfo
    source_url: "https://cantara.no/.well-known/kcp-signing-key"
    added: "2026-06-11"
    scope:                             # optional; creates a signing
      domains: ["cantara.no", "github.com/Cantara"]   # expectation, RFC-0018 §4.1
```

- `algorithm` names the registry algorithm the key is allowlisted for.
- A signature matches an entry only if `key_id`, `algorithm` and
  `public_key` are all equal (§5.3).
- `public_key` is compared as a string, so it MUST be canonical base64.
  An entry with a non-canonical encoding of a correct key matches
  nothing; a verifier SHOULD warn about such an entry.
- `method`, shown in the earlier example, was never read by any
  implementation. It MAY be present and is ignored.
- Scope semantics are unchanged.

---

## 8. Render Output Changes

Changes to the `trust.signature` block of RFC-0018 §5.2:

```yaml
trust:
  signature:
    method: jws                 # unchanged label; names the KCP envelope (§11, question 11)
    algorithm: EdDSA            # of the candidate that determined the tier (§5.4);
                                # absent when status is absent
    key_id: "cantara-org-2026"
    key_source: "allowlist:~/.kcp/trusted-keys.yaml"
    status: valid               # valid | unknown-key | absent
    additional:                 # present only when the envelope has other candidates
      - { key_id: "cantara-org-2027", algorithm: EdDSA, status: valid }
```

- `algorithm` is no longer a constant. Today the renderer writes
  `algorithm: EdDSA` even for an unsigned manifest
  (`cli/src/render.ts`, the `signature` block of the output). Under this
  RFC it is the algorithm of the candidate that determined the tier, and
  it is absent when there is no signature.
- `additional` lists every other candidate with `key_id`, `algorithm` and
  a `status` of `valid` (verified, has allowlist standing), `unknown-key`
  (verified, no standing) or `unsupported` (algorithm not implemented by
  this verifier; not verified).
- These are render-schema changes; the implementing change bumps the
  render schema version.

A bridge has no render output. It writes one warning line to standard
error for each unsupported additional candidate.

---

## 9. Compatibility and Migration

### 9.1 What does not change

- Every envelope written by `kcp sign` is valid under §3 without
  re-signing, and verifies to the same tier as before.
- Every existing allowlist file keeps working: an entry without
  `algorithm` is an `EdDSA` entry, and `method` is ignored as it always
  was.
- Unsigned manifests, scope pinning, origin evidence and content hashes
  are untouched.

### 9.2 What becomes `failed`

| Input | Today | Under this RFC |
|-------|-------|----------------|
| A member name appears twice | accepted by all four (last one used) | `failed` |
| `key_id` absent | accepted by all four as a valid signature | `failed` |
| Newline, URL-safe alphabet, missing padding or stray characters in base64 | accepted by some | `failed` |
| `.sig` in YAML syntax, or with a byte order mark | accepted by Python and Java | `failed` |
| `.sig` containing `null` | uncaught exception in the TypeScript bridge and CLI | `failed` |
| A real JWS; the raw-base64 profile | `failed` | `failed` (unchanged) |
| `additional_signatures` with a wrong shape or a failing implemented entry | ignored by all four | `failed` |

Three of these rows are inputs that every verifier accepts today and
this RFC rejects: a repeated member name, an absent `key_id`, and an
`additional_signatures` member that is present but not valid. `kcp sign`
cannot produce the first two, and no deployed signer writes the third
because the member is new. A file written by another tool could contain
the first two. An envelope over the size limit, or with a `key_id` that
is not a string, is probably in the same class; neither was probed.

### 9.3 Key rotation with two `EdDSA` keys

A producer that rotates its Ed25519 key can publish both signatures for a
period: the old key at the top level, the new key in
`additional_signatures`.

- A verifier that predates this RFC reads only the top level. It needs
  the old key in its allowlist.
- A verifier that implements this RFC reaches `trusted` with either key
  in its allowlist.

The producer removes the old key by moving the new key to the top level.
Verifiers that predate this RFC must have the new key allowlisted before
that step.

### 9.4 Rollout

The strict rules change behaviour for malformed inputs, differently in
each implementation (§1.3). They therefore land as one change per
language, each revertable alone, followed by shared serving fixtures that
only merge when every gated runner passes them. Nothing is released
between the first language change and the shared fixtures. In that window
the implementations disagree in new ways on malformed envelopes; they
disagree today.

There is no accept-with-warning period (§11, question 7).

---

## 10. Conformance

Extending RFC-0018 §10 / SPEC §16.5. These clauses apply to every
verifier of manifest signatures: the renderer and the bridges.

- **C23** (envelope and registry). Parses `<manifest>.sig` as a JSON
  object under the strictness rules of §3.3 and assigns `failed` to an
  envelope that violates them, without raising an unhandled error;
  assigns `failed` when the top-level `algorithm` is not a registered
  name that the implementation supports in the current runtime; never
  infers the algorithm from key material; checks the registry's exact
  key and signature encodings before verifying.
- **C24** (allowlist binding). Grants allowlist standing only on equality
  of `key_id`, `algorithm` and `public_key` with one allowlist entry,
  reading an entry without `algorithm` as `EdDSA`; records the algorithm
  of the candidate that determined the tier.
- **C25** (additional signatures). Accepts `additional_signatures` only
  under a top-level `EdDSA` envelope and only in the shape of §6.2;
  verifies every candidate it implements and assigns `failed` if any of
  those fails; records, and never silently ignores, candidates it does
  not implement.

Test corpus. None of the following exists yet; it is the plan for the
changes that implement this RFC.

- **Envelope vectors**: raw `.sig` bytes with an expected result of
  `valid` or `malformed`, one for every rule of §3.3 and §6.2, consumed
  by a unit test in each implementation.
- **Registry test**: each implementation's table equals the shared
  registry file.
- **Dispatch test**, at the level of the pure verification function with
  a test-only table: a second row that is a copy of the `EdDSA` row under
  another name verifies under that table and is refused under the
  production table; the same row with `signature_len` 63 is refused on
  length. No test-only row exists in a production table, and a serving
  fixture using the test name asserts that the real binaries refuse it.
- **Serving fixtures** under `conformance/fixtures/serving/`:
  unregistered algorithm names (a made-up name, `eddsa`, absent, `null`,
  a number); a key of a foreign type labelled `EdDSA`; the strictness
  cases of §9.2; an allowlist entry with a different `algorithm` (result
  `known`); a clean second `EdDSA` signature (result `trusted`); a
  tampered one (refused); an additional entry with an unregistered
  algorithm (served, and the unsupported candidate reported); the shape
  violations of §6.2. The allowlist and container cases need the fixture
  format to express the expected tier, which it cannot today.
- Each runner observes startup at the real entry point of its server or
  renderer, not at the signature function.

What the corpus cannot show with one algorithm: that a row selects
between two different constructions, and that any second construction is
implemented correctly. Both are first exercised by the RFC that
registers a second row.

---

## 11. Decisions Taken in This Draft

Four questions were left open by the design review that preceded this
RFC. The numbers are that review's.

**Question 7 — tighten envelope parsing at once, or accept with a warning
for one release?** Tightened at once. Reasons:

- A warning period needs a behaviour that all verifiers share for the
  inputs being warned about. For the encoding and syntax cases they
  share none: each of them in §1.3 is already refused by at least one
  first-party verifier, so no producer can depend on it today. To warn
  uniformly, some verifiers would first have to be loosened to accept
  what they now refuse.
- `kcp sign` has never written a file that the strict rules reject, and
  the organisation's signing workflow uses `kcp sign` (reported by the
  design review; not rechecked for this draft). All non-negative
  envelopes in this repository pass.
- The change is split per language and nothing is released until the
  shared fixtures pass everywhere (§9.4).

One caveat: a repeated member name and an absent `key_id` are accepted by
all four verifiers today and become `failed` (§9.2). The first argument
above does not cover them. The argument for them is that `kcp sign`
emits neither and that both are ways for two verifiers to read one file
differently.

*Rule for repeated member names:* malformed. All four parsers use the
last occurrence today (Appendix A, R6–R8), but only as a library default,
and two of the four parsers are replaced when Python and Java move from a
YAML parser to a JSON parser. Cost: `JSON.parse` in JavaScript cannot
report a repeated name, so the TypeScript implementation needs a small
dedicated check for this one file shape.

**Question 10 — RFC number.** 0032. RFC-0031 is the highest number in the
repository; no branch on the remote and no open pull request uses 0032
(checked 2026-12-08). The target version v0.34 is an assumption: RFC-0031
targets v0.33.

**Question 11 — keep `method: jws`, or introduce a new method value?**
Kept. `jws` stays the value of `trust.content_integrity.signing.method`
and of `trust.signature.method` in render output, and is documented as a
historical label for the envelope of §3, not as RFC 7515. Reasons:

- No verifier reads the manifest's `signing.method` to decide how to
  verify; every one looks for `<manifest>.sig` regardless. The value has
  no security function, so renaming it fixes a name and nothing else.
- A new value would be a change inside signed manifests: every producer
  that declares the block would have to edit and re-sign, and validators
  and the render schema would have to carry two values with one meaning
  through a deprecation period.
- Keeping it needs no code change. The single place that emits the value
  is a literal in the renderer.

The cost of keeping it is a misleading name. §3.5 and the revised
RFC-0018 §4.2 state plainly that the envelope is not a JWS and that a JWS
MUST NOT be accepted in its place.

**Question 15 — is `additional_signatures` part of this RFC?** Yes, for
the reasons in §6.1. The alternative, defining it together with the first
new algorithm, would leave it untested until then.

---

## 12. Amendments to Other Documents

### 12.1 Applied with this draft

| Document | Change |
|----------|--------|
| RFC-0018 §2 | Note listing the threat rows added by later RFCs (T9–T12), with T12 from §2 above. |
| RFC-0018 §4.2 | Replaced: envelope, signed message, registry, fail-closed rule, allowlist join. The sentence "Other JWS algorithms MAY be supported" is withdrawn. |
| RFC-0018 §9 | Allowlist example and rules of §7 above. |
| RFC-0019 §1.1, §1.2, §3.1, §3.3 | "detached JWS" becomes "detached signature (RFC-0018 §4.2)"; one informative sentence on what bounds a `content_verified` claim. |
| RFC-0022 §1.1, §2.1 | "detached JWS" becomes "detached signature"; the signer pin requires the allowlist entry to match on `key_id`, `algorithm` and `public_key`. |
| RFC-0004 promotion note | Pointer to this RFC. |

Passages whose meaning changes said that they were revised by this RFC,
that it was a draft, and which parts were not implemented yet. The plain
wording corrections ("JWS" to "detached signature") carry no marker. Now
that this RFC is promoted (§12.2, by PR A7), those per-passage revision
notes read as historical markers of *when* the wording changed, not as a
live caveat — the strict parsing, allowlist binding and
`additional_signatures` mechanisms they once flagged as proposals are
implemented (Track A, PRs A2–A6) and normative (SPEC.md §16.2a).

These edits ran ahead of SPEC.md, which kept the earlier wording until
promotion (§12.2). Earlier RFCs in this series recorded their amendments
in their own text and left the amended documents alone until the release
that promoted them. If that is preferred here, the four files can be
restored without touching this document.

### 12.2 Applied at promotion (SPEC.md, PR A7)

Applied by PR A7 (Track A, the final PR in this RFC's implementation
series). Text as proposed below, applied verbatim except where PR A7's
own review process adjusted a cross-reference:

**§3.2, "Signature profile" paragraph — replace with:**

> **Signature profile:** the signature is carried in a detached signature
> envelope, a JSON file at `<manifest>.sig`, over the exact bytes of the
> manifest file (§16.2a). `method: jws` denotes this envelope; it is not
> an RFC 7515 serialization. The envelope's `algorithm` MUST come from the
> KCP Signature Algorithm Registry, in which `EdDSA` (Ed25519) is the only
> entry and is mandatory to implement for verifiers. A verifier MUST
> reject any algorithm it does not implement and MUST NOT infer the
> algorithm from the key. The `http_signature` method provides
> transport-level integrity for federation fetches but does not
> participate in trust tiering (§16.2).

In the §3.2 field table, the `signing.key_id` description gains "…joined
together with the envelope's `algorithm` and `public_key` (§16.2)", and
the `signing.method` description changes from "`jws` (RFC 7515)" to
"`jws` (the detached signature envelope of §16.2a)".

**§16.2 tier table:** in the `trusted` and `known` rows, "Valid
signature" becomes "Valid signature in a registered algorithm (§16.2a)".
The `failed` row gains "**or** an unsupported or malformed signature
envelope".

**New §16.2a "Signature envelope and algorithms":** the member table of
§3.2, the strictness rules of §3.3, the registry table of §4.3, the
binding rule of §5.3 and the rules of §6 of this RFC.

**§16.5:** C23, C24 and C25 as in §10; the introductory sentence gains
"and C23–C25 (RFC-0032, v0.33)" — `v0.34` was this draft's estimate under a release order
where RFC-0031 shipped first at `v0.33`; PR A7's own review adjusted this to the version
actually claimed at promotion. The line "threat-model reference (T1–T8)" in the §16
introduction should point at the later rows as well.

---

## 13. Limits

- **No new cryptographic strength.** Every signature is still Ed25519.
  This RFC must not be described as post-quantum support.
- **The mechanism has carried one algorithm.** Dispatch by name and the
  container are tested with a synthetic row and a second `EdDSA` key.
  That shows the plumbing works; it shows nothing about a second
  construction.
- **Bridges serve unsigned manifests.** A bridge treats a missing `.sig`
  as `unsigned` and serves. Someone who can write to the directory can
  delete the envelope. This is unchanged.
- **Verifiers outside this repository** are not covered by the
  conformance fixtures here and were not examined for this draft.
- **Ed25519 edge cases.** Libraries differ on signatures with a
  non-canonical `S` or small-order points. This RFC does not harmonise
  that, and no probe was run for it.

---

## 14. Open Questions

1. **Absent `key_id`.** This draft makes it malformed. The alternative is
   to accept the signature as valid and give it no allowlist standing
   (`known`). All four verifiers accept it today, and three of them even
   join it against an allowlist entry that also lacks `key_id`.
2. **RESOLVED by [RFC-0033](./RFC-0033-Hybrid-Post-Quantum-Signature-Registration.md)
   §6.1, promoted (Track B, PR B10).** `quantum_safe` stays in the row
   schema. A row is quantum-safe if a valid signature under it cannot be
   forged by an attacker who can break every classical component of the
   row — including with a quantum computer — as long as the row's
   post-quantum component and its pre-hash hold; it is set by the
   registering RFC and is the same in every implementation. The field
   drives the quantum-safe pin and the `policy.require_quantum_safe`
   policy (SPEC.md §16.2b) and the render output
   (`trust.quantum_safe_pinned`, `trust.signature.quantum_safe`). No
   longer open.
3. **Conformance numbering.** This draft numbers its clauses C23–C25
   contiguously. The design review assigned C23, C25 (in part) and C26
   and kept C24 for a later RFC (Appendix B). Contiguous numbering was
   chosen so that this RFC can be promoted on its own without a gap.
4. **Constants.** 65 536 bytes and 4 additional entries are round
   numbers with margin, not derived limits.
5. **Is this RFC released on its own**, or held until an RFC registers a
   second algorithm? This draft is written so that it can be.
6. **Old envelope files.** How many repositories still carry a
   raw-profile or hand-written `.sig`? This does not block the RFC; it
   should be answered before the shared strictness fixtures merge.
7. **Bridge option to require a signature.** Out of scope here; listed
   because the limit in §13 is the reason to want it.

---

## 15. Relationship to Prior Work

- **RFC-0004** defined `trust.content_integrity.signing` with
  `method: jws`. The field and its value are unchanged; this RFC defines
  what the value denotes.
- **RFC-0018** activated signing and named EdDSA as mandatory. This RFC
  replaces its §4.2 description of the mechanism with the deployed
  format, withdraws the permission for other algorithms, adds T12 to its
  threat table, and replaces its §9 allowlist example. Tier semantics,
  scope pinning and the render contract are unchanged.
- **RFC-0019**: per-unit content hashes sit inside the signed manifest
  and are covered by whichever signature the manifest carries. No
  normative change.
- **RFC-0022**: the `expected_signer` pin now names an allowlist entry
  including its algorithm.

---

## Appendix A: Evidence

Run on 2026-12-08 against `0597920` with throwaway keys generated in a
scratch directory. The probes read the working tree and its build
outputs; nothing in the repository was modified.

- TypeScript bridge: `bridge/typescript/src/integrity.ts` bundled with
  the repository's esbuild; Node 24.14.1.
- CLI: the built `cli/dist/render.js` (`renderManifest`), same Node.
- Python: `bridge/python/kcp_mcp/integrity.py` loaded directly;
  `cryptography` 46.0.5, PyYAML 6.0.3.
- Java: `bridge/java/target/classes` (built the same day from unchanged
  source), driven by a small class in the same package; SnakeYAML 2.7,
  JDK 24.0.2.

"refused" means tier `failed` (bridges) or no render output (CLI).

### A.1 The envelope is not a JWS

| # | `.sig` content | TS bridge | CLI | Python | Java |
|---|----------------|-----------|-----|--------|------|
| R0 | Envelope as written by `kcp sign`, key allowlisted (control) | trusted | trusted | trusted | trusted |
| R1 | Genuine detached EdDSA JWS, compact serialization | refused | refused | refused | refused |
| R2 | Same JWS, flattened JSON serialization | refused | refused | refused | refused |
| R3 | Same JWS, general JSON serialization | refused | refused | refused | refused |

### A.2 Parsing

| # | `.sig` content (valid Ed25519 signature unless noted) | TS bridge | CLI | Python | Java |
|---|--------------------------------------------------------|-----------|-----|--------|------|
| R4 | JSON `null` | uncaught `TypeError` | uncaught `TypeError` | refused | refused |
| R5 | JSON `[]`; empty file; second JSON value after the first | refused | refused | refused | refused |
| R6 | `signature` twice, the last one valid | trusted | trusted | trusted | trusted |
| R7 | `signature` twice, the last one invalid | refused | refused | refused | refused |
| R8 | `algorithm` twice: `"none"`, then `"EdDSA"` | trusted | trusted | trusted | trusted |
| R9 | No `key_id`; allowlist entry without `key_id`, same key | trusted | trusted | trusted | known |
| R10 | `algorithm` is `eddsa`, `null`, a number, or an array | refused | refused | refused | refused |
| R11 | Two non-alphabet characters appended to the base64 `signature` | trusted | trusted | trusted | refused |
| R12 | UTF-8 byte order mark before the JSON | refused | refused | trusted | trusted |
| R13 | Newline inside the base64 `signature` | trusted | trusted | trusted | refused |
| R14 | URL-safe, unpadded base64 `signature` | trusted | trusted | refused | refused |
| R15 | Raw base64 signature only (the raw-base64 profile) | refused | refused | refused | refused |
| R16 | Unknown extra top-level member with a nested value | trusted | trusted | trusted | trusted |
| R17 | `additional_signatures` with one entry whose signature is garbage | trusted | trusted | trusted | trusted |
| R18 | Same members in YAML syntax | refused | refused | trusted | trusted |

R13, R14 and R18 repeat findings of the design review and agree with it.
R4, R6–R9, R11 and R12 are new in this draft.

### A.3 Existing files under the strict rules

A script applying §3.3 and the `EdDSA` row of §4.3 to every committed
`.sig` file:

| File | Result |
|------|--------|
| `knowledge.yaml.sig` | passes |
| `tests/interop/knowledge-signed.yaml.sig` | passes |
| `conformance/fixtures/serving/clean-signed/knowledge.yaml.sig` | passes |
| `conformance/fixtures/serving/manifest-signature-tampered/knowledge.yaml.sig` | passes (well formed; its signature does not verify, as the fixture intends) |
| `conformance/fixtures/serving/wrong-algorithm-signature/knowledge.yaml.sig` | rejected on key encoding (91 bytes, not 44), as the fixture intends |

The three committed allowlist files (`tests/interop/trusted-keys.yaml` and
two under `conformance/fixtures/serving/`) have no `algorithm` member and
are read as `EdDSA` entries.

### A.4 Not checked

- The Python defect for a key with an unknown OID on `cryptography` 47
  and later (reported by the design review; the installed version here
  is 46.0.5).
- Verifiers outside this repository, and the organisation's signing
  workflow.
- Node 20 and 22; only Node 24.14.1 was used.
- The composition `expected_signer` call site was read, not run.
- Ed25519 edge-case vectors.

## Appendix B: Numbering Relative to the Design Review

The design review of 2026-12-08 (not part of this repository) described
the end state after this RFC and a later one that registers a second
algorithm, and numbered clauses for both together.

| Design review | This RFC | Note |
|---------------|----------|------|
| T12 algorithm confusion | T12 | Same. |
| T13, T14 | — | Left to the later RFC. |
| C23 envelope and registry | C23 | Same. |
| C24 composite verification | — | Left to the later RFC, which numbers it. |
| C25, allowlist-binding part | C24 | Renumbered. |
| C25, pinning part | — | Left to the later RFC. |
| C26 additional signatures | C25 | Renumbered. |

---

## Review Log

Two adversarial reviews ran against this draft on 2026-12-08, at commit
`0597920`: a style/internal-consistency pass against RFC-0018, RFC-0019,
RFC-0022, RFC-0004 and the house convention set by RFC-0019/0020/0022/0024,
and a correctness pass against the real code and fixtures. Both verdicts
were "revise, not reject" — no finding disputed the design. Resolutions:

- **RFC-0004 self-contradiction (style, major).** The "Amends" edit at
  RFC-0004's Promotion History line was unmarked against the field table
  (`content_integrity` sub-fields) and the example YAML, both of which
  still read as if `jws` were RFC 7515. Fixed: both passages now carry
  their own revision note pointing at this RFC, matching the marker
  already used on the Promotion History line.
- **RFC-0018 self-contradiction (style, major).** §12 "Relationship to
  Prior Work" still called EdDSA "the mandatory-to-implement JWS
  algorithm," in the present tense, immediately after the revised §4.2
  withdrew the JWS framing for the envelope. Fixed: §12's RFC-0004 bullet
  now matches §4.2 — EdDSA is the mandatory algorithm *for the envelope*,
  which borrows the JOSE name but is not an RFC 7515 serialization.
  (Appendix A "Changes from draft-01" was checked and left alone: it is
  explicitly a historical changelog of draft-01, not a present-tense
  claim, so it is not a contradiction.)
- **Frontmatter overclaims the RFC-0018 diff (style, minor).** The
  "Amends" line listed "§10 conformance adds C23–C25" against RFC-0018,
  but the actual diff never touches RFC-0018 §10, and §12.1's own
  application table already omitted it. Fixed: dropped that clause from
  the RFC-0018 parenthetical and added a sentence clarifying that
  C23–C25 are this RFC's own new clauses (§10), which land in SPEC.md
  §16.5 at promotion (§12.2) rather than amending RFC-0018.
- **RFC-0018 status line stale "(T1–T8)" (style, nit).** Fixed in the
  same pass that already touches §2 for the first time since v0.17:
  now reads "(T1–T12, see §2)".
- **§7's "file format version stays `1`" overstated continuity
  (correctness, nit).** No real allowlist file in the repo
  (`tests/interop/trusted-keys.yaml`, the two `conformance/fixtures/
  serving/` fixtures) has ever carried a `version` field, confirmed by
  rereading all three; none was dropped by this change. Fixed: §7 now
  discloses that `version` is as undeployed as `algorithm` and `method`
  already were disclosed to be, instead of implying it's a respected
  part of the live format.
- **`sign.ts` comment vs. `CHANGELOG.md` discrepancy (correctness,
  nit).** `cli/src/sign.ts`'s header comment says the repo's own
  `sign-manifests.yml` workflow still writes the raw-base64 profile;
  `CHANGELOG.md`'s "Dogfooding" entry (closing #78) says that workflow
  was changed to run `kcp sign --update-hashes`, emitting the JSON
  envelope instead. Confirmed by rereading both files: the code comment
  is stale, pre-dates this RFC, and isn't fixed by it (out of scope —
  it's a one-line code comment, not RFC text). Fixed by disclosure: §3.5
  now flags the discrepancy so a reader tracing the "raw-base64" claim to
  `sign.ts` doesn't mistake it for a current state of the workflow.
- **The eight scope/sequencing items the correctness review explicitly
  declined to adjudicate** (conformance renumbering, amending RFC-0018/
  19/22/4 ahead of SPEC.md, the T9–T12 table, dropping Track B, the
  "detached JWS" wording fix, absent-`key_id` being malformed, keeping
  `quantum_safe` in the schema, leaving `conformance/README.md` to PR
  G2) are unchanged — that reviewer scoped them to the author, not to
  correctness-against-code, and the style review's own open question
  (direct-edit-vs-fold-into-RFC-0032 mechanic) was resolved by completing
  the direct-edit mechanic above rather than reverting it, since §12.1
  already discloses the deviation and offers the revert path if it's
  later preferred.

Everything else both reviews checked — the four amendment hunks applying
cleanly, the T9/T10/T11 table wording, the §12.1 section-number claims,
the RFC number/target-version/conformance-number availability, the
four-verifier comparison table, the uncaught-exception and Java
null-guard findings, the allowlist-binding degradation analysis — was
confirmed correct and required no change.

---

*Drafted by ExoCortex from the 2026-12-08 design review, revised after
two adversarial reviews on 2026-12-08 (see Review Log above).*
