"""Atomic, capped, text-only persistence for Study Proctor drafts & last session logs.

Strictly zero images, zero base64 blobs, zero secrets/tokens.
All writes use atomic mkstemp + fsync + chmod(0600) + os.replace with symlink refusal.
"""

from __future__ import annotations

import json
import math
import os
import re
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Callable

from .activity_log import VALID_LEVELS, VALID_TAGS, sanitize_log_message
from .config import FORBIDDEN_KEYS
from .timeline import SAFE_ID_RE, VALID_PHASES, VALID_PHASE_SET, _clean_plain

MAX_DRAFT_BYTES = 8192
MAX_LAST_LOG_BYTES = 65536
MAX_LOG_ENTRIES = 250
DRAFT_TTL_MS = 86_400_000  # 24 hours
MAX_FUTURE_SKEW_MS = 300_000  # 5 minutes future clock-skew tolerance
MAX_PHASE_SEC = 57600
MAX_DRAFT_TITLES = 14
MAX_DRAFT_TITLE_LEN = 100
MAX_DRAFT_TOPICS = 16
MAX_DRAFT_BLOCKS = 12
MAX_SUBJECT_ENTRIES = 20

ACTIVE_DRAFT_FILENAME = "active_session.json"
LAST_LOG_FILENAME = "last_log.json"

_VALID_DRAFT_STATES = frozenset({"idle", "monitoring", "paused", "paused_absent", "paused_strikes"})
_DATA_URI_RE = re.compile(r"data:image/", re.IGNORECASE)
_BOOT_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,32}$")
_TS_STR_RE = re.compile(r"^[0-9:]{1,12}$")


