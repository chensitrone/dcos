# DCOS Technical Roadmap / 演进路线图

> *Don't try to make AI agents more obedient — make sure they cannot break boundaries even when they aren't.*
>
> *不要试图让 AI Agent 更“听话”——要确保即便它们失控或越界，也无法突破工程边界。*

---

## L1 — Execution Integrity (`v0.1.0-alpha` — Completed)

Local-first concurrency, drift prevention, and physical human sign-off isolation on a single machine:

- [x] **Lock-free read path + 3-state write governance (`dcos-bridge`)**: Read-only queries bypass write locks and Hold queues; mutations resolve to `allow`, `escalate (Hold)`, or fail-closed `DcosBridgeError` before tool handlers execute.
- [x] **Cross-process atomic file locking (`withFileLock()`, `67433ed`)**: Exclusive `wx` lock creation, active heartbeat lease renewal, mutually-exclusive `.reclaim` stale-lock recovery, pre-commit `mtimeMs` re-verification, and `fs.rename` staged atomic restore tested across adversarial OS child processes.
- [x] **Pre-write SHA-256 CAS drift guard**: `expectedResourceHash` blocks stale concurrent writes with `409 RESOURCE_DRIFT_CONFLICT` instead of clobbering prior work.
- [x] **Credential-isolated human sign-off (`RULE-DONE-001`)**: `DCOS_HUMAN_SIGNOFF_TOKEN` is enforced distinct from `DCOS_WRITE_TOKEN` and `DCOS_API_KEY`; agents cannot self-approve `needs_human → done` or release Hold items.
- [x] **Hold queue `patchedArgs` re-evaluation & `.demo-data/` sandbox**: Operator-patched parameters re-run all hard-deny and CAS gates; `npm run demo` runs isolated from `data/`.

---

## L2 — Identity, Policy Engine & Conformance (`v0.2` — Current Focus)

Moving from cooperative self-reported `role`/`actorId` strings to cryptographically scoped agent credentials, self-defending governance rules, and executable adversarial conformance:

### Phase 1 (`v0.2.0` — Completed)
- [x] **Scoped Agent Identity Model (`lib/mcp-bridge/identity.ts`)**: HMAC-SHA256 signed agent tokens carrying `tokenId`, `actorId`, `role`, `instanceId`, `capabilities[]`, `issuedAt`, and `expiresAt`, enforced **by default** and **non-downgradeable in `NODE_ENV=production`** (`IDENTITY_CONFIG_INVALID` / `IDENTITY_CONFIG_MISSING`), explicit multi-instance boundary (`DCOS_MULTI_INSTANCE=true` requiring `DCOS_BRIDGE_INSTANCE_ID`, single-instance honesty), fail-closed shared revocation storage (`REVOCATION_STORE_UNAVAILABLE` + `withFileLock()`), and least-privilege capability issuance (no default `*`).
- [x] **Bridge-Level Governance Write Protection & 5-Channel Coverage Matrix**: Hard-deny ordinary agents (`executor`, `reviewer`, `ops`, `strategist`) from modifying, overwriting, or redirecting Bridge writes onto protected governance assets (`lib/mcp-bridge/**`, `SECURITY.md`, `.github/workflows/**`, `data/rules.json`, `data/principles.json`, `.data/identity-revocations.json`, etc.), documented with a fine-grained 5-channel Governance Coverage Matrix in `SECURITY.md` (Agent Signed Identity, Human Sign-Off, Operator Session, Other Server Writes, and Ungoverned Host Shell/IDE Writes).
- [x] **Agent Governance Conformance Suite (`npm run test:conformance`)**: 12 standalone adversarial conformance tests across real MCP and HTTP entrypoints proving interception of forged self-review, expired/revoked tokens, production downgrade bypasses, multi-instance misconfiguration & cross-instance reuse, corrupt/inaccessible revocation stores & concurrent multi-process revocations, least-privilege violations, stale CAS overwrites, Hold replay/`patchedArgs` escalation, governance self-downgrade, and human sign-off impersonation.

### Phase 2 (Next in `v0.2.x`)
- [ ] Declarative policy ruleset compiler & structured policy decision trace logs
- [ ] Per-token path-glob capability scoping & bounded per-session mutation budgets
- [ ] Agent Hub UI support for issuing short-lived scoped tokens & one-click revocation

---

## L3 — Verifiable Provenance & Multi-Repo Federation (Planned)

- [ ] Tamper-evident append-only hash-chained ledger for tool calls, reviews, Hold resolutions, and human sign-offs
- [ ] Cross-repository convoy & dependency contracts with cryptographic state receipts
- [ ] Reproducible diff & verification bundle attestation bound to commit SHAs

---

## L4 — Sandboxed Runtime & Capability Containment (Planned)

- [ ] OS / container-level filesystem and network capability enforcement bound directly to L2 Scoped Agent Identity claims
- [ ] Automated post-incident replay harness and deterministic rollback checkpoints
