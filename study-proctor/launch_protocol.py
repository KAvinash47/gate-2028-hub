#!/usr/bin/env python3
"""Safe per-user URL protocol handler for gateproctor://start|stop (zero console flash)."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

try:
    from proctor.config import load_config
except Exception:
    load_config = None  # type: ignore

PROTOCOL_HOST = "127.0.0.1"
PROTOCOL_PORT = 8789
AUTO_EXIT_IDLE_SEC = 180
LAUNCH_COOLDOWN_SEC = 3.0
LAUNCH_LOCK_PATH = Path(tempfile.gettempdir()) / "gateproctor_launch.lock"
CONSOLE_TITLE = "GATE 2028 — AI Study Proctor Live Log"

# Strictly allow only gateproctor://start or gateproctor://stop (optional trailing slash or benign query string)
PROTOCOL_URL_RE = re.compile(
    r"^gateproctor://(start|stop)(?:/|\?[A-Za-z0-9_=&%-]*)?$",
    re.IGNORECASE,
)


def parse_protocol_options(raw_url: str) -> tuple[str | None, bool]:
    """Validate incoming protocol URL and return (action, silent)."""
    if not isinstance(raw_url, str):
        return (None, False)
    candidate = raw_url.strip()
    if not candidate or len(candidate) > 256:
        return (None, False)
    m = PROTOCOL_URL_RE.match(candidate)
    if not m:
        return (None, False)
    action = m.group(1).lower()
    silent = False
    if "?" in candidate:
        qs = urllib.parse.parse_qs(candidate.split("?", 1)[1])
        qs_low = {k.lower(): v for k, v in qs.items()}
        val = (qs_low.get("silent") or [""])[0].strip().lower()
        silent = val in ("1", "true", "yes")
    return (action, silent)


def parse_protocol_action(raw_url: str) -> str | None:
    """Validate incoming protocol URL and return 'start', 'stop', or None if unsafe/invalid."""
    action, _silent = parse_protocol_options(raw_url)
    return action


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


def resolve_python_executable(silent: bool = False) -> str:
    exe = Path(sys.executable)
    if os.name == "nt":
        if silent:
            pyw = exe.with_name("pythonw.exe")
            if pyw.is_file():
                return str(pyw)
        else:
            py = exe.with_name("python.exe")
            if py.is_file():
                return str(py)
    return str(exe)


def _should_open_console(silent_flag: bool = False) -> bool:
    if silent_flag:
        return False
    if load_config is None:
        return True
    try:
        return bool(load_config().proctor_console)
    except Exception:
        return True


def spawn_daemon(
    main_script: Path | None = None,
    host: str = PROTOCOL_HOST,
    port: int = PROTOCOL_PORT,
    auto_exit_idle_sec: int = AUTO_EXIT_IDLE_SEC,
    silent: bool = False,
) -> subprocess.Popen:
    script = Path(main_script) if main_script else Path(__file__).resolve().parent / "main.py"
    if not script.is_file():
        raise FileNotFoundError(f"Missing proctor entrypoint: {script}")

    use_console = _should_open_console(silent_flag=silent)

    # Strictly hardcoded argv list (zero shell=True, zero untrusted input passed to process!)
    cmd = [
        resolve_python_executable(silent=not use_console),
        str(script),
        "--host",
        host,
        "--port",
        str(int(port)),
        "--auto-exit-idle",
        str(int(auto_exit_idle_sec)),
    ]

    kwargs: dict = {
        "cwd": str(script.parent),
        "close_fds": True,
    }
    if use_console:
        if os.name == "nt":
            create_new_console = getattr(subprocess, "CREATE_NEW_CONSOLE", 0x00000010)
            new_group = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            kwargs["creationflags"] = create_new_console | new_group
    else:
        kwargs["stdin"] = subprocess.DEVNULL
        kwargs["stdout"] = subprocess.DEVNULL
        kwargs["stderr"] = subprocess.DEVNULL
        if os.name == "nt":
            create_no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            new_group = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
            kwargs["creationflags"] = create_no_window | new_group

    return subprocess.Popen(cmd, **kwargs)


def _acquire_launch_lock(lock_path: Path):
    """Acquire non-blocking cross-process file lock; return open file handle or None if busy."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fh = open(lock_path, "a+b")
    try:
        fh.seek(0)
        if os.name == "nt":
            import msvcrt

            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fh
    except OSError:
        try:
            fh.close()
        except Exception:
            pass
        return None


def _release_launch_lock(fh) -> None:
    if fh is None:
        return
    try:
        fh.seek(0)
        if os.name == "nt":
            import msvcrt

            msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
    except OSError:
        pass
    try:
        fh.close()
    except Exception:
        pass


def _read_lock_ts(fh) -> float:
    try:
        fh.seek(0)
        raw = fh.read().decode("ascii", errors="ignore").strip()
        return float(raw) if raw else 0.0
    except Exception:
        return 0.0


def _write_lock_ts(fh, ts: float) -> None:
    try:
        fh.seek(0)
        fh.truncate()
        fh.write(f"{ts:.3f}".encode("ascii"))
        fh.flush()
    except Exception:
        pass


def handle_url(raw_url: str, lock_path: Path | None = None) -> int:
    action, silent = parse_protocol_options(raw_url)
    if action is None:
        return 2
    if action == "start":
        if is_daemon_healthy():
            return 0
        lp = Path(lock_path) if lock_path else LAUNCH_LOCK_PATH
        fh = _acquire_launch_lock(lp)
        if fh is None:
            # Another parallel gateproctor://start is already spawning the daemon
            return 0
        try:
            if is_daemon_healthy():
                return 0
            last_spawn_ts = _read_lock_ts(fh)
            now = time.time()
            if last_spawn_ts > 0.0 and (now - last_spawn_ts) < LAUNCH_COOLDOWN_SEC:
                return 0
            if silent:
                spawn_daemon(silent=True)
            else:
                spawn_daemon()
            _write_lock_ts(fh, now)
            return 0
        except Exception:
            return 1
        finally:
            _release_launch_lock(fh)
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
