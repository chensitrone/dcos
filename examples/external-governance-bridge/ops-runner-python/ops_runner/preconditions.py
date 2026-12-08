from __future__ import annotations

import json
import os
from typing import Any, Callable

from .canonicalize import sha256_hex


def resolve_sandbox_path(sandbox_dir: str, relative_path: str) -> str:
    root = os.path.realpath(sandbox_dir)
    target = os.path.realpath(os.path.join(root, relative_path))
    common = os.path.commonpath([root, target])
    if common != root:
        raise ValueError(f"Path escapes sandbox boundary: {relative_path}")
    return target


def check_file_sha256(spec: dict[str, Any], sandbox_dir: str) -> tuple[bool, str | None]:
    rel_path = spec.get("path")
    expected = spec.get("expected_sha256")
    if not isinstance(rel_path, str) or not isinstance(expected, str):
        return False, "file_sha256 precondition requires string path and expected_sha256"
    try:
        full_path = resolve_sandbox_path(sandbox_dir, rel_path)
    except ValueError as exc:
        return False, str(exc)
    try:
        with open(full_path, "rb") as fh:
            actual = sha256_hex(fh.read())
    except OSError as exc:
        return False, f"file_sha256 read failed for {rel_path}: {exc}"
    if actual.lower() != expected.lower():
        return False, f"file_sha256 drift on {rel_path}: expected {expected}, actual {actual}"
    return True, None


def check_service_health(spec: dict[str, Any], sandbox_dir: str) -> tuple[bool, str | None]:
    service_name = spec.get("service_name")
    expected_status = spec.get("expected_status")
    if not isinstance(service_name, str) or not isinstance(expected_status, str):
        return False, "service_health precondition requires string service_name and expected_status"
    state_path = resolve_sandbox_path(sandbox_dir, "service-state.json")
    try:
        with open(state_path, "r", encoding="utf-8") as fh:
            state = json.load(fh)
    except OSError as exc:
        return False, f"service-state.json unavailable: {exc}"
    if state.get("service_name") != service_name:
        return False, f"service_name mismatch: expected {service_name}, actual {state.get('service_name')}"
    actual_status = state.get("status")
    if actual_status != expected_status:
        return False, f"service_health drift on {service_name}: expected {expected_status}, actual {actual_status}"
    return True, None


class PreconditionRegistry:
    def __init__(self) -> None:
        self._checkers: dict[str, Callable[[dict[str, Any], str], tuple[bool, str | None]]] = {
            "file_sha256": check_file_sha256,
            "service_health": check_service_health,
        }

    def register(
        self,
        precondition_type: str,
        checker: Callable[[dict[str, Any], str], tuple[bool, str | None]],
    ) -> None:
        self._checkers[precondition_type] = checker

    def evaluate_all(
        self,
        preconditions: list[dict[str, Any]],
        sandbox_dir: str,
    ) -> tuple[bool, str | None, str | None]:
        for spec in preconditions:
            p_type = spec.get("type")
            if not isinstance(p_type, str) or p_type not in self._checkers:
                return False, str(p_type), f"Unsupported precondition type: {p_type}"
            ok, reason = self._checkers[p_type](spec, sandbox_dir)
            if not ok:
                return False, p_type, reason
        return True, None, None
