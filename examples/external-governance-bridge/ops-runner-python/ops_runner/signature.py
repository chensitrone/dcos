from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import time
from dataclasses import dataclass
from typing import Mapping

from .canonicalize import sha256_hex

HEADER_KEY_ID = "x-dcos-key-id"
HEADER_TIMESTAMP = "x-dcos-timestamp"
HEADER_NONCE = "x-dcos-nonce"
HEADER_SIGNATURE = "x-dcos-signature"
HEADER_ADMIN_TOKEN = "x-dcos-admin-token"
HEADER_ACTOR_ROLE = "x-dcos-actor-role"
HEADER_ACTOR_ID = "x-dcos-actor-id"

# Printable ASCII U+0021-U+007E (no whitespace), length >= 16
PRINTABLE_ASCII_NONCE_RE = re.compile(r"^[\x21-\x7e]{16,}$")


@dataclass(frozen=True)
class KeyEntry:
    key_id: str
    secret: str
    status: str  # "active" | "retiring" | "revoked"


class KeyRing:
    def __init__(self, initial_keys: list[KeyEntry]) -> None:
        self._keys: dict[str, KeyEntry] = {k.key_id: k for k in initial_keys}

    def get_active_key(self) -> KeyEntry:
        for entry in self._keys.values():
            if entry.status == "active":
                return entry
        raise ValueError("KeyRing has no active signing key")

    def get_verifiable_key(self, key_id: str) -> KeyEntry | None:
        entry = self._keys.get(key_id)
        if entry is None:
            return None
        if entry.status in ("active", "retiring"):
            return entry
        return None

    def rotate(self, new_key_id: str, new_secret: str) -> None:
        for kid, entry in list(self._keys.items()):
            if entry.status == "active":
                self._keys[kid] = KeyEntry(key_id=entry.key_id, secret=entry.secret, status="retiring")
        self._keys[new_key_id] = KeyEntry(key_id=new_key_id, secret=new_secret, status="active")

    def revoke(self, key_id: str) -> None:
        existing = self._keys.get(key_id)
        if existing is not None:
            self._keys[key_id] = KeyEntry(key_id=existing.key_id, secret=existing.secret, status="revoked")


def build_canonical_signing_string(
    method: str,
    path_with_query: str,
    key_id: str,
    timestamp: str,
    nonce: str,
    raw_body: bytes | str,
) -> str:
    body_hash = sha256_hex(raw_body)
    return "\n".join([
        method.upper(),
        path_with_query,
        key_id,
        timestamp,
        nonce,
        body_hash,
    ])


def compute_hmac_hex(secret: str, canonical_string: str) -> str:
    return hmac.new(
        secret.encode("utf-8"),
        canonical_string.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


def sign_request(
    key_ring: KeyRing,
    method: str,
    path_with_query: str,
    raw_body: bytes | str,
    *,
    timestamp_ms: int | None = None,
    nonce: str | None = None,
    key_id: str | None = None,
) -> dict[str, str]:
    key = key_ring.get_verifiable_key(key_id) if key_id else key_ring.get_active_key()
    if key is None:
        raise ValueError(f"Signing key not available: {key_id or '<active>'}")
    ts = str(timestamp_ms if timestamp_ms is not None else int(time.time() * 1000))
    req_nonce = nonce if nonce is not None else secrets.token_hex(16)
    canonical = build_canonical_signing_string(
        method=method,
        path_with_query=path_with_query,
        key_id=key.key_id,
        timestamp=ts,
        nonce=req_nonce,
        raw_body=raw_body,
    )
    signature = compute_hmac_hex(key.secret, canonical)
    return {
        HEADER_KEY_ID: key.key_id,
        HEADER_TIMESTAMP: ts,
        HEADER_NONCE: req_nonce,
        HEADER_SIGNATURE: signature,
    }


def _read_header(headers: Mapping[str, str], name: str) -> str | None:
    target = name.lower()
    for k, v in headers.items():
        if k.lower() == target:
            return v
    return None


@dataclass(frozen=True)
class SignatureCheckResult:
    ok: bool
    key_id: str | None = None
    timestamp_ms: int | None = None
    nonce: str | None = None
    status_code: int = 200
    error_code: str | None = None
    message: str | None = None


def verify_request_signature(
    key_ring: KeyRing,
    method: str,
    path_with_query: str,
    raw_body: bytes | str,
    headers: Mapping[str, str],
    *,
    now_ms: int | None = None,
    max_clock_skew_ms: int = 300_000,
) -> SignatureCheckResult:
    key_id = _read_header(headers, HEADER_KEY_ID)
    ts_raw = _read_header(headers, HEADER_TIMESTAMP)
    nonce = _read_header(headers, HEADER_NONCE)
    sig = _read_header(headers, HEADER_SIGNATURE)

    # 1. Auth header presence
    if not key_id or not ts_raw or not nonce or not sig:
        return SignatureCheckResult(
            ok=False,
            status_code=401,
            error_code="ERR_INVALID_SIGNATURE",
            message="Missing required DCOS authentication headers",
        )

    # 2. Nonce format: printable ASCII U+0021-U+007E, length >= 16 (before key_id / timestamp / HMAC)
    if not PRINTABLE_ASCII_NONCE_RE.match(nonce):
        return SignatureCheckResult(
            ok=False,
            status_code=401,
            error_code="ERR_INVALID_SIGNATURE",
            message="X-DCOS-Nonce must be printable ASCII (U+0021-U+007E) with length >= 16",
        )

    # 3. key_id lookup
    key = key_ring.get_verifiable_key(key_id)
    if key is None:
        return SignatureCheckResult(
            ok=False,
            status_code=401,
            error_code="ERR_INVALID_SIGNATURE",
            message=f"Unknown or revoked key_id: {key_id}",
        )

    # 4. Timestamp window
    try:
        ts_ms = int(ts_raw)
    except ValueError:
        return SignatureCheckResult(
            ok=False,
            status_code=401,
            error_code="ERR_TIMESTAMP_SKEW",
            message="Invalid X-DCOS-Timestamp header",
        )

    current_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    if abs(current_ms - ts_ms) > max_clock_skew_ms:
        return SignatureCheckResult(
            ok=False,
            status_code=401,
            error_code="ERR_TIMESTAMP_SKEW",
            message=f"Timestamp outside allowed skew window ({max_clock_skew_ms}ms)",
        )

    canonical = build_canonical_signing_string(
        method=method,
        path_with_query=path_with_query,
        key_id=key_id,
        timestamp=ts_raw,
        nonce=nonce,
        raw_body=raw_body,
    )
    expected = compute_hmac_hex(key.secret, canonical)
    if not hmac.compare_digest(sig.lower(), expected.lower()):
        return SignatureCheckResult(
            ok=False,
            status_code=401,
            error_code="ERR_INVALID_SIGNATURE",
            message="HMAC signature verification failed",
        )

    return SignatureCheckResult(ok=True, key_id=key_id, timestamp_ms=ts_ms, nonce=nonce)