def default_runtime_dir() -> Path:
    env_dir = os.environ.get("PROCTOR_RUNTIME_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    return Path(__file__).resolve().parent.parent / "runtime"


def _reject_non_finite(token: str) -> Any:
    raise ValueError(f"Non-finite JSON constant rejected: {token}")


def _check_forbidden_deep(obj: Any, depth: int = 0, reject_data_uri: bool = True) -> None:
    if depth > 12:
        raise ValueError("JSON nesting too deep")
    if isinstance(obj, dict):
        for k, v in obj.items():
            if not isinstance(k, str) or k in FORBIDDEN_KEYS:
                raise ValueError("Forbidden JSON key")
            _check_forbidden_deep(v, depth + 1, reject_data_uri=reject_data_uri)
    elif isinstance(obj, list):
        if len(obj) > 300:
            raise ValueError("JSON array too large")
        for item in obj:
            _check_forbidden_deep(item, depth + 1, reject_data_uri=reject_data_uri)
    elif isinstance(obj, str):
        if reject_data_uri and _DATA_URI_RE.search(obj):
            raise ValueError("Data URI rejected")


def _safe_finite_float(val: Any, lo: float = 0.0, hi: float = float(MAX_PHASE_SEC)) -> float:
    if val is None or isinstance(val, bool):
        return 0.0
    try:
        n = float(val)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(n):
        return 0.0
    return max(lo, min(hi, n))


def _safe_finite_int(val: Any, lo: int = 0, hi: int = MAX_PHASE_SEC) -> int:
    return int(round(_safe_finite_float(val, float(lo), float(hi))))


def _scrub_text(val: Any, max_len: int) -> str:
    if not isinstance(val, str):
        return ""
    if _DATA_URI_RE.search(val):
        return ""
    return sanitize_log_message(_clean_plain(val, max_len * 2), max_len=max_len)


def validate_draft_payload(raw: Any, now_ms: int | None = None) -> dict[str, Any] | None:
    """Validate, scrub, and byte-cap a draft session dictionary. Returns None if invalid/expired."""
    if not isinstance(raw, dict):
        return None
    try:
        _check_forbidden_deep(raw)
    except ValueError:
        return None

    sid = str(raw.get("sessionId", "") or "").strip()
    if not sid or not SAFE_ID_RE.match(sid) or sid in FORBIDDEN_KEYS:
        return None

    cur_ms = int(now_ms if now_ms is not None else time.time() * 1000)
    saved_ms = _safe_finite_int(raw.get("savedAtMs"), lo=0, hi=9_999_999_999_999)
    if saved_ms <= 0 or (cur_ms - saved_ms) > DRAFT_TTL_MS or saved_ms > (cur_ms + MAX_FUTURE_SKEW_MS):
        return None

    raw_state = str(raw.get("state", "paused") or "paused").strip().lower()
    state = raw_state if raw_state in _VALID_DRAFT_STATES else "paused"

    phase_totals: dict[str, int] = {p: 0 for p in VALID_PHASES}
    raw_totals = raw.get("phaseTotalsSec")
    if isinstance(raw_totals, dict):
        for p in VALID_PHASES:
            phase_totals[p] = _safe_finite_int(raw_totals.get(p), lo=0, hi=MAX_PHASE_SEC)

    timeline: list[dict[str, Any]] = []
    raw_tl = raw.get("timeline")
    if isinstance(raw_tl, list):
        for blk in raw_tl[:MAX_DRAFT_BLOCKS]:
            if not isinstance(blk, dict):
                continue
            p = str(blk.get("p", "other") or "other")
            if p not in VALID_PHASE_SET:
                p = "other"
            s = _safe_finite_int(blk.get("s"), lo=0, hi=MAX_PHASE_SEC)
            if s <= 0:
                continue
            item: dict[str, Any] = {"p": p, "s": s}
            t = _scrub_text(blk.get("t", ""), 40)
            if t:
                item["t"] = t
            timeline.append(item)

    topics: list[str] = []
    seen_topics: set[str] = set()
    raw_topics = raw.get("observedTopics")
    if isinstance(raw_topics, list):
        for t in raw_topics[:MAX_DRAFT_TOPICS * 2]:
            ct = _scrub_text(t, 40)
            if ct and ct.lower() not in seen_topics:
                seen_topics.add(ct.lower())
                topics.append(ct)
                if len(topics) >= MAX_DRAFT_TOPICS:
                    break

    titles: list[str] = []
    seen_titles: set[str] = set()
    raw_titles = raw.get("observedTitles")
    if isinstance(raw_titles, list):
        for t in raw_titles[:MAX_DRAFT_TITLES * 2]:
            ct = _scrub_text(t, MAX_DRAFT_TITLE_LEN)
            if ct and ct.lower() not in seen_titles:
                seen_titles.add(ct.lower())
                titles.append(ct)
                if len(titles) >= MAX_DRAFT_TITLES:
                    break

    sub_scores: dict[str, float] = {}
    raw_scores = raw.get("subjectScores")
    if isinstance(raw_scores, dict):
        for k, v in list(raw_scores.items())[:MAX_SUBJECT_ENTRIES]:
            ck = _scrub_text(k, 64)
            fv = _safe_finite_float(v, lo=0.0, hi=1_000_000.0)
            if ck and fv > 0:
                sub_scores[ck] = round(fv, 3)

    sub_raw_sec: dict[str, float] = {}
    raw_sub_sec = raw.get("subjectRawSec")
    if isinstance(raw_sub_sec, dict):
        for k, v in list(raw_sub_sec.items())[:MAX_SUBJECT_ENTRIES]:
            ck = _scrub_text(k, 64)
            fv = _safe_finite_float(v, lo=0.0, hi=float(MAX_PHASE_SEC))
            if ck and fv > 0:
                sub_raw_sec[ck] = round(fv, 2)

    sub_reason: dict[str, str] = {}
    raw_reason = raw.get("subjectLastReason")
    if isinstance(raw_reason, dict):
        for k, v in list(raw_reason.items())[:MAX_SUBJECT_ENTRIES]:
            ck = _scrub_text(k, 64)
            cv = _scrub_text(v, 80)
            if ck and cv:
                sub_reason[ck] = cv

    det_sub: dict[str, Any] | None = None
    raw_det = raw.get("detectedSubject")
    if isinstance(raw_det, dict):
        ds_name = _scrub_text(raw_det.get("subject", ""), 64)
        if ds_name:
            det_sub = {
                "subject": ds_name,
                "confidence": round(_safe_finite_float(raw_det.get("confidence"), 0.0, 1.0), 2),
                "switched": bool(raw_det.get("switched", False)),
                "reason": _scrub_text(raw_det.get("reason", ""), 120),
            }

    draft: dict[str, Any] = {
        "v": 1,
        "sessionId": sid,
        "savedAtMs": saved_ms,
        "state": state,
        "loggedSubject": _scrub_text(raw.get("loggedSubject", ""), 64),
        "chapter": _scrub_text(raw.get("chapter", ""), 120),
        "notebookMode": bool(raw.get("notebookMode", False)),
        "activeSec": _safe_finite_int(raw.get("activeSec"), 0, MAX_PHASE_SEC),
        "pausedSec": _safe_finite_int(raw.get("pausedSec"), 0, MAX_PHASE_SEC),
        "distractedSec": _safe_finite_int(raw.get("distractedSec"), 0, MAX_PHASE_SEC),
        "longestStreakSec": _safe_finite_int(raw.get("longestStreakSec"), 0, MAX_PHASE_SEC),
        "driftSustainedSec": _safe_finite_int(raw.get("driftSustainedSec"), 0, MAX_PHASE_SEC),
        "revisionFirst": bool(raw.get("revisionFirst", False)),
        "currentPhase": str(raw.get("currentPhase", "other")) if str(raw.get("currentPhase", "other")) in VALID_PHASE_SET else "other",
        "phaseTotalsSec": phase_totals,
        "timeline": timeline,
        "observedTopics": topics,
        "observedTitles": titles,
        "subjectScores": sub_scores,
        "subjectRawSec": sub_raw_sec,
        "subjectLastReason": sub_reason,
        "detectedSubject": det_sub,
    }

    return _fit_draft_budget(draft)


def _fit_draft_budget(draft: dict[str, Any], max_bytes: int = MAX_DRAFT_BYTES) -> dict[str, Any] | None:
    def _size(obj: dict[str, Any]) -> int:
        return len(json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))

    if _size(draft) <= max_bytes:
        return draft
    # Progressive compaction: drop optional metadata before rejecting
    draft["observedTitles"] = []
    if _size(draft) <= max_bytes:
        return draft
    draft["subjectLastReason"] = {}
    if _size(draft) <= max_bytes:
        return draft
    draft["observedTopics"] = draft["observedTopics"][:8]
    if _size(draft) <= max_bytes:
        return draft
    draft["timeline"] = draft["timeline"][:8]
    if _size(draft) <= max_bytes:
        return draft
    return None


