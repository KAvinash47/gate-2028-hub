"""RAM-only webcam presence detector (OpenCV Haar cascade, zero disk writes)."""

from __future__ import annotations

import os
import threading
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class PresenceResult:
    available: bool
    present: bool | None  # None = skipped/unavailable/notebook_mode
    faces: int = 0
    reason: str = ""


class WebcamPresenceDetector:
    """
    Captures ONE single downscaled grayscale frame in RAM per poll interval,
    runs a tiny Haar cascade face check, zeros & discards the pixel buffer
    immediately, and releases the camera device whenever paused/stopped/notebook mode.
    """

    def __init__(self, enabled: bool = True, camera_index: int = 0) -> None:
        self._enabled = bool(enabled)
        self._camera_index = int(camera_index)
        self._lock = threading.Lock()
        self._cap: Any = None
        self._cv2: Any = None
        self._cascade: Any = None
        self._init_done = False
        self._available = False
        self._init_error = ""

    def _ensure_backend(self) -> bool:
        if self._init_done:
            return self._available
        self._init_done = True
        if not self._enabled:
            self._available = False
            self._init_error = "Webcam disabled by config"
            return False
        try:
            import cv2  # type: ignore

            cascade_path = os.path.join(cv2.data.haarcascades, "haarcascade_frontalface_default.xml")
            if not os.path.isfile(cascade_path):
                self._available = False
                self._init_error = "Haar cascade XML missing"
                return False
            cascade = cv2.CascadeClassifier(cascade_path)
            if cascade.empty():
                self._available = False
                self._init_error = "Haar cascade failed to load"
                return False
            self._cv2 = cv2
            self._cascade = cascade
            self._available = True
            return True
        except Exception as exc:
            self._available = False
            self._init_error = f"OpenCV unavailable ({type(exc).__name__})"
            return False

    @property
    def backend_available(self) -> bool:
        with self._lock:
            return self._ensure_backend()

    def probe_camera(self) -> bool:
        """Light availability probe that immediately releases the camera handle."""
        with self._lock:
            if not self._ensure_backend():
                return False
            if self._cap is not None:
                return True
            cap = None
            try:
                cap = self._open_capture()
                ok = bool(cap is not None and cap.isOpened())
                return ok
            except Exception:
                return False
            finally:
                if cap is not None:
                    try:
                        cap.release()
                    except Exception:
                        pass

    def _open_capture(self) -> Any:
        cv2 = self._cv2
        # Prefer DirectShow on Windows for fast open/release & clean LED behavior
        backend = getattr(cv2, "CAP_DSHOW", None)
        if os.name == "nt" and backend is not None:
            cap = cv2.VideoCapture(self._camera_index, backend)
            if cap.isOpened():
                cap.set(cv2.CAP_PROP_FRAME_WIDTH, 320)
                cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 240)
                cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
                return cap
            try:
                cap.release()
            except Exception:
                pass
        cap = cv2.VideoCapture(self._camera_index)
        if cap.isOpened():
            cap.set(cv2.CAP_PROP_FRAME_WIDTH, 320)
            cap.set(cv2.CAP_PROP_FRAME_HEIGHT, 240)
            cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        return cap

    def check_presence(self) -> PresenceResult:
        """Grab 1 RAM-only frame, detect face, zero buffer immediately."""
        with self._lock:
            if not self._ensure_backend():
                return PresenceResult(available=False, present=None, reason=self._init_error or "disabled")

            frame = None
            small = None
            gray = None
            cap_opened_here = False
            try:
                if self._cap is None or not self._cap.isOpened():
                    self._cap = self._open_capture()
                    cap_opened_here = True
                if self._cap is None or not self._cap.isOpened():
                    self._release_locked()
                    return PresenceResult(available=False, present=None, reason="No webcam or access denied")

                # Flush 1 stale buffered frame if we just opened
                if cap_opened_here:
                    self._cap.read()
                ok, frame = self._cap.read()
                if not ok or frame is None:
                    self._release_locked()
                    return PresenceResult(available=False, present=None, reason="Empty frame")

                cv2 = self._cv2
                small = cv2.resize(frame, (320, 240))
                gray = cv2.cvtColor(small, cv2.COLOR_BGR2GRAY)
                faces = self._cascade.detectMultiScale(
                    gray,
                    scaleFactor=1.15,
                    minNeighbors=4,
                    minSize=(40, 40),
                )
                count = int(len(faces)) if faces is not None else 0
                return PresenceResult(
                    available=True,
                    present=(count > 0),
                    faces=count,
                    reason="face_detected" if count > 0 else "no_face_detected",
                )
            except Exception as exc:
                self._release_locked()
                return PresenceResult(available=False, present=None, reason=f"camera_error:{type(exc).__name__}")
            finally:
                # Immediately zero & drop all pixel buffers in RAM (never written to disk)
                for buf in (gray, small, frame):
                    if buf is not None:
                        try:
                            buf.fill(0)
                        except Exception:
                            pass
                gray = None
                small = None
                frame = None

    def _release_locked(self) -> None:
        if self._cap is not None:
            try:
                self._cap.release()
            except Exception:
                pass
            self._cap = None

    def release(self) -> None:
        """Immediately release webcam handle (called on stop, pause, or notebook mode)."""
        with self._lock:
            self._release_locked()
