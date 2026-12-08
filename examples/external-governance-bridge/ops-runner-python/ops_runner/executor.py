from __future__ import annotations

import errno
import json
import os
import random
import secrets
import threading
import time
from contextlib import contextmanager
from typing import Any, Iterator

from .canonicalize import sha256_hex
from .preconditions import resolve_sandbox_path


class StalePreconditionError(Exception):
    def __init__(self, failed_type: str, reason: str) -> None:
        super().__init__(reason)
        self.failed_type = failed_type
        self.reason = reason


class SideEffectTracker:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._counts: dict[str, int] = {}
        self._records: list[dict[str, Any]] = []

    def record(self, entry: dict[str, Any]) -> int:
        with self._lock:
            release_id = entry["release_id"]
            next_count = self._counts.get(release_id, 0) + 1
            self._counts[release_id] = next_count
            self._records.append(dict(entry))
            return next_count

    def get_count(self, release_id: str) -> int:
        with self._lock:
            return self._counts.get(release_id, 0)

    @property
    def total_executions(self) -> int:
        with self._lock:
            return len(self._records)

    def get_records(self) -> list[dict[str, Any]]:
        with self._lock:
            return [dict(r) for r in self._records]


@contextmanager
def _resource_file_lock(lock_path: str, timeout_s: float = 5.0) -> Iterator[None]:
    deadline = time.monotonic() + timeout_s
    acquired = False
    while not acquired:
        fd: int | None = None
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
            os.write(fd, str(os.getpid()).encode("utf-8"))
            os.close(fd)
            fd = None
            acquired = True
        except OSError as exc:
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
            if exc.errno not in (errno.EEXIST, errno.EACCES, errno.EPERM):
                raise
            if time.monotonic() >= deadline:
                raise TimeoutError(f"Timed out acquiring resource lock: {lock_path}") from exc
            time.sleep(0.005 + random.uniform(0.0, 0.01))
    try:
        yield
    finally:
        try:
            os.unlink(lock_path)
        except OSError:
            pass


def _atomic_write_text(file_path: str, content: str) -> None:
    os.makedirs(os.path.dirname(file_path), exist_ok=True)
    tmp_path = f"{file_path}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
    with open(tmp_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(content)
        fh.flush()
        os.fsync(fh.fileno())
    for attempt in range(6):
        try:
            os.replace(tmp_path, file_path)
            return
        except PermissionError:
            if attempt < 5:
                time.sleep(0.01 * (attempt + 1))
                continue
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise


class OpsSandboxExecutor:
    """
    Executes ops configuration updates strictly inside a sandbox directory:
    - Updates `service.conf` (or target sandbox file) atomically
    - Updates `service-state.json` (`config_sha256`, `reload_count`, `config_version`, `status`)
    - Re-verifies `file_sha256` inside the per-resource lock immediately prior to file replacement
    """

    def __init__(self, sandbox_dir: str, tracker: SideEffectTracker) -> None:
        self.sandbox_dir = sandbox_dir
        self.tracker = tracker

    def execute(self, release: dict[str, Any]) -> dict[str, Any]:
        action = release["action"]
        action_type = action.get("type")

        if action_type in ("apply_config", "write_file", "append_file"):
            rel_path = action.get("path", "service.conf")
            content = action.get("content")
            if not isinstance(rel_path, str) or not isinstance(content, str):
                raise ValueError(f"{action_type} requires string path and content")

            full_path = resolve_sandbox_path(self.sandbox_dir, rel_path)
            state_path = resolve_sandbox_path(self.sandbox_dir, "service-state.json")
            lock_path = f"{full_path}.ops-exec.lock"

            with _resource_file_lock(lock_path):
                existing_bytes: bytes | None = None
                existing_text = ""
                if os.path.exists(full_path):
                    with open(full_path, "rb") as fh:
                        existing_bytes = fh.read()
                    existing_text = existing_bytes.decode("utf-8")

                # Tightened lock-held re-verification of file_sha256 preconditions
                for spec in release.get("preconditions", []):
                    if spec.get("type") != "file_sha256":
                        continue
                    spec_path = spec.get("path")
                    expected_sha = spec.get("expected_sha256")
                    if not isinstance(spec_path, str) or not isinstance(expected_sha, str):
                        continue
                    if resolve_sandbox_path(self.sandbox_dir, spec_path) != full_path:
                        continue
                    if existing_bytes is None:
                        raise StalePreconditionError("file_sha256", f"Target vanished before write: {spec_path}")
                    actual_sha = sha256_hex(existing_bytes)
                    if actual_sha.lower() != expected_sha.lower():
                        raise StalePreconditionError(
                            "file_sha256",
                            f"file_sha256 drifted right before write on {spec_path}: expected {expected_sha}, actual {actual_sha}",
                        )

                next_content = f"{existing_text}{content}" if action_type == "append_file" else content
                _atomic_write_text(full_path, next_content)

                with open(full_path, "rb") as fh:
                    written_bytes = fh.read()
                new_sha = sha256_hex(written_bytes)
                mtime_ms = int(os.stat(full_path).st_mtime * 1000)

                # Update sandbox service-state.json (reload_count, config_version, config_sha256)
                svc_state: dict[str, Any] = {
                    "service_name": "ops-service",
                    "status": "healthy",
                    "config_sha256": new_sha,
                    "reload_count": 0,
                    "config_version": 0,
                }
                if os.path.exists(state_path):
                    with open(state_path, "r", encoding="utf-8") as fh:
                        svc_state.update(json.load(fh))

                svc_state["config_sha256"] = new_sha
                svc_state["reload_count"] = int(svc_state.get("reload_count", 0)) + 1
                svc_state["config_version"] = int(svc_state.get("config_version", 0)) + 1
                _atomic_write_text(state_path, json.dumps(svc_state, indent=2, sort_keys=True))

                exec_count = self.tracker.record({
                    "release_id": release["release_id"],
                    "action_type": action_type,
                    "file_path": rel_path,
                    "file_sha256": new_sha,
                    "mtime_ms": mtime_ms,
                    "reload_count": svc_state["reload_count"],
                    "config_version": svc_state["config_version"],
                })
                return {
                    "execution_count": exec_count,
                    "file_path": rel_path,
                    "file_sha256": new_sha,
                    "mtime_ms": mtime_ms,
                    "reload_count": svc_state["reload_count"],
                    "config_version": svc_state["config_version"],
                }

        if action_type == "set_service_status":
            service_name = action.get("service_name")
            status = action.get("status")
            if not isinstance(service_name, str) or status not in ("healthy", "degraded", "stopped"):
                raise ValueError("set_service_status requires valid service_name and status")
            state_path = resolve_sandbox_path(self.sandbox_dir, "service-state.json")
            with open(state_path, "r", encoding="utf-8") as fh:
                svc_state = json.load(fh)
            svc_state["service_name"] = service_name
            svc_state["status"] = status
            _atomic_write_text(state_path, json.dumps(svc_state, indent=2, sort_keys=True))
            exec_count = self.tracker.record({
                "release_id": release["release_id"],
                "action_type": action_type,
                "service_name": service_name,
                "service_status": status,
            })
            return {
                "execution_count": exec_count,
                "service_name": service_name,
                "service_status": status,
            }

        raise ValueError(f"Unsupported ops action type: {action_type}")
