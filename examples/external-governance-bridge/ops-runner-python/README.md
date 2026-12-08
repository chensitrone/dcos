# DCOS External Governance Bridge — Python Ops Runner (Heterogeneous Blind Test)

Independent **Python 3 standard-library-only** implementation of the DCOS External Governance Bridge (`v1.0-rc1`) protocol, written strictly from the specification documents:

- [`docs/architecture/external-governance-bridge.md`](../../../docs/architecture/external-governance-bridge.md)
- [`docs/protocols/bridge-http-contract.md`](../../../docs/protocols/bridge-http-contract.md)
- [`docs/protocols/bridge-conformance-tests.md`](../../../docs/protocols/bridge-conformance-tests.md)

## Design Constraints

- **Zero external pip dependencies** (Python 3 stdlib only).
- **Pure-file atomic persistence** (`nonces.json`, `releases.json`, `executions.json`, `reconcile-audit.json`) guarded by cross-process `O_CREAT | O_EXCL` file locks (`.store.lock` + `.store.lock.reclaim`).
- **Pure sandbox side effects** under `tempfile.mkdtemp()`: mutates only sandbox `service.conf` and `service-state.json` (`config_sha256`, `reload_count`, `config_version`).

## Running the Test Suite

From the repository root:

```bash
python3 -m unittest discover -s examples/external-governance-bridge/ops-runner-python/tests -v
```
