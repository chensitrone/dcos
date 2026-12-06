"""
DCOS x FanBox launcher.

Reads a Digital Court OS task, opens the related local project, optionally watches
file changes, and can report the result back to /api/fanbox.

This script never embeds an API key. For --report, set DCOS_API_KEY or pass
--api-key explicitly.
"""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

DCOS_ROOT = Path(__file__).resolve().parent.parent
TASKS_PATH = DCOS_ROOT / "data" / "tasks.json"
PROJECTS_PATH = DCOS_ROOT / "data" / "projects.json"

IS_MAC = sys.platform == "darwin"
IS_WIN = sys.platform == "win32"


def load_json(path: Path) -> list[dict[str, Any]]:
    with path.open(encoding="utf-8") as file:
        return json.load(file)


def find_by_id(items: list[dict[str, Any]], item_id: str) -> dict[str, Any] | None:
    return next((item for item in items if item.get("id") == item_id), None)


def get_project_path(project: dict[str, Any]) -> str:
    return str(project.get("projectLocalPath") or project.get("path") or "")


def generate_action(task: dict[str, Any], project: dict[str, Any]) -> dict[str, str]:
    project_path = get_project_path(project)
    action = {
        "action": "open_project",
        "projectPath": project_path,
        "taskId": str(task.get("id", "")),
        "taskTitle": str(task.get("title", "未命名任务")),
    }
    if project.get("fanboxOpenUrl"):
        action["fanboxUrl"] = str(project["fanboxOpenUrl"])
    return action


def launch_project(action: dict[str, str]) -> bool:
    project_path = action["projectPath"]
    if not project_path:
        print("  ! Project path is empty.")
        return False

    if not os.path.exists(project_path):
        print(f"  ! Project path does not exist: {project_path}")
        return False

    if IS_MAC:
        from urllib.parse import quote

        url = action.get("fanboxUrl") or f"fanbox://open?path={quote(project_path, safe='')}"
        print(f"  Opening FanBox: {url}")
        result = subprocess.run(["open", url], capture_output=True, text=True)
        if result.returncode != 0:
            print(result.stderr.strip() or "  ! Failed to open FanBox.")
        return result.returncode == 0

    if IS_WIN:
        print(f"  Opening project folder: {project_path}")
        os.startfile(project_path)  # type: ignore[attr-defined]
        return True

    print(f"  Project path: {project_path}")
    return True


def should_watch_file(filename: str, patterns: list[str]) -> bool:
    return any(fnmatch.fnmatch(filename, pattern) for pattern in patterns)


def build_snapshot(project_path: str, patterns: list[str]) -> dict[str, dict[str, float | int | str]]:
    snapshot: dict[str, dict[str, float | int | str]] = {}
    ignored_dirs = {"node_modules", ".git", "__pycache__", ".next", "dist", "build"}

    for root, dirs, files in os.walk(project_path):
        dirs[:] = [directory for directory in dirs if directory not in ignored_dirs]
        for filename in files:
            if not should_watch_file(filename, patterns):
                continue
            full_path = os.path.join(root, filename)
            try:
                stat = os.stat(full_path)
                with open(full_path, "rb") as file:
                    sample_hash = hashlib.md5(file.read(1024)).hexdigest()
                snapshot[full_path] = {
                    "mtime": stat.st_mtime,
                    "size": stat.st_size,
                    "hash": sample_hash,
                }
            except (OSError, PermissionError):
                continue

    return snapshot


def watch_files(project_path: str, timeout: int = 60, patterns: list[str] | None = None) -> list[dict[str, str]]:
    patterns = patterns or ["*.ts", "*.tsx", "*.js", "*.jsx", "*.py", "*.json", "*.md"]
    snapshot = build_snapshot(project_path, patterns)
    changes: list[dict[str, str]] = []

    print(f"  Watching {len(snapshot)} files for {timeout}s...")
    start = time.time()
    while time.time() - start < timeout:
        time.sleep(2)
        for full_path, old_info in list(snapshot.items()):
            try:
                stat = os.stat(full_path)
            except (OSError, PermissionError, FileNotFoundError):
                changes.append({
                    "path": full_path,
                    "action": "deleted",
                    "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S"),
                })
                snapshot.pop(full_path, None)
                continue

            if stat.st_mtime != old_info["mtime"] or stat.st_size != old_info["size"]:
                record = {
                    "path": full_path,
                    "action": "modified",
                    "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S"),
                }
                changes.append(record)
                snapshot[full_path] = {
                    "mtime": stat.st_mtime,
                    "size": stat.st_size,
                    "hash": old_info["hash"],
                }
                print(f"    modified: {os.path.relpath(full_path, project_path)}")

    return changes


