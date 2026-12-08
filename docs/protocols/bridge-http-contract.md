# External Governance Bridge HTTP/JSON Wire Contract (v1.0-rc1)

> Companion to [`docs/architecture/external-governance-bridge.md`](../architecture/external-governance-bridge.md).

## 1. Common Headers & Authentication

All control-plane ↔ adapter HTTP requests use `Content-Type: application/json; charset=utf-8` (for requests with a body) and MUST include:

| Header | Format | Description |
| :--- | :--- | :--- |
| `X-DCOS-Key-Id` | string | Signing key ID in the sender's KeyRing (`kid_v1`, `kid_v2`, …) |
| `X-DCOS-Timestamp` | integer ms string | Sender UTC epoch milliseconds |
| `X-DCOS-Nonce` | string (≥16 chars) | Single-use random nonce for this HTTP attempt |
| `X-DCOS-Signature` | 64-char hex | `HMAC-SHA256(keySecret, canonicalString)` |

### Canonical String

```text
{HTTP_METHOD}\n{PATH_WITH_QUERY}\n{X-DCOS-Key-Id}\n{X-DCOS-Timestamp}\n{X-DCOS-Nonce}\n{SHA256_HEX(RAW_BODY)}
```

- `Control-to-Target` requests (`POST {callback_url}`, `GET {callback_url}/{release_id}` / `GET /receipts/:releaseId`) are signed with the **Control-to-Target** KeyRing.
- `Target-to-Control` requests (`POST /api/v1/bridge/proposals`, `POST /api/v1/bridge/receipts`) are signed with the **Target-to-Control** KeyRing.

---

## 2. Core Principle: Decoupling Delivery Ack from Execution Outcome

1. **Delivery Acknowledgement (`HTTP 202 Accepted`)**:
   - When the adapter receives a valid `POST {delivery.callback_url}` (e.g. `POST /release`), verifies all cryptographic & binding checks, and **durably persists** the `Release` record, it MUST immediately return **`HTTP 202 Accepted`**.
   - `202 Accepted` means ONLY that the adapter has durably accepted custody of the release. The control plane transitions the release from `DISPATCHING` → `RELEASED` and sets observation state to `RECEIPT_PENDING`.
2. **Asynchronous Execution Reporting (`POST /api/v1/bridge/receipts`)**:
   - Execution transitions (`EXECUTING`) and terminal outcomes (`EXECUTED`, `EXEC_FAILED`, `STALE_REJECTED`) are reported asynchronously by the adapter to the control plane's receipt endpoint, with exponential backoff retry on transient failures.
3. **Idempotent Redelivery (`HTTP 200 OK` vs `202 Accepted`)**:
   - If the control plane retries the **same `release_id`** with a **new `Nonce`** (e.g. after a lost HTTP response):
     - If the release is already in a terminal state (`EXECUTED` / `EXEC_FAILED` / `STALE_REJECTED`), the adapter MUST return **`HTTP 200 OK`** with the persisted `Receipt` body.
     - If the release is still `RELEASED` or `EXECUTING`, the adapter MUST return **`HTTP 202 Accepted`** with current status.
     - In BOTH cases, **zero duplicate side effects** may occur.
4. **Reconciliation Pull (`GET {callback_url}/{release_id}` or `GET /receipts/:releaseId`)**:
   - When the control plane enters `RECEIPT_TIMEOUT` → `RECONCILIATION_REQUIRED`, it queries the adapter's reconciliation endpoint to fetch the authoritative persisted `Receipt` (or current non-terminal status).

---

## 3. Endpoint Contracts

### 3.1 Submit Proposal (Target → Control Plane)

`POST /api/v1/bridge/proposals`

**Request Body:**
```json
{
  "proposal_id": "prop_01",
  "system_id": "sandbox-fs-service",
  "audience": "bridge://sandbox-fs-service",
  "risk_level": "high",
  "target_resource": "file:///sandbox/config.json",
  "action": {
    "type": "write_file",
    "path": "config.json",
    "content": "{\"mode\":\"production\"}"
  },
  "action_digest": "sha256:...",
  "preconditions": [
    {
      "type": "file_sha256",
      "path": "config.json",
      "expected_sha256": "..."
    }
  ],
  "delivery": {
    "callback_url": "http://127.0.0.1:PORT/release",
    "reconcile_base_url": "http://127.0.0.1:PORT/receipts"
  }
}
```

**Response (`200 OK` / `202 Accepted`):**
```json
{
  "proposal_id": "prop_01",
  "verdict": "HOLD",
  "state": "HELD",
  "hold_id": "hold_01",
  "expires_at": "2026-12-08T11:00:00.000Z"
}
```
(`verdict`: `"ALLOW"` | `"HOLD"` | `"DENY"`; `state`: `"AUTHORIZED"` | `"HELD"` | `"DENIED"`.)

---

### 3.2 Deliver Release Credential (Control Plane → Target)

`POST {delivery.callback_url}` (reference adapter path: `POST /release`)

