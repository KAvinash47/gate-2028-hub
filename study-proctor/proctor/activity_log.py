"""Thread-safe ring-buffer activity logger with ANSI console output.

Strictly zero image/base64/token leakage. Optional text-only snapshots are
persisted exclusively via DraftStore inside gitignored study-proctor/runtime/.
"""

from __future__ import annotations

import collections
import os
import re
import sys
import threading
import time
import uuid
from typing import Any

MAX_LOG_ENTRIES = 250
MAX_MESSAGE_LEN = 240

VALID_LEVELS = frozenset({"info", "warn", "ok", "ai", "cam"})
VALID_TAGS = frozenset({
    "SYS",
    "WIN",
    "SHOT",
    "LLM",
    "CAM",
    "STRIKE",
    "ALLOW",
    "PHASE",
    "REPORT",
    "VRAM",
})

_ANSI_OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
_ANSI_ESC_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]")
_BIDI_RTL_RE = re.compile(r"[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]+")
_WS_RE = re.compile(r"\s+")
_DATA_URI_RE = re.compile(r"data:image/[^;\s]+;base64,\S+", re.IGNORECASE)
_AUTH_HEADER_RE = re.compile(r"(?i)\b(authorization)(\s*[:=]\s*)(bearer|basic|digest)\s+[^\r\n]+")
_COOKIE_HEADER_RE = re.compile(r"(?i)\b((?:set-)?cookie)(\s*[:=]\s*)[^\r\n;]+")
_SECRET_KV_RE = re.compile(
    r"(?i)\b(authorization|bearer|x-sync-key|x-api-key|x-auth-token|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|token)\b"
    r"(\s*[:=]\s*|\s+)([^\s,;\"']{6,})"
)
_OAUTH_CODE_PARAM_RE = re.compile(r"(?i)(?<=[?&])(code=)[^&\s]{8,}")
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")
_BEARER_RE = re.compile(r"(?i)\b(Bearer|Basic|Digest)\s+[A-Za-z0-9._~+/=-]{8,}")
_API_PREFIX_RE = re.compile(
    r"(?:\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{10,}|ya29\.[A-Za-z0-9._-]+|gh[po]_[A-Za-z0-9]{16,}|GOCSPX-[A-Za-z0-9_-]{12,})|(?<![A-Za-z0-9/])4/[A-Za-z0-9_-]{12,})"
)
_BASE64_BLOB_RE = re.compile(r"(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9+/_-])")

_ANSI_RESET = "\x1b[0m"
_ANSI_DIM = "\x1b[90m"
_LEVEL_COLOR = {
    "info": "\x1b[37m",
    "warn": "\x1b[93m",
    "ok": "\x1b[92m",
    "ai": "\x1b[96m",
    "cam": "\x1b[95m",
}
_TAG_COLOR = {
    "SYS": "\x1b[94m",
    "WIN": "\x1b[37m",
    "SHOT": "\x1b[96m",
    "LLM": "\x1b[96m",
    "CAM": "\x1b[95m",
    "STRIKE": "\x1b[91m",
    "ALLOW": "\x1b[92m",
    "PHASE": "\x1b[93m",
    "REPORT": "\x1b[96m",
    "VRAM": "\x1b[92m",
}

_VT_ENABLED = False


def enable_windows_vt() -> bool:
    """Enable ANSI Virtual Terminal processing on Windows stdout cleanly (no-op elsewhere)."""
    global _VT_ENABLED
    if os.name != "nt":
        _VT_ENABLED = True
        return True
    if sys.stdout is None:
        return False
    try:
        if not sys.stdout.isatty():
            return False
    except Exception:
        return False
    try:
        import ctypes

        kernel32 = ctypes.windll.kernel32
        handle = kernel32.GetStdHandle(-11)  # STD_OUTPUT_HANDLE
        if not handle or handle == -1:
            return False
        mode = ctypes.c_uint32()
        if not kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
            return False
        enable_vt = 0x0004  # ENABLE_VIRTUAL_TERMINAL_PROCESSING
        if (mode.value & enable_vt) == 0:
            if not kernel32.SetConsoleMode(handle, mode.value | enable_vt):
                return False
        _VT_ENABLED = True
        return True
    except Exception:
        return False


