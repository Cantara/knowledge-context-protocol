# Knowledge Context Protocol (KCP) Specification

**Version:** 0.34
**Status:** Draft
**Date:** 2026-07-24
**Repository:** github.com/cantara/knowledge-context-protocol

---

## Abstract

The Knowledge Context Protocol (KCP) defines a file format for structured knowledge manifests.
A KCP manifest (`knowledge.yaml`) describes the knowledge units in a project — their intent,
dependencies, freshness, and audience — in a way that AI agents can navigate without loading
everything at once.

KCP is a format specification, not a runtime protocol. It requires no server, no database, and
no running process. A static site or a git repository can be fully KCP-compliant.

---

## Status of This Document

This is a draft specification. The format is intentionally minimal and subject to revision based
on implementation feedback. Implementations SHOULD declare which version of this specification
they conform to using the `kcp_version` field.

---

## Conformance Language

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT",
"RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in
[RFC 2119](https://www.rfc-editor.org/rfc/rfc2119).

---

## 1. File Discovery

### 1.1 Canonical Location

The canonical KCP manifest file is named `knowledge.yaml` and SHOULD be placed at the root of
the project or documentation site — the same level as `README.md`, `llms.txt`, or equivalent
root files.

### 1.2 Alternative Location via llms.txt

If the manifest is not at the root, its location MAY be declared in `llms.txt` using a
`knowledge:` metadata line:

```
> knowledge: /docs/knowledge.yaml
```

This line MUST appear in the header section of `llms.txt` (before the first `##` section
heading). The value is a path relative to the site or repository root, beginning with `/`.

Parsers encountering a `knowledge:` declaration in `llms.txt` SHOULD use that path instead of
the default root location.

### 1.3 Multiple Manifests

A project MAY contain multiple manifests (e.g. one per subdirectory). Each manifest is
independent and MUST NOT reference units from other manifests by path. Cross-manifest
federation is supported via the `manifests` block — see §3.6.

### 1.4 Discovery via `/.well-known/kcp.json`

An origin server MAY expose a well-known discovery document at `/.well-known/kcp.json`
as defined by [RFC 8615](https://datatracker.ietf.org/doc/html/rfc8615). This enables
agents and crawlers to locate KCP manifests on any HTTP origin without prior knowledge
of the manifest path.

A GET request to `/.well-known/kcp.json` SHOULD return a JSON document with
`Content-Type: application/json`. The document MUST include:

| Field | Type | Description |
|-------|------|-------------|
| `kcp_version` | string | The KCP specification version this manifest conforms to. |
| `manifest` | string | Absolute URL or root-relative path to the `knowledge.yaml` manifest. |

The document MAY include:

| Field | Type | Description |
|-------|------|-------------|
| `title` | string | Human-readable name of the project or knowledge base. |
| `description` | string | Brief summary of the knowledge available. |
| `spec` | string | URL of the KCP specification document. |
| `network` | object | Network topology hint. Fields: `role` (`hub`\|`leaf`\|`standalone`), `entry_point`, `registry_label`. See §3.7. |

Example:

```json
{
  "kcp_version": "0.20",
  "manifest": "/knowledge.yaml",
  "title": "My Project Knowledge Base",
  "description": "Architecture decisions, API reference, and onboarding guides.",
  "spec": "https://github.com/Cantara/knowledge-context-protocol"
}
```

Agents encountering `/.well-known/kcp.json` SHOULD fetch the `manifest` URL to retrieve
the full KCP manifest. Agents that successfully retrieve a manifest via this mechanism
MUST NOT require the manifest to also be present at the repository root.

This discovery path complements §1.1 (root placement) and §1.2 (llms.txt declaration).
An origin MAY support all three; agents SHOULD prefer `/.well-known/kcp.json` when
performing HTTP-based discovery on a live site.

### 1.5 Distribution via Catalog

A `catalog.yaml` file MAY be used to declare, version, and distribute collections of KCP
manifests as static artifacts — independently of any running service. The catalog format
is defined in the companion specification: [CATALOG-SPEC.md](./CATALOG-SPEC.md).

A catalog entry's `source` field references a `knowledge.yaml` file. Every manifest
referenced by a catalog entry MUST conform to this specification.

Implementations that support catalog-based distribution SHOULD resolve catalog entries
before federation (§3.6): **distribution is the write path; federation is the read path.**
A manifest installed via a catalog MAY also declare `manifests[]` federation links — the
two mechanisms compose without conflict.

Well-known catalog locations, in order of preference:

1. `.kcp/catalog.yaml` — project-local, co-located with source code
2. `~/.kcp/catalog.yaml` — user-global, for practitioner rigs and tooling
3. Any path passed explicitly via tooling configuration

---

## 2. File Format

KCP manifests MUST be valid YAML 1.2. The file MUST be UTF-8 encoded without a BOM.

### 2.1 Scalar resolution

YAML 1.2 is not a cosmetic requirement, and the boolean case is where it bites. This
section clarifies behaviour the JSON schema has always required; it does not change what
a conformant manifest may say, so `kcp_version` is unaffected.

Under the **YAML 1.2 core schema**, only `true` / `True` / `TRUE` / `false` / `False` /
`FALSE` resolve to booleans. The YAML **1.1** words `yes`, `no`, `on`, `off` are plain
**strings**. Since every boolean field in this specification is typed `boolean` in the
JSON schema, a manifest writing `deprecated: yes` declares a string where a boolean
belongs — a schema violation, not a shorthand.

- A parser MUST resolve booleans per the YAML 1.2 core schema.
- A parser MUST treat a non-boolean value in a boolean field as **undeclared**, so the
  unit falls back to that field's documented default. It MUST NOT coerce it.

**This is a loader-level requirement, not a coercion-level one**, and implementers should
expect to act on it. PyYAML and SnakeYAML both implement YAML 1.1 and resolve `yes` to a
boolean *before any consuming code runs* — at which point it is indistinguishable from a
manifest that wrote `true`. Both can be corrected by narrowing their implicit boolean
resolver to the 1.2 core pattern; neither requires a different library.

> **Authors:** write `true` and `false`. A `yes` will not be rejected loudly — it reads as
> a field you did not write, and takes that field's default. The parse layer has no
> diagnostics channel through which to tell you (RFC-0028, OQ4).

Parsers MUST silently ignore fields they do not recognise. This ensures forward compatibility:
a manifest valid for a future version of the spec remains parseable by implementations of this
version.

---

## 3. Root Manifest Structure

```yaml
kcp_version: "0.20"         # RECOMMENDED
project: <string>            # REQUIRED
version: <semver string>     # RECOMMENDED
updated: "<ISO date>"        # RECOMMENDED; quote the value (see §4.1.1)
not_for: <list>              # OPTIONAL; advisory manifest-wide scope boundary (see §3.10)
language: <BCP 47 tag>       # OPTIONAL; default language for all units (see §4.4c)
license: <string or object>  # OPTIONAL; default license for all units (see §4.6a)
indexing: <string or object>  # OPTIONAL; default indexing permissions (see §4.6c)
hints: <object>              # OPTIONAL; manifest-level aggregate hints (see §4.10)
trust: <object>              # OPTIONAL; publisher provenance and audit requirements (see §3.2)
auth: <object>               # OPTIONAL; authentication methods for this knowledge source (see §3.3)
delegation: <object>         # OPTIONAL; delegation chain constraints for multi-agent access (see §3.4)
compliance: <object>         # OPTIONAL; compliance classification and processing restrictions (see §3.5)
payment: <object>            # OPTIONAL; default monetisation tier for all units (see §4.14)
manifests: <list>            # OPTIONAL; federation declarations (see §3.6)
external_relationships: <list>  # OPTIONAL; cross-manifest relationship declarations (see §3.6)
visibility: <object>         # OPTIONAL; manifest-wide visibility default for all units (see §3.8)
authority: <object>          # OPTIONAL; manifest-wide authority default for all units (see §3.8)
discovery: <object>          # OPTIONAL; manifest-wide discovery defaults for all units (see §3.9)
temporal: <object>           # OPTIONAL; default temporal validity window for all units (see §4.22)
composition: <object>        # OPTIONAL; composed includes, overrides, and excludes (see §3.11)

units:                       # REQUIRED; list of knowledge units
  - ...

relationships:               # OPTIONAL; list of cross-unit relationship declarations
  - ...
```

### 3.1 Root Fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `kcp_version` | RECOMMENDED | string | Version of this specification. MUST be `"0.20"` for conformance with this document. |
| `project` | REQUIRED | string | Human-readable name of the project or documentation site. |
| `version` | RECOMMENDED | string | Semver version of this manifest. Increment when units are added or removed. |
| `updated` | RECOMMENDED | string | ISO 8601 date (`YYYY-MM-DD`) when this manifest was last modified. |
| `language` | OPTIONAL | string | BCP 47 language tag as default for all units. See §4.4c. |
| `license` | OPTIONAL | string or object | Default license for all units. See §4.6a. |
| `indexing` | OPTIONAL | string or object | Default indexing permissions for all units. See §4.6c. |
| `hints` | OPTIONAL | object | Manifest-level aggregate context hints. See §4.10. |
| `trust` | OPTIONAL | object | Publisher provenance and audit requirements for this manifest. See §3.2. |
| `auth` | OPTIONAL | object | Authentication methods for this knowledge source. See §3.3. |
| `delegation` | OPTIONAL | object | Delegation chain constraints for multi-agent access. See §3.4. |
| `compliance` | OPTIONAL | object | Compliance classification, data residency, and processing restrictions. See §3.5. |
| `payment` | OPTIONAL | object | Monetisation model for all units: `default_tier`, accepted `methods[]`, `billing_contact`. See §4.14. |
| `manifests` | OPTIONAL | list | Federation declarations — sub-manifests this manifest has a relationship with. See §3.6. |
| `external_relationships` | OPTIONAL | list | Cross-manifest relationship declarations. See §3.6. |
| `freshness_policy` | OPTIONAL | object | Default staleness policy for all units. Unit-level declarations override. See §3.7. |
| `visibility` | OPTIONAL | object | Manifest-wide visibility default. Units without their own `visibility` block inherit this. See §3.8. |
| `authority` | OPTIONAL | object | Manifest-wide authority default. Units without their own `authority` block inherit this. See §3.8. |
| `discovery` | OPTIONAL | object | Manifest-wide discovery defaults. Units inherit fields not declared at unit level. See §3.9. |
| `not_for` | OPTIONAL | list | Advisory manifest-wide scope boundary — contexts this manifest does NOT cover. Used for federation decisions. See §3.10. |
| `temporal` | OPTIONAL | object | Default temporal validity window applied to all units that do not declare their own `temporal` block. Field-level override at unit level. See §4.22. |
| `composition` | OPTIONAL | object | Declares how this manifest is assembled from other manifests via includes, overrides, and excludes. See §3.11. |
| `serving` | OPTIONAL | object | Signed declaration of the manifest's authoritative retrieval URLs and authorized MCP endpoints. See §3.12 (v0.26). |
| `units` | REQUIRED | list | Ordered list of knowledge unit declarations. MUST contain at least one unit. |
| `relationships` | OPTIONAL | list | Explicit cross-unit relationship declarations. See §5. |

### 3.2 `trust`

The root-level `trust` block declares the provenance of this manifest — who published it and
how to contact them — and what audit behaviour is expected from agents that access it. It is
advisory metadata: it carries no cryptographic weight unless combined with external signing
infrastructure (see §14.1).

```yaml
trust:
  provenance:
    publisher: "Acme Corp"
    publisher_url: "https://acme.com"
    contact: "knowledge-team@acme.com"
  audit:
    agent_must_log: true
    require_trace_context: true
```

#### `trust.provenance` sub-fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `publisher` | OPTIONAL | string | Human-readable name of the publishing organisation or individual. |
| `publisher_url` | OPTIONAL | string | URL of the publisher's web presence. MUST use HTTPS if present. |
| `contact` | OPTIONAL | string | Email address or URL for questions about this manifest's content. |
| `publisher_did` | OPTIONAL | string | A [W3C Decentralized Identifier](https://www.w3.org/TR/did-core/) for the publisher (e.g. `did:web:acme.com`). Complements `publisher`/`publisher_url` with a cryptographically resolvable identity. Advisory — KCP declares it; agents that resolve DIDs verify it (v0.23). |

#### `trust.audit` sub-fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `agent_must_log` | OPTIONAL | boolean | Advisory: agents SHOULD record access to this manifest's units in their own audit trail. Default: `false`. |
| `require_trace_context` | OPTIONAL | boolean | If `true`: agents MUST include [W3C Trace Context](https://www.w3.org/TR/trace-context/) headers (`traceparent`, `tracestate`) when fetching content via HTTP, so the full access chain can be reconstructed. Compatible with [OpenTelemetry](https://opentelemetry.io/). Default: `false`. |
| `provides_access_receipts` | OPTIONAL | boolean | If `true`: the knowledge source issues a verifiable receipt for each access, so an auditor can later confirm which agent accessed which unit and when. Declares a capability of the source, not a requirement on the agent (v0.23). Default: `false`. |
| `receipt_format` | OPTIONAL | string | Identifies the receipt format when `provides_access_receipts` is `true` — e.g. `jws`, `vc` (W3C Verifiable Credential), or a URL to a format spec. Advisory (v0.23). |

**`require_trace_context` and local file access:** KCP manifests are frequently consumed from
local file systems or git repositories where no HTTP request occurs. When content is accessed
locally rather than via HTTP, the `traceparent`/`tracestate` header semantics do not apply.
In this case, agents SHOULD generate a `traceparent` value conforming to the W3C Trace Context
specification and record it alongside the access event in their own audit trail. The intent
is the same — a reconstructable trace of which agent accessed which unit and when — regardless
of whether the access occurred over HTTP or via the local file system.

#### `trust.content_integrity` sub-fields (v0.16)

Activated in v0.16 from [RFC-0004](./RFC-0004-Trust-and-Compliance.md) to support the trusted
render pipeline (§16). Declares that the manifest is cryptographically signed and how to
verify it.

```yaml
trust:
  content_integrity:
    manifest_hash:
      algorithm: sha256
      value: "9f2c…"
    signing:
      enabled: true
      method: jws                   # jws | http_signature (RFC 9421) — "jws" denotes the detached
                                     # signature envelope of §16.2a, not an RFC 7515 serialization
      verification_url: "https://acme.com/.well-known/kcp-signing-key"
      key_id: "acme-org-2026"
```

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `manifest_hash.algorithm` | REQUIRED if `manifest_hash` present | string | `sha256`, `sha384`, or `sha512`. |
| `manifest_hash.value` | REQUIRED if `manifest_hash` present | string | Hex-encoded hash of the canonical manifest YAML. |
| `signing.enabled` | OPTIONAL | boolean | Whether content signing is active. Default: `false`. |
| `signing.method` | REQUIRED if enabled | string | `jws` (the detached signature envelope of §16.2a) or `http_signature` (RFC 9421). |
| `signing.verification_url` | RECOMMENDED if enabled | string | URL where the signing key or JWKS can be retrieved. |
| `signing.key_id` | OPTIONAL | string | Identifier for the specific key used. Consumers join this against their local allowlist (§16.2), joined together with the envelope's `algorithm` and `public_key`. |

**Signature profile:** the signature is carried in a detached signature
envelope, a JSON file at `<manifest>.sig`, over the exact bytes of the
manifest file (§16.2a). `method: jws` denotes this envelope; it is not
an RFC 7515 serialization. The envelope's `algorithm` MUST come from the
KCP Signature Algorithm Registry (§16.2a), which has two entries:
`EdDSA` (Ed25519), mandatory to implement for verifiers, and
`ML-DSA-65-Ed25519` (a hybrid post-quantum/classical composite, §16.2a),
optional for verifiers and quantum-safe (§16.2b). A verifier MUST
reject any algorithm it does not implement and MUST NOT infer the
algorithm from the key. The `http_signature` method provides
transport-level integrity for federation fetches but does not
participate in trust tiering (§16.2) — tiering is computed over the
manifest artifact, not the channel it arrived on.

A signature authenticates *who published* a manifest, never *that its content is safe*.
Tier semantics are defined in §16.2.

All sub-fields of `trust` are OPTIONAL. An empty `trust` block (no sub-fields) is valid and
SHOULD be silently accepted. Unknown sub-fields MUST be silently ignored.

#### `trust.agent_requirements` sub-fields (v0.22)

Promoted from [RFC-0004](./RFC-0004-Trust-and-Compliance.md). Where `content_integrity`
authenticates *who published* a manifest, `agent_requirements` declares what an agent must
prove about *itself* before the source serves its `access: restricted` units — the
consumer-identity counterpart to the producer-integrity block above.

**KCP declares these requirements; it does not perform authentication.** The verification
mechanism — an on-chain token check, a W3C Verifiable Credential, an OIDC-A claim, a SPIFFE
assertion — is outside KCP's scope. The agent runtime attests; the manifest only declares what
attestation is expected, so agents can plan before attempting access. A conforming renderer
never calls `attestation_url` (it stays deterministic and network-free, §16.5 C19).

```yaml
trust:
  agent_requirements:
    require_attestation: true
    # Satisfied by EITHER trusted_providers (identity-based) OR attestation_url
    # (credential-based) — either is sufficient.
    trusted_providers: ["internal-agents.acme.com"]
    attestation_url: "https://acme.com/v1/attest"
    attestation_jwks: "https://acme.com/.well-known/jwks.json"
    propagate_to_governed: false
```

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `require_attestation` | OPTIONAL | boolean | If `true`, agents MUST present attestation before accessing `access: restricted` units. Satisfied by `trusted_providers` OR `attestation_url` — either is sufficient. Default: `false`. |
| `trusted_providers` | OPTIONAL | list of strings | Trusted agent-provider domain names (identity-based). Matched against the OIDC-A `agent_provider` claim or equivalent. Agents not matching SHOULD be refused access to restricted units. |
| `attestation_url` | OPTIONAL | string | HTTPS endpoint that verifies agent credentials (credential-based). MUST use HTTPS. If present, `require_attestation` SHOULD be `true`. The verification mechanism is out of scope. |
| `attestation_jwks` | OPTIONAL | string | JWKS endpoint URL for verifying signed responses from `attestation_url`. If absent, agents MUST use the TLS certificate of `attestation_url` as the trust anchor. |
| `propagate_to_governed` | OPTIONAL | boolean | If `true`, a manifest that `governs` another (§3.6) declares that its governed manifests MUST satisfy at least these attestation requirements. Agents resolving a `governs` edge SHOULD enforce the governing manifest's requirements on the governed source, or surface a §7 warning when the governed manifest declares weaker requirements. Default: `false`. |

Attestation and payment ([RFC-0005](./RFC-0005-Payment-and-Rate-Limits.md)) are independent
axes that compose as **token-gated access**: an agent calls `attestation_url` first; on success
access is granted, on failure it falls through to `payment.methods`. Access-by-proof lives in
`trust`; access-by-transaction lives in `payment`.

### 3.3 `auth`

The root-level `auth` block describes how to authenticate to the knowledge source. It is
relevant when the manifest is served via a KCP-aware MCP server, an HTTP endpoint, or a
federated discovery registry. For manifests served from public git repositories or static
sites with no access control, the `auth` block MAY be omitted entirely.

```yaml
auth:
  methods:
    - type: oauth2
      issuer: "https://auth.example.com"
      scopes: ["read:knowledge"]

    - type: api_key
      header: "X-API-Key"
      registration_url: "https://example.com/register"

    - type: none
```

#### How agents use the `auth` block

1. Agent discovers a manifest and inspects units for `access` values (see §4.11).
2. Any unit with `access: authenticated` or `access: restricted` triggers credential
   acquisition.
3. Agent reads `auth.methods` to determine how to acquire credentials.
4. Agent selects the first method it supports and proceeds.
5. If no supported method exists, the agent SHOULD surface this to its operator rather than
   silently failing.

#### `auth.methods`

The `methods` list declares one or more authentication schemes supported by this knowledge
source, in preference order. Agents try methods in list order until one succeeds. This enables
graceful degradation across environments (e.g. prefer OAuth 2.1 but accept API key).

Each entry MUST have a `type` field. The following types are defined in this version of the
specification:

| Type | Description | Sub-fields |
|------|-------------|------------|
| `none` | No credentials required. | None. |
| `oauth2` | OAuth 2.1 authentication. | `issuer`, `scopes`, `registration_url` |
| `api_key` | API key passed in a named HTTP header. | `header`, `registration_url` |
| `bearer_token` | Opaque bearer token in the `Authorization` header (v0.22). | `registration_url` |
| `spiffe` | SPIFFE/SPIRE workload identity — the agent presents an SVID (v0.22). | `trust_domain` |
| `did` | Decentralized Identifier authentication (v0.22). | `supported_methods` (e.g. `did:web`, `did:key`) |
| `http_signature` | HTTP Message Signatures, [RFC 9421](https://datatracker.ietf.org/doc/html/rfc9421) — used by Visa TAP and Mastercard Agent Pay (v0.22). | `key_id`, `algorithm` |

The `bearer_token`, `spiffe`, `did`, and `http_signature` types are promoted from
[RFC-0002](./RFC-0002-Auth-and-Delegation.md) in v0.22. Parsers MUST parse and expose them.
`type` values beyond those in the table above MUST still be silently ignored, preserving
forward compatibility for auth types defined in future versions.

##### `type: none`

Declares that the knowledge source accepts unauthenticated access. When `none` appears in a
list alongside other methods, it serves as a fallback — agents that cannot satisfy any other
method may access content without credentials.

**Interaction with `access`:** Units with `access: public` are implicitly accessible via
`type: none`. Units with `access: authenticated` or `access: restricted` require a
non-`none` method; the presence of `type: none` in the methods list does not satisfy their
access requirement. In practice, manifests with mixed access levels (some public, some
restricted) will typically list `type: none` as the last method to signal that the public
units are freely accessible.

##### `type: oauth2`

Declares that the knowledge source supports [OAuth 2.1](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-12)
authentication. This is the baseline auth mechanism — consistent with
[MCP's authorization specification](https://modelcontextprotocol.io/specification/draft/basic/authorization),
which also requires OAuth 2.1.

| Sub-field | Required | Description |
|-----------|----------|-------------|
| `issuer` | REQUIRED | OAuth 2.1 issuer URL. Agents can discover endpoints via `{issuer}/.well-known/oauth-authorization-server` ([RFC 8414](https://datatracker.ietf.org/doc/html/rfc8414)). MUST use HTTPS. |
| `scopes` | OPTIONAL | List of OAuth scopes to request. |
| `registration_url` | OPTIONAL | URL where agents or operators can register for credentials. |

##### `type: api_key`

Declares that the knowledge source accepts an API key passed in a named HTTP header. This is
a simpler alternative to OAuth for knowledge sources that do not require delegated
authorization.

| Sub-field | Required | Description |
|-----------|----------|-------------|
| `header` | REQUIRED | Name of the HTTP header that carries the API key (e.g. `"X-API-Key"`, `"Authorization"`). |
| `registration_url` | OPTIONAL | URL where agents or operators can register for an API key. |

##### `type: bearer_token` (v0.22)

Declares that the source accepts an opaque bearer token in the `Authorization: Bearer <token>`
header. Unlike `oauth2`, no issuer/discovery flow is implied — the token is obtained
out-of-band.

| Sub-field | Required | Description |
|-----------|----------|-------------|
| `registration_url` | OPTIONAL | URL where agents or operators can obtain a token. |

##### `type: spiffe` (v0.22)

Declares that the source authenticates agents by [SPIFFE](https://spiffe.io/) workload
identity — the agent presents an SVID (X.509 or JWT) proving membership in a trust domain.
Suited to non-human / agentic workloads.

| Sub-field | Required | Description |
|-----------|----------|-------------|
| `trust_domain` | REQUIRED | The SPIFFE trust domain the source accepts (e.g. `"acme.internal"`). |

##### `type: did` (v0.22)

Declares that the source authenticates agents via a [Decentralized Identifier](https://www.w3.org/TR/did-core/).
The agent proves control of a DID; the source resolves it to verify.

| Sub-field | Required | Description |
|-----------|----------|-------------|
| `supported_methods` | OPTIONAL | List of accepted DID methods (e.g. `["did:web", "did:key"]`). Absent = any resolvable method. |

##### `type: http_signature` (v0.22)

Declares that the source authenticates requests with [HTTP Message Signatures (RFC 9421)](https://datatracker.ietf.org/doc/html/rfc9421) —
the emerging agent-payments authentication standard (Visa TAP, Mastercard Agent Pay). Note this
is the same mechanism `trust.content_integrity.signing.method: http_signature` names for
transport integrity (§3.2); here it authenticates the *consumer*.

| Sub-field | Required | Description |
|-----------|----------|-------------|
| `key_id` | RECOMMENDED | Identifier of the key the agent signs with, echoed in the signature's `keyid` parameter. |
| `algorithm` | OPTIONAL | Signature algorithm (e.g. `"ed25519"`, `"ecdsa-p256-sha256"`). |

#### `auth` block conformance

- `auth` is OPTIONAL. Omitting it means no authentication metadata is declared.
- Parsers MUST NOT reject a manifest because `auth` is absent, even if units declare
  `access: authenticated` or `access: restricted`.
- When `auth` is present but no method in `auth.methods` is recognised by the parser, the
  parser SHOULD emit a warning and MUST NOT reject the manifest.
- Unknown sub-fields within any method entry MUST be silently ignored.

---

### 3.4 `delegation`

The root-level `delegation` block declares constraints on how knowledge units in this manifest
may be accessed through agent delegation chains. Multi-agent systems commonly involve a human
authorising an orchestrator, which delegates to sub-agents, which may further delegate. This
block limits how far that chain may extend and what conditions it must satisfy.

```yaml
delegation:
  max_depth: 3                         # OPTIONAL; maximum hops from resource owner to accessing agent
  require_capability_attenuation: true # OPTIONAL; each hop MUST narrow permissions, not expand them
  require_delegation_proof: false      # OPTIONAL; agent MUST present a verifiable chain
  audit_chain: true                    # OPTIONAL; W3C Trace Context required on all access requests
  human_in_the_loop:                   # OPTIONAL; root-level human approval default
    required: false
    approval_mechanism: oauth_consent  # uma | oauth_consent | custom
    docs_url: "https://..."            # required when approval_mechanism is "custom"
```

#### `delegation` field reference

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `max_depth` | OPTIONAL | integer | Maximum delegation chain depth. **The resource owner operates at depth 0.** The first agent to which access is delegated operates at depth 1. `max_depth: 0` means no delegation is permitted — only the resource owner may access the unit directly. Omit for no constraint. |
| `require_capability_attenuation` | OPTIONAL | boolean | If `true`, each hop in the delegation chain MUST present narrower permissions than the delegating agent held. Agents SHOULD reject delegation tokens that grant equal or greater scope than the parent token. |
| `require_delegation_proof` | OPTIONAL | boolean | If `true`, an accessing agent MUST present a verifiable delegation chain (a proof back to the resource owner) rather than merely asserting a depth. Parsers expose the field; verification of the proof is the agent runtime's responsibility. Default: `false`. |
| `audit_chain` | OPTIONAL | boolean | If `true`, agents MUST include W3C Trace Context `traceparent`/`tracestate` headers on all access requests, enabling full delegation chain reconstruction from access logs. Compatible with OpenTelemetry. |
| `human_in_the_loop` | OPTIONAL | object | Root-level human approval requirement. May be overridden at unit level. |

#### `delegation.human_in_the_loop` sub-fields

| Sub-field | Required | Description |
|-----------|----------|-------------|
| `required` | OPTIONAL | If `true`, a human MUST approve agent access before the unit may be loaded. Default: `false`. |
| `approval_mechanism` | OPTIONAL | How human approval is obtained: `oauth_consent` (OAuth 2.1 authorization code flow with user present), `uma` (UMA 2.0 asynchronous resource owner policy), or `custom` (described at `docs_url`). |
| `docs_url` | OPTIONAL | URL describing the approval flow. REQUIRED when `approval_mechanism` is `custom`. |

#### Per-unit `auth` overrides (v0.23)

Individual units MAY declare an `auth` block (§3.3, same shape) that overrides the root-level
`auth.methods` for that unit alone. This supports multi-tenant knowledge sources where different
units authenticate against different providers. When a unit declares `auth`, agents use the
unit's methods for that unit and the root methods elsewhere; a unit with no `auth` block inherits
the root block. Per-unit `auth` is a declaration — KCP does not perform authentication.

```yaml
units:
  - id: partner-data
    path: data/partner.md
    access: restricted
    auth:                       # overrides root auth.methods for this unit only
      methods:
        - type: oauth2
          issuer: "https://partner.example.com"
          scopes: ["read:shared"]
```

#### Per-unit `delegation` overrides

Individual units MAY declare a `delegation` block to tighten constraints beyond the root
defaults. A per-unit `delegation` block MUST NOT relax root constraints (e.g. `max_depth` at
unit level MUST NOT exceed `max_depth` at root level).

```yaml
units:
  - id: patient-records
    path: data/patients.md
    access: restricted
    auth_scope: clinical-staff
    delegation:
      max_depth: 1
      human_in_the_loop:
        required: true
        approval_mechanism: oauth_consent
```

#### Security properties

| Attack class | Mitigation |
|--------------|-----------|
| Agent session smuggling | `max_depth` limits the delegation chain length |
| Cross-agent privilege escalation | `require_capability_attenuation` |
| Unauthorised autonomous access | `human_in_the_loop.required: true` |
| Audit evasion | `audit_chain` + W3C Trace Context |

#### Known limitations (v0.7)

**Capability attenuation is declarative.** `require_capability_attenuation: true` declares
that scope narrowing MUST occur but does not define a scope comparison function. Implementations
SHOULD treat OAuth scope strings as a hierarchy where a more specific scope (e.g.
`read:case:external-summary`) is a narrowing of its prefix (e.g. `read:case`). A formal scope
comparison specification is planned for a future version.

**Delegation chain integrity requires signed tokens.** Without signed lineage tokens, a
misconfigured or malicious agent may claim any delegation depth. A `require_delegation_proof`
field (reserved for future use) is specified in RFC-0002 for implementations that issue signed
delegation credentials; the token format and normative field definition are deferred to v0.9+.

#### `delegation` block conformance

- `delegation` is OPTIONAL at both root and unit level.
- Parsers MUST NOT reject a manifest because `delegation` is absent.
- Parsers MUST silently ignore unrecognised sub-fields.
- When a per-unit `max_depth` is present, it MUST be ≤ the root `max_depth` if a root value is set.
- `kcp_version: "0.7"` manifests MUST NOT fail validation if `delegation` is present; parsers
  that do not recognise `delegation` MUST silently ignore it.

---

### 3.5 `compliance`

The root-level `compliance` block declares the regulatory context, data residency requirements,
sensitivity classification, and processing restrictions that apply to this manifest. It is
advisory metadata: compliance enforcement depends on the consuming agent and its runtime
environment.

Agents that cannot satisfy the compliance requirements declared for a unit SHOULD NOT access
that unit and SHOULD surface the constraint to their operator.

```yaml
compliance:
  data_residency: [EEA]        # permitted geographic regions (ISO 3166-1 alpha-2 or region identifiers)
  regulations: [GDPR, NIS2]   # applicable regulations (see regulation vocabulary)
  sensitivity: internal        # public | internal | confidential | restricted
  restrictions:                # processing restrictions (see restriction vocabulary)
    - no-external-llm
    - audit-required
```

#### `compliance` field reference

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `data_residency` | OPTIONAL | list | Permitted geographic regions for data storage and processing. ISO 3166-1 alpha-2 codes or region identifiers (e.g. `EEA`, `US`, `CH`). See region vocabulary. |
| `regulations` | OPTIONAL | list | Named regulations that apply to this knowledge. Unknown values MUST be silently ignored. |
| `sensitivity` | OPTIONAL | string | Information sensitivity level. Overrides `sensitivity` declared at the unit level (§4.11) when used in a root compliance block; at unit level they are equivalent. |
| `restrictions` | OPTIONAL | list | Processing restrictions. Unknown values MUST be silently ignored. |

#### Sensitivity levels

Aligned with ISO 27001 and common national information classification frameworks:

| Value | Meaning |
|-------|---------|
| `public` | No restrictions. Freely shareable. |
| `internal` | For internal use only. Not for external parties without authorisation. |
| `confidential` | Restricted within the organisation. Need-to-know basis. |
| `restricted` | Highest sensitivity. Strict access controls required. |

#### Regulation vocabulary

Implementations SHOULD recognise the following named values:

| Value | Regulation |
|-------|-----------|
| `GDPR` | EU General Data Protection Regulation |
| `ePrivacy` | EU ePrivacy Directive / Regulation |
| `NIS2` | EU Network and Information Security Directive 2 |
| `HIPAA` | US Health Insurance Portability and Accountability Act |
| `HITECH` | US Health Information Technology for Economic and Clinical Health Act |
| `CCPA` | California Consumer Privacy Act |
| `MiFID2` | EU Markets in Financial Instruments Directive II |
| `DORA` | EU Digital Operational Resilience Act (financial sector) |
| `AML5D` | EU 5th Anti-Money Laundering Directive |
| `FATF` | Financial Action Task Force recommendations |
| `ITAR` | US International Traffic in Arms Regulations |
| `eIDAS` | EU Electronic Identification, Authentication and Trust Services |

Unknown values MUST be silently ignored.

#### Restriction vocabulary

| Value | Meaning |
|-------|---------|
| `no-external-llm` | Knowledge MUST NOT be sent to an externally-hosted language model. |
| `no-logging` | Knowledge MUST NOT be written to persistent logs. |
| `no-cross-border` | Knowledge MUST NOT leave the declared `data_residency` regions. |
| `no-ai-training` | Knowledge MUST NOT be used to train or fine-tune AI models. |
| `audit-required` | All access MUST be logged with sufficient detail for compliance audit. |
| `human-approval-required` | A human MUST approve access before the unit is loaded. Connects to `delegation.human_in_the_loop`. |

Unknown values MUST be silently ignored.

#### Per-unit `compliance` overrides

Units MAY declare their own `compliance` block to tighten or loosen the root defaults for that
unit specifically:

```yaml
units:
  - id: customer-data
    path: data/customers.md
    compliance:
      data_residency: [EEA]
      regulations: [GDPR, ePrivacy]
      sensitivity: confidential
      restrictions:
        - no-external-llm
        - audit-required

  - id: public-overview
    path: README.md
    compliance:
      sensitivity: public     # override: less restrictive than root default
```

#### Known limitations (v0.7)

**Restriction enforcement is application-defined.** The restriction vocabulary declares intent.
There is no standard technical mechanism to verify that a `no-ai-training` restriction has been
honoured by the consuming agent. Agents SHOULD treat restrictions as contractual commitments
and record them in audit logs as evidence of acknowledged obligation.

**Data residency evaluation requires runtime context.** A parser cannot determine the
geographic location of the consuming agent at parse time. Agents SHOULD evaluate
`data_residency` against their deployment context and decline to access units they cannot
process in compliance.

#### `compliance` block conformance

- `compliance` is OPTIONAL at both root and unit level.
- Parsers MUST NOT reject a manifest because `compliance` is absent.
- Parsers MUST silently ignore unrecognised sub-fields and unknown list values.
- Per-unit `compliance` values override root `compliance` for that unit only.
- `kcp_version: "0.7"` manifests MUST NOT fail validation if `compliance` is present; parsers
  that do not recognise `compliance` MUST silently ignore it.

### 3.6 Federation

The optional `manifests` block declares external KCP manifests that this manifest has
a relationship with. This enables cross-manifest dependency tracking and federated
knowledge graphs.

#### `manifests` block

```yaml
manifests:
  - id: platform
    url: "https://platform-team.example.com/knowledge.yaml"
    label: "Platform Engineering"
    relationship: foundation
    update_frequency: weekly
    local_mirror: "./mirrors/platform-knowledge.yaml"
```

#### `manifests` entry fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `id` | REQUIRED | string | Local identifier. MUST match `^[a-z0-9.\-]+$`. MUST be unique within this manifest's `manifests` block. |
| `url` | REQUIRED | string | HTTPS URL of the remote `knowledge.yaml`. MUST use HTTPS. MUST NOT resolve to private address ranges (§14.3). |
| `label` | RECOMMENDED | string | Human-readable description. |
| `relationship` | RECOMMENDED | string | How this sub-manifest relates to the declaring manifest. See values below. |
| `auth` | OPTIONAL | object | Auth block (per §3.3) for fetching this specific manifest. Overrides root `auth` block for this fetch. |
| `update_frequency` | OPTIONAL | string | How often this remote manifest typically changes. Uses the §4.6b vocabulary: `daily`, `weekly`, `monthly`, `rarely`, `never`. Agents MAY use this for cache freshness decisions. |
| `local_mirror` | OPTIONAL | string | Relative path (forward slashes, relative to this manifest) to a local copy of the remote manifest. When present and the file exists, parsers MUST load from that path instead of fetching `url`. |
| `version_pin` | OPTIONAL | string | Semver version to pin this sub-manifest to. When present, validators SHOULD compare against the remote manifest's `version` field. See version pinning below. |
| `version_policy` | OPTIONAL | string | How to interpret `version_pin`. Values: `exact` (versions must be equal), `minimum` (remote version >= pin), `compatible` (same major version, default). Unknown values MUST be treated as `compatible`. |
| `temporal` | OPTIONAL | object | Source-level validity window. See `manifests[].temporal` below (v0.21). |
| `context` | OPTIONAL | array | Environment labels for which this sub-manifest reference is valid. See `manifests[].context` below (v0.24). |
| `agent_identity` | OPTIONAL | object | Pre-fetch credential-planning hint. See `manifests[].agent_identity` below (v0.24). |

#### `manifests[].relationship` values

| Value | Meaning |
|-------|---------|
| `child` | Sub-manifest depends on the declaring manifest's context. |
| `foundation` | Sub-manifest provides foundational knowledge the declaring manifest builds on. |
| `governs` | Sub-manifest contains authoritative policies that govern the declaring manifest. |
| `peer` | Sub-manifest is at the same level; the relationship is symmetric. |
| `archive` | Sub-manifest is historical. Agents MAY skip unless specifically requested. |

Unknown `relationship` values MUST be silently ignored.

#### `manifests[].temporal` (v0.21)

Promoted from [RFC-0021](./RFC-0021-Federation-Temporal.md). An OPTIONAL `temporal` block on a
`manifests[]` entry declares when the sub-manifest is relevant **as a knowledge source** —
distinct from unit-level `temporal` (§4.22), which declares when individual knowledge is valid
in the world. The hub author controls source relevance; the sub-manifest author controls unit
validity. The two compose as independent filter stages.

```yaml
manifests:
  - id: gdpr-corpus-2018
    url: "https://legal.example.com/gdpr-2018/knowledge.yaml"
    relationship: governs
    temporal:
      valid_from: "2018-05-25"
      valid_until: "2023-09-01"
      superseded_by: gdpr-corpus-2023   # references another manifests[].id
```

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `valid_from` | OPTIONAL | ISO 8601 date or datetime | When the sub-manifest became relevant as a source. Absent = relevant from an unbounded past. |
| `valid_until` | OPTIONAL | ISO 8601 date or datetime | When the sub-manifest ceased to be relevant. Absent = relevant indefinitely. |
| `superseded_by` | OPTIONAL | string | The `id` of another `manifests[]` entry that replaces this one. Cycles MUST be detected and reported as a manifest error. |

`recorded_at` is intentionally omitted — transaction time is a unit-authoring concept; the hub's
own root-level `temporal.recorded_at` already covers when the hub recorded its federation list.

**Resolution behaviour (Level 2):**
- The effective date is `as_of` if set, else today. "Today" MUST be computed in **UTC**, so
  implementations agree at a timezone boundary (v0.21; was unspecified).
- A sub-manifest is *temporally included* iff it has no `temporal` block, OR
  (`valid_from` is null or `valid_from <= effective_date`) AND
  (`valid_until` is null or `valid_until >= effective_date`).
- **Supersession (v0.21):** a sub-manifest whose `temporal.superseded_by` references another
  `manifests[]` entry that is *itself temporally included* on the effective date is **excluded**,
  even if its own window is still open. Once a successor is live, the superseded source is
  dropped rather than co-served — the two are not both active. (Before its successor's
  `valid_from`, the superseded source is still included on its own window.)
- The filter MUST be applied on **every retrieval path**, not only search: a unit whose source
  is excluded (or whose own unit-level window is invalid) on the effective date MUST NOT be
  served by point lookups or resource enumeration either. Bare retrieval paths have no `as_of`
  and use today (UTC); point-in-time access is via the query path's `as_of`.
- Sub-manifests that fail this filter MUST NOT be fetched: the bridge skips them entirely — no
  HTTP request, no unit loading, no unit-level temporal evaluation.
- `include_all_temporal: true` (§15.13) bypasses manifest-level filtering and traverses all
  sub-manifests, consistent with its unit-level semantics; query results returned through the
  bypass SHOULD carry a `caution` marker so the bypass is observable.
- Manifest-level temporal applies *before* unit-level temporal. The full federated filter order
  is: manifest-level temporal filter → fetch sub-manifest → score → `not_for` → unit-level
  temporal → top-N cut. A skipped sub-manifest simply produces no results — invisible to the
  caller, identical to a sub-manifest with no matching units.
- Manifest-level temporal removes sources only; it never elevates trust. Filtering and trust
  tiering (§16) are orthogonal — a temporally-included edge is still tiered per §16.

**Validation:**
- `superseded_by` referencing a nonexistent `manifests[].id`: §7 warning.
- `valid_until` in the past with no `superseded_by`: §7 warning (stale federation link).
- `valid_until` earlier than `valid_from`: §7 warning (empty window).
- `superseded_by` cycles among `manifests[]` entries: manifest ERROR (parsers MUST detect),
  consistent with the unit-level rule (§4.22).

**Conformance:** Parse and expose `manifests[].temporal` and detect `superseded_by` cycles —
Level 1. Manifest-level temporal filtering at resolution time — Level 2 (C18).

#### `manifests[].context` (v0.24)

Promoted from [RFC-0011](./RFC-0011-Org-Federation.md). An OPTIONAL `context` list declares the
runtime environments for which a `manifests[]` entry is valid. It lets a hub publish one
federation list that spans environments — the same service's `dev`, `staging`, and `prod`
manifests appear as sibling entries, and a traversing agent selects only the entries matching
its own environment without fetching all of them and reconciling.

```yaml
manifests:
  - id: payments-prod
    url: "https://git.example.com/payments/knowledge.yaml"
    relationship: child
    context: ["prod"]
  - id: payments-dev
    url: "https://git.example.com/payments/knowledge-dev.yaml"
    relationship: child
    context: ["dev", "test"]
```

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `context` | OPTIONAL | array of string | Environment labels for which this entry is valid. Absent = valid in **all** environments. |

**Vocabulary (non-normative):** `dev`, `test`, `staging`, `prod`. Implementations MAY extend this
set with their own labels; unknown labels MUST NOT be treated as errors.

**Resolution behaviour:** `context` is an **advisory selection hint**, not an access control. An
agent operating in a known environment SHOULD select only the entries whose `context` list
contains its environment (an entry with no `context` always qualifies). KCP does not enforce the
selection; an agent with no environment notion MAY traverse every entry. This mirrors the
advisory posture of `rate_limits` (§4.15) and `update_frequency`.

**Validation:** `context` present but empty (`[]`) is a §7 warning — an entry valid in no
environment is almost certainly a mistake; declare no `context` to mean "all environments".

#### `manifests[].agent_identity` (v0.24)

Promoted from [RFC-0011](./RFC-0011-Org-Federation.md). An OPTIONAL `agent_identity` block is a
**pre-fetch credential-planning hint**: it tells a traversing agent what credential it will need
*before* it attempts to load the sub-manifest, so the agent can acquire the credential (or prompt
its developer to) rather than discovering the requirement only after a failed fetch. It is a
declaration layer, **not an auth protocol** — the sub-manifest's own `auth` block (§3.3) remains
the enforcement point.

```yaml
manifests:
  - id: platform-engineering
    url: "https://git.example.com/platform/knowledge.yaml"
    relationship: foundation
    context: ["prod"]
    agent_identity:
      required: true
      credential_hint: github_pat
      docs_url: "https://kcp.example.com/guides/agent-authentication.md"
  - id: data-warehouse
    url: "https://git.example.com/data/knowledge.yaml"
    relationship: peer
    agent_identity:
      required: true
      credential_hint: oauth2
      issuer_hint: "https://auth.example.com"
```

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `required` | OPTIONAL | boolean | Whether a credential is expected before fetch. Default `false`. |
| `credential_hint` | OPTIONAL | string | Advisory credential type. Non-normative vocabulary: `github_pat`, `oauth2`, `confluence_pat`, `api_key`, `none`. Implementations MAY extend. |
| `issuer_hint` | OPTIONAL | string | For `oauth2`: the issuer URL the agent should use to obtain a token. |
| `docs_url` | OPTIONAL | string | Where a developer finds instructions for acquiring the credential. |

**Resolution behaviour:** An agent encountering `agent_identity` SHOULD (1) check whether it
already holds a matching credential, (2) if not and `required` is true, surface `docs_url` and
pause for acquisition before fetching, (3) if `required` is false, attempt the fetch anyway and
let the sub-manifest's `auth.methods[]` govern. KCP performs none of these steps itself and never
dereferences `docs_url` or `issuer_hint` — consistent with the trust model's **KCP declares;
agents act** principle (§3.2).

**Validation:**
- `agent_identity.required: true` with no `credential_hint`: §7 warning (the agent is told a
  credential is needed but not which kind).
- `issuer_hint` present with `credential_hint` other than `oauth2`: §7 warning (`issuer_hint` is
  only meaningful for OAuth 2.1).

**Conformance:** Parse and expose `manifests[].context` and `manifests[].agent_identity` —
Level 1. Both are declaration-level; KCP surfaces them and never acts on them.

#### Transitive resolution

A manifest declared in a `manifests` block MAY itself contain a `manifests` block.
Parsers MUST resolve the full transitive graph of `manifests` declarations.

**Topology:** DAG with local authority. Each manifest is authoritative only over the
sub-manifests it directly declares. Trust does not propagate transitively.

**Cycle detection:** Parsers MUST maintain a visited set of resolved manifest URLs
across the entire resolution session. A manifest URL already in the visited set MUST
NOT be fetched again. This handles both cycles (A -> B -> A) and diamonds
(A -> B, A -> C, B -> D, C -> D) correctly — D is fetched once.

**Fetch limits:**
- Parsers MUST enforce a maximum of unique manifests per session. RECOMMENDED default: 50.
- Parsers SHOULD emit a warning when this limit is reached.
- Remote manifests larger than 1 MB SHOULD be rejected with a warning.
- Remote manifests containing more than 10,000 units SHOULD be rejected with a warning.

**Fetch timeout:** Parsers MUST enforce a timeout on remote manifest fetches.
RECOMMENDED default: 10 seconds. A timed-out fetch is treated as a network error.

**Local mirror resolution order:**
1. If `local_mirror` is present and the referenced file exists, the parser MUST load
   from that path. `url` is NOT fetched.
2. If `local_mirror` is absent or the file does not exist, the parser SHOULD fetch `url`.
3. If the URL fetch fails, apply `on_failure` behaviour from `external_depends_on` entries
   that reference this manifest.

#### `external_depends_on` (unit-level)

A unit may declare cross-manifest dependencies:

```yaml
units:
  - id: data-handling
    path: compliance/data.md
    intent: "How does this service handle personal data?"
    external_depends_on:
      - manifest: security        # references manifests[].id
        unit: gdpr-policy         # unit id in the remote manifest
        on_failure: degrade       # skip | warn | degrade (default: skip)
```

#### `external_depends_on` entry fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `manifest` | REQUIRED | string | The `id` of an entry in this manifest's `manifests` block. Unknown IDs MUST produce a validation warning. |
| `unit` | REQUIRED | string | The `id` of a unit in the referenced manifest. Advisory at parse time — existence cannot be verified without fetching. |
| `on_failure` | OPTIONAL | string | Agent behaviour when the external unit cannot be resolved. `skip` (silently ignore, default), `warn` (emit a warning to the operator), `degrade` (agent MUST indicate output is operating with incomplete dependencies). Unknown values MUST be treated as `skip`. |

#### `external_relationships` (root-level)

Explicit typed relationships between units across manifest boundaries:

```yaml
external_relationships:
  - from_manifest: security       # OPTIONAL — omit = this manifest
    from_unit: gdpr-policy        # REQUIRED
    to_unit: data-handling        # REQUIRED
    type: governs                 # same vocabulary as §5
```

#### `external_relationships` entry fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `from_manifest` | OPTIONAL | string | Source manifest `id`. Omit = this manifest. |
| `from_unit` | REQUIRED | string | Source unit `id`. |
| `to_manifest` | OPTIONAL | string | Target manifest `id`. Omit = this manifest. |
| `to_unit` | REQUIRED | string | Target unit `id`. |
| `type` | REQUIRED | string | Relationship type. Same vocabulary as §5. Unknown types MUST be silently ignored. |

At least one of `from_manifest` or `to_manifest` SHOULD be present (otherwise the
relationship belongs in `relationships`, not `external_relationships`).

#### Authority model

Each manifest is authoritative only over the sub-manifests it directly declares.
A manifest does NOT inherit authority over sub-manifests declared by its transitive
dependencies.

Trust propagation across transitive boundaries is an agent-level policy decision,
outside the scope of this specification.

#### Self-contained manifests

A manifest with a `manifests` block MUST remain valid and parseable when loaded in
isolation without fetching any remote manifests. The `manifests` block is metadata
for federation-capable tools; tools that do not support federation MUST silently
ignore it (per §2, forward compatibility).

#### Version pinning

A `manifests` entry MAY declare a `version_pin` to express a version expectation for the
remote manifest. When `version_pin` is present, validators SHOULD compare the pinned version
against the remote manifest's `version` field using the `version_policy` semantics.

**`version_policy` values:**

| Policy | Meaning |
|--------|---------|
| `exact` | Remote `version` MUST equal `version_pin`. |
| `minimum` | Remote `version` MUST be >= `version_pin` (semver comparison). |
| `compatible` | Remote major version must match `version_pin`'s major version. E.g., pin `2.1.0` is compatible with `2.3.0` but not `3.0.0`. This is the default. |

**Behaviour:**

- Version pin mismatch produces a WARNING, never an error. KCP is advisory — version pins
  are signals, not enforcement mechanisms.
- When `local_mirror` is present and the file exists, `local_mirror` takes precedence over
  version checking. The pinned version is still checked against the local mirror's `version`
  field.
- Validators that do not fetch remote manifests MAY skip version pin checking and SHOULD
  emit an informational message that version pins were not verified.

```yaml
manifests:
  - id: platform
    url: "https://platform-team.example.com/knowledge.yaml"
    relationship: foundation
    version_pin: "2.1.0"
    version_policy: compatible    # 2.x matches, 3.x does not
```

#### Known limitations (0.10.0)

- **Peer-to-peer without a declaring manifest**: Any manifest can declare sub-manifests,
  but a manifest cannot reference another without one of them declaring the relationship.
  Arbitrary undeclared cross-referencing is not supported.

---

### 3.7 Agent Readiness (v0.11)

v0.11 adds two fields that give agents pre-invocation signals about freshness and capabilities.

#### `freshness_policy` block

MAY appear at root level (default for all units) or unit level (override). Fields:

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `max_age_days` | OPTIONAL | integer | Days since `validated` after which the unit is stale. |
| `on_stale` | OPTIONAL | string | `warn` (default) \| `degrade` \| `block`. Advisory action when stale. |
| `review_contact` | OPTIONAL | string | Email or URL for requesting re-validation. |

Unit-level `freshness_policy` fully replaces the root default — no field-level merge.
If `validated` is absent, agents MUST NOT treat the unit as stale.

#### `requires_capabilities` (unit-level)

OPTIONAL list of strings naming capabilities the consuming agent SHOULD possess. Recommended
prefix convention: `tool:kubectl`, `permission:deploy-prod`, `role:security-reviewer`.
Bare strings are also valid. Parsers MUST NOT reject manifests for unknown capability values.

#### `network` in `/.well-known/kcp.json`

The discovery document (§1.4) MAY include a `network` object:

| Field | Description |
|-------|-------------|
| `role` | `hub` \| `leaf` \| `standalone` (default). |
| `entry_point` | Root-relative path or URL to the hub manifest (meaningful when `role: leaf`). |
| `registry_label` | Human-readable name for the network as a whole. |

`kcp init` generates `/.well-known/kcp.json` with `network.role: standalone` and prints a
suggested `llms.txt` snippet (`> knowledge: /knowledge.yaml`) for the operator to add.

---

### 3.8 Governance Defaults (v0.12)

v0.12 adds two optional root-level blocks that declare manifest-wide defaults for access
governance (`visibility`) and action permissions (`authority`). Both blocks may also be
declared on individual units to override the root default for that unit.

#### Root-level `visibility`

A root-level `visibility` block sets the manifest-wide default sensitivity level. All units
that do not declare their own `visibility` block inherit this default.

```yaml
kcp_version: "0.12"
project: enterprise-platform

visibility:
  default: internal          # all units are internal unless overridden at unit level
```

Unit-level `visibility` blocks fully replace the root default for that unit — no field-level
merge. See §4.16 for the complete `visibility` field reference, condition evaluation
semantics, and examples.

#### Root-level `authority`

A root-level `authority` block declares manifest-wide action permission defaults. All units
that do not declare their own `authority` block inherit this default.

```yaml
kcp_version: "0.12"
project: regulated-platform

authority:
  read: initiative
  summarize: initiative
  modify: requires_approval   # all modifications require approval by default
  share_externally: denied
  execute: denied
```

Unit-level `authority` blocks fully replace the root default — no action-level merge across
root and unit. See §4.17 for the complete `authority` field reference and safe defaults.

---

### 3.9 Discovery Defaults (v0.12)

A root-level `discovery` block declares manifest-wide defaults for the `source` and
`verification_status` fields. Unit-level `discovery` blocks inherit root fields they do
not override.

```yaml
kcp_version: "0.12"
project: acme-hr-portal-discovered

discovery:
  source: web_traversal
  verification_status: observed
  observed_at: "2026-03-10T14:00:00Z"
```

See §4.18 for the complete `discovery` field reference, verification vocabulary, and
examples. Unit-level `discovery` fields override root defaults field-by-field.

---

### 3.10 Manifest-level `not_for` (v0.17)

A root-level `not_for` block declares contexts, domains, or questions that this manifest as
a whole does NOT cover. It is an advisory scope boundary that helps an agent decide whether
to federate to another manifest (§3.6) rather than searching this one at all.

```yaml
kcp_version: "0.20"
project: "Payments Service Docs"

not_for:
  - "Identity and authentication"
  - "Notification delivery"
  - "Reporting and analytics"
```

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `not_for` | OPTIONAL | list of strings | Natural-language descriptions of contexts the manifest does NOT address. Advisory only. |

Manifest-level `not_for` is purely advisory: it does NOT support the `not_for_strict` opt-in
(§4.20). Federation decisions are always advisory, so a root `not_for` match informs an agent's
routing but never hard-excludes the manifest. Parsers MUST read and expose root-level `not_for`.

The unit-level `not_for` and `not_for_strict` fields, which influence per-unit query scoring,
are defined in §4.20.

---

### 3.11 Manifest Composition (`composition` block) (v0.19)

Promoted from [RFC-0020](./RFC-0020-Temporal-Composition.md). The optional root-level
`composition` block declares how this manifest is assembled from other manifests. It enables
multi-team manifests to share a common base, adapt individual units, and suppress obsolete
units — without forking or copying.

```yaml
kcp_version: "0.20"

composition:
  includes:
    - source: ./base/knowledge.yaml
    - source: https://raw.githubusercontent.com/acme/kcps/main/platform/knowledge.yaml
      as: platform                      # namespace prefix for included unit ids
      integrity:
        manifest_hash:                  # {algorithm, value} — matches §3.2 / RFC-0019
          algorithm: sha256
          value: "a1b2c3d4e5f6..."      # hex digest of the source's raw bytes at authoring time
        expected_signer: "acme-platform-2026"   # allowlist key_id (§9) expected to have signed the source

  overrides:
    - id: platform:submit-expense-report  # namespaced: overrides a unit from 'platform' include
      title: "Submit Expense Report (EU region)"
      triggers:
        - "expense report"
        - "speserapport"

  excludes:
    - id: platform:legacy-sso-login       # suppress a unit from the included manifest

units:
  - id: my-local-unit                     # local units declared normally
    # ...
```

**Resolution order:** includes (in list order, later wins on id collision) → overrides
(applied on top) → excludes (removed from result) → local `units[]` (merged last, wins
on all collisions). Resolution MUST complete before trust tiering (§16).

#### `composition.includes[]` fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `source` | REQUIRED | string | Relative path or URL of the manifest to include. |
| `as` | OPTIONAL | string | Namespace prefix for all unit ids from this source. Applied as `<prefix>:<id>`. |
| `integrity.manifest_hash` | OPTIONAL | object | `{algorithm, value}` (`algorithm` ∈ sha256/sha384/sha512; `value` hex) of the included source's raw bytes at authoring time. Same shape as `trust.content_integrity.manifest_hash` (§3.2). Governs include load-eligibility at `trusted` tier (C17). |
| `integrity.expected_signer` | OPTIONAL | string | Allowlist `key_id` (§9) expected to have signed the included source. Governs include load-eligibility at `trusted` tier (C17). |

#### `composition.overrides[]` fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `id` | REQUIRED | string | Id of the unit to override. Use `namespace:id` for namespaced includes. Override of nonexistent id MUST produce a §7 warning. |
| *(other unit fields)* | OPTIONAL | — | Any unit field declared here replaces the corresponding field on the referenced unit. Fields not declared are inherited from the original. |

#### `composition.excludes[]` fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `id` | REQUIRED | string | Id of the unit to suppress from the resolved output. Use `namespace:id` for namespaced includes. Exclude of nonexistent id MUST produce a §7 warning. |

#### Normative rules

- Circular includes MUST be detected and reported as a manifest error (not a §7 warning).
- `composition.overrides` MAY add a `temporal` block to a unit that did not originally have one.
- `superseded_by` (§4.22) MAY reference a unit from an included manifest using the `namespace:id` form.
- `includes[].integrity.manifest_hash` is computed over the included source's raw file bytes
  before that source's own composition resolution, matching `trust.content_integrity.manifest_hash`
  (§3.2) byte semantics and shape.
- An include is **integrity-verified** iff a present `manifest_hash` matches the fetched source
  bytes, or a present `expected_signer` matches a valid signature on the fetched source. An
  include with no `integrity` block is **unverified**; one whose declared pin is present but does
  not match is **failed**.
- **Include integrity is enforcing at `trusted` tier, not advisory (v0.21, RFC-0022, C17):**
  when the composed manifest tiers `trusted`, units originating from an `unverified` or `failed`
  include MUST render `load_eligible: false` (pointer only). A `failed` include MUST render its
  units `load_eligible: false` at *every* tier and MUST emit a §7 warning recording the field,
  expected value, and observed value. This mirrors the per-unit `content_hash` demotion (§3.2,
  C11): a signature over the composing file authenticates the `source:` directive, not the bytes
  the source resolves to.
- The trust *tier* of the composed result is still derived from the composing file's signature
  only; integrity gating changes the *load-eligibility of included units*, never the composed
  tier. The trust tier of included sources does not propagate (no transitive trust).
- Remote-include verification is a pre-render evidence-resolution step; its per-include outcome
  is part of the render's determinism input (C1 preserved), as with §16 corroboration (RFC-0019 §4.3).

**Conformance:** `includes`/`overrides`/`excludes` at Level 1; `as` prefix and `integrity`
pinning at Level 2; recursive composition (includes within includes) at Level 2.

---

### 3.12 Serving Endpoint Binding (`serving` block) (v0.26)

Promoted from [RFC-0024](./RFC-0024-Serving-Endpoint-Binding.md). A KCP signature proves **who**
signed a manifest and that its bytes and referenced content are intact (§16, §4.21) — but says
nothing about **where** the knowledge web is legitimately served. The OPTIONAL `serving` block
closes that gap: it is a signed, in-manifest declaration of the authoritative retrieval URLs and
the MCP endpoints authorized to represent this manifest to agents. Because it lives inside the
signed bytes, declaring it needs no new cryptography and no `.well-known` artifacts — moving an
endpoint is an edit plus a re-sign.

```yaml
serving:
  manifest:
    - https://wiki.cantara.no/knowledge.yaml
    - https://mirror.example.org/cantara/knowledge.yaml   # a declared mirror is legitimate
  mcp:
    - https://mcp.cantara.no/mcp
```

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `serving.manifest` | OPTIONAL | list of strings | HTTPS URLs at which this manifest is authoritatively served. |
| `serving.mcp` | OPTIONAL | list of strings | HTTPS URLs of MCP endpoints authorized to represent this manifest to agents. |

Each declared list is **exhaustive for its class**: declaring `serving.manifest` asserts "these are
the only authoritative manifest URLs"; declaring `serving.mcp` asserts "these are the only
authorized MCP representatives". *Omitting* a list makes no assertion about that class; a **present
but empty** list (`manifest: []`) is still an assertion — the exhaustive-empty set — meaning "no URL
of this class is authoritative", so under §"Verifier behaviour" every HTTP(S) retrieval of that
class demotes. A verifier MUST distinguish an absent list (no assertion) from a present-empty list
(exhaustive-empty assertion); conflating them reopens T11. Every entry MUST be HTTPS — an `http://`
entry is a manifest validation error (§7).

**URL matching.** Comparison is on the **final post-redirect** URL for retrieval, and the **dialed**
URL for MCP endpoints. Match on scheme, host, and path after: lowercasing scheme and host, removing
a default `:443` port, and stripping any query string and fragment. The path is compared exactly
(no percent-decoding, no trailing-slash or dot-segment normalization); no wildcard or prefix
matching. Because matching is exact on the post-redirect URL, an **incomplete** `serving.manifest`
list demotes legitimate retrievals from unlisted-but-authentic URLs: authors MUST enumerate every
CDN edge, redirect target, mirror, and path variant an agent may legitimately land on, or accept
that those retrievals render at `known` rather than `trusted`.

**Verifier behaviour (T11).** When a verifier retrieved the manifest over HTTP(S), `serving.manifest`
is declared, and the final retrieval URL is not in the list, a render or plan that would tier
`trusted` MUST be demoted to `known`, and the verifier MUST surface a warning naming both the
retrieval URL and the declared list. This mirrors the demotion discipline of §16 corroboration and
§4.21 content-hash mismatch: the content is intact and the signer is known, but an authorization
claim failed — so the manifest is treated as *recognized*, not *trusted*. Local retrieval (file
paths, git checkouts) is out of scope here — it is governed by RFC-0019 origin evidence.

**`serving.mcp` has no MUST-level consumer enforcement in this version.** C22 covers only
`serving.manifest` (the direct retrieval URL). For the MCP class, the only defined behaviour is a
server-side self-check: a KCP-aware MCP **server** whose default manifest declares a `serving.mcp`
list that omits the server's own public URL SHOULD log a startup warning (it may not always know
its public URL, so serving is still permitted). A **client** MAY compare the MCP endpoint it dialed
against `serving.mcp` and treat a mismatch like a C22 demotion, but this is not yet a numbered
conformance rule — so the rogue-MCP-proxy case (the headline T11 scenario) is closed only for
clients that both independently re-fetch the signed manifest *and* perform that dialed-URL check. A
future revision may promote the client-side MCP check to a normative rule; until then, treat
`serving.mcp` as an expressible, signed declaration whose enforcement is advisory on the consumer
side.

**T11 — rogue-representative attack.** A genuinely signed manifest is served, mirrored, or
MCP-fronted by an endpoint the signer never authorized, lending the endpoint's own behaviour
(tampered mediation, stale pinning, selective serving) the credibility of a valid signature. T9
(§4.21) was this pattern for local directories, T10 (§3.11) for composition includes; T11 is the
same pattern for the network serving layer. It is closed **only for consumers that check** — a
client that never independently fetches the manifest cannot detect a rogue proxy. The `serving`
block makes the authorization claim expressible and signed; enforcement scales with how
independently the consumer can verify, the same trust topology as certificate pinning.

`serving` is OPTIONAL and additive: an absent block asserts nothing and preserves today's behaviour,
and verifiers predating this block ignore it (unknown-field rule) — **for a verifier that does not
understand `serving`, it can only add protection, never make a manifest less trusted.** For a v0.26
verifier the claim is narrower: as noted under §"URL matching", an incomplete or stale
`serving.manifest` will demote legitimate retrievals, so declaring `serving` *can* lower the tier a
correct consumer assigns to authentic content the author forgot to enumerate. Declaring `serving`
therefore protects only the upgraded, checking subset of consumers; an attacker retains full T11
leverage against every non-checking or pre-v0.26 consumer by serving the same signed bytes from a
rogue URL. This is the certificate-pinning trust topology: coverage scales with adoption, not with
declaration.

**Limitations.**
- **Consultable only after signature verification.** `serving` lives inside the signed bytes, so it
  is meaningful only once a signature from a pinned/known key has verified the manifest. It does not
  bootstrap origin trust and does not protect first contact with an unsigned or self-signed manifest
  (the same trust-on-first-use floor as the rest of §16).
- **Binds location, not recency.** `serving` carries no freshness, version, or revocation signal, and
  a KCP signature over old bytes remains valid indefinitely (§4.21). A URL that was *ever* a
  legitimate `serving.manifest` entry can replay an older, genuinely-signed manifest from that
  once-listed URL and still match — so the "stale mirror" branch of T11 is closed only for URLs that
  were never listed. Anti-rollback requires consumer-side version/temporal pinning (§4.22), which
  `serving` does not provide.

**Conformance:** C22 (serving demotion on retrieval-URL mismatch) — see §16.5. The MCP-server
startup self-check and the client-side `serving.mcp` dialed-URL check are Level-2 SHOULDs (no
numbered conformance rule in this version).

---

### 3.13 Authority Level and Grant Ceiling (`task_types`, `agents`, `grant_ceiling`) (v0.27)

Promoted from [RFC-0025](./RFC-0025-Authority-Level-and-Grant-Ceiling.md). §4.17 `authority`
answers "may an agent take this specific action on this specific unit?" — a per-unit,
per-action question. This section answers a coarser, complementary question: "how much
discretion does an agent hold for this task, as a single ordinal ceiling — and when several
independently-owned policies each try to set that ceiling, which one wins?"

**The ordinal scale.** Declared once, manifest-wide:

```yaml
authority_level_scale:
  - observe    # agent may read/observe only; no output surfaced as a decision
  - explain    # agent may explain/analyze; no proposal offered
  - suggest    # agent may propose; a human decides
  - prepare    # agent may prepare a change; a human commits it
  - commit     # agent may commit the change itself
```

The scale is fixed and total — not per-manifest extensible, unlike §4.17's action vocabulary.
This is deliberate: `grant_ceiling`'s minimum computation (below) only means something if
every source, however declared, shares the same total order. Declaring `authority_level`
anywhere in this section means "at most this level."

**`task_types` and `agents`.** Two new root-level, id-keyed collections:

```yaml
task_types:
  - id: change-formal-status
    intent: "Change the formal status of a customer's compliance record"
    authority_level: explain

agents:
  - id: lara-compliance
    name: "Lara Compliance"
    authority_level: prepare
```

| Field | Required | Type | Description |
|-------|----------|------|--------------|
| `task_types[].id` | REQUIRED | string | Stable identifier, unique within the manifest. Duplicate `id` is a manifest error, matching the `units[].id` uniqueness rule. |
| `task_types[].intent` | OPTIONAL | string | One-sentence description, in the style of unit `intent`. |
| `task_types[].authority_level` | OPTIONAL | string | One of `authority_level_scale`. This task-type's own declared ceiling. |
| `agents[].id` | REQUIRED | string | Stable identifier, unique within the manifest. |
| `agents[].name` | OPTIONAL | string | Display name. |
| `agents[].authority_level` | OPTIONAL | string | One of `authority_level_scale`. This agent's own capability ceiling, across all tasks it is assigned. |

**`grant_ceiling` — multi-source minimum with a named binding source.** Several real
deployments need to combine multiple independently-owned ceilings that all apply
simultaneously — none is "more authoritative" than another in the §4.17-style override-chain
sense (unit beats root beats default); the effective level is their **minimum**:

```yaml
grant_ceiling:
  sources:
    - id: org-risk-policy
      authority_level: prepare
    - id: org-data-policy
      authority_level: suggest
    - id: regulatory-constraint
      unit_ref: gdpr-art-30-processing-log
    - id: task-type-ceiling
      task_type_ref: change-formal-status
    - id: agent-capability-ceiling
      agent_ref: lara-compliance
    - id: customer-setting
      authority_level: prepare
  mandatory_sources: [org-risk-policy, org-data-policy]
```

Evaluation semantics:

- Each source resolves to one `authority_level` value, either inline or via `unit_ref` /
  `task_type_ref` / `agent_ref` lookup against that entity's own declared `authority_level`.
  A referenced entity with no `authority_level` declared makes that source non-binding
  (excluded from the minimum) — absence of a declared ceiling on the referenced entity is not
  itself a grant.
- The **effective authority level is the minimum across all resolved sources**. No source
  needs special "may only lower" semantics — a minimum cannot be raised by any single input,
  by construction.
- The evaluator MUST record which source(s) produced the binding value, mirroring the
  `superseded_by` naming requirement (§4.22) and the `not_for` `caution` annotation (§15.11):
  a capped result without a named cause is not sufficient for an audit trail.
- **Cycle detection is REQUIRED.** Resolving `unit_ref` / `task_type_ref` / `agent_ref` MUST
  maintain a visited-set across the resolution chain, the same discipline already normative
  for `composition.includes` (§3.11) and `superseded_by` (§4.22). A reference chain that would
  revisit an already-visited entity MUST be detected and reported as a manifest error.
- **`grant_ceiling.mandatory_sources`** (OPTIONAL, list of source `id`s) pins source ids that
  MUST appear in every `grant_ceiling` block in the manifest. A `grant_ceiling` missing a
  mandatory source MUST be reported as a manifest error — this closes the gap where an org-wide
  policy ceiling could otherwise be silently dropped by a leaf task-type simply not citing it.
- If a manifest declares `authority_level_scale` at the root but a `task_types[]` entry
  declares neither `authority_level` nor `grant_ceiling`, implementations SHOULD emit a §7
  warning (`authority_ceiling_undeclared`) — opting into the scale but leaving a task-type
  unconstrained by it is far more likely an oversight than an intentional choice.

**Interaction with §4.17 `authority` — normative capping table.** An agent's effective
`authority_level` for a task caps which §4.17 permission values are honored for units touched
by that task. The effective §4.17 permission is the minimum of (a) the unit's own declared
value and (b) this table's cap, using §4.17's ordering `denied < requires_approval < initiative`:

| Effective `authority_level` | `read` cap | `summarize` cap | `modify` cap | `share_externally` cap | `execute` cap |
|---|---|---|---|---|---|
| `observe` | initiative | requires_approval | denied | denied | denied |
| `explain` | initiative | initiative | denied | denied | denied |
| `suggest` | initiative | initiative | requires_approval | denied | denied |
| `prepare` | initiative | initiative | requires_approval | requires_approval | requires_approval |
| `commit` | initiative | initiative | initiative | initiative | initiative |

This table is normative: two independently-conformant bridges MUST agree on how a given
`authority_level` caps a given §4.17 action for the audit guarantee above to hold. (The top
scale value is named `commit`, not `execute`, specifically to avoid colliding with the
unrelated §4.17 `execute` action.)

**Conformance:**

| Feature | Level | Notes |
|---------|-------|-------|
| `authority_level` on a unit, task-type, or agent | Level 2 | Single declared ceiling |
| `grant_ceiling` with inline sources only | Level 2 | No cross-references, no cycle risk |
| `grant_ceiling` with `unit_ref`/`task_type_ref`/`agent_ref` sources | Level 3 | Cross-entity resolution; cycle detection REQUIRED |
| `grant_ceiling.mandatory_sources` | Level 3 | Enforcement of required source citation |
| Named binding-source trace output | Level 3 | Required for audit/evidence use cases |
| §4.17 capping table applied | Level 3 | Both blocks evaluated together, not just declared |

Backward compatible: `authority_level_scale`, `authority_level`, `grant_ceiling`,
`task_types`, and `agents` are new top-level or nested keys, silently ignored by pre-v0.27
parsers per §2. No existing field is modified or deprecated. See RFC-0025 for full design
rationale, worked examples, and open questions (scale extensibility, `grant_ceiling` scoping,
tie-break ordering, relationship to `delegation.human_in_the_loop`).

---

### 3.14 Escalation and Grant Requests (v0.28)

Promoted from [RFC-0026](./RFC-0026-Escalation-and-Grant-Requests.md). A `GrantRequest` is
never a manifest field — a signed, distributed, cached `knowledge.yaml` cannot be rewritten
every time someone clicks approve without breaking the §16 trust model. The object shape below
is illustrative of the semantics, not a fixed wire format, but the underlying question splits
into two halves with different maturity:

- **Resolved: the audit/record half.** §17 Observability gains a fourth table,
  `grant_request_events`, mirroring its existing `render_events`/`quarantine_events` pattern —
  see §17. This is normative.
- **Still open: active request/response coordination** (how an agent actually submits a
  request and learns of its resolution, how a grantor sees and acts on pending ones). This
  needs new MCP tool surface with its own auth/push-vs-poll/multi-bridge design questions,
  deferred to a future RFC rather than resolved here.

What *is* normative in this section, independent of that still-open half, is the semantics —
the trigger vocabulary, the atomicity rule for tied binding sources, and the resolution rules.

**The gap this closes:** §3.4 `delegation.human_in_the_loop`, §4.17 `authority` values of
`requires_approval`, and §3.13 `grant_ceiling` all declare *that* a human must be involved, but
none defines *what happens next*: asked how, asked whom by name or role, what an answer looks
like, how long it lasts, or how a granted answer feeds back into evaluation.

```yaml
grant_request:
  id: "gr-2026-07-24-0031"
  trigger: insufficient_authority_level      # requires_approval | insufficient_authority_level | confidence_below_threshold
  task_type_ref: change-formal-status
  agent_ref: lara-compliance

  binding_source_refs: [task-type-ceiling]   # ALL grant_ceiling (§3.13) sources tied for the binding minimum
  current_effective_level: explain
  requested_level: suggest

  grantor:
    role: "kundeansvarlig"
    approval_mechanism: oauth_consent        # reuses §3.4's vocabulary — oauth_consent | uma | custom

  grant_scope: single_use                   # single_use | time_bound | standing
  status: pending                           # pending | granted | denied | expired
  requested_at: "2026-07-24T09:15:00Z"
  resolved_at: null
  resolved_by: null
```

**Normative semantics, independent of wire format:**

- **Trigger vocabulary:** `requires_approval` (§4.17 action pending approval), `insufficient_authority_level`
  (§3.13 `grant_ceiling` computed a ceiling lower than the task needs), and
  `confidence_below_threshold` — a fourth, categorically different trigger: unlike every other
  mechanism in §3.13/§4.17, which is static declared metadata evaluated before an agent
  generates anything, this one is evaluated **after** synthesis, from the agent's own reported
  confidence in its output. It cannot be computed by a manifest parser and MUST NOT be modeled
  as a `grant_ceiling` source.
- **`task_types[].confidence_threshold`** (OPTIONAL, float 0.0–1.0): if declared, an agent
  reporting confidence below this value for this task-type MUST raise a
  `confidence_below_threshold` request before the output is surfaced as a decision. Absence
  means no confidence-based escalation applies. Self-reported confidence is not independently
  verifiable by the protocol — see RFC-0026 for the honest treatment of this gap (mirroring
  RFC-0009 Appendix D's treatment of authority-declaration enforcement).
- **Tied binding sources MUST be raised together, atomically.** If §3.13's ceiling computation
  reports more than one source tied for the minimum, a grant that raises only a subset of them
  MUST NOT be treated as changing the effective level — the untouched tied source(s) still hold
  the minimum down. There is no partial grant of a tie.
- **A grant raises only the named binding source(s), never the whole ceiling.** The effective
  level MUST be recomputed as the minimum across all `grant_ceiling` sources with the named
  source(s) raised; a newly-binding different source requires a fresh, separate request.
- **`requested_level` MUST exceed `current_effective_level`.** A request that does not satisfy
  this MUST be rejected as invalid before reaching a grantor.
- **`grant_scope: standing` against a source listed in `grant_ceiling.mandatory_sources`
  (§3.13) MUST carry a forced expiry**, regardless of the declared scope — an indefinite
  standing grant against a mandatory-source ceiling is the same silent policy erosion
  `mandatory_sources` exists to prevent, one layer up.
- **`confidence_below_threshold` grants MUST be `single_use`** — a confidence observation is
  about one generated output, not a standing property of a task-type or agent.

**Conformance:**

| Feature | Level | Notes |
|---------|-------|-------|
| Escalation on `requires_approval` | Level 2 | Reuses existing §3.4/§4.17 mechanisms |
| Escalation on `insufficient_authority_level` | Level 3 | Requires §3.13 `grant_ceiling` (Level 3) |
| Escalation on `confidence_below_threshold` | Level 3 | Requires post-synthesis runtime evaluation |
| Tied-source atomicity | Level 3 | Required whenever `grant_ceiling` can report ties |
| Forced expiry on `standing` + `mandatory_sources` | Level 3 | Required interaction with §3.13 |
| `grant_request_events` audit table (§17) | Level 3 | Normative — see §17 |

The trigger vocabulary, tied-source atomicity, resolution rules, and the §17 audit table above
are normative and conformance-testable now. The active request/response coordination mechanism
(a working create/resolve API) is not — that half is deferred to a future RFC. See RFC-0026 for
full design rationale and remaining open questions.

---

## 4. Knowledge Units

Each entry in `units` describes a self-contained piece of knowledge.

### 4.1 Unit Fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `id` | REQUIRED | string | Unique identifier within this manifest. See §4.2. |
| `aliases` | OPTIONAL | list of strings | Additional identifiers that resolve to this unit. See §4.2a (v0.26). |
| `path` | REQUIRED | string | Relative path to the content file. See §4.3. |
| `kind` | OPTIONAL | string | Type of artifact. One of: `knowledge`, `schema`, `service`, `policy`, `executable`, `skill`, `playbook`. See §4.3a. Default: `knowledge`. |
| `load_eligible` | OPTIONAL | boolean | Eligibility grant for a governed procedure. See §4.3c. Default: `false` for `skill`/`playbook`. |
| `intent` | REQUIRED | string | One sentence: what question does this unit answer? See §4.4. |
| `format` | OPTIONAL | string | Content format of the referenced file. See §4.4a. |
| `content_type` | OPTIONAL | string | MIME type for precise format identification. See §4.4b. |
| `language` | OPTIONAL | string | BCP 47 language tag. See §4.4c. |
| `scope` | REQUIRED | string | Breadth of applicability. One of: `global`, `project`, `module`. |
| `audience` | REQUIRED | list of strings | Who this unit is for. See §4.6. |
| `license` | OPTIONAL | string or object | SPDX identifier or structured license metadata. See §4.6a. |
| `validated` | RECOMMENDED | string | ISO 8601 date (quoted) when a human last confirmed the content was accurate. See §4.1.1. |
| `update_frequency` | OPTIONAL | string | How often this content typically changes. See §4.6b. |
| `indexing` | OPTIONAL | string or object | AI crawling and indexing permissions. See §4.6c. |
| `depends_on` | OPTIONAL | list of strings | IDs of units that SHOULD be loaded before this one. See §4.7. |
| `supersedes` | OPTIONAL | string | ID of the unit this replaces. See §4.8. |
| `triggers` | OPTIONAL | list of strings | Keywords or task contexts that make this unit relevant. See §4.9. |
| `hints` | OPTIONAL | object | Advisory context window hints: size, loading strategy, and summary relationships. See §4.10. |
| `access` | OPTIONAL | string | Who can fetch this unit's content. One of: `public`, `authenticated`, `restricted`. Default: `public`. See §4.11. |
| `auth_scope` | OPTIONAL | string | Named scope, role, or group required when `access` is `restricted`. See §4.11. |
| `sensitivity` | OPTIONAL | string | Information classification level. One of: `public`, `internal`, `confidential`, `restricted`. See §4.12. |
| `deprecated` | OPTIONAL | boolean | If `true`, this unit is present but should not be used for new development. See §4.13. |
| `payment` | OPTIONAL | object | Monetisation tier for this unit. Overrides root-level `payment` default. See §4.14. |
| `requires_capabilities` | OPTIONAL | list of strings | Capabilities the consuming agent SHOULD possess to act on this unit. See §3.7. |
| `freshness_policy` | OPTIONAL | object | Staleness policy for this unit. Overrides root-level `freshness_policy` default. See §3.7. |
| `visibility` | OPTIONAL | object | Conditional access by environment or agent role. Overrides root-level `visibility` default. See §4.16. |
| `authority` | OPTIONAL | object | Action permission declarations for this unit. Overrides root-level `authority` default. See §4.17. |
| `discovery` | OPTIONAL | object | Provenance of how this capability was discovered and how confidently. Inherits root-level `discovery` defaults. See §4.18. |
| `content_structure` | OPTIONAL | object | Internal modality composition and density of the unit's content. See §4.19. |
| `not_for` | OPTIONAL | list of strings | Contexts or questions this unit explicitly does NOT address. Subtractive matching signal. See §4.20. |
| `not_for_strict` | OPTIONAL | boolean | When `true`, bridges MUST exclude this unit from results on a `not_for` match. Default: `false`. See §4.20. |
| `content_hash` | OPTIONAL | object | Per-unit content digest. When present inside a signed manifest, the existing JWS covers the hash — binding referenced bytes to the signature and closing the manifest relocation attack (T9). See §4.21. |
| `temporal` | OPTIONAL | object | Temporal validity window for this unit: `valid_from`, `valid_until`, `recorded_at`, `superseded_by`. Overrides root-level `temporal` defaults field-by-field. See §4.22. |

#### 4.1.1 Date Fields

The `validated` (unit) and `updated` (root) fields MUST contain an ISO 8601 date string
in `YYYY-MM-DD` format.

**YAML encoding:** Date values SHOULD be quoted in YAML to prevent YAML 1.1 parsers from
coercing them to native date objects:

```yaml
validated: "2026-02-25"   # correct — stays a string
validated: 2026-02-25     # may be parsed as a date object by some YAML libraries
```

Parsers SHOULD coerce native date objects to their ISO 8601 string representation when
reading `validated` and `updated` fields, and MUST NOT reject a manifest solely because
a date field was parsed as a native date type.

### 4.2 `id`

The `id` MUST be unique within the manifest. It MUST contain only lowercase ASCII letters
(`a-z`), digits (`0-9`), hyphens (`-`), and dots (`.`). It MUST NOT be empty.

```yaml
id: api-authentication-guide
```

### 4.2a `aliases` (v0.26)

Promoted from [RFC-0023](./RFC-0023-Unit-Aliases.md). The OPTIONAL `aliases` field declares
additional identifiers that resolve to the **same unit** as the canonical `id`. It lets consumers
reference fine-grained logical subdivisions (regulation sub-clauses, standard clauses, contract
paragraphs, individual API endpoints) while the repository stores content at its natural authoring
granularity — without file-per-sub-clause sprawl or undeclared suffix-stripping heuristics.

```yaml
units:
  - id: reg-art-021
    path: articles/art-021.txt
    intent: "What cybersecurity risk management measures must entities implement?"
    aliases:
      - reg-art-21-2a
      - reg-art-21-2b
      - reg-art-21-2c
```

**Rules:**

- An alias MUST match `^[a-z0-9][a-z0-9._-]*$`: lowercase ASCII letters, digits, dots, hyphens, and
  underscores, beginning with a letter or digit, and MUST NOT be empty. (This is *close to* but not
  identical to the `id` rule of §4.2: unlike `id`, an alias may contain an underscore and MUST NOT
  begin with a dot or hyphen. The stricter leading-character rule keeps aliases unambiguous with the
  reference syntaxes they must never appear in.)
- An alias MUST be unique across **all** `id` values **and** all `aliases` values within the same
  manifest (after composition resolution). A collision is a §7 **warning**, not a rejection — the
  manifest still loads. Because a collision is only warned, resolution defines a deterministic
  tie-break so the outcome never depends on hash-map ordering: a canonical `id` always wins over any
  alias, and among colliding aliases the **first declared** (units in document order, then aliases in
  list order) wins. Validators SHOULD warn on every collision so authors can remove the ambiguity.
- A lookup by an alias resolves to the same unit as a lookup by that unit's `id`. The alias does not
  create a separate unit — it is an alternative reference to the existing one. Implementations that
  resolve *content by identifier* (e.g. `get_unit`, search) MUST also match against declared aliases.
- `id` remains the **canonical** identifier. Aliases are secondary: they are NOT valid targets for
  `depends_on`, `supersedes`, `relationships`, `overrides`, `excludes`, or `external_depends_on`.
  This binds authors — but resolvers MUST also enforce it: when resolving any of those reference
  targets (including across a federation boundary, where the target manifest is attacker-influenceable),
  a resolver MUST match **only** canonical `id` values, never `aliases`. Matching an alias there would
  let a hostile federated manifest declare an alias equal to a canonical id you expect and silently
  divert the reference. Alias matching is confined to direct content lookup (`get_unit`, search).
  When a lookup matched an alias, serialized output (search results, audit logs) SHOULD surface both
  the matched alias and the canonical `id`.
- Aliases share their unit's temporal validity (§4.22) and `content_hash` (§4.21) — they are
  identifier-level indirection only, never a distinct content payload. An alias therefore asserts
  *resolution*, not content-span containment: `content_hash` covers the whole unit, not the
  subdivision an alias names. A precise-looking alias (`reg-art-21-2d`) that resolves to a
  full-article unit is "verified" against the *article's* hash — it carries no integrity assurance
  that the article actually contains that sub-clause. Audit and citation systems MUST NOT treat an
  alias match as evidence that the referenced content contains the aliased element.

Implementations MAY impose a reasonable upper bound on alias count (RECOMMENDED: 100 per unit) and
SHOULD warn when a unit exceeds it. `aliases` is OPTIONAL and additive: manifests without it are
unaffected, and a parser that ignores it simply fails to resolve alias lookups (existing
unknown-id behaviour).

**Conformance:** Parse and expose `aliases`, **warn on** duplicate aliases (with the deterministic
tie-break above), and resolve alias lookups to the canonical unit — Level 1. Surfacing
`matched_alias` in bridge responses and listing aliases — Level 2.

### 4.3 `path`

The `path` MUST be a relative path from the manifest file's location to the content file.
Forward slashes MUST be used as path separators regardless of operating system.

```yaml
path: docs/authentication/guide.md
```

Parsers SHOULD warn if a declared `path` does not exist, but MUST NOT treat a missing file as
a parse error. The manifest may describe knowledge that has not yet been created.

### 4.3a `kind`

The `kind` field declares what type of artifact a knowledge unit represents. It provides a
machine-readable dispatch signal that tells agents how to interact with the unit: load and
embed (knowledge), parse as a structured definition (schema), invoke via protocol (service),
evaluate as a gate (policy), run on demand (executable), or select and enact as a governed
procedure (skill).

| Value | Meaning | Agent behaviour |
|-------|---------|-----------------|
| `knowledge` | Documentation, guides, explanations, prose | Load and embed in context (default) |
| `schema` | Machine-readable definitions: OpenAPI, AsyncAPI, gRPC proto, JSON Schema | Parse as structured definition |
| `service` | A running or callable endpoint: API, MCP server, webhook | Invoke via protocol |
| `policy` | Rules, constraints, compliance documents | Evaluate as authoritative gate |
| `executable` | Runnable artifacts: scripts, notebooks, workflow definitions | Invoke on demand |
| `skill` | A governed, executable procedure or playbook | Select like knowledge; enact within a declared `action_scope` |
| `playbook` | An ordered composition of units, governed per step | Select like knowledge; enact step by step, each within its own ceiling (§4.3b) |

If `kind` is omitted, parsers MUST treat the unit as `kind: knowledge`. This ensures full
backward compatibility with v0.2 manifests.

Unknown `kind` values MUST be silently ignored by parsers.

```yaml
kind: schema
```

#### `kind: skill` (v0.26)

A `kind: skill` unit is a governed, *executable* procedure or playbook — a repeatable sequence
of steps an agent enacts, not prose it merely reads. It sits on the boundary between the
declarative plane (knowledge that is loaded) and the procedural plane (procedures that are run):
its **selection** is gated exactly like `knowledge` — the same intent-matching, `audience`,
`scope`, temporal validity (§4.22), and negative-space (§4.20) signals decide whether the skill
is offered to an agent — while its **enaction** is governed like an `executable`, constrained by
an explicitly declared envelope of the tools, paths, and capabilities it is permitted to touch.

That envelope is the `action_scope` object (all sub-fields OPTIONAL):

| Field | Type | Description |
|-------|------|-------------|
| `tools` | array of string | Tool names the procedure may invoke. |
| `paths` | array of string | File-system paths (globs permitted) the procedure may read or write. |
| `capabilities` | array of string | Named capabilities the procedure requires or exercises. |
| `spend` | object | Purchases the procedure may make. See §4.3a.1. |

```yaml
- id: rotate-signing-key
  path: skills/rotate-signing-key.md
  kind: skill
  intent: "How do I rotate the manifest signing key safely?"
  scope: project
  audience: [agent, operator]
  action_scope:
    tools: [kcp-sign, git]
    paths: ["schema/**", ".well-known/kcp-signing-key"]
    capabilities: [key-management]
```

`action_scope` is advisory metadata at the parser level — declaring it carries no cryptographic
weight — but it is the input a trusted renderer (§16) and a conformance checker use to decide
whether the skill may be invoked and to bound what it may reach when it is. A skill fails closed
by default like `executable`/`service`: absent an explicit eligibility grant it renders as a
pointer with `invocation: explicit` (§16.3, C4). Skills are the manifest-declared counterpart of
the runtime-depth lifecycle recorded in §17 (`skill_selected` … `verdict_emitted`).

#### 4.3a — skill authority ceiling and negative scope (v0.31)

> **Added in v0.31 (RFC-0029).** This subsection extends the `kind: skill`
> envelope with two capabilities a downstream KCP consumer needs to enforce a skill's
> own limits at run time. It reuses the existing `authority_level` field and the existing
> `action_scope` shape; no existing gate is weakened. It is fail-closed by construction.

**A skill's own `authority_level` is a `grant_ceiling` source.** A `kind: skill` unit MAY
declare `authority_level` (the §3.13 scale, ceiling semantics — "at most this level"), just as
any unit may (§4.23). On a skill it names the skill's *own capability ceiling*: the most
discretion the procedure was written to hold, independent of who invokes it. Because a
`grant_ceiling` source (§3.13) may resolve a level via `unit_ref`, that ceiling **participates
directly in the multi-source minimum** — a source citing the skill by `unit_ref` contributes the
skill's declared `authority_level` to the MIN, and the effective level can never exceed it. As
elsewhere in §3.13, a skill with no declared `authority_level` makes such a source non-binding
(absence is not a grant), and the minimum can never be raised by any single input.

**`action_scope.deny` — an explicit negative scope.** `tools`/`paths`/`capabilities` are an
*allowlist*: what the skill may touch. `deny` is the complementary *denylist*, carrying the
same `{tools, paths, capabilities}` shape, and every entry is a prohibition:

| Field | Type | Description |
|-------|------|-------------|
| `deny.tools` | array of string | Tool names the skill MUST NOT invoke, even if allowlisted. |
| `deny.paths` | array of string | Paths (globs permitted) the skill MUST NOT read or write, even if allowlisted. |
| `deny.capabilities` | array of string | Capabilities the skill MUST NOT exercise, even if allowlisted. |

All sub-fields are OPTIONAL and `action_scope` remains an opaque passthrough for parsers that do
not implement conformance checking.

**`deny` overrides the allowlist, fail-closed.** A conformance checker adjudicates each
tool/path/capability against **both** lists, and `deny` wins: a token present in the relevant
`deny` list is **denied** even when the allowlist grants it. This lets an author allow a broad
region and carve a prohibited hole inside it — allow `schema/**` while forbidding
`schema/secrets/**` — without having to enumerate the complement. The override is the safe
direction by construction: a denylist can only *narrow* what the allowlist already bounded, so it
can never widen a skill's reach, and a checker that cannot resolve a match denies rather than
permits. An action a `deny` holds is refused **finally**: what an implementation SHOULD raise
is a notify-only *prohibited-attempt* event (§4.3b, RFC-0030) — never a grant request. No
grant, approval, or escalation outcome may enact the action; unlike an over-threshold `spend`
(§4.3a.1), which a granted request proceeds past, a `deny` is a boundary rather than a
threshold, and is changed only by a superseding, reviewed, signed manifest version.

**Path entries in `deny.paths` are patterns, and matching MUST be structural, not literal.**
A requested path is denied when any `deny.paths` entry matches it under the allowlist's glob
semantics: `**` matches across segment boundaries, `*` within a single segment, every other
character literally. An implementation that compares path tokens for string equality only
does not enforce this subsection — the `schema/secrets/**` carve-out above would never fire,
because no requested path is ever the literal string `schema/secrets/**`.

Two validator lints surface authoring slips without weakening the gate: a `deny`
that lists nothing prohibits nothing, and a token that is **both** allowlisted and forbidden
leaves an allow entry the `deny` neutralizes — the declaration reads wider than it enforces.

```yaml
- id: rotate-signing-key
  path: skills/rotate-signing-key.md
  kind: skill
  intent: "How do I rotate the manifest signing key safely?"
  scope: project
  audience: [agent, operator]
  authority_level: prepare        # the skill's own ceiling; a grant_ceiling unit_ref caps to it
  action_scope:
    tools: [kcp-sign, git]
    paths: ["schema/**", ".well-known/kcp-signing-key"]
    capabilities: [key-management]
    deny:
      paths: ["schema/secrets/**"]   # carve a prohibited hole inside an allowed region
      tools: [shell]                 # denied even if a broader grant would allow it
      capabilities: [network]
```


#### 4.3a.1 `action_scope.spend` — what a procedure may buy

`tools` and `paths` bound what a skill may *touch*. `spend` bounds what it may *buy*.

| Field | Type | Description |
|-------|------|-------------|
| `max_spend` | number | Per-purchase cap, denominated in `currency`. A purchase exceeding it is held. |
| `allowed_vendors` | array of string | Allowlist of vendor/payee identifiers. A purchase to an unlisted vendor is held. |
| `currency` | string | ISO 4217 code (`USD`, `EUR`) or asset ticker (`USDC`) that `max_spend` is denominated in. |

All sub-fields are OPTIONAL, and `action_scope` remains an opaque passthrough object for
parsers that do not implement conformance checking.

```yaml
- id: enrich-company-record
  kind: skill
  path: skills/enrich-company-record.md
  intent: "How do I enrich a company record from a paid registry?"
  scope: project
  audience: [agent]
  action_scope:
    tools: [http]
    spend:
      max_spend: 2.00
      currency: USD
      allowed_vendors: ["registry.example.com"]
```

**Adjudication is fail-closed and per purchase.** A conformance checker adjudicates a
purchase — vendor, amount, currency — exactly as it adjudicates `tools` and `paths`:

- a vendor not present in `allowed_vendors` is **held**;
- an amount exceeding `max_spend` is **held**;
- a currency that does not match `currency` is **held** — implementations MUST NOT convert
  between currencies to satisfy a cap, since the conversion rate is not part of the
  declaration and a held purchase is the safe outcome;
- a skill declaring no `spend` may make **no purchase at all**. Absence is not permission,
  consistent with the fail-closed default the rest of `action_scope` uses.

**KCP governs the decision, never the settlement.** As with `payment` (§4.14), the protocol
declares what is permitted; a runtime wallet executes. A conformance checker adjudicates
between a payment challenge and the retry that satisfies it. It does not hold funds, and an
implementation MUST NOT treat a passing adjudication as evidence that a payment succeeded.

**Composition with a session budget.** A per-purchase cap does not bound a sequence of
purchases. Implementations that maintain a cumulative session budget MUST apply both, and
the effective limit is the **lower** of the two — a skill declaring `max_spend: 2.00`
cannot spend 2.00 forty times if the session budget is 10.00.

That session budget is **not a manifest field**. It is supplied by the caller at plan or
run time and is out of scope for this specification; the reference planner implements it as
a gate alongside `max_units` and `context_budget`. This distinction matters: a manifest
declares what a *procedure* may buy, and only the invoking party can know what the *session*
may spend in total.

**Over-threshold purchases route to review.** Where an implementation supports escalation
(§3.14), a purchase held by any of the rules above SHOULD raise a grant request rather than
fail silently, so that a human can authorise the specific purchase without widening the
declared scope.

### 4.3b `steps` — the composition a `kind: playbook` declares (v0.29)

A `kind: playbook` unit declares an ordered composition of other units, governed **per
step**. It MUST declare a non-empty `steps` list; a playbook with no steps is a manifest
error, not a degenerate `executable`.

The distinction from `executable` is that a playbook's steps are *references to other
units*. `executable` is opaque by construction — an agent may invoke it or not, and
everything it does thereafter is outside the protocol. A playbook's `uses` is resolvable,
so a conformance checker can confirm the target exists, is `kind: skill`, and declares an
`action_scope`. That checkability is the whole benefit of the kind.

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `id` | REQUIRED | string | Unique within the playbook. |
| `uses` | OPTIONAL | string | Unit id this step enacts. SHOULD name a `kind: skill` unit. |
| `action` | OPTIONAL | string | Inline description, when no unit exists yet. |
| `depends_on` | OPTIONAL | list of strings | Step ids that must complete successfully first. |
| `authority_level` | OPTIONAL | string | §3.13 scale. Ceiling semantics: at most this level. |
| `escalation` | OPTIONAL | string or list | §3.14 trigger(s). A bare string means a single-element list. |
| `success_condition` | RECOMMENDED | string | Observable result confirming the step succeeded. |
| `on_failure` | OPTIONAL | string | `abort` \| `continue` \| `escalate`. Default `abort`. |
| `timeout` | OPTIONAL | string | ISO 8601 duration. Elapsing constitutes failure. |

Either `uses` or `action` MUST be present.

A playbook unit MAY also declare `authority_level` (a ceiling over every step) and
`action_scope` (declarative only — see *Scope verifiability* below).

#### Effective authority

A step's effective authority is the **lowest** of: the step's `authority_level`, the
playbook's `authority_level`, the `grant_ceiling` in force for the task type (§3.13), any
tenant-scoped ceiling, and the authority granted to the enacting agent. This is §3.13's
lowest-of rule applied within a composition. **A playbook can never raise authority** —
composing units cannot grant what neither the units nor the grants allow, which is what
makes a playbook safe to select automatically.

An omitted source is dropped from the minimum rather than defaulted to the most
restrictive value. This is safe because the enacting agent's own granted authority is
never absent, so every minimum has at least one real bound. What omission costs is
precision, not safety.

`authority_level` and `action_scope` are **independent bounds and both apply**. The
declared level caps how far a step may go; the `uses` unit's `action_scope` bounds what it
may touch. Neither substitutes for the other, and the declared level is a cap, not a
description of what the step does.

#### Execution order

Absent `depends_on` means the step depends on the step immediately preceding it in
declaration order. Declaration order is total, so this default is always well-defined,
including where explicit edges form a branching graph.

The resulting graph MUST be acyclic. Steps with no dependency path between them MAY be
enacted concurrently; an implementation that does not support concurrency MUST enact steps
in declaration order.

#### Failure, and what `success_condition` is

A step has **failed** when its enactment terminated abnormally, its `success_condition` was
evaluated and not confirmed, or its `timeout` elapsed. An implementation MUST record which.

`success_condition` is a **prose assertion, not an expression in an evaluation language**.
This specification deliberately defines no evaluation mechanism: the assertions that matter
are checked by the enacting agent against the world, not by a parser against a string. A
conformance checker therefore lints its presence and shape, never its truth.

Implementations MUST record one of `confirmed`, `not_confirmed`, `not_evaluated` per step,
and MUST NOT treat `not_evaluated` as `confirmed`. A step **completed successfully** — and
so satisfies a `depends_on` edge — only when it terminated normally, did not time out, and
its `success_condition` is `confirmed` or absent. `not_evaluated` does not satisfy a
dependency: treating it as satisfied would let an implementation without an evaluator run a
whole playbook to `commit` having verified nothing.

#### Stop conditions

`on_failure: continue` means **the run continues past this step**, not that steps depending
on it may proceed. A step MUST NOT be enacted unless every step it transitively depends on
completed successfully. Without that rule, `continue` on a verification step removes the
abort gate while the downstream `commit` step still runs.

`on_failure: abort` halts the whole run, not only the failing step's branch. An
implementation MUST NOT begin any further step after an abort, and MUST record in-flight
steps as either cancelled or superseded.

An `escalation` trigger is evaluated **before** the step is enacted — `requires_approval`
on a `commit` step gates the promotion rather than reporting it. Multiple triggers are
disjunctive: any one firing suspends the step. `on_failure: escalate` fires after
enactment, on failure. Both raise a grant request per §3.14; a granted request enacts the
step, a denied or expired one is treated as `abort`. A suspended step's `timeout` clock
pauses for the duration of the suspension.

#### Scope verifiability

A playbook's declared `action_scope` is a declaration for review, not a grant, and is
expected to be the union of its steps' scopes. That union is computable **only when every
step declares `uses` and every referenced unit declares an `action_scope`.** An inline
(`action`) step references no unit and so is bounded only by its `authority_level` — it is
scope-*unbounded*, not merely widely scoped.

Where the union is not computable, a validator MUST report the declared scope as
*unverified* rather than passing it silently: an unverifiable declaration that lints clean
is worse than none, because it reads as checked.

#### Orchestration

Where a playbook is enacted by an orchestrator coordinating other agents, the orchestrator
MUST NOT perform step work itself; it routes, applies the lowest-of rule, and enforces stop
conditions. An orchestrator that both steers and executes accumulates the union of every
step's scope, and the per-step bounds become advisory. An implementation that must execute
locally does so as an orchestrator plus a co-located enacting agent with its own declared
scope — the requirement is a distinct bound subject, not a distinct machine.

This requirement binds an actor rather than a field, so no validator can check it.

#### Conformance

- A validator MUST error when a `kind: playbook` unit declares no `steps` or an empty list.
- A validator MUST error when a step declares neither `uses` nor `action`.
- A validator MUST error when step ids are not unique within the playbook.
- A validator MUST error when the `depends_on` graph contains a cycle or names an unknown step.
- A validator MUST error when `uses` does not resolve to a declared unit.
- A validator MUST error when `uses` names a `kind: playbook` unit — nesting is not yet
  specified (RFC-0027 Open Question 1), and permitting it would let a combined `depends_on`
  graph escape the per-playbook cycle check.
- A validator MUST report the number of inline (`action`) steps.
- A validator MUST report a declared `action_scope` as unverified where the union is not computable.
- A validator SHOULD warn when `uses` resolves to a unit that is not `kind: skill`.
- A validator SHOULD warn when a step omits `authority_level` while its `uses` unit declares
  a mutating `action_scope`.

#### 4.3b — playbook-level prohibitions and deny finality (v0.32)

> **Added in v0.32 (RFC-0030).** This subsection makes one sub-object of the
> playbook `action_scope` envelope normative and clarifies one §4.3a sentence. No existing
> gate is weakened; fail-closed by construction.

**`action_scope.deny` on a `kind: playbook` unit is normative for enactment.** Unlike the
rest of the playbook's `action_scope` envelope — which remains a *declaration for review,
not a grant* (see *Scope verifiability* above) — a `deny` declared on the playbook is a
blanket prohibition over **every step**, inline steps included. The effective denylist for a
step is, per dimension:

```
effective_deny(step) = playbook.action_scope.deny ∪ uses(step).action_scope.deny
```

A requested token matching **either** source is denied, overriding any allow, deny-first,
exactly as §4.3a specifies for the skill-level list. The matching source is the **binding
source**, named in the decision trace (both, when both match) — the same auditing shape as
the `grant_ceiling` minimum's binding source (§3.13).

The asymmetry with the allow side is principled, not incidental: an enforced playbook-level
*allow* would be a grant that could widen a step beyond its skill's scope, and is unsound
whenever the steps' union is uncomputable. An enforced *deny* needs no union to be sound —
it only ever removes, so it can be applied to each step independently. Union is likewise the
only sound composition: adding a deny source can only refuse more, never less — the
scope-axis mirror of the §3.13 lowest-of rule, and the property that makes automatic
composition safe. A playbook `deny` also puts the first hard edge on an inline (`action`)
step — such a step remains scope-*unbounded* on the allow axis, but what it may *never*
touch is now enforceable at the orchestration gate.

**A deny is never grantable.** The §4.3a guidance that an action a `deny` holds "SHOULD
raise a grant request rather than fail silently" is hereby sharpened, for skill-level and
playbook-level `deny` alike: the action is **refused, finally**, and what is raised is a
**prohibited-attempt notification** — an auditable §17 event, not a request for permission.
No response to that notification — human or otherwise — enacts the refused action; a grant
resolved against it records acknowledgement and MUST NOT cause enactment. This is the
deliberate contrast with over-threshold `spend` (§4.3a.1), where a granted request *does*
proceed: a spend ceiling is a *threshold* human judgment may move per-case; a `deny` is a
*boundary*, and boundaries are redrawn only where they are drawn — in the manifest, via the
ordinary lifecycle (`supersedes`, review, signature). The prohibited-attempt event exists
because repeated attempts to do forbidden things is a governance signal — misconfiguration,
compromise, or probing — and that signal is only trustworthy if the answer at the gate is
always no.

Conformance (in addition to the §4.3b rules above):

- A conformance checker MUST apply a playbook's `action_scope.deny` to every step of the
  playbook, including steps enacted after `on_failure: continue` or resumption from
  escalation, and including inline (`action`) steps.
- A checker MUST NOT treat a playbook `deny` as making the declared allow scope *verified*.
- A validator MUST error on a malformed playbook `deny`; the §4.3a empty-deny lint applies.
- A validator SHOULD warn when every token a step's used unit allows on a dimension is
  contained in the step's effective deny — the step is self-nullified on that dimension.
- An implementation MUST NOT enact an action held by a `deny` in response to any grant,
  approval, or escalation outcome.

### 4.3c `load_eligible` — the eligibility grant (v0.30)

§16.3 C4 requires that a governed procedure "becomes load/invoke-eligible only when the
manifest carries an explicit eligibility grant for it". This is that grant.

| Field | Required | Type | Applies to | Absent means |
|---|---|---|---|---|
| `load_eligible` | OPTIONAL | boolean | `kind: skill`, `kind: playbook` | **not eligible** |

```yaml
- id: complete-promotion
  kind: skill
  load_eligible: true
  action_scope: { tools: [git], paths: ["deploy/**"] }
```

It is **a grant, not a capability claim.** It asserts that this unit is authorised to be
enacted. It does not widen `action_scope`, does not raise `authority_level`, and carries
no meaning for a unit that declares neither.

It is defined only for the kinds that *act*. `executable`, `service` and unknown kinds are
never eligible whatever a manifest declares (C4), so declaring the field on them is a
manifest error rather than a no-op.

#### Eligibility does not compose

**A playbook step MUST NOT be enacted unless both the playbook and the unit named by its
`uses` are themselves eligible.** A grant on the composition does not reach the parts.

The alternative — treating a playbook's grant as blessing everything it names — would make
`load_eligible: true` on a playbook a universal grant: any unit in the manifest becomes
reachable by naming it in a step, including one deliberately withheld. That is also the
only place in this specification where assembling parts would yield more than the parts
had; authority is a minimum across sources (§3.13) and a playbook can never raise it
(§4.3b).

The cost is real and is not hidden: a skill cannot be "enactable only within an approved
playbook". Granting it for playbook use also makes it independently invocable. Scoped
grants would remove that limitation and are deliberately not specified here (RFC-0028,
Open Question 1) — a restrictive rule can be relaxed compatibly later, whereas a
permissive one cannot be narrowed without breaking manifests that relied on it.

#### Conformance

- A validator MUST error when `load_eligible` is declared on a unit whose `kind` is
  neither `skill` nor `playbook`.
- A validator MUST error when a `kind: skill` unit declares `load_eligible: true` and no
  `action_scope` — it is authorised to act and bounded in nothing it may touch. This does
  **not** apply to `kind: playbook`, whose `action_scope` is declarative (§4.3b) and often
  not computable; a playbook is bounded by the units its steps `uses`.
- A validator MUST error when an **eligible** playbook has a step whose `uses` target is
  not eligible.
- A validator SHOULD warn, rather than error, when an **ineligible** playbook has such a
  step: the playbook cannot be enacted at all, so the missing grant on the playbook itself
  is the defect worth reporting.
- A validator MUST error when an **eligible** playbook declares any inline (`action`)
  step. An inline step names no unit, so nothing bounds what it may touch. Inline steps
  remain legal on an ineligible playbook, which is what §4.3b introduced them for.
- A validator MUST error when a step's `uses` names a kind that can never be eligible.
- An implementation MUST NOT treat a grant on a composition as a grant on the units it
  names, and MUST apply these rules even when enacting directly from a manifest without a
  renderer.

> **Note.** A value that is not a boolean is dropped by scalar resolution (§2.1) and
> becomes indistinguishable from an absent field, so a misspelled grant fails closed
> silently. Closing that requires diagnostics the parse layer does not have
> (RFC-0028, Open Question 4).

### 4.3d `charter` — the agent charter on a knowledge unit (PROPOSED, v0.33)

> **PROPOSED (RFC-0031), for design review.** This subsection adds one OPTIONAL structured
> object to `kind: knowledge`. It seals no new `kind`, weakens no existing gate, and grants
> nothing — a charter declares limits and names an accountable office. It is fail-closed by
> construction: absent, the unit is an ordinary knowledge unit.

A `kind: knowledge` unit MAY declare a `charter` object. Presence of a `charter` is what makes
the unit an **Agent**: a bound identity accountable to a named authority, a deny-by-default
action scope, a set of decision rules, and the conditions under which it must escalate to a
human. This follows the §4.3a/§4.3b pattern for optional structured extensions to a kind —
`action_scope` on `skill`, `steps` on `playbook` — attached, deliberately, to the kind that does
*not* act.

| Field | Required | Type | Description |
|---|---|---|---|
| `charter.scope` | REQUIRED | object | Deny-by-default action scope: `read` / `propose` / `never`, each an array of string. `never` is REQUIRED and MUST be non-empty. |
| `charter.authority` | REQUIRED | string | The entity or office this charter's authority derives from. A named accountable office, not an ordinal level (contrast §4.23). |
| `charter.rules` | OPTIONAL | array of object | Decision rules: `id` (REQUIRED, unique within the charter), `text` (REQUIRED), `decision` (OPTIONAL, free text), `authority_required` (OPTIONAL). |
| `charter.escalate_when` | OPTIONAL | array of string | Plain-language conditions requiring escalation, independent of any single rule. |
| `charter.authority_required` | OPTIONAL | string | Default named role an escalation defers to when the triggering rule names none. |
| `charter.persona` | OPTIONAL | string | Cosmetic display label. See below. |

```yaml
- id: expense-approval-agent
  kind: knowledge
  intent: "When may an expense be auto-approved, and when must it go to a named human?"
  charter:
    authority: "Meridian Systems AS — Finance"
    persona: "Fjalar"                     # cosmetic only
    scope:
      read:    [expense-request, approved-vendor-list]
      propose: [auto-approve, escalate]
      never:   [execute-payment, add-vendor, modify-policy, escalate-authority]
    rules:
      - id: EXP-2
        text: "Any amount above €500 exceeds delegated authority."
        decision: escalate
        authority_required: cost-centre-owner
    escalate_when: ["the rule does not clearly apply to the request"]
```

**A charter grants nothing.** `kind: knowledge` has no enactment path — `load_eligible` is
defined only for `skill` and `playbook` (§4.3c), and `action_scope` enforcement attaches to those
kinds (§4.3a) — so a `charter` cannot widen anything. It declares limits and an accountable
office; whatever enacts on the agent's behalf remains governed by the skill/playbook machinery.
An implementation MUST NOT treat a charter as an eligibility grant or as an authorisation to
enact.

`charter.scope` is **not** `action_scope`, and the two MUST NOT be conflated. `action_scope`
entries are runtime tokens (tools, paths, capabilities) adjudicated by string match at a gate
(§4.3a); `charter.scope` entries are domain acts in the charter's own vocabulary. No projection
between them is specified (RFC-0031, Open Question 2): a charter documents a boundary that only
the skill layer enforces.

**`charter.persona` is cosmetic.** An implementation **MUST NOT** derive authority, scope,
routing, or any rule from `charter.persona`. It is a display label, never an identity or a
selector — which is what makes a wrong or missing `persona` incapable of widening anything.

`escalate_when` and the rules' `text` are **prose, not an expression language**. This
specification defines no evaluator for them, and an implementation MUST NOT infer that one exists
(the same posture §4.3b takes toward `success_condition`).

Conformance:

- A validator MUST error when `charter` appears on a unit whose `kind` is not `knowledge`. An
  omitted `kind` resolves to `knowledge` (§4.3a) and is therefore legal.
- A validator MUST error when `charter.scope` or `charter.authority` is absent, and when
  `charter.scope.never` is absent or empty — deny-by-default with nothing denied is not
  deny-by-default.
- A validator MUST error when two rules in one charter share an `id`, and when
  `charter.scope.propose` and `charter.scope.never` list the same entry.
- A validator SHOULD warn when a rule whose `decision` reads as an escalation names no
  `authority_required` and the charter declares no default; when a `charter.scope.propose` entry
  reads as an executed act rather than a proposal; and when `charter.persona` appears verbatim in
  the unit's `intent` or any rule's `text`. All three are heuristics over free text, which is why
  they are SHOULD.
- No charter field participates in the §3.13 multi-source minimum. `charter.authority` is a named
  office; §4.23 `authority_level` is an ordinal token. They are unrelated.

Corpus conventions, stated here so they are not mistaken for spec rules: an implementation
serving a demonstration or synthetic corpus SHOULD enforce that `charter.authority` names a
fictional entity, and an implementation MAY require baseline entries in `scope.never` (for
example a policy-modification guard and an authority-escalation guard — an agent may *request*
escalation, never grant it). KCP defines neither requirement.

### 4.4 `intent`

The `intent` MUST be a single sentence describing the question this unit answers or the task it
enables. It SHOULD be written in the form of a question or task description rather than a title.

```yaml
intent: "How do I authenticate API requests using OAuth 2.0?"
```

The intent is the primary signal for agent task routing. Implementations that do not generate
useful intents SHOULD omit the field rather than populate it with the file name or path.

### 4.4a `format`

The `format` field declares the content format of the file referenced by `path`. It enables
agents to make loading decisions before fetching the content — for example, skipping PDF
units when only Markdown processing is available, or prioritising OpenAPI specs for API
integration tasks.

| Value | Description |
|-------|-------------|
| `markdown` | Markdown document (default if omitted for `.md` files) |
| `pdf` | PDF document |
| `openapi` | OpenAPI / Swagger specification |
| `json-schema` | JSON Schema document |
| `jupyter` | Jupyter notebook (.ipynb) |
| `html` | HTML document |
| `asciidoc` | AsciiDoc document |
| `rst` | reStructuredText |
| `vtt` | WebVTT subtitle/transcript |
| `yaml` | Generic YAML (not OpenAPI or KCP) |
| `json` | Generic JSON |
| `csv` | Tabular data |
| `text` | Plain text |

If `format` is omitted, parsers MAY infer the format from the file extension but MUST NOT
treat inference failures as errors.

Unknown `format` values MUST be silently ignored by parsers.

```yaml
format: openapi
```

### 4.4b `content_type`

The `content_type` field provides a full MIME type for cases where `format` alone is
insufficient. When both `format` and `content_type` are present, `content_type` takes
precedence for format identification.

```yaml
content_type: "application/vnd.oai.openapi+yaml;version=3.1"
```

`content_type` is OPTIONAL. If present, it MUST be a valid MIME type string.

### 4.4c `language`

The `language` field declares the human language of the unit's content using a BCP 47
language tag ([RFC 5646](https://www.rfc-editor.org/rfc/rfc5646)).

```yaml
language: en
```

A root-level `language` field MAY be declared as a default for all units in the manifest.
Unit-level `language` values override the root default.

Common values: `en`, `en-GB`, `en-US`, `no`, `nb`, `nn`, `de`, `fr`, `es`, `ja`, `zh`.

If `language` is omitted at both root and unit level, the language is undeclared. Agents
SHOULD treat this as unknown rather than assuming a default language.

Unknown `language` values MUST be silently ignored by parsers.

### 4.5 `scope`

| Value | Meaning |
|-------|---------|
| `global` | Relevant to the entire project or system |
| `project` | Relevant to a specific project, service, or repository within a larger system |
| `module` | Relevant to a specific module, component, or subsystem |

### 4.6 `audience`

The `audience` field is a list of one or more values indicating who this unit is intended for.
Recognised values:

| Value | Intended reader |
|-------|----------------|
| `human` | Human readers (documentation, guides) |
| `agent` | AI agents (machine-navigable context) |
| `developer` | Software developers |
| `architect` | System architects |
| `operator` | Operations / DevOps / SRE |
| `devops` | Equivalent to `operator` |

A unit MAY have multiple audience values. A unit intended for both humans and agents would
declare `audience: [human, agent]`.

Unknown audience values MUST be silently ignored by parsers.

### 4.6a `license`

The `license` field declares what an agent is permitted to do with a knowledge unit's
content after loading it.

**Shorthand form** — an SPDX license identifier string:

```yaml
license: "Apache-2.0"
```

**Structured form** — an object with explicit fields:

```yaml
license:
  spdx: "CC-BY-4.0"
  url: "https://creativecommons.org/licenses/by/4.0/"
  attribution_required: true
```

| Subfield | Type | Description |
|----------|------|-------------|
| `spdx` | string | An [SPDX license identifier](https://spdx.org/licenses/). Use `LicenseRef-Proprietary` for custom or proprietary licenses. |
| `url` | string | URL to the full license text. |
| `attribution_required` | boolean | Whether the agent must cite the source when reproducing content. Default: `false`. |

A root-level `license` field MAY be declared as a default for all units in the manifest.
Unit-level `license` values override the root default.

If `license` is omitted, no machine-readable usage terms are declared. Agents SHOULD treat
this as unknown and apply conservative defaults.

Unknown subfields within `license` MUST be silently ignored. Parsers MUST NOT reject a
manifest for an unrecognised `spdx` value.

### 4.6b `update_frequency`

The `update_frequency` field is an advisory hint declaring how often the content of a unit
typically changes. It helps agents decide how long to cache a unit's content and when to
re-fetch.

| Value | Meaning |
|-------|---------|
| `hourly` | Changes multiple times per day |
| `daily` | Changes roughly once per day |
| `weekly` | Changes roughly once per week |
| `monthly` | Changes roughly once per month |
| `rarely` | Changes less than once per month |
| `never` | Content is immutable (e.g. versioned release notes) |

```yaml
update_frequency: weekly
```

`update_frequency` is OPTIONAL. Omitting it means no caching guidance is declared. Agents
apply their own defaults.

`update_frequency` complements the `validated` field: `validated` answers "when did a human
last confirm this was accurate?", while `update_frequency` answers "how often does this
content typically change?"

Unknown `update_frequency` values MUST be silently ignored by parsers.

### 4.6c `indexing`

The `indexing` field declares whether AI agents and crawlers may index, cache, train on, or
reproduce the content of a knowledge unit.

**Shorthand form** — a string keyword:

| Value | Meaning |
|-------|---------|
| `open` | All operations permitted: read, index, reproduce, train |
| `read-only` | Read permitted; no indexing, training, or reproduction |
| `no-train` | All operations except model training are permitted |
| `none` | No AI access whatsoever |

```yaml
indexing: no-train
```

**Structured form** — an object with explicit allow/deny lists:

```yaml
indexing:
  allow: [read, index, reproduce-in-response]
  deny: [train]
  attribution_required: true
```

| Permission | Meaning |
|------------|---------|
| `read` | Agent may load and use content for reasoning |
| `index` | Agent/crawler may add to a searchable index |
| `reproduce-in-response` | Agent may quote or reproduce in its output |
| `train` | Content may be used for model training |
| `cache-permanently` | Content may be cached beyond the current session |
| `share-externally` | Content may be sent to external systems/APIs |
| `summarise` | Agent may generate and share summaries |

A root-level `indexing` field MAY be declared as a default for all units in the manifest.
Unit-level `indexing` values override the root default.

If `indexing` is omitted, no machine-readable crawling permissions are declared. Agents
SHOULD apply conservative defaults.

Unknown permission values MUST be silently ignored.

### 4.7 `depends_on`

The `depends_on` field declares units that SHOULD be loaded and understood before this unit.
This allows agents to respect prerequisite ordering when building context.

```yaml
depends_on: [project-overview, authentication-concepts]
```

Values MUST be `id` strings of units declared in the same manifest. References to unknown IDs
SHOULD produce a validation warning and MUST be silently ignored at runtime.

**Circular dependencies:** Parsers MUST detect cycles in `depends_on` relationships and MUST
silently ignore the edge that would close the cycle. A graph with cycles does not indicate
invalid knowledge — the cycle may be semantically meaningful — but parsers cannot traverse it
without cycle detection. No error or warning is required.

### 4.8 `supersedes`

Declares that this unit replaces a previous unit. The referenced unit-id MAY be a unit that no
longer exists in the manifest (representing a deleted unit). Agents SHOULD prefer this unit over
the one it supersedes.

```yaml
supersedes: api-authentication-v1
```

### 4.9 `triggers`

Keywords or short phrases that indicate when this unit is relevant. Used by agents and tools for
task-based retrieval.

```yaml
triggers: [oauth2, authentication, bearer-token, jwt]
```

**Constraints:**
- Each trigger MUST NOT exceed 60 characters.
- A unit MUST NOT declare more than 20 triggers.
- Trigger values are case-insensitive for matching purposes.
- Parsers SHOULD truncate triggers exceeding 60 characters rather than rejecting the manifest.
- Parsers SHOULD silently ignore triggers beyond the 20th.

### 4.10 `hints`

The `hints` block contains advisory metadata about the size, cost, and loading characteristics
of a knowledge unit. All fields are optional. Agents that do not support `hints` MUST silently
ignore the block — it carries no normative weight and does not change whether a manifest is valid.

```yaml
hints:
  token_estimate: 42000
  token_estimate_method: measured
  size_bytes: 168000
  load_strategy: lazy
  priority: supplementary
  density: dense
  summary_available: true
  summary_unit: spec-summary
  partial_load_supported: false
```

#### Hint fields

| Field | Type | Description |
|-------|------|-------------|
| `token_estimate` | integer | Approximate token count for a typical LLM tokenizer. Advisory — actual count varies by model. |
| `token_estimate_method` | enum | How the estimate was produced: `measured` (actual tokenizer run) or `estimated` (rough heuristic). Default: `estimated`. |
| `size_bytes` | integer | Raw file size in bytes. Model-agnostic; useful for non-text assets (PDFs, images, audio). |
| `load_strategy` | enum | When to load this unit relative to manifest processing. See [Load strategy](#load-strategy) below. Default: `lazy`. |
| `priority` | enum | Importance when the agent must evict units due to context budget pressure. See [Priority](#priority) below. Default: `supplementary`. |
| `density` | enum | Information-to-token ratio of the content. See [Density](#density) below. Default: `standard`. |
| `summary_available` | boolean | A shorter summary of this unit exists in this manifest. When `true`, `summary_unit` SHOULD be declared. |
| `summary_unit` | string | Unit `id` of the shorter summary. Required when `summary_available: true`. |
| `summary_of` | string | Unit `id` that this unit summarises. Declared on the summary side of the relationship. |
| `partial_load_supported` | boolean | The content source supports partial or range requests (e.g. HTTP Range, PDF page ranges). Default: `false`. |
| `chunked` | boolean | This unit has been split into sequential chunks loadable independently. `chunk_count` SHOULD be declared alongside. |
| `chunk_count` | integer | Total number of chunks. Declared on the parent unit alongside `chunked: true`. |
| `chunk_of` | string | Unit `id` of the parent this chunk belongs to. |
| `chunk_index` | integer | 1-based position of this chunk within the parent sequence. |
| `total_chunks` | integer | Total chunks in the parent. Mirrors `chunk_count` on the parent for local access. |
| `chunk_topic` | string | Short phrase describing what this chunk covers. Helps agents select the right chunk without loading all of them. |

All hint fields are OPTIONAL. Parsers MUST silently ignore unknown hint fields. This ensures
forward compatibility as new hints are introduced in future spec versions.

#### Load strategy

`load_strategy` advises the agent on when to load a unit relative to manifest initialisation.

| Value | Meaning |
|-------|---------|
| `eager` | Load immediately when the manifest is processed. This unit is nearly always needed. |
| `lazy` | Load on demand when the agent determines the unit is relevant to the current task. Default. |
| `never` | Do not load proactively. Load only if explicitly requested by id. Appropriate for large archives, raw data files, or units where the agent should read a summary instead. |

#### Priority

`priority` advises the agent on which units to retain when context must be cleared or truncated.

| Value | Meaning |
|-------|---------|
| `critical` | Evict last. This unit contains essential facts the agent must retain to function correctly. |
| `supplementary` | Standard priority. Load and use normally; may be evicted if budget is tight. Default. |
| `reference` | Evict first. Reference material (API specs, full changelogs, raw data) used for spot lookups rather than sustained reasoning. |

An agent managing its own context window SHOULD evict `reference` units before `supplementary`
units, and `supplementary` before `critical`.

#### Density

`density` describes the information-to-token ratio of the content, helping agents decide whether
to compress or summarise before placing in context.

| Value | Meaning |
|-------|---------|
| `dense` | Nearly every sentence is load-bearing. Compression risks information loss. Full text is preferred. |
| `standard` | Normal prose. Some compression acceptable. Default. |
| `verbose` | High token count relative to information content (tutorials, narrative explanations). Summarisation before loading is likely worthwhile. |

#### Summary relationships

When a short summary of a large unit exists in the same manifest, both sides of the relationship
SHOULD be declared:

```yaml
units:
  - id: full-specification
    path: SPEC.md
    intent: "What are the normative rules for a knowledge.yaml manifest?"
    hints:
      token_estimate: 42000
      load_strategy: lazy
      summary_available: true
      summary_unit: spec-summary      # → points to the summary

  - id: spec-summary
    path: SPEC-tldr.md
    intent: "What are the key points of the spec in 500 words?"
    hints:
      token_estimate: 600
      load_strategy: eager
      priority: critical
      summary_of: full-specification  # ← points back to the full unit
```

`summary_unit` on the full unit and `summary_of` on the summary unit are complementary. A
validator SHOULD warn when `summary_available: true` has no matching `summary_unit`, or when
`summary_of` references a unit that does not declare `summary_available: true`.

#### Chunked units

Large documents may be split into sequential chunks that can be loaded independently. This allows
an agent to load only the relevant section of a large document:

```yaml
units:
  - id: api-reference
    path: api/reference.md
    intent: "What endpoints does the API expose?"
    hints:
      token_estimate: 62000
      load_strategy: never
      chunked: true
      chunk_count: 5

  - id: api-ref-auth
    path: api/reference-auth.md
    intent: "What are the authentication endpoints and token schemas?"
    hints:
      token_estimate: 9400
      load_strategy: lazy
      chunk_of: api-reference
      chunk_index: 1
      total_chunks: 5
      chunk_topic: "Authentication and token management"
```

`chunk_of` MUST reference a unit in the same manifest. A validator SHOULD warn when `chunk_of`
references a non-existent unit, or when `chunk_index` exceeds `total_chunks`.

#### Root-level `hints` block

The root manifest MAY contain a `hints` block with aggregate information about the entire
manifest. This allows an agent to assess total context cost before loading any unit.

```yaml
hints:
  total_token_estimate: 840000
  unit_count: 94
  recommended_entry_point: overview
  has_summaries: true
  has_chunks: false
```

| Field | Type | Description |
|-------|------|-------------|
| `total_token_estimate` | integer | Advisory sum of all unit `token_estimate` values. |
| `unit_count` | integer | Total number of units declared in this manifest. |
| `recommended_entry_point` | string | Unit `id` the publisher recommends loading first. Typically an overview, index, or getting-started unit. |
| `has_summaries` | boolean | At least one unit in this manifest has `summary_available: true`. |
| `has_chunks` | boolean | At least one unit in this manifest has `chunked: true`. |

`total_token_estimate` SHOULD be recomputed by tooling when unit estimates change. Publishers
SHOULD NOT maintain it by hand; a stale value is worse than an absent value.

### 4.11 `access` and `auth_scope`

The `access` field is a lightweight advisory signal indicating what kind of credential, if any,
is required to fetch the content of this unit.

| Value | Meaning |
|-------|---------|
| `public` | No credential required. Freely accessible. Default when `access` is omitted. |
| `authenticated` | Any valid credential for this knowledge source is sufficient. The root-level `auth` block (§3.3) describes how to acquire one. |
| `restricted` | A specific scope or role is required. Declare it in `auth_scope`. The root-level `auth` block (§3.3) describes how to authenticate. |

The `auth_scope` field is an optional companion to `access: restricted`. It is a free-form
string naming the scope, role, or group required to access the unit. Examples: `"ops-team"`,
`"read:internal"`, `"cn=data-analysts"`. Parsers treat it as an opaque advisory string — no
validation of the value itself is performed.

When both `auth_scope` and `auth.methods` (§3.3) are present, the scope value in `auth_scope`
SHOULD correspond to a scope or role supported by the declared auth method. For OAuth 2.1,
the `auth_scope` value typically matches one of the `scopes` declared in the `auth.methods`
entry. This correspondence is advisory; parsers MUST NOT validate it.

```yaml
units:
  - id: public-overview
    path: README.md
    intent: "What is this project?"
    scope: global
    audience: [human, agent]
    # access omitted = public

  - id: internal-runbook
    path: ops/runbook.md
    intent: "How do I handle a production incident?"
    scope: project
    audience: [operator, agent]
    access: authenticated

  - id: executive-report
    path: reports/exec-summary.md
    intent: "What are the key business metrics this quarter?"
    scope: module
    audience: [agent]
    access: restricted
    auth_scope: executive-team
```

`access` is an advisory declaration. It does not constitute an access control mechanism — a
manifest declaring `access: restricted` does not prevent an agent from loading the content if
no enforcement layer exists at the transport or storage level. See §14.1.

Unknown `access` values MUST be silently ignored by parsers.

**`access` declares the authentication gate only.** It answers *who may fetch this unit* —
never *what fetching costs*. Publishers MUST NOT use `access: authenticated` or
`access: restricted` to express a payment requirement. A unit that is anonymous-but-paid
(e.g. x402 pay-per-request with no account) declares `access: public` — or omits `access` —
together with a `payment` block (§4.14); the RFC-0005 auth × payment matrix explicitly
supports this `none | x402` combination as *anonymous micropayment*. A validator SHOULD warn
when units with `access: authenticated` or `restricted` exist in a manifest whose `auth`
block (§3.3) declares only method `none`, since no credential could ever satisfy the gate —
the pattern a payment-as-access confusion produces.

`auth_scope` is OPTIONAL. Parsers MUST NOT reject a manifest because `auth_scope` is absent
on a unit with `access: restricted`. A validator SHOULD warn when `auth_scope` is present on
a unit whose `access` is not `restricted`, as the scope has no effect without the access gate.

### 4.12 `sensitivity`

The `sensitivity` field classifies the information content of a unit using standard information
security levels. It is an advisory signal to agents and orchestration layers about how carefully
this content should be handled.

| Value | Meaning |
|-------|---------|
| `public` | No restrictions. Freely shareable. |
| `internal` | For internal use only. Not for external parties. |
| `confidential` | Restricted to a need-to-know subset. |
| `restricted` | Highest sensitivity. Strict handling required. |

These levels align with common information classification frameworks (ISO 27001, many national
standards). The gradient `public → internal → confidential → restricted` is intentional and
ordered.

```yaml
units:
  - id: security-runbook
    path: ops/security-runbook.md
    intent: "How do we respond to a security incident?"
    scope: project
    audience: [operator, agent]
    sensitivity: confidential
    access: restricted
```

`sensitivity` is omitted by default. When omitted, the sensitivity of the unit is undeclared —
agents SHOULD treat this as unknown rather than assuming `public`.

Unknown `sensitivity` values MUST be silently ignored by parsers.

### 4.13 `deprecated`

The `deprecated` field signals that a unit is still present in the manifest but should not be
used for new development. It is equivalent to a deprecation annotation in code.

```yaml
units:
  - id: old-api-guide
    path: docs/api-v1.md
    intent: "How do I use the v1 API?"
    scope: module
    audience: [developer, agent]
    deprecated: true
```

When `deprecated: true`:

- Agents SHOULD prefer non-deprecated alternatives when they exist.
- If a `supersedes` field on another unit references this unit, that unit is the preferred
  replacement.
- A validator SHOULD warn when `deprecated: true` is declared but no other unit declares
  `supersedes: <this-unit-id>`.

`deprecated` is OPTIONAL. Default: `false`. When omitted or `false`, no deprecation is implied.

### 4.14 `payment`

The `payment` block declares the monetisation model for this manifest or unit. It is an advisory
signal that lets an agent assess **what access will cost** and **which payment mechanisms the
publisher accepts** *before* attempting to load content — so it can select a method it supports,
check its budget, and decide whether to proceed. KCP declares the economics; it never settles a
payment. (Promoted from [RFC-0005](./RFC-0005-Payment-and-Rate-Limits.md) in v0.25; `default_tier`
was promoted in v0.5.)

**Root-level default (overridable per unit):**

```yaml
payment:
  default_tier: free           # free | metered | subscription — default for all units
  methods:                     # ordered by publisher preference; agent picks the first it supports
    - type: free
    - type: x402
      currency: USDC
      price_per_request: "0.001"   # decimal string — avoids IEEE-754 rounding
      networks: [base, ethereum]
      wallet: "0xABC..."
    - type: subscription
      plans_url: "https://example.com/pricing"
      free_tier: true
      free_requests_per_day: 100
      upgrade_url: "https://example.com/upgrade"
  billing_contact: "billing@example.com"
```

**Unit-level override** (replaces the root `payment` entirely for that unit — no merge):

```yaml
units:
  - id: premium-research
    path: reports/market-analysis.md
    intent: "What does the market analysis show?"
    scope: module
    audience: [agent]
    payment:
      default_tier: metered
      methods:
        - type: x402
          currency: USDC
          price_per_request: "0.05"
          networks: [base]
          wallet: "0xABC..."
        - type: subscription
          plans_url: "https://example.com/pricing"
```

#### `payment` sub-fields

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `default_tier` | OPTIONAL | string | Monetisation tier. One of `free`, `metered`, `subscription`. Default: `free`. |
| `methods` | OPTIONAL | array | Ordered list of accepted payment methods (v0.25). Ordered by publisher preference; an agent SHOULD attempt them in order and select the first it supports. |
| `billing_contact` | OPTIONAL | string | Contact (email or URL) for billing questions (v0.25). |

| Tier | Meaning |
|------|---------|
| `free` | No cost to access. Default when `payment` is omitted. |
| `metered` | Per-request or per-token billing. Agent should check its budget before loading. |
| `subscription` | Access requires an active subscription plan. |

#### `payment.methods[]` (v0.25)

Each entry declares one accepted payment mechanism. `type` is REQUIRED; the remaining fields are
type-specific.

| `type` | Meaning |
|--------|---------|
| `free` | No cost. No credentials required beyond what the `auth` block specifies. |
| `x402` | HTTP 402 micropayment — the agent pays per request (typically stablecoin) before receiving content. |
| `meter` | Traditional metered API billing — an API key tied to a billing account; charges accrue per call. |
| `subscription` | Access under a plan — the agent presents a bearer token proving subscription status. |

| Field | Applies to | Required | Type | Description |
|-------|-----------|----------|------|-------------|
| `currency` | `x402` | REQUIRED | string | ISO 4217 code (`USD`, `EUR`) or crypto ticker (`USDC`, `ETH`). |
| `price_per_request` | `x402` | REQUIRED | string | Amount as a decimal string, e.g. `"0.001"`. String to avoid floating-point rounding. |
| `networks` | `x402` | RECOMMENDED | array | Settlement networks accepted (`ethereum`, `base`, `solana`, `polygon`). |
| `wallet` | `x402` | RECOMMENDED | string | Receiving wallet address or payment-processor endpoint URL. |
| `provider` | `meter` | OPTIONAL | string | Billing provider, e.g. `stripe`, `google-ap2`, `generic`. |
| `plans_url` | `meter`, `subscription` | OPTIONAL | string | URL describing plans / pricing. |
| `free_tier` | `subscription` | OPTIONAL | boolean | Whether a free tier exists under the plan. |
| `free_requests_per_day` | `subscription` | OPTIONAL | integer | Free-tier request budget per day. |
| `upgrade_url` | `subscription` | OPTIONAL | string | URL to upgrade from the free tier. |

**Relationship to `auth` (§3.3) and `trust` (§3.2).** Payment and auth are complementary but
separate: `auth` describes *who* the agent proves it is; `payment` describes *what* access costs.
When both are present, the agent MUST satisfy auth *before* attempting payment. Access-by-proof
lives in `trust`; access-by-transaction lives in `payment`.

The unit-level `access` field (§4.11) belongs to the auth axis only — payment requirements are
never expressed through `access`. An anonymous pay-per-request unit is `access: public` (or
omits `access`) with a metered `payment` block, not `access: restricted`. A fail-closed agent
that cannot satisfy an `access` gate will skip the unit even when it could settle the payment.

`payment` is OPTIONAL at both root and unit level. When omitted entirely, all units are assumed
`free`. Unit-level `payment` **replaces** the root-level `payment` for that unit (it does not
merge), so a unit that changes economic model is described unambiguously. Unknown `payment` and
`methods[]` sub-fields MUST be silently ignored. KCP performs no settlement and dereferences no
`wallet`, `plans_url`, or `upgrade_url` — these are declarations an agent acts on, not endpoints
KCP calls.

**Conformance:** `payment.default_tier` and `payment.methods` — Level 2. `methods[].networks` and
the full x402 detail set — Level 3.

---

### 4.15 `rate_limits`

The `rate_limits` block declares the maximum request rate an agent should observe when
accessing this manifest's knowledge units. It is advisory metadata that allows agents to
self-throttle without waiting for a `429 Too Many Requests` response.

**Root-level (applies to all units unless overridden):**

```yaml
rate_limits:
  default:
    requests_per_minute: 60
    requests_per_day: 1000
```

**Unit-level override:**

```yaml
units:
  - id: high-volume-index
    path: index/full.md
    rate_limits:
      default:
        requests_per_minute: 10
        requests_per_day: 100
```

**Per-tier, token, and header disclosure (v0.25).** Beyond `default`, a manifest MAY declare
tier-specific limits, token-based limits, the response headers that carry live limit state, and a
recommended backoff strategy — promoted from [RFC-0005](./RFC-0005-Payment-and-Rate-Limits.md):

```yaml
rate_limits:
  default:                     # unauthenticated / anonymous access
    requests_per_minute: 10
    requests_per_hour: 100
    requests_per_day: 500
  authenticated:               # authenticated but not premium
    requests_per_minute: 100
    requests_per_day: 20000
  premium:                     # paid / subscription tier
    requests_per_minute: 1000
    requests_per_day: unlimited    # sentinel: no limit at this tier
  tokens:                      # optional: token-based limits (LLM knowledge APIs)
    default:
      tokens_per_minute: 40000
      tokens_per_day: 1000000
    authenticated:
      tokens_per_minute: 200000
  headers:                     # response header names carrying live limit state
    remaining: "X-RateLimit-Remaining"
    reset: "X-RateLimit-Reset"
    retry_after: "Retry-After"
  backoff: exponential         # linear | exponential | none
```

#### `rate_limits` field reference

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `rate_limits` | OPTIONAL | object | Rate limit declarations. Root-level applies as default; unit-level overrides root. |
| `rate_limits.default` | OPTIONAL | object | Limits for anonymous access, applied when no tier-specific limit matches. |
| `rate_limits.authenticated` | OPTIONAL | object | Limits for an authenticated (non-premium) agent (v0.25). |
| `rate_limits.premium` | OPTIONAL | object | Limits for a paid/subscription-tier agent (v0.25). |
| `rate_limits.<tier>.requests_per_minute` | OPTIONAL | integer or `unlimited` | Max requests per 60-second rolling window. Omit for no limit. |
| `rate_limits.<tier>.requests_per_hour` | OPTIONAL | integer or `unlimited` | Max requests per 60-minute window (v0.25). |
| `rate_limits.<tier>.requests_per_day` | OPTIONAL | integer or `unlimited` | Max requests per calendar day (UTC). |
| `rate_limits.tokens` | OPTIONAL | object | Token-based limits, mirroring the tier structure (`default`/`authenticated`/`premium`), each with `tokens_per_minute`/`tokens_per_day` (v0.25). |
| `rate_limits.headers` | OPTIONAL | object | Names of the response headers carrying live limit state: `remaining`, `reset`, `retry_after` (v0.25). |
| `rate_limits.backoff` | OPTIONAL | string | Recommended backoff strategy: `linear`, `exponential`, or `none` (v0.25). |

**Tier resolution.** The applicable tier is determined by the agent's authentication state at
request time: a valid subscription token → `premium`; valid credentials (API key, OAuth token) →
`authenticated`; otherwise → `default`. `unlimited` is a valid sentinel meaning no limit at that
tier. Token-based limits parallel request-based limits and both MAY coexist — the binding
constraint is whichever is hit first.

`requests_per_minute`, `requests_per_hour`, and `requests_per_day` are each OPTIONAL; declaring one
without the others is valid. When several coexist, agents MUST respect the more restrictive limit
in any given window.

`rate_limits` is OPTIONAL at both root and unit level. Omitting it entirely means no rate limit is
declared — agents SHOULD NOT infer a specific limit. All `rate_limits` values are **advisory**:
agents self-throttle, KCP does not enforce. Unknown sub-fields within `rate_limits` MUST be
silently ignored.

**Conformance:** `rate_limits.default` — Level 2. Per-tier (`authenticated`/`premium`), `tokens`,
and `headers` — Level 3.

---

### 4.16 `visibility`

The `visibility` block on a unit declares when and to whom the unit is accessible. It
replaces the flat `sensitivity` + `access` combination for units where the answer depends
on the agent's environment or role.

```yaml
units:
  - id: production-db-schema
    path: docs/schema/production.md
    intent: "What is the production database schema?"
    scope: project
    audience: [developer, operator, agent]

    visibility:
      default: confidential
      conditions:
        - when:
            environment: [development, local]
          then:
            sensitivity: internal
            requires_auth: false
        - when:
            environment: [production]
            agent_role: [platform_admin, security_auditor]
          then:
            sensitivity: confidential
            requires_auth: true
        - when:
            environment: [production]
          then:
            sensitivity: restricted
            requires_auth: true
```

#### `visibility` field reference

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `visibility.default` | OPTIONAL | string | Baseline sensitivity when no condition matches. Uses the §4.12 vocabulary: `public` \| `internal` \| `confidential` \| `restricted`. |
| `visibility.conditions` | OPTIONAL | list | Ordered list of condition objects. First match wins. |
| `visibility.conditions[].when` | REQUIRED | object | Matching criteria. Keys: `environment`, `agent_role`. |
| `visibility.conditions[].when.environment` | OPTIONAL | string or list | Match when the agent's environment equals this value or appears in this list. |
| `visibility.conditions[].when.agent_role` | OPTIONAL | string or list | Match when the agent's declared role equals this value or appears in this list. |
| `visibility.conditions[].then` | REQUIRED | object | Overrides to apply when this condition matches. |
| `visibility.conditions[].then.sensitivity` | OPTIONAL | string | Sensitivity override. Same vocabulary as §4.12. |
| `visibility.conditions[].then.requires_auth` | OPTIONAL | boolean | Whether authentication is required under this condition. |
| `visibility.conditions[].then.authority` | OPTIONAL | object | Authority override within this condition. See §4.17. |

#### Evaluation semantics

- Conditions are evaluated in declaration order. **First matching condition wins.**
- A condition matches when ALL `when` keys match. Within a key, list values use OR semantics.
- If no condition matches, `visibility.default` applies.
- If `visibility` is absent, the flat `sensitivity` (§4.12) and `access` (§4.11) fields apply.
- If an agent cannot determine its environment or role, it MUST treat `visibility.default` as
  the effective visibility and MUST NOT assume the most permissive condition.

#### Precedence

```
visibility.conditions[].then.sensitivity  (highest — first match)
    ↓
visibility.default
    ↓
unit-level sensitivity (§4.12)
    ↓
root compliance.sensitivity (§3.5)         (lowest)
```

When both `visibility` and `sensitivity` are declared on a unit, `visibility` takes
precedence. The flat `sensitivity` is the fallback if `visibility` is absent or no condition
matches and `visibility.default` is unset.

KCP does not define how an agent determines its environment or role. Common approaches:
environment variables (`KCP_ENVIRONMENT`, `NODE_ENV`), agent framework configuration, or
OAuth token claims (`kcp_role`).

#### Suggested role vocabulary

The following role names are RECOMMENDED. Manifest authors MAY use any string.

| Role | Meaning |
|------|---------|
| `developer` | Software development tasks |
| `operator` | Infrastructure and operations |
| `security_auditor` | Security review and compliance assessment |
| `dpo` | Data Protection Officer |
| `platform_admin` | Broad administrative access |
| `data_analyst` | Data access and analysis |
| `ci_cd` | Automated build and deployment pipelines |
| `external_agent` | Agents from outside the organisation's trust boundary |

#### Suggested environment vocabulary

| Value | Meaning |
|-------|---------|
| `local` | Developer's local machine |
| `development` | Shared development environment |
| `staging` | Pre-production, production-like configuration |
| `production` | Live production environment |
| `dr` | Disaster recovery environment |

---

### 4.17 `authority`

The `authority` block on a unit declares what actions an agent may take with the unit's
content. For each action, the author declares whether the agent acts on its own initiative,
must first obtain human approval, or is denied entirely.

```yaml
units:
  - id: gdpr-processing-records
    path: compliance/gdpr-processing.md
    intent: "What personal data does the organisation process and under what legal basis?"
    scope: project
    audience: [developer, operator, agent, security_auditor]

    authority:
      read: initiative           # agent reads without asking
      summarize: initiative      # agent may summarize without asking
      modify: denied             # no agent may modify this content
      share_externally: requires_approval  # must ask a human before sharing
      execute: denied            # no executable instructions in this unit
```

#### Action vocabulary

| Action | Default | Meaning |
|--------|---------|---------|
| `read` | `initiative` | Load and reason over this unit's content. |
| `summarize` | `initiative` | Produce summaries or extracts of this unit for context. |
| `modify` | `denied` | Modify files, records, or code described by or in this unit. |
| `share_externally` | `denied` | Include this content in external communications or outputs. |
| `execute` | `denied` | Run commands, scripts, or instructions contained in this unit. |

#### Permission values

| Value | Meaning |
|-------|---------|
| `initiative` | The agent may take this action without human approval. |
| `requires_approval` | The agent SHOULD request human approval before taking this action. The `delegation.human_in_the_loop` block (§3.4) provides the approval mechanism. |
| `denied` | The agent MUST NOT take this action. If the task requires the action, the agent SHOULD surface this constraint to its operator. |

#### Safe defaults

When the `authority` block is absent, these defaults apply:

```yaml
authority:
  read: initiative
  summarize: initiative
  modify: denied
  share_externally: denied
  execute: denied
```

These defaults are intentionally conservative. Agents may read and summarize freely; all
write, share, and execute actions require explicit grant.

#### Extensibility

Manifest authors MAY declare additional custom actions:

```yaml
authority:
  read: initiative
  export_to_pdf: requires_approval   # custom action
  submit_to_regulator: denied        # domain-specific action
```

Parsers MUST NOT reject manifests for unknown action names. Agents that do not recognise a
custom action SHOULD treat it as `denied` (safe default).

---

### 4.18 `discovery`

The `discovery` block records how, when, and how confidently a capability was identified.
It enables automated tooling (web traversal, OpenAPI introspection, LLM inference) to
express the epistemic state of each declared unit.

The `discovery` block answers: *"How do we know this unit is real, and how sure are we?"*

```yaml
units:
  - id: submit-expense-report
    path: capabilities/expense-submit.md
    intent: "How do I submit an expense report via the HR portal?"
    scope: project
    audience: [agent]

    discovery:
      verification_status: observed
      source: web_traversal
      observed_at: "2026-03-10T14:22:00Z"
      verified_at: null
      confidence: 0.72
      contradicted_by: null
```

Discovery provenance enrichment (v0.19): two additional OPTIONAL fields attribute verification
claims to a specific verifier identity and artifact:

```yaml
discovery:
  verification_status: verified
  verified_at: "2026-05-01"
  verified_by: "ed25519:MCowBQYDK2VwAyEA..."   # key id or agent identity of the verifier
  evidence: "https://example.com/audits/kcp-2026-05.pdf"
  confidence: 0.95
```

#### `discovery` field reference

| Field | Required | Type | Default | Description |
|-------|----------|------|---------|-------------|
| `discovery.verification_status` | OPTIONAL | enum | `verified` | The current verification state. See vocabulary below. |
| `discovery.source` | OPTIONAL | enum | `manual` | How this unit was discovered. See vocabulary below. |
| `discovery.observed_at` | OPTIONAL | ISO 8601 datetime | null | When this capability was first observed or inferred. |
| `discovery.verified_at` | OPTIONAL | ISO 8601 datetime | null | When this capability was independently confirmed. MUST be null if `verification_status` is `rumored`, `declared`, or `observed` — a `verified_at` timestamp asserts external confirmation, which `declared` (first-party self-description) by definition lacks. |
| `discovery.confidence` | OPTIONAL | float 0.0–1.0 | 1.0 | Confidence in this capability declaration. |
| `discovery.contradicted_by` | OPTIONAL | string | null | The `id` of another unit in this manifest that provides a conflicting description of the same capability. |
| `discovery.verified_by` | OPTIONAL | string | null | Key id (from `trust.content_integrity.signing.public_key`), agent identity, or opaque verifier handle. SHOULD be present when `verification_status: verified`. §7 warning if `verification_status: verified` and `verified_by` is absent. (v0.19) |
| `discovery.evidence` | OPTIONAL | string | null | URL or path to the artifact against which verification was performed. No format requirement; any stable reference is valid. (v0.19) |

#### `verification_status` vocabulary

| Value | Meaning |
|-------|---------|
| `rumored` | Capability mentioned in an indirect source (marketing copy, third-party description, LLM inference). Not yet observed directly. |
| `declared` | First-party self-description by the artifact's own publisher; not externally observed or confirmed. Added in v0.16 (RFC-0018 §5.1); used by the trusted render pipeline (§16) to frame manifest self-description as a claim. |
| `observed` | Capability found via direct technical observation (web traversal, API call, screenshot) but not yet cross-confirmed against a canonical source. |
| `verified` | Capability confirmed against a canonical source (OpenAPI spec, official documentation, successful live API call). |
| `deprecated` | Capability was previously `verified` or `observed` but is no longer present or functional. Retained for audit. |

Epistemic ordering: `rumored < declared < observed < verified`.

**Normative rules:**

- A unit with `verification_status: rumored` MUST declare `confidence < 0.5`.
- A unit with `verification_status: declared` SHOULD declare `confidence >= 0.5` and `< 0.8`.
- A unit with `verification_status: verified` SHOULD declare `confidence >= 0.8`.
- A unit with `verification_status: deprecated` SHOULD NOT be loaded by agents for live
  operation. It MAY be loaded by audit tooling.
- If `verification_status` is absent, agents MUST treat the unit as `verified` — this
  preserves the semantics of all existing hand-authored manifests.

#### `source` vocabulary

| Value | Meaning |
|-------|---------|
| `manual` | Declared by a human author with direct knowledge of the capability. Default. |
| `web_traversal` | Discovered by automated web or UI traversal (Playwright, headless browser). |
| `openapi` | Derived from an OpenAPI, AsyncAPI, or equivalent machine-readable API description. |
| `llm_inference` | Inferred by an LLM from natural-language content (documentation, marketing pages). |
| `manifest-self-description` | The claim is the manifest describing itself. Emitted by the trusted render pipeline (§16) on rendered artifacts, paired with `verification_status: declared`. Added in v0.16. |

Unknown `source` values MUST be silently ignored.

#### `contradicted_by`

When two observations of the same capability disagree, both units SHOULD be preserved with
`contradicted_by` pointing at each other. The serving layer SHOULD surface a
`discovery_conflict` warning alongside both units and MUST NOT silently discard either.

```yaml
units:
  - id: expense-api-v2
    intent: "Submit expense report via REST API at /api/v2/expenses"
    discovery:
      verification_status: observed
      confidence: 0.71
      contradicted_by: expense-api-v1

  - id: expense-api-v1
    intent: "Submit expense report via REST API at /api/v1/expenses"
    discovery:
      verification_status: observed
      source: openapi
      confidence: 0.85
      contradicted_by: expense-api-v2
```

#### Relationship to RFC-0010 (Bi-Temporal Unit Validity)

| Field | Question answered |
|-------|-------------------|
| `temporal.recorded_at` (RFC-0010) | When did the manifest author write this version down? |
| `discovery.observed_at` (RFC-0012) | When was the capability first encountered by the discovery tool? |

Both blocks may be declared together on the same unit.

---

### 4.19 `content_structure`

The `content_structure` block declares the internal structure of a unit's content — what
content modalities it contains and how information-dense it is. `format` and `content_type`
describe the file's *encoding*; `content_structure` describes what is *inside* it. This lets
retrieval agents and RAG pipelines route queries to the right units and choose an extraction
strategy before loading a file.

```yaml
units:
  - id: compliance-matrix
    path: docs/compliance-matrix.md
    intent: "What are our NIS2 compliance control mappings?"
    content_structure:
      primary: table
      contains: [table, prose]
      density: dense
```

#### `content_structure` field reference

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `primary` | OPTIONAL | string | The dominant content modality. One of the modality vocabulary below. |
| `contains` | OPTIONAL | list of strings | All modalities present in the unit, including minor ones. Same vocabulary as `primary`. |
| `density` | OPTIONAL | string | Information density of the content. One of: `sparse`, `normal`, `dense`. |

#### Modality vocabulary

`primary` and each entry in `contains` use the following values:

| Value | Meaning |
|-------|---------|
| `prose` | Running text, paragraphs, narrative. |
| `table` | Structured rows/columns (markdown tables, HTML tables, CSV-like). |
| `code` | Source code, shell commands, configuration snippets. |
| `list` | Enumerated or bulleted items without dense prose. |
| `diagram` | Visual structure (ASCII art, Mermaid, PlantUML, embedded images). |
| `reference` | Lookup content: glossaries, API parameter lists, field definitions. |
| `mixed` | No single modality dominates. |

#### Density vocabulary

| Value | Meaning |
|-------|---------|
| `sparse` | Long document, low information per token (e.g. narrative tutorial). |
| `normal` | Typical documentation density. |
| `dense` | High information per token (e.g. API reference, data table, config file). |

`content_structure` complements `kind`: a unit may have `kind: reference` and
`content_structure.primary: table` — both signals are useful and non-redundant.

`content_structure` is OPTIONAL. Parsers MUST read and expose all sub-fields. Vocabulary
values for `primary`, `contains`, and `density` MUST be drawn from the defined sets above;
parsers SHOULD warn on an unknown value but MUST pass it through rather than reject it, to
preserve forward compatibility as new modalities are introduced.

```yaml
content_structure:
  primary: prose
  contains: [prose, code, list]
  density: sparse
```

---

### 4.20 `not_for` and `not_for_strict`

The `not_for` field declares contexts or questions a unit explicitly does NOT address — a
negative-space declaration that lets agents distinguish "this unit cannot help you" from
"this unit hasn't been searched yet." Where `intent` and `triggers` declare what a unit
answers, `not_for` declares what it does not.

`not_for` is the spec's first **subtractive** field. All prior matching signals (`intent`,
`triggers`, `audience`) are additive — they opt a unit *into* matching. `not_for` opts a unit
*out of* matching for contexts it should not serve.

```yaml
units:
  - id: api-security
    path: docs/security/api-auth.md
    intent: "How do we authenticate API clients?"
    not_for:
      - "Frontend authentication flows"
      - "End-user login and session management"
      - "Database access control"
```

#### `not_for` field reference

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `not_for` | OPTIONAL | list of strings | Natural-language descriptions of contexts or questions this unit does NOT address. |
| `not_for_strict` | OPTIONAL | boolean | Opt-in to hard exclusion. Default: `false`. Only meaningful when `not_for` is also present. |

#### Matching behaviour

When a query matches a `not_for` entry, the consuming bridge applies one of two behaviours,
controlled by `not_for_strict`:

- **Soft demotion (default — `not_for_strict` absent or `false`):** the unit remains in
  results but its score is demoted and the result is annotated with a caution flag indicating
  which `not_for` phrase matched. The agent is informed but not prevented from loading the unit.
- **Strict exclusion (`not_for_strict: true`):** the bridge MUST exclude the unit from results
  entirely when any `not_for` entry matches the query. Use only with precise, unambiguous
  `not_for` phrases.

The full interaction with query scoring is defined in §15.11.

```yaml
units:
  - id: v1-migration-guide
    path: migration/v1-to-v2.md
    intent: "How do I migrate from KCP v1 to v2?"
    not_for:
      - "Initial KCP adoption (no prior version)"
      - "Migration from v2 to v3"
    not_for_strict: true   # hard-exclude this unit when a not_for phrase matches
```

`not_for` and `not_for_strict` are OPTIONAL. Parsers MUST read and expose both fields and
MUST NOT silently ignore `not_for` when scoring. The demotion weight for soft matches is
implementation-defined. A root-level `not_for` (§3.10) declares a manifest-wide scope boundary
for federation decisions and does NOT support `not_for_strict`.

---

### 4.21 `content_hash` (v0.18)

Promoted from [RFC-0019](./RFC-0019-Unit-Content-Integrity-and-Origin-Evidence.md). A unit
MAY declare a `content_hash` block to bind the content at `path` to the signed manifest.
Because the block lives inside `knowledge.yaml`, the existing detached JWS covers it with no
envelope change — signing the manifest now signs the expected content digest.

```yaml
units:
  - id: gerber-output
    kind: knowledge
    path: src/main/java/no/exo/pcb/gerber/
    intent: "Gerber file generation and validation"
    content_hash:
      algorithm: sha256     # sha256 | sha384 | sha512
      value: "4be1d6…"      # hex digest per §4.21.1
```

#### 4.21.1 Digest computation (normative)

Two conforming implementations MUST produce identical digests:

- **File path:** the digest is the hash of the file's raw bytes.
- **Directory path:** for every regular file under the path (recursive, symlinks not followed,
  no exclusions), compute `entry = relative_path + "\0" + lowercase_hex(hash(file_bytes)) + "\n"`
  with `relative_path` POSIX-separated and relative to the unit path. Sort entries bytewise.
  The digest is the hash of the concatenated, sorted entries.

#### 4.21.2 Verification

- **At render time** (§16), the renderer MUST verify every declared `content_hash`. A
  mismatch does not fail the render; it fails the **unit**: `load_eligible` is forced to
  `false` and the event is recorded in the `sanitization` block with
  `reason: content_hash_mismatch` and the *observed* digest.
- **At load time**, a runtime loading unit content MUST re-verify the hash against the bytes
  it is about to inject (closes the render→load TOCTOU window).
- A `trusted`-tier render MUST mark each unit with
  `content_verified: true | mismatch | absent`. Consumers MAY set `require_unit_hashes: true`
  to deny standing-context eligibility to `absent` units at `trusted` tier.

`content_hash` is OPTIONAL per unit. The `kcp sign` command computes or refreshes
`content_hash` for declared units before signing; `kcp validate` recomputes and compares.

---

### 4.22 `temporal` block (v0.19)

Promoted from [RFC-0020](./RFC-0020-Temporal-Composition.md). A unit MAY declare a `temporal`
block to express when its knowledge is valid in the world (*valid time*) and when this version
was recorded (*transaction time*). A root-level `temporal` block provides defaults; unit-level
overrides apply field-by-field.

```yaml
# Root-level defaults (applied to all units that do not override)
temporal:
  valid_from: "2026-01-01"
  valid_until: "2026-12-31"

units:
  - id: migration-runbook
    title: "Q2 Database Migration Runbook"
    temporal:
      valid_from: "2026-04-01"
      valid_until: "2026-06-30"      # expires after migration window
      recorded_at: "2026-03-28"

  - id: legacy-sso-policy
    title: "Legacy SSO Policy (deprecated)"
    temporal:
      valid_until: "2026-03-01"
      superseded_by: "new-sso-policy"   # id of the replacement unit
```

#### `temporal` field reference

| Field | Required | Type | Description |
|-------|----------|------|-------------|
| `valid_from` | OPTIONAL | ISO 8601 date or datetime | When the knowledge became true in the real world. If absent, the knowledge is treated as valid from an unbounded past. |
| `valid_until` | OPTIONAL | ISO 8601 date or datetime | When the knowledge ceases to be true in the real world. If absent, the knowledge is treated as valid indefinitely. |
| `recorded_at` | OPTIONAL | ISO 8601 date or datetime | When this manifest version was authored. |
| `superseded_by` | OPTIONAL | string | Id of another unit (in the same composed manifest) that replaces this one. Cycles MUST be detected and reported as a manifest error. MAY use `namespace:id` form to reference a unit from a `composition.includes` source. |

All four sub-fields are OPTIONAL. Omitting the `temporal` block entirely is valid and has no
effect on how the unit is evaluated — absence means "always valid" (backward-compatible default).

#### Normative rules

- Parsers MUST read and expose `temporal` fields.
- Parsers that do not implement temporal evaluation MUST treat all units as active (safe default).
- Bridges that implement temporal evaluation MUST filter at query time:
  `valid_from <= today AND (valid_until IS NULL OR valid_until >= today)`.
  Temporal filtering is applied after `not_for` filtering and before the top-N cut (§15.4).
- `valid_from` and `valid_until` are **inclusive** boundaries — a unit is active for any
  evaluation date `d` where `valid_from <= d <= valid_until` (this is exactly what the
  query-time filter above encodes). A date-granularity value covers the whole named day.
- Validity windows MAY overlap during transitions (old unit valid until Sunday, successor
  valid from Saturday); `superseded_by` disambiguates the overlap. A unit whose declared
  `superseded_by` successor is itself selectable (active as of the evaluation date and
  audience/access-eligible) SHOULD NOT be selected — supersession takes precedence over
  temporal overlap.
- Root-level `temporal` provides defaults. Unit-level overrides are field-by-field (not block-level).
- `superseded_by` cycles MUST be detected and reported as a manifest error.

**§7 advisory warnings (new in v0.19; `recorded_at` rule corrected in v0.21, RFC-0022):**
- `superseded_by` references a nonexistent unit id
- `valid_until` is in the past and no `superseded_by` is set (stale unit with no successor)
- `valid_until` is earlier than `valid_from` (empty validity window — the unit can never be active)
- `discovery.verification_status: verified` without `discovery.verified_by`

> Note: v0.19 warned when `recorded_at` was later than `valid_from`. That rule was removed in
> v0.21 — it fires on the foundational bi-temporal case (a fact recorded *after* it became
> true, e.g. a policy effective Feb 15 but written into the manifest Mar 1), which RFC-0010
> identifies as exactly why transaction time exists. Neither direction of `recorded_at` vs
> `valid_from` is anomalous.

**Conformance:** Level 1 — temporal field exposure (parsers MUST read and expose). Level 2 — temporal filtering (bridges that evaluate validity windows at query time).

---

### 4.23 `authority_level` (v0.27)

Promoted from [RFC-0025](./RFC-0025-Authority-Level-and-Grant-Ceiling.md). A unit-level ceiling
on the ordinal scale declared by root-level `authority_level_scale` (§3.13):

```yaml
units:
  - id: gdpr-art-30-processing-log
    path: compliance/gdpr-art30.md
    intent: "What personal data processing activities are recorded for GDPR Article 30?"
    authority_level: suggest   # a regulatory ceiling carried by this unit
```

A unit's `authority_level` is most commonly consumed as a `grant_ceiling` source via
`unit_ref` (§3.13) — e.g., a unit describing a regulatory requirement that mandates human
sign-off can carry its own ceiling, independent of and combinable with org policy, task-type,
and agent ceilings. See §3.13 for the full multi-source minimum computation, the required
cycle detection, and the normative capping interaction with §4.17 `authority`.

**Conformance:** Level 2 — declaration and exposure. Level 3 when referenced from a
`grant_ceiling` source (cross-entity resolution, see §3.13).

---

## 5. Relationships

The optional `relationships` section declares explicit directional relationships between units.
This is separate from the inline `depends_on` field and supports richer graph semantics.

```yaml
relationships:
  - from: <unit-id>
    to: <unit-id>
    type: enables | context | supersedes | contradicts | depends_on | governs
```

| Type | Meaning | Agent navigation implication |
|------|---------|------------------------------|
| `enables` | `from` enables or unlocks `to` | Load `from` first when user is not yet ready for `to` |
| `context` | `from` provides useful background for `to` (advisory) | Load `from` for deeper understanding; `to` works alone |
| `supersedes` | `from` replaces `to` | Prefer `from`; skip `to` unless historical content requested |
| `contradicts` | `from` conflicts with `to` | Surface both as known conflict; do not treat as simultaneously authoritative |
| `depends_on` | `from` depends on `to` | Load `to` before `from`; `from` may be incomplete without `to` |
| `governs` | `from` declares authoritative policy/standards that `to` must comply with | When compliance/standards questions arise about `to`, load `from` as authoritative source; `from` takes precedence on conflict |

The relationship type vocabulary is shared between `relationships` (§5) and
`external_relationships` (§3.6). All types are valid in both sections.

Both `from` and `to` MUST be `id` values of units declared in the same manifest. Relationships
referencing unknown IDs SHOULD produce a validation warning and MUST be silently ignored.

Unknown relationship types MUST be silently ignored.

---

## 6. Versioning

### 6.1 Spec Version (`kcp_version`)

`kcp_version` identifies which version of this specification the manifest conforms to. Current
valid value: `"0.20"`. The values `"0.1"` through `"0.14"`, `"0.16"`, `"0.17"`, `"0.18"`, and `"0.19"`,
refer to prior drafts (January–June 2026); parsers SHOULD treat these manifests as conformant
with this version, as each release since v0.11 is a strict superset of its predecessor (new
fields only, no removals or breaking changes). There is no `"0.15"` spec version: that number
was used by the `kcp` CLI release train and skipped here to re-synchronise spec and tooling
versions. Parsers encountering an unknown `kcp_version` SHOULD process the manifest using the
closest known version and SHOULD emit a warning.

### 6.2 Manifest Version (`version`)

The `version` field is the manifest author's own version of the knowledge index, independent of
the spec version. It follows [Semantic Versioning 2.0.0](https://semver.org/). Authors SHOULD
increment this value when units are added, removed, or materially changed.

---

## 7. Validation

A conformant parser MUST accept any manifest that satisfies the REQUIRED fields in §3 and §4.
The following conditions SHOULD produce warnings but MUST NOT cause the parser to reject the
manifest:

- A `path` value that does not resolve to an existing file
- A `depends_on` or `relationships` reference to an unknown `id`
- A `triggers` entry exceeding 60 characters (truncate and warn)
- More than 20 `triggers` entries on a single unit (ignore excess and warn)
- An unknown `audience` value
- An unknown `kind` value
- An unknown `format` value
- An unknown `update_frequency` value
- An unknown relationship `type`
- A `kcp_version` the parser does not recognise
- Duplicate `id` values (parsers SHOULD use the first occurrence)
- `auth_scope` present on a unit whose `access` is not `restricted`
- `auth.methods` containing no recognised `type` values
- `discovery.verification_status: rumored` with `confidence >= 0.5` (violates normative rule §4.18)
- `discovery.verification_status: declared` with `confidence < 0.5` or `>= 0.8` (advisory)
- `discovery.verification_status: verified` with `confidence < 0.8` (advisory)
- `discovery.verified_at` set when `verification_status` is `rumored`, `declared`, or `observed`
- `discovery.contradicted_by` referencing an unknown unit `id`
- A `visibility.conditions[]` entry missing a `when` or `then` key
- An `authority` action value not in `{initiative, requires_approval, denied}` (unknown values MUST be silently ignored at runtime but SHOULD warn at validation time)
- A `content_structure.primary` value not in the modality vocabulary (§4.19) (pass through and warn — MUST NOT reject)
- A `content_structure.contains[]` value not in the modality vocabulary (§4.19) (pass through and warn — MUST NOT reject)
- A `content_structure.density` value not in `{sparse, normal, dense}` (pass through and warn — MUST NOT reject)
- `not_for_strict` present on a unit that declares no `not_for` (the strict flag has no effect without entries to match)
- `authority_level_scale` declared at manifest root but a `task_types[]` entry declares neither `authority_level` nor `grant_ceiling` (`authority_ceiling_undeclared`, §3.13)
- An `authority_level` value not in the declared `authority_level_scale` (unknown values MUST be silently ignored at runtime but SHOULD warn at validation time)

The following conditions MUST cause the parser to reject the manifest:

- The file is not valid YAML
- The file is not UTF-8 encoded
- The `project` field is absent or empty
- The `units` field is absent or empty
- A unit is missing its `id`, `path`, `intent`, `scope`, or `audience` field
- A `grant_ceiling.sources[]` reference chain (`unit_ref`/`task_type_ref`/`agent_ref`) contains a cycle (§3.13)
- A `grant_ceiling.sources[]` list omits a source `id` declared in `grant_ceiling.mandatory_sources` (§3.13)
- Duplicate `id` values within `task_types[]` or within `agents[]` (§3.13)

---

### 7.1 JSON Schema

A JSON Schema (draft-07) for `knowledge.yaml` is available at
[`schema/knowledge-schema.json`](./schema/knowledge-schema.json). It covers all fields defined in
this specification: root fields (`kcp_version`, `project`, `version`, `updated`, `language`,
`license`, `indexing`, `hints`, `trust`, `auth`, `delegation`, `compliance`, `payment`,
`rate_limits`, `manifests`, `external_relationships`, `authority_level_scale`, `task_types`,
`agents`, `grant_ceiling` [v0.27]), unit fields (`id`, `path`, `kind`,
`intent`, `format`, `content_type`, `language`, `scope`, `audience`, `license`, `validated`,
`update_frequency`, `indexing`, `depends_on`, `supersedes`, `triggers`, `hints`, `access`,
`auth_scope`, `sensitivity`, `deprecated`, `delegation`, `compliance`, `payment`, `rate_limits`,
`content_structure`, `not_for`, `not_for_strict`, `external_depends_on`, `authority_level` [v0.27]),
and relationship fields (`from`, `to`, `type`).

The schema enforces required fields, value constraints (e.g. `id` pattern, `kind` enum,
`format` enum, trigger `maxLength` and `maxItems`), and structural rules. It can be used with
any JSON Schema validator to check manifest correctness before parsing, and by editors for
autocompletion and inline validation.

---

## 8. Conformance Levels

Implementations are encouraged to adopt KCP incrementally. Three levels are defined:

**Level 1 — Minimal**
The manifest contains `project`, `units`, and for each unit: `id`, `path`, `intent`, `scope`,
and `audience`. A Level 1 manifest answers the question: "what knowledge exists, what does
each piece answer, and who is it for?" Parsers SHOULD supply default values when `scope` or
`audience` are absent (`scope` defaults to `global`; `audience` defaults to an empty list).

**Level 2 — Structured**
Extends Level 1 with `validated`, `depends_on`, `kind`, `format`, `language`, the core
`hints` fields (`token_estimate`, `load_strategy`, `summary_available`, `summary_unit`,
`summary_of`), the access and classification fields (`access`, `auth_scope`, `sensitivity`,
`deprecated`, `payment`), the root-level `trust.provenance` block, the `authority` block
(§4.17) on units and at root level (manifest-wide action permission defaults), and the
`discovery` block (§4.18) on units with `verification_status`, `source`, `confidence`, and
`contradicted_by`, the `content_structure` block (§4.19) for modality and density routing, and
the `not_for`/`not_for_strict` fields (§4.20) for negative-space scoping, and `authority_level`
(§3.13/§4.23) declared inline (no cross-references) on units, task-types, or agents. A Level 2
manifest supports freshness-aware retrieval, dependency-ordered loading, artifact type
classification, content format awareness, multilingual navigation, basic context-budget
planning, access-tier routing, action governance (agents know which operations require human
approval or are denied), discovery provenance (consuming agents can filter by confidence and
verification state), structure-aware retrieval routing, negative-space exclusion (agents can
tell when a unit explicitly does not apply), and a coarse per-task authority ceiling.

**Level 3 — Full**
Extends Level 2 with `triggers`, `supersedes`, `license`, `update_frequency`, `indexing`,
advanced `hints` (`priority`, `density`, chunking fields), root-level `hints`, a
`relationships` section, the root-level `auth` block (§3.3) with authentication method
descriptions, the `trust.audit` sub-block (§3.2) with access logging and trace context
requirements, the `manifests` block (§3.6) with federation declarations, `external_depends_on`
(unit-level cross-manifest dependencies), `external_relationships` (root-level cross-manifest
relationship declarations), `local_mirror` for air-gapped federation, the `visibility`
block (§4.16) with environment and role-based conditional access, and `grant_ceiling` (§3.13)
with cross-entity `unit_ref`/`task_type_ref`/`agent_ref` resolution, `mandatory_sources`
enforcement, and named binding-source audit output. A Level 3 manifest supports task-based
routing, knowledge graph navigation, drift detection, usage rights declaration, cache
management, AI crawling permissions, context eviction ordering, large-document chunked access,
authentication discovery, auditable knowledge access, federated multi-manifest knowledge
graphs, environment-aware conditional access control, multi-source authority-ceiling
resolution with a named, auditable binding constraint, and escalation/grant-request semantics
(§3.14) — trigger vocabulary, tied-source atomicity, and forced expiry on standing grants
against mandatory sources — independent of the still-provisional wire format for the
`grant_request` object itself.

All three levels are valid KCP. A tool MUST NOT reject a manifest for being below the
level it was designed for — graceful degradation is required.

---

## 9. Relationship to llms.txt

KCP and llms.txt address adjacent problems and are designed to coexist.

`llms.txt` answers the question: "what does this site contain?" It is a flat, human-readable
index optimised for simple cases.

KCP answers the question: "how is this knowledge structured, how fresh is it, and how should
an agent navigate it?" It is not a replacement for `llms.txt`.

A project MAY maintain both files. When both are present, a KCP-aware agent SHOULD prefer
`knowledge.yaml` for navigation and treat `llms.txt` as a fallback for tools that do not
support KCP.

---

## 10. Relationship to MCP

The Model Context Protocol (MCP) defines how AI agents connect to tools and data sources.
KCP defines how the knowledge those tools serve is structured.

The two protocols are complementary:

- MCP provides the transport and tool invocation layer
- KCP provides the knowledge structure and metadata layer

A knowledge server MAY expose KCP-structured content via MCP. The knowledge units declared in
`knowledge.yaml` correspond naturally to the resources a KCP-aware MCP server would expose.

---

## 11. Relationship to HATEOAS

HATEOAS (Hypermedia As The Engine Of Application State) is a REST architectural constraint in
which server responses include typed links describing the transitions available to the client from
its current state. KCP shares the same foundational insight — that typed, directional
relationships between resources are necessary for navigation — but applies it in a different
domain with a different execution model.

**Shared insight:** Both reject the "flat list of resources" model. A consumer navigating an
information space needs to know not just what exists, but how resources relate, what transitions
are valid, and what each resource is for. KCP's `depends_on`, `supersedes`, and `relationships`
fields are the same idea as HATEOAS link relations: typed directed edges that tell the consumer
how to move through the space.

**Key difference — static vs dynamic:** HATEOAS links are generated per-response, reflecting the
current state of the resource. A HATEOAS server may offer a `cancel` link on a pending order and
omit it on a fulfilled one. KCP is a committed file. The manifest declares topology at authoring
time; it does not adapt to the agent's current task or the state of the knowledge base at query
time. This is a deliberate design choice that enables KCP to work without a server, but it means
KCP cannot express conditional navigation ("this unit is relevant only if you have already loaded
unit X").

**Where KCP goes beyond HATEOAS:** HATEOAS link relations express what action a client can take
next. KCP's `intent` field expresses what question a unit answers — a different kind of metadata
that enables semantic routing without loading content. KCP's `validated` field distinguishes human
confirmation of accuracy from file modification time, which has no equivalent in HTTP caching
semantics. KCP's `audience` field and `triggers` list address relevance filtering concerns that
REST never needed because its consumers are not context-window-constrained agents navigating
heterogeneous corpora.

**Where HATEOAS goes beyond KCP:** Runtime, state-dependent navigation. A HATEOAS server adjusts
its link set based on live resource state. KCP cannot model this. If future implementations add a
KCP-aware query server (such as a KCP-over-MCP bridge), this gap narrows for the dynamic case.
For the static file format, it is a fundamental constraint.

Implementations that are familiar with HATEOAS may find the `relationships` section the most
natural entry point into KCP. The conceptual vocabulary — typed links, link relations, navigation
graph — transfers directly. The intent, freshness, and audience fields represent concerns that
arise specifically when the consumer is an AI agent rather than an API client.

---

## 12. Relationship to A2A

Google's [Agent-to-Agent (A2A) protocol](https://google.github.io/A2A/) defines how AI agents
discover and invoke each other. An A2A Agent Card, published at `/.well-known/agent.json`,
describes an agent's identity, skills, capabilities, and how to authenticate when calling it.

KCP and A2A address adjacent but distinct concerns and are designed to compose:

- **A2A** answers: *"Who is this agent, what can it do, and how do I call it?"*
- **KCP** answers: *"What knowledge does this agent have access to, and what does each piece require to read?"*

Neither protocol can express what the other expresses.

### The two-layer model

| Concern | A2A Agent Card | KCP Manifest |
|---------|---------------|--------------|
| **Describes** | The agent (service) | The knowledge (content units) |
| **Published at** | `/.well-known/agent.json` | `knowledge.yaml` (project root) |
| **Format** | JSON | YAML |
| **Auth granularity** | Per-agent (transport layer) | Per-knowledge-unit (access layer) |
| **Sensitivity labels** | Not in scope | `public`, `internal`, `confidential`, `restricted` |
| **Delegation controls** | Not in scope | `max_depth`, capability attenuation, audit chain (§3.4) |
| **Human-in-the-loop** | Not in scope | Per-unit, with approval mechanism (§3.4) |
| **Compliance metadata** | Not in scope | `regulations`, `data_residency`, `restrictions` (§3.5) |
| **Discovery** | Agent skills, I/O modes, capabilities | Knowledge units, intents, triggers, freshness |

### Authentication — two layers, not competing

Both protocols reference OAuth2. This is where a superficial reading might suggest redundancy.
It is not.

**A2A auth** operates at the transport layer. It defines how a calling agent authenticates
*to* the target agent — the question is: "Are you allowed to talk to this agent at all?"

**KCP auth** (§3.3) operates at the knowledge-access layer. It defines what credentials are
needed to access a *specific knowledge unit* within the agent. The question is: "Now that you
are connected, are you allowed to read this particular file?"

An agent that holds a valid A2A transport token may still be denied access to a specific KCP
unit because it lacks the required `auth_scope`, has exceeded the unit's `max_depth` delegation
limit, or because the unit requires human-in-the-loop approval before an agent may read it.

### How they compose

An A2A Agent Card MAY reference a KCP manifest using the `knowledgeManifest` field (a proposed
convention — not part of the A2A specification):

```json
{
  "name": "Research Agent",
  "url": "https://research.example.com/agent",
  "knowledgeManifest": "/.well-known/kcp.json"
}
```

This enables a calling agent to read both documents before deciding how to interact:

1. **A2A Card** — discover endpoint, authenticate (transport), identify skills
2. **KCP manifest** — inspect knowledge units, evaluate per-unit access requirements,
   determine which units to load and which require additional credentials or human approval

A2A without KCP gives you a well-described front door with no access control inside. KCP
without A2A gives you fine-grained knowledge access control with no standard way for agents to
find or call the agent hosting it. Together, they form a complete two-layer stack.

### Working example

[`examples/a2a-agent-card/`](./examples/a2a-agent-card/) contains a complete worked example:
an A2A Agent Card and KCP manifest for the same clinical research agent, with a runnable Java
simulator (`examples/a2a-agent-card/simulator/`) that executes all four composition phases
and verifies each access decision with 30 tests.

---

## 13. Extension Fields

Implementations MAY add custom fields to the root manifest or to individual units. Custom fields
SHOULD use a namespaced prefix to avoid collisions with future spec fields (e.g.
`x-myorg-priority: high`).

Parsers MUST silently ignore fields they do not recognise, including extension fields from other
implementations. This is required for forward compatibility.

---

## 14. Security Considerations


**Path traversal:** Parsers MUST NOT resolve `path` values that traverse outside the manifest's
root directory (i.e. paths containing `..` that escape the root). Such paths SHOULD be rejected
with an error.

**Denial of service:** Parsers operating in untrusted environments SHOULD impose limits on
manifest size, unit count, and string field lengths to guard against resource exhaustion.

**Trust:** A `knowledge.yaml` is as trustworthy as its source. Agents consuming KCP manifests
from untrusted sources SHOULD treat the content as untrusted input. v0.16 defines a trusted
render pipeline (§16) that makes this normative: execution-capable agents SHOULD consume the
rendered artifact, never the raw manifest.

### 14.1 Trust Model

KCP is a declarative format. A manifest describes properties of knowledge units — their
intended audience, freshness, access requirements, compliance scope, and dependencies. It does
not enforce any of these properties. Enforcement is the responsibility of the systems and agents
that consume the manifest.

**All KCP metadata is advisory.** The presence of a field in a manifest is a declaration by the
publisher, not a guarantee of correctness or a technical control. Agents and tools MUST NOT
treat KCP metadata as a substitute for independent verification where verification is required.

The following specific cases apply:

- **Freshness (`validated`):** A `validated` date declares when a human last confirmed the
  content. It does not prove the content is accurate at the time of consumption. Agents that
  require freshness guarantees MUST verify content independently.

- **Compliance scope (e.g. `regulations`, `data_residency`):** A manifest declaring compliance
  with a regulation (e.g. GDPR, HIPAA) asserts the publisher's stated intent, not verified
  compliance status. Agents and operators MUST NOT rely on compliance metadata as a legal basis
  for processing decisions. Compliance verification remains the responsibility of the data
  controller.

- **Access requirements (e.g. `access`, `auth`):** Auth metadata declares the publisher's
  intended access controls. It does not constitute an access control mechanism. A manifest
  declaring `access: restricted` does not prevent an agent from loading the referenced content
  if no enforcement layer exists at the transport or storage level.

- **Processing restrictions (e.g. `no-external-llm`, `no-training`):** Restrictions declared
  in a manifest are signals to the agent's orchestration layer. They MUST be evaluated before
  content is loaded into an agent context. An orchestration layer that loads content and then
  checks restrictions has already violated them.

- **Publisher identity:** Free-text publisher fields (e.g. `publisher: "Example Corp"`) carry
  no trust value. Only cryptographically verified identifiers (e.g. a DID resolved and verified
  at consumption time) provide publisher identity assurance.

**Agents SHOULD surface trust limitations to operators** when acting on metadata that has
security or legal implications. An agent that silently treats advisory compliance metadata as
enforced is creating hidden liability for its operator.

### 14.2 YAML Safety

Parsers MUST use a safe YAML constructor that disables arbitrary type instantiation. YAML
documents containing type tags that instantiate non-primitive types (e.g.
`!!javax.script.ScriptEngineManager` in Java) MUST be rejected.

Parsers MUST NOT use YAML loaders that execute code embedded in the document. This requirement
applies to all YAML content, including content fetched from remote sources.

### 14.3 Remote Content

Parsers and agents that fetch remote manifests (e.g. via federation or external references)
MUST apply the following constraints:

- Remote manifest URLs MUST use HTTPS. Plain HTTP URLs MUST be rejected.
- Parsers MUST NOT resolve URLs that target private address ranges (RFC 1918: 10.0.0.0/8,
  172.16.0.0/12, 192.168.0.0/16), link-local addresses (169.254.0.0/16), or loopback
  addresses (127.0.0.0/8, ::1). This check MUST be performed after DNS resolution to
  guard against DNS rebinding attacks.
- Parsers MUST detect and halt on cycles in remote manifest references. A visited-set of
  resolved manifest URLs MUST be maintained across the fetch chain. A manifest URL that
  appears in its own transitive fetch chain MUST be silently ignored.
- Parsers SHOULD enforce a maximum remote fetch depth. The RECOMMENDED default is 5.
- The YAML safety requirements of §14.2 apply to all remotely fetched manifests.

**Federation-specific constraints (§3.6):**

- Parsers MUST enforce a maximum of 50 unique manifests per federation resolution session
  (RECOMMENDED default). Exceeding this limit SHOULD produce a warning.
- Remote manifests larger than 1 MB SHOULD be rejected with a warning.
- Remote manifests containing more than 10,000 units SHOULD be rejected with a warning.
- Fetch timeout: RECOMMENDED default of 10 seconds per remote manifest.
- Trust does NOT propagate transitively across federation boundaries. A manifest is
  authoritative only over the sub-manifests it directly declares. Trust escalation
  through transitive chains MUST NOT be assumed.

---

## 15. Query Vocabulary

### 15.1 Purpose

KCP manifests are designed for agents to navigate knowledge without loading everything at once.
But navigation without a query standard requires each consumer to implement its own filtering
logic — and requires agents to parse entire manifests before they know which units are relevant.

This section defines a normative query vocabulary that lets tools, orchestrators, and agents ask:
*"Which units match my current task, fit my context budget, and require capabilities I have?"*
— and receive scored, budget-aware results without loading any unit content.

The query vocabulary is a **consumer-side convention**, not a manifest-side addition. No
changes to `knowledge.yaml` are required. All fields in this section are evaluated against
existing manifest fields defined in §3 and §4.

---

### 15.2 Query Request Shape

A query is a structured object. All fields are OPTIONAL — an empty query matches all units.

```yaml
# Full query example
terms: ["authentication", "oauth2"]
audience: agent
scope: module
sensitivity_max: internal
max_token_budget: 8000
include_summaries: true
exclude_deprecated: true
has_capabilities: [tool:kubectl, permission:deploy-prod]
exclude_stale: true
federation_scope: declared
```

#### Request field reference

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `terms` | `list[string]` | `[]` | Free-text search terms. Matched against `triggers`, `intent`, `id`, and `path`. |
| `audience` | `string` | absent | If set, only return units whose `audience` list includes this value. |
| `scope` | `string` | absent | If set, only return units whose `scope` equals this value. |
| `sensitivity_max` | `string` | absent | Maximum sensitivity ceiling. Ordering: `public` < `internal` < `confidential` < `restricted`. Units above the ceiling are excluded. |
| `max_token_budget` | `integer` | absent | Maximum total `hints.token_estimate` across all returned results. |
| `include_summaries` | `boolean` | `true` | When `true` and `max_token_budget` is set, substitute `summary_unit` for units that exceed the remaining budget. |
| `exclude_deprecated` | `boolean` | `true` | When `true`, units with `deprecated: true` are excluded. |
| `has_capabilities` | `list[string]` | absent | Agent-declared capability set. Units whose `requires_capabilities` contains values not in this list are excluded. See §15.5. |
| `exclude_stale` | `boolean` | `false` | When `true`, exclude units that compute as stale per their `freshness_policy`. See §15.6. |
| `federation_scope` | `string` | `local` | Controls cross-manifest query range. See §15.7. |
| `as_of` | ISO 8601 date | current date | Point-in-time query. Return only units active on this date: `valid_from ≤ as_of` AND (`valid_until` is null OR `valid_until ≥ as_of`). Bridges without temporal evaluation MUST ignore this parameter. See §15.13. v0.20. |
| `include_all_temporal` | boolean | `false` | When `true`, return all units regardless of temporal validity. Overrides default temporal filtering. Mutually exclusive with a non-default `as_of` — if both are supplied, the bridge MUST return error code `temporal_query_conflict`. Bridges without temporal evaluation MUST ignore this parameter. See §15.13. v0.20. |

---

### 15.3 Query Response Shape

```yaml
results:
  - unit_id: auth-guide
    score: 13
    path: docs/api/authentication.md
    token_estimate: 4200
    summary_unit: auth-guide-tldr
    match_reason: [trigger, intent]
    source_manifest: null

  - unit_id: sso-integration-guide
    score: 8
    path: docs/sso.md
    token_estimate: 3100
    match_reason: [intent]
    source_manifest: identity-service
```

#### Response field reference

| Field | Type | Description |
|-------|------|-------------|
| `unit_id` | `string` | The `id` of the matching unit. |
| `score` | `integer` | Relevance score. Higher is more relevant. |
| `path` | `string` | The unit's `path` field (convenience — avoids a second lookup). |
| `token_estimate` | `integer` or `null` | The unit's `hints.token_estimate`, if declared. |
| `summary_unit` | `string` or `null` | The unit's `hints.summary_unit`, if declared. |
| `match_reason` | `list[string]` | Scoring rules that contributed. Values: `trigger`, `intent`, `id`, `path`. |
| `caution` | `string` or `null` | Present when a `not_for` entry matched the query (soft demotion, §15.11): the matching negative-space phrase, e.g. `"not_for match: 'end-user login'"`. Absent/`null` when no `not_for` entry matched. v0.17. |
| `source_manifest` | `string` or `null` | `null` for units in the local manifest. When `federation_scope: declared`, the `manifests[].id` value of the sub-manifest the unit came from. Agents MUST resolve the unit path relative to the sub-manifest's base URL when `source_manifest` is non-null. |

---

### 15.4 Scoring Algorithm

Implementations SHOULD score units using the following rules. Alternative scoring algorithms
are permitted but the default SHOULD produce equivalent ordering for identical inputs.

| Rule | Points | Condition |
|------|--------|-----------|
| Trigger match | 5 | Per search term that matches any entry in `triggers` (§4.9), case-insensitive substring. |
| Intent match | 3 | Per search term that appears as a substring in `intent` (§4.5), case-insensitive. |
| ID/path match | 1 | Per search term that appears as a substring in `id` or `path`, case-insensitive. |

**Sorting:** Results are sorted descending by `score`. Ties are broken by declaration order in
the manifest (earlier units first).

**Top-N:** Implementations SHOULD return the top 5 results by default. The limit MAY be
configurable by the caller.

---

### 15.5 Budget-Constrained Selection

When `max_token_budget` is set, the scorer MUST apply the following algorithm after scoring:

1. Sort candidates by score (descending).
2. Walk the sorted list. For each candidate unit:
   a. If `hints.token_estimate` fits in the remaining budget, include it and decrement the budget.
   b. If `include_summaries: true` and the unit has `hints.summary_unit`, check whether the summary unit's `token_estimate` fits. If so, include the summary unit (not the original) and decrement the budget accordingly.
   c. Otherwise, skip the unit.
3. Stop when the budget is exhausted or all candidates have been evaluated.

Units without `hints.token_estimate` are treated as having an estimate of 0 — they are always
included, since their cost is unknown and presumed small.

---

### 15.6 Capability Filter (`has_capabilities`)

When `has_capabilities` is set, units whose `requires_capabilities` (§4) contains values
not present in the `has_capabilities` list are excluded from results.

**Prefix normalization:** Implementations SHOULD treat bare values and `tool:`-prefixed values
as equivalent (e.g. `kubectl` and `tool:kubectl` are the same). Unknown prefixes are treated as
opaque strings and matched literally.

**Absent `requires_capabilities`:** Units with no `requires_capabilities` declaration are
always included regardless of the `has_capabilities` filter.

---

### 15.7 Freshness Filter (`exclude_stale`)

When `exclude_stale: true`, units that compute as stale are excluded from results.

A unit is **stale** when all of the following hold:

- `validated` is declared on the unit.
- `freshness_policy.max_age_days` is declared on the unit or root.
- `(today − validated_date) > max_age_days` (using semver date comparison).

Units without `validated` or without `freshness_policy.max_age_days` are **not** excluded —
absence of a freshness declaration is not the same as stale.

---

### 15.8 Federation Scope

The `federation_scope` field controls whether the query is evaluated against the local manifest
only or also against federated sub-manifests declared in `manifests[]` (§3.6).

| Value | Meaning |
|-------|---------|
| `local` | Query the local manifest only. **Default.** |
| `declared` | Query the local manifest and all manifests listed in its `manifests[]` block (one hop). Results include `source_manifest` to identify origin. |

`recursive` scope (transitively following sub-manifests across multiple hops) is deferred.
Performance and SSRF amplification characteristics require empirical validation against real
federation graphs before standardising. `declared` covers the vast majority of hub+leaf
topologies.

**Normative rules for `declared` scope:**

- Implementations MUST fetch all `manifests[]` entries before scoring.
- Implementations MUST apply all active filters (`audience`, `sensitivity_max`,
  `has_capabilities`, `exclude_stale`, etc.) to sub-manifest units identically to local units.
- Implementations MUST set `source_manifest` to the `manifests[].id` value of the origin
  sub-manifest on each result that comes from a sub-manifest.
- Implementations MUST apply the federation security constraints of §14.3 to all fetches
  triggered by `federation_scope: declared`.
- Implementations that do not support `federation_scope: declared` MUST treat it as `local`
  and MUST NOT return an error.

---

### 15.9 Security Considerations for Queries

- **`sensitivity_max` is advisory**, not access control. An agent MUST NOT treat query results
  as a security boundary. The filter is for navigation efficiency, not authorization. See §14.1.

- **`federation_scope: declared`** triggers outbound HTTPS fetches. All constraints of §14.3
  (SSRF prevention, private address blocking, cycle detection, depth limits) apply.

- **`source_manifest`** in responses discloses which sub-manifests were queried. This is
  equivalent information to what is already declared in `manifests[]` and does not constitute
  additional information disclosure.

- **`has_capabilities`** reveals the querying agent's capability set to the query processor.
  Implementations that proxy queries to third-party servers SHOULD document this disclosure.

### 15.10 Worked Examples

#### 15.10.1 End-to-end query and response (budget + staleness + audience)

An HR-bot agent queries for expense-reporting guidance for EU employees. Token budget: 4000.
Stale units are excluded. The third result exceeds the remaining budget, so its summary unit
is substituted.

```yaml
# Query request
terms: ["expense report", "reimbursement"]
audience: agent
sensitivity_max: internal
max_token_budget: 4000
include_summaries: true
exclude_deprecated: true
exclude_stale: true

# Query response
results:
  - unit_id: submit-expense-report
    score: 10            # trigger("expense report")=5 + trigger("reimbursement")=5
    path: capabilities/expense-submit.md
    token_estimate: 1800
    summary_unit: null
    match_reason: [trigger]
    source_manifest: null

  - unit_id: expense-policy-eu
    score: 5             # trigger("expense report")=5
    path: policies/expense-eu.md
    token_estimate: 1200
    summary_unit: null
    match_reason: [trigger]
    source_manifest: null

  - unit_id: expense-approval-workflow-tldr   # summary substituted — original (6000 tokens)
    score: 3             # intent("expense")=3                exceeded remaining budget (1000)
    path: workflows/approval-tldr.md
    token_estimate: 600
    summary_unit: null
    match_reason: [intent]
    source_manifest: null

# Budget consumed: 1800 + 1200 + 600 = 3600 of 4000. Remaining candidates skipped.
```

#### 15.10.2 Capability filter (`has_capabilities`)

The agent has `tool:kubectl` but not `permission:deploy-prod`. The deployment runbook unit
requires both — it is excluded. The documentation unit has no capability requirements and
is returned.

```yaml
# Manifest units (excerpt)
units:
  - id: deploy-to-prod
    path: runbooks/deploy-prod.md
    intent: "How do I deploy the service to the production Kubernetes cluster?"
    triggers: [deploy, production, kubernetes, rollout]
    requires_capabilities: [tool:kubectl, permission:deploy-prod]
    hints:
      token_estimate: 3200

  - id: deploy-overview
    path: docs/deploy-overview.md
    intent: "What is the deployment architecture and release process?"
    triggers: [deploy, release, architecture]
    hints:
      token_estimate: 1400

# Query request
terms: ["deploy"]
has_capabilities: [tool:kubectl]      # agent lacks permission:deploy-prod

# Query response
results:
  - unit_id: deploy-overview           # included: no requires_capabilities
    score: 6                           # trigger("deploy")=5 + path("deploy")=1
    path: docs/deploy-overview.md
    token_estimate: 1400
    match_reason: [trigger, path]
    source_manifest: null

# deploy-to-prod excluded: requires permission:deploy-prod, not in has_capabilities
```

#### 15.10.3 Federation scope (`federation_scope: declared` + `source_manifest`)

A hub manifest federates two sub-manifests. A query with `federation_scope: declared`
returns results from all three; each result carries `source_manifest` so the agent knows
which base URL to resolve paths against.

```yaml
# Hub manifest (excerpt)
manifests:
  - id: payments-service
    url: "https://payments.acme.internal/knowledge.yaml"
    relationship: component
  - id: identity-service
    url: "https://identity.acme.internal/knowledge.yaml"
    relationship: component

# Query request
terms: ["api-key", "authentication"]
federation_scope: declared

# Query response
results:
  - unit_id: api-key-rotation
    score: 6                           # trigger("api-key")=5 + id("api-key")=1
    path: docs/api-keys.md             # resolve relative to payments-service base URL
    token_estimate: 2100
    match_reason: [trigger, id]
    source_manifest: payments-service  # from sub-manifest

  - unit_id: oauth2-token-exchange
    score: 5                           # trigger("authentication")=5
    path: docs/oauth2.md               # resolve relative to identity-service base URL
    token_estimate: 3800
    match_reason: [trigger]
    source_manifest: identity-service  # from sub-manifest

  - unit_id: portal-getting-started
    score: 1                           # path("api-key")=1 substring match
    path: docs/getting-started.md
    token_estimate: 900
    match_reason: [path]
    source_manifest: null              # local unit — resolve relative to hub manifest
```

---

### 15.11 Negative-Space Filtering (`not_for`)

The unit-level `not_for` and `not_for_strict` fields (§4.20) are **subtractive** matching
signals. Where the scoring rules of §15.4 opt units *into* results, `not_for` opts them *out*.
A query processor MUST evaluate `not_for` after scoring (§15.4) and before applying the
top-N cut.

For each candidate unit that declares `not_for`, the processor compares each `not_for` entry
against the query `terms` (case-insensitive substring, the same matching basis as §15.4):

- **No `not_for` entry matches:** the unit is unaffected.
- **A `not_for` entry matches and `not_for_strict` is absent or `false` (soft demotion):**
  the unit's `score` is demoted and the result carries a `caution` annotation naming the
  matched phrase. The unit remains in results. The numeric demotion weight is
  implementation-defined; a stronger `not_for` match SHOULD demote more than a weaker one,
  and a demoted unit SHOULD rank below an otherwise-equal unit with no `not_for` match.
- **A `not_for` entry matches and `not_for_strict` is `true` (strict exclusion):** the unit
  is **excluded** from results entirely, exactly as if it had not matched the query.

```yaml
# Query request
terms: ["end-user login"]

# Query response (soft demotion)
results:
  - unit_id: api-security
    score: 1                  # demoted from a higher pre-not_for score
    path: docs/security/api-auth.md
    match_reason: [intent]
    caution: "not_for match: 'End-user login and session management'"
    source_manifest: null
```

A response field `caution` (string or `null`) carries the soft-demotion annotation. It is
absent or `null` when no `not_for` entry matched.

**Relationship to root-level `not_for` (§3.10):** a manifest-level `not_for` match is advisory
only. It does not demote or exclude individual units; it signals to the agent that the whole
manifest may be the wrong place to search and that federation (§3.6) to another manifest may be
warranted. Root-level `not_for` does not support `not_for_strict`.

**Security note:** like `sensitivity_max` (§15.9), `not_for` filtering is a navigation
convenience, not access control. Strict exclusion removes a unit from *results*; it does not
prevent an agent that already knows the unit `id` from loading it directly. See §14.1.

---

### 15.12 Temporal Filtering (v0.19)

Bridges that implement temporal evaluation (§4.22) MUST apply temporal filtering after
`not_for` filtering (§15.11) and before the top-N cut. The complete filter order is:

> **score → `not_for` filter → temporal filter → top-N cut**

A unit is **temporally excluded** when both of the following hold:

- The unit (or its root-level default) declares a `temporal` block.
- At least one of: `valid_from > today` (not yet valid) or `valid_until < today` (expired).

Units without a `temporal` block are **not** excluded — absence means "always valid".

Bridges that do not implement temporal evaluation MUST treat all units as active and MUST NOT
exclude units solely because a `temporal` block is present. This ensures backward-compatible
behaviour: a manifest authored with `valid_until` dates will degrade gracefully on older bridges
(all units remain visible) rather than silently losing content.

Query parameters `as_of` and `include_all_temporal` extend this default behaviour. See §15.13.

---

### 15.13 Temporal Query Parameters (`as_of`, `include_all_temporal`) (v0.20)

The two temporal query parameters from RFC-0010 extend §15.12 for point-in-time
reconstruction and audit mode.

#### `as_of` (ISO 8601 date, default: current date)

When `as_of` is set, a unit is **temporally included** if and only if:

- The unit has no `temporal` block, **or**
- `valid_from` is null **or** `valid_from ≤ as_of`, **and**
- `valid_until` is null **or** `valid_until ≥ as_of`

This enables point-in-time queries: an agent or auditor can reconstruct which
units were active on any past or future date.

When `as_of` is absent, the current date (`today`) is used — equivalent to the
default behaviour described in §15.12.

#### `include_all_temporal` (boolean, default: false)

When `include_all_temporal: true`, temporal filtering is bypassed entirely. All
units are returned regardless of `valid_from`, `valid_until`, or `superseded_by`.
The `temporal` block is included in every result, allowing audit tooling to inspect
validity windows.

#### Mutual exclusion

If both `as_of` (a date other than today) and `include_all_temporal: true` are
present in the same request, the bridge MUST return an error with code
`temporal_query_conflict`. It MUST NOT silently ignore either parameter.

#### Filter order

The complete filter order remains:

> **score → `not_for` filter → temporal filter → top-N cut**

The temporal filter step applies `as_of` or `include_all_temporal` instead of the
default today-based evaluation.

#### Conformance

Bridges that declare Level 2 temporal support (§8) MUST implement both parameters
per C16 (§16.5). Bridges that do not implement temporal evaluation MUST ignore both
parameters and return currently-active units as usual.

| Feature | Level | Notes |
|---------|-------|-------|
| Default temporal filtering (§15.12) | Level 2 | RECOMMENDED. Absent = all units treated as active. |
| `as_of` parameter | Level 2 | Part of C16 (§16.5). |
| `include_all_temporal` parameter | Level 2 | Part of C16 (§16.5). |
| `temporal_query_conflict` error | Level 2 | MUST when both non-default params present. |

---

## 16. Trusted Render Pipeline (v0.16)

Promoted from [RFC-0018](./RFC-0018-Trusted-Render-Pipeline.md), which remains the design
rationale and threat-model reference (T1–T12, see RFC-0018 §2). This section is the normative
core.

KCP's passive-data guarantee holds at the parser level: reading a manifest cannot execute
anything. It does not hold at the system level if an execution-capable agent ingests raw
manifest prose directly, because free-text fields are an indirect prompt-injection channel.
The render pipeline closes that gap:

> **A manifest may influence what an agent knows, never what it does.**

### 16.1 The renderer

`kcp render` consumes a `knowledge.yaml` and emits a derived artifact — never the original —
with trust decisions made, recorded, and machine-checkable. A conforming renderer MUST be:

1. **Deterministic.** Identical (input, key configuration, renderer version) triples produce
   byte-identical output. No wall-clock timestamp appears in default output.
2. **LLM-free.** No model call participates in any code path that affects output.
3. **Fail-closed.** A `failed` trust tier (§16.2) emits no output file and exits non-zero.

Enforcement is consumer-side. Repository-authored instruction files are untrusted prose and
cannot be the mechanism; runtimes that support tool-call interception SHOULD block raw reads
of `knowledge.yaml` and substitute the rendered artifact. The renderer invoked MUST be
consumer-installed — never a repository-local binary. A rendered artifact found *in* a
repository is repository-controlled content: runtimes MUST NOT ingest a render they did not
produce or verify in-session (check `render.source.sha256` against the live manifest bytes).

### 16.2 Trust tiers

Tiering is consumer-side policy computed over producer-side metadata (§3.2
`trust.content_integrity`). Producers cannot self-assign a tier.

| Tier | Condition | Effect |
|------|-----------|--------|
| `trusted` | Valid signature in a registered algorithm (§16.2a), key on consumer allowlist, origin within key scope | Rendered units eligible for standing context |
| `known` | Valid signature in a registered algorithm (§16.2a), key not allowlisted (or allowlisted key outside its scope), **origin not pinned** | Metadata only; agent informed of tier |
| `unsigned` | No signature, origin not pinned | Metadata only; agent told content is unauthenticated |
| `failed` | Invalid signature; an unsupported or malformed signature envelope (§16.2a); a manifest from a pinned origin not carrying a valid signature from a key scoped to that origin (whether unsigned, signed by a non-allowlisted key, or signed by an out-of-scope key); **or** a manifest from a quantum-safe-pinned origin (§16.2b) not carrying a verified quantum-safe signature with allowlist standing | Render refused; nothing emitted |
| `unrendered` | *(pseudo-tier)* Federated manifest not yet rendered | Pointer only; no content, no traversal |

The consumer allowlist (`~/.kcp/trusted-keys.yaml`) maps `key_id` to public keys, each with
an optional `scope` of origins. A scope creates a **signing expectation**: a manifest whose
origin matches an allowlisted key's scope MUST carry a valid signature from a key scoped to
that origin; an unsigned manifest from a pinned origin renders at `failed`, not `unsigned`.
Scope matching is exact per path segment (`github.com/Acme` matches `github.com/Acme/lib`,
never `github.com/AcmeEvil`).

Origin derivation, in priority order: explicit argument; the manifest URL (federation
fetches); the normalized URL of the git remote named `origin`. If no origin can be derived,
the renderer records `origin: unknown`, no scope can match, and consumers with a non-empty
allowlist SHOULD warn (or refuse, in strict mode).

#### Origin evidence classes (v0.18)

Each derived origin carries an **evidence class** recorded in the render output:

| Class | Source | Who controls the consulted bytes |
|-------|--------|----------------------------------|
| `asserted` | Explicit `--origin` argument | The consumer or its harness |
| `fetched` | Federation fetch URL | The consumer's own channel |
| `derived` | Git remote URL from the checkout's `.git/config` | The directory's producer |
| `none` | No origin derivable | — |

**Scope pinning** accepts any evidence class (pinning only ever tightens; an attacker cannot
gain `trusted` by fabricating evidence that makes their own render stricter). **Trust-tier
escalation** does not: the `trusted` tier's "origin within key scope" condition is satisfiable
only by `asserted` or `fetched` evidence. A manifest that would otherwise qualify renders at
`known` with `reason: origin_evidence_derived` when the matching origin has only `derived`
evidence (C13).

`kcp render --corroborate` upgrades `derived` evidence to `fetched` by fetching the manifest
from the claimed origin and byte-comparing. When the `trusted` tier rests on a corroboration
upgrade, standing-context eligibility is restricted to units with a verified `content_hash` —
corroboration confirms the manifest's presence at the origin, not the checkout's contents (C14).

### 16.2a Signature envelope and algorithms (RFC-0032)

Promoted from [RFC-0032](./RFC-0032-Signature-Envelope-and-Algorithm-Registry.md). §16.2's "valid
signature" means a signature envelope that parses under the rules below and whose algorithm is in
the registry below. This section changes how a signature is parsed and which algorithms a verifier
may accept; it registers no new algorithm — every well-formed `EdDSA` envelope that verified before
this section verifies identically after it, and every existing allowlist file keeps working
unchanged (an entry without `algorithm` is read as an `EdDSA` entry).

**Envelope.** A manifest's signature is carried in a detached signature envelope: one JSON object
(RFC 8259), UTF-8 encoded, in a file named `<manifest>.sig` beside the manifest (for an HTTP(S)
manifest, at the manifest URL with `.sig` appended).

| Member | Required | Type | Rule |
|--------|----------|------|------|
| `key_id` | yes | string, non-empty | Allowlist join key. A lookup hint only — not covered by the signature. |
| `algorithm` | yes | string | A name in the KCP Signature Algorithm Registry below, compared byte for byte, case-sensitive. |
| `public_key` | yes | string | Canonical base64 of the DER SubjectPublicKeyInfo of the signing key, in the encoding the registry gives for `algorithm`. |
| `signature` | yes | string | Canonical base64 of the signature bytes, in the encoding the registry gives for `algorithm`. |
| `additional_signatures` | no | array | Further signatures over the same manifest bytes — see "Additional signatures" below. |

A verifier MUST ignore any other top-level member and MUST NOT let its presence change the result.
The signed message is the exact byte content of the manifest file as retrieved; there is no
canonicalization step. The envelope borrows the JOSE algorithm name `EdDSA` and nothing else — it
has no protected header and no JWS signing input, and a verifier MUST NOT accept an RFC 7515 compact
or JSON serialization in its place.

**Strict parsing.** A verifier MUST assign tier `failed` — without raising an unhandled error — if
any of the following holds:

1. The file is larger than 65 536 bytes.
2. The file is not valid UTF-8, or starts with a byte order mark.
3. The content is not exactly one JSON value (RFC 8259), optionally surrounded by JSON whitespace —
   no empty file, trailing content, comments, or YAML that is not also JSON; a verifier MUST use a
   JSON parser, not a YAML parser.
4. The JSON value is not an object, or the object has two members with the same name.
5. `key_id`, `algorithm`, `public_key` or `signature` is absent or is not a string, or `key_id` is
   the empty string.
6. `public_key` or `signature` is not canonical base64 (RFC 4648 §4, standard alphabet, padded, no
   whitespace): decoding and re-encoding the string must yield the identical string.
7. `additional_signatures` is present and violates a shape rule under "Additional signatures" below.

Member values are compared as sequences of Unicode code points, with no normalization and no case
folding.

**Algorithm registry.** The KCP Signature Algorithm Registry is the complete, closed list of
algorithms a conforming verifier may accept; a name that is not a row MUST be rejected, and a
verifier MUST NOT infer the algorithm from the key material or substitute one algorithm for
another.

| `name` | Requirement | `quantum_safe` | `public_key` after base64 decoding | `signature` after base64 decoding | Verification |
|--------|-------------|-----------------|-------------------------------------|------------------------------------|---------------|
| `EdDSA` | Mandatory to implement for verifiers | `false` | exactly 44 bytes: `302a300506032b6570032100` followed by the 32-byte key | exactly 64 bytes | Ed25519 per RFC 8032 §5.1.7, pure mode (no context, no pre-hash) |
| `ML-DSA-65-Ed25519` | Optional for verifiers | `true` | exactly 2005 bytes: `308207d1300a06082b06010505070630038207c100` followed by the 1952-byte ML-DSA-65 public key and the 32-byte Ed25519 public key | exactly 3373 bytes: the 3309-byte ML-DSA-65 signature followed by the 64-byte Ed25519 signature | Composite ML-DSA per RFC 10073 §3.3 (RFC-0033 §4): verifies only if the ML-DSA-65 component **and** the Ed25519 component both verify, over a message representative bound to the application context `KCP-MANIFEST-SIG-V1` |

*(Second row and `quantum_safe` behavior added by
[RFC-0033](./RFC-0033-Hybrid-Post-Quantum-Signature-Registration.md), promoted — Track B, PR B10.)*

An implementation keeps the registry as a constant table in its own code — never loaded from disk
or network at run time — confirms the key and signature encoding before attempting cryptographic
verification, and treats every error its cryptographic library raises during these steps as a
failed verification, not an unhandled error. `quantum_safe` is a property of the row, set by the
RFC that registers it and identical in every implementation; it drives the quantum-safe pin and
policy of §16.2b. A later RFC may register further rows.

**Allowlist binding.** A verified candidate has allowlist standing only if the consumer allowlist
contains an entry whose `key_id`, `algorithm` (an entry without `algorithm` is read as an `EdDSA`
entry) and `public_key` all equal the candidate's, compared as strings; in the renderer, the entry
must also have no `scope` or a scope covering the manifest's origin (§16.2). An entry missing
`key_id` or `public_key`, or whose `algorithm` is present but not a registered name, matches
nothing — a verifier SHOULD warn about the latter. The candidate that determines the tier is the
first verified candidate, in envelope order with the top level first, that has allowlist standing
and whose algorithm is quantum-safe (§16.2b); if there is no such candidate, it is the first
candidate, in envelope order with the top level first, that has allowlist standing, or the
top-level candidate if none has — and this choice is part of the render's determinism contract
(C1). *(The quantum-safe-first rule was added by RFC-0033 §5.4, promoted — Track B, PR B10; for an
envelope with no verified quantum-safe candidate the result is unchanged.)*

**Additional signatures.** `additional_signatures` lets one envelope carry more than one signature
over the same manifest bytes, so a producer can add a signature under a new key without breaking
verifiers that predate this mechanism (they ignore the unknown member and verify only the top
level). It is malformed (strict-parsing rule 7 above) if the top-level `algorithm` is not `EdDSA`,
the value is not an array of at most 4 objects, or any element has a member other than `key_id`,
`algorithm`, `public_key`, `signature` (no nesting), lacks one of those four, has a repeated member
name, an empty `key_id`, or a `public_key`/`signature` that is not canonical base64.

The top-level signature is never skipped: if it fails, the tier is `failed` regardless of the
additional entries. Every additional entry whose algorithm the verifier implements is verified the
same way, and the tier is `failed` if any of them fails. An entry whose algorithm the verifier does
not implement is recorded as unsupported and surfaced — in render output or as a bridge warning —
never silently dropped, and it never contributes to the tier.

**Conformance:** C23–C26 — see §16.5.

### 16.2b Quantum-safe pin and policy (RFC-0033)

Promoted from [RFC-0033](./RFC-0033-Hybrid-Post-Quantum-Signature-Registration.md). `quantum_safe`
(§16.2a) is a property of a registry row, set by the RFC that registers it and identical in every
implementation: a row is quantum-safe if a valid signature under it cannot be forged by an
attacker who can break every classical component of the row — including with a quantum computer —
as long as the row's post-quantum component and its pre-hash hold. `EdDSA` is `false`;
`ML-DSA-65-Ed25519` is `true` because its construction (§16.2a) requires the ML-DSA-65 component
to verify.

**Quantum-safe pin.** An allowlist entry whose `algorithm` names a quantum-safe registry row and
which has a `scope` (§16.2) makes every origin that scope covers **quantum-safe pinned**, in
addition to the ordinary pin. A manifest from a quantum-safe-pinned origin MUST carry a verified
signature in a quantum-safe algorithm that has allowlist standing (§16.2a); if it does not —
including when it carries no signature at all, or only a signature in a non-quantum-safe algorithm
such as `EdDSA` — the tier is `failed`, never `known` or `unsigned`. The pin is created by the
entry's place in the registry, not by what the runtime can verify: a runtime that cannot verify
the pinning algorithm still sees the pin, and fails. An entry without a `scope` creates no pin. The
reason for a pin-caused `failed` tier MUST name the `key_id` of the allowlist entry that created
the pin, so it is distinguishable from an ordinary broken signature.

`trust.quantum_safe_pinned` (§16.2a's render output) records whether this rule was evaluated;
`false` means it was evaluated and no pin applied. Its absence means the renderer predates this
section.

**`policy.require_quantum_safe`.** An optional top-level `policy` mapping in the allowlist file
(§9), with one defined member: `require_quantum_safe` (boolean, default `false`). When `true`, a
manifest whose determining candidate (§16.2a) is not quantum-safe never tiers above `known`, with
`reason: signature_not_quantum_safe` — a cap, in the manner of C13 and C22, not a refusal: it
applies to every origin, pinned or not, and leaves unsigned manifests and unknown keys unaffected
because they were never above `known`. A value that is present and not a boolean is a
configuration error: the verifier MUST assign `failed` and MUST NOT guess. A verifier MUST ignore
other members of `policy` and SHOULD warn about them, and MUST warn on standard error if it reads
a `require_quantum_safe: true` that it does not enforce (as a bridge, which does not apply scope
pinning or this policy at all today, would).

**Conformance:** C27–C28 — see §16.5.

### 16.3 Sanitization

- **Schema whitelist.** Output contains only fields in the render schema (identifiers, paths,
  enums, dates, bounded-semantics fields). Unknown input fields are dropped and recorded.
- **Imperative-mood lint.** Free-text fields are descriptive by definition. Imperative
  constructions directed at the reader, and embedded tool-invocation syntax, are
  **quarantined**: withheld from output, recorded with content hash and reason. Describing a
  command ("the build uses `mvn package`") is not flagged. Lint rule sets are versioned and
  recorded in the output (`render.lint_rules`). The lint is defense-in-depth: the load-bearing
  control is that rendered unit content always enters agent context as framed data, never as
  bare instructions, at every tier.
- **Kind-based load eligibility.** Units of `kind: service` or `kind: executable` — and units
  with an *unknown* `kind`, which fail closed here even though parsers treat them leniently
  (§4.3a) — are never load-eligible at any tier. They render as pointers with
  `invocation: explicit`. A `kind: skill` unit (§4.3a) is governed the same way: it **fails
  closed by default** — rendering as a pointer with `invocation: explicit` — and becomes
  load/invoke-eligible only when the manifest carries an explicit eligibility grant for it,
  bounded by its declared `action_scope`. The default matches `executable`/`service`; the
  explicit-grant exception is what distinguishes a skill from a bare executable.
- **Stats identity.** `sanitization.stats` counts leaf fields:
  `fields_in = fields_rendered + fields_dropped + fields_quarantined`.

The render output reuses the §4.18 discovery vocabulary: all manifest self-description is
framed `verification_status: declared`, with default tier→confidence mapping `trusted` → 0.7,
`known` → 0.6, `unsigned` → 0.5 (monotone in tier).

### 16.4 Federation

Every federated manifest is rendered and tiered independently — trust is never inherited in
either direction. Renderers MUST NOT auto-traverse federation edges from manifests below
`trusted` tier. A `trusted` manifest whose external dependency renders at `unsigned` MUST at
minimum trigger `on_failure: warn` (§3.6). Pinning applies per-edge.

### 16.5 Renderer conformance

A conforming renderer satisfies C1–C10 (RFC-0018), C11–C14 (RFC-0019, v0.18), C15 (RFC-0020, v0.19), C16 (v0.20), C17 (RFC-0022, v0.21), C18 (RFC-0021, v0.21), C19–C21 (RFC-0004/0002, v0.22), C22 (RFC-0024, v0.26), C23–C25 (RFC-0032, v0.33), and C26–C28 (RFC-0033, v0.34):

- **C1–C10** (RFC-0018): determinism (C1), fail-closed emission (C2), schema-only output (C3),
  no `load_eligible: true` on executable/service/unknown kinds — nor on a `kind: skill` unit
  (§4.3a) that lacks an explicit eligibility grant, which fails closed by default and becomes
  load/invoke-eligible only when explicitly granted, bounded by its `action_scope` (C4) — no
  auto-traversal below `trusted` (C5), recorded drops and quarantines (C6), LLM-free (C7),
  data-framed content at every tier (C8), consumer-installed renderer only (C9), in-session
  artifact verification (C10).
- **C11** (v0.18): Verifies every declared `content_hash` at render time; forces
  `load_eligible: false` with both digests recorded on mismatch; never emits
  `content_verified: true` without a matching digest.
- **C12** (v0.18, runtime): Re-verifies the content hash against the exact bytes being injected
  at load time; refuses to load on mismatch.
- **C13** (v0.18): Records `origin_evidence` for every render; never satisfies the `trusted`
  tier's scope condition with `derived` or `none` evidence unless the consumer has explicitly
  configured `allow_derived_origin: true`.
- **C14** (v0.18): When the `trusted` tier rests on a corroboration upgrade, never grants
  standing-context eligibility to a unit without a verified `content_hash`.
- **C15** (v0.19): When a `composition` block is present, resolves all includes/overrides/excludes
  before trust tiering; derives the trust tier from the composing file's signature only; emits
  §7 warnings for `integrity` mismatches, circular includes, and override/exclude references to
  nonexistent unit ids; never allows included sources with lower-tier signatures to elevate the
  composed result's tier. (C17 governs the converse: a `trusted` composing tier never elevates
  *unauthenticated* included content.)
- **C16** (v0.20): Bridges that implement temporal query evaluation (§15.13) MUST: (a) apply
  default temporal filtering against today when neither `as_of` nor `include_all_temporal`
  is set; (b) honor `as_of` for point-in-time reconstruction using `valid_from`/`valid_until`
  bounds; (c) bypass temporal filtering when `include_all_temporal: true`; (d) return error
  code `temporal_query_conflict` when both a non-default `as_of` and `include_all_temporal:
  true` are present in the same request.
- **C17** (v0.21): When a `composition` block resolves to a `trusted`-tier result, the renderer
  MUST NOT emit `load_eligible: true` for any unit originating from an `unverified` or `failed`
  include (§3.11); MUST render `failed`-include units `load_eligible: false` at every tier; and
  MUST emit a §7 warning for every `failed` include recording field, expected, and observed
  values. A signature over the composing file does not authenticate the bytes its includes
  resolve to.
- **C18** (v0.21): Bridges that implement federated temporal evaluation (§3.6
  `manifests[].temporal`) MUST: (a) compute the effective date as `as_of` if set, else today
  **in UTC**; (b) skip — never fetch — sub-manifests outside their validity window, *including*
  a source superseded by a temporally-included successor; (c) bypass manifest-level filtering
  when `include_all_temporal: true`; (d) apply manifest-level temporal before unit-level
  temporal; (e) enforce the filter on **every retrieval path** — point lookups and resource
  enumeration, not only search — so an excluded source's units are unreadable, not merely
  unsearchable; (f) reject an `as_of` that is not a valid ISO-8601 date/datetime rather than
  comparing it lexically. Parsers MUST detect `superseded_by` cycles among `manifests[]`
  entries as a manifest error.
- **C19** (v0.22): The renderer surfaces `trust.agent_requirements` (§3.2) as data and **never
  performs attestation** — it MUST NOT dereference `attestation_url`, `attestation_jwks`, or
  `trusted_providers`, keeping the render deterministic (C1) and network-free (C7). A unit whose
  `access` is `restricted` under a manifest declaring `require_attestation: true` is rendered
  with a `requires_attestation: true` marker; the renderer does **not** on that basis alone set
  `load_eligible: false` (attestation is the agent's runtime act, not the renderer's — gating it
  at render time would be theater). Trust-tier and integrity gating (C4/C11/C17) still apply
  independently.
- **C20** (v0.22): Bridges that implement attestation gating MUST refuse to serve the *content*
  of an `access: restricted` unit — on every retrieval path (search, point lookup, resource
  read) — unless the client has presented the credential type the manifest declares in
  `trust.agent_requirements` (identity via `trusted_providers`, or a credential accepted by
  `attestation_url`). The bridge MUST NOT itself call `attestation_url`; it verifies that a
  declared credential was presented, surfacing the requirement (and refusal reason) as data. A
  restricted unit served to an unattested client is a C20 violation.
- **C21** (v0.22): When a manifest `governs` another (§3.6) and its `agent_requirements` sets
  `propagate_to_governed: true`, an agent resolving the `governs` edge MUST treat the governing
  manifest's attestation requirements as a floor on the governed source, emitting a §7 warning
  when the governed manifest declares weaker requirements (or none). Parsers expose
  `propagate_to_governed`; enforcement is a resolution-time (Level 2) behaviour.
- **C22** (v0.26): When a verifier retrieved the manifest over HTTP(S), the manifest declares a
  `serving.manifest` list (§3.12), and the final post-redirect retrieval URL is **not** in that
  list (per the §3.12 matching rules), the render/plan MUST NOT tier above `known` and MUST emit a
  §7 warning naming both the retrieval URL and the declared list. A **present-but-empty** list
  (`manifest: []`) is an exhaustive-empty assertion — no HTTP(S) URL is authoritative — so *every*
  HTTP(S) retrieval matches nothing and demotes; only an **absent** list means "no assertion" and
  never demotes. A verifier MUST NOT conflate the two. The signer is authentic and the
  bytes intact — but an authorization claim failed, so the manifest is treated as *recognized*, not
  *trusted* (T11, the rogue-representative attack). The retrieval URL is a determinism input to the
  render (C1 preserved), supplied by the consumer's channel as with §16 corroboration; local
  (file/git) retrieval is out of scope, governed by origin evidence (C13). A KCP-aware MCP server
  whose default manifest's `serving.mcp` list omits the server's own public URL SHOULD warn at
  startup (Level 2 SHOULD — a server may not know its public URL).
- **C23** (RFC-0032, envelope and registry). Parses `<manifest>.sig` as a JSON object under the
  strictness rules of §16.2a and assigns `failed` to an envelope that violates them, without
  raising an unhandled error; assigns `failed` when the top-level `algorithm` is not a registered
  name the implementation supports in the current runtime; never infers the algorithm from key
  material; checks the registry's exact key and signature encodings before verifying.
- **C24** (RFC-0032, allowlist binding). Grants allowlist standing only on equality of `key_id`,
  `algorithm` and `public_key` with one allowlist entry, reading an entry without `algorithm` as
  `EdDSA`; records the algorithm of the candidate that determined the tier.
- **C25** (RFC-0032, additional signatures). Accepts `additional_signatures` only under a
  top-level `EdDSA` envelope and only in the shape of §16.2a; verifies every candidate it
  implements and assigns `failed` if any of those fails; records, and never silently ignores,
  candidates it does not implement.
- **C26** (RFC-0033, composite verification). For `ML-DSA-65-Ed25519`: confirms the registry's
  key and signature encoding; rebuilds the message representative exactly as RFC-0033 §4.1
  defines it, with the application context `KCP-MANIFEST-SIG-V1`; accepts only if the ML-DSA-65
  component verifies with the algorithm's Label as its primitive context **and** the Ed25519
  component verifies; rejects a component presented alone, a signature made under another or an
  empty application context, an ML-DSA component made under a context other than the Label, and
  a signature for another parameter set. Treats the algorithm as implemented in the current
  runtime only when the RFC-0033 §4.5 known-answer self-test passes.
- **C27** (RFC-0033, quantum-safe pin). Wherever it applies scope pinning: treats an origin
  covered by the scope of an allowlist entry whose algorithm is quantum-safe as quantum-safe
  pinned (§16.2b); assigns `failed`, and never `known` or `unsigned`, to a manifest from that
  origin unless a verified candidate in a quantum-safe algorithm has allowlist standing,
  including when the verifier cannot verify that algorithm in the current runtime; names the
  pinning `key_id` in the failure reason; records `trust.quantum_safe_pinned` and the determining
  candidate's `quantum_safe` value.
- **C28** (RFC-0033, policy). Determines the tier from the first verified quantum-safe candidate
  with allowlist standing when there is one (§16.2a); when `policy.require_quantum_safe` is
  `true`, never tiers a manifest above `known` unless that candidate is quantum-safe, with
  `reason: signature_not_quantum_safe`; assigns `failed` on a non-boolean `require_quantum_safe`
  value; reports, and never silently ignores, a `require_quantum_safe: true` it does not enforce.

The reference implementation is `kcp render` in [`cli/`](./cli/); the render validation corpus
lives in [`experiments/rfc-0018-render/`](./experiments/rfc-0018-render/) (cases A10–A12, B17–B20
cover the v0.18 content-integrity conformance, C11–C14). Validator-level conformance for the
v0.18/v0.19 fields (`content_hash`, `temporal`) lives in
[`conformance/fixtures/`](./conformance/); cross-language temporal validation is exercised by the
parser test suites. Composition integrity (C17) is implemented in `kcp render` and exercised by
cases B21–B23 in the render corpus — a trusted composing manifest including an unverified, a
verified (matching `manifest_hash`), and a substituted (mismatched pin) remote source.

---

## 17. Observability (v0.16)

Promoted from [RFC-0017](./RFC-0017-Observability-Hooks.md). A local-first observability
convention: bridges and renderers MAY record events to a well-known SQLite database at
`~/.kcp/usage.db` (WAL mode required; writes MUST never block serving). `kcp stats` reads it.

Five tables:

- **`usage_events`** — bridge query traffic and the runtime-depth procedural lifecycle. Columns:
  `timestamp`, `event_type` (`search` | `get_unit` | `inject` | `skill_selected` |
  `plan_formed` | `conclusion` | `action_trace` | `verdict_emitted`), `project`, `query`,
  `unit_id`, `result_count`, `token_estimate`, `manifest_token_total`, `correlation_id` (the
  W3C Trace Context `traceparent` that stitches one procedural run's events into a single trace;
  reuses `trust.audit.require_trace_context`, §3.2). Defined in RFC-0017 §"Event schema". The
  five lifecycle events (`skill_selected` → `verdict_emitted`) are the observable counterpart of
  a `kind: skill` unit (§4.3a). This data remains **local-only**: implementations MUST NOT
  transmit usage events to external services without explicit user consent.
- **`render_events`** — one row per render: `timestamp`, `source_path`, `source_sha256`,
  `origin`, `tier`, `pinned`, `renderer_version`, `lint_rules`, and the four stats counters.
- **`quarantine_events`** — one row per quarantined field, referencing `render_events(id)`:
  `field_path`, `reason`, `original_sha256`.
- **`grant_request_events`** (v0.28, RFC-0026) — the audit trail for §3.14 escalation/grant
  requests. One row per state transition, not one row per request — a request's full history is
  reconstructed by grouping rows on `id`. Columns: `id` (the `GrantRequest`'s own id), `timestamp`,
  `event_type` (`created` | `granted` | `denied` | `expired`), `trigger`
  (`requires_approval` | `insufficient_authority_level` | `confidence_below_threshold`),
  `task_type_ref`, `agent_ref`, `binding_source_refs` (JSON array, populated for
  `insufficient_authority_level`), `current_effective_level`, `requested_level`, `grantor_role`,
  `resolved_by` (populated on `granted`/`denied` rows only), `correlation_id`. Same local-only,
  consent-gated transmission rule as `usage_events` — grant requests can contain sensitive
  internal-escalation context.
- **`prohibited_attempt_events`** (v0.32.1, RFC-0030) — the notify-only audit trail for
  deny-hits (§4.3a negative scope, §4.3b playbook prohibitions). **One row per refused
  attempt** — unlike `grant_request_events` there is no state machine to transition, because a
  deny-hit is final by definition: no row in this table may ever correlate with an enactment
  of the refused action. Columns: `timestamp`, `unit_id` (the `kind: skill` whose enactment
  was refused), `playbook_id` (NULL unless refused inside a `kind: playbook` context),
  `step_id` (NULL likewise), `dimension` (`tools` | `paths` | `capabilities`), `token` (the
  requested tool, path, or capability), `matched_pattern` (the `deny` entry that matched —
  differs from `token` when a path glob fires), `binding_source` (`skill` | `playbook` |
  `both`), `acknowledged_by` (NULL until a human acknowledges the notification; a populated
  value records **acknowledgement only** and MUST NOT enact — see §4.3b *deny finality*),
  `correlation_id`. Rows sharing (`unit_id`, `dimension`, `token`) are the governance signal
  this table exists for: a climbing repeat count means misconfiguration, compromise, or
  probing. Same local-only, consent-gated transmission rule as `usage_events`.

  Where transmission **is** consented (e.g. a dashboard `/trace` sink), the wire format is a
  JSON object with `kind: "prohibited_attempt"` and the same field names — the canonical
  example lives at `conformance/fixtures/observability/prohibited-attempt.json`, and an
  emitter and an ingester are conformant when that fixture round-trips between them.

Wall-clock timestamps live here, not in rendered artifacts — observability wants time;
render determinism (§16.1) forbids it. A repository whose quarantine count moves from 0 to 3
between commits is a security signal, diffable in CI.

---

## Appendix A: Minimal Example

```yaml
kcp_version: "0.20"
project: my-project
version: 1.0.0
units:
  - id: overview
    path: README.md
    intent: "What is this project and how do I get started?"
    scope: global
    audience: [human, agent]
```

---

## Appendix B: Full Example

```yaml
kcp_version: "0.20"
project: wiki.example.org
version: 2.3.0
updated: "2026-03-07"
language: en
license: "Apache-2.0"
indexing: open
hints:
  total_token_estimate: 84000
  unit_count: 9
  recommended_entry_point: about
  has_summaries: true
trust:
  provenance:
    publisher: "Example Corp"
    publisher_url: "https://wiki.example.org"
    contact: "docs@example.org"
  audit:
    agent_must_log: true
    require_trace_context: false
auth:
  methods:
    - type: oauth2
      issuer: "https://auth.example.org"
      scopes: ["read:docs"]
    - type: none
payment:
  default_tier: free
manifests:
  - id: platform-core
    url: "https://platform.example.org/knowledge.yaml"
    label: "Core Platform Services"
    relationship: foundation
    update_frequency: weekly
  - id: security-policies
    url: "https://security.example.org/knowledge.yaml"
    label: "Security & Compliance Policies"
    relationship: governs
    update_frequency: daily

units:
  - id: about
    path: about.md
    intent: "Who maintains this project and what is it for?"
    scope: global
    audience: [human, agent]
    validated: "2026-02-24"
    update_frequency: monthly
    hints:
      token_estimate: 800
      load_strategy: eager
      priority: critical

  - id: architecture-overview
    path: architecture/overview.md
    intent: "What is the high-level architecture and which components exist?"
    format: markdown
    scope: global
    audience: [developer, architect, agent]
    validated: "2026-01-15"
    update_frequency: monthly
    depends_on: [about]
    triggers: [architecture, components, system-design, overview]
    hints:
      token_estimate: 18000
      load_strategy: lazy
      priority: supplementary
      density: dense
      summary_available: true
      summary_unit: architecture-tldr

  - id: architecture-tldr
    path: architecture/overview-tldr.md
    intent: "What is the high-level architecture in 400 words?"
    format: markdown
    scope: global
    audience: [developer, architect, agent]
    depends_on: [about]
    hints:
      token_estimate: 500
      load_strategy: eager
      priority: critical
      summary_of: architecture-overview

  - id: api-spec
    path: api/openapi.yaml
    kind: schema
    intent: "What endpoints does the API expose and what do they accept?"
    format: openapi
    content_type: "application/vnd.oai.openapi+yaml;version=3.1"
    scope: module
    audience: [developer, agent]
    validated: "2026-02-25"
    update_frequency: weekly
    depends_on: [architecture-overview]
    triggers: [api, endpoints, openapi, rest]
    hints:
      token_estimate: 12000
      load_strategy: lazy
      priority: reference
      density: dense

  - id: deployment-guide
    path: ops/deployment.md
    intent: "How do I deploy version 3.x to production?"
    scope: project
    audience: [operator, developer, agent]
    validated: "2026-02-20"
    update_frequency: rarely
    depends_on: [architecture-overview]
    supersedes: deployment-guide-v2
    triggers: [deployment, production, release, kubernetes, docker]
    external_depends_on:
      - manifest: platform-core
        unit: infra-config
        on_failure: warn
      - manifest: security-policies
        unit: deployment-policy
        on_failure: degrade
    hints:
      token_estimate: 8000
      load_strategy: lazy
      priority: supplementary

  - id: authentication-api
    path: api/authentication.md
    intent: "How do I authenticate API requests using OAuth 2.0?"
    scope: module
    audience: [developer, agent]
    validated: "2026-02-18"
    depends_on: [architecture-overview]
    triggers: [oauth2, authentication, bearer-token, jwt, api-security]
    hints:
      token_estimate: 4000
      load_strategy: lazy

  - id: pre-commit-gate
    kind: policy
    path: .husky/pre-commit
    intent: "What checks run automatically before every commit?"
    format: text
    scope: project
    audience: [developer, agent]
    validated: "2026-02-10"
    access: restricted
    auth_scope: dev-team
    sensitivity: internal
    indexing: read-only
    hints:
      token_estimate: 200
      load_strategy: lazy

  - id: methodology-no
    path: docs/methodology-no.md
    intent: "Hvilken utviklingsmetodologi brukes?"
    language: "no"
    scope: global
    audience: [human]
    validated: "2026-01-15"
    license:
      spdx: "CC-BY-4.0"
      url: "https://creativecommons.org/licenses/by/4.0/"
      attribution_required: true
    hints:
      token_estimate: 6000
      load_strategy: lazy

  - id: deployment-guide-v2
    path: archive/deployment-v2.md
    intent: "Legacy deployment procedure for version 2.x (superseded)."
    scope: project
    audience: [agent]
    validated: "2025-09-01"
    deprecated: true
    hints:
      load_strategy: never
      priority: reference

relationships:
  - from: architecture-overview
    to: deployment-guide
    type: enables
  - from: architecture-overview
    to: authentication-api
    type: enables
  - from: about
    to: architecture-overview
    type: context
  - from: deployment-guide
    to: deployment-guide-v2
    type: supersedes
```

---

## Appendix C: llms.txt Integration

To declare a KCP manifest that is not at the root, add a `knowledge:` line to the `llms.txt`
header:

```
# My Project

> A project that does useful things.
> knowledge: /docs/knowledge.yaml

## Docs

- /docs/overview.md: Project overview
```

---

## Appendix D: Reference Implementations

The following open-source projects implement KCP concepts and serve as reference implementations.

### Synthesis

[github.com/exoreaction/synthesis](https://github.com/exoreaction/synthesis)

A KCP-native knowledge infrastructure server. Synthesis indexes workspaces (code, documentation,
configuration, PDFs) and exposes them via MCP with sub-second retrieval.

**Bi-directional KCP integration:**
- **Consumes** `knowledge.yaml`: during `synthesis scan`, any `knowledge.yaml` found at a repo
  root is parsed to understand unit boundaries, intent, and relationships — no separate import
  step needed. Repos without a manifest fall back to heuristic detection.
- **Produces** `knowledge.yaml`: `synthesis export --format kcp` generates a manifest from any
  indexed workspace, making it immediately compatible with KCP-aware tooling.

The `synthesis dispatch` command composes skill matching, file retrieval, and team-conflict
detection into a single call that returns a ready-to-use agent configuration — a KCP-native
pattern for supervisor/orchestrator agent architectures.

### kcp-commands

[github.com/cantara/kcp-commands](https://github.com/cantara/kcp-commands)

A Claude Code hook that applies KCP at the Bash tool boundary. Each manifest is a
`knowledge.yaml`-compatible description of a CLI command. Three phases:

- **Phase A** (PreToolUse): injects concise syntax context before execution — eliminates `--help` calls
- **Phase B** (PostToolUse, via daemon `/filter/{key}`): strips noise patterns and truncates large outputs before they reach the model's context window
- **Phase C** (v0.9.0, EventLogger): appends a JSON event to `~/.kcp/events.jsonl` on every Bash hook call — `{"ts":"...","session_id":"...","project_dir":"...","tool":"Bash","command":"...","manifest_key":"..."}` — consumed by kcp-memory for tool-level episodic memory

Ships with 284 bundled manifests covering Git, Linux/macOS, Docker, Kubernetes, cloud CLIs,
build tools, database clients, and more. Daemon on `localhost:7734` (virtual threads, ~12ms
warm latency). Falls back to Node.js CLI if daemon not running.

Measured impact: **67,352 tokens saved per session — 33.7% of a 200K context window recovered.**

### opencode-kcp-plugin

[npmjs.com/package/opencode-kcp-plugin](https://www.npmjs.com/package/opencode-kcp-plugin) ·
[source](https://github.com/Cantara/knowledge-context-protocol/tree/main/plugins/opencode)

A plugin for [OpenCode](https://github.com/anomalyco/opencode) that reduces explore-agent tool
calls by 73–80% using a project's `knowledge.yaml` manifest. Uses two hooks:
`experimental.chat.system.transform` to inject the full knowledge map into every session's system
prompt, and `tool.execute.after` to annotate glob/grep results with KCP intent strings.

Install: `npm install opencode-kcp-plugin`. Configure: `"plugin": ["opencode-kcp-plugin"]` in
`opencode.json`. Zero overhead when no `knowledge.yaml` is present.

### kcp-memory

[github.com/cantara/kcp-memory](https://github.com/Cantara/kcp-memory)

The episodic memory layer for Claude Code. Indexes `~/.claude/projects/**/*.jsonl` session
transcripts and `~/.kcp/events.jsonl` tool-call events (written by kcp-commands Phase C) into
a local SQLite+FTS5 database, making past sessions and individual tool invocations searchable
in milliseconds.

Three-layer model this completes:

| Layer | What it holds | Provided by |
|-------|--------------|-------------|
| **Working** | Current context window | Claude Code |
| **Episodic** | What happened in past sessions | kcp-memory |
| **Semantic** | What the workspace means | Synthesis |

Available as a CLI, HTTP daemon (`localhost:7735`), and MCP server (6 tools):

| MCP Tool | What it answers |
|----------|----------------|
| `kcp_memory_search` | FTS5 search over session transcripts |
| `kcp_memory_events_search` | FTS5 search over tool-call events |
| `kcp_memory_list` | Recent sessions, optionally by project |
| `kcp_memory_stats` | Aggregate statistics |
| `kcp_memory_session_detail` | Full content of a specific session |
| `kcp_memory_project_context` | Auto-detect project from `PWD`, return last 5 sessions + 20 events |

`kcp_memory_project_context` is designed for session-start invocation: it reads the current
working directory from the process environment and surfaces recent history with no query required
— closing the blank-slate problem structurally.

Install: `curl -fsSL https://raw.githubusercontent.com/Cantara/kcp-memory/main/bin/install.sh | bash`

---

*Knowledge Context Protocol — proposed by [eXOReaction AS](https://www.exoreaction.com), Oslo, Norway.*
*Spec repository: [github.com/cantara/knowledge-context-protocol](https://github.com/cantara/knowledge-context-protocol)*
