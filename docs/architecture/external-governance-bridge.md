# External Governance Bridge Protocol Specification (v1.0-rc1)

> **Status**: Release Candidate 1 (`v1.0-rc1`)  
> **Scope**: Cross-system governance protocol between the DCOS Control Plane and external execution targets via a thin Adapter boundary.

## 1. Design Goal & Non-Goals

The External Governance Bridge defines a minimal, verifiable, cryptographically bound protocol so external systems (CI/CD runners, infrastructure operators, SaaS workflow engines, or local service controllers) can delegate **authorization and human approval** to the DCOS Control Plane without embedding DCOS internals.

- **Control Plane (DCOS)** owns policy evaluation (`ALLOW` / `HOLD` / `DENY`), human approval workflows, cryptographic release issuance, observation/reconciliation tracking, and causal audit logging.
- **External Adapter** owns business intent mapping, request signature verification, anti-replay enforcement, secondary precondition verification at execution time, idempotent execution, and asynchronous receipt reporting.
- **Non-goal**: An adapter is a **protocol verifier and narrow execution shim**—never a second DCOS, never a general-purpose agent orchestration framework.

---

## 2. Trust Boundary

```text
+-----------------------------------+          Control-to-Target KeyRing           +-----------------------------------+
|        DCOS Control Plane         |  -------- POST {callback_url} (202) -------> |        External Adapter           |
|                                   |  <------- POST /api/v1/bridge/proposals ---- |                                   |
| - Policy Verdict (ALLOW/HOLD/DENY)|  <------- POST /api/v1/bridge/receipts ----- | - Intent & Action Digest Mapping  |
| - Human Approval & TTL Expiry     |          Target-to-Control KeyRing           | - Signature & KeyRing Verify      |
| - Release Credential Issuance     |  -------- GET  {reconcile_url}/{id} -------> | - Nonce Anti-Replay & Idempotency |
| - Observation & Reconciliation    |                                              | - Preconditions Check & Execution |
+-----------------------------------+                                              +-----------------------------------+
```

1. **Zero Implicit Trust**: The adapter MUST NOT execute a side effect merely because a proposal was submitted; it MUST verify a cryptographically signed `Release` credential issued by DCOS (or a signed `ALLOW` release).
2. **Defense Against Drift**: Between `PROPOSED` (or `HELD`) and actual execution, external resources may change. The adapter MUST re-evaluate all declared `preconditions` immediately prior to execution and abort with `STALE_REJECTED` if any check fails.
3. **Fail-Closed Persistence**: Release acceptance (`202 Accepted`) MUST only be returned after the release record is durably persisted to local storage, ensuring retries and crashes cannot cause duplicate side effects.

---

## 3. Pluggable Preconditions (`preconditions`)

Preconditions are declared as an ordered array of typed predicates attached to a `Proposal` and bound into the `Release` credential. `state_digest` is only one optional strategy; systems are NOT required to expose a database version hash.

| Type | Purpose | Typical Fields |
| :--- | :--- | :--- |
| `file_sha256` | Verify a target file's exact content hash before mutation | `path`, `expected_sha256` |
| `service_health` | Verify a managed service is in an expected health/lifecycle state | `service_name`, `expected_status` |
| `resource_digest` | Verify an arbitrary external resource snapshot digest | `resource_id`, `expected_digest` |
| `state_digest` | Verify a database/state-store version or ETag digest | `store_id`, `expected_digest` |

All preconditions MUST pass atomically before side-effect execution begins. If any precondition fails at execution time:
- Side-effect execution MUST NOT occur (`sideEffectCount === 0`).
- The adapter MUST transition the release to terminal state `STALE_REJECTED` and emit a signed receipt with failure details.

---

## 4. State Machine

### 4.1 Business Governance & Execution Lifecycle

```text
                      +--> AUTHORIZED -------------------+
                      |                                  v
PROPOSED -------------+--> HELD --> APPROVED --------> DISPATCHING --+--> RELEASED --> EXECUTING --+--> EXECUTED
                      |     |                                        |                             +--> EXEC_FAILED
                      |     +--> DENIED (terminal)                   |                             +--> STALE_REJECTED
                      |     +--> EXPIRED (terminal)                  +--> DELIVERY_FAILED (retryable)
                      +--> DENIED (terminal)
```

