"""Pure Win32 ctypes foreground window tracker & rule-based classifier (0 external deps)."""

from __future__ import annotations

import os
import re
import sys
from dataclasses import dataclass
from typing import Protocol

from .config import ProctorConfig

_WHITESPACE_RE = re.compile(r"\s+")
_DOMAIN_HINT_RE = re.compile(
    r"\b((?:[a-z0-9-]+\.)+(?:com|in|org|edu|net|io|tv|app|dev|ai))\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class WindowSnapshot:
    app: str
    title: str
    pid: int = 0

    @property
    def normalized_key(self) -> str:
        t = _WHITESPACE_RE.sub(" ", self.title.strip().lower())
        # Strip noisy unread notification counters like "(3) " or "• "
        t = re.sub(r"^\(\d+\)\s*", "", t)
        t = re.sub(r"\s*[-|–—]\s*(google chrome|microsoft edge|brave|mozilla firefox)$", "", t)
        return f"{self.app.strip().lower()}::{t[:160]}"


@dataclass(frozen=True)
class WindowClassification:
    category: str  # "study" | "distraction" | "ambiguous"
    reason: str
    matched_keyword: str = ""
    confidence: float = 1.0


class WindowProvider(Protocol):
    def get_active_window(self) -> WindowSnapshot | None: ...


class Win32WindowProvider:
    """Zero-dependency Windows active window reader using ctypes Win32 API."""

    def __init__(self) -> None:
        self._available = sys.platform == "win32"
        if self._available:
            import ctypes
            from ctypes import wintypes

            self._ctypes = ctypes
            self._wintypes = wintypes
            self._user32 = ctypes.windll.user32
            self._kernel32 = ctypes.windll.kernel32
            self._PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

            self._user32.GetForegroundWindow.restype = wintypes.HWND
            self._user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
            self._user32.GetWindowTextLengthW.restype = ctypes.c_int
            self._user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
            self._user32.GetWindowTextW.restype = ctypes.c_int
            self._user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
            self._user32.GetWindowThreadProcessId.restype = wintypes.DWORD
            self._kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            self._kernel32.OpenProcess.restype = wintypes.HANDLE
            self._kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            self._kernel32.CloseHandle.restype = wintypes.BOOL
            self._kernel32.QueryFullProcessImageNameW.argtypes = [
                wintypes.HANDLE,
                wintypes.DWORD,
                wintypes.LPWSTR,
                ctypes.POINTER(wintypes.DWORD),
            ]
            self._kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL

    @property
    def available(self) -> bool:
        return self._available

    def get_active_window(self) -> WindowSnapshot | None:
        if not self._available:
            return None
        try:
            hwnd = self._user32.GetForegroundWindow()
            if not hwnd:
                return None
            length = int(self._user32.GetWindowTextLengthW(hwnd))
            if length > 0:
                buf_len = min(length + 1, 512)
                title_buf = self._ctypes.create_unicode_buffer(buf_len)
                self._user32.GetWindowTextW(hwnd, title_buf, buf_len)
                title = title_buf.value.strip()
            else:
                title = ""

            pid_val = self._wintypes.DWORD(0)
            self._user32.GetWindowThreadProcessId(hwnd, self._ctypes.byref(pid_val))
            pid = int(pid_val.value)
            app = self._get_process_name(pid)
            if not app and not title:
                return None
            return WindowSnapshot(app=app, title=title[:240], pid=pid)
        except Exception:
            return None

    def _get_process_name(self, pid: int) -> str:
        if pid <= 0:
            return ""
        handle = None
        try:
            handle = self._kernel32.OpenProcess(self._PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                return ""
            size = self._wintypes.DWORD(512)
            path_buf = self._ctypes.create_unicode_buffer(512)
            if self._kernel32.QueryFullProcessImageNameW(handle, 0, path_buf, self._ctypes.byref(size)):
                base = os.path.basename(path_buf.value)
                stem, _ = os.path.splitext(base)
                return stem.lower()[:80]
            return ""
        except Exception:
            return ""
        finally:
            if handle:
                try:
                    self._kernel32.CloseHandle(handle)
                except Exception:
                    pass


def _keyword_matches(keyword: str, app_low: str, title_low: str) -> bool:
    kw = keyword.strip().lower()
    if not kw:
        return False
    # Exact match or substring for multi-char keywords; word boundary for very short tokens (e.g. "x.com", "cmd")
    if len(kw) <= 4 and " " not in kw and "." not in kw:
        pat = rf"(?<![a-z0-9]){re.escape(kw)}(?![a-z0-9])"
        return bool(re.search(pat, app_low) or re.search(pat, title_low))
    return kw in app_low or kw in title_low


def extract_allow_keyword(snapshot: WindowSnapshot | None) -> str:
    """Derive a clean, useful keyword for the 'This IS studying' allowlist button."""
    if not snapshot:
        return ""
    title = snapshot.title.strip()
    m = _DOMAIN_HINT_RE.search(title)
    if m:
        return m.group(1).lower()[:80]
    app = snapshot.app.strip().lower()
    # For browsers, prefer a short slice of the tab title rather than allowlisting all of Chrome
    if app in {"chrome", "msedge", "brave", "firefox", "opera"}:
        cleaned = re.sub(r"\s*[-|–—]\s*(google chrome|microsoft edge|brave|mozilla firefox|opera)$", "", title, flags=re.I)
        parts = [p.strip() for p in re.split(r"\s*[-|–—·]\s*", cleaned) if p.strip()]
        if parts:
            pick = parts[-1] if len(parts[-1]) >= 4 and len(parts[-1]) <= 40 else parts[0]
            return pick.lower()[:60]
    return app[:60] if app else title.lower()[:60]


def classify_window(
    snapshot: WindowSnapshot | None,
    config: ProctorConfig,
    runtime_allowlist: set[str] | None = None,
) -> WindowClassification:
    """Layer 1 instant classification: runtime allowlist -> blocklist -> study allowlist -> ambiguous."""
    if snapshot is None:
        return WindowClassification(category="study", reason="No active window reported", confidence=0.3)

    app_low = snapshot.app.strip().lower()
    title_low = snapshot.title.strip().lower()

    # 1. Explicit user runtime override ("This IS studying") always wins
    if runtime_allowlist:
        for kw in runtime_allowlist:
            if _keyword_matches(kw, app_low, title_low):
                return WindowClassification(
                    category="study",
                    reason=f"Allowed by user ({kw})",
                    matched_keyword=kw,
                    confidence=1.0,
                )

    # 2. Persistent user study allowlist entries take precedence over generic ambiguous apps;
    #    blocklist takes precedence over ambiguous browser names, while title-level study keywords
    #    also catch "GATE 2028" inside Chrome!
    # Check explicit distraction blocklist FIRST against title & app (e.g., "Instagram - Chrome", "YouTube Shorts")
    for kw in config.distraction_blocklist:
        if _keyword_matches(kw, app_low, title_low):
            # Allow a user who explicitly added a more specific study keyword in study_allowlist to override
            for akw in config.study_allowlist:
                if akw != kw and len(akw) > len(kw) and _keyword_matches(akw, app_low, title_low):
                    return WindowClassification(
                        category="study",
                        reason=f"Study allowlist ({akw})",
                        matched_keyword=akw,
                        confidence=0.95,
                    )
            return WindowClassification(
                category="distraction",
                reason=f"Blocked app/site ({kw})",
                matched_keyword=kw,
                confidence=0.95,
            )

    # 3. Specific title-level or app-level study allowlist match
    for kw in config.study_allowlist:
        if _keyword_matches(kw, app_low, title_low):
            return WindowClassification(
                category="study",
                reason=f"Study app/keyword ({kw})",
                matched_keyword=kw,
                confidence=0.95,
            )

    # 4. Ambiguous apps (browsers, YouTube, Telegram) -> escalate to Layer 3 AI
    for kw in config.ambiguous_apps:
        if _keyword_matches(kw, app_low, title_low):
            return WindowClassification(
                category="ambiguous",
                reason=f"Ambiguous app ({kw})",
                matched_keyword=kw,
                confidence=0.5,
            )

    # 5. Unknown app -> treat as ambiguous if it has a title, else calm study
    if title_low or app_low:
        return WindowClassification(
            category="ambiguous",
            reason=f"Unclassified window ({app_low or 'unknown'})",
            confidence=0.4,
        )
    return WindowClassification(category="study", reason="Idle desktop", confidence=0.5)
