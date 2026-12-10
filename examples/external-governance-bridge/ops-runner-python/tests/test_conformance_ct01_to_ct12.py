from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import unittest
from datetime import datetime, timezone
from typing import Any

_TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
_PKG_ROOT = os.path.abspath(os.path.join(_TESTS_DIR, ".."))
for p in (_PKG_ROOT, _TESTS_DIR):
    if p not in sys.path:
        sys.path.insert(0, p)

from helpers import MockPythonControlPlane, OpsSandbox, http_json  # noqa: E402
from ops_runner.canonicalize import CanonicalizeError, canonicalize_json, compute_action_digest  # noqa: E402
from ops_runner.file_store import FileIdempotencyStore  # noqa: E402
from ops_runner.server import OpsRunnerServer  # noqa: E402
from ops_runner.signature import KeyEntry, KeyRing, sign_request, verify_request_signature  # noqa: E402

WORKER_SCRIPT = os.path.join(_TESTS_DIR, "worker_lock_race.py")


class TestBridgeConformanceCT01ToCT12(unittest.TestCase):
    def setUp(self) -> None:
        self._cleanups: list[Any] = []

    def tearDown(self) -> None:
        while self._cleanups:
            fn = self._cleanups.pop()
            try:
                fn()
            except Exception:
                pass

    def _boot_pair(
        self,
        *,
        prefix: str,
        is_receipt_outbound_blocked: Any = None,
        simulate_crash_after_evidence_write: Any = None,
        stale_recovery_threshold_ms: int = 30_000,
        now_ms: Any = None,
    ) -> tuple[OpsSandbox, FileIdempotencyStore, MockPythonControlPlane, OpsRunnerServer, KeyRing, KeyRing]:
        sandbox = OpsSandbox(prefix=prefix)
        self._cleanups.append(sandbox.cleanup)

        c2t = KeyRing([KeyEntry("kid_v1", f"c2t-secret-{prefix}", "active")])
        t2c = KeyRing([KeyEntry("kid_t2c_v1", f"t2c-secret-{prefix}", "active")])

        plane = MockPythonControlPlane(c2t_key_ring=c2t, t2c_key_ring=t2c)
        plane.start()
        self._cleanups.append(plane.close)

        store = FileIdempotencyStore(sandbox.state_dir)
        adapter = OpsRunnerServer(
            system_id="ops-runner-py",
            audience="bridge://ops-runner-py",
            sandbox_dir=sandbox.files_dir,
            store=store,
            control_to_target_key_ring=c2t,
            target_to_control_key_ring=t2c,
            is_receipt_outbound_blocked=is_receipt_outbound_blocked,
            simulate_crash_after_evidence_write=simulate_crash_after_evidence_write,
            stale_recovery_threshold_ms=stale_recovery_threshold_ms,
            now_ms=now_ms,
        )
        adapter.start()
        self._cleanups.append(adapter.close)
        return sandbox, store, plane, adapter, c2t, t2c

    def test_ct01_low_risk_allow_direct_execution(self) -> None:
        sandbox, store, plane, adapter, _, _ = self._boot_pair(prefix="py-ct01-")
        before = sandbox.read_service_info()
        time.sleep(0.02)

        status, rec = plane.submit_proposal({
            "proposal_id": "prop_ct01",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "low",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "worker_processes=4\n"},
            "preconditions": [
                {"type": "file_sha256", "path": "service.conf", "expected_sha256": before["sha256"]},
                {"type": "service_health", "service_name": "ops-service", "expected_status": "healthy"},
            ],
            "callback_url": adapter.release_url,
            "reconcile_base_url": adapter.reconcile_base_url,
        })
        self.assertEqual(status, 200)
        self.assertEqual(rec["verdict"], "ALLOW")
        self.assertEqual(rec["state"], "AUTHORIZED")

        dispatch = plane.dispatch_release("prop_ct01")
        self.assertEqual(dispatch["status"], 202)
        self.assertEqual(dispatch["body"]["state"], "RELEASED")

        final_rec = plane.wait_for_state("prop_ct01", "EXECUTED")
        adapter.drain()

        after = sandbox.read_service_info()
        self.assertEqual(adapter.tracker.total_executions, 1)
        self.assertEqual(after["content"], "worker_processes=4\n")
        self.assertNotEqual(after["sha256"], before["sha256"])
        self.assertEqual(after["service_state"]["reload_count"], 1)
        self.assertEqual(after["service_state"]["config_version"], 2)
        self.assertEqual(final_rec["receipt"]["evidence"]["reload_count"], 1)
        self.assertEqual(store.get_release(dispatch["payload"]["release_id"])["state"], "EXECUTED")  # type: ignore[index]

    def test_ct02_high_risk_hold_approve_release_executed(self) -> None:
        sandbox, store, plane, adapter, _, _ = self._boot_pair(prefix="py-ct02-")
        before = sandbox.read_service_info()

        _, rec = plane.submit_proposal({
            "proposal_id": "prop_ct02",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "high",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "worker_processes=16\n"},
            "preconditions": [{"type": "file_sha256", "path": "service.conf", "expected_sha256": before["sha256"]}],
            "callback_url": adapter.release_url,
            "reconcile_base_url": adapter.reconcile_base_url,
        })
        self.assertEqual(rec["verdict"], "HOLD")
        self.assertEqual(rec["state"], "HELD")
        self.assertIsNotNone(rec["hold_id"])

        # While HELD: zero side effects
        held_info = sandbox.read_service_info()
        self.assertEqual(adapter.tracker.total_executions, 0)
        self.assertEqual(held_info["sha256"], before["sha256"])
        self.assertEqual(held_info["service_state"]["reload_count"], 0)
        self.assertEqual(len(store.read_releases_snapshot()), 0)

        plane.approve_hold("prop_ct02")
        dispatch = plane.dispatch_release("prop_ct02")
        self.assertEqual(dispatch["status"], 202)

        final_rec = plane.wait_for_state("prop_ct02", "EXECUTED")
        adapter.drain()

        self.assertEqual(adapter.tracker.total_executions, 1)
        self.assertEqual(final_rec["receipt"]["hold_id"], rec["hold_id"])
        after = sandbox.read_service_info()
        self.assertEqual(after["content"], "worker_processes=16\n")
        self.assertEqual(after["service_state"]["reload_count"], 1)

    def test_ct03_deny_and_expired_zero_side_effects(self) -> None:
        sandbox, store, plane, adapter, _, _ = self._boot_pair(prefix="py-ct03-")
        before = sandbox.read_service_info()

        plane.submit_proposal({
            "proposal_id": "prop_ct03_deny",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "high",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "denied=true\n"},
            "preconditions": [{"type": "file_sha256", "path": "service.conf", "expected_sha256": before["sha256"]}],
            "callback_url": adapter.release_url,
            "reconcile_base_url": adapter.reconcile_base_url,
        })
        self.assertEqual(plane.deny_hold("prop_ct03_deny")["state"], "DENIED")

        plane.submit_proposal({
            "proposal_id": "prop_ct03_exp",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "high",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "expired=true\n"},
            "preconditions": [{"type": "file_sha256", "path": "service.conf", "expected_sha256": before["sha256"]}],
            "callback_url": adapter.release_url,
            "reconcile_base_url": adapter.reconcile_base_url,
        })
        self.assertEqual(plane.expire_hold("prop_ct03_exp")["state"], "EXPIRED")

        past_iso = datetime.fromtimestamp(time.time() - 10, tz=timezone.utc).isoformat()
        exp_payload = plane.build_release_payload("prop_ct03_exp", {"expires_at": past_iso})
        url, raw_body, headers = plane.sign_release_request(exp_payload)
        status, body = http_json("POST", url, headers=headers, raw_body=raw_body)
        self.assertEqual(status, 410)
        self.assertEqual(body["error_code"], "ERR_RELEASE_EXPIRED")

        adapter.drain()
        after = sandbox.read_service_info()
        self.assertEqual(adapter.tracker.total_executions, 0)
        self.assertEqual(after["sha256"], before["sha256"])
        self.assertEqual(after["service_state"]["reload_count"], 0)
        self.assertEqual(len(store.read_releases_snapshot()), 0)

    def test_ct04_nonce_replay_rejected_with_409(self) -> None:
        sandbox, store, plane, adapter, c2t, _ = self._boot_pair(prefix="py-ct04-")
        before = sandbox.read_service_info()

        plane.submit_proposal({
            "proposal_id": "prop_ct04",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "low",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "worker_processes=6\n"},
            "preconditions": [{"type": "file_sha256", "path": "service.conf", "expected_sha256": before["sha256"]}],
            "callback_url": adapter.release_url,
            "reconcile_base_url": adapter.reconcile_base_url,
        })

        fixed_nonce = "py_ct04_nonce_fixed_9876543210"
        first = plane.dispatch_release("prop_ct04", nonce=fixed_nonce)
        self.assertEqual(first["status"], 202)
        plane.wait_for_state("prop_ct04", "EXECUTED")
        adapter.drain()
        after_first = sandbox.read_service_info()

        replay_status, replay_body = http_json(
            "POST",
            adapter.release_url,
            headers=first["headers"],
            raw_body=first["raw_body"],
        )
        self.assertEqual(replay_status, 409)
        self.assertEqual(replay_body["error_code"], "ERR_NONCE_REPLAY")
        adapter.drain()

        after_replay = sandbox.read_service_info()
        self.assertEqual(adapter.tracker.total_executions, 1)
        self.assertEqual(after_replay["service_state"]["reload_count"], 1)
        self.assertEqual(after_replay["sha256"], after_first["sha256"])
        self.assertIn(fixed_nonce, store.read_nonces_snapshot())

        # CT-04(b): 15-char short nonce rejected with 401 ERR_INVALID_SIGNATURE and NOT recorded
        short_nonce = "short_nonce_123"
        self.assertEqual(len(short_nonce), 15)
        url_s, raw_s, hdrs_s = plane.sign_release_request(first["payload"], nonce=short_nonce)
        st_s, body_s = http_json("POST", url_s, headers=hdrs_s, raw_body=raw_s)
        self.assertEqual(st_s, 401)
        self.assertEqual(body_s["error_code"], "ERR_INVALID_SIGNATURE")

        # CT-04(c): 8-emoji nonce (UTF-16 length 16, non-ASCII) rejected with 401 ERR_INVALID_SIGNATURE
        emoji_nonce = "😀" * 8
        emoji_headers = sign_request(c2t, "POST", "/release", first["raw_body"], nonce=emoji_nonce)
        emoji_check = verify_request_signature(c2t, "POST", "/release", first["raw_body"], emoji_headers)
        self.assertFalse(emoji_check.ok)
        self.assertEqual(emoji_check.status_code, 401)
        self.assertEqual(emoji_check.error_code, "ERR_INVALID_SIGNATURE")

        nonces_after = store.read_nonces_snapshot()
        self.assertNotIn(short_nonce, nonces_after)
        self.assertNotIn(emoji_nonce, nonces_after)
        self.assertEqual(list(nonces_after.keys()), [fixed_nonce])

    def test_ct05_release_idempotency_new_nonce_returns_200_receipt(self) -> None:
        sandbox, store, plane, adapter, _, _ = self._boot_pair(prefix="py-ct05-")
        before = sandbox.read_service_info()

        plane.submit_proposal({
            "proposal_id": "prop_ct05",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "low",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "worker_processes=8\n"},
            "preconditions": [{"type": "file_sha256", "path": "service.conf", "expected_sha256": before["sha256"]}],
            "callback_url": adapter.release_url,
            "reconcile_base_url": adapter.reconcile_base_url,
        })

        nonce1 = "py_ct05_nonce_1_aaaa1111"
        first = plane.dispatch_release("prop_ct05", nonce=nonce1, simulate_lost_response=True)
        self.assertEqual(first["status"], 202)
        adapter.drain()
        after_first = sandbox.read_service_info()
        self.assertEqual(after_first["service_state"]["reload_count"], 1)

        nonce2 = "py_ct05_nonce_2_bbbb2222"
        retry = plane.dispatch_release(
            "prop_ct05",
            nonce=nonce2,
            overrides={"release_id": first["payload"]["release_id"]},
        )
        self.assertEqual(retry["status"], 200)
        self.assertTrue(retry["body"]["idempotent_replay"])
        self.assertEqual(retry["body"]["state"], "EXECUTED")
        self.assertEqual(retry["body"]["receipt"]["release_id"], first["payload"]["release_id"])

        adapter.drain()
        after_retry = sandbox.read_service_info()
        self.assertEqual(adapter.tracker.total_executions, 1)
        self.assertEqual(after_retry["service_state"]["reload_count"], 1)
        self.assertEqual(after_retry["sha256"], after_first["sha256"])
        nonces = store.read_nonces_snapshot()
        self.assertIn(nonce1, nonces)
        self.assertIn(nonce2, nonces)

    def test_ct06_action_digest_tampering_rejected_422(self) -> None:
        sandbox, store, plane, adapter, _, _ = self._boot_pair(prefix="py-ct06-")
        before = sandbox.read_service_info()

        plane.submit_proposal({
            "proposal_id": "prop_ct06",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "high",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "worker_processes=4\n"},
            "preconditions": [{"type": "file_sha256", "path": "service.conf", "expected_sha256": before["sha256"]}],
            "callback_url": adapter.release_url,
            "reconcile_base_url": adapter.reconcile_base_url,
        })
        plane.approve_hold("prop_ct06")

        res = plane.dispatch_release(
            "prop_ct06",
            overrides={
                "action": {"type": "apply_config", "path": "service.conf", "content": "worker_processes=999\n"},
            },
        )
        self.assertEqual(res["status"], 422)
        self.assertEqual(res["body"]["error_code"], "ERR_ACTION_DIGEST_MISMATCH")
        adapter.drain()

        after = sandbox.read_service_info()
        self.assertEqual(adapter.tracker.total_executions, 0)
        self.assertEqual(after["sha256"], before["sha256"])
        self.assertEqual(after["service_state"]["reload_count"], 0)
        self.assertEqual(len(store.read_releases_snapshot()), 0)

        # CT-06(b): Normative UTF-16 key order vector {"\ue000":1,"😀":2} -> {"😀":2,"\ue000":1} & no HTML escaping
        self.assertEqual(canonicalize_json({"\ue000": 1, "😀": 2}), '{"😀":2,"\ue000":1}')
        self.assertEqual(
            canonicalize_json({"html": "<a&b>", "sep": "\u2028\u2029"}),
            '{"html":"<a&b>","sep":"\u2028\u2029"}',
        )

        # CT-06(c): Non-safe-integer numbers and lone UTF-16 surrogates rejected with 400 ERR_INVALID_PAYLOAD (never 500)
        with self.assertRaises(CanonicalizeError):
            canonicalize_json({"n": 1.5})
        with self.assertRaises(CanonicalizeError):
            canonicalize_json({"n": 1 << 53})
        with self.assertRaises(CanonicalizeError):
            canonicalize_json({"s": "bad\ud800str"})

        float_payload = plane.build_release_payload(
            "prop_ct06",
            {"action": {"type": "apply_config", "path": "service.conf", "content": "x", "ratio": 1.5}},
        )
        url_f, raw_f, hdrs_f = plane.sign_release_request(float_payload)
        st_f, body_f = http_json("POST", url_f, headers=hdrs_f, raw_body=raw_f)
        self.assertEqual(st_f, 400)
        self.assertEqual(body_f["error_code"], "ERR_INVALID_PAYLOAD")

        # Send JSON containing an escaped lone surrogate \ud800 directly on the wire
        surrogate_payload = plane.build_release_payload(
            "prop_ct06",
            {"action": {"type": "apply_config", "path": "service.conf", "content": "placeholder"}},
        )
        raw_surr = json.dumps(surrogate_payload).replace('"placeholder"', '"bad\\ud800str"').encode("utf-8")
        hdrs_surr = sign_request(plane.c2t_key_ring, "POST", "/release", raw_surr)
        st_surr, body_surr = http_json("POST", adapter.release_url, headers=hdrs_surr, raw_body=raw_surr)
        self.assertEqual(st_surr, 400)
        self.assertEqual(body_surr["error_code"], "ERR_INVALID_PAYLOAD")

    def test_ct07_precondition_drift_during_hold_reports_stale_rejected(self) -> None:
        sandbox, store, plane, adapter, _, _ = self._boot_pair(prefix="py-ct07-")
        initial = sandbox.read_service_info()

        plane.submit_proposal({
            "proposal_id": "prop_ct07",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "high",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "worker_processes=12\n"},
            "preconditions": [
                {"type": "file_sha256", "path": "service.conf", "expected_sha256": initial["sha256"]},
                {"type": "service_health", "service_name": "ops-service", "expected_status": "healthy"},
            ],
            "callback_url": adapter.release_url,
            "reconcile_base_url": adapter.reconcile_base_url,
        })

        # External drift during HELD window
        drifted = sandbox.write_conf("worker_processes=3 # emergency-hotfix\n")

        plane.approve_hold("prop_ct07")
        dispatch = plane.dispatch_release("prop_ct07")
        self.assertEqual(dispatch["status"], 202)

        final_rec = plane.wait_for_state("prop_ct07", "STALE_REJECTED")
        adapter.drain()

        after = sandbox.read_service_info()
        self.assertEqual(adapter.tracker.total_executions, 0)
        self.assertEqual(after["service_state"]["reload_count"], 0)
        self.assertEqual(after["sha256"], drifted["sha256"])
        self.assertEqual(final_rec["receipt"]["error_code"], "ERR_PRECONDITION_FAILED")
        self.assertEqual(store.get_release(dispatch["payload"]["release_id"])["state"], "STALE_REJECTED")  # type: ignore[index]

    def test_ct08_receipt_outage_reconciliation_converges_to_executed(self) -> None:
        blocked = {"value": True}
        sandbox, _, plane, adapter, _, _ = self._boot_pair(
            prefix="py-ct08-",
            is_receipt_outbound_blocked=lambda: blocked["value"],
        )
        before = sandbox.read_service_info()

        plane.submit_proposal({
            "proposal_id": "prop_ct08",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "low",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "worker_processes=5\n"},
            "preconditions": [{"type": "file_sha256", "path": "service.conf", "expected_sha256": before["sha256"]}],
            "callback_url": adapter.release_url,
            "reconcile_base_url": adapter.reconcile_base_url,
        })

        dispatch = plane.dispatch_release("prop_ct08")
        self.assertEqual(dispatch["status"], 202)
        adapter.drain()

        self.assertEqual(adapter.tracker.total_executions, 1)
        self.assertEqual(len(plane.received_receipts), 0)

        timed_out = plane.mark_receipt_timeout("prop_ct08")
        self.assertEqual(timed_out["state"], "RELEASED")
        self.assertNotIn("EXEC_FAILED", timed_out["state_history"])
        self.assertIn("RECONCILIATION_REQUIRED", timed_out["observation_history"])

        blocked["value"] = False
        recon_status, recon_body = plane.reconcile_release("prop_ct08")
        self.assertEqual(recon_status, 200)
        self.assertEqual(recon_body["state"], "EXECUTED")
        self.assertEqual(plane.proposals["prop_ct08"]["state"], "EXECUTED")
        self.assertNotIn("EXEC_FAILED", plane.proposals["prop_ct08"]["state_history"])
        self.assertEqual(adapter.tracker.total_executions, 1)

    def test_ct09_key_rotation_during_active_hold(self) -> None:
        sandbox, _, plane, adapter, c2t, t2c = self._boot_pair(prefix="py-ct09-")
        before = sandbox.read_service_info()

        plane.submit_proposal({
            "proposal_id": "prop_ct09",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "high",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "worker_processes=10\n"},
            "preconditions": [{"type": "file_sha256", "path": "service.conf", "expected_sha256": before["sha256"]}],
            "callback_url": adapter.release_url,
            "reconcile_base_url": adapter.reconcile_base_url,
        })

        # Rotate both key rings while HELD
        c2t.rotate("kid_v2", "c2t-secret-v2-py")
        t2c.rotate("kid_t2c_v2", "t2c-secret-v2-py")

        plane.approve_hold("prop_ct09")
        dispatch = plane.dispatch_release("prop_ct09")
        self.assertEqual(dispatch["status"], 202)
        self.assertEqual(dispatch["payload"]["key_id"], "kid_v2")

        plane.wait_for_state("prop_ct09", "EXECUTED")
        adapter.drain()

        # Retiring kid_v1 still verifies on reconciliation GET
        status_retiring, _ = plane.reconcile_release("prop_ct09", key_id="kid_v1")
        self.assertEqual(status_retiring, 200)

        # Revoked kid_v1 is rejected with 401 ERR_INVALID_SIGNATURE
        reconcile_path = f"/receipts/{dispatch['payload']['release_id']}"
        revoked_headers = sign_request(c2t, "GET", reconcile_path, b"", key_id="kid_v1")
        c2t.revoke("kid_v1")
        status_revoked, body_revoked = http_json(
            "GET",
            f"{adapter.base_url}{reconcile_path}",
            headers=revoked_headers,
        )
        self.assertEqual(status_revoked, 401)
        self.assertEqual(body_revoked["error_code"], "ERR_INVALID_SIGNATURE")
        self.assertEqual(adapter.tracker.total_executions, 1)

    def test_ct10_release_id_and_proposal_id_conflicts(self) -> None:
        sandbox, store, plane, adapter, _, _ = self._boot_pair(prefix="py-ct10-")
        before = sandbox.read_service_info()

        plane.submit_proposal({
            "proposal_id": "prop_ct10",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "low",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "worker_processes=7\n"},
            "preconditions": [{"type": "file_sha256", "path": "service.conf", "expected_sha256": before["sha256"]}],
            "callback_url": adapter.release_url,
            "reconcile_base_url": adapter.reconcile_base_url,
        })
        first = plane.dispatch_release("prop_ct10")
        self.assertEqual(first["status"], 202)
        plane.wait_for_state("prop_ct10", "EXECUTED")
        adapter.drain()

        # Same release_id + different action_digest -> 409 ERR_RELEASE_ID_CONFLICT
        mutated_action = {"type": "apply_config", "path": "service.conf", "content": "worker_processes=999\n"}
        conflict_payload = {
            **first["payload"],
            "action": mutated_action,
            "action_digest": compute_action_digest(mutated_action),
        }
        url, raw, hdrs = plane.sign_release_request(conflict_payload)
        st1, body1 = http_json("POST", url, headers=hdrs, raw_body=raw)
        self.assertEqual(st1, 409)
        self.assertEqual(body1["error_code"], "ERR_RELEASE_ID_CONFLICT")
        self.assertIn("action_digest", body1["mismatched_fields"])

        # Same proposal_id + different release_id -> 409 ERR_PROPOSAL_RELEASE_CONFLICT
        prop_conflict = {**first["payload"], "release_id": "rel_ct10_other"}
        url2, raw2, hdrs2 = plane.sign_release_request(prop_conflict)
        st2, body2 = http_json("POST", url2, headers=hdrs2, raw_body=raw2)
        self.assertEqual(st2, 409)
        self.assertEqual(body2["error_code"], "ERR_PROPOSAL_RELEASE_CONFLICT")
        self.assertEqual(body2["existing_release_id"], first["payload"]["release_id"])

        self.assertEqual(adapter.tracker.total_executions, 1)
        self.assertEqual(list(store.read_releases_snapshot().keys()), [first["payload"]["release_id"]])

    def test_ct11_multiprocess_file_store_contention(self) -> None:
        sandbox = OpsSandbox(prefix="py-ct11-")
        self._cleanups.append(sandbox.cleanup)
        store = FileIdempotencyStore(sandbox.state_dir)
        now_iso = datetime.now(timezone.utc).isoformat()

        def run_workers(payloads: list[dict[str, Any]]) -> list[dict[str, Any]]:
            procs = [
                subprocess.Popen(
                    [sys.executable, WORKER_SCRIPT, json.dumps(p)],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                for p in payloads
            ]
            outputs: list[dict[str, Any]] = []
            for proc in procs:
                out, err = proc.communicate(timeout=15)
                self.assertEqual(proc.returncode, 0, f"Worker failed: {err}")
                outputs.append(json.loads(out.strip()))
            return outputs

        def make_rec(rel_id: str, prop_id: str) -> dict[str, Any]:
            return {
                "release_id": rel_id,
                "proposal_id": prop_id,
                "hold_id": "hold_mp",
                "system_id": "ops-runner-py",
                "audience": "bridge://ops-runner-py",
                "target_resource": "file:///sandbox/service.conf",
                "action_digest": "sha256:" + ("a" * 64),
                "key_id": "kid_v1",
                "state": "RELEASED",
                "accepted_at": now_iso,
                "updated_at": now_iso,
            }

        # 5 processes race on same release_id with distinct nonces -> 1 accepted, 4 idempotent_replay
        r1 = run_workers([
            {
                "mode": "store_accept",
                "state_dir": sandbox.state_dir,
                "nonce": f"mp_r1_n{i}",
                "recorded_at": now_iso,
                "record": make_rec("rel_same", "prop_same"),
            }
            for i in range(5)
        ])
        self.assertEqual(sum(1 for x in r1 if x["kind"] == "accepted"), 1)
        self.assertEqual(sum(1 for x in r1 if x["kind"] == "idempotent_replay"), 4)

        # 4 processes race with same nonce -> 1 accepted, 3 nonce_replay
        r2 = run_workers([
            {
                "mode": "store_accept",
                "state_dir": sandbox.state_dir,
                "nonce": "mp_r2_shared_nonce",
                "recorded_at": now_iso,
                "record": make_rec(f"rel_r2_{i}", f"prop_r2_{i}"),
            }
            for i in range(4)
        ])
        self.assertEqual(sum(1 for x in r2 if x["kind"] == "accepted"), 1)
        self.assertEqual(sum(1 for x in r2 if x["kind"] == "nonce_replay"), 3)

        # 4 processes race with same proposal_id & different release_ids -> 1 accepted, 3 proposal_conflict
        r3 = run_workers([
            {
                "mode": "store_accept",
                "state_dir": sandbox.state_dir,
                "nonce": f"mp_r3_n{i}",
                "recorded_at": now_iso,
                "record": make_rec(f"rel_r3_{i}", "prop_r3_shared"),
            }
            for i in range(4)
        ])
        self.assertEqual(sum(1 for x in r3 if x["kind"] == "accepted"), 1)
        self.assertEqual(sum(1 for x in r3 if x["kind"] == "proposal_conflict"), 3)
        self.assertEqual(len(store.read_releases_snapshot()), 3)

    def test_ct12_crash_recovery_reconciliation_converges(self) -> None:
        clock = {"ms": int(time.time() * 1000)}
        sandbox, store1, plane, adapter1, c2t, t2c = self._boot_pair(
            prefix="py-ct12-",
            simulate_crash_after_evidence_write=lambda: True,
            stale_recovery_threshold_ms=5_000,
            now_ms=lambda: clock["ms"],
        )
        before = sandbox.read_service_info()

        plane.submit_proposal({
            "proposal_id": "prop_ct12",
            "system_id": "ops-runner-py",
            "audience": "bridge://ops-runner-py",
            "risk_level": "low",
            "target_resource": "file:///sandbox/service.conf",
            "action": {"type": "apply_config", "path": "service.conf", "content": "worker_processes=9\n"},
            "preconditions": [{"type": "file_sha256", "path": "service.conf", "expected_sha256": before["sha256"]}],
            "callback_url": adapter1.release_url,
            "reconcile_base_url": adapter1.reconcile_base_url,
        })

        dispatch = plane.dispatch_release("prop_ct12")
        self.assertEqual(dispatch["status"], 202)
        adapter1.drain()
        self.assertEqual(adapter1.tracker.total_executions, 1)
        self.assertEqual(store1.get_release(dispatch["payload"]["release_id"])["state"], "EXECUTING")  # type: ignore[index]
        adapter1.close()

        # Restart adapter2 after stale threshold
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

        status, body = plane.reconcile_release(
            "prop_ct12",
            reconcile_base_url=adapter2.reconcile_base_url,
            timestamp_ms=clock["ms"],
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["state"], "EXECUTED")
        self.assertTrue(body["recovered_from_crash"])
        self.assertEqual(adapter1.tracker.total_executions + adapter2.tracker.total_executions, 1)
        self.assertEqual(sandbox.read_service_info()["service_state"]["reload_count"], 1)


if __name__ == "__main__":
    unittest.main()