| State | Owner | Description |
| :--- | :--- | :--- |
| `PROPOSED` | Control Plane | Action proposal received with canonical `action_digest` and `preconditions`. |
| `AUTHORIZED` | Control Plane | Low-risk policy verdict `ALLOW`; immediately eligible for release dispatch. |
| `HELD` | Control Plane | High-risk policy verdict `HOLD`; awaiting explicit human approval before `expires_at`. |
| `DENIED` | Control Plane | Terminal rejection by policy or human reviewer; no `Release` is ever issued. |
| `EXPIRED` | Control Plane | Terminal expiration of a `HELD` proposal whose TTL elapsed without approval. |
| `APPROVED` | Control Plane | Human reviewer approved a `HELD` proposal; ready to mint and dispatch a `Release`. |
| `DISPATCHING` | Control Plane | Control plane is sending `POST {delivery.callback_url}` with a signed `Release`. |
| `DELIVERY_FAILED` | Control Plane | Network/transport failure or non-2xx before adapter persisted the `Release`; retryable with a **new Nonce** and the **same `release_id`**. |
| `RELEASED` | Control Plane / Adapter | Adapter verified and durably persisted the `Release` (`HTTP 202 Accepted`). |
| `EXECUTING` | Adapter | Adapter passed preconditions and began side-effect execution. |
| `EXECUTED` | Adapter (Terminal) | Side effect completed cleanly; immutable receipt recorded. |
| `EXEC_FAILED` | Adapter (Terminal) | Execution failed after preconditions passed; immutable receipt recorded. |
| `STALE_REJECTED` | Adapter (Terminal) | Execution aborted before any side effect because a precondition drifted. |

### 4.2 Control-Plane Observation & Reconciliation States (Strictly Separated)

Control-plane observation states track **receipt visibility**, NOT business execution outcomes:

| Observation State | Meaning | Rule |
| :--- | :--- | :--- |
| `RECEIPT_PENDING` | Release was accepted (`202`), awaiting asynchronous receipt from adapter. | Normal post-release waiting state. |
| `RECEIPT_TIMEOUT` | No terminal receipt arrived within the configured receipt SLA window. | **MUST NOT** overwrite business state to `EXEC_FAILED`. |
| `RECONCILIATION_REQUIRED` | Control plane must actively poll `GET {delivery.reconcile_base_url}/{release_id}` (`GET /release/:releaseId` compatibility alias) to recover authoritative terminal state. | Converges to `EXECUTED`, `EXEC_FAILED`, or `STALE_REJECTED` once adapter is reachable. |

> **Invariant**: Network partitions on the outbound receipt channel MUST NEVER fabricate `EXEC_FAILED`. Only the adapter's authoritative receipt (pushed or pulled via reconciliation) may settle a `RELEASED` execution into a terminal business state.

---

## 5. Security, Key Isolation & Release Binding

### 5.1 Bidirectional Isolated Key Rings & Smooth Rotation

- **Strict Direction Isolation**:
  - `Control-to-Target` keys sign control-plane requests (`POST /release`, `GET /receipts/:releaseId`).
  - `Target-to-Control` keys sign adapter requests (`POST /api/v1/bridge/proposals`, `POST /api/v1/bridge/receipts`).
  - A compromised key in one direction MUST NOT validate requests in the opposite direction.
- **Multi-Version Key Ring (`active` + `retiring`)**:
  - Each side maintains a key ring mapping `key_id` (`kid`) → `{ secret, status: "active" | "retiring" | "revoked" }`.
  - New requests are always signed with the `active` key.
  - Verifiers accept both `active` and `retiring` keys (and reject `revoked` or unknown keys).
  - Rotating from `kid_v1` (`active` → `retiring`) to `kid_v2` (`active`) while proposals are `HELD` allows in-flight releases and receipts to verify seamlessly with zero downtime.

### 5.2 Canonical Signing String & Verification

