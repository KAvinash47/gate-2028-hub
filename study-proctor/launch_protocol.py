#!/usr/bin/env python3
"""Safe per-user URL protocol handler for gateproctor://start|stop (zero console flash)."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

PROTOCOL_HOST = "127.0.0.1"
PROTOCOL_PORT = 8789
AUTO_EXIT_IDLE_SEC = 180

# Strictly allow only gateproctor://start or gateproctor://stop (optional trailing slash or benign query string)
PROTOCOL_URL_RE = re.compile(
    r"^gateproctor://(start|stop)(?:/|\?[A-Za-z0-9_=&%-]*)?$",
    re.IGNORECASE,
)


def parse_protocol_action(raw_url: str) -> str | None:
    """Validate incoming protocol URL and return 'start', 'stop', or None if unsafe/invalid."""
    if not isinstance(raw_url, str):
        return None
    candidate = raw_url.strip()
    if not candidate or len(candidate) > 256:
        return None
    m = PROTOCOL_URL_RE.match(candidate)
    if not m:
        return None
    return m.group(1).lower()


def is_daemon_healthy(host: str = PROTOCOL_HOST, port: int = PROTOCOL_PORT, timeout: float = 1.2) -> bool:
    url = f"http://{host}:{port}/api/proctor/health"
    try:
        req = urllib.request.Request(url, method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status == 200
    except Exception:
        return False


def send_daemon_stop(host: str = PROTOCOL_HOST, port: int = PROTOCOL_PORT, timeout: float = 1.5) -> bool:
    url = f"http://{host}:{port}/api/proctor/stop"
    try:
        req = urllib.request.Request(
            url,
            data=b"{}",
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status == 200
    except Exception:
        return False


def resolve_python_executable() -> str:
    exe = Path(sys.executable)
    if os.name == "nt":
        pyw = exe.with_name("pythonw.exe")
        if pyw.is_file():
            return str(pyw)
    return str(exe)


def spawn_daemon(
    main_script: Path | None = None,
    host: str = PROTOCOL_HOST,
    port: int = PROTOCOL_PORT,
    auto_exit_idle_sec: int = AUTO_EXIT_IDLE_SEC,
) -> subprocess.Popen:
    script = Path(main_script) if main_script else Path(__file__).resolve().parent / "main.py"
    if not script.is_file():
        raise FileNotFoundError(f"Missing proctor entrypoint: {script}")

    # Strictly hardcoded argv list (zero shell=True, zero untrusted input passed to process!)
    cmd = [
        resolve_python_executable(),
        str(script),
        "--host",
        host,
        "--port",
        str(int(port)),
        "--auto-exit-idle",
        str(int(auto_exit_idle_sec)),
    ]

    kwargs: dict = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "cwd": str(script.parent),
        "close_fds": True,
    }
    if os.name == "nt":
        create_no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        new_group = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
        kwargs["creationflags"] = create_no_window | new_group

    return subprocess.Popen(cmd, **kwargs)


def handle_url(raw_url: str) -> int:
    action = parse_protocol_action(raw_url)
    if action is None:
        return 2
    if action == "start":
        if is_daemon_healthy():
            return 0
        try:
            spawn_daemon()
            return 0
        except Exception:
            return 1
    if action == "stop":
        send_daemon_stop()
        return 0
    return 2


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1:
        return 2
    return handle_url(args[0])


if __name__ == "__main__":
    raise SystemExit(main())
