from __future__ import annotations

import errno
import json
import os
import random
import secrets
import time
from contextlib import contextmanager
from typing import Any, Callable, Iterator

AUTHORIZATION_BINDING_FIELDS = (
    "proposal_id",
    "action_digest",
    "system_id",
    "audience",
    "target_resource",
    "hold_id",
)


def is_pid_alive(pid: int) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError as exc:
        if exc.errno == errno.ESRCH:
            return False
        # Windows os.kill(pid, 0) raises OSError/SystemError when PID does not exist
        return False


def diff_authorization_binding(existing: dict[str, Any], incoming: dict[str, Any]) -> list[str]:
    return [f for f in AUTHORIZATION_BINDING_FIELDS if existing.get(f) != incoming.get(f)]


class FileIdempotencyStore:
    """
    Pure-file atomic persistence (nonces.json, releases.json, executions.json, reconcile-audit.json)
    protected by a cross-process O_CREAT | O_EXCL file lock with safe stale-lock reclamation.
    """

    def __init__(
        self,
        state_dir: str,
        *,
        lock_timeout_ms: int = 10_000,
        stale_lock_ms: int = 15_000,
    ) -> None:
        self.state_dir = state_dir
        self.nonces_path = os.path.join(state_dir, "nonces.json")
        self.releases_path = os.path.join(state_dir, "releases.json")
        self.executions_path = os.path.join(state_dir, "executions.json")
        self.audit_path = os.path.join(state_dir, "reconcile-audit.json")
        self.lock_path = os.path.join(state_dir, ".store.lock")
        self.reclaim_lock_path = os.path.join(state_dir, ".store.lock.reclaim")
        self.lock_timeout_ms = lock_timeout_ms
        self.stale_lock_ms = stale_lock_ms

    def _try_reclaim_stale_lock(self) -> bool:
        reclaim_fd: int | None = None
        try:
            reclaim_fd = os.open(
                self.reclaim_lock_path,
                os.O_CREAT | os.O_EXCL | os.O_RDWR,
                0o600,
            )
            os.write(
                reclaim_fd,
                json.dumps({"pid": os.getpid(), "created_at_ms": int(time.time() * 1000)}).encode("utf-8"),
            )
            os.close(reclaim_fd)
            reclaim_fd = None
        except OSError:
            if reclaim_fd is not None:
                try:
                    os.close(reclaim_fd)
                except OSError:
                    pass
            return False

        try:
            try:
                st_before = os.stat(self.lock_path)
            except FileNotFoundError:
                return False

            age_ms = (time.time() - st_before.st_mtime) * 1000.0
            if age_ms < self.stale_lock_ms:
                return False

            observed_lock_id: str | None = None
            owner_dead = False
            try:
                with open(self.lock_path, "r", encoding="utf-8") as fh:
                    parsed = json.load(fh)
                if isinstance(parsed, dict):
                    observed_lock_id = parsed.get("lock_id")
                    pid = parsed.get("pid")
                    if isinstance(pid, int) and not is_pid_alive(pid):
                        owner_dead = True
            except Exception:
                owner_dead = age_ms >= self.stale_lock_ms * 2

            if not owner_dead and age_ms < self.stale_lock_ms * 2:
                return False

            # Re-verify mtime and lock_id right before unlinking so we never delete a freshly acquired lock
            try:
                st_confirm = os.stat(self.lock_path)
                if st_confirm.st_mtime != st_before.st_mtime:
                    return False
                if observed_lock_id is not None:
                    with open(self.lock_path, "r", encoding="utf-8") as fh:
                        confirm_parsed = json.load(fh)
                    if isinstance(confirm_parsed, dict) and confirm_parsed.get("lock_id") != observed_lock_id:
                        return False
                os.unlink(self.lock_path)
                return True
            except OSError:
                return False
        finally:
            try:
                os.unlink(self.reclaim_lock_path)
            except OSError:
                pass

    @contextmanager
    def with_file_lock(self) -> Iterator[str]:
        os.makedirs(self.state_dir, exist_ok=True)
        lock_id = f"{os.getpid()}-{secrets.token_hex(8)}"
        deadline = time.monotonic() + (self.lock_timeout_ms / 1000.0)
        acquired = False

        while not acquired:
            fd: int | None = None
            try:
                fd = os.open(self.lock_path, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
                payload = json.dumps({
                    "lock_id": lock_id,
                    "pid": os.getpid(),
                    "created_at_ms": int(time.time() * 1000),
                }).encode("utf-8")
                os.write(fd, payload)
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
                    raise TimeoutError(f"Timed out acquiring cross-process lock: {self.lock_path}") from exc
                self._try_reclaim_stale_lock()
                time.sleep(0.004 + random.uniform(0.0, 0.012))

        try:
            yield lock_id
        finally:
            try:
                # Only unlink if we still own the lock
                should_unlink = True
                try:
                    with open(self.lock_path, "r", encoding="utf-8") as fh:
                        current = json.load(fh)
                    if isinstance(current, dict) and current.get("lock_id") != lock_id:
                        should_unlink = False
                except OSError:
                    should_unlink = False
                if should_unlink:
                    os.unlink(self.lock_path)
            except OSError:
                pass

    def _read_json(self, file_path: str, fallback: Any) -> Any:
        try:
            with open(file_path, "r", encoding="utf-8") as fh:
                return json.load(fh)
        except FileNotFoundError:
            return fallback

    def _write_json_atomic(self, file_path: str, data: Any) -> None:
        os.makedirs(self.state_dir, exist_ok=True)
        tmp_path = f"{file_path}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
        with open(tmp_path, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=2, sort_keys=True)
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

    def accept_release_with_nonce(
        self,
        nonce: str,
        nonce_meta: dict[str, Any],
        record: dict[str, Any],
    ) -> dict[str, Any]:
        with self.with_file_lock():
            nonces: dict[str, Any] = self._read_json(self.nonces_path, {})
            if nonce in nonces:
                return {"kind": "nonce_replay"}

            releases: dict[str, Any] = self._read_json(self.releases_path, {})
            existing_by_release = releases.get(record["release_id"])
            if existing_by_release is not None:
                mismatched = diff_authorization_binding(existing_by_release, record)
                if mismatched:
                    return {
                        "kind": "release_conflict",
                        "existing": existing_by_release,
                        "mismatched_fields": mismatched,
                    }
                nonces[nonce] = nonce_meta
                self._write_json_atomic(self.nonces_path, nonces)
                return {"kind": "idempotent_replay", "record": existing_by_release}

            for existing in releases.values():
                if (
                    existing.get("proposal_id") == record["proposal_id"]
                    and existing.get("release_id") != record["release_id"]
                ):
                    return {"kind": "proposal_conflict", "existing": existing}

            releases[record["release_id"]] = record
            nonces[nonce] = nonce_meta
            self._write_json_atomic(self.releases_path, releases)
            self._write_json_atomic(self.nonces_path, nonces)
            return {"kind": "accepted", "record": record}

    def get_release(self, release_id: str) -> dict[str, Any] | None:
        with self.with_file_lock():
            releases: dict[str, Any] = self._read_json(self.releases_path, {})
            return releases.get(release_id)

    def update_release(
        self,
        release_id: str,
        updater: Callable[[dict[str, Any]], dict[str, Any]],
    ) -> dict[str, Any]:
        with self.with_file_lock():
            releases: dict[str, Any] = self._read_json(self.releases_path, {})
            current = releases.get(release_id)
            if current is None:
                raise KeyError(f"Release not found: {release_id}")
            updated = updater(current)
            releases[release_id] = updated
            self._write_json_atomic(self.releases_path, releases)
            return updated

    def record_execution_evidence(self, entry: dict[str, Any]) -> None:
        with self.with_file_lock():
            executions: dict[str, Any] = self._read_json(self.executions_path, {})
            executions[entry["release_id"]] = entry
            self._write_json_atomic(self.executions_path, executions)

    def append_audit_entry(self, entry: dict[str, Any]) -> None:
        with self.with_file_lock():
            entries: list[dict[str, Any]] = self._read_json(self.audit_path, [])
            entries.append(entry)
            self._write_json_atomic(self.audit_path, entries)

    def read_nonces_snapshot(self) -> dict[str, Any]:
        with self.with_file_lock():
            return self._read_json(self.nonces_path, {})

    def read_releases_snapshot(self) -> dict[str, Any]:
        with self.with_file_lock():
            return self._read_json(self.releases_path, {})

    def read_executions_snapshot(self) -> dict[str, Any]:
        with self.with_file_lock():
            return self._read_json(self.executions_path, {})

    def read_audit_log(self) -> list[dict[str, Any]]:
        with self.with_file_lock():
            return self._read_json(self.audit_path, [])
