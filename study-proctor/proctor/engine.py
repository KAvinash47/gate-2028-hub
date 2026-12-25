"""Extensible plugin-style state machine for Local AI Study Proctor."""

from __future__ import annotations

import collections
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable

from .activity_log import ACTIVITY_LOG, ActivityLog
from .config import FORBIDDEN_KEYS, ProctorConfig, save_config
from .presence import PresenceResult, WebcamPresenceDetector
from .vision_ollama import AIDecision, OllamaClassifier
from .window_tracker import (
    WindowProvider,
    WindowSnapshot,
    classify_window,
    extract_allow_keyword,
)

EventHook = Callable[[dict[str, Any]], None]

VALID_STATES = frozenset({"idle", "monitoring", "paused_absent", "paused_strikes"})

# Overly broad app/platform/domain keywords that would blind distraction detection
BROAD_BLOCKED_ALLOW_KEYWORDS = frozenset({
    "chrome", "google chrome", "msedge", "edge", "microsoft edge",
    "brave", "firefox", "mozilla", "vivaldi", "arc", "zen", "opera", "comet",
    "explorer", "file explorer", "windowsterminal", "terminal", "powershell", "cmd",
    "youtube", "youtu.be", "youtube.com",
    "telegram", "discord", "instagram", "instagram.com",
    "reddit", "reddit.com", "netflix", "netflix.com",
    "shorts", "reel", "reels", "twitter", "x.com", "facebook", "whatsapp",
    "http", "https", "www", "com", "org", "net", "in", "app", "browser",
})


@dataclass
class ProctorEvent:
    seq: int
    type: str
    ts: float
    payload: dict[str, Any]

    def to_dict(self) -> dict[str, Any]:
        out = {"seq": self.seq, "type": self.type, "ts": self.ts}
        out.update(self.payload)
        return out


