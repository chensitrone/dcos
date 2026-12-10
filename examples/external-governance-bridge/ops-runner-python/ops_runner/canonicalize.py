from __future__ import annotations

import hashlib
import json
from typing import Any

MAX_SAFE_INT = (1 << 53) - 1


class CanonicalizeError(ValueError):
    """Raised when an action payload violates Bridge v1.0-rc1 §5.3 canonicalization rules."""


def _assert_no_lone_surrogate(text: str) -> None:
    for ch in text:
        code = ord(ch)
        if 0xD800 <= code <= 0xDFFF:
            raise CanonicalizeError("Lone UTF-16 surrogate is not allowed in canonical JSON")


def canonicalize_json(value: Any) -> str:
    """
    Deterministically serialize JSON per Bridge v1.0-rc1 §5.3:
    - Safe integers within ±(2^53 - 1) only (rejects floats, NaN, Infinity, unsafe ints)
    - No HTML escaping (< > & verbatim); U+2028/U+2029 emitted as raw UTF-8
    - Lone UTF-16 surrogates rejected (CanonicalizeError -> 400 ERR_INVALID_PAYLOAD)
    - Object keys sorted in ascending UTF-16 code unit order (encode("utf-16-be"))
    """
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        if value < -MAX_SAFE_INT or value > MAX_SAFE_INT:
            raise CanonicalizeError(f"Integer outside ±(2^53 - 1) safe range: {value}")
        return str(value)
    if isinstance(value, float):
        raise CanonicalizeError(f"Only safe integers within ±(2^53 - 1) are allowed (got float {value})")
    if isinstance(value, str):
        _assert_no_lone_surrogate(value)
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ",".join(canonicalize_json(item) for item in value) + "]"
    if isinstance(value, dict):
        for k in value.keys():
            if not isinstance(k, str):
                raise CanonicalizeError(f"Object keys must be strings (got {type(k).__name__})")
            _assert_no_lone_surrogate(k)
        sorted_keys = sorted(value.keys(), key=lambda s: s.encode("utf-16-be"))
        pairs = [f"{json.dumps(k, ensure_ascii=False)}:{canonicalize_json(value[k])}" for k in sorted_keys]
        return "{" + ",".join(pairs) + "}"
    raise CanonicalizeError(f"Unsupported value type in canonicalize_json: {type(value).__name__}")


def sha256_hex(data: bytes | str) -> str:
    if isinstance(data, str):
        _assert_no_lone_surrogate(data)
        raw = data.encode("utf-8")
    else:
        raw = data
    return hashlib.sha256(raw).hexdigest()


def compute_action_digest(action: Any) -> str:
    return f"sha256:{sha256_hex(canonicalize_json(action))}"