def validate_log_snapshot(raw: Any, now_ms: int | None = None) -> dict[str, Any] | None:
    """Validate, scrub, and byte-cap a last_log snapshot dictionary."""
    if not isinstance(raw, dict):
        return None
    try:
        # Allow message scrubbing via sanitize_log_message() so one odd title doesn't wipe the log
        _check_forbidden_deep(raw, reject_data_uri=False)
    except ValueError:
        return None

    cur_ms = int(now_ms if now_ms is not None else time.time() * 1000)
    saved_ms = _safe_finite_int(raw.get("savedAtMs"), lo=0, hi=9_999_999_999_999)
    if saved_ms <= 0 or (cur_ms - saved_ms) > DRAFT_TTL_MS or saved_ms > (cur_ms + MAX_FUTURE_SKEW_MS):
        return None

    sid = str(raw.get("sessionId", "") or "").strip()
    if sid and (not SAFE_ID_RE.match(sid) or sid in FORBIDDEN_KEYS):
        sid = ""

    boot_id = str(raw.get("bootId", "") or "").strip()
    if boot_id and not _BOOT_ID_RE.match(boot_id):
        boot_id = ""

    raw_entries = raw.get("entries")
    if not isinstance(raw_entries, list):
        return None

    entries: list[dict[str, Any]] = []
    max_seq = _safe_finite_int(raw.get("maxSeq"), 0, 10_000_000)
    for item in raw_entries[-MAX_LOG_ENTRIES:]:
        if not isinstance(item, dict):
            continue
        seq = _safe_finite_int(item.get("seq"), 0, 10_000_000)
        ts = str(item.get("ts", "") or "").strip()
        if not _TS_STR_RE.match(ts):
            ts = ""
        lvl = str(item.get("level", "info") or "info").strip().lower()
        if lvl not in VALID_LEVELS:
            lvl = "info"
        tag = str(item.get("tag", "SYS") or "SYS").strip().upper()
        if tag not in VALID_TAGS:
            tag = "SYS"
        msg = sanitize_log_message(item.get("message", ""), max_len=240)
        entries.append({"seq": seq, "ts": ts, "level": lvl, "tag": tag, "message": msg})
        if seq > max_seq:
            max_seq = seq

    snap: dict[str, Any] = {
        "v": 1,
        "sessionId": sid,
        "bootId": boot_id,
        "savedAtMs": saved_ms,
        "maxSeq": max_seq,
        "entries": entries,
    }

    while snap["entries"]:
        enc_len = len(json.dumps(snap, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
        if enc_len <= MAX_LAST_LOG_BYTES:
            return snap
        drop = max(1, len(snap["entries"]) // 8)
        snap["entries"] = snap["entries"][drop:]

    enc_len = len(json.dumps(snap, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
    return snap if enc_len <= MAX_LAST_LOG_BYTES else None


class DraftStore:
    """Thread-safe atomic JSON store for active_session.json & last_log.json."""

    def __init__(
        self,
        runtime_dir: Path | str | None = None,
        now_ms_fn: Callable[[], int] | None = None,
    ) -> None:
        self._dir = Path(runtime_dir) if runtime_dir is not None else default_runtime_dir()
        self._now_ms = now_ms_fn or (lambda: int(time.time() * 1000))
        self._io_lock = threading.Lock()

    @property
    def runtime_dir(self) -> Path:
        return self._dir

    @property
    def active_draft_path(self) -> Path:
        return self._dir / ACTIVE_DRAFT_FILENAME

    @property
    def last_log_path(self) -> Path:
        return self._dir / LAST_LOG_FILENAME

    @staticmethod
    def _is_link_or_junction(path: Path) -> bool:
        if path.is_symlink():
            return True
        isjunction = getattr(os.path, "isjunction", None)
        if callable(isjunction) and isjunction(path):
            return True
        return False

    @classmethod
    def _is_symlink_or_unsafe(cls, path: Path) -> bool:
        try:
            if cls._is_link_or_junction(path):
                return True
            if path.exists() and not path.is_file():
                return True
        except OSError:
            return True
        return False

    def _safe_unlink(self, path: Path) -> None:
        try:
            if self._is_link_or_junction(path) or path.exists():
                path.unlink()
        except OSError:
            pass

    def _atomic_write_json(self, target: Path, payload: dict[str, Any], max_bytes: int) -> bool:
        if self._is_link_or_junction(self._dir):
            return False
        if self._is_symlink_or_unsafe(target):
            return False
        encoded = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        if len(encoded) > max_bytes:
            return False
        try:
            self._dir.mkdir(parents=True, exist_ok=True)
            if self._is_link_or_junction(self._dir):
                return False
            fd, tmp_name = tempfile.mkstemp(prefix=".draft_", suffix=".tmp", dir=str(self._dir))
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(encoded)
                    f.flush()
                    os.fsync(f.fileno())
                try:
                    os.chmod(tmp_name, 0o600)
                except OSError:
                    pass
                os.replace(tmp_name, target)
            except Exception:
                try:
                    os.unlink(tmp_name)
                except OSError:
                    pass
                return False
            return True
        except OSError:
            return False

    def _safe_read_json(self, target: Path, max_bytes: int) -> dict[str, Any] | None:
        if self._is_link_or_junction(self._dir) or self._is_symlink_or_unsafe(target):
            return None
        try:
            if not target.exists():
                return None
            st = target.lstat()
            if st.st_size <= 0 or st.st_size > max_bytes + 4096:
                self._safe_unlink(target)
                return None
            raw_bytes = target.read_bytes()
            if len(raw_bytes) > max_bytes + 4096:
                self._safe_unlink(target)
                return None
            parsed = json.loads(raw_bytes.decode("utf-8"), parse_constant=_reject_non_finite)
            if not isinstance(parsed, dict):
                self._safe_unlink(target)
                return None
            return parsed
        except Exception:
            self._safe_unlink(target)
            return None

    def save_active_draft(self, draft: dict[str, Any]) -> dict[str, Any] | None:
        clean = validate_draft_payload(draft, now_ms=self._now_ms())
        if clean is None:
            return None
        with self._io_lock:
            ok = self._atomic_write_json(self.active_draft_path, clean, MAX_DRAFT_BYTES)
        return clean if ok else None

    def load_active_draft(self, session_id: str | None = None) -> dict[str, Any] | None:
        with self._io_lock:
            raw = self._safe_read_json(self.active_draft_path, MAX_DRAFT_BYTES)
            if raw is None:
                return None
            clean = validate_draft_payload(raw, now_ms=self._now_ms())
            if clean is None:
                self._safe_unlink(self.active_draft_path)
                return None
            if session_id is not None and session_id != "" and clean["sessionId"] != session_id:
                return None
            return clean

    def resolve_best_draft(
        self,
        session_id: str,
        draft_fallback: Any = None,
    ) -> dict[str, Any] | None:
        """Return newest valid draft matching session_id across disk and browser fallback."""
        sid = str(session_id or "").strip()
        if not sid or not SAFE_ID_RE.match(sid) or sid in FORBIDDEN_KEYS:
            return None
        now_ms = self._now_ms()
        disk = self.load_active_draft(session_id=sid)
        fb = validate_draft_payload(draft_fallback, now_ms=now_ms) if isinstance(draft_fallback, dict) else None
        if fb is not None and fb["sessionId"] != sid:
            fb = None
        if disk is not None and fb is not None:
            return disk if disk["savedAtMs"] >= fb["savedAtMs"] else fb
        return disk if disk is not None else fb

    def clear_active_draft(self) -> None:
        with self._io_lock:
            self._safe_unlink(self.active_draft_path)

    def save_last_log(self, snap: dict[str, Any]) -> dict[str, Any] | None:
        clean = validate_log_snapshot(snap, now_ms=self._now_ms())
        if clean is None:
            return None
        with self._io_lock:
            ok = self._atomic_write_json(self.last_log_path, clean, MAX_LAST_LOG_BYTES)
        return clean if ok else None

    def load_last_log(self, session_id: str | None = None) -> dict[str, Any] | None:
        with self._io_lock:
            raw = self._safe_read_json(self.last_log_path, MAX_LAST_LOG_BYTES)
            if raw is None:
                return None
            clean = validate_log_snapshot(raw, now_ms=self._now_ms())
            if clean is None:
                self._safe_unlink(self.last_log_path)
                return None
            if session_id is not None and session_id != "" and clean["sessionId"] != session_id:
                return None
            return clean

    def clear_last_log(self) -> None:
        with self._io_lock:
            self._safe_unlink(self.last_log_path)

    def prune_stale(self) -> None:
        """Delete expired or corrupted draft/log files on daemon boot."""
        self.load_active_draft(session_id=None)
        self.load_last_log(session_id=None)
