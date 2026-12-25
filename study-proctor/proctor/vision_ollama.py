"""Local Ollama vision & text fallback classifier (stdlib urllib, RAM-only JPEG buffers)."""

from __future__ import annotations

import base64
import io
import json
import math
import re
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any, Callable

from .activity_log import ACTIVITY_LOG, ActivityLog
from .config import ProctorConfig
from .window_tracker import WindowSnapshot

_JSON_OBJECT_RE = re.compile(r"\{[^{}]*\}", re.DOTALL)
_VALID_CATEGORIES = frozenset({"study", "distraction", "uncertain"})

VISION_PREFERENCE_HINTS = (
    "vl",
    "vision",
    "llava",
    "moondream",
    "minicpm-v",
    "gemma3",
    "bonsai",
    "pixtral",
    "bakllava",
)

SYSTEM_PROMPT = (
    "You are a strict visual-evidence-first study focus classifier. "
    "First describe ONLY what is ACTUALLY visibly rendered on screen (do NOT guess or parrot any subject name from metadata or prompts). "
    "Then classify strictly as study, distraction, or uncertain based on that visual evidence alone. "
    "Respond ONLY with a single compact JSON object: "
    '{"seen":"brief factual description of visible screen","category":"study"|"distraction"|"uncertain","confidence":0.0,"reason":"max 8 words"}. '
    "Visual evidence of distraction: social media feeds, vertical reels/shorts, entertainment/product-review/unboxing/comedy/vlog videos, "
    "movies/anime, gaming, memes, shopping sites, messaging/chat apps, sports highlights, unrelated browsing. "
    "Visual evidence of study: lecture slides/blackboard/math derivations, IDE/code editor, technical documentation, textbooks/PDFs, "
    "handwritten/typed notes, practice questions/mock tests, diagrams, terminal running code/study tools. "
    "NEVER classify a screen as study just because a subject name appears in the user prompt or tab hint. "
    "If truly ambiguous or unreadable, answer uncertain."
)


@dataclass(frozen=True)
class AIDecision:
    category: str  # "study" | "distraction" | "uncertain"
    confidence: float
    reason: str
    source: str  # "ollama_vision" | "ollama_text" | "cache" | "offline"
    model: str = ""
    cached: bool = False


def zero_bytearray(buf: bytearray | None) -> None:
    if buf is None:
        return
    try:
        buf[:] = b"\x00" * len(buf)
    except Exception:
        pass


def capture_screen_jpeg_ram(max_width: int = 768, jpeg_quality: int = 65) -> bytes | None:
    """Capture primary monitor screenshot strictly in RAM as compressed JPEG (never saved to disk)."""
    raw_bytes = None
    img = None
    resized = None
    bio = None
    try:
        import mss  # type: ignore
        from PIL import Image  # type: ignore

        with mss.mss() as sct:
            # monitor 1 is primary display (0 is virtual combined desktop)
            mon_idx = 1 if len(sct.monitors) > 1 else 0
            shot = sct.grab(sct.monitors[mon_idx])
            raw_bytes = shot.rgb
            img = Image.frombytes("RGB", shot.size, raw_bytes)

        if img.width > max_width:
            ratio = max_width / float(img.width)
            new_h = max(1, int(round(img.height * ratio)))
            resized = img.resize((max_width, new_h), Image.Resampling.LANCZOS)
            work = resized
        else:
            work = img

        bio = io.BytesIO()
        work.save(bio, format="JPEG", quality=int(jpeg_quality), optimize=True)
        return bio.getvalue()
    except Exception:
        return None
    finally:
        if bio is not None:
            try:
                bio.seek(0)
                bio.truncate(0)
                bio.close()
            except Exception:
                pass
        if resized is not None:
            try:
                resized.close()
            except Exception:
                pass
        if img is not None:
            try:
                img.close()
            except Exception:
                pass
        raw_bytes = None


def _reject_non_finite(token: str) -> Any:
    raise ValueError(f"Non-finite JSON constant rejected: {token}")


