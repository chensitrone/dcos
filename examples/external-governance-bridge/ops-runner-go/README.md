# DCOS External Governance Bridge — Zero-Dependency Go Runner (`ops-runner-go`)

Zero-dependency Go (`>=1.21`, standard library only) reference runner and conformance suite implementing the DCOS External Governance Bridge v1.0-rc1 contract.

## Run Tests

```bash
go test -v -race ./...
```

Includes 16 concurrency- and race-verified tests:
- `CT-01` – `CT-12`: Protocol conformance (signature verification, replay/nonce protection, action digest binding, precondition drift, receipt outage reconciliation, key rotation, multi-process lock contention, crash recovery)
- `FI-01` – `FI-04`: Fault injection (transient receipt backoff, wrong-direction key rejection, malformed JSON, idempotent `EXEC_FAILED`)