def report_to_dcos(
    task_id: str,
    execution_log: list[str],
    changed_files: list[dict[str, str]] | None = None,
    dcos_url: str = "http://localhost:3000",
    api_key: str = "",
    governance_ticket_id: str = "",
    external_action_policy_ref: str = "",
    request_id: str = "",
    require_write: bool = False,
) -> bool:
    if not api_key:
        print("  ! DCOS_API_KEY is required for --report mode. Set env DCOS_API_KEY or pass --api-key.")
        return False

    body = {
        "taskId": task_id,
        "executionLog": execution_log,
        "changedFiles": changed_files or [],
    }
    headers = {
        "Content-Type": "application/json",
        "X-DCOS-API-Key": api_key,
    }
    if governance_ticket_id:
        headers["X-DCOS-P4-Ticket-Id"] = governance_ticket_id
    if external_action_policy_ref:
        headers["X-DCOS-P4-Policy-Ref"] = external_action_policy_ref
    if request_id:
        headers["X-DCOS-Idempotency-Key"] = request_id

    request = urllib.request.Request(
        f"{dcos_url.rstrip('/')}/api/fanbox",
        data=json.dumps(body).encode("utf-8"),
        headers=headers,
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            result = json.loads(response.read())
            if require_write:
                if result.get("dryRun") is True:
                    print("  ! Write-back was not performed: /api/fanbox remains in dry-run mode.")
                    return False
                admission_ref = result.get("externalActionAdmissionRef")
                if not isinstance(admission_ref, str) or not admission_ref.startswith("P4-EAA-"):
                    print("  ! Write-back response is missing External Action Admission provenance.")
                    return False
                print(f"  DCOS write-back accepted through /api/fanbox: admission={admission_ref}")
                return True
            print(f"  DCOS report accepted: {result}")
            return True
    except urllib.error.HTTPError as error:
        print(f"  ! DCOS report failed ({error.code}): {error.read().decode('utf-8', errors='replace')}")
        return False
    except Exception as error:
        print(f"  ! DCOS report failed: {error}")
        return False


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Open a DCOS task in FanBox or the local project folder.")
    parser.add_argument("task_id", help="DCOS task ID, for example Z-DC-019")
    parser.add_argument("--watch", action="store_true", help="Watch project files for local changes.")
    parser.add_argument(
        "--write-back",
        action="store_true",
        help="Request watched changes be written only through /api/fanbox; direct data/tasks.json writes are disabled.",
    )
    parser.add_argument("--report", action="store_true", help="Report launcher results to the DCOS /api/fanbox endpoint.")
    parser.add_argument("--dcos-url", default="http://localhost:3000", help="DCOS base URL.")
    parser.add_argument("--api-key", default=os.environ.get("DCOS_API_KEY", ""), help="DCOS API key.")
    parser.add_argument("--governance-ticket-id", default="", help="P4 governance ticket claim for admitted write-back.")
    parser.add_argument("--external-action-policy-ref", default="", help="Trusted P4 external-action policy reference claim.")
    parser.add_argument("--idempotency-key", default="", help="Optional request id used as admission/idempotency provenance.")
    parser.add_argument("--timeout", type=int, default=60, help="Watch timeout in seconds.")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if args.write_back:
        if not args.watch or not args.report:
            print("! --write-back no longer writes data/tasks.json directly; it requires both --watch and --report.")
            return 2
        if not args.governance_ticket_id or not args.external_action_policy_ref:
            print("! --write-back requires --governance-ticket-id and --external-action-policy-ref claims for P4 admission.")
            return 2

    tasks = load_json(TASKS_PATH)
    projects = load_json(PROJECTS_PATH)

    task = find_by_id(tasks, args.task_id)
    if not task:
        print(f"! Task not found: {args.task_id}")
        return 1

    project = find_by_id(projects, str(task.get("projectId", "")))
    if not project:
        print(f"! Project not found: {task.get('projectId')}")
        return 1

    action = generate_action(task, project)
    print("=" * 64)
    print("DCOS x FanBox launcher")
    print("=" * 64)
    print(f"Task: {task.get('title', '未命名任务')}")
    print(f"Project: {project.get('name', '未命名项目')}")
    print(f"Path: {action['projectPath']}")

    launch_project(action)

    changed_files: list[dict[str, str]] = []
    if args.watch:
        changed_files = watch_files(action["projectPath"], timeout=args.timeout)
        if changed_files and not args.write_back:
            print("  Changes detected. Use --write-back with --report to request an admitted write through /api/fanbox.")

    if args.report:
        execution_log = [
            f"FanBox launcher opened task: {task.get('title', '未命名任务')}",
            f"Project path: {action['projectPath']}",
            f"Time: {time.strftime('%Y-%m-%dT%H:%M:%S')}",
        ]
        if changed_files:
            execution_log.append(f"Changed files: {len(changed_files)}")
        request_id = args.idempotency_key
        if args.write_back and not request_id:
            canonical_changes = json.dumps(changed_files, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
            request_id = f"fanbox-launcher:{args.task_id}:{hashlib.sha256(canonical_changes.encode('utf-8')).hexdigest()[:24]}"
        reported = report_to_dcos(
            args.task_id,
            execution_log,
            changed_files,
            dcos_url=args.dcos_url,
            api_key=args.api_key,
            governance_ticket_id=args.governance_ticket_id if args.write_back else "",
            external_action_policy_ref=args.external_action_policy_ref if args.write_back else "",
            request_id=request_id if args.write_back else args.idempotency_key,
            require_write=args.write_back,
        )
        if not reported:
            return 3

    print("Done.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
