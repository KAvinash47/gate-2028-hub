"""Typed configuration loader & validator for Local AI Study Proctor."""

from __future__ import annotations

import json
import os
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8789
DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434"
DEFAULT_CONFIG_NAME = "proctor_config.json"

FORBIDDEN_KEYS = frozenset({"__proto__", "constructor", "prototype"})

DEFAULT_STUDY_ALLOWLIST: tuple[str, ...] = (
    "onenote",
    "acrobat",
    "sumatrapdf",
    "foxit",
    "code",
    "obsidian",
    "notion",
    "gate 2028",
    "gate-2028-hub",
    "overleaf",
    "jupyter",
    "pycharm",
    "intellij",
    "terminal",
    "cmd",
    "powershell",
    "vlc",
    "potplayer",
    "pdf",
)

DEFAULT_DISTRACTION_BLOCKLIST: tuple[str, ...] = (
    "instagram",
    "netflix",
    "prime video",
    "hotstar",
    "twitch",
    "valorant",
    "steam",
    "epic games",
    "reddit",
    "twitter",
    "x.com",
    "facebook",
    "tiktok",
    "youtube shorts",
    "shorts",
    "reels",
    "reel",
    "discord",
)

DEFAULT_AMBIGUOUS_APPS: tuple[str, ...] = (
    "chrome",
    "msedge",
    "brave",
    "firefox",
    "youtube",
    "telegram",
)


def default_config_path() -> Path:
    return Path(__file__).resolve().parent.parent / DEFAULT_CONFIG_NAME


def _normalize_keywords(items: Any, fallback: tuple[str, ...]) -> list[str]:
    if not isinstance(items, (list, tuple)):
        return list(fallback)
    out: list[str] = []
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, str):
            continue
        clean = " ".join(item.strip().lower().split())[:80]
        if not clean or clean in FORBIDDEN_KEYS or clean in seen:
            continue
        seen.add(clean)
        out.append(clean)
        if len(out) >= 200:
            break
    return out


def _clamp_float(val: Any, default: float, lo: float, hi: float) -> float:
    try:
        n = float(val)
    except (TypeError, ValueError):
        return default
    if not (n == n):  # NaN guard
        return default
    return max(lo, min(hi, n))


def _clamp_int(val: Any, default: int, lo: int, hi: int) -> int:
    try:
        n = int(val)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, n))


def validate_json_safe(obj: Any, depth: int = 0) -> None:
    if depth > 16:
        raise ValueError("JSON nesting too deep")
    if isinstance(obj, dict):
        for k, v in obj.items():
            if not isinstance(k, str) or k in FORBIDDEN_KEYS:
                raise ValueError("Forbidden JSON key")
            validate_json_safe(v, depth + 1)
    elif isinstance(obj, list):
        if len(obj) > 500:
            raise ValueError("JSON array too large")
        for item in obj:
            validate_json_safe(item, depth + 1)