def parse_classification_details(raw_text: str) -> tuple[str, float, str, str]:
    """Parse strict JSON classification from model output safely, returning (category, confidence, reason, seen)."""
    text = (raw_text or "").strip()
    if not text:
        return ("uncertain", 0.0, "empty_response", "")

    candidate = text
    if not (candidate.startswith("{") and candidate.endswith("}")):
        match = _JSON_OBJECT_RE.search(text)
        if not match:
            return ("uncertain", 0.0, "invalid_json", "")
        candidate = match.group(0)

    try:
        obj = json.loads(candidate, parse_constant=_reject_non_finite)
    except (json.JSONDecodeError, ValueError):
        return ("uncertain", 0.0, "invalid_json", "")

    if not isinstance(obj, dict):
        return ("uncertain", 0.0, "invalid_json", "")

    cat = str(obj.get("category", "uncertain")).strip().lower()
    if cat not in _VALID_CATEGORIES:
        cat = "uncertain"

    try:
        conf = float(obj.get("confidence", 0.5))
        if not math.isfinite(conf):
            conf = 0.0
        conf = max(0.0, min(1.0, conf))
    except (TypeError, ValueError):
        conf = 0.5

    reason = " ".join(str(obj.get("reason", "")).strip().split())[:100]
    if not reason:
        reason = cat
    seen = " ".join(str(obj.get("seen", "")).strip().split())[:90]
    return (cat, conf, reason, seen)


def parse_classification_json(raw_text: str) -> tuple[str, float, str]:
    """Parse strict JSON classification from model output safely."""
    cat, conf, reason, _seen = parse_classification_details(raw_text)
    return (cat, conf, reason)


