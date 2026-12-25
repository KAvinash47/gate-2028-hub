"""Hardened loopback HTTP bridge (127.0.0.1:8789) for GATE 2028 Hub."""

from __future__ import annotations

import json
import math
import os
import re
import time
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from . import VERSION
from .activity_log import ACTIVITY_LOG, ActivityLog
from .config import validate_json_safe
from .draft_store import DraftStore, validate_draft_payload
from .engine import ProctorEngine
from .reporter import build_deterministic_report, synthesize_report

ALLOWED_ORIGINS = frozenset({
    "https://gate-2028-hub.vercel.app",
    "http://127.0.0.1:8088",
    "http://localhost:8088",
})
SAFE_HOST_RE = re.compile(r"^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$", re.IGNORECASE)
MAX_BODY_BYTES = 32 * 1024  # 32 KB (fits schema-max /api/proctor/start payload cleanly)


def _reject_non_finite(token: str) -> Any:
    raise ValueError(f"Non-finite JSON constant rejected: {token}")


def _safe_clamped_float(val: Any, fallback: float = 0.0, hi: float = 57600.0) -> float:
    if val is None or isinstance(val, bool):
        return fallback
    try:
        n = float(val)
    except (TypeError, ValueError):
        return fallback
    if not math.isfinite(n):
        return fallback
    return max(0.0, min(hi, n))


def get_memory_mb() -> float:
    try:
        import psutil  # type: ignore

        proc = psutil.Process(os.getpid())
        return round(proc.memory_info().rss / (1024.0 * 1024.0), 1)
    except Exception:
        return 0.0