class ProctorEngine:
    """
    3-layer focus proctor state machine:
      Layer 1: Instant Win32 window title/process rules (3s poll)
      Layer 2: RAM-only webcam presence check (10s poll, skipped in notebook_mode)
      Layer 3: Local Ollama vision/text AI for ambiguous apps (20s cooldown + 5m cache)
    """

    def __init__(
        self,
        config: ProctorConfig,
        window_provider: WindowProvider,
        presence_detector: WebcamPresenceDetector,
        classifier: OllamaClassifier,
        time_fn: Callable[[], float] | None = None,
        wall_time_fn: Callable[[], float] | None = None,
        config_path: Any = None,
        on_idle_exit: Callable[[], None] | None = None,
        activity_log: ActivityLog | None = None,
        on_persist: Callable[[str, bool], None] | None = None,
    ) -> None:
        self.config = config
        self._window_provider = window_provider
        self._presence = presence_detector
        self._classifier = classifier
        self._now = time_fn or time.monotonic
        self._wall_now = wall_time_fn or time.time
        self._config_path = config_path
        self._on_idle_exit = on_idle_exit
        self._on_persist = on_persist
        self._log = activity_log if activity_log is not None else ACTIVITY_LOG

        self._lock = threading.Lock()
        self._stop_evt = threading.Event()
        self._thread: threading.Thread | None = None

        self._state = "idle"
        self._subject = ""
        self._chapter = ""
        self._notebook_mode = bool(config.notebook_mode)

        self._strikes = 0
        self._distracted_sec = 0.0
        self._study_streak_sec = 0.0
        self._absent_sec = 0.0
        self._return_sec = 0.0

        self._last_tick_ts = 0.0
        self._last_window_poll_ts = -9999.0
        self._last_presence_poll_ts = -9999.0
        self._last_warning_ts = -9999.0
        init_now = self._now()
        self._idle_since_ts: float | None = init_now
        self._last_activity_ts = init_now
        self._ever_started = False
        self._idle_exit_triggered = False

        self._active_snapshot: WindowSnapshot | None = None
        self._window_epoch = 0
        self._last_window_key = ""
        self._last_decision: dict[str, Any] = {
            "category": "idle",
            "reason": "Waiting to start",
            "source": "none",
            "confidence": 1.0,
        }
        self._last_category = "study"
        self._webcam_available: bool | None = None
        self._runtime_allowlist: set[str] = set()
        self._last_logged_win: tuple[str, str] | None = None
        self._last_logged_cam_unavail = ""
        self._last_logged_cam_unavail_ts = -9999.0

        self._seq = 0
        self._events: collections.deque[ProctorEvent] = collections.deque(maxlen=200)
        self._hooks: dict[str, list[EventHook]] = {}
        self._status_extenders: list[Callable[[dict[str, Any]], None]] = []
        self._report_inflight = 0
        self._session_gen = 0
        self._deferred_unload_timer: threading.Timer | None = None
        self._last_checkpoint_ts = 0.0

    def set_persist_callback(self, callback: Callable[[str, bool], None] | None) -> None:
        with self._lock:
            self._on_persist = callback

    def _cancel_deferred_unload_locked(self) -> None:
        t = self._deferred_unload_timer
        self._deferred_unload_timer = None
        if t is not None:
            try:
                t.cancel()
            except Exception:
                pass

    def _schedule_deferred_unload(self, stop_gen: int, delay_sec: float) -> None:
        delay = max(0.05, float(delay_sec))

        def _fire() -> None:
            should_unload = False
            with self._lock:
                self._deferred_unload_timer = None
                if self._session_gen == stop_gen and self._state == "idle" and self._report_inflight == 0:
                    should_unload = True
            if should_unload:
                self._log.emit("VRAM", f"Deferred pause unload after {int(round(delay))}s grace (keep_alive: 0)", level="info")
                self._classifier.unload_model()

        timer = threading.Timer(delay, _fire)
        timer.daemon = True
        with self._lock:
            self._cancel_deferred_unload_locked()
            if self._session_gen != stop_gen or self._state != "idle":
                return
            self._deferred_unload_timer = timer
        timer.start()

    def _run_persist(self, reason: str, force_flush: bool) -> None:
        with self._lock:
            cb = self._on_persist
        if cb is None:
            return
        try:
            cb(reason, force_flush)
        except Exception:
            pass

    # ---- Plugin hook registry (extensible for posture, analytics, OCR, MCP export) ----

    def register_hook(self, event_type: str, callback: EventHook) -> None:
        with self._lock:
            self._hooks.setdefault(event_type, []).append(callback)

    def register_status_extender(self, callback: Callable[[dict[str, Any]], None]) -> None:
        with self._lock:
            self._status_extenders.append(callback)

    def set_status_extender(self, callback: Callable[[dict[str, Any]], None]) -> None:
        self.register_status_extender(callback)

    def begin_report(self) -> None:
        """Refcounted guard preventing auto_exit_idle while end-of-session synthesis runs."""
        with self._lock:
            self._report_inflight += 1
            self._last_activity_ts = self._now()

    def end_report(self) -> None:
        with self._lock:
            self._report_inflight = max(0, self._report_inflight - 1)
            self._last_activity_ts = self._now()

    def session_generation(self) -> int:
        with self._lock:
            return self._session_gen

    def _emit_event_locked(self, event_type: str, payload: dict[str, Any]) -> list[tuple[EventHook, dict[str, Any]]]:
        self._seq += 1
        evt = ProctorEvent(seq=self._seq, type=event_type, ts=round(self._wall_now(), 3), payload=payload)
        self._events.append(evt)
        evt_dict = evt.to_dict()
        callbacks = list(self._hooks.get(event_type, ())) + list(self._hooks.get("*", ()))
        return [(cb, dict(evt_dict)) for cb in callbacks]

    def _emit_internal_hook_locked(self, event_type: str, payload: dict[str, Any]) -> list[tuple[EventHook, dict[str, Any]]]:
        """Dispatch internal plugin hooks WITHOUT polluting client-facing self._events queue."""
        callbacks = list(self._hooks.get(event_type, ()))
        if not callbacks:
            return []
        evt_dict = {"type": event_type, "ts": round(self._wall_now(), 3)}
        evt_dict.update(payload)
        return [(cb, dict(evt_dict)) for cb in callbacks]

    def _dispatch_hooks(self, items: list[tuple[EventHook, dict[str, Any]]]) -> None:
        for cb, payload in items:
            try:
                cb(payload)
            except Exception:
                pass

    # ---- Lifecycle ----

    def start_loop(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop_evt.clear()
            self._thread = threading.Thread(target=self._run_loop, name="proctor-engine", daemon=True)
            self._thread.start()

    def shutdown(self) -> None:
        self._stop_evt.set()
        t = None
        with self._lock:
            self._cancel_deferred_unload_locked()
            had_session = self._ever_started
            self._state = "idle"
            self._window_epoch += 1
            epoch = self._window_epoch
            t = self._thread
            self._thread = None
        if had_session:
            self._run_persist("shutdown", True)
        self._classifier.set_active_window_epoch(epoch)
        self._classifier.unload_model()
        self._presence.release()
        if t is not None and t.is_alive():
            t.join(timeout=2.0)

    def _run_loop(self) -> None:
        while not self._stop_evt.is_set():
            try:
                self.tick()
            except Exception:
                pass
            self._stop_evt.wait(self.config.engine_tick_sec)

    # ---- Control API ----

    def start(
        self,
        subject: str = "",
        chapter: str = "",
        notebook_mode: bool | None = None,
        resume: bool | None = None,
        session_id: str = "",
    ) -> dict[str, Any]:
        now = self._now()
        hooks_to_run: list[tuple[EventHook, dict[str, Any]]] = []
        with self._lock:
            prev_state = self._state
            self._cancel_deferred_unload_locked()
            self._session_gen += 1
            self._state = "monitoring"
            self._ever_started = True
            self._idle_since_ts = None
            self._last_activity_ts = now
            self._last_checkpoint_ts = now
            self._subject = str(subject or "").strip()[:80]
            self._chapter = str(chapter or "").strip()[:120]
            if notebook_mode is not None:
                self._notebook_mode = bool(notebook_mode)
            self._strikes = 0
            self._distracted_sec = 0.0
            self._study_streak_sec = 0.0
            self._absent_sec = 0.0
            self._return_sec = 0.0
            self._last_tick_ts = now
            self._last_window_poll_ts = -9999.0
            self._last_presence_poll_ts = -9999.0
            self._last_warning_ts = -9999.0
            self._last_category = "study"
            self._last_logged_win = None
            self._last_logged_cam_unavail = ""
            self._last_logged_cam_unavail_ts = -9999.0
            self._last_decision = {
                "category": "study",
                "reason": "Monitoring started",
                "source": "engine",
                "confidence": 1.0,
            }
            nb = self._notebook_mode
            sub_lbl = self._subject or "Study"
            ch_lbl = f" — {self._chapter}" if self._chapter else ""
            nb_lbl = " [notebook mode]" if nb else ""
            hooks_to_run.extend(self._emit_internal_hook_locked("session_start", {
                "subject": self._subject,
                "chapter": self._chapter,
                "notebookMode": nb,
                "resume": resume,
                "sessionId": str(session_id or "").strip()[:64],
            }))
            if prev_state != "monitoring":
                hooks_to_run.extend(self._emit_internal_hook_locked("state_change", {
                    "fromState": prev_state,
                    "toState": "monitoring",
                    "reason": "start",
                }))
        self._log.emit("SYS", f"Started monitoring: {sub_lbl}{ch_lbl}{nb_lbl}", level="ok")
        if nb:
            self._presence.release()
            self._log.emit("CAM", "Notebook mode active — webcam released", level="cam")
        if hooks_to_run:
            self._dispatch_hooks(hooks_to_run)
        return self.get_status(since_seq=0)

    def stop(
        self,
        unload_model: bool = True,
        reason: str = "stop",
        defer_unload_sec: float = 0.0,
    ) -> dict[str, Any]:
        now = self._now()
        hooks_to_run: list[tuple[EventHook, dict[str, Any]]] = []
        with self._lock:
            prev_state = self._state
            self._cancel_deferred_unload_locked()
            stop_gen = self._session_gen
            self._state = "idle"
            self._window_epoch += 1
            epoch = self._window_epoch
            self._last_window_key = ""
            self._idle_since_ts = now
            self._last_activity_ts = now
            self._strikes = 0
            self._distracted_sec = 0.0
            self._study_streak_sec = 0.0
            self._absent_sec = 0.0
            self._return_sec = 0.0
            self._last_decision = {
                "category": "idle",
                "reason": "Stopped",
                "source": "engine",
                "confidence": 1.0,
            }
            hooks_to_run.extend(self._emit_internal_hook_locked("session_stop", {
                "reason": str(reason or "stop")[:64],
                "subtractSec": 0,
            }))
            if prev_state != "idle":
                hooks_to_run.extend(self._emit_internal_hook_locked("state_change", {
                    "fromState": prev_state,
                    "toState": "idle",
                    "reason": str(reason or "stop")[:64],
                }))
        # Invalidate in-flight AI work; pause releases webcam immediately and defers VRAM unload
        self._classifier.set_active_window_epoch(epoch)
        if unload_model:
            self._classifier.unload_model()
            self._presence.release()
        elif defer_unload_sec > 0.0:
            self._presence.release()
        self._log.emit("SYS", f"Stopped monitoring (reason={reason})", level="info")
        if hooks_to_run:
            self._dispatch_hooks(hooks_to_run)
        if reason == "manual_pause":
            self._run_persist("pause", True)
        if (not unload_model) and defer_unload_sec > 0.0:
            self._schedule_deferred_unload(stop_gen, defer_unload_sec)
        return self.get_status(since_seq=0)

    def set_notebook_mode(self, enabled: bool) -> dict[str, Any]:
        val = bool(enabled)
        with self._lock:
            self._last_activity_ts = self._now()
            self._notebook_mode = val
            self._absent_sec = 0.0
            self._return_sec = 0.0
            if val and self._state == "paused_absent":
                self._state = "monitoring"
        if val:
            self._presence.release()
            self._log.emit("CAM", "Notebook mode ON — webcam released", level="cam")
        else:
            self._log.emit("CAM", "Notebook mode OFF — webcam presence check active", level="cam")
        return self.get_status(since_seq=0)

    def allow_keyword(self, keyword: str = "", persistent: bool = False) -> dict[str, Any]:
        with self._lock:
            kw = " ".join(str(keyword or "").strip().lower().split())[:80]
            if not kw:
                kw = extract_allow_keyword(self._active_snapshot)
            if not kw or kw in FORBIDDEN_KEYS:
                return {"ok": False, "error": "No valid keyword to allowlist"}
            if len(kw) < 3 or kw in BROAD_BLOCKED_ALLOW_KEYWORDS:
                return {
                    "ok": False,
                    "error": (
                        f"Keyword '{kw}' is too broad and would disable distraction detection. "
                        "Use a specific tab title, channel, or domain instead (e.g., 'nptel.ac.in' or 'gate cs lecture')."
                    ),
                }
            self._runtime_allowlist.add(kw)
            if persistent and kw not in self.config.study_allowlist:
                self.config.study_allowlist.append(kw)
                if len(self.config.study_allowlist) > 200:
                    self.config.study_allowlist = self.config.study_allowlist[-200:]
            self._strikes = 0
            self._distracted_sec = 0.0
            self._study_streak_sec = 0.0
            self._last_warning_ts = -9999.0
            self._last_category = "study"
            self._last_decision = {
                "category": "study",
                "reason": f"Allowed by user ({kw})",
                "source": "user_allow",
                "confidence": 1.0,
            }
            persist_needed = bool(persistent)
        self._classifier.invalidate_cache_for_keyword(kw)
        self._log.emit("ALLOW", f'Allowlisted "{kw}" ({"persistent" if persist_needed else "session"})', level="ok")
        if persist_needed:
            try:
                save_config(self.config, self._config_path)
            except Exception:
                pass
        return {
            "ok": True,
            "keyword": kw,
            "persistent": persist_needed,
            "status": self.get_status(since_seq=0),
        }

    def allow_current(self, persistent: bool = False) -> dict[str, Any]:
        """Allowlist the currently active window keyword and clear active strikes."""
        return self.allow_keyword(keyword="", persistent=persistent)

    def trigger_manual_pause(self, reason: str = "Paused from desktop alert") -> dict[str, Any]:
        """Pause monitoring cleanly from the desktop popup & emit manual_pause to tracker.js."""
        clean_reason = " ".join(str(reason or "").strip().split())[:140] or "Paused from desktop alert"
        now = self._now()
        hooks_to_run: list[tuple[EventHook, dict[str, Any]]] = []
        with self._lock:
            self._cancel_deferred_unload_locked()
            self._state = "idle"
            self._window_epoch += 1
            epoch = self._window_epoch
            self._last_window_key = ""
            self._idle_since_ts = now
            self._last_activity_ts = now
            self._strikes = 0
            self._distracted_sec = 0.0
            self._study_streak_sec = 0.0
            self._absent_sec = 0.0
            self._return_sec = 0.0
            self._last_decision = {
                "category": "idle",
                "reason": clean_reason,
                "source": "user_pause",
                "confidence": 1.0,
            }
            hooks_to_run.extend(self._emit_event_locked("manual_pause", {"reason": clean_reason}))
            hooks_to_run.extend(self._emit_internal_hook_locked("session_stop", {
                "reason": "manual_pause",
                "subtractSec": 0,
            }))
            hooks_to_run.extend(self._emit_internal_hook_locked("state_change", {
                "fromState": "monitoring",
                "toState": "idle",
                "reason": "manual_pause",
            }))
        self._classifier.set_active_window_epoch(epoch)
        self._classifier.unload_model()
        self._presence.release()
        self._log.emit("SYS", f"Manual pause: {clean_reason}", level="warn")
        if hooks_to_run:
            self._dispatch_hooks(hooks_to_run)
        self._run_persist("manual_pause", True)
        return self.get_status(since_seq=0)

    def reset_strikes(self, resume_if_paused: bool = False) -> dict[str, Any]:
        with self._lock:
            self._strikes = 0
            self._distracted_sec = 0.0
            self._study_streak_sec = 0.0
            self._last_warning_ts = -9999.0
            if resume_if_paused and self._state == "paused_strikes":
                self._state = "monitoring"
                self._last_tick_ts = self._now()
        return self.get_status(since_seq=0)

    # ---- Core tick (deterministic & testable) ----

    def note_poll_activity(self) -> None:
        """Keep daemon alive briefly while waiting for initial browser connection."""
        with self._lock:
            if not self._ever_started and self._state == "idle":
                self._last_activity_ts = self._now()

    def should_auto_exit_idle(self) -> bool:
        limit = float(getattr(self.config, "auto_exit_idle_sec", 0.0) or 0.0)
        if limit <= 0.0:
            return False
        now = self._now()
        with self._lock:
            if self._state != "idle" or self._idle_exit_triggered or self._report_inflight > 0:
                return False
            ref_ts = self._idle_since_ts if self._idle_since_ts is not None else self._last_activity_ts
            if self._last_activity_ts > ref_ts:
                ref_ts = self._last_activity_ts
            return (now - ref_ts) >= limit

    def tick(self) -> None:
        now = self._now()
        fire_idle_exit = False
        with self._lock:
            state = self._state
            if state not in ("monitoring", "paused_absent"):
                self._last_tick_ts = now
                limit = float(getattr(self.config, "auto_exit_idle_sec", 0.0) or 0.0)
                if state == "idle" and limit > 0.0 and not self._idle_exit_triggered and self._report_inflight == 0:
                    ref_ts = self._idle_since_ts if self._idle_since_ts is not None else self._last_activity_ts
                    if self._last_activity_ts > ref_ts:
                        ref_ts = self._last_activity_ts
                    if (now - ref_ts) >= limit:
                        self._idle_exit_triggered = True
                        fire_idle_exit = True
                if not fire_idle_exit:
                    return
        if fire_idle_exit:
            self._log.emit("SYS", "Idle timeout reached — exiting cleanly", level="info")
            self._run_persist("idle_exit", True)
            self._presence.release()
            cb = self._on_idle_exit
            if cb is not None:
                try:
                    cb()
                except Exception:
                    pass
            return
        with self._lock:
            state = self._state
            if state not in ("monitoring", "paused_absent"):
                self._last_tick_ts = now
                return
            dt = max(0.0, min(15.0, now - self._last_tick_ts)) if self._last_tick_ts > 0 else 0.0
            self._last_tick_ts = now
            nb = self._notebook_mode
            do_presence = (not nb) and ((now - self._last_presence_poll_ts) >= self.config.presence_poll_sec)
            do_window = (state == "monitoring") and ((now - self._last_window_poll_ts) >= self.config.window_poll_sec)
            if do_presence:
                self._last_presence_poll_ts = now
            if do_window:
                self._last_window_poll_ts = now

        hooks_to_run: list[tuple[EventHook, dict[str, Any]]] = []
        release_camera = False

        # Layer 2: Webcam presence check (runs in monitoring & paused_absent so we detect return!)
        if do_presence:
            pres = self._presence.check_presence()
            cam_log_msg = ""
            cam_log_lvl = "cam"
            with self._lock:
                self._webcam_available = pres.available
                if self._state in ("monitoring", "paused_absent") and not self._notebook_mode:
                    hooks_to_run.extend(self._apply_presence_locked(pres, now))
                absent_int = int(round(self._absent_sec))
                if not pres.available or pres.present is None:
                    reason = str(pres.reason or "unavailable")[:60]
                    if reason != self._last_logged_cam_unavail or (now - self._last_logged_cam_unavail_ts) >= 60.0:
                        self._last_logged_cam_unavail = reason
                        self._last_logged_cam_unavail_ts = now
                        cam_log_msg = f"Webcam unavailable ({reason})"
                else:
                    self._last_logged_cam_unavail = ""
                    if pres.present:
                        fc = max(1, int(pres.faces))
                        cam_log_msg = f"Face: present ({fc}/{fc}) | absent: {absent_int}s"
                    else:
                        cam_log_msg = f"Face: absent (0) | absent: {absent_int}s"
                        if absent_int >= 30:
                            cam_log_lvl = "warn"
            if cam_log_msg:
                self._log.emit("CAM", cam_log_msg, level=cam_log_lvl)

        # Layer 1 + Layer 3: Active window + non-blocking Ollama AI check
        if do_window:
            snap = self._window_provider.get_active_window()
            cur_key = snap.normalized_key if snap is not None else ""
            with self._lock:
                runtime_allow = set(self._runtime_allowlist)
                if cur_key != self._last_window_key:
                    self._last_window_key = cur_key
                    self._window_epoch += 1
                cur_epoch = self._window_epoch
            self._classifier.set_active_window_epoch(cur_epoch)
            win_cls = classify_window(snap, self.config, runtime_allowlist=runtime_allow)

            decision_category = win_cls.category
            decision_reason = win_cls.reason
            decision_source = "rules"
            decision_conf = win_cls.confidence

            if win_cls.category == "ambiguous" and snap is not None:
                ai_dec: AIDecision = self._classifier.submit_ambiguous_async(snap, cur_epoch)
                decision_source = ai_dec.source
                decision_conf = ai_dec.confidence
                if ai_dec.category == "distraction" and ai_dec.confidence >= self.config.ollama_confidence_threshold:
                    decision_category = "distraction"
                    decision_reason = ai_dec.reason
                elif ai_dec.category == "study":
                    decision_category = "study"
                    decision_reason = ai_dec.reason
                else:
                    # Uncertain / pending / offline / low confidence -> never issue a false strike
                    decision_category = "uncertain"
                    decision_reason = ai_dec.reason

            win_log_msg = ""
            win_log_lvl = "info"
            strike_log_msg = ""
            with self._lock:
                self._active_snapshot = snap
                self._last_category = decision_category
                self._last_decision = {
                    "category": decision_category,
                    "reason": decision_reason,
                    "source": decision_source,
                    "confidence": round(float(decision_conf), 2),
                }
                if snap is not None:
                    win_disp = "ambiguous" if (win_cls.category == "ambiguous" and decision_category == "uncertain" and decision_reason in ("ollama_pending", "ollama_busy", "ollama_cooldown")) else decision_category
                    win_state_key = (cur_key, win_disp)
                    if win_state_key != self._last_logged_win:
                        self._last_logged_win = win_state_key
                        app_disp = (snap.app or "unknown")[:24]
                        title_disp = (snap.title or "untitled")[:90]
                        win_log_msg = f'{app_disp} | "{title_disp}" → {win_disp}'
                        win_log_lvl = "ok" if decision_category == "study" else ("warn" if decision_category == "distraction" else "info")
                if self._state == "monitoring":
                    sample_dt = dt if dt > 0 else self.config.window_poll_sec
                    hooks_to_run.extend(self._emit_internal_hook_locked("window_sample", {
                        "app": snap.app if snap else "",
                        "title": snap.title if snap else "",
                        "normalizedKey": cur_key,
                        "category": decision_category,
                        "state": self._state,
                        "dtSec": round(float(sample_dt), 3),
                        "epoch": cur_epoch,
                    }))
                    prev_seq = self._seq
                    h, should_release = self._apply_window_decision_locked(
                        decision_category, decision_reason, snap, now
                    )
                    hooks_to_run.extend(h)
                    for ev in reversed(self._events):
                        if ev.seq <= prev_seq:
                            break
                        if ev.type == "warn":
                            strike_log_msg = f"{ev.payload.get('strike')}/{ev.payload.get('maxStrikes')} warning popup shown ({ev.payload.get('app') or 'window'})"
                            break
                        if ev.type == "auto_pause_save":
                            strike_log_msg = f"{ev.payload.get('strike')}/{ev.payload.get('maxStrikes')} auto-paused & subtracted {ev.payload.get('subtractSec')}s ({ev.payload.get('app') or 'window'})"
                            break
                    release_camera = release_camera or should_release
            if win_log_msg:
                self._log.emit("WIN", win_log_msg, level=win_log_lvl)
            if strike_log_msg:
                self._log.emit("STRIKE", strike_log_msg, level="warn")
        elif state in ("monitoring", "paused_absent") and dt > 0:
            # Between window polls, continue tracking distracted/study/paused duration smoothly
            with self._lock:
                if self._state == "paused_absent":
                    hooks_to_run.extend(self._emit_internal_hook_locked("window_sample", {
                        "app": "",
                        "title": "",
                        "normalizedKey": "",
                        "category": "paused",
                        "state": "paused_absent",
                        "dtSec": round(float(dt), 3),
                        "epoch": self._window_epoch,
                    }))
                elif self._state == "monitoring":
                    snap_cur = self._active_snapshot
                    hooks_to_run.extend(self._emit_internal_hook_locked("window_sample", {
                        "app": snap_cur.app if snap_cur else "",
                        "title": snap_cur.title if snap_cur else "",
                        "normalizedKey": snap_cur.normalized_key if snap_cur else "",
                        "category": self._last_category,
                        "state": "monitoring",
                        "dtSec": round(float(dt), 3),
                        "epoch": self._window_epoch,
                    }))
                    if self._last_category == "distraction":
                        self._distracted_sec += dt
                        self._study_streak_sec = 0.0
                    elif self._last_category == "study":
                        self._study_streak_sec += dt
                        if self._strikes > 0 and self._study_streak_sec >= self.config.sustained_study_reset_sec:
                            self._strikes = 0
                            self._distracted_sec = 0.0

        if release_camera:
            self._classifier.unload_model()
            self._presence.release()
        if hooks_to_run:
            self._dispatch_hooks(hooks_to_run)
        # Immediate flush on state pauses, or dirty-gated 15s periodic checkpoint
        persist_reason = ""
        persist_force = False
        for _, payload in hooks_to_run:
            et = str(payload.get("type", ""))
            if et in ("auto_pause_absent", "auto_pause_save"):
                persist_reason = et
                persist_force = True
                break
        if not persist_reason:
            with self._lock:
                if self._state in ("monitoring", "paused_absent") and (now - self._last_checkpoint_ts) >= 15.0:
                    self._last_checkpoint_ts = now
                    persist_reason = "checkpoint"
                    persist_force = False
        if persist_reason:
            self._run_persist(persist_reason, persist_force)

    def _apply_presence_locked(
        self, pres: PresenceResult, now: float
    ) -> list[tuple[EventHook, dict[str, Any]]]:
        hooks: list[tuple[EventHook, dict[str, Any]]] = []
        if not pres.available or pres.present is None:
            return hooks

        if pres.present:
            self._absent_sec = 0.0
            if self._state == "paused_absent":
                self._return_sec += self.config.presence_poll_sec
                if self._return_sec >= self.config.return_resume_sec:
                    self._state = "monitoring"
                    self._return_sec = 0.0
                    self._last_tick_ts = now
                    hooks.extend(self._emit_event_locked("auto_resume_present", {}))
                    hooks.extend(self._emit_internal_hook_locked("state_change", {
                        "fromState": "paused_absent",
                        "toState": "monitoring",
                        "reason": "auto_resume_present",
                    }))
            else:
                self._return_sec = 0.0
        else:
            self._return_sec = 0.0
            if self._state == "monitoring":
                self._absent_sec += self.config.presence_poll_sec
                if self._absent_sec >= self.config.absent_pause_sec:
                    absent_total = int(round(self._absent_sec))
                    self._state = "paused_absent"
                    hooks.extend(
                        self._emit_event_locked("auto_pause_absent", {"absentSec": absent_total})
                    )
                    hooks.extend(self._emit_internal_hook_locked("state_change", {
                        "fromState": "monitoring",
                        "toState": "paused_absent",
                        "reason": "auto_pause_absent",
                    }))
        return hooks

    def _apply_window_decision_locked(
        self,
        category: str,
        reason: str,
        snap: WindowSnapshot | None,
        now: float,
    ) -> tuple[list[tuple[EventHook, dict[str, Any]]], bool]:
        hooks: list[tuple[EventHook, dict[str, Any]]] = []
        app = snap.app if snap else ""
        title = snap.title if snap else ""

        if category == "study":
            self._study_streak_sec += self.config.window_poll_sec
            if self._strikes > 0 and self._study_streak_sec >= self.config.sustained_study_reset_sec:
                self._strikes = 0
                self._distracted_sec = 0.0
            return hooks, False

        if category == "uncertain":
            # Calm neutral state: do not warn or advance strikes
            return hooks, False

        # category == "distraction"
        self._study_streak_sec = 0.0
        self._distracted_sec += self.config.window_poll_sec

        can_strike = (now - self._last_warning_ts) >= self.config.warning_cooldown_sec
        if not can_strike:
            return hooks, False

        self._last_warning_ts = now
        self._strikes += 1
        allow_hint = extract_allow_keyword(snap)

        if self._strikes < self.config.max_strikes:
            hooks.extend(
                self._emit_event_locked(
                    "warn",
                    {
                        "strike": self._strikes,
                        "maxStrikes": self.config.max_strikes,
                        "reason": reason[:140],
                        "app": app[:80],
                        "windowTitle": title[:200],
                        "allowHint": allow_hint,
                        "distractedSec": int(round(self._distracted_sec)),
                    },
                )
            )
            return hooks, False

        # Strike 3 (max_strikes) -> auto-pause, subtract distracted time, signal save!
        subtract_sec = max(0, int(round(self._distracted_sec)))
        self._state = "paused_strikes"
        hooks.extend(
            self._emit_event_locked(
                "auto_pause_save",
                {
                    "strike": self._strikes,
                    "maxStrikes": self.config.max_strikes,
                    "subtractSec": subtract_sec,
                    "reason": reason[:140],
                    "app": app[:80],
                    "windowTitle": title[:200],
                    "allowHint": allow_hint,
                },
            )
        )
        hooks.extend(self._emit_internal_hook_locked("session_stop", {
            "reason": "auto_pause_save",
            "subtractSec": subtract_sec,
        }))
        hooks.extend(self._emit_internal_hook_locked("state_change", {
            "fromState": "monitoring",
            "toState": "paused_strikes",
            "reason": "auto_pause_save",
        }))
        return hooks, True

    # ---- Read-only status & events ----

    def get_status(self, since_seq: int = 0) -> dict[str, Any]:
        with self._lock:
            evts = [e.to_dict() for e in self._events if e.seq > since_seq]
            snap = self._active_snapshot
            cam_avail = self._webcam_available
            if cam_avail is None:
                cam_avail = self._presence.backend_available
            extenders = list(self._status_extenders)
            status = {
                "ok": True,
                "state": self._state,
                "monitoring": self._state == "monitoring",
                "subject": self._subject,
                "chapter": self._chapter,
                "strikes": self._strikes,
                "maxStrikes": self.config.max_strikes,
                "distractedSec": int(round(self._distracted_sec)),
                "absentSec": int(round(self._absent_sec)),
                "notebookMode": self._notebook_mode,
                "webcamAvailable": bool(cam_avail),
                "activeApp": snap.app if snap else "",
                "activeTitle": snap.title if snap else "",
                "allowHint": extract_allow_keyword(snap),
                "allowlisted": sorted(self._runtime_allowlist)[-30:],
                "lastDecision": dict(self._last_decision),
                "seq": self._seq,
                "events": evts,
            }
        for ext in extenders:
            try:
                ext(status)
            except Exception:
                pass
        return status

    def get_health_info(self) -> dict[str, Any]:
        ollama = self._classifier.probe(force=False)
        with self._lock:
            cam_avail = self._webcam_available
            if cam_avail is None:
                cam_avail = self._presence.backend_available
            return {
                "ok": True,
                "ollamaOk": ollama["ollamaOk"],
                "ollamaModel": ollama["ollamaModel"],
                "visionEnabled": ollama["visionEnabled"],
                "installedModels": ollama["installedModels"],
                "webcamAvailable": bool(cam_avail),
                "monitoring": self._state == "monitoring",
                "state": self._state,
                "notebookMode": self._notebook_mode,
            }