class OllamaClassifier:
    """Local Ollama vision/text classifier with TTL decision cache & zero disk writes."""

    def __init__(
        self,
        config: ProctorConfig,
        screenshot_fn: Callable[[int, int], bytes | None] | None = None,
        activity_log: ActivityLog | None = None,
    ) -> None:
        self._config = config
        self._screenshot_fn = screenshot_fn or capture_screen_jpeg_ram
        self._log = activity_log if activity_log is not None else ACTIVITY_LOG
        self._lock = threading.Lock()
        self._cache: dict[str, tuple[float, AIDecision]] = {}
        self._ollama_ok = False
        self._selected_model = ""
        self._model_is_vision = False
        self._installed_models: list[str] = []
        self._last_probe_ts = 0.0
        self._last_call_ts = 0.0
        self._model_loaded = False
        self._loaded_model_name = ""
        self._unload_epoch = 0
        # Bounded background worker (max_workers=1) so Ollama cold loads never block engine.tick()
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="proctor-ollama")
        self._inflight_future: Future[AIDecision] | None = None
        self._inflight_key = ""
        self._inflight_epoch = -1
        self._active_epoch = 0
        self._pending_results: dict[tuple[str, int], AIDecision] = {}

    def set_active_window_epoch(self, epoch: int) -> None:
        with self._lock:
            self._active_epoch = int(epoch)
            # Prune stale results from older epochs immediately
            stale_keys = [k for k in self._pending_results if k[1] != self._active_epoch]
            for k in stale_keys:
                self._pending_results.pop(k, None)

    def submit_ambiguous_async(self, snapshot: WindowSnapshot, window_epoch: int) -> AIDecision:
        """
        Non-blocking wrapper for engine.tick():
          - Returns TTL cache hit immediately.
          - Returns completed result ONLY if its window_epoch still matches active window.
          - Dispatches cold Ollama inference to the bounded 1-thread worker without stalling tick().
        """
        cache_key = snapshot.normalized_key
        cached = self.get_cached(cache_key)
        if cached is not None:
            self._log.emit(
                "LLM",
                f"Cache hit → {cached.category.upper()} ({cached.confidence:.2f}) | {cached.reason}",
                level="ai",
            )
            return cached

        with self._lock:
            self._active_epoch = max(self._active_epoch, int(window_epoch))
            res_key = (cache_key, int(window_epoch))
            completed = self._pending_results.pop(res_key, None)
            if completed is not None:
                return completed

            if self._inflight_future is not None and not self._inflight_future.done():
                reason = "ollama_pending" if (self._inflight_key == cache_key and self._inflight_epoch == window_epoch) else "ollama_busy"
                return AIDecision(
                    category="uncertain",
                    confidence=0.0,
                    reason=reason,
                    source="offline",
                    model=self._selected_model,
                )

            now = time.monotonic()
            if self._last_call_ts > 0 and (now - self._last_call_ts) < self._config.ollama_cooldown_sec:
                return AIDecision(
                    category="uncertain",
                    confidence=0.0,
                    reason="ollama_cooldown",
                    source="offline",
                    model=self._selected_model,
                )

            # If we already probed recently and Ollama was offline, avoid spawning a pointless thread
            if self._last_probe_ts > 0 and (now - self._last_probe_ts) < 20.0 and not self._ollama_ok:
                return AIDecision(
                    category="uncertain",
                    confidence=0.0,
                    reason="ollama_offline",
                    source="offline",
                )

            self._inflight_key = cache_key
            self._inflight_epoch = int(window_epoch)
            snap_copy = WindowSnapshot(app=snapshot.app, title=snapshot.title)
            target_epoch = int(window_epoch)

            def _job() -> AIDecision:
                try:
                    dec = self.classify_ambiguous(snap_copy, respect_cooldown=True)
                except Exception:
                    dec = AIDecision("uncertain", 0.0, "ollama_error", "offline")
                with self._lock:
                    if target_epoch == self._active_epoch:
                        self._pending_results[(cache_key, target_epoch)] = dec
                    self._inflight_key = ""
                    self._inflight_epoch = -1
                return dec

            try:
                self._inflight_future = self._executor.submit(_job)
            except Exception:
                self._inflight_key = ""
                self._inflight_epoch = -1
                return AIDecision("uncertain", 0.0, "ollama_error", "offline")

        return AIDecision(
            category="uncertain",
            confidence=0.0,
            reason="ollama_pending",
            source="offline",
            model=self._selected_model,
        )

    def _schedule_unload_model(self, model_name: str) -> None:
        if not model_name:
            return

        def _do_unload() -> None:
            try:
                self._http_json(
                    "/api/generate",
                    {"model": model_name, "keep_alive": 0, "stream": False},
                    timeout=3.0,
                )
            except Exception:
                pass

        t = threading.Thread(target=_do_unload, name="proctor-ollama-unload", daemon=True)
        t.start()
        self._log.emit("VRAM", f"Unloaded {model_name} (keep_alive: 0)", level="ok")

    def unload_model(self) -> bool:
        """Best-effort non-blocking VRAM release (keep_alive: 0) when a study session stops."""
        with self._lock:
            self._unload_epoch += 1
            if not self._model_loaded or not self._loaded_model_name:
                return False
            model_name = self._loaded_model_name
            self._model_loaded = False
            self._loaded_model_name = ""
        self._schedule_unload_model(model_name)
        return True

    def shutdown(self) -> None:
        self.unload_model()
        try:
            self._executor.shutdown(wait=False, cancel_futures=True)
        except Exception:
            pass

    def _http_json(self, path: str, payload: dict[str, Any] | None = None, timeout: float = 5.0) -> dict[str, Any] | None:
        url = f"{self._config.ollama_url}{path}"
        data = None
        headers = {"Accept": "application/json"}
        method = "GET"
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")
            headers["Content-Type"] = "application/json"
            method = "POST"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if resp.status != 200:
                    return None
                raw = resp.read(256 * 1024)
                parsed = json.loads(raw.decode("utf-8", errors="replace"))
                return parsed if isinstance(parsed, dict) else None
        except Exception:
            return None

    def _check_model_vision_capability(self, model_name: str) -> bool:
        info = self._http_json("/api/show", {"name": model_name}, timeout=4.0)
        if not info:
            low = model_name.lower()
            return any(hint in low for hint in ("vl", "llava", "moondream", "minicpm-v", "pixtral", "vision"))
        caps = info.get("capabilities")
        if isinstance(caps, list) and any(str(c).lower() == "vision" for c in caps):
            return True
        mi = info.get("model_info")
        if isinstance(mi, dict):
            if any("vision" in k.lower() or "mmproj" in k.lower() or "clip" in k.lower() for k in mi.keys()):
                return True
        return False

    def probe(self, force: bool = False) -> dict[str, Any]:
        """Read-only probe of local Ollama server & auto-select best installed vision model."""
        now = time.monotonic()
        with self._lock:
            if not force and (now - self._last_probe_ts) < 20.0 and self._last_probe_ts > 0:
                return self._status_locked()
            self._last_probe_ts = now

        tags = self._http_json("/api/tags", timeout=3.0)
        if not tags or not isinstance(tags.get("models"), list):
            with self._lock:
                self._ollama_ok = False
                self._installed_models = []
                self._selected_model = ""
                self._model_is_vision = False
                return self._status_locked()

        names = [
            str(m.get("name", "")).strip()
            for m in tags["models"]
            if isinstance(m, dict) and str(m.get("name", "")).strip()
        ]
        chosen = ""
        is_vis = False

        # Respect explicit user model override if installed
        if self._config.ollama_model and self._config.ollama_model in names:
            chosen = self._config.ollama_model
            is_vis = self._check_model_vision_capability(chosen)
        else:
            # Check vision capability across installed models, prioritizing smaller/faster vision hints
            vision_candidates: list[str] = []
            for n in names:
                if self._check_model_vision_capability(n):
                    vision_candidates.append(n)
            if vision_candidates:
                def _score(name: str) -> tuple[int, str]:
                    low = name.lower()
                    for idx, hint in enumerate(VISION_PREFERENCE_HINTS):
                        if hint in low:
                            return (idx, low)
                    return (99, low)
                vision_candidates.sort(key=_score)
                chosen = vision_candidates[0]
                is_vis = True
            elif names:
                chosen = names[0]
                is_vis = False

        with self._lock:
            self._ollama_ok = True
            self._installed_models = names
            self._selected_model = chosen
            self._model_is_vision = is_vis
            return self._status_locked()

    def _status_locked(self) -> dict[str, Any]:
        return {
            "ollamaOk": self._ollama_ok,
            "ollamaModel": self._selected_model,
            "visionEnabled": bool(self._config.vision_enabled and self._ollama_ok and self._model_is_vision),
            "modelIsVision": self._model_is_vision,
            "installedModels": list(self._installed_models),
        }

    def get_cached(self, key: str) -> AIDecision | None:
        now = time.monotonic()
        with self._lock:
            entry = self._cache.get(key)
            if not entry:
                return None
            exp, dec = entry
            if now >= exp:
                self._cache.pop(key, None)
                return None
            return AIDecision(
                category=dec.category,
                confidence=dec.confidence,
                reason=dec.reason,
                source="cache",
                model=dec.model,
                cached=True,
            )

    def clear_cache(self) -> None:
        with self._lock:
            self._cache.clear()

    def invalidate_cache_for_keyword(self, keyword: str) -> None:
        kw = keyword.strip().lower()
        if not kw:
            return
        with self._lock:
            for k in [key for key in self._cache if kw in key]:
                self._cache.pop(k, None)

    def _prune_cache_locked(self, now: float) -> None:
        expired = [k for k, (exp, _) in self._cache.items() if now >= exp]
        for k in expired:
            self._cache.pop(k, None)
        if len(self._cache) > 128:
            # Drop oldest entries
            oldest = sorted(self._cache.items(), key=lambda kv: kv[1][0])[:32]
            for k, _ in oldest:
                self._cache.pop(k, None)

    def classify_ambiguous(self, snapshot: WindowSnapshot, respect_cooldown: bool = True) -> AIDecision:
        """
        Classify an ambiguous window via TTL cache -> local Ollama (vision if supported, else text).
        Returns uncertain on offline/timeout/cooldown so zero false strikes happen.
        """
        cache_key = snapshot.normalized_key
        cached = self.get_cached(cache_key)
        if cached is not None:
            self._log.emit(
                "LLM",
                f"Cache hit → {cached.category.upper()} ({cached.confidence:.2f}) | {cached.reason}",
                level="ai",
            )
            return cached

        now = time.monotonic()
        with self._lock:
            if respect_cooldown and self._last_call_ts > 0 and (now - self._last_call_ts) < self._config.ollama_cooldown_sec:
                return AIDecision(
                    category="uncertain",
                    confidence=0.0,
                    reason="ollama_cooldown",
                    source="offline",
                    model=self._selected_model,
                )

        status = self.probe(force=False)
        if not status["ollamaOk"] or not status["ollamaModel"]:
            return AIDecision(
                category="uncertain",
                confidence=0.0,
                reason="ollama_offline",
                source="offline",
            )

        model = status["ollamaModel"]
        use_vision = bool(status["visionEnabled"])

        img_b64_buf: bytearray | None = None
        jpeg_buf: bytearray | None = None
        payload: dict[str, Any]
        source_label = "ollama_text"

        try:
            prompt = (
                "Inspect the actual visible content FIRST (ignore any assumed study subject). "
                f"Metadata -> App: {snapshot.app or 'unknown'} | Window title: {snapshot.title or 'untitled'}. "
                "Report what is visibly on screen in 'seen', then classify strictly as study, distraction, or uncertain."
            )
            payload = {
                "model": model,
                "system": SYSTEM_PROMPT,
                "prompt": prompt,
                "stream": False,
                "think": False,
                "format": "json",
                "keep_alive": self._config.ollama_keep_alive,
                "options": {
                    "temperature": 0,
                    "num_ctx": 4096,
                    "num_predict": 110,
                },
            }

            if use_vision:
                shot_bytes = self._screenshot_fn(
                    self._config.ollama_max_width,
                    self._config.ollama_jpeg_quality,
                )
                if shot_bytes:
                    kb = max(1, int(round(len(shot_bytes) / 1024.0)))
                    jpeg_buf = bytearray(shot_bytes)
                    encoded = base64.b64encode(jpeg_buf)
                    img_b64_buf = bytearray(encoded)
                    payload["images"] = [img_b64_buf.decode("ascii")]
                    source_label = "ollama_vision"
                    self._log.emit(
                        "SHOT",
                        f"Captured RAM screenshot ({self._config.ollama_max_width}px JPEG, {kb} KB) → sending to {model}",
                        level="ai",
                    )

            with self._lock:
                self._last_call_ts = time.monotonic()
                unload_epoch_before = self._unload_epoch

            t_call = time.monotonic()
            resp = self._http_json("/api/generate", payload, timeout=self._config.ollama_timeout_sec)
            # Retry without "think" key once if Ollama rejected an unknown parameter
            if resp is None and "think" in payload:
                payload.pop("think", None)
                resp = self._http_json("/api/generate", payload, timeout=self._config.ollama_timeout_sec)
            elapsed_ms = int(round((time.monotonic() - t_call) * 1000.0))

            if not resp:
                self._log.emit(
                    "LLM",
                    f"({elapsed_ms:,}ms) No response from {model} (timeout/offline) → UNCERTAIN",
                    level="warn",
                )
                return AIDecision(
                    category="uncertain",
                    confidence=0.0,
                    reason="ollama_timeout",
                    source="offline",
                    model=model,
                )

            need_delayed_unload = False
            with self._lock:
                if self._unload_epoch == unload_epoch_before:
                    self._model_loaded = True
                    self._loaded_model_name = model
                else:
                    self._model_loaded = False
                    self._loaded_model_name = ""
                    need_delayed_unload = True
            if need_delayed_unload:
                self._schedule_unload_model(model)

            raw_response = str(resp.get("response", ""))
            cat, conf, reason, seen = parse_classification_details(raw_response)
            seen_part = f'seen="{seen}" → ' if seen else ""
            lvl = "warn" if cat == "distraction" else ("ok" if cat == "study" else "ai")
            self._log.emit(
                "LLM",
                f"({elapsed_ms:,}ms) {seen_part}{cat.upper()} ({conf:.2f}) | {reason}",
                level=lvl,
            )
            decision = AIDecision(
                category=cat,
                confidence=conf,
                reason=reason,
                source=source_label,
                model=model,
            )

            # Cache definitive answers (study or distraction) for TTL
            if cat in ("study", "distraction"):
                ttl_now = time.monotonic()
                with self._lock:
                    self._prune_cache_locked(ttl_now)
                    self._cache[cache_key] = (ttl_now + self._config.ollama_cache_ttl_sec, decision)
            return decision
        finally:
            # Wipe RAM screenshot buffers immediately after inference
            zero_bytearray(img_b64_buf)
            zero_bytearray(jpeg_buf)
            img_b64_buf = None
            jpeg_buf = None
            if "payload" in locals() and isinstance(payload, dict):
                payload.pop("images", None)

    def generate_text_json(
        self,
        system: str,
        prompt: str,
        timeout_sec: float = 11.0,
        keep_alive: str = "30s",
        num_predict: int = 220,
    ) -> dict[str, Any] | None:
        """
        One-shot text-only JSON generation serialized on the single-worker executor
        so RTX 3050 6 GB VRAM never runs two concurrent Ollama inferences.
        Returns parsed dict or None on offline/busy/timeout/malformed JSON.
        """
        # Wait at most 2s if a Layer-3 vision job is currently running
        with self._lock:
            inflight = self._inflight_future
        if inflight is not None and not inflight.done():
            try:
                inflight.result(timeout=2.0)
            except Exception:
                return None

        status = self.probe(force=False)
        if not status["ollamaOk"] or not status["ollamaModel"]:
            return None

        model = status["ollamaModel"]
        bounded_timeout = max(1.0, min(11.0, float(timeout_sec)))
        payload: dict[str, Any] = {
            "model": model,
            "system": str(system or ""),
            "prompt": str(prompt or ""),
            "stream": False,
            "think": False,
            "format": "json",
            "keep_alive": str(keep_alive or "30s"),
            "options": {
                "temperature": 0,
                "num_ctx": 4096,
                "num_predict": max(64, min(400, int(num_predict))),
            },
        }

        def _do_call() -> dict[str, Any] | None:
            resp = self._http_json("/api/generate", payload, timeout=bounded_timeout)
            if resp is None and "think" in payload:
                payload.pop("think", None)
                resp = self._http_json("/api/generate", payload, timeout=bounded_timeout)
            return resp

        with self._lock:
            unload_epoch_before = self._unload_epoch

        try:
            fut = self._executor.submit(_do_call)
            resp = fut.result(timeout=bounded_timeout + 1.0)
        except Exception:
            return None

        if not isinstance(resp, dict):
            return None

        need_delayed_unload = False
        with self._lock:
            if self._unload_epoch == unload_epoch_before:
                self._model_loaded = True
                self._loaded_model_name = model
            else:
                self._model_loaded = False
                self._loaded_model_name = ""
                need_delayed_unload = True
        if need_delayed_unload:
            self._schedule_unload_model(model)

        raw_text = str(resp.get("response", "") or "").strip()
        if not raw_text:
            return None
        candidate = raw_text
        if not (candidate.startswith("{") and candidate.endswith("}")):
            # Extract outermost JSON object (supports nested arrays/objects)
            first = candidate.find("{")
            last = candidate.rfind("}")
            if first == -1 or last <= first:
                return None
            candidate = candidate[first:last + 1]
        try:
            parsed = json.loads(candidate, parse_constant=_reject_non_finite)
            return parsed if isinstance(parsed, dict) else None
        except Exception:
            return None
