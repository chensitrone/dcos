from __future__ import annotations

import json
import os
import secrets
import shutil
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

# Ensure `ops_runner` package is importable when running `unittest discover` from repo root
_PKG_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if _PKG_ROOT not in sys.path:
    sys.path.insert(0, _PKG_ROOT)

from ops_runner.canonicalize import compute_action_digest, sha256_hex  # noqa: E402
from ops_runner.signature import KeyRing, sign_request, verify_request_signature  # noqa: E402


def http_json(
    method: str,
    url: str,
    *,
    headers: dict[str, str] | None = None,
    raw_body: bytes | None = None,
) -> tuple[int, dict[str, Any]]:
    req_headers = dict(headers or {})
    if raw_body is not None and "content-type" not in {k.lower() for k in req_headers}:
        req_headers["content-type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=raw_body, headers=req_headers, method=method.upper())
    try:
        with urllib.request.urlopen(req, timeout=5.0) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        try:
            body_bytes = exc.read()
        finally:
            exc.close()
        try:
            parsed = json.loads(body_bytes.decode("utf-8"))
        except Exception:
            parsed = {"raw": body_bytes.decode("utf-8", errors="replace")}
        return exc.code, parsed


class OpsSandbox:
    def __init__(self, prefix: str = "dcos-py-ops-") -> None:
        self.root_dir = tempfile.mkdtemp(prefix=prefix)
        self.files_dir = os.path.join(self.root_dir, "sandbox")
        self.state_dir = os.path.join(self.root_dir, "state")
        os.makedirs(self.files_dir, exist_ok=True)
        os.makedirs(self.state_dir, exist_ok=True)
        self.init_service_config("worker_processes=2\n")

    def init_service_config(self, content: str, *, status: str = "healthy") -> dict[str, Any]:
        conf_path = os.path.join(self.files_dir, "service.conf")
        with open(conf_path, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
        digest = sha256_hex(content)
        state = {
            "service_name": "ops-service",
            "status": status,
            "config_sha256": digest,
            "reload_count": 0,
            "config_version": 1,
        }
        state_path = os.path.join(self.files_dir, "service-state.json")
        with open(state_path, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(state, fh, indent=2, sort_keys=True)
        return self.read_service_info()

    def write_conf(self, content: str) -> dict[str, Any]:
        conf_path = os.path.join(self.files_dir, "service.conf")
        with open(conf_path, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
        return self.read_service_info()

    def read_service_info(self) -> dict[str, Any]:
        conf_path = os.path.join(self.files_dir, "service.conf")
        state_path = os.path.join(self.files_dir, "service-state.json")
        with open(conf_path, "rb") as fh:
            raw = fh.read()
        st = os.stat(conf_path)
        with open(state_path, "r", encoding="utf-8") as fh:
            svc_state = json.load(fh)
        return {
            "content": raw.decode("utf-8"),
            "sha256": sha256_hex(raw),
            "mtime_ms": int(st.st_mtime * 1000),
            "service_state": svc_state,
        }

    def cleanup(self) -> None:
        shutil.rmtree(self.root_dir, ignore_errors=True)


class MockPythonControlPlane:
    """Lightweight in-memory DCOS Control Plane mock for protocol verification only."""

    def __init__(self, *, c2t_key_ring: KeyRing, t2c_key_ring: KeyRing) -> None:
        self.c2t_key_ring = c2t_key_ring
        self.t2c_key_ring = t2c_key_ring
        self.proposals: dict[str, dict[str, Any]] = {}
        self.release_to_proposal: dict[str, str] = {}
        self.received_receipts: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self.base_url = ""

    @property
    def proposals_url(self) -> str:
        return f"{self.base_url}/api/v1/bridge/proposals"

    @property
    def receipts_url(self) -> str:
        return f"{self.base_url}/api/v1/bridge/receipts"

    def start(self) -> str:
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                raw_body = self.rfile.read(length) if length > 0 else b""
                headers_dict = {k.lower(): v for k, v in self.headers.items()}
                status, body = outer._handle_post(self.path, raw_body, headers_dict)
                payload = json.dumps(body).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        host, port = self._httpd.server_address[:2]
        self.base_url = f"http://{host}:{port}"
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()
        return self.base_url

    def close(self) -> None:
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None
        if self._thread is not None:
            self._thread.join(timeout=3.0)
            self._thread = None

    def _handle_post(
        self,
        path_with_query: str,
        raw_body: bytes,
        headers: dict[str, str],
    ) -> tuple[int, dict[str, Any]]:
        sig = verify_request_signature(self.t2c_key_ring, "POST", path_with_query, raw_body, headers)
        if not sig.ok:
            return sig.status_code, {"error_code": sig.error_code, "message": sig.message}

        parsed_path = urllib.parse.urlparse(path_with_query).path
        body = json.loads(raw_body.decode("utf-8"))

        if parsed_path == "/api/v1/bridge/proposals":
            risk = body["risk_level"]
            verdict = "ALLOW" if risk == "low" else ("HOLD" if risk == "high" else "DENY")
            init_state = "AUTHORIZED" if verdict == "ALLOW" else ("HELD" if verdict == "HOLD" else "DENIED")
            hold_id = f"hold_{secrets.token_hex(4)}" if verdict == "HOLD" else None
            ttl_ms = int(body.get("ttl_ms", 60_000))
            expires_at = datetime.fromtimestamp(time.time() + (ttl_ms / 1000.0), tz=timezone.utc).isoformat()
            rec = {
                "proposal": body,
                "action_digest": body["action_digest"],
                "verdict": verdict,
                "state": init_state,
                "state_history": ["PROPOSED", init_state],
                "observation_state": "NONE",
                "observation_history": ["NONE"],
                "hold_id": hold_id,
                "release_id": None,
                "expires_at": expires_at,
                "receipt": None,
            }
            with self._lock:
                self.proposals[body["proposal_id"]] = rec
            return 200, {
                "proposal_id": body["proposal_id"],
                "verdict": verdict,
                "state": init_state,
                "hold_id": hold_id,
                "expires_at": expires_at,
            }

        if parsed_path == "/api/v1/bridge/receipts":
            with self._lock:
                self.received_receipts.append(body)
                proposal_id = self.release_to_proposal.get(body["release_id"])
                if proposal_id is None:
                    return 404, {"error_code": "ERR_RELEASE_NOT_FOUND"}
                rec = self.proposals[proposal_id]
                rec["receipt"] = body
                rec["state"] = body["state"]
                rec["state_history"].append(body["state"])
                if body["state"] != "EXECUTING":
                    rec["observation_state"] = "RECEIPT_RECEIVED"
                    rec["observation_history"].append("RECEIPT_RECEIVED")
            return 200, {"acknowledged": True, "release_id": body["release_id"], "state": body["state"]}

        return 404, {"error_code": "ERR_NOT_FOUND"}

    def submit_proposal(self, proposal: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        payload = {**proposal, "action_digest": compute_action_digest(proposal["action"])}
        raw_body = json.dumps(payload).encode("utf-8")
        headers = sign_request(self.t2c_key_ring, "POST", "/api/v1/bridge/proposals", raw_body)
        status, _ = http_json("POST", self.proposals_url, headers=headers, raw_body=raw_body)
        return status, self.proposals[proposal["proposal_id"]]

    def approve_hold(self, proposal_id: str) -> dict[str, Any]:
        with self._lock:
            rec = self.proposals[proposal_id]
            assert rec["state"] == "HELD"
            rec["state"] = "APPROVED"
            rec["state_history"].append("APPROVED")
            return rec

    def deny_hold(self, proposal_id: str) -> dict[str, Any]:
        with self._lock:
            rec = self.proposals[proposal_id]
            assert rec["state"] == "HELD"
            rec["state"] = "DENIED"
            rec["state_history"].append("DENIED")
            return rec

    def expire_hold(self, proposal_id: str) -> dict[str, Any]:
        with self._lock:
            rec = self.proposals[proposal_id]
            assert rec["state"] == "HELD"
            rec["state"] = "EXPIRED"
            rec["state_history"].append("EXPIRED")
            return rec

    def build_release_payload(
        self,
        proposal_id: str,
        overrides: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        with self._lock:
            rec = self.proposals[proposal_id]
            release_id = (
                (overrides or {}).get("release_id")
                or rec["release_id"]
                or f"rel_{secrets.token_hex(6)}"
            )
            rec["release_id"] = release_id
            self.release_to_proposal[release_id] = proposal_id
            active_key = self.c2t_key_ring.get_active_key()
            payload = {
                "proposal_id": rec["proposal"]["proposal_id"],
                "hold_id": rec["hold_id"],
                "release_id": release_id,
                "system_id": rec["proposal"]["system_id"],
                "audience": rec["proposal"]["audience"],
                "target_resource": rec["proposal"]["target_resource"],
                "action": rec["proposal"]["action"],
                "action_digest": rec["action_digest"],
                "preconditions": rec["proposal"]["preconditions"],
                "expires_at": rec["expires_at"],
                "key_id": active_key.key_id,
                "receipt_url": self.receipts_url,
            }
            if overrides:
                payload.update(overrides)
            return payload

    def sign_release_request(
        self,
        payload: dict[str, Any],
        *,
        callback_url: str | None = None,
        nonce: str | None = None,
        timestamp_ms: int | None = None,
        key_id: str | None = None,
    ) -> tuple[str, bytes, dict[str, str]]:
        url = callback_url or self.proposals[payload["proposal_id"]]["proposal"]["callback_url"]
        parsed = urllib.parse.urlparse(url)
        path_with_query = parsed.path + (f"?{parsed.query}" if parsed.query else "")
        raw_body = json.dumps(payload).encode("utf-8")
        headers = sign_request(
            self.c2t_key_ring,
            "POST",
            path_with_query,
            raw_body,
            nonce=nonce,
            timestamp_ms=timestamp_ms,
            key_id=key_id or payload["key_id"],
        )
        return url, raw_body, headers

    def dispatch_release(
        self,
        proposal_id: str,
        *,
        overrides: dict[str, Any] | None = None,
        nonce: str | None = None,
        timestamp_ms: int | None = None,
        key_id: str | None = None,
        simulate_lost_response: bool = False,
    ) -> dict[str, Any]:
        with self._lock:
            rec = self.proposals[proposal_id]
            rec["state"] = "DISPATCHING"
            rec["state_history"].append("DISPATCHING")

        payload = self.build_release_payload(proposal_id, overrides)
        url, raw_body, headers = self.sign_release_request(
            payload,
            nonce=nonce,
            timestamp_ms=timestamp_ms,
            key_id=key_id,
        )
        status, body = http_json("POST", url, headers=headers, raw_body=raw_body)

        with self._lock:
            rec = self.proposals[proposal_id]
            if simulate_lost_response:
                rec["state"] = "DELIVERY_FAILED"
                rec["state_history"].append("DELIVERY_FAILED")
            elif status == 202:
                rec["state"] = "RELEASED"
                rec["state_history"].append("RELEASED")
                rec["observation_state"] = "RECEIPT_PENDING"
                rec["observation_history"].append("RECEIPT_PENDING")
            elif status == 200 and body.get("receipt"):
                rec["receipt"] = body["receipt"]
                rec["state"] = body["receipt"]["state"]
                rec["state_history"].append(body["receipt"]["state"])
                rec["observation_state"] = "RECEIPT_RECEIVED"
                rec["observation_history"].append("RECEIPT_RECEIVED")
            else:
                rec["state"] = "DELIVERY_FAILED"
                rec["state_history"].append("DELIVERY_FAILED")

        return {
            "status": status,
            "body": body,
            "payload": payload,
            "headers": headers,
            "raw_body": raw_body,
        }

    def mark_receipt_timeout(self, proposal_id: str) -> dict[str, Any]:
        with self._lock:
            rec = self.proposals[proposal_id]
            rec["observation_state"] = "RECONCILIATION_REQUIRED"
            rec["observation_history"].extend(["RECEIPT_TIMEOUT", "RECONCILIATION_REQUIRED"])
            return rec

    def reconcile_release(
        self,
        proposal_id: str,
        *,
        reconcile_base_url: str | None = None,
        timestamp_ms: int | None = None,
        key_id: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        rec = self.proposals[proposal_id]
        base = reconcile_base_url or rec["proposal"]["reconcile_base_url"]
        url = f"{base}/{urllib.parse.quote(rec['release_id'])}"
        parsed = urllib.parse.urlparse(url)
        path_with_query = parsed.path + (f"?{parsed.query}" if parsed.query else "")
        headers = sign_request(
            self.c2t_key_ring,
            "GET",
            path_with_query,
            b"",
            timestamp_ms=timestamp_ms,
            key_id=key_id,
        )
        status, body = http_json("GET", url, headers=headers)
        if status == 200 and body.get("receipt"):
            with self._lock:
                rec["receipt"] = body["receipt"]
                rec["state"] = body["receipt"]["state"]
                rec["state_history"].append(body["receipt"]["state"])
                rec["observation_state"] = "RECEIPT_RECEIVED"
                rec["observation_history"].append("RECEIPT_RECEIVED")
        return status, body

    def wait_for_state(self, proposal_id: str, expected: str, timeout_s: float = 3.0) -> dict[str, Any]:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            with self._lock:
                rec = self.proposals.get(proposal_id)
                if rec is not None and rec["state"] == expected:
                    return rec
            time.sleep(0.015)
        current = self.proposals.get(proposal_id, {}).get("state", "<missing>")
        raise TimeoutError(f"Timed out waiting for {proposal_id} to reach {expected} (current={current})")
