from __future__ import annotations

import argparse
import json
import os
import signal
import sys
import threading
from typing import Any

from .file_store import FileIdempotencyStore
from .server import OpsRunnerServer
from .signature import KeyEntry, KeyRing


def _build_key_ring(entries: list[dict[str, Any]]) -> KeyRing:
    return KeyRing([
        KeyEntry(
            key_id=str(e["key_id"]),
            secret=str(e["secret"]),
            status=str(e.get("status", "active")),
        )
        for e in entries
    ])


def main() -> None:
    parser = argparse.ArgumentParser(description="Run DCOS External Governance Bridge Python Ops Runner")
    parser.add_argument("--config", required=True, help="Path to JSON configuration file")
    args = parser.parse_args()

    with open(args.config, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)

    block_flag_path: str | None = cfg.get("receipt_block_flag_path")

    store = FileIdempotencyStore(
        str(cfg["state_dir"]),
        lock_timeout_ms=int(cfg.get("lock_timeout_ms", 10_000)),
        stale_lock_ms=int(cfg.get("stale_lock_ms", 15_000)),
    )
    server = OpsRunnerServer(
        system_id=str(cfg["system_id"]),
        audience=str(cfg["audience"]),
        sandbox_dir=str(cfg["sandbox_dir"]),
        store=store,
        control_to_target_key_ring=_build_key_ring(cfg["control_to_target_keys"]),
        target_to_control_key_ring=_build_key_ring(cfg["target_to_control_keys"]),
        admin_reconcile_token=str(cfg.get("admin_reconcile_token", "admin-reconcile-secret")),
        receipt_max_retries=int(cfg.get("receipt_max_retries", 2)),
        receipt_base_delay_s=float(cfg.get("receipt_base_delay_s", 0.015)),
        is_receipt_outbound_blocked=(
            (lambda: os.path.exists(block_flag_path)) if block_flag_path else None
        ),
    )

    stop_event = threading.Event()

    def _request_stop(_signum: int, _frame: Any) -> None:
        stop_event.set()

    signal.signal(signal.SIGTERM, _request_stop)
    signal.signal(signal.SIGINT, _request_stop)

    # Also stop cleanly if parent closes stdin
    def _watch_stdin() -> None:
        try:
            sys.stdin.read()
        except Exception:
            pass
        stop_event.set()

    stdin_thread = threading.Thread(target=_watch_stdin, daemon=True)
    stdin_thread.start()

    base_url = server.start()
    print(
        json.dumps({
            "ready": True,
            "pid": os.getpid(),
            "base_url": base_url,
            "release_url": server.release_url,
            "reconcile_base_url": server.reconcile_base_url,
        }),
        flush=True,
    )

    try:
        while not stop_event.is_set():
            stop_event.wait(timeout=0.1)
    finally:
        server.close()


if __name__ == "__main__":
    main()
