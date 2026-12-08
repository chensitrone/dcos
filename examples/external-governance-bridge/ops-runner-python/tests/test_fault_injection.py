from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import unittest
from typing import Any

_TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
_PKG_ROOT = os.path.abspath(os.path.join(_TESTS_DIR, ".."))
for p in (_PKG_ROOT, _TESTS_DIR):
    if p not in sys.path:
        sys.path.insert(0, p)

from helpers import MockPythonControlPlane, OpsSandbox, http_json  # noqa: E402
from ops_runner.file_store import FileIdempotencyStore  # noqa: E402
from ops_runner.server import OpsRunnerServer  # noqa: E402
from ops_runner.signature import (  # noqa: E402
    HEADER_ACTOR_ID,
    HEADER_ACTOR_ROLE,
    HEADER_ADMIN_TOKEN,
    KeyEntry,
    KeyRing,
    sign_request,
)

WORKER_SCRIPT = os.path.join(_TESTS_DIR, "worker_lock_race.py")


class TestFaultInjectionAndConcurrency(unittest.TestCase):
    def setUp(self) -> None:
        self._cleanups: list[Any] = []

    def tearDown(self) -> None:
        while self._cleanups:
            fn = self._cleanups.pop()
            try:
                fn()
            except Exception:
                pass

    def test_fi01_crash_after_file_replace_before_evidence_freezes_without_duplicate_reload(self) -> None:
        """
        Fault Injection #1:
        Inject crash immediately AFTER service.conf is replaced and reload_count incremented,
        BEFORE executions.json evidence is persisted.
        On restart, recovery MUST freeze in RECONCILIATION_REQUIRED with forensic snapshot & audit log,
        and control-plane retries MUST NOT trigger a second reload.
        """
        sandbox = OpsSandbox(prefix="py-fi01-")
        self._cleanups.append(sandbox.cleanup)
        before = sandbox.read_service_info()

        c2t = KeyRing([KeyEntry("kid_v1", "c2t-fi01", "active")])
        t2c = KeyRing([KeyEntry("kid_t2c_v1", "t2c-fi01", "active")])
        plane = MockPythonControlPlane(c2t_key_ring=c2t, t2c_key_ring=t2c)
        plane.start()
        self._cleanups.append(plane.close)

        clock = {"ms": int(time.time() * 1000)}
        store1 = FileIdempotencyStore(sandbox.state_dir)
        adapter1 = OpsRunnerServer(
            system_id="ops-runner-py",
            audience="bridge://ops-runner-py",
            sandbox_dir=sandbox.files_dir,
            store=store1,
            control_to_target_key_ring=c2t,
            target_to_control_key_ring=t2c,
            simulate_crash_after_file_replace=lambda: True,
            stale_recovery_threshold_ms=5_000,
            now_ms=lambda: clock["ms"],
        )
        adapter1.start()

        plane.submit_proposal({
            "proposal_id": "prop_fi01",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "low",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "worker_processes=24\n"},
            "preconditions": [{"type": "file_sha256", "path": "service.conf", "expected_sha256": before["sha256"]}],
            "callback_url": adapter1.release_url,
            "reconcile_base_url": adapter1.reconcile_base_url,
        })

        dispatch = plane.dispatch_release("prop_fi01")
        self.assertEqual(dispatch["status"], 202)
        adapter1.drain()

        # File WAS replaced & reload_count=1, but executions.json has NO evidence and releases.json is stuck in EXECUTING
        after_crash = sandbox.read_service_info()
        self.assertEqual(after_crash["content"], "worker_processes=24\n")
        self.assertEqual(after_crash["service_state"]["reload_count"], 1)
        self.assertEqual(len(store1.read_executions_snapshot()), 0)
        self.assertEqual(store1.get_release(dispatch["payload"]["release_id"])["state"], "EXECUTING")  # type: ignore[index]
        adapter1.close()

        # Advance clock past threshold and boot fresh Adapter 2
        clock["ms"] += 10_000
        store2 = FileIdempotencyStore(sandbox.state_dir)
        adapter2 = OpsRunnerServer(
            system_id="ops-runner-py",
            audience="bridge://ops-runner-py",
            sandbox_dir=sandbox.files_dir,
            store=store2,
            control_to_target_key_ring=c2t,
            target_to_control_key_ring=t2c,
            stale_recovery_threshold_ms=5_000,
            now_ms=lambda: clock["ms"],
        )
        adapter2.start()
        self._cleanups.append(adapter2.close)

        # Must be frozen in auditable RECONCILIATION_REQUIRED with sandbox forensic snapshot
        rec = store2.get_release(dispatch["payload"]["release_id"])
        self.assertIsNotNone(rec)
        self.assertEqual(rec["state"], "RECONCILIATION_REQUIRED")  # type: ignore[index]
        self.assertTrue(rec["reconciliation_required"])  # type: ignore[index]
        self.assertEqual(
            rec["forensic_snapshot"]["service_conf_sha256"],  # type: ignore[index]
            after_crash["sha256"],
        )
        audit_events = [e["event"] for e in store2.read_audit_log()]
        self.assertIn("crash_recovery_freeze_reconciliation", audit_events)

        # Control-plane retry with fresh Nonce MUST NOT re-execute reload_count
        url, raw, hdrs = plane.sign_release_request(
            dispatch["payload"],
            callback_url=adapter2.release_url,
            timestamp_ms=clock["ms"],
        )
        retry_status, retry_body = http_json("POST", url, headers=hdrs, raw_body=raw)
        self.assertEqual(retry_status, 202)
        self.assertEqual(retry_body["state"], "RECONCILIATION_REQUIRED")
        self.assertTrue(retry_body["reconciliation_required"])
        adapter2.drain()

        self.assertEqual(adapter2.tracker.total_executions, 0)
        self.assertEqual(sandbox.read_service_info()["service_state"]["reload_count"], 1)

    def test_fi02_crash_after_evidence_before_receipt_converges_executed_once(self) -> None:
        """
        Fault Injection #2:
        Crash after executions.json is persisted, before releases.json finalization or receipt upload.
        Restart + reconciliation MUST converge to EXECUTED with reload_count strictly 1.
        """
        sandbox = OpsSandbox(prefix="py-fi02-")
        self._cleanups.append(sandbox.cleanup)
        before = sandbox.read_service_info()

        c2t = KeyRing([KeyEntry("kid_v1", "c2t-fi02", "active")])
        t2c = KeyRing([KeyEntry("kid_t2c_v1", "t2c-fi02", "active")])
        plane = MockPythonControlPlane(c2t_key_ring=c2t, t2c_key_ring=t2c)
        plane.start()
        self._cleanups.append(plane.close)

        clock = {"ms": int(time.time() * 1000)}
        store1 = FileIdempotencyStore(sandbox.state_dir)
        adapter1 = OpsRunnerServer(
            system_id="ops-runner-py",
            audience="bridge://ops-runner-py",
            sandbox_dir=sandbox.files_dir,
            store=store1,
            control_to_target_key_ring=c2t,
            target_to_control_key_ring=t2c,
            simulate_crash_after_evidence_write=lambda: True,
            stale_recovery_threshold_ms=5_000,
            now_ms=lambda: clock["ms"],
        )
        adapter1.start()

        plane.submit_proposal({
            "proposal_id": "prop_fi02",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "low",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "worker_processes=32\n"},
            "preconditions": [{"type": "file_sha256", "path": "service.conf", "expected_sha256": before["sha256"]}],
            "callback_url": adapter1.release_url,
            "reconcile_base_url": adapter1.reconcile_base_url,
        })
        dispatch = plane.dispatch_release("prop_fi02")
        adapter1.drain()
        self.assertIn(dispatch["payload"]["release_id"], store1.read_executions_snapshot())
        adapter1.close()

        clock["ms"] += 10_000
        store2 = FileIdempotencyStore(sandbox.state_dir)
        adapter2 = OpsRunnerServer(
            system_id="ops-runner-py",
            audience="bridge://ops-runner-py",
            sandbox_dir=sandbox.files_dir,
            store=store2,
            control_to_target_key_ring=c2t,
            target_to_control_key_ring=t2c,
            stale_recovery_threshold_ms=5_000,
            now_ms=lambda: clock["ms"],
        )
        adapter2.start()
        self._cleanups.append(adapter2.close)

        recon_status, recon_body = plane.reconcile_release(
            "prop_fi02",
            reconcile_base_url=adapter2.reconcile_base_url,
            timestamp_ms=clock["ms"],
        )
        self.assertEqual(recon_status, 200)
        self.assertEqual(recon_body["state"], "EXECUTED")
        self.assertEqual(plane.proposals["prop_fi02"]["state"], "EXECUTED")
        self.assertEqual(adapter1.tracker.total_executions, 1)
        self.assertEqual(adapter2.tracker.total_executions, 0)
        self.assertEqual(sandbox.read_service_info()["service_state"]["reload_count"], 1)

    def test_fi03_concurrent_stale_lock_reclaim_race(self) -> None:
        """
        Fault Injection #3:
        6 independent Python subprocesses simultaneously race to reclaim an expired .store.lock
        via .store.lock.reclaim. Asserts ZERO overlapping critical sections, ZERO deletion of a
        newly acquired lock, and exact counter == 6.
        """
        sandbox = OpsSandbox(prefix="py-fi03-")
        self._cleanups.append(sandbox.cleanup)

        # Seed an expired .store.lock owned by a non-existent PID
        lock_path = os.path.join(sandbox.state_dir, ".store.lock")
        with open(lock_path, "w", encoding="utf-8") as fh:
            json.dump({"lock_id": "dead-holder-lock", "pid": 99999999, "created_at_ms": 1000}, fh)
        old_ts = time.time() - 30.0
        os.utime(lock_path, (old_ts, old_ts))

        num_workers = 6
        worker_payload = json.dumps({
            "mode": "reclaim_race",
            "state_dir": sandbox.state_dir,
            "stale_lock_ms": 500,
        })
        procs = [
            subprocess.Popen(
                [sys.executable, WORKER_SCRIPT, worker_payload],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            for _ in range(num_workers)
        ]

        results: list[dict[str, Any]] = []
        for proc in procs:
            out, err = proc.communicate(timeout=20)
            self.assertEqual(proc.returncode, 0, f"Reclaim worker failed: {err}")
            results.append(json.loads(out.strip()))

        for r in results:
            self.assertTrue(r["ok"])
            self.assertFalse(r["overlap_detected"], "Mutual exclusion violated during stale lock reclaim!")
            self.assertFalse(r["lock_vanished_while_held"], "Freshly acquired lock was mistakenly deleted!")

        counter_path = os.path.join(sandbox.state_dir, "reclaim-counter.json")
        with open(counter_path, "r", encoding="utf-8") as fh:
            final_count = json.load(fh)["count"]
        self.assertEqual(final_count, num_workers)

    def test_fi04_unapproved_zero_change_and_controlled_admin_unfreeze_audit(self) -> None:
        """
        Fault Injection #4:
        1. Unapproved proposal leaves service.conf & reload_count untouched (0).
        2. Ordinary execution agent attempting to self-unfreeze RECONCILIATION_REQUIRED is rejected (403) and audited.
        3. Controlled admin with valid X-DCOS-Admin-Token succeeds (200) and writes immutable audit log.
        """
        sandbox = OpsSandbox(prefix="py-fi04-")
        self._cleanups.append(sandbox.cleanup)
        before = sandbox.read_service_info()

        c2t = KeyRing([KeyEntry("kid_v1", "c2t-fi04", "active")])
        t2c = KeyRing([KeyEntry("kid_t2c_v1", "t2c-fi04", "active")])
        plane = MockPythonControlPlane(c2t_key_ring=c2t, t2c_key_ring=t2c)
        plane.start()
        self._cleanups.append(plane.close)

        admin_secret = "super-controlled-admin-token-fi04"
        store = FileIdempotencyStore(sandbox.state_dir)

        # Seed a stale RELEASED record to force RECONCILIATION_REQUIRED on adapter startup
        stale_iso = "2026-01-01T00:00:00+00:00"
        store.accept_release_with_nonce(
            "nonce_pre_crash_fi04",
            {"recorded_at": stale_iso, "release_id": "rel_frozen_fi04"},
            {
                "release_id": "rel_frozen_fi04",
                "proposal_id": "prop_frozen_fi04",
                "hold_id": "hold_fi04",
                "system_id": "ops-runner-py",
                "audience": "bridge://ops-runner-py",
                "target_resource": "file:///sandbox/service.conf",
                "action_digest": "sha256:" + ("b" * 64),
                "key_id": "kid_v1",
                "state": "RELEASED",
                "accepted_at": stale_iso,
                "updated_at": stale_iso,
            },
        )

        adapter = OpsRunnerServer(
            system_id="ops-runner-py",
            audience="bridge://ops-runner-py",
            sandbox_dir=sandbox.files_dir,
            store=store,
            control_to_target_key_ring=c2t,
            target_to_control_key_ring=t2c,
            admin_reconcile_token=admin_secret,
            stale_recovery_threshold_ms=5_000,
        )
        adapter.start()
        self._cleanups.append(adapter.close)

        # Part A: Unapproved HOLD proposal produces zero changes
        plane.submit_proposal({
            "proposal_id": "prop_unapproved_fi04",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "high",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "unauthorized=1\n"},
            "preconditions": [{"type": "file_sha256", "path": "service.conf", "expected_sha256": before["sha256"]}],
            "callback_url": adapter.release_url,
            "reconcile_base_url": adapter.reconcile_base_url,
        })
        self.assertEqual(sandbox.read_service_info()["sha256"], before["sha256"])
        self.assertEqual(sandbox.read_service_info()["service_state"]["reload_count"], 0)

        # Part B: Ordinary execution agent CANNOT self-unfreeze RECONCILIATION_REQUIRED
        unfreeze_path = "/admin/reconcile/rel_frozen_fi04/unfreeze"
        raw_body = json.dumps({
            "resolution": "STALE_REJECTED",
            "rationale": "agent trying to self-unfreeze",
        }).encode("utf-8")
        agent_headers = sign_request(c2t, "POST", unfreeze_path, raw_body)
        agent_headers[HEADER_ACTOR_ID] = "exec-agent-01"
        agent_headers[HEADER_ACTOR_ROLE] = "agent"
        agent_headers[HEADER_ADMIN_TOKEN] = "wrong-or-agent-token"

        st_agent, body_agent = http_json(
            "POST",
            f"{adapter.base_url}{unfreeze_path}",
            headers=agent_headers,
            raw_body=raw_body,
        )
        self.assertEqual(st_agent, 403)
        self.assertEqual(body_agent["error_code"], "ERR_ADMIN_AUTH_REQUIRED")
        self.assertEqual(store.get_release("rel_frozen_fi04")["state"], "RECONCILIATION_REQUIRED")  # type: ignore[index]

        # Part C: Controlled admin with valid token CAN unfreeze, and audit log records both denial & approval
        admin_body = json.dumps({
            "resolution": "STALE_REJECTED",
            "rationale": "verified sandbox unchanged via forensic snapshot",
        }).encode("utf-8")
        admin_headers = sign_request(c2t, "POST", unfreeze_path, admin_body)
        admin_headers[HEADER_ACTOR_ID] = "ops-admin-alice"
        admin_headers[HEADER_ACTOR_ROLE] = "admin"
        admin_headers[HEADER_ADMIN_TOKEN] = admin_secret

        st_admin, body_admin = http_json(
            "POST",
            f"{adapter.base_url}{unfreeze_path}",
            headers=admin_headers,
            raw_body=admin_body,
        )
        self.assertEqual(st_admin, 200)
        self.assertTrue(body_admin["ok"])
        self.assertEqual(body_admin["state"], "STALE_REJECTED")
        self.assertEqual(store.get_release("rel_frozen_fi04")["state"], "STALE_REJECTED")  # type: ignore[index]

        audit_log = store.read_audit_log()
        events = [entry["event"] for entry in audit_log]
        self.assertIn("reconciliation_unfreeze_denied", events)
        self.assertIn("reconciliation_unfreeze_approved", events)
        approved_entry = next(e for e in audit_log if e["event"] == "reconciliation_unfreeze_approved")
        self.assertEqual(approved_entry["actor_id"], "ops-admin-alice")
        self.assertEqual(approved_entry["resolution"], "STALE_REJECTED")

        # Sandbox file & reload_count remain completely untouched (0)
        self.assertEqual(sandbox.read_service_info()["sha256"], before["sha256"])
        self.assertEqual(sandbox.read_service_info()["service_state"]["reload_count"], 0)


if __name__ == "__main__":
    unittest.main()
