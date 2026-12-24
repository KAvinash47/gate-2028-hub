"""Always-on-top Hallmark dark floating desktop warning overlay (pure stdlib).

Uses tkinter + winsound + Win32 ctypes (WS_EX_TOOLWINDOW, HWND_TOPMOST) with
zero external dependencies and zero disk writes. Thread-safe and non-blocking:
all Tk work lives inside a single dedicated daemon thread driven by a Queue.
"""

from __future__ import annotations

import queue
import sys
import threading
from dataclasses import dataclass
from typing import Any, Callable

# Hallmark warm architectural dark palette
BG_CARD = "#1b1a17"
BG_SURFACE = "#25231f"
BG_BUTTON = "#2b2823"
BG_BUTTON_HOVER = "#38342d"
BORDER_SUBTLE = "#3a362f"
TEXT_PRIMARY = "#f2efe9"
TEXT_MUTED = "#bbb6ac"
TEXT_DIM = "#9d978c"

ACCENT_STRIKE1 = "#e09e38"  # Amber
ACCENT_STRIKE2 = "#d95a3d"  # Signal orange-red
ACCENT_STRIKE3 = "#d44638"  # Red
ACCENT_ABSENT = "#58a6a0"   # Calm teal-slate

# Win32 window style constants
GWL_EXSTYLE = -20
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_TOPMOST = 0x00000008
WS_EX_NOACTIVATE = 0x08000000
HWND_TOPMOST = -1
SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOACTIVATE = 0x0010
SWP_SHOWWINDOW = 0x0040
FLASHW_CAPTION = 0x00000001
FLASHW_TRAY = 0x00000002

# Pleasant, crisp non-jarring chimes: list of (freq_hz, duration_ms); freq=0 => pause
CHIME_PATTERNS: dict[str, tuple[tuple[int, int], ...]] = {
    "strike1": ((587, 110),),                                    # Soft single D5
    "strike2": ((740, 110), (0, 60), (880, 150)),                # Distinct F#5 -> A5
    "strike3": ((659, 120), (0, 55), (523, 120), (0, 55), (392, 220)),  # Gentle E5 -> C5 -> G4
}

SoundFn = Callable[[str], None]


@dataclass(frozen=True)
class PopupSpec:
    kind: str  # "strike1" | "strike2" | "strike3" | "absent"
    title: str
    app: str
    reason: str
    subtract_sec: int = 0
    absent_sec: int = 0
    auto_dismiss_ms: int = 0
    position: str = "bottom_right"  # "bottom_right" | "center_top"
    accent: str = ACCENT_STRIKE1
    width: int = 384
    height: int = 198
    is_preview: bool = False


def build_popup_spec(ev: dict[str, Any]) -> PopupSpec | None:
    """Convert a ProctorEngine event dict into a PopupSpec (pure, easily testable)."""
    if not isinstance(ev, dict):
        return None
    ev_type = str(ev.get("type", ""))
    app = " ".join(str(ev.get("app", "") or "").strip().split())[:48]
    title_raw = " ".join(str(ev.get("windowTitle", "") or "").strip().split())[:96]
    reason = " ".join(str(ev.get("reason", "") or "").strip().split())[:120]

    if not reason and title_raw:
        reason = title_raw

    if ev_type == "warn":
        strike = max(1, int(ev.get("strike") or 1))
        max_s = max(strike, int(ev.get("maxStrikes") or 3))
        if strike >= 2:
            return PopupSpec(
                kind="strike2",
                title=f"Final Warning ({strike}/{max_s}) — Next strike pauses & saves!",
                app=app or "distraction",
                reason=reason or "Distraction detected",
                auto_dismiss_ms=0,  # stays visible until clicked or returned to study
                position="center_top",
                accent=ACCENT_STRIKE2,
                width=404,
                height=204,
            )
        return PopupSpec(
            kind="strike1",
            title=f"Distraction Detected ({strike}/{max_s})",
            app=app or "distraction",
            reason=reason or "Distraction detected",
            auto_dismiss_ms=12000,
            position="bottom_right",
            accent=ACCENT_STRIKE1,
            width=384,
            height=196,
        )

    if ev_type == "auto_pause_save":
        strike = max(1, int(ev.get("strike") or ev.get("maxStrikes") or 3))
        max_s = max(strike, int(ev.get("maxStrikes") or 3))
        sub_sec = max(0, int(ev.get("subtractSec") or 0))
        return PopupSpec(
            kind="strike3",
            title=f"Session Paused & Saved ({strike}/{max_s})",
            app=app or "distraction",
            reason=reason or "Distraction limit reached",
            subtract_sec=sub_sec,
            auto_dismiss_ms=0,  # strictly stays visible until user clicks OK
            position="center_top",
            accent=ACCENT_STRIKE3,
            width=404,
            height=206,
        )

    if ev_type == "auto_pause_absent":
        absent_sec = max(0, int(ev.get("absentSec") or 0))
        detail = (
            f"No presence detected for {absent_sec}s. Come back to auto-resume."
            if absent_sec > 0
            else "No presence detected. Come back to auto-resume."
        )
        return PopupSpec(
            kind="absent",
            title="Stepped away — timer auto-paused",
            app="presence",
            reason=detail,
            absent_sec=absent_sec,
            auto_dismiss_ms=0,  # dismisses automatically on auto_resume_present
            position="bottom_right",
            accent=ACCENT_ABSENT,
            width=366,
            height=96,
        )

    return None


