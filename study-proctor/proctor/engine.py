"""Extensible plugin-style state machine for Local AI Study Proctor."""

from __future__ import annotations

import collections
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable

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
    ) -> None:
        self.config = config
        self._window_provider = window_provider
        self._presence = presence_detector
        self._classifier = classifier
        self._now = time_fn or time.monotonic
        self._wall_now = wall_time_fn or time.time
        self._config_path = config_path
        self._on_idle_exit = on_idle_exit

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

        self._seq = 0
        self._events: collections.deque[ProctorEvent] = collections.deque(maxlen=200)
        self._hooks: dict[str, list[EventHook]] = {}

    # ---- Plugin hook registry (extensible for posture, analytics, OCR, MCP export) ----

    def register_hook(self, event_type: str, callback: EventHook) -> None:
        with self._lock:
            self._hooks.setdefault(event_type, []).append(callback)

    def _emit_event_locked(self, event_type: str, payload: dict[str, Any]) -> list[tuple[EventHook, dict[str, Any]]]:
        self._seq += 1
        evt = ProctorEvent(seq=self._seq, type=event_type, ts=round(self._wall_now(), 3), payload=payload)
        self._events.append(evt)
        evt_dict = evt.to_dict()
        callbacks = list(self._hooks.get(event_type, ())) + list(self._hooks.get("*", ()))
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
            self._state = "idle"
            self._window_epoch += 1
            epoch = self._window_epoch
            t = self._thread
            self._thread = None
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

    def start(self, subject: str = "", chapter: str = "", notebook_mode: bool | None = None) -> dict[str, Any]:
        now = self._now()
        with self._lock:
            self._state = "monitoring"
            self._ever_started = True
            self._idle_since_ts = None
            self._last_activity_ts = now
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
            self._last_decision = {
                "category": "study",
                "reason": "Monitoring started",
                "source": "engine",
                "confidence": 1.0,
            }
            nb = self._notebook_mode
        if nb:
            self._presence.release()
        return self.get_status(since_seq=0)

    def stop(self) -> dict[str, Any]:
        now = self._now()
        with self._lock:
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
        # Invalidate in-flight AI work, release webcam & free Ollama VRAM immediately
        self._classifier.set_active_window_epoch(epoch)
        self._classifier.unload_model()
        self._presence.release()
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
        self._classifier.set_active_window_epoch(epoch)
        self._classifier.unload_model()
        self._presence.release()
        if hooks_to_run:
            self._dispatch_hooks(hooks_to_run)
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
            if self._state != "idle" or self._idle_exit_triggered:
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
                if state == "idle" and limit > 0.0 and not self._idle_exit_triggered:
                    ref_ts = self._idle_since_ts if self._idle_since_ts is not None else self._last_activity_ts
                    if self._last_activity_ts > ref_ts:
                        ref_ts = self._last_activity_ts
                    if (now - ref_ts) >= limit:
                        self._idle_exit_triggered = True
                        fire_idle_exit = True
                if not fire_idle_exit:
                    return
        if fire_idle_exit:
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
            with self._lock:
                self._webcam_available = pres.available
                if self._state in ("monitoring", "paused_absent") and not self._notebook_mode:
                    hooks_to_run.extend(self._apply_presence_locked(pres, now))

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

            with self._lock:
                self._active_snapshot = snap
                self._last_category = decision_category
                self._last_decision = {
                    "category": decision_category,
                    "reason": decision_reason,
                    "source": decision_source,
                    "confidence": round(float(decision_conf), 2),
                }
                if self._state == "monitoring":
                    h, should_release = self._apply_window_decision_locked(
                        decision_category, decision_reason, snap, now
                    )
                    hooks_to_run.extend(h)
                    release_camera = release_camera or should_release
        elif state == "monitoring" and dt > 0:
            # Between window polls, continue tracking distracted/study duration smoothly
            with self._lock:
                if self._state == "monitoring":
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
        return hooks, True

    # ---- Read-only status & events ----

    def get_status(self, since_seq: int = 0) -> dict[str, Any]:
        with self._lock:
            evts = [e.to_dict() for e in self._events if e.seq > since_seq]
            snap = self._active_snapshot
            cam_avail = self._webcam_available
            if cam_avail is None:
                cam_avail = self._presence.backend_available
            return {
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
