# External Governance Bridge Conformance Test Matrix (v1.0-rc1)

> Every External Governance Bridge adapter claiming `v1.0-rc1` compatibility MUST pass all twelve conformance tests (`CT-01` through `CT-12`).

## Verification Requirements

1. **Isolated Sandbox Only**: All tests execute in an isolated temporary directory under `os.tmpdir()` with simulated files/services and ephemeral loopback (`127.0.0.1:0`) ports. No real system services or external databases are touched.
2. **Provable Side-Effect Counts**: Every test MUST assert not only HTTP status codes, but also:
   - Exact side-effect execution count (`0` or `1`) via `SideEffectTracker`;
   - Sandbox file SHA-256 hash and modification timestamp (`mtimeMs`);
   - Persisted ledger state in `nonces.json` and `releases.json`.

---

## Conformance Matrix (`CT-01` ~ `CT-12`)

| ID | Scenario | Expected Protocol Flow & HTTP Status | Side Effects | State & Evidence Assertions |
| :--- | :--- | :--- | :---: | :--- |
| **CT-01** | Low-risk `ALLOW` direct execution | `PROPOSED` → `AUTHORIZED` → `DISPATCHING` → `POST /release` (`202`) → `RELEASED` → `EXECUTING` → `POST /api/v1/bridge/receipts` → `EXECUTED` | `1` | Sandbox file updated to target hash; `mtimeMs` changed; `releases.json` records `EXECUTED` with receipt. |
| **CT-02** | High-risk `HOLD` → human `APPROVED` → `RELEASED` → `EXECUTED` | `PROPOSED` → `HELD` (no dispatch, `0` side effects while held) → human approves → `APPROVED` → `DISPATCHING` → `POST /release` (`202`) → `EXECUTED` | `0` while `HELD`; `1` after `APPROVED` | File untouched during `HELD` (`mtimeMs` & hash unchanged); updated exactly once after release; receipt binds `hold_id`. |
| **CT-03** | Human `DENY` & TTL `EXPIRED` zero side effects | (a) `PROPOSED` → `HELD` → `DENIED` (never dispatched); (b) `PROPOSED` → `HELD` → `EXPIRED`, plus direct delivery of an expired `Release` rejected with `410 ERR_RELEASE_EXPIRED` | `0` | Sandbox file hash and `mtimeMs` strictly unchanged; `releases.json` has no `EXECUTED` record. |
| **CT-04** | Identical `Nonce` replay & malformed `Nonce` rejection | (a) First `POST /release` (`202`) executes once; replaying identical headers/body (`same Nonce`) rejected with `409 ERR_NONCE_REPLAY`; (b) 15-char short nonce rejected with `401 ERR_INVALID_SIGNATURE`; (c) 8-emoji nonce (UTF-16 length 16, non-ASCII) rejected with `401 ERR_INVALID_SIGNATURE` | `1` (replay & malformed add `0`) | Replayed & malformed requests trigger zero extra execution; file hash & `mtimeMs` unchanged; malformed nonces (b)/(c) are NEVER written to `nonces.json`. |
| **CT-05** | Control-plane retry after lost delivery response (`new Nonce` + `same release_id`) | First `POST /release` executes once (`EXECUTED`), control plane simulates lost response (`DELIVERY_FAILED`), retries with **new `Nonce`** and **same `release_id`** → `200 OK` + persisted `Receipt` | `1` | `idempotent_replay: true`; returned receipt matches original; `SideEffectTracker` strictly `1`; `mtimeMs` unchanged on retry; both nonces recorded in `nonces.json`. |
| **CT-06** | Pre-execution parameter tampering (`action_digest` mismatch) & canonicalization rules | (a) Signed `Release` whose `action` payload was tampered after `action_digest` calculation is rejected with `422 ERR_ACTION_DIGEST_MISMATCH`; (b) Mixed UTF-16 key-order vector `{"\ue000":1,"😀":2}` canonicalizes to `{"😀":2,"\ue000":1}`; (c) Non-safe-integer numbers and lone UTF-16 surrogates in `action` are rejected with `400 ERR_INVALID_PAYLOAD` | `0` | Sandbox file untouched (`mtimeMs` & hash unchanged); no `EXECUTED` entry in `releases.json`. |
| **CT-07** | Resource drift during `HELD` → `preconditions` failure | Proposal recorded `file_sha256` (and/or `service_health`); while `HELD`, sandbox file mutates externally; after `APPROVED` & `POST /release` (`202`), adapter detects precondition mismatch, aborts before mutation, and reports `STALE_REJECTED` | `0` | `SideEffectTracker` strictly `0`; externally drifted file content & `mtimeMs` preserved intact; `releases.json` & control plane both record `STALE_REJECTED` with `error_code === "ERR_PRECONDITION_FAILED"` and `evidence.failed_precondition`. |
| **CT-08** | Outbound receipt outage → `RECEIPT_TIMEOUT` → `RECONCILIATION_REQUIRED` → converge to `EXECUTED` | Adapter accepts `POST /release` (`202`) and executes (`1` side effect), but outbound `POST /api/v1/bridge/receipts` fails while network is partitioned; control plane marks `RECEIPT_TIMEOUT` → `RECONCILIATION_REQUIRED` (NOT `EXEC_FAILED`); when network recovers, control plane pulls `GET /receipts/:releaseId` (`200`) and converges to `EXECUTED` | `1` | Control plane never enters `EXEC_FAILED`; reconciliation recovers exact persisted `Receipt` and evidence; `SideEffectTracker` strictly `1`. |
| **CT-09** | Key rotation (`kid_v1` → `kid_v2`) during active `HELD` | Proposal submitted under `kid_v1`; while `HELD`, control plane and adapter rotate `kid_v1` to `retiring` and activate `kid_v2`; release signed with `kid_v2` (and/or in-flight verification of `kid_v1` retiring key) verifies seamlessly and completes `EXECUTED` | `1` | Both `kid_v2` (`active`) and `kid_v1` (`retiring`) succeed without downtime; `revoked` key is rejected with `401 ERR_INVALID_SIGNATURE`; side effect count strictly `1`. |
| **CT-10** | Release ID & Proposal ID authorization conflicts | Same `release_id` with mismatched `action_digest`/`target_resource` rejected with `409 ERR_RELEASE_ID_CONFLICT`; same `proposal_id` with a different `release_id` rejected with `409 ERR_PROPOSAL_RELEASE_CONFLICT`; identical authorization with new `Nonce` remains idempotent (`200 OK`) | `1` (conflicts add `0`) | Original `releases.json` record and sandbox file hash/`mtimeMs` preserved intact. |
| **CT-11** | Multi-process `FileIdempotencyStore` lock contention | Concurrent child processes race on identical `release_id`, identical `Nonce`, and conflicting `proposal_id` under cross-process `wx` file lock | `1` accepted per race | Strictly 1 winner per race; zero JSON corruption; all nonces and releases consistent on disk. |
| **CT-12** | Crash recovery after execution / before receipt & stale in-flight freeze | (a) Adapter crashes after side-effect execution and ledger write before receipt delivery; restarted adapter recovers from `executions.json` and converges reconciliation to `EXECUTED`; (b) Stale `RELEASED` record with no execution evidence freezes in `RECONCILIATION_REQUIRED` | `<= 1` (`1` for a, `0` for b) | Control plane never enters `EXEC_FAILED`; retries never trigger a second side effect; file hash/`mtimeMs` unchanged on recovery. |

---

## Running the Reference Adapter Suite

From the repository root:

```bash
npm --prefix examples/external-governance-bridge/reference-adapter test
```

Or via Vitest directly:

```bash
npx vitest run --config examples/external-governance-bridge/reference-adapter/vitest.config.ts
```