**Request Body:**
```json
{
  "proposal_id": "prop_01",
  "hold_id": "hold_01",
  "release_id": "rel_01",
  "system_id": "sandbox-fs-service",
  "audience": "bridge://sandbox-fs-service",
  "target_resource": "file:///sandbox/config.json",
  "action": {
    "type": "write_file",
    "path": "config.json",
    "content": "{\"mode\":\"production\"}"
  },
  "action_digest": "sha256:...",
  "preconditions": [
    {
      "type": "file_sha256",
      "path": "config.json",
      "expected_sha256": "..."
    }
  ],
  "expires_at": "2026-12-08T11:00:00.000Z",
  "key_id": "kid_v1",
  "receipt_url": "http://127.0.0.1:PORT/api/v1/bridge/receipts"
}
```

**Responses:**
- **`202 Accepted`** (freshly accepted OR in-flight idempotent retry with new `Nonce`):
  ```json
  {
    "accepted": true,
    "idempotent_replay": false,
    "release_id": "rel_01",
    "state": "RELEASED"
  }
  ```
- **`200 OK`** (idempotent retry with new `Nonce` for an already-terminal `release_id`):
  ```json
  {
    "accepted": true,
    "idempotent_replay": true,
    "release_id": "rel_01",
    "state": "EXECUTED",
    "receipt": {
      "release_id": "rel_01",
      "proposal_id": "prop_01",
      "hold_id": "hold_01",
      "system_id": "sandbox-fs-service",
      "state": "EXECUTED",
      "action_digest": "sha256:...",
      "executed_at": "2026-12-08T10:40:01.123Z",
      "evidence": {
        "execution_count": 1,
        "file_sha256": "...",
        "mtime_ms": 1796700001123
      }
    }
  }
  ```
- **Error Responses**: see Section 4.

---

### 3.3 Report Execution Receipt (Target → Control Plane)

`POST /api/v1/bridge/receipts`

**Request Body:**
```json
{
  "release_id": "rel_01",
  "proposal_id": "prop_01",
  "hold_id": "hold_01",
  "system_id": "sandbox-fs-service",
  "state": "EXECUTED",
  "action_digest": "sha256:...",
  "executed_at": "2026-12-08T10:40:01.123Z",
  "error_code": null,
  "error_message": null,
  "evidence": {
    "execution_count": 1,
    "file_sha256": "...",
    "mtime_ms": 1796700001123
  }
}
```
(`state` is `"EXECUTING"`, `"EXECUTED"`, `"EXEC_FAILED"`, or `"STALE_REJECTED"`.)

**Response (`200 OK`):**
```json
{
  "acknowledged": true,
  "release_id": "rel_01",
  "state": "EXECUTED"
}
```

---

### 3.4 Reconciliation Pull (Control Plane → Target)

`GET /receipts/:releaseId` (and alias `GET {callback_url}/:releaseId`, e.g. `GET /release/:releaseId`)

Signed with `Control-to-Target` KeyRing (with empty body `""`).

**Response (`200 OK`):**
```json
{
  "release_id": "rel_01",
  "state": "EXECUTED",
  "receipt": {
    "release_id": "rel_01",
    "proposal_id": "prop_01",
    "hold_id": "hold_01",
    "system_id": "sandbox-fs-service",
    "state": "EXECUTED",
    "action_digest": "sha256:...",
    "executed_at": "2026-12-08T10:40:01.123Z",
    "evidence": {
      "execution_count": 1,
      "file_sha256": "...",
      "mtime_ms": 1796700001123
    }
  }
}
```
- Returns `404 Not Found` (`ERR_RELEASE_NOT_FOUND`) if `release_id` was never persisted.

---

## 4. Standardized Error Codes

| HTTP Status | `error_code` | Condition |
| :---: | :--- | :--- |
| `400` | `ERR_INVALID_PAYLOAD` | Malformed JSON or missing required fields |
| `401` | `ERR_INVALID_SIGNATURE` | Missing/unknown/revoked `key_id`, `key_id` body/header mismatch, or invalid HMAC signature |
| `401` | `ERR_TIMESTAMP_SKEW` | `X-DCOS-Timestamp` outside allowed clock skew window |
| `403` | `ERR_AUDIENCE_MISMATCH` | `release.audience` does not match adapter `audience` |
| `403` | `ERR_SYSTEM_MISMATCH` | `release.system_id` does not match adapter `system_id` |
| `409` | `ERR_NONCE_REPLAY` | Exact `X-DCOS-Nonce` already seen (anti-replay rejection) |
| `409` | `ERR_RELEASE_ID_CONFLICT` | Same `release_id` submitted with mismatched `proposal_id`, `action_digest`, `system_id`, `audience`, `target_resource`, or `hold_id` |
| `409` | `ERR_PROPOSAL_RELEASE_CONFLICT` | Different `release_id` attempting to bind to an already-accepted `proposal_id` |
| `410` | `ERR_RELEASE_EXPIRED` | Current time is past `release.expires_at` |
| `422` | `ERR_ACTION_DIGEST_MISMATCH` | Recomputed canonical `action_digest` does not match `release.action_digest` |
| `404` | `ERR_RELEASE_NOT_FOUND` | Reconciliation query for an unknown `release_id` |
