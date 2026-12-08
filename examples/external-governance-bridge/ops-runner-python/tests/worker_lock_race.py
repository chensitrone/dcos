from __future__ import annotations

import json
import os
import sys
import time

_PKG_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if _PKG_ROOT not in sys.path:
    sys.path.insert(0, _PKG_ROOT)

from ops_runner.file_store import FileIdempotencyStore  # noqa: E402


def main() -> None:
    payload = json.loads(sys.argv[1])
    mode = payload["mode"]
    state_dir = payload["state_dir"]

    if mode == "store_accept":
        store = FileIdempotencyStore(state_dir, lock_timeout_ms=10_000, stale_lock_ms=15_000)
        res = store.accept_release_with_nonce(
            payload["nonce"],
            {"recorded_at": payload["recorded_at"], "release_id": payload["record"]["release_id"]},
            payload["record"],
        )
        print(json.dumps({"kind": res["kind"]}))
        return

    if mode == "reclaim_race":
        store = FileIdempotencyStore(
            state_dir,
            lock_timeout_ms=10_000,
            stale_lock_ms=int(payload.get("stale_lock_ms", 100)),
        )
        counter_path = os.path.join(state_dir, "reclaim-counter.json")
        holder_marker = os.path.join(state_dir, "active-holder.marker")
        overlap_detected = False
        lock_vanished_while_held = False

        with store.with_file_lock() as my_lock_id:
            if os.path.exists(holder_marker):
                overlap_detected = True
            with open(holder_marker, "w", encoding="utf-8") as fh:
                fh.write(my_lock_id)

            # Hold briefly so sibling processes contend on .store.lock and .store.lock.reclaim
            time.sleep(0.03)

            # Verify our own lock was NOT mistakenly deleted by another process's reclaim!
            if not os.path.exists(store.lock_path):
                lock_vanished_while_held = True
            else:
                try:
                    with open(store.lock_path, "r", encoding="utf-8") as fh:
                        cur = json.load(fh)
                    if cur.get("lock_id") != my_lock_id:
                        lock_vanished_while_held = True
                except Exception:
                    lock_vanished_while_held = True

            current_count = 0
            if os.path.exists(counter_path):
                with open(counter_path, "r", encoding="utf-8") as fh:
                    current_count = int(json.load(fh).get("count", 0))
            with open(counter_path, "w", encoding="utf-8") as fh:
                json.dump({"count": current_count + 1}, fh)

            try:
                os.unlink(holder_marker)
            except OSError:
                pass

        print(json.dumps({
            "ok": True,
            "overlap_detected": overlap_detected,
            "lock_vanished_while_held": lock_vanished_while_held,
        }))
        return

    raise ValueError(f"Unknown worker mode: {mode}")


if __name__ == "__main__":
    main()