def set_console_title(title: str) -> None:
    """Set Windows terminal title safely when attached to a console."""
    if os.name != "nt":
        return
    clean = sanitize_log_message(title, max_len=120)
    if not clean:
        return
    try:
        import ctypes

        ctypes.windll.kernel32.SetConsoleTitleW(clean)
    except Exception:
        pass


def sanitize_log_message(raw: Any, max_len: int = MAX_MESSAGE_LEN) -> str:
    """Strip control chars/newlines, redact base64/tokens/secrets, and clamp length."""
    if raw is None:
        return ""
    s = str(raw)
    s = _ANSI_OSC_RE.sub("", s)
    s = _ANSI_ESC_RE.sub("", s)
    s = _BIDI_RTL_RE.sub("", s)
    s = _DATA_URI_RE.sub("[image redacted]", s)
    s = _CTRL_RE.sub(" ", s)
    s = _COOKIE_HEADER_RE.sub(lambda m: f"{m.group(1)}{m.group(2)}[redacted]", s)
    s = _AUTH_HEADER_RE.sub(lambda m: f"{m.group(1)}{m.group(2)}{m.group(3)} [redacted]", s)
    s = _BEARER_RE.sub(lambda m: f"{m.group(1)} [redacted]", s)
    s = _OAUTH_CODE_PARAM_RE.sub(lambda m: f"{m.group(1)}[redacted]", s)
    s = _SECRET_KV_RE.sub(lambda m: f"{m.group(1)}{m.group(2)}[redacted]", s)
    s = _JWT_RE.sub("[redacted]", s)
    s = _API_PREFIX_RE.sub("[redacted]", s)
    s = _BASE64_BLOB_RE.sub("[redacted]", s)
    s = _WS_RE.sub(" ", s).strip()
    if len(s) > max_len:
        s = s[: max(1, max_len - 1)].rstrip() + "…"
    return s


def _stdout_supports_color() -> bool:
    if os.environ.get("NO_COLOR"):
        return False
    stream = sys.stdout
    if stream is None:
        return False
    try:
        if not stream.isatty():
            return False
    except Exception:
        return False
    if os.name == "nt":
        return _VT_ENABLED or bool(os.environ.get("WT_SESSION"))
    return True


def format_terminal_line(entry: dict[str, Any], color: bool = False) -> str:
    """Format one activity log entry for human-readable terminal display."""
    ts = str(entry.get("ts", ""))
    tag = str(entry.get("tag", "SYS"))
    level = str(entry.get("level", "info"))
    msg = str(entry.get("message", ""))
    tag_field = f"[{tag}]".ljust(8)
    if not color:
        return f"[{ts}] {tag_field} {msg}"
    tag_col = _TAG_COLOR.get(tag, _LEVEL_COLOR.get(level, ""))
    msg_col = "\x1b[91m" if tag == "STRIKE" else (_LEVEL_COLOR.get(level, ""))
    return f"{_ANSI_DIM}[{ts}]{_ANSI_RESET} {tag_col}{tag_field}{_ANSI_RESET} {msg_col}{msg}{_ANSI_RESET}"