Every authenticated HTTP request MUST carry:
- `X-DCOS-Key-Id`: Key identifier (`kid`)
- `X-DCOS-Timestamp`: Unix epoch milliseconds (string)
- `X-DCOS-Nonce`: Single-use random nonce — MUST consist exclusively of printable ASCII characters (`U+0021–U+007E`, no whitespace) with length `>= 16`. Any nonce violating this format MUST be rejected with **`401 ERR_INVALID_SIGNATURE`** *before* HMAC verification and MUST NOT be written to the nonce ledger (`nonces.json`).
- `X-DCOS-Signature`: Lowercase hex `HMAC-SHA256` digest

The canonical signing input is exact UTF-8 concatenation joined by `\n`:

```text
HTTP_METHOD + "\n" +
PATH_WITH_QUERY + "\n" +
KEY_ID + "\n" +
TIMESTAMP + "\n" +
NONCE + "\n" +
SHA256_HEX(RAW_BODY)
```

Strict verification order (fail-closed; **rejected requests MUST NOT record the nonce**):
1. **Auth header presence**: Verify `X-DCOS-Key-Id`, `X-DCOS-Timestamp`, `X-DCOS-Nonce`, and `X-DCOS-Signature` are all present (`401 ERR_INVALID_SIGNATURE`).
2. **Nonce format**: Verify `X-DCOS-Nonce` matches printable ASCII `U+0021–U+007E` (no spaces) and length `>= 16` (`401 ERR_INVALID_SIGNATURE`).
3. **`key_id` lookup**: Verify `X-DCOS-Key-Id` resolves to an `active` or `retiring` key in the expected directional KeyRing (`401 ERR_INVALID_SIGNATURE`).
4. **Timestamp window**: Verify `X-DCOS-Timestamp` is a valid integer within the allowed clock skew window (default `±300,000 ms` / 5 minutes) (`401 ERR_TIMESTAMP_SKEW`).
5. **HMAC verification**: Compute `HMAC-SHA256` over the canonical string (`HTTP_METHOD` uppercase, `PATH_WITH_QUERY` exact, `SHA256_HEX(RAW_BODY)` lowercase 64-char hex, empty string `""` for `GET` with no body) and compare using constant-time equality (`crypto.timingSafeEqual` / `hmac.compare_digest` / `hmac.Equal`) (`401 ERR_INVALID_SIGNATURE`).
6. **Envelope & Nonce ledger**: Validate JSON structure, `key_id` body/header match, `expires_at`, `audience`, `system_id`, `action_digest`, then atomically check & commit the nonce ledger (`409 ERR_NONCE_REPLAY` on duplicate nonce) together with `releases.json` authorization conflict checks.

### 5.3 Deterministic `action_digest`

`action_digest` is computed over the canonical JSON serialization (no insignificant whitespace, UTF-8 encoded) of the action payload:

```text
action_digest = "sha256:" + SHA256_HEX(CANONICAL_JSON(action_payload))
```

#### Number, String & Key-Order Rules

To guarantee bit-for-bit identical digests across heterogeneous runtimes (TypeScript/V8, Python, Go, Rust, JVM):
1. **Numbers (Safe Integers Only)**: All numeric values in `action` MUST be finite safe integers within `±(2^53 - 1)` (`-9007199254740991` to `9007199254740991`). Floats/decimals, scientific notation (e.g. `1e5`), negative zero (`-0`), `NaN`, and `Infinity` MUST be rejected with **`400 ERR_INVALID_PAYLOAD`**.
2. **Strings & Escaping**:
   - Do **NOT** apply HTML escaping: `<`, `>`, and `&` MUST be emitted verbatim (e.g. in Go, configure `enc.SetEscapeHTML(false)` or use a custom canonical encoder).
   - `U+2028` (LINE SEPARATOR) and `U+2029` (PARAGRAPH SEPARATOR) MUST be emitted as raw UTF-8 bytes, not `\u2028`/`\u2029`.
   - Lone UTF-16 surrogates (`U+D800–U+DFFF` unpaired) in any string value or object key MUST be rejected with **`400 ERR_INVALID_PAYLOAD`** (preventing cross-runtime UTF-8 encoding crashes).
3. **Object Key Ordering (UTF-16 Code Units)**: Object keys MUST be sorted in ascending **UTF-16 code unit** order (matching ECMAScript `Array.prototype.sort` / RFC 8785 JCS; in Python, sort by `key.encode("utf-16-be")`).
   - **Normative Test Vector**: `{"\ue000":1,"😀":2}` MUST canonicalize to `{"😀":2,"\ue000":1}` (because `"😀"` encodes to UTF-16 surrogate pair `0xD83D 0xDE00`, which sorts before BMP code unit `0xE000`).

