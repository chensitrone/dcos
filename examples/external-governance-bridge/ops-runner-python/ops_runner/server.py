from __future__ import annotations

import hmac
import json
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable

from .canonicalize import CanonicalizeError, compute_action_digest
from .executor import OpsSandboxExecutor, SideEffectTracker, StalePreconditionError
from .file_store import FileIdempotencyStore
from .preconditions import PreconditionRegistry
from .reconcile import recover_stale_releases, unfreeze_reconciliation
from .signature import (
    HEADER_ACTOR_ID,
    HEADER_ACTOR_ROLE,
    HEADER_ADMIN_TOKEN,
    KeyRing,
    sign_request,
    verify_request_signature,
)

TERMINAL_STATES = frozenset({"EXECUTED", "EXEC_FAILED", "STALE_REJECTED"})
REQUIRED_RELEASE_FIELDS = (
    "proposal_id",
    "release_id",
    "system_id",
    "audience",
    "target_resource",
    "action_digest",
    "expires_at",
    "key_id",
    "receipt_url",
    "action",
    "preconditions",
)


def _now_iso(now_ms: int) -> str:
    return datetime.fromtimestamp(now_ms / 1000.0, tz=timezone.utc).isoformat()


def _parse_iso_ms(value: str) -> int | None:
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return int(dt.timestamp() * 1000)
    except ValueError:
        return None


class ReceiptReporter:
    def __init__(
        self,
        target_to_control_key_ring: KeyRing,
        *,
        max_retries: int = 3,
        base_delay_s: float = 0.015,
        is_outbound_blocked: Callable[[], bool] | None = None,
    ) -> None:
        self._key_ring = target_to_control_key_ring
        self._max_retries = max_retries
        self._base_delay_s = base_delay_s
        self._is_outbound_blocked = is_outbound_blocked

    def report(self, receipt_url: str, receipt: dict[str, Any]) -> dict[str, Any]:
        parsed = urllib.parse.urlparse(receipt_url)
        path_with_query = parsed.path + (f"?{parsed.query}" if parsed.query else "")
        raw_body = json.dumps(receipt).encode("utf-8")

        last_status: int | None = None
        last_error: str | None = None

        for attempt in range(1, self._max_retries + 1):
            if self._is_outbound_blocked is not None and self._is_outbound_blocked():
                last_error = "SIMULATED_OUTBOUND_NETWORK_PARTITION"
            else:
                try:
                    headers = sign_request(
                        self._key_ring,
                        "POST",
                        path_with_query,
                        raw_body,
                    )
                    headers["content-type"] = "application/json; charset=utf-8"
                    req = urllib.request.Request(
                        receipt_url,
                        data=raw_body,
                        headers=headers,
                        method="POST",
                    )
                    with urllib.request.urlopen(req, timeout=3.0) as resp:
                        last_status = resp.status
                        if 200 <= resp.status < 300:
                            return {"delivered": True, "attempts": attempt, "last_status": last_status}
                        last_error = f"HTTP {resp.status}"
                except urllib.error.HTTPError as exc:
                    last_status = exc.code
                    last_error = f"HTTP {exc.code}"
                except Exception as exc:
                    last_error = str(exc)

            if attempt < self._max_retries:
                time.sleep(self._base_delay_s * (2 ** (attempt - 1)))

        return {
            "delivered": False,
            "attempts": self._max_retries,
            "last_status": last_status,
            "last_error": last_error,
        }


