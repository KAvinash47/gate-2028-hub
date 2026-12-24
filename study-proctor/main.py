#!/usr/bin/env python3
"""CLI entrypoint for GATE 2028 Hub Local AI Study Proctor."""

from __future__ import annotations

import argparse
import signal
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from proctor import VERSION  # noqa: E402
from proctor.config import load_config  # noqa: E402
from proctor.engine import ProctorEngine  # noqa: E402
from proctor.presence import WebcamPresenceDetector  # noqa: E402
from proctor.server import create_server, get_memory_mb  # noqa: E402
from proctor.vision_ollama import OllamaClassifier  # noqa: E402
from proctor.window_tracker import Win32WindowProvider  # noqa: E402


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="GATE 2028 Local AI Study Proctor (100% local, RAM-only)")
    p.add_argument("--host", default="", help="Loopback bind host (default: 127.0.0.1)")
    p.add_argument("--port", type=int, default=0, help="Loopback port (default: 8789)")
    p.add_argument("--config", default="", help="Optional path to proctor_config.json")
    p.add_argument("--no-webcam", action="store_true", help="Disable webcam presence detection")
    p.add_argument("--no-ollama", action="store_true", help="Disable Ollama AI classification")
    p.add_argument("--model", default="", help="Override Ollama model name")
    return p.parse_args()


def main() -> int:
    args = parse_args()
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
    if args.model:
        cfg.ollama_model = args.model.strip()

    window_provider = Win32WindowProvider()
    presence = WebcamPresenceDetector(enabled=cfg.webcam_enabled, camera_index=cfg.webcam_index)
    classifier = OllamaClassifier(cfg)
    engine = ProctorEngine(
        config=cfg,
        window_provider=window_provider,
        presence_detector=presence,
        classifier=classifier,
        config_path=cfg_path,
    )

    ollama_info = classifier.probe(force=True)
    server = create_server(engine, host=cfg.host, port=cfg.port)
    engine.start_loop()

    print(f"GATE 2028 Local AI Study Proctor v{VERSION}")
    print(f"  Listening : http://{cfg.host}:{cfg.port}")
    print(f"  Window API: {'Win32 ctypes ready' if window_provider.available else 'unavailable'}")
    print(f"  Webcam    : {'ready (RAM-only, released when idle)' if presence.backend_available else 'disabled/unavailable'}")
    if ollama_info["ollamaOk"]:
        mode_lbl = "VISION" if ollama_info["visionEnabled"] else "text-only fallback"
        print(f"  Ollama AI : connected ({ollama_info['ollamaModel']} [{mode_lbl}])")
    else:
        print("  Ollama AI : offline (running Layer 1 rules + Layer 2 presence only)")
    print(f"  Memory    : {get_memory_mb()} MB RSS | Privacy: 0 images ever saved to disk")
    print("Press Ctrl+C to stop.")

    def _handle_stop(signum, frame):  # noqa: ARG001
        raise KeyboardInterrupt

    signal.signal(signal.SIGINT, _handle_stop)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, _handle_stop)

    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        print("\nShutting down cleanly (releasing webcam)...")
    finally:
        engine.shutdown()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
