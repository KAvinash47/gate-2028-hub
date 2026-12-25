#!/usr/bin/env python3
"""CLI entrypoint for GATE 2028 Hub Local AI Study Proctor."""

from __future__ import annotations

import argparse
import signal
import sys
import threading
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from proctor import VERSION  # noqa: E402
from proctor.activity_log import ACTIVITY_LOG, enable_windows_vt, set_console_title  # noqa: E402
from proctor.config import load_config  # noqa: E402
from proctor.draft_store import DraftStore  # noqa: E402
from proctor.engine import ProctorEngine  # noqa: E402
from proctor.notifier import DesktopNotifier  # noqa: E402
from proctor.presence import WebcamPresenceDetector  # noqa: E402
from proctor.server import create_server, get_memory_mb  # noqa: E402
from proctor.timeline import TimelineTracker  # noqa: E402
from proctor.vision_ollama import OllamaClassifier  # noqa: E402
from proctor.window_tracker import Win32WindowProvider  # noqa: E402


def _safe_print(msg: str) -> None:
    if sys.stdout is None:
        return
    try:
        print(msg, flush=True)
    except Exception:
        pass


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="GATE 2028 Local AI Study Proctor (100% local, RAM-only)")
    p.add_argument("--host", default="", help="Loopback bind host (default: 127.0.0.1)")
    p.add_argument("--port", type=int, default=0, help="Loopback port (default: 8789)")
    p.add_argument("--config", default="", help="Optional path to proctor_config.json")
    p.add_argument("--no-webcam", action="store_true", help="Disable webcam presence detection")
    p.add_argument("--no-ollama", action="store_true", help="Disable Ollama AI classification")
    p.add_argument("--no-popup", action="store_true", help="Disable always-on-top desktop warning popups")
    p.add_argument("--no-sound", action="store_true", help="Disable chime sounds on warning popups")
    p.add_argument("--test-popup", action="store_true", help="Preview Strike 2 floating desktop warning card and exit")
    p.add_argument(
        "--test-popup-strike",
        type=int,
        choices=(1, 2, 3),
        default=2,
        help="Strike level to preview with --test-popup (default: 2)",
    )
    p.add_argument(
        "--test-popup-timeout",
        type=float,
        default=12.0,
        help="Auto-close timeout in seconds for --test-popup (default: 12)",
    )
    p.add_argument("--model", default="", help="Override Ollama model name")
    p.add_argument(
        "--auto-exit-idle",
        type=float,
        default=None,
        help="Auto-exit cleanly after N continuous seconds idle (0 = disabled)",
    )
    return p.parse_args()


