# DCOS Go bridge target

Zero-dependency HTTP target executor for the signed bridge protocol.

## Run

Set these variables before `go run ./cmd/server`:

| Variable | Required | Meaning |
| --- | --- | --- |
| `SYSTEM_ID` | yes | Target system identifier accepted in releases. |
| `AUDIENCE` | yes | Target audience accepted in releases. |
| `CONTROL_TO_TARGET_KEY` | yes | HMAC key used to verify release and reconciliation requests. |
| `TARGET_TO_CONTROL_KEY` | yes | Separate HMAC key used to sign receipts. |
| `STATE_DIR` | yes | Durable nonce, release, and execution evidence directory. |
| `SANDBOX_DIR` | yes | Root directory for sandboxed file actions. |
| `RECEIPT_CALLBACK_URL` | yes | Absolute HTTP(S) callback URL for recovery receipt delivery. |
| `LISTEN_ADDR` | no | Listener address; defaults to `127.0.0.1:8787`. |

Key variables accept either a secret (default key ID) or `KEY_ID:SECRET`. The
control plane must use the same key ID and secret for each matching direction;
never reuse one secret for both directions. Release payloads also carry the
receipt callback URL used for their asynchronous result.

The server calls `RecoverAndFlush` before listening, serves the adapter HTTP
handler, and drains background execution and receipt work on SIGINT/SIGTERM.
Receipt delivery acknowledgements are persisted with each release. On restart,
`RecoverAndFlush` retries terminal receipts that were not acknowledged, without
re-executing their recorded side effects.

## Verify

```sh
go test -v -race ./...
```