class ActivityLog:
    """Bounded thread-safe RAM ring buffer with monotonic seq IDs."""

    def __init__(self, max_entries: int = MAX_LOG_ENTRIES, emit_stdout: bool = True) -> None:
        self._max_entries = max(1, int(max_entries))
        self._emit_stdout = bool(emit_stdout)
        self._lock = threading.Lock()
        self.boot_id = uuid.uuid4().hex[:12]
        self._seq = 0
        self._session_id = ""
        self._entries: collections.deque[dict[str, Any]] = collections.deque(maxlen=self._max_entries)

    def set_session_id(self, session_id: str) -> None:
        clean = str(session_id or "").strip()[:64]
        with self._lock:
            self._session_id = clean

    def get_session_id(self) -> str:
        with self._lock:
            return self._session_id

    def emit(self, tag: str, message: str, level: str = "info") -> dict[str, Any]:
        norm_tag = str(tag or "SYS").strip().upper()
        if norm_tag not in VALID_TAGS:
            norm_tag = "SYS"
        norm_level = str(level or "info").strip().lower()
        if norm_level not in VALID_LEVELS:
            norm_level = "info"
        clean_msg = sanitize_log_message(message, MAX_MESSAGE_LEN)
        ts_str = time.strftime("%H:%M:%S")

        with self._lock:
            self._seq += 1
            entry: dict[str, Any] = {
                "seq": self._seq,
                "ts": ts_str,
                "level": norm_level,
                "tag": norm_tag,
                "message": clean_msg,
            }
            self._entries.append(entry)

        if self._emit_stdout:
            self._write_stdout(entry)
        return dict(entry)

    @staticmethod
    def _write_stdout(entry: dict[str, Any]) -> None:
        stream = sys.stdout
        if stream is None:
            return
        try:
            line = format_terminal_line(entry, color=_stdout_supports_color())
            try:
                stream.write(line + "\n")
                stream.flush()
            except UnicodeEncodeError:
                enc = getattr(stream, "encoding", None) or "ascii"
                safe = line.encode(enc, errors="replace").decode(enc, errors="replace")
                stream.write(safe + "\n")
                stream.flush()
        except Exception:
            pass

    def get_since(self, since_seq: int = 0) -> tuple[int, list[dict[str, Any]]]:
        try:
            floor = max(0, int(since_seq))
        except (TypeError, ValueError):
            floor = 0
        with self._lock:
            items = [dict(e) for e in self._entries if e["seq"] > floor]
            return self._seq, items

    def get_latest_seq(self) -> int:
        with self._lock:
            return self._seq

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()

    def clear_all(self) -> int:
        """Clear all buffered entries while preserving monotonic seq IDs."""
        with self._lock:
            self._entries.clear()
            return self._seq

    def snapshot_entries(
        self,
        max_entries: int = MAX_LOG_ENTRIES,
        session_id: str | None = None,
        now_ms: int | None = None,
    ) -> dict[str, Any]:
        cap = max(1, min(MAX_LOG_ENTRIES, int(max_entries)))
        with self._lock:
            items = [dict(e) for e in list(self._entries)[-cap:]]
            sid = self._session_id if session_id is None else str(session_id or "").strip()[:64]
            max_seq = self._seq
            boot_id = self.boot_id
        return {
            "v": 1,
            "sessionId": sid,
            "bootId": boot_id,
            "savedAtMs": int(now_ms if now_ms is not None else time.time() * 1000),
            "maxSeq": max_seq,
            "entries": items,
        }

    def rehydrate_from_snapshot(
        self,
        snap: dict[str, Any] | None,
        session_id: str = "",
    ) -> bool:
        """Restore matching session's prior log entries into the fresh ring buffer."""
        if not isinstance(snap, dict):
            return False
        raw_entries = snap.get("entries")
        if not isinstance(raw_entries, list) or not raw_entries:
            return False
        target_sid = str(session_id or "").strip()[:64]
        snap_sid = str(snap.get("sessionId", "") or "").strip()[:64]
        if target_sid and snap_sid != target_sid:
            return False

        restored: list[dict[str, Any]] = []
        for raw in raw_entries[-self._max_entries:]:
            if not isinstance(raw, dict):
                continue
            tag = str(raw.get("tag", "SYS") or "SYS").strip().upper()
            if tag not in VALID_TAGS:
                tag = "SYS"
            level = str(raw.get("level", "info") or "info").strip().lower()
            if level not in VALID_LEVELS:
                level = "info"
            ts_str = str(raw.get("ts", "") or "").strip()[:12] or time.strftime("%H:%M:%S")
            msg = sanitize_log_message(raw.get("message", ""), MAX_MESSAGE_LEN)
            restored.append({"ts": ts_str, "level": level, "tag": tag, "message": msg})

        if not restored:
            return False

        with self._lock:
            self._entries.clear()
            for r in restored:
                self._seq += 1
                self._entries.append({
                    "seq": self._seq,
                    "ts": r["ts"],
                    "level": r["level"],
                    "tag": r["tag"],
                    "message": r["message"],
                })
            if target_sid:
                self._session_id = target_sid
            elif snap_sid:
                self._session_id = snap_sid
            self._seq += 1
            resume_entry = {
                "seq": self._seq,
                "ts": time.strftime("%H:%M:%S"),
                "level": "ok",
                "tag": "SYS",
                "message": "── Resumed session (daemon relaunched) ──",
            }
            self._entries.append(resume_entry)

        if self._emit_stdout:
            self._write_stdout(resume_entry)
        return True


ACTIVITY_LOG = ActivityLog()


def log_event(tag: str, message: str, level: str = "info") -> dict[str, Any]:
    return ACTIVITY_LOG.emit(tag, message, level=level)