def main() -> int:
    args = parse_args()
    enable_windows_vt()
    set_console_title("GATE 2028 — AI Study Proctor Live Log")
    cfg_path = Path(args.config) if args.config else None
    cfg = load_config(cfg_path)

    if args.host in ("127.0.0.1", "localhost", "::1"):
        cfg.host = args.host
    if args.port:
        cfg.port = int(args.port)
    if args.no_webcam:
        cfg.webcam_enabled = False
    if args.no_ollama:
        cfg.vision_enabled = False
    if args.no_popup:
        cfg.desktop_popups = False
    if args.no_sound:
        cfg.popup_sound = False
    if args.model:
        cfg.ollama_model = args.model.strip()
    if args.auto_exit_idle is not None:
        cfg.auto_exit_idle_sec = max(0.0, min(3600.0, float(args.auto_exit_idle)))

    if args.test_popup:
        preview_notifier = DesktopNotifier(
            engine=None,
            enabled=cfg.desktop_popups,
            sound_enabled=cfg.popup_sound,
        )
        timeout_sec = max(0.5, min(120.0, float(args.test_popup_timeout)))
        if preview_notifier.show_preview(strike=int(args.test_popup_strike), auto_close_ms=int(timeout_sec * 1000)):
            _safe_print(f"Showing Strike {args.test_popup_strike}/3 desktop popup preview (auto-close in {timeout_sec:.1f}s)...")
            preview_notifier.wait_preview_closed(timeout_sec=timeout_sec + 2.0)
        else:
            _safe_print("Desktop popups disabled (--no-popup or headless environment).")
        preview_notifier.shutdown()
        return 0

    window_provider = Win32WindowProvider()
    presence = WebcamPresenceDetector(enabled=cfg.webcam_enabled, camera_index=cfg.webcam_index)
    classifier = OllamaClassifier(cfg)
    server_holder: list = []
    exit_reason: list[str] = []

    def _on_idle_exit() -> None:
        exit_reason.append("idle")
        if server_holder:
            threading.Thread(target=server_holder[0].shutdown, daemon=True).start()

    engine = ProctorEngine(
        config=cfg,
        window_provider=window_provider,
        presence_detector=presence,
        classifier=classifier,
        config_path=cfg_path,
        on_idle_exit=_on_idle_exit,
    )
    notifier = DesktopNotifier(
        engine=engine,
        enabled=cfg.desktop_popups,
        sound_enabled=cfg.popup_sound,
    )
    notifier.attach(engine)
    timeline = TimelineTracker()
    timeline.attach(engine)
    draft_store = DraftStore()
    draft_store.prune_stale()

    persist_state = {"draft_ver": -1, "log_seq": -1, "last_log_ts": 0.0}

    def _persist_callback(reason: str, force_flush: bool) -> None:
        import time as _t

        now_mono = _t.monotonic()
        st = str(engine.get_status(0).get("state", "idle"))
        st_lbl = "paused" if st == "idle" else st
        d_ver = timeline.get_dirty_version()
        if force_flush or d_ver != persist_state["draft_ver"]:
            draft = timeline.export_draft(state_label=st_lbl, force_flush=force_flush)
            if draft is not None:
                if draft_store.save_active_draft(draft) is not None:
                    persist_state["draft_ver"] = d_ver
        l_seq = ACTIVITY_LOG.get_latest_seq()
        if (force_flush or (now_mono - persist_state["last_log_ts"]) >= 30.0) and l_seq != persist_state["log_seq"]:
            sid = timeline.get_session_id() or ACTIVITY_LOG.get_session_id()
            snap = ACTIVITY_LOG.snapshot_entries(session_id=sid)
            if snap.get("entries") and draft_store.save_last_log(snap) is not None:
                persist_state["log_seq"] = l_seq
                persist_state["last_log_ts"] = now_mono

    engine.set_persist_callback(_persist_callback)

    ollama_info = classifier.probe(force=True)
    server = create_server(engine, host=cfg.host, port=cfg.port, timeline=timeline, draft_store=draft_store)
    server_holder.append(server)

    _safe_print(f"GATE 2028 Local AI Study Proctor v{VERSION}")
    _safe_print(f"  Listening : http://{cfg.host}:{cfg.port}")
    _safe_print(f"  Window API: {'Win32 ctypes ready' if window_provider.available else 'unavailable'}")
    _safe_print(f"  Webcam    : {'ready (RAM-only, released when idle)' if presence.backend_available else 'disabled/unavailable'}")
    popup_lbl = (
        f"enabled (always-on-top, sound {'ON' if cfg.popup_sound else 'OFF'})"
        if cfg.desktop_popups
        else "disabled (--no-popup)"
    )
    _safe_print(f"  Popups    : {popup_lbl}")
    if ollama_info["ollamaOk"]:
        mode_lbl = "VISION" if ollama_info["visionEnabled"] else "text-only fallback"
        _safe_print(f"  Ollama AI : connected ({ollama_info['ollamaModel']} [{mode_lbl}])")
    else:
        _safe_print("  Ollama AI : offline (running Layer 1 rules + Layer 2 presence only)")
    if cfg.auto_exit_idle_sec > 0:
        _safe_print(f"  Auto-exit : after {int(cfg.auto_exit_idle_sec)}s continuously idle")
    _safe_print(f"  Memory    : {get_memory_mb()} MB RSS | Privacy: 0 images ever saved to disk")
    _safe_print("Press Ctrl+C to stop.\n")
    ACTIVITY_LOG.emit(
        "SYS",
        f"Proctor v{VERSION} listening on http://{cfg.host}:{cfg.port} | "
        + (f"Ollama: {ollama_info['ollamaModel']}" if ollama_info["ollamaOk"] else "Ollama: offline (rules mode)"),
        level="ok",
    )
    engine.start_loop()

    def _handle_stop(signum, frame):  # noqa: ARG001
        raise KeyboardInterrupt

    signal.signal(signal.SIGINT, _handle_stop)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _handle_stop)

    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        _safe_print("\nShutting down cleanly (releasing webcam)...")
    finally:
        if exit_reason:
            _safe_print("\nIdle timeout reached — shutting down cleanly (0 MB RAM).")
        notifier.shutdown()
        engine.shutdown()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
