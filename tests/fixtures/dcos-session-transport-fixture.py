"""Deterministic offline peer. NOT ACP, Codex, a model, or an AgentDock session.

Only fixture-local files are written in swap-window tests. No network/auth code.
"""
import hashlib
import json
import os
from pathlib import Path
import sys
import time

scenario = sys.argv[1]
native = None
for line in sys.stdin.buffer:
    request = json.loads(line)
    method = request["method"]
    params = request["params"]
    if method == "initialize":
        result = {"peerKind": "dcos-offline-fixture-v1"}
    elif method == "session/new":
        if scenario == "exit-create":
            os._exit(7)
        suffix = hashlib.sha256(params["cwd"].encode()).hexdigest()[:24]
        native = "fixture-native-" + suffix
        result = {"agentDockSessionId": "fixture-ad-" + suffix, "nativeSessionId": native}
    elif method == "turn/start":
        if scenario == "exit-turn":
            os._exit(7)
        if scenario == "hang":
            time.sleep(60)
        result = {"threadId": "fixture-native-foreign" if scenario == "foreign-thread" else native,
                  "permissions": params["permissions"], "cwd": params["cwd"], "fixtureOnly": True}
        if scenario == "swap-window":
            Path("started").write_text("ACTIVE", encoding="utf-8")
            deadline = time.monotonic() + 5
            while not Path("release").exists() and time.monotonic() < deadline:
                time.sleep(0.01)
            if not Path("release").exists():
                os._exit(8)
            Path("peer-write").write_text("ORIGINAL_ONLY", encoding="utf-8")
            result["identity"] = Path("identity").read_text(encoding="utf-8")
    else:
        os._exit(9)
    response_id = request["id"] + 1 if scenario == "wrong-id" and method == "turn/start" else request["id"]
    print(json.dumps({"jsonrpc": "2.0", "id": response_id, "result": result}), flush=True)
