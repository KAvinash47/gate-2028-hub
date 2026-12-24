"""Hardened loopback HTTP bridge (127.0.0.1:8789) for GATE 2028 Hub."""

from __future__ import annotations

import json
import os
import re
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from . import VERSION
from .config import validate_json_safe
from .engine import ProctorEngine

ALLOWED_ORIGINS = frozenset({
    "https://gate-2028-hub.vercel.app",
    "http://127.0.0.1:8088",
    "http://localhost:8088",
})
SAFE_HOST_RE = re.compile(r"^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$", re.IGNORECASE)
MAX_BODY_BYTES = 16 * 1024  # 16 KB


def get_memory_mb() -> float:
    try:
        import psutil  # type: ignore

        proc = psutil.Process(os.getpid())
        return round(proc.memory_info().rss / (1024.0 * 1024.0), 1)
    except Exception:
        return 0.0


def make_handler(engine: ProctorEngine):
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
                parsed = json.loads(raw.decode("utf-8"))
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
                status = engine.start(subject=subject, chapter=chapter, notebook_mode=nb_val)
                status["memoryMb"] = get_memory_mb()
                self._send_json(HTTPStatus.OK, status, origin)
                return

            if path == "/api/proctor/stop":
                status = engine.stop()
                status["memoryMb"] = get_memory_mb()
                self._send_json(HTTPStatus.OK, status, origin)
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


def create_server(engine: ProctorEngine, host: str = "127.0.0.1", port: int = 8789) -> ThreadingHTTPServer:
    return ThreadingHTTPServer((host, int(port)), make_handler(engine))