def make_handler(
    engine: ProctorEngine,
    timeline: Any = None,
    activity_log: ActivityLog | None = None,
    draft_store: DraftStore | None = None,
):
    log_buf = activity_log if activity_log is not None else ACTIVITY_LOG

    class ProctorRequestHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            # Minimal logging — never log request bodies, titles, or personal data
            return

        def _check_host(self) -> bool:
            host = self.headers.get("Host", "").strip()
            if not host:
                return True
            return bool(SAFE_HOST_RE.match(host))

        def _origin_header(self) -> str | None:
            origin = self.headers.get("Origin", "").strip()
            if not origin:
                return ""
            if origin in ALLOWED_ORIGINS:
                return origin
            return None

        def _write_security_headers(self, origin: str) -> None:
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Pragma", "no-cache")
            self.send_header("Vary", "Origin")
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
                self.send_header(
                    "Access-Control-Allow-Headers",
                    "Content-Type, Access-Control-Request-Private-Network",
                )
                self.send_header("Access-Control-Allow-Private-Network", "true")

        def _send_json(self, code: int, payload: dict[str, Any], origin: str = "", close: bool = False) -> None:
            raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            if close:
                self.send_header("Connection", "close")
                self.close_connection = True
            self._write_security_headers(origin)
            self.end_headers()
            self.wfile.write(raw)

        def _read_chunked_body(self) -> tuple[bytes | None, str]:
            out = bytearray()
            while True:
                size_line = self.rfile.readline(128)
                if not size_line:
                    return None, "Incomplete chunked body"
                semi = size_line.find(b";")
                raw_size = size_line[:semi] if semi != -1 else size_line
                try:
                    chunk_len = int(raw_size.strip(), 16)
                except ValueError:
                    return None, "Invalid chunk size"
                if chunk_len < 0 or chunk_len > MAX_BODY_BYTES:
                    return None, "Request body too large"
                if chunk_len == 0:
                    # Consume trailing empty line / trailers (bounded)
                    for _ in range(16):
                        trailer = self.rfile.readline(512)
                        if not trailer or trailer in (b"\r\n", b"\n"):
                            break
                    break
                if len(out) + chunk_len > MAX_BODY_BYTES:
                    return None, "Request body too large"
                chunk = self.rfile.read(chunk_len)
                if len(chunk) != chunk_len:
                    return None, "Truncated chunk body"
                out.extend(chunk)
                crlf = self.rfile.readline(4)
                if crlf not in (b"\r\n", b"\n"):
                    return None, "Malformed chunk terminator"
            return bytes(out), ""

        def _read_json_body(self) -> tuple[dict[str, Any] | None, str]:
            te = self.headers.get("Transfer-Encoding", "").strip().lower()
            if te:
                if te != "chunked":
                    return None, "Unsupported Transfer-Encoding"
                raw, err = self._read_chunked_body()
                if raw is None:
                    return None, err
            else:
                try:
                    content_len = int(self.headers.get("Content-Length", "0"))
                except ValueError:
                    return None, "Invalid Content-Length"
                if content_len < 0:
                    return None, "Invalid Content-Length"
                if content_len > MAX_BODY_BYTES:
                    # Drain bounded bytes (<= 128 KB) so Windows/Chrome cleanly read HTTP 413 instead of TCP RST
                    if content_len <= 128 * 1024:
                        try:
                            self.rfile.read(content_len)
                        except OSError:
                            pass
                    return None, "Request body too large"
                if content_len == 0:
                    return {}, ""
                raw = self.rfile.read(content_len)
                if len(raw) > MAX_BODY_BYTES:
                    return None, "Request body too large"
            if not raw:
                return {}, ""
            try:
                parsed = json.loads(raw.decode("utf-8"), parse_constant=_reject_non_finite)
            except Exception:
                return None, "Malformed JSON"
            if not isinstance(parsed, dict):
                return None, "JSON body must be an object"
            try:
                validate_json_safe(parsed)
            except ValueError:
                return None, "Forbidden JSON key or structure"
            return parsed, ""

        def _guard(self) -> str | None:
            if not self._check_host():
                self._send_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "Forbidden host"}, "")
                return None
            origin = self._origin_header()
            if origin is None:
                self._send_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "Origin not allowed"}, "")
                return None
            return origin

        def do_OPTIONS(self) -> None:  # noqa: N802
            origin = self._guard()
            if origin is None:
                return
            self.send_response(HTTPStatus.NO_CONTENT)
            self._write_security_headers(origin)
            self.send_header("Access-Control-Max-Age", "600")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            origin = self._guard()
            if origin is None:
                return
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path

            if path == "/api/proctor/health":
                engine.note_poll_activity()
                info = engine.get_health_info()
                info["version"] = VERSION
                info["memoryMb"] = get_memory_mb()
                self._send_json(HTTPStatus.OK, info, origin)
                return

            if path == "/api/proctor/status":
                engine.note_poll_activity()
                qs = urllib.parse.parse_qs(parsed.query)
                since_raw = qs.get("since", ["0"])[0]
                try:
                    since_seq = max(0, int(since_raw))
                except ValueError:
                    since_seq = 0
                status = engine.get_status(since_seq=since_seq)
                status["memoryMb"] = get_memory_mb()
                self._send_json(HTTPStatus.OK, status, origin)
                return

            if path == "/api/proctor/logs":
                engine.note_poll_activity()
                qs = urllib.parse.parse_qs(parsed.query)
                since_raw = qs.get("since", ["0"])[0]
                try:
                    since_seq = max(0, int(since_raw))
                except ValueError:
                    since_seq = 0
                seq, entries = log_buf.get_since(since_seq)
                self._send_json(HTTPStatus.OK, {
                    "ok": True,
                    "bootId": log_buf.boot_id,
                    "seq": seq,
                    "entries": entries,
                }, origin)
                return

            if path == "/api/proctor/draft":
                engine.note_poll_activity()
                draft = None
                if timeline is not None and hasattr(timeline, "export_draft"):
                    cur_state = str(engine.get_status(0).get("state", "idle"))
                    st_lbl = "paused" if cur_state == "idle" else cur_state
                    draft = timeline.export_draft(state_label=st_lbl, force_flush=False)
                if draft is None and draft_store is not None:
                    draft = draft_store.load_active_draft()
                self._send_json(HTTPStatus.OK, {"ok": True, "draft": draft}, origin)
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Not found"}, origin)

        def do_POST(self) -> None:  # noqa: N802
            origin = self._guard()
            if origin is None:
                return
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path

            body, err = self._read_json_body()
            if body is None:
                is_large = "large" in err
                code = HTTPStatus.REQUEST_ENTITY_TOO_LARGE if is_large else HTTPStatus.BAD_REQUEST
                self._send_json(code, {"ok": False, "error": err}, origin, close=is_large)
                return

            if path == "/api/proctor/start":
                subject = str(body.get("subject", ""))[:80]
                chapter = str(body.get("chapter", ""))[:120]
                nb = body.get("notebookMode")
                nb_val = bool(nb) if isinstance(nb, bool) else None
                raw_resume = body.get("resume")
                resume_val: bool | None = raw_resume if isinstance(raw_resume, bool) else None
                session_id = str(body.get("sessionId", "") or "").strip()[:64]
                draft_fallback = body.get("draftFallback")

                rehydrated = False
                if timeline is not None and hasattr(timeline, "get_session_id"):
                    live_sid = timeline.get_session_id()
                    if resume_val is True and session_id and live_sid != session_id:
                        best_draft = None
                        if draft_store is not None:
                            best_draft = draft_store.resolve_best_draft(session_id, draft_fallback=draft_fallback)
                        elif isinstance(draft_fallback, dict):
                            cand = validate_draft_payload(draft_fallback)
                            if cand and cand["sessionId"] == session_id:
                                best_draft = cand
                        if best_draft is not None and hasattr(timeline, "rehydrate_from_draft"):
                            rehydrated = bool(timeline.rehydrate_from_draft(best_draft))
                        if draft_store is not None and hasattr(log_buf, "rehydrate_from_snapshot"):
                            log_snap = draft_store.load_last_log(session_id=session_id)
                            if log_snap is not None:
                                log_buf.rehydrate_from_snapshot(log_snap, session_id=session_id)
                    elif resume_val is False or (session_id and live_sid and live_sid != session_id and resume_val is not True):
                        if draft_store is not None:
                            draft_store.clear_active_draft()
                            prev_log = draft_store.load_last_log()
                            if prev_log is not None and prev_log.get("sessionId") != session_id:
                                draft_store.clear_last_log()
                        if hasattr(log_buf, "clear_all") and (not session_id or log_buf.get_session_id() != session_id):
                            log_buf.clear_all()
                elif resume_val is False and draft_store is not None:
                    draft_store.clear_active_draft()
                    draft_store.clear_last_log()

                if hasattr(log_buf, "set_session_id"):
                    log_buf.set_session_id(session_id)

                if timeline is not None and hasattr(timeline, "set_session_context"):
                    try:
                        timeline.set_session_context(
                            recent_topics=body.get("recentTopics"),
                            subject_catalog=body.get("subjectCatalog"),
                        )
                    except Exception:
                        pass
                status = engine.start(
                    subject=subject,
                    chapter=chapter,
                    notebook_mode=nb_val,
                    resume=resume_val,
                    session_id=session_id,
                )
                status["rehydrated"] = rehydrated
                status["memoryMb"] = get_memory_mb()
                self._send_json(HTTPStatus.OK, status, origin)
                return

            if path == "/api/proctor/finalize-report":
                t0 = time.monotonic()
                logged_subject = str(body.get("loggedSubject", ""))[:64]
                chapter = str(body.get("chapter", ""))[:120]
                elapsed_sec = _safe_clamped_float(body.get("elapsedSec", 0), fallback=0.0, hi=57600.0)
                subtract_sec = _safe_clamped_float(body.get("subtractSec", 0), fallback=0.0, hi=57600.0)
                distractions_raw = _safe_clamped_float(body.get("distractions", 0), fallback=0.0, hi=999.0)
                distractions = int(round(distractions_raw))
                stop_engine = body.get("stopEngine", True) is not False
                unload_after = body.get("unloadModel", True) is not False

                engine.begin_report()
                snapshot_gen = engine.session_generation()
                timeline_reset_done = False
                try:
                    # 1. Freeze engine state WITHOUT unloading VRAM yet!
                    if stop_engine:
                        engine.stop(unload_model=False, reason="finalize_report")
                    snapshot_gen = engine.session_generation()
                    # 2. Snapshot frozen timeline & trim Strike-3 subtractSec from tail
                    if timeline is not None and hasattr(timeline, "snapshot_for_report"):
                        snapshot = timeline.snapshot_for_report(
                            subtract_sec=subtract_sec,
                            elapsed_sec=elapsed_sec,
                            logged_subject=logged_subject,
                            chapter=chapter,
                            notebook_mode=engine.get_status(0).get("notebookMode"),
                            distractions=distractions,
                        )
                        # Reset timeline immediately BEFORE slow LLM call if no new session started
                        if (
                            stop_engine
                            and engine.session_generation() == snapshot_gen
                            and engine.get_status(0).get("state") != "monitoring"
                            and hasattr(timeline, "reset")
                        ):
                            try:
                                timeline.reset()
                                timeline_reset_done = True
                            except Exception:
                                pass
                    else:
                        snapshot = {
                            "loggedSubject": logged_subject,
                            "chapter": chapter,
                            "notebookMode": bool(engine.get_status(0).get("notebookMode")),
                            "elapsedSec": int(round(elapsed_sec)),
                            "activeSec": 0,
                            "pausedSec": 0,
                            "distractions": distractions,
                            "phaseTotalsSec": {},
                            "timeline": [],
                        }
                    # 3. Run one-shot synthesis (strictly BEFORE unload_model!)
                    clf = getattr(engine, "_classifier", None)
                    try:
                        report, used_fallback = synthesize_report(snapshot, classifier=clf, timeout_sec=11.0)
                    except Exception:
                        report = build_deterministic_report(snapshot)
                        used_fallback = True
                finally:
                    # 4. ONLY unload VRAM, release webcam, or reset timeline if NO new session started!
                    still_same_idle = (
                        engine.session_generation() == snapshot_gen
                        and engine.get_status(0).get("state") != "monitoring"
                    )
                    if still_same_idle:
                        if unload_after:
                            clf = getattr(engine, "_classifier", None)
                            if clf is not None and hasattr(clf, "unload_model"):
                                try:
                                    clf.unload_model()
                                except Exception:
                                    pass
                        pres = getattr(engine, "_presence", None)
                        if stop_engine and pres is not None and hasattr(pres, "release"):
                            try:
                                pres.release()
                            except Exception:
                                pass
                        if stop_engine and not timeline_reset_done and timeline is not None and hasattr(timeline, "reset"):
                            try:
                                timeline.reset()
                            except Exception:
                                pass
                        if stop_engine and draft_store is not None:
                            draft_store.clear_active_draft()
                    engine.end_report()

                elapsed_ms = int(round((time.monotonic() - t0) * 1000.0))
                log_buf.emit(
                    "REPORT",
                    f"Session summary ready (fallback={str(bool(used_fallback)).lower()}, {elapsed_ms / 1000.0:.1f}s)",
                    level="ok" if not used_fallback else "warn",
                )
                log_snap = None
                if hasattr(log_buf, "snapshot_entries"):
                    log_snap = log_buf.snapshot_entries()
                    if draft_store is not None:
                        saved_log = draft_store.save_last_log(log_snap)
                        if saved_log is not None:
                            log_snap = saved_log
                self._send_json(HTTPStatus.OK, {
                    "ok": True,
                    "report": report,
                    "fallback": bool(used_fallback),
                    "elapsedMs": elapsed_ms,
                    "logs": log_snap,
                }, origin)
                return

            if path == "/api/proctor/stop":
                raw_mode = str(body.get("mode", "final") or "final").strip().lower()
                mode = raw_mode if raw_mode in ("pause", "discard", "final") else "final"
                if mode == "pause":
                    status = engine.stop(unload_model=False, reason="manual_pause", defer_unload_sec=60.0)
                    draft_out = None
                    if timeline is not None and hasattr(timeline, "export_draft"):
                        draft_out = timeline.export_draft(state_label="paused", force_flush=True)
                        if draft_out is not None and draft_store is not None:
                            saved = draft_store.save_active_draft(draft_out)
                            if saved is not None:
                                draft_out = saved
                    log_snap = None
                    if hasattr(log_buf, "snapshot_entries"):
                        sid = timeline.get_session_id() if (timeline is not None and hasattr(timeline, "get_session_id")) else None
                        log_snap = log_buf.snapshot_entries(session_id=sid)
                        if draft_store is not None:
                            saved_log = draft_store.save_last_log(log_snap)
                            if saved_log is not None:
                                log_snap = saved_log
                    status["draft"] = draft_out
                    status["logs"] = log_snap
                    status["vramGraceSec"] = 60
                    status["memoryMb"] = get_memory_mb()
                    self._send_json(HTTPStatus.OK, status, origin)
                    return

                if mode == "discard":
                    status = engine.stop(unload_model=True, reason="discard")
                    if timeline is not None and hasattr(timeline, "reset"):
                        try:
                            timeline.reset()
                        except Exception:
                            pass
                    if draft_store is not None:
                        draft_store.clear_active_draft()
                    status["memoryMb"] = get_memory_mb()
                    self._send_json(HTTPStatus.OK, status, origin)
                    return

                status = engine.stop(unload_model=True, reason="stop")
                if hasattr(log_buf, "snapshot_entries") and draft_store is not None:
                    draft_store.save_last_log(log_buf.snapshot_entries())
                status["memoryMb"] = get_memory_mb()
                self._send_json(HTTPStatus.OK, status, origin)
                return

            if path == "/api/proctor/logs/clear":
                seq_now = log_buf.clear_all() if hasattr(log_buf, "clear_all") else 0
                if not hasattr(log_buf, "clear_all"):
                    log_buf.clear()
                    seq_now = log_buf.get_latest_seq()
                if draft_store is not None:
                    draft_store.clear_last_log()
                self._send_json(HTTPStatus.OK, {
                    "ok": True,
                    "bootId": log_buf.boot_id,
                    "seq": seq_now,
                }, origin)
                return

            if path == "/api/proctor/notebook-mode":
                if "enabled" not in body or not isinstance(body["enabled"], bool):
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {"ok": False, "error": "'enabled' boolean required"},
                        origin,
                    )
                    return
                status = engine.set_notebook_mode(body["enabled"])
                status["memoryMb"] = get_memory_mb()
                self._send_json(HTTPStatus.OK, status, origin)
                return

            if path == "/api/proctor/allow":
                keyword = str(body.get("keyword", ""))[:80]
                persistent = bool(body.get("persistent", False))
                res = engine.allow_keyword(keyword=keyword, persistent=persistent)
                code = HTTPStatus.OK if res.get("ok") else HTTPStatus.BAD_REQUEST
                self._send_json(code, res, origin)
                return

            if path == "/api/proctor/reset-strikes":
                resume = bool(body.get("resume", False))
                status = engine.reset_strikes(resume_if_paused=resume)
                status["memoryMb"] = get_memory_mb()
                self._send_json(HTTPStatus.OK, status, origin)
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Not found"}, origin)

    return ProctorRequestHandler


def create_server(
    engine: ProctorEngine,
    host: str = "127.0.0.1",
    port: int = 8789,
    timeline: Any = None,
    activity_log: ActivityLog | None = None,
    draft_store: DraftStore | None = None,
) -> ThreadingHTTPServer:
    return ThreadingHTTPServer(
        (host, int(port)),
        make_handler(engine, timeline=timeline, activity_log=activity_log, draft_store=draft_store),
    )