def _default_play_chime(kind: str) -> None:
    pattern = CHIME_PATTERNS.get(kind)
    if not pattern or sys.platform != "win32":
        return

    def _worker() -> None:
        try:
            import time
            import winsound

            for freq, dur_ms in pattern:
                if freq <= 0:
                    time.sleep(dur_ms / 1000.0)
                else:
                    winsound.Beep(int(freq), int(dur_ms))
        except Exception:
            pass

    threading.Thread(target=_worker, name="proctor-chime", daemon=True).start()


def _apply_win32_overlay_flags(hwnd: int, flash: bool = False) -> None:
    """Apply WS_EX_TOOLWINDOW + HWND_TOPMOST (no Alt+Tab clutter, floats over fullscreen video)."""
    if sys.platform != "win32" or not hwnd:
        return
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.windll.user32
        get_long = getattr(user32, "GetWindowLongPtrW", user32.GetWindowLongW)
        set_long = getattr(user32, "SetWindowLongPtrW", user32.SetWindowLongW)
        get_long.argtypes = [wintypes.HWND, ctypes.c_int]
        get_long.restype = ctypes.c_ssize_t
        set_long.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_ssize_t]
        set_long.restype = ctypes.c_ssize_t

        ex_style = int(get_long(hwnd, GWL_EXSTYLE))
        ex_style = (ex_style | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE)
        set_long(hwnd, GWL_EXSTYLE, ex_style)

        user32.SetWindowPos(
            hwnd,
            wintypes.HWND(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        )

        if flash:
            class FLASHWINFO(ctypes.Structure):
                _fields_ = [
                    ("cbSize", wintypes.UINT),
                    ("hwnd", wintypes.HWND),
                    ("dwFlags", wintypes.DWORD),
                    ("uCount", wintypes.UINT),
                    ("dwTimeout", wintypes.DWORD),
                ]

            info = FLASHWINFO(
                cbSize=ctypes.sizeof(FLASHWINFO),
                hwnd=hwnd,
                dwFlags=FLASHW_CAPTION | FLASHW_TRAY,
                uCount=3,
                dwTimeout=220,
            )
            user32.FlashWindowEx(ctypes.byref(info))
    except Exception:
        pass


def _reassert_topmost(hwnd: int) -> None:
    if sys.platform != "win32" or not hwnd:
        return
    try:
        import ctypes
        from ctypes import wintypes

        ctypes.windll.user32.SetWindowPos(
            hwnd,
            wintypes.HWND(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
        )
    except Exception:
        pass


class DesktopNotifier:
    """Thread-safe always-on-top desktop warning overlay backed by a single Tk daemon thread."""

    def __init__(
        self,
        engine: Any = None,
        enabled: bool = True,
        sound_enabled: bool = True,
        sound_fn: SoundFn | None = None,
        ui_dispatch_fn: Callable[[str, Any], None] | None = None,
    ) -> None:
        self._engine = engine
        self._enabled = bool(enabled)
        self._sound_enabled = bool(sound_enabled)
        self._sound_fn = sound_fn or _default_play_chime
        self._ui_dispatch_fn = ui_dispatch_fn  # Optional hook for headless unit tests

        self._lock = threading.Lock()
        self._queue: queue.Queue[tuple[str, Any]] = queue.Queue()
        self._thread: threading.Thread | None = None
        self._started = False
        self._available = bool(enabled)
        self._stopping = False
        self._attached = False
        self._preview_done = threading.Event()

        # Owned strictly by the Tk thread
        self._root: Any = None
        self._win: Any = None
        self._hwnd: int = 0
        self._active_kind: str = ""
        self._after_ids: list[str] = []

    @property
    def enabled(self) -> bool:
        return self._enabled

    @property
    def available(self) -> bool:
        return self._available

    def attach(self, engine: Any) -> None:
        """Subscribe to ProctorEngine lifecycle/warning hooks cleanly."""
        self._engine = engine
        if self._attached or engine is None:
            return
        self._attached = True
        for ev_type in ("warn", "auto_pause_save", "auto_pause_absent", "auto_resume_present"):
            engine.register_hook(ev_type, self.handle_event)

    def handle_event(self, ev: dict[str, Any]) -> None:
        """Non-blocking hook callback invoked by ProctorEngine."""
        if not self._enabled or not isinstance(ev, dict):
            return
        ev_type = str(ev.get("type", ""))
        if ev_type == "auto_resume_present":
            self.dismiss(only_kind="absent")
            return
        spec = build_popup_spec(ev)
        if spec is None:
            return
        self._enqueue("show", spec)
        if self._sound_enabled and spec.kind in CHIME_PATTERNS:
            try:
                self._sound_fn(spec.kind)
            except Exception:
                pass

    def show_preview(self, strike: int = 2, auto_close_ms: int = 12000) -> bool:
        """Display a preview floating card (used by --test-popup). Returns True if queued."""
        if not self._enabled:
            return False
        self._preview_done.clear()
        ev: dict[str, Any]
        if strike >= 3:
            ev = {
                "type": "auto_pause_save",
                "strike": 3,
                "maxStrikes": 3,
                "subtractSec": 42,
                "app": "chrome",
                "windowTitle": "Instagram Reels - Google Chrome",
                "reason": "Preview: Reels distraction limit reached",
            }
        elif strike == 1:
            ev = {
                "type": "warn",
                "strike": 1,
                "maxStrikes": 3,
                "app": "chrome",
                "windowTitle": "YouTube Shorts - Google Chrome",
                "reason": "Preview: Watching short-form entertainment video",
            }
        else:
            ev = {
                "type": "warn",
                "strike": 2,
                "maxStrikes": 3,
                "app": "chrome",
                "windowTitle": "Instagram Reels - Google Chrome",
                "reason": "Preview: Scrolling Reels during Computer Networks block",
            }
        base = build_popup_spec(ev)
        if base is None:
            return False
        spec = PopupSpec(
            kind=base.kind,
            title=base.title,
            app=base.app,
            reason=base.reason,
            subtract_sec=base.subtract_sec,
            absent_sec=base.absent_sec,
            auto_dismiss_ms=max(0, int(auto_close_ms)),
            position=base.position,
            accent=base.accent,
            width=base.width,
            height=base.height,
            is_preview=True,
        )
        self._enqueue("show", spec)
        if self._sound_enabled and spec.kind in CHIME_PATTERNS:
            try:
                self._sound_fn(spec.kind)
            except Exception:
                pass
        return True

    def wait_preview_closed(self, timeout_sec: float = 15.0) -> bool:
        return self._preview_done.wait(timeout=max(0.1, float(timeout_sec)))

    def dismiss(self, only_kind: str = "") -> None:
        if not self._enabled:
            return
        self._enqueue("dismiss", only_kind)

    def shutdown(self) -> None:
        with self._lock:
            self._stopping = True
            t = self._thread
        if self._ui_dispatch_fn is not None:
            return
        if t is not None and t.is_alive():
            self._queue.put(("quit", None))
            t.join(timeout=2.0)

    # ---- Action callbacks (safe from UI thread; invoke engine without blocking UI) ----

    def trigger_back_to_study(self) -> None:
        self.dismiss()

    def trigger_this_is_study(self) -> None:
        eng = self._engine
        self.dismiss()
        if eng is None:
            return

        def _do() -> None:
            try:
                if hasattr(eng, "allow_current"):
                    eng.allow_current(persistent=False)
                elif hasattr(eng, "allow_keyword"):
                    eng.allow_keyword(keyword="", persistent=False)
            except Exception:
                pass

        if self._ui_dispatch_fn is not None:
            _do()
        else:
            threading.Thread(target=_do, name="proctor-ui-allow", daemon=True).start()

    def trigger_pause(self) -> None:
        eng = self._engine
        self.dismiss()
        if eng is None:
            return

        def _do() -> None:
            try:
                if hasattr(eng, "trigger_manual_pause"):
                    eng.trigger_manual_pause()
                elif hasattr(eng, "stop"):
                    eng.stop()
            except Exception:
                pass

        if self._ui_dispatch_fn is not None:
            _do()
        else:
            threading.Thread(target=_do, name="proctor-ui-pause", daemon=True).start()

    # ---- Queue & dedicated Tk daemon thread ----

    def _enqueue(self, cmd: str, payload: Any) -> None:
        if self._ui_dispatch_fn is not None:
            self._ui_dispatch_fn(cmd, payload)
            return
        if not self._available:
            return
        self._ensure_thread()
        if not self._available:
            return
        self._queue.put((cmd, payload))

    def _ensure_thread(self) -> None:
        with self._lock:
            if self._started or self._stopping:
                return
            self._started = True
            t = threading.Thread(target=self._run_tk_thread, name="proctor-notifier-ui", daemon=True)
            self._thread = t
            t.start()

    def _run_tk_thread(self) -> None:
        try:
            import tkinter as tk

            root = tk.Tk()
            root.withdraw()
            root.title("GATE 2028 Study Proctor")
            self._root = root
        except Exception:
            self._available = False
            self._preview_done.set()
            return

        def _drain() -> None:
            if self._stopping:
                self._destroy_window_ui(signal_preview=True)
                try:
                    root.quit()
                except Exception:
                    pass
                return

            try:
                while True:
                    cmd, payload = self._queue.get_nowait()
                    if cmd == "show" and isinstance(payload, PopupSpec):
                        self._show_popup_ui(tk, payload)
                    elif cmd == "dismiss":
                        target_kind = str(payload or "")
                        if not target_kind or self._active_kind == target_kind:
                            self._destroy_window_ui(signal_preview=True)
                    elif cmd == "quit":
                        self._stopping = True
                        self._destroy_window_ui(signal_preview=True)
                        try:
                            root.quit()
                        except Exception:
                            pass
                        return
            except queue.Empty:
                pass
            except Exception:
                pass

            try:
                root.after(80, _drain)
            except Exception:
                return

        try:
            root.after(40, _drain)
            root.mainloop()
        except Exception:
            self._available = False
        finally:
            self._destroy_window_ui(signal_preview=True)
            self._root = None
            self._win = None
            try:
                root.destroy()
            except Exception:
                pass
            try:
                del root
            except Exception:
                pass
            import gc

            gc.collect()
            self._preview_done.set()

    def _cancel_timers_ui(self) -> None:
        root = self._root
        if root is None:
            self._after_ids.clear()
            return
        for aid in self._after_ids:
            try:
                root.after_cancel(aid)
            except Exception:
                pass
        self._after_ids.clear()

    def _destroy_window_ui(self, signal_preview: bool = False) -> None:
        self._cancel_timers_ui()
        win = self._win
        was_active = bool(self._active_kind)
        self._win = None
        self._hwnd = 0
        self._active_kind = ""
        if win is not None:
            try:
                win.destroy()
            except Exception:
                pass
        if signal_preview and was_active:
            self._preview_done.set()

    def _compute_position_ui(self, spec: PopupSpec) -> tuple[int, int]:
        root = self._root
        screen_w = int(root.winfo_screenwidth() or 1280)
        screen_h = int(root.winfo_screenheight() or 720)
        if spec.position == "center_top":
            x = max(12, (screen_w - spec.width) // 2)
            y = 28
            return (x, y)
        # bottom_right with comfortable margin above Windows taskbar
        x = max(12, screen_w - spec.width - 20)
        y = max(12, screen_h - spec.height - 64)
        return (x, y)

    def _show_popup_ui(self, tk_mod: Any, spec: PopupSpec) -> None:
        root = self._root
        if root is None:
            return
        # Single-instance replacement: smoothly close any existing card first
        self._destroy_window_ui(signal_preview=False)

        win = tk_mod.Toplevel(root)
        win.withdraw()
        win.overrideredirect(True)
        win.configure(bg=spec.accent)
        try:
            win.attributes("-topmost", True)
        except Exception:
            pass

        x, y = self._compute_position_ui(spec)
        win.geometry(f"{spec.width}x{spec.height}+{x}+{y}")

        # 2px accent border framing warm dark Hallmark card
        card = tk_mod.Frame(win, bg=BG_CARD, bd=0, highlightthickness=0)
        card.pack(fill="both", expand=True, padx=2, pady=2)

        # Header row
        header = tk_mod.Frame(card, bg=BG_CARD)
        header.pack(fill="x", padx=14, pady=(12, 6))

        dot = tk_mod.Canvas(header, width=10, height=10, bg=BG_CARD, highlightthickness=0, bd=0)
        dot.create_oval(1, 1, 9, 9, fill=spec.accent, outline="")
        dot.pack(side="left", padx=(0, 8), pady=2)

        title_lbl = tk_mod.Label(
            header,
            text=spec.title,
            bg=BG_CARD,
            fg=TEXT_PRIMARY,
            font=("Segoe UI", 10, "bold"),
            anchor="w",
            justify="left",
        )
        title_lbl.pack(side="left", fill="x", expand=True)

        close_btn = tk_mod.Label(
            header,
            text="×",
            bg=BG_CARD,
            fg=TEXT_DIM,
            font=("Segoe UI", 13, "bold"),
            cursor="hand2",
            padx=4,
        )
        close_btn.pack(side="right")
        close_btn.bind("<Button-1>", lambda _e: self._destroy_window_ui(signal_preview=True))
        close_btn.bind("<Enter>", lambda _e: close_btn.configure(fg=TEXT_PRIMARY))
        close_btn.bind("<Leave>", lambda _e: close_btn.configure(fg=TEXT_DIM))

        if spec.kind == "absent":
            msg = tk_mod.Label(
                card,
                text=spec.reason,
                bg=BG_CARD,
                fg=TEXT_MUTED,
                font=("Segoe UI", 9),
                anchor="w",
                justify="left",
                wraplength=spec.width - 34,
            )
            msg.pack(fill="x", padx=16, pady=(0, 10))
        else:
            # App chip + concise reason body
            info_box = tk_mod.Frame(card, bg=BG_SURFACE, highlightthickness=1, highlightbackground=BORDER_SUBTLE)
            info_box.pack(fill="both", expand=True, padx=14, pady=(2, 10))

            app_row = tk_mod.Frame(info_box, bg=BG_SURFACE)
            app_row.pack(fill="x", padx=10, pady=(8, 2))
            tk_mod.Label(
                app_row,
                text="APP",
                bg=BG_SURFACE,
                fg=spec.accent,
                font=("Segoe UI", 7, "bold"),
            ).pack(side="left", padx=(0, 6))
            tk_mod.Label(
                app_row,
                text=(spec.app or "unknown").upper(),
                bg=BG_SURFACE,
                fg=TEXT_PRIMARY,
                font=("Segoe UI", 8, "bold"),
                anchor="w",
            ).pack(side="left")

            body_text = spec.reason
            if spec.kind == "strike3" and spec.subtract_sec > 0:
                body_text = f"{body_text}\nSubtracted {spec.subtract_sec}s distracted time."

            tk_mod.Label(
                info_box,
                text=body_text,
                bg=BG_SURFACE,
                fg=TEXT_MUTED,
                font=("Segoe UI", 9),
                anchor="nw",
                justify="left",
                wraplength=spec.width - 56,
            ).pack(fill="both", expand=True, padx=10, pady=(2, 8))

            # Action buttons row
            btn_row = tk_mod.Frame(card, bg=BG_CARD)
            btn_row.pack(fill="x", padx=14, pady=(0, 12))

            def _make_btn(parent: Any, label: str, command: Callable[[], None], primary: bool = False) -> Any:
                bg = spec.accent if primary else BG_BUTTON
                fg = "#121210" if primary else TEXT_PRIMARY
                hover_bg = spec.accent if primary else BG_BUTTON_HOVER
                b = tk_mod.Button(
                    parent,
                    text=label,
                    command=command,
                    bg=bg,
                    fg=fg,
                    activebackground=hover_bg,
                    activeforeground=fg,
                    relief="flat",
                    bd=0,
                    highlightthickness=0 if primary else 1,
                    highlightbackground=BORDER_SUBTLE,
                    font=("Segoe UI", 9, "bold" if primary else "normal"),
                    cursor="hand2",
                    padx=10,
                    pady=5,
                )
                if not primary:
                    b.bind("<Enter>", lambda _e: b.configure(bg=hover_bg))
                    b.bind("<Leave>", lambda _e: b.configure(bg=bg))
                return b

            if spec.kind == "strike3":
                ok_btn = _make_btn(
                    btn_row,
                    "OK",
                    lambda: self._destroy_window_ui(signal_preview=True),
                    primary=True,
                )
                ok_btn.pack(side="right", ipadx=14)
            else:
                pause_lbl = "Pause Now" if spec.kind == "strike2" else "Pause"
                b_back = _make_btn(
                    btn_row,
                    "Back to Study",
                    lambda: (
                        self.trigger_back_to_study()
                        if not spec.is_preview
                        else self._destroy_window_ui(signal_preview=True)
                    ),
                    primary=True,
                )
                b_allow = _make_btn(
                    btn_row,
                    "This IS Study",
                    lambda: (
                        self.trigger_this_is_study()
                        if not spec.is_preview
                        else self._destroy_window_ui(signal_preview=True)
                    ),
                )
                b_pause = _make_btn(
                    btn_row,
                    pause_lbl,
                    lambda: (
                        self.trigger_pause()
                        if not spec.is_preview
                        else self._destroy_window_ui(signal_preview=True)
                    ),
                )
                b_back.pack(side="left", fill="x", expand=True, padx=(0, 6))
                b_allow.pack(side="left", fill="x", expand=True, padx=(0, 6))
                b_pause.pack(side="left", fill="x", expand=True)

        self._win = win
        self._active_kind = spec.kind

        win.update_idletasks()
        win.deiconify()
        try:
            win.lift()
            win.attributes("-topmost", True)
        except Exception:
            pass

        # Apply Win32 WS_EX_TOOLWINDOW + HWND_TOPMOST + gentle flash
        hwnd = 0
        if sys.platform == "win32":
            try:
                import ctypes

                parent_hwnd = int(ctypes.windll.user32.GetParent(win.winfo_id()) or 0)
                hwnd = parent_hwnd or int(win.winfo_id())
                _apply_win32_overlay_flags(hwnd, flash=(spec.kind in ("strike1", "strike2", "strike3")))
            except Exception:
                hwnd = 0
        self._hwnd = hwnd

        # Keep floating gently above fullscreen videos/Reels while open
        def _keep_top() -> None:
            if self._win is not win:
                return
            try:
                win.lift()
                if self._hwnd:
                    _reassert_topmost(self._hwnd)
                aid = root.after(1500, _keep_top)
                self._after_ids.append(aid)
            except Exception:
                pass

        self._after_ids.append(root.after(1500, _keep_top))

        # Auto-dismiss Strike 1 (or preview) if timer expires
        if spec.auto_dismiss_ms > 0:
            self._after_ids.append(
                root.after(spec.auto_dismiss_ms, lambda: self._destroy_window_ui(signal_preview=True))
            )

        # For live Strike 1/2 warnings, also auto-dismiss as soon as user genuinely returns to study
        if spec.kind in ("strike1", "strike2") and not spec.is_preview and self._engine is not None:
            def _watch_return_to_study() -> None:
                if self._win is not win:
                    return
                try:
                    st = self._engine.get_status(since_seq=0)
                    last_cat = str((st.get("lastDecision") or {}).get("category", ""))
                    if st.get("state") == "monitoring" and last_cat == "study":
                        self._destroy_window_ui(signal_preview=True)
                        return
                except Exception:
                    pass
                try:
                    self._after_ids.append(root.after(1800, _watch_return_to_study))
                except Exception:
                    pass

            self._after_ids.append(root.after(2000, _watch_return_to_study))