class OpsRunnerServer:
    """
    Lightweight Python 3 stdlib HTTP server implementing the External Governance Bridge
    v1.0-rc1 adapter contract:
      - POST /release
      - GET  /receipts/<release_id> (and alias GET /release/<release_id>)
      - POST /admin/reconcile/<release_id>/unfreeze
    """

    def __init__(
        self,
        *,
        system_id: str,
        audience: str,
        sandbox_dir: str,
        store: FileIdempotencyStore,
        control_to_target_key_ring: KeyRing,
        target_to_control_key_ring: KeyRing,
        admin_reconcile_token: str = "admin-reconcile-secret",
        stale_recovery_threshold_ms: int = 30_000,
        receipt_max_retries: int = 3,
        receipt_base_delay_s: float = 0.015,
        is_receipt_outbound_blocked: Callable[[], bool] | None = None,
        simulate_crash_after_file_replace: Callable[[], bool] | None = None,
        simulate_crash_after_evidence_write: Callable[[], bool] | None = None,
        now_ms: Callable[[], int] | None = None,
        max_clock_skew_ms: int = 300_000,
    ) -> None:
        self.system_id = system_id
        self.audience = audience
        self.sandbox_dir = sandbox_dir
        self.store = store
        self.c2t_key_ring = control_to_target_key_ring
        self.t2c_key_ring = target_to_control_key_ring
        self.admin_reconcile_token = admin_reconcile_token
        self.stale_recovery_threshold_ms = stale_recovery_threshold_ms
        self._now_ms = now_ms or (lambda: int(time.time() * 1000))
        self._max_clock_skew_ms = max_clock_skew_ms
        self._simulate_crash_after_file_replace = simulate_crash_after_file_replace
        self._simulate_crash_after_evidence_write = simulate_crash_after_evidence_write

        self.tracker = SideEffectTracker()
        self.preconditions = PreconditionRegistry()
        self.executor = OpsSandboxExecutor(sandbox_dir, self.tracker)
        self.receipt_reporter = ReceiptReporter(
            target_to_control_key_ring,
            max_retries=receipt_max_retries,
            base_delay_s=receipt_base_delay_s,
            is_outbound_blocked=is_receipt_outbound_blocked,
        )

        self._jobs_lock = threading.Lock()
        self._active_jobs: set[threading.Thread] = set()
        self._httpd: ThreadingHTTPServer | None = None
        self._server_thread: threading.Thread | None = None
        self.base_url = ""

    @property
    def release_url(self) -> str:
        return f"{self.base_url}/release"

    @property
    def reconcile_base_url(self) -> str:
        return f"{self.base_url}/receipts"

    def recover_stale_in_flight(self) -> list[dict[str, Any]]:
        return recover_stale_releases(
            self.store,
            self.sandbox_dir,
            now_ms=self._now_ms(),
            stale_threshold_ms=self.stale_recovery_threshold_ms,
        )

    def start(self) -> str:
        self.recover_stale_in_flight()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def _send_json(self, status: int, body: dict[str, Any]) -> None:
                raw = json.dumps(body).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                raw_body = self.rfile.read(length) if length > 0 else b""
                headers_dict = {k.lower(): v for k, v in self.headers.items()}
                status, body = outer._handle_post(self.path, raw_body, headers_dict)
                self._send_json(status, body)

            def do_GET(self) -> None:  # noqa: N802
                headers_dict = {k.lower(): v for k, v in self.headers.items()}
                status, body = outer._handle_get(self.path, headers_dict)
                self._send_json(status, body)

        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        host, port = self._httpd.server_address[:2]
        self.base_url = f"http://{host}:{port}"
        self._server_thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._server_thread.start()
        return self.base_url

    def drain(self, timeout_s: float = 10.0) -> None:
        deadline = time.monotonic() + timeout_s
        while True:
            with self._jobs_lock:
                jobs = list(self._active_jobs)
            if not jobs:
                return
            for job in jobs:
                remaining = max(0.05, deadline - time.monotonic())
                job.join(timeout=remaining)
            if time.monotonic() >= deadline:
                return

    def close(self) -> None:
        self.drain()
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None
        if self._server_thread is not None:
            self._server_thread.join(timeout=3.0)
            self._server_thread = None

    def _schedule_execution(self, release: dict[str, Any]) -> None:
        def worker() -> None:
            try:
                ok, failed_type, reason = self.preconditions.evaluate_all(
                    release.get("preconditions", []),
                    self.sandbox_dir,
                )
                if not ok:
                    now_str = _now_iso(self._now_ms())
                    receipt = {
                        "release_id": release["release_id"],
                        "proposal_id": release["proposal_id"],
                        "hold_id": release["hold_id"],
                        "system_id": release["system_id"],
                        "state": "STALE_REJECTED",
                        "action_digest": release["action_digest"],
                        "executed_at": now_str,
                        "error_code": "ERR_PRECONDITION_FAILED",
                        "error_message": reason,
                        "evidence": {
                            "execution_count": 0,
                            "failed_precondition": {
                                "type": failed_type,
                                "reason": reason,
                            },
                        },
                    }
                    self.store.update_release(
                        release["release_id"],
                        lambda curr: {**curr, "state": "STALE_REJECTED", "updated_at": now_str, "receipt": receipt},
                    )
                    self.receipt_reporter.report(release["receipt_url"], receipt)
                    return

                exec_start_iso = _now_iso(self._now_ms())
                self.store.update_release(
                    release["release_id"],
                    lambda curr: {**curr, "state": "EXECUTING", "updated_at": exec_start_iso},
                )
                executing_receipt = {
                    "release_id": release["release_id"],
                    "proposal_id": release["proposal_id"],
                    "hold_id": release["hold_id"],
                    "system_id": release["system_id"],
                    "state": "EXECUTING",
                    "action_digest": release["action_digest"],
                    "executed_at": exec_start_iso,
                    "error_code": None,
                    "error_message": None,
                    "evidence": {"execution_count": 0},
                }
                self.receipt_reporter.report(release["receipt_url"], executing_receipt)

                evidence = self.executor.execute(release)

                # Fault injection #1: crash right after service.conf replaced, BEFORE executions.json written
                if (
                    self._simulate_crash_after_file_replace is not None
                    and self._simulate_crash_after_file_replace()
                ):
                    return

                executed_at = _now_iso(self._now_ms())
                self.store.record_execution_evidence({
                    "release_id": release["release_id"],
                    "proposal_id": release["proposal_id"],
                    "hold_id": release["hold_id"],
                    "system_id": release["system_id"],
                    "action_digest": release["action_digest"],
                    "executed_at": executed_at,
                    "evidence": evidence,
                })

                # Fault injection #2: crash right after executions.json written, BEFORE releases.json / receipt
                if (
                    self._simulate_crash_after_evidence_write is not None
                    and self._simulate_crash_after_evidence_write()
                ):
                    return

                done_receipt = {
                    "release_id": release["release_id"],
                    "proposal_id": release["proposal_id"],
                    "hold_id": release["hold_id"],
                    "system_id": release["system_id"],
                    "state": "EXECUTED",
                    "action_digest": release["action_digest"],
                    "executed_at": executed_at,
                    "error_code": None,
                    "error_message": None,
                    "evidence": evidence,
                }
                self.store.update_release(
                    release["release_id"],
                    lambda curr: {**curr, "state": "EXECUTED", "updated_at": executed_at, "receipt": done_receipt},
                )
                self.receipt_reporter.report(release["receipt_url"], done_receipt)
            except StalePreconditionError as exc:
                now_str = _now_iso(self._now_ms())
                receipt = {
                    "release_id": release["release_id"],
                    "proposal_id": release["proposal_id"],
                    "hold_id": release["hold_id"],
                    "system_id": release["system_id"],
                    "state": "STALE_REJECTED",
                    "action_digest": release["action_digest"],
                    "executed_at": now_str,
                    "error_code": "ERR_PRECONDITION_FAILED",
                    "error_message": exc.reason,
                    "evidence": {
                        "execution_count": 0,
                        "failed_precondition": {
                            "type": exc.failed_type,
                            "reason": exc.reason,
                        },
                    },
                }
                self.store.update_release(
                    release["release_id"],
                    lambda curr: {**curr, "state": "STALE_REJECTED", "updated_at": now_str, "receipt": receipt},
                )
                self.receipt_reporter.report(release["receipt_url"], receipt)
            except Exception as exc:
                now_str = _now_iso(self._now_ms())
                failed_receipt = {
                    "release_id": release["release_id"],
                    "proposal_id": release["proposal_id"],
                    "hold_id": release["hold_id"],
                    "system_id": release["system_id"],
                    "state": "EXEC_FAILED",
                    "action_digest": release["action_digest"],
                    "executed_at": now_str,
                    "error_code": "ERR_EXECUTION_FAILED",
                    "error_message": str(exc),
                    "evidence": {"execution_count": self.tracker.get_count(release["release_id"])},
                }
                self.store.update_release(
                    release["release_id"],
                    lambda curr: {**curr, "state": "EXEC_FAILED", "updated_at": now_str, "receipt": failed_receipt},
                )
                self.receipt_reporter.report(release["receipt_url"], failed_receipt)
            finally:
                with self._jobs_lock:
                    self._active_jobs.discard(threading.current_thread())

        t = threading.Thread(target=worker, daemon=True)
        with self._jobs_lock:
            self._active_jobs.add(t)
        t.start()

    def _verify_release_envelope(
        self,
        path_with_query: str,
        raw_body: bytes,
        headers: dict[str, str],
        now_ms: int,
    ) -> tuple[bool, int, dict[str, Any]]:
        sig = verify_request_signature(
            self.c2t_key_ring,
            "POST",
            path_with_query,
            raw_body,
            headers,
            now_ms=now_ms,
            max_clock_skew_ms=self._max_clock_skew_ms,
        )
        if not sig.ok:
            return False, sig.status_code, {
                "accepted": False,
                "error_code": sig.error_code,
                "message": sig.message,
            }

        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except Exception:
            return False, 400, {
                "accepted": False,
                "error_code": "ERR_INVALID_PAYLOAD",
                "message": "Invalid JSON body",
            }

        if not isinstance(payload, dict) or any(f not in payload for f in REQUIRED_RELEASE_FIELDS):
            return False, 400, {
                "accepted": False,
                "error_code": "ERR_INVALID_PAYLOAD",
                "message": "Missing required Release credential fields",
            }
        if "hold_id" not in payload or not isinstance(payload["action"], dict) or not isinstance(payload["preconditions"], list):
            return False, 400, {
                "accepted": False,
                "error_code": "ERR_INVALID_PAYLOAD",
                "message": "Invalid Release credential field types",
            }

        if payload["key_id"] != sig.key_id:
            return False, 401, {
                "accepted": False,
                "error_code": "ERR_INVALID_SIGNATURE",
                "message": "Release key_id does not match X-DCOS-Key-Id",
            }

        expires_ms = _parse_iso_ms(str(payload["expires_at"]))
        if expires_ms is None or now_ms > expires_ms:
            return False, 410, {
                "accepted": False,
                "error_code": "ERR_RELEASE_EXPIRED",
                "message": f"Release {payload['release_id']} expired",
            }

        if payload["audience"] != self.audience:
            return False, 403, {
                "accepted": False,
                "error_code": "ERR_AUDIENCE_MISMATCH",
                "message": "Audience mismatch",
            }
        if payload["system_id"] != self.system_id:
            return False, 403, {
                "accepted": False,
                "error_code": "ERR_SYSTEM_MISMATCH",
                "message": "System ID mismatch",
            }

        try:
            recomputed = compute_action_digest(payload["action"])
        except (CanonicalizeError, UnicodeEncodeError) as exc:
            return False, 400, {
                "accepted": False,
                "error_code": "ERR_INVALID_PAYLOAD",
                "message": str(exc),
            }
        if not hmac.compare_digest(recomputed, str(payload["action_digest"])):
            return False, 422, {
                "accepted": False,
                "error_code": "ERR_ACTION_DIGEST_MISMATCH",
                "message": "Action digest mismatch",
            }

        return True, 200, {"release": payload, "nonce": sig.nonce, "key_id": sig.key_id}

    def _handle_post(
        self,
        path_with_query: str,
        raw_body: bytes,
        headers: dict[str, str],
    ) -> tuple[int, dict[str, Any]]:
        parsed = urllib.parse.urlparse(path_with_query)
        now_ms = self._now_ms()
        now_str = _now_iso(now_ms)

        if parsed.path == "/release":
            ok, status, result = self._verify_release_envelope(path_with_query, raw_body, headers, now_ms)
            if not ok:
                return status, result

            release = result["release"]
            nonce = result["nonce"]
            initial_record = {
                "release_id": release["release_id"],
                "proposal_id": release["proposal_id"],
                "hold_id": release["hold_id"],
                "system_id": release["system_id"],
                "audience": release["audience"],
                "target_resource": release["target_resource"],
                "action_digest": release["action_digest"],
                "key_id": release["key_id"],
                "state": "RELEASED",
                "accepted_at": now_str,
                "updated_at": now_str,
            }

            outcome = self.store.accept_release_with_nonce(
                nonce,
                {"recorded_at": now_str, "release_id": release["release_id"]},
                initial_record,
            )

            kind = outcome["kind"]
            if kind == "nonce_replay":
                return 409, {
                    "accepted": False,
                    "error_code": "ERR_NONCE_REPLAY",
                    "message": f"Duplicate X-DCOS-Nonce rejected: {nonce}",
                }
            if kind == "release_conflict":
                return 409, {
                    "accepted": False,
                    "error_code": "ERR_RELEASE_ID_CONFLICT",
                    "mismatched_fields": outcome["mismatched_fields"],
                    "message": "Release ID conflicts with existing authorization",
                }
            if kind == "proposal_conflict":
                return 409, {
                    "accepted": False,
                    "error_code": "ERR_PROPOSAL_RELEASE_CONFLICT",
                    "existing_release_id": outcome["existing"]["release_id"],
                    "message": "Proposal ID already bound to another release",
                }
            if kind == "idempotent_replay":
                rec = outcome["record"]
                if rec.get("state") in TERMINAL_STATES and rec.get("receipt"):
                    return 200, {
                        "accepted": True,
                        "idempotent_replay": True,
                        "release_id": rec["release_id"],
                        "state": rec["state"],
                        "reconciliation_required": bool(rec.get("reconciliation_required", False)),
                        "receipt": rec["receipt"],
                    }
                return 202, {
                    "accepted": True,
                    "idempotent_replay": True,
                    "release_id": rec["release_id"],
                    "state": rec["state"],
                    "reconciliation_required": bool(rec.get("reconciliation_required", False)),
                }

            self._schedule_execution(release)
            return 202, {
                "accepted": True,
                "idempotent_replay": False,
                "release_id": release["release_id"],
                "state": "RELEASED",
            }

        unfreeze_match = re.match(r"^/admin/reconcile/([^/]+)/unfreeze$", parsed.path)
        if unfreeze_match:
            sig = verify_request_signature(
                self.c2t_key_ring,
                "POST",
                path_with_query,
                raw_body,
                headers,
                now_ms=now_ms,
                max_clock_skew_ms=self._max_clock_skew_ms,
            )
            if not sig.ok:
                return sig.status_code, {
                    "ok": False,
                    "error_code": sig.error_code,
                    "message": sig.message,
                }
            try:
                body = json.loads(raw_body.decode("utf-8"))
            except Exception:
                return 400, {"ok": False, "error_code": "ERR_INVALID_PAYLOAD", "message": "Invalid JSON"}

            release_id = urllib.parse.unquote(unfreeze_match.group(1))
            return unfreeze_reconciliation(
                self.store,
                release_id=release_id,
                actor_id=headers.get(HEADER_ACTOR_ID, "unknown"),
                actor_role=headers.get(HEADER_ACTOR_ROLE, "agent"),
                admin_token=headers.get(HEADER_ADMIN_TOKEN),
                expected_admin_token=self.admin_reconcile_token,
                resolution=str(body.get("resolution", "")),
                rationale=str(body.get("rationale", "")),
                now_iso=now_str,
            )

        return 404, {"error_code": "ERR_NOT_FOUND", "message": "Unknown route"}

    def _handle_get(
        self,
        path_with_query: str,
        headers: dict[str, str],
    ) -> tuple[int, dict[str, Any]]:
        parsed = urllib.parse.urlparse(path_with_query)
        match = re.match(r"^/(?:receipts|release)/([^/]+)$", parsed.path)
        if not match:
            return 404, {"error_code": "ERR_NOT_FOUND", "message": "Unknown route"}

        now_ms = self._now_ms()
        sig = verify_request_signature(
            self.c2t_key_ring,
            "GET",
            path_with_query,
            b"",
            headers,
            now_ms=now_ms,
            max_clock_skew_ms=self._max_clock_skew_ms,
        )
        if not sig.ok:
            return sig.status_code, {"error_code": sig.error_code, "message": sig.message}

        self.recover_stale_in_flight()
        release_id = urllib.parse.unquote(match.group(1))
        rec = self.store.get_release(release_id)
        if rec is None:
            return 404, {"error_code": "ERR_RELEASE_NOT_FOUND", "message": f"Release not found: {release_id}"}

        return 200, {
            "release_id": rec["release_id"],
            "state": rec["state"],
            "reconciliation_required": bool(rec.get("reconciliation_required", False)),
            "recovered_from_crash": bool(rec.get("recovered_from_crash", False)),
            "forensic_snapshot": rec.get("forensic_snapshot"),
            "receipt": rec.get("receipt"),
        }
