from __future__ import annotations

import hashlib
import json
from typing import Any


def canonicalize_json(value: Any) -> str:
    """Deterministically serialize JSON with recursively sorted keys and no whitespace."""
    return json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )


def sha256_hex(data: bytes | str) -> str:
    raw = data.encode("utf-8") if isinstance(data, str) else data
    return hashlib.sha256(raw).hexdigest()


def compute_action_digest(action: Any) -> str:
    return f"sha256:{sha256_hex(canonicalize_json(action))}"