@dataclass
class ProctorConfig:
    host: str = DEFAULT_HOST
    port: int = DEFAULT_PORT
    ollama_url: str = DEFAULT_OLLAMA_URL
    ollama_model: str = ""  # Empty = auto-select best installed vision model
    ollama_timeout_sec: float = 18.0
    ollama_keep_alive: str = "5m"
    ollama_cache_ttl_sec: float = 300.0
    ollama_max_width: int = 768
    ollama_jpeg_quality: int = 65
    ollama_confidence_threshold: float = 0.65

    window_poll_sec: float = 3.0
    presence_poll_sec: float = 10.0
    ollama_cooldown_sec: float = 20.0
    engine_tick_sec: float = 1.0

    absent_pause_sec: float = 105.0
    return_resume_sec: float = 4.0
    warning_cooldown_sec: float = 25.0
    sustained_study_reset_sec: float = 45.0
    max_strikes: int = 3

    notebook_mode: bool = False
    webcam_enabled: bool = True
    webcam_index: int = 0
    vision_enabled: bool = True
    desktop_popups: bool = True
    popup_sound: bool = True
    proctor_console: bool = True
    auto_exit_idle_sec: float = 0.0

    study_allowlist: list[str] = field(default_factory=lambda: list(DEFAULT_STUDY_ALLOWLIST))
    distraction_blocklist: list[str] = field(default_factory=lambda: list(DEFAULT_DISTRACTION_BLOCKLIST))
    ambiguous_apps: list[str] = field(default_factory=lambda: list(DEFAULT_AMBIGUOUS_APPS))

    def to_dict(self) -> dict[str, Any]:
        return {
            "host": self.host,
            "port": self.port,
            "ollama_url": self.ollama_url,
            "ollama_model": self.ollama_model,
            "ollama_timeout_sec": self.ollama_timeout_sec,
            "ollama_keep_alive": self.ollama_keep_alive,
            "ollama_cache_ttl_sec": self.ollama_cache_ttl_sec,
            "ollama_max_width": self.ollama_max_width,
            "ollama_jpeg_quality": self.ollama_jpeg_quality,
            "ollama_confidence_threshold": self.ollama_confidence_threshold,
            "window_poll_sec": self.window_poll_sec,
            "presence_poll_sec": self.presence_poll_sec,
            "ollama_cooldown_sec": self.ollama_cooldown_sec,
            "engine_tick_sec": self.engine_tick_sec,
            "absent_pause_sec": self.absent_pause_sec,
            "return_resume_sec": self.return_resume_sec,
            "warning_cooldown_sec": self.warning_cooldown_sec,
            "sustained_study_reset_sec": self.sustained_study_reset_sec,
            "max_strikes": self.max_strikes,
            "notebook_mode": self.notebook_mode,
            "webcam_enabled": self.webcam_enabled,
            "webcam_index": self.webcam_index,
            "vision_enabled": self.vision_enabled,
            "desktop_popups": self.desktop_popups,
            "popup_sound": self.popup_sound,
            "proctor_console": self.proctor_console,
            "auto_exit_idle_sec": self.auto_exit_idle_sec,
            "study_allowlist": list(self.study_allowlist),
            "distraction_blocklist": list(self.distraction_blocklist),
            "ambiguous_apps": list(self.ambiguous_apps),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ProctorConfig:
        validate_json_safe(data)
        raw_host = str(data.get("host", DEFAULT_HOST)).strip()
        # Enforce loopback-only binding for safety & privacy
        host = raw_host if raw_host in ("127.0.0.1", "localhost", "::1") else DEFAULT_HOST
        raw_url = str(data.get("ollama_url", DEFAULT_OLLAMA_URL)).strip().rstrip("/")
        if not (raw_url.startswith("http://127.0.0.1") or raw_url.startswith("http://localhost")):
            raw_url = DEFAULT_OLLAMA_URL
        raw_model = str(data.get("ollama_model", "")).strip()[:100]
        raw_keep = str(data.get("ollama_keep_alive", "5m")).strip()[:16] or "5m"

        return cls(
            host=host,
            port=_clamp_int(data.get("port"), DEFAULT_PORT, 1024, 65535),
            ollama_url=raw_url,
            ollama_model=raw_model,
            ollama_timeout_sec=_clamp_float(data.get("ollama_timeout_sec"), 18.0, 2.0, 60.0),
            ollama_keep_alive=raw_keep,
            ollama_cache_ttl_sec=_clamp_float(data.get("ollama_cache_ttl_sec"), 300.0, 10.0, 3600.0),
            ollama_max_width=_clamp_int(data.get("ollama_max_width"), 768, 320, 1280),
            ollama_jpeg_quality=_clamp_int(data.get("ollama_jpeg_quality"), 65, 30, 85),
            ollama_confidence_threshold=_clamp_float(data.get("ollama_confidence_threshold"), 0.65, 0.3, 0.99),
            window_poll_sec=_clamp_float(data.get("window_poll_sec"), 3.0, 0.5, 30.0),
            presence_poll_sec=_clamp_float(data.get("presence_poll_sec"), 10.0, 1.0, 60.0),
            ollama_cooldown_sec=_clamp_float(data.get("ollama_cooldown_sec"), 20.0, 3.0, 120.0),
            engine_tick_sec=_clamp_float(data.get("engine_tick_sec"), 1.0, 0.2, 10.0),
            absent_pause_sec=_clamp_float(data.get("absent_pause_sec"), 105.0, 10.0, 600.0),
            return_resume_sec=_clamp_float(data.get("return_resume_sec"), 4.0, 1.0, 60.0),
            warning_cooldown_sec=_clamp_float(data.get("warning_cooldown_sec"), 25.0, 5.0, 180.0),
            sustained_study_reset_sec=_clamp_float(data.get("sustained_study_reset_sec"), 45.0, 5.0, 600.0),
            max_strikes=_clamp_int(data.get("max_strikes"), 3, 1, 5),
            notebook_mode=bool(data.get("notebook_mode", False)),
            webcam_enabled=bool(data.get("webcam_enabled", True)),
            webcam_index=_clamp_int(data.get("webcam_index"), 0, 0, 8),
            vision_enabled=bool(data.get("vision_enabled", True)),
            desktop_popups=bool(data.get("desktop_popups", True)),
            popup_sound=bool(data.get("popup_sound", True)),
            proctor_console=bool(data.get("proctor_console", True)),
            auto_exit_idle_sec=_clamp_float(data.get("auto_exit_idle_sec"), 0.0, 0.0, 3600.0),
            study_allowlist=_normalize_keywords(data.get("study_allowlist"), DEFAULT_STUDY_ALLOWLIST),
            distraction_blocklist=_normalize_keywords(data.get("distraction_blocklist"), DEFAULT_DISTRACTION_BLOCKLIST),
            ambiguous_apps=_normalize_keywords(data.get("ambiguous_apps"), DEFAULT_AMBIGUOUS_APPS),
        )


def load_config(path: Path | str | None = None) -> ProctorConfig:
    cfg_path = Path(path) if path else default_config_path()
    if not cfg_path.is_file():
        return ProctorConfig()
    try:
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return ProctorConfig()
        return ProctorConfig.from_dict(raw)
    except Exception:
        return ProctorConfig()


def save_config(cfg: ProctorConfig, path: Path | str | None = None) -> Path:
    cfg_path = Path(path) if path else default_config_path()
    cfg_path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(cfg.to_dict(), indent=2, ensure_ascii=False) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=".proctor_cfg_", suffix=".tmp", dir=str(cfg_path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, cfg_path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return cfg_path
