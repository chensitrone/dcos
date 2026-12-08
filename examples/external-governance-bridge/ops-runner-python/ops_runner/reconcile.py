from __future__ import annotations

import hmac
import json
import os
from datetime import datetime, timezone
from typing import Any

from .canonicalize import sha256_hex
from .file_store import FileIdempotencyStore


def _iso_from_ms(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).isoformat()


def _parse_iso_ms(iso_str: str) -> int | None:
    try:
        dt = datetime.fromisoformat(iso_str.replace("Z", "+00:00"))
        return int(dt.timestamp() * 1000)
    except ValueError:
        return None


def _collect_sandbox_forensics(sandbox_dir: str) -> dict[str, Any]:
    snapshot: dict[str, Any] = {}
    conf_path = os.path.join(sandbox_dir, "service.conf")
    if os.path.exists(conf_path):
        with open(conf_path, "rb") as fh:
            snapshot["service_conf_sha256"] = sha256_hex(fh.read())
        snapshot["service_conf_mtime_ms"] = int(os.stat(conf_path).st_mtime * 1000)
    state_path = os.path.join(sandbox_dir, "service-state.json")
    if os.path.exists(state_path):
        with open(state_path, "r", encoding="utf-8") as fh:
            snapshot["service_state"] = json.load(fh)
    return snapshot


def recover_stale_releases(
    store: FileIdempotencyStore,
    sandbox_dir: str,
    *,
    now_ms: int,
    stale_threshold_ms: int,
) -> list[dict[str, Any]]:
    """
    Scan releases.json for records stuck in RELEASED or EXECUTING beyond stale_threshold_ms:
    - If durable evidence exists in executions.json, converge safely to EXECUTED with receipt
      and reconciliation_required=True (never re-executing).
    - If no durable evidence exists in executions.json (e.g., crash after file replacement
      before evidence write, or crash before execution), freeze in RECONCILIATION_REQUIRED
      with sandbox forensic snapshot so retries cannot trigger duplicate reloads.
    """
    recovered: list[dict[str, Any]] = []
    audit_entries: list[dict[str, Any]] = []

    with store.with_file_lock():
        releases: dict[str, Any] = store._read_json(store.releases_path, {})
        executions: dict[str, Any] = store._read_json(store.executions_path, {})
        dirty = False
        now_iso = _iso_from_ms(now_ms)

        for release_id, rec in releases.items():
            if rec.get("state") not in ("RELEASED", "EXECUTING"):
                continue
            updated_ms = _parse_iso_ms(str(rec.get("updated_at", "")))
            if updated_ms is None or (now_ms - updated_ms) < stale_threshold_ms:
                continue

            ledger_entry = executions.get(release_id)
            if ledger_entry is not None:
                receipt = {
                    "release_id": rec["release_id"],
                    "proposal_id": rec["proposal_id"],
                    "hold_id": rec["hold_id"],
                    "system_id": rec["system_id"],
                    "state": "EXECUTED",
                    "action_digest": rec["action_digest"],
                    "executed_at": ledger_entry["executed_at"],
                    "error_code": None,
                    "error_message": None,
                    "evidence": ledger_entry["evidence"],
                }
                updated = {
                    **rec,
                    "state": "EXECUTED",
                    "updated_at": now_iso,
                    "reconciliation_required": True,
                    "recovered_from_crash": True,
                    "receipt": receipt,
                }
                releases[release_id] = updated
                recovered.append(updated)
                audit_entries.append({
                    "event": "crash_recovery_from_evidence",
                    "release_id": release_id,
                    "previous_state": rec.get("state"),
                    "new_state": "EXECUTED",
                    "timestamp": now_iso,
                })
                dirty = True
            else:
                forensics = _collect_sandbox_forensics(sandbox_dir)
                updated = {
                    **rec,
                    "state": "RECONCILIATION_REQUIRED",
                    "updated_at": now_iso,
                    "reconciliation_required": True,
                    "recovered_from_crash": True,
                    "forensic_snapshot": forensics,
                }
                releases[release_id] = updated
                recovered.append(updated)
                audit_entries.append({
                    "event": "crash_recovery_freeze_reconciliation",
                    "release_id": release_id,
                    "previous_state": rec.get("state"),
                    "new_state": "RECONCILIATION_REQUIRED",
                    "forensic_snapshot": forensics,
                    "timestamp": now_iso,
                })
                dirty = True

        if dirty:
            store._write_json_atomic(store.releases_path, releases)
            existing_audit: list[dict[str, Any]] = store._read_json(store.audit_path, [])
            existing_audit.extend(audit_entries)
            store._write_json_atomic(store.audit_path, existing_audit)

    return recovered