The adapter MUST recompute `action_digest` from the received `action` payload and compare it in constant time against `release.action_digest`. Any parameter tampering between approval and execution MUST be rejected before execution (`422 ERR_ACTION_DIGEST_MISMATCH`).

### 5.4 Release Credential Strong Binding

Every signed `Release` credential MUST bind all of the following fields:

| Field | Requirement |
| :--- | :--- |
| `proposal_id` | Original proposal identifier |
| `hold_id` | Associated hold identifier (`null` for direct `ALLOW` releases) |
| `release_id` | Globally unique, immutable execution idempotency key |
| `system_id` | Target system identifier; MUST match adapter's configured `systemId` |
| `audience` | Target adapter audience URI/identifier; MUST match adapter's configured `audience` |
| `action_digest` | `sha256:<64-hex>` digest of canonical `action` payload |
| `target_resource` | Canonical identifier of the resource being mutated |
| `expires_at` | ISO-8601 UTC timestamp after which the release MUST be rejected (`ERR_RELEASE_EXPIRED`) |
| `key_id` | Signing key identifier; MUST match `X-DCOS-Key-Id` header |

---

## 6. Anti-Replay vs. Idempotency (Strict Separation)

| Scenario | Same `Nonce`? | Same `release_id`? | Required Adapter Behavior |
| :--- | :---: | :---: | :--- |
| **Replay attack** | Yes | Any | **Reject immediately** (`409 Conflict`, code `ERR_NONCE_REPLAY`). Zero state change, zero side effect. |
| **Authorization conflict** | No (fresh `Nonce`) | Yes (mismatched binding) | **Reject immediately** (`409 Conflict`, code `ERR_RELEASE_ID_CONFLICT` with `mismatched_fields`). Freezes only the 6 authorization-binding fields (`proposal_id`, `action_digest`, `system_id`, `audience`, `target_resource`, `hold_id`); excludes `expires_at` and `key_id`. |
| **Proposal conflict** | No (fresh `Nonce`) | No (same `proposal_id`, new `release_id`) | **Reject immediately** (`409 Conflict`, code `ERR_PROPOSAL_RELEASE_CONFLICT` with `existing_release_id`). |
| **Control-plane retry (in-flight)** | No (fresh `Nonce`) | Yes (`RELEASED` / `EXECUTING`) | Record new `Nonce`, return **`202 Accepted`** with current state. Zero duplicate side effect. |
| **Control-plane retry (terminal)** | No (fresh `Nonce`) | Yes (`EXECUTED` / `EXEC_FAILED` / `STALE_REJECTED`) | Record new `Nonce`, return **`200 OK`** with the persisted `Receipt`. Zero duplicate side effect. |
| **Fresh release** | No (fresh `Nonce`) | No (new `release_id`) | Verify signature, window, expiry, bindings, `action_digest`; persist `Nonce` + `RELEASED` record atomically; return **`202 Accepted`**; trigger asynchronous precondition check + execution. |

---

## 7. Companion Specifications

- Wire contract & JSON schemas: [`docs/protocols/bridge-http-contract.md`](../protocols/bridge-http-contract.md)
- Conformance test matrix (`CT-01` ~ `CT-12`): [`docs/protocols/bridge-conformance-tests.md`](../protocols/bridge-conformance-tests.md)
- Reference implementations:
  - TypeScript: [`examples/external-governance-bridge/reference-adapter/`](../../examples/external-governance-bridge/reference-adapter/)
  - Python 3 (stdlib): [`examples/external-governance-bridge/ops-runner-python/`](../../examples/external-governance-bridge/ops-runner-python/)
  - Go (stdlib): [`examples/external-governance-bridge/dcos-bridge-go/`](../../examples/external-governance-bridge/dcos-bridge-go/)
- Integration guides:
  - FreeHand / Minimalist Executor Write Gate: [`examples/external-governance-bridge/freehand-gate/README.md`](../../examples/external-governance-bridge/freehand-gate/README.md)