def unfreeze_reconciliation(
    store: FileIdempotencyStore,
    *,
    release_id: str,
    actor_id: str,
    actor_role: str,
    admin_token: str | None,
    expected_admin_token: str,
    resolution: str,
    rationale: str,
    now_iso: str,
) -> tuple[int, dict[str, Any]]:
    """
    Controlled admin-only unfreeze for a release frozen in RECONCILIATION_REQUIRED.
    Ordinary execution agents cannot self-unfreeze. Both denials and approvals are audited.
    """
    if (
        actor_role != "admin"
        or not admin_token
        or not expected_admin_token
        or not hmac.compare_digest(admin_token, expected_admin_token)
    ):
        store.append_audit_entry({
            "event": "reconciliation_unfreeze_denied",
            "release_id": release_id,
            "actor_id": actor_id,
            "actor_role": actor_role,
            "reason": "ERR_ADMIN_AUTH_REQUIRED",
            "timestamp": now_iso,
        })
        return 403, {
            "ok": False,
            "error_code": "ERR_ADMIN_AUTH_REQUIRED",
            "message": "Controlled admin credentials are required to unfreeze RECONCILIATION_REQUIRED",
        }

    if resolution not in ("EXECUTED", "EXEC_FAILED", "STALE_REJECTED"):
        return 400, {
            "ok": False,
            "error_code": "ERR_INVALID_RESOLUTION",
            "message": f"Unsupported resolution state: {resolution}",
        }

    with store.with_file_lock():
        releases: dict[str, Any] = store._read_json(store.releases_path, {})
        rec = releases.get(release_id)
        if rec is None:
            return 404, {
                "ok": False,
                "error_code": "ERR_RELEASE_NOT_FOUND",
                "message": f"Release not found: {release_id}",
            }
        if rec.get("state") != "RECONCILIATION_REQUIRED":
            return 409, {
                "ok": False,
                "error_code": "ERR_NOT_FROZEN",
                "message": f"Release {release_id} is in state {rec.get('state')}, not RECONCILIATION_REQUIRED",
            }

        receipt = {
            "release_id": rec["release_id"],
            "proposal_id": rec["proposal_id"],
            "hold_id": rec["hold_id"],
            "system_id": rec["system_id"],
            "state": resolution,
            "action_digest": rec["action_digest"],
            "executed_at": now_iso,
            "error_code": None if resolution == "EXECUTED" else "ERR_ADMIN_RECONCILED",
            "error_message": None if resolution == "EXECUTED" else rationale,
            "evidence": {
                "execution_count": 1 if resolution == "EXECUTED" else 0,
                "admin_reconciled_by": actor_id,
                "rationale": rationale,
                "forensic_snapshot": rec.get("forensic_snapshot"),
            },
        }
        updated = {
            **rec,
            "state": resolution,
            "reconciliation_required": False,
            "unfrozen_by": actor_id,
            "unfrozen_at": now_iso,
            "unfreeze_rationale": rationale,
            "updated_at": now_iso,
            "receipt": receipt,
        }
        releases[release_id] = updated
        store._write_json_atomic(store.releases_path, releases)

        audit_entries: list[dict[str, Any]] = store._read_json(store.audit_path, [])
        audit_entries.append({
            "event": "reconciliation_unfreeze_approved",
            "release_id": release_id,
            "actor_id": actor_id,
            "actor_role": actor_role,
            "resolution": resolution,
            "rationale": rationale,
            "timestamp": now_iso,
        })
        store._write_json_atomic(store.audit_path, audit_entries)

    return 200, {
        "ok": True,
        "release_id": release_id,
        "state": resolution,
        "unfrozen_by": actor_id,
        "receipt": receipt,
    }
