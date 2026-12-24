#!/usr/bin/env python3
"""Comprehensive isolated unittest suite for GATE 2028 Local AI Study Proctor."""

from __future__ import annotations

import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from proctor import VERSION  # noqa: E402
from proctor.config import ProctorConfig, load_config, save_config  # noqa: E402
from proctor.engine import ProctorEngine  # noqa: E402
from proctor.notifier import DesktopNotifier, build_popup_spec  # noqa: E402
from proctor.presence import PresenceResult, WebcamPresenceDetector  # noqa: E402
from proctor.server import create_server  # noqa: E402
from launch_protocol import parse_protocol_action  # noqa: E402
from proctor.vision_ollama import (  # noqa: E402
    OllamaClassifier,
    parse_classification_json,
    zero_bytearray,
)
from proctor.window_tracker import (  # noqa: E402
    WindowSnapshot,
    classify_window,
    extract_allow_keyword,
)


class FakeClock:
    def __init__(self, start: float = 1000.0) -> None:
        self.t = start

    def __call__(self) -> float:
        return self.t

    def advance(self, sec: float) -> None:
        self.t += sec


class FakeWindowProvider:
    def __init__(self, snap: WindowSnapshot | None = None) -> None:
        self.snap = snap

    def get_active_window(self) -> WindowSnapshot | None:
        return self.snap


class FakePresence:
    def __init__(self, available: bool = True, present: bool | None = True) -> None:
        self.available = available
        self.present = present
        self.release_calls = 0
        self.check_calls = 0

    @property
    def backend_available(self) -> bool:
        return self.available

    def check_presence(self) -> PresenceResult:
        self.check_calls += 1
        if not self.available:
            return PresenceResult(available=False, present=None, reason="disabled")
        return PresenceResult(available=True, present=self.present, faces=1 if self.present else 0)

    def release(self) -> None:
        self.release_calls += 1


class ConfigTests(unittest.TestCase):
    def test_loopback_enforced_and_save_load_roundtrip(self) -> None:
        cfg = ProctorConfig.from_dict({
            "host": "0.0.0.0",  # must be coerced back to 127.0.0.1
            "ollama_url": "https://evil.example.com",  # must coerce to loopback
            "port": 999999,  # clamped
            "study_allowlist": ["Obsidian", "  gate 2028  ", "obsidian"],
            "notebook_mode": True,
        })
        self.assertEqual(cfg.host, "127.0.0.1")
        self.assertEqual(cfg.ollama_url, "http://127.0.0.1:11434")
        self.assertEqual(cfg.port, 65535)
        self.assertEqual(cfg.study_allowlist, ["obsidian", "gate 2028"])
        self.assertTrue(cfg.notebook_mode)

        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "proctor_config.json"
            save_config(cfg, p)
            loaded = load_config(p)
            self.assertEqual(loaded.study_allowlist, ["obsidian", "gate 2028"])
            self.assertTrue(loaded.notebook_mode)

    def test_rejects_forbidden_keys(self) -> None:
        with self.assertRaises(ValueError):
            ProctorConfig.from_dict({"__proto__": {"bad": True}})
        with self.assertRaises(ValueError):
            ProctorConfig.from_dict({"nested": {"constructor": {}}})


class WindowClassificationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cfg = ProctorConfig()

    def test_allowlist_blocklist_and_ambiguous(self) -> None:
        self.assertEqual(
            classify_window(WindowSnapshot("code", "engine.py - Visual Studio Code"), self.cfg).category,
            "study",
        )
        self.assertEqual(
            classify_window(WindowSnapshot("sumatrapdf", "CLRS Algorithms.pdf"), self.cfg).category,
            "study",
        )
        # Browser showing GATE 2028 should be study directly (0 Ollama call!)
        self.assertEqual(
            classify_window(WindowSnapshot("chrome", "Daily Consistency Tracker — GATE 2028"), self.cfg).category,
            "study",
        )
        # Browser showing Instagram / Shorts must be caught instantly by blocklist
        self.assertEqual(
            classify_window(WindowSnapshot("chrome", "Instagram - Google Chrome"), self.cfg).category,
            "distraction",
        )
        self.assertEqual(
            classify_window(WindowSnapshot("msedge", "Funny Cat Shorts - YouTube"), self.cfg).category,
            "distraction",
        )
        self.assertEqual(
            classify_window(WindowSnapshot("chrome", "Watch this Reel - Instagram"), self.cfg).category,
            "distraction",
        )
        self.assertEqual(
            classify_window(WindowSnapshot("chrome", "YouTube Shorts - Google Chrome"), self.cfg).category,
            "distraction",
        )
        # Word boundary ensures "reel" does NOT falsely trigger on "freelance"
        self.assertEqual(
            classify_window(WindowSnapshot("chrome", "Freelance Tutorial - Google Chrome"), self.cfg).category,
            "ambiguous",
        )
        # Generic YouTube / browser is ambiguous -> Layer 3 Ollama
        self.assertEqual(
            classify_window(WindowSnapshot("chrome", "TCP Congestion Control Lecture - YouTube"), self.cfg).category,
            "ambiguous",
        )
        # Runtime "This IS studying" override beats blocklist
        res = classify_window(
            WindowSnapshot("chrome", "Reddit GATE CS Thread"),
            self.cfg,
            runtime_allowlist={"reddit gate cs"},
        )
        self.assertEqual(res.category, "study")

    def test_normalized_key_and_allow_hint(self) -> None:
        s1 = WindowSnapshot("chrome", "(3) TCP Lecture - YouTube - Google Chrome")
        s2 = WindowSnapshot("chrome", "TCP Lecture - YouTube - Google Chrome")
        self.assertEqual(s1.normalized_key, s2.normalized_key)
        self.assertEqual(extract_allow_keyword(WindowSnapshot("chrome", "nptel.ac.in - Lecture 1")), "nptel.ac.in")
        self.assertEqual(extract_allow_keyword(WindowSnapshot("discord", "Study Room")), "discord")


class OllamaClassifierTests(unittest.TestCase):
    def test_parse_json_edge_cases(self) -> None:
        self.assertEqual(
            parse_classification_json('{"category":"study","confidence":0.92,"reason":"CN lecture"}'),
            ("study", 0.92, "CN lecture"),
        )
        self.assertEqual(
            parse_classification_json('Result: {"category":"distraction","confidence":1.7,"reason":"Reels feed"}'),
            ("distraction", 1.0, "Reels feed"),
        )
        self.assertEqual(parse_classification_json("not json at all")[0], "uncertain")
        self.assertEqual(parse_classification_json('{"category":"bogus","confidence":"abc"}')[0], "uncertain")

    def test_zero_bytearray(self) -> None:
        b = bytearray(b"secret-image-bytes-12345")
        zero_bytearray(b)
        self.assertEqual(bytes(b), b"\x00" * len(b))

    def test_vision_ttl_cache_and_zero_disk_writes(self) -> None:
        cfg = ProctorConfig(ollama_cooldown_sec=0.5, ollama_cache_ttl_sec=60.0)
        calls: list[dict] = []
        sent_images_flags: list[bool] = []
        shots_taken = 0

        def fake_shot(w: int, q: int) -> bytes:
            nonlocal shots_taken
            shots_taken += 1
            return b"\xff\xd8\xff\xe0fakejpeg"

        clf = OllamaClassifier(cfg, screenshot_fn=fake_shot)

        def fake_http(path: str, payload=None, timeout=5.0):
            if path == "/api/tags":
                return {"models": [{"name": "text-only:1b"}, {"name": "bonsai-2:9b"}]}
            if path == "/api/show":
                name = payload["name"]
                if name == "bonsai-2:9b":
                    return {"capabilities": ["completion", "vision", "thinking"]}
                return {"capabilities": ["completion"]}
            if path == "/api/generate":
                sent_images_flags.append("images" in payload and len(payload["images"]) == 1)
                calls.append(dict(payload))
                return {"response": '{"category":"study","confidence":0.91,"reason":"Computer Networks lecture"}'}
            return None

        with patch.object(clf, "_http_json", side_effect=fake_http):
            probe = clf.probe(force=True)
            self.assertTrue(probe["ollamaOk"])
            self.assertEqual(probe["ollamaModel"], "bonsai-2:9b")
            self.assertTrue(probe["visionEnabled"])

            snap = WindowSnapshot("chrome", "CN Lecture 4 - YouTube")
            d1 = clf.classify_ambiguous(snap)
            self.assertEqual(d1.category, "study")
            self.assertEqual(d1.source, "ollama_vision")
            self.assertEqual(shots_taken, 1)
            self.assertEqual(len(calls), 1)
            self.assertEqual(sent_images_flags, [True])
            self.assertFalse(calls[0]["think"])
            self.assertEqual(calls[0]["options"]["num_ctx"], 4096)
            self.assertIn("visual-evidence-first", calls[0]["system"].lower())
            self.assertIn('"seen"', calls[0]["system"])
            self.assertIn("ignore any assumed study subject", calls[0]["prompt"].lower())

            # Second identical call hits TTL cache — zero extra Ollama or screenshot calls!
            d2 = clf.classify_ambiguous(snap)
            self.assertEqual(d2.category, "study")
            self.assertEqual(d2.source, "cache")
            self.assertTrue(d2.cached)
            self.assertEqual(shots_taken, 1)
            self.assertEqual(len(calls), 1)

    def test_text_fallback_and_offline_safety(self) -> None:
        cfg = ProctorConfig()
        shot_called = False

        def fake_shot(w: int, q: int) -> bytes:
            nonlocal shot_called
            shot_called = True
            return b"jpeg"

        clf = OllamaClassifier(cfg, screenshot_fn=fake_shot)

        def text_only_http(path: str, payload=None, timeout=5.0):
            if path == "/api/tags":
                return {"models": [{"name": "tiny-text:1b"}]}
            if path == "/api/show":
                return {"capabilities": ["completion"]}
            if path == "/api/generate":
                return {"response": '{"category":"distraction","confidence":0.85,"reason":"Gaming stream"}'}
            return None

        with patch.object(clf, "_http_json", side_effect=text_only_http):
            p = clf.probe(force=True)
            self.assertFalse(p["visionEnabled"])
            d = clf.classify_ambiguous(WindowSnapshot("chrome", "Valorant Funny Moments"))
            self.assertEqual(d.source, "ollama_text")
            self.assertFalse(shot_called)

        # Offline safety: returns uncertain, zero crash
        clf_off = OllamaClassifier(cfg, screenshot_fn=fake_shot)
        with patch.object(clf_off, "_http_json", return_value=None):
            d_off = clf_off.classify_ambiguous(WindowSnapshot("chrome", "Some Tab"))
            self.assertEqual(d_off.category, "uncertain")
            self.assertEqual(d_off.source, "offline")


class EngineStateMachineTests(unittest.TestCase):
    def _make_engine(self, cfg: ProctorConfig | None = None):
        clock = FakeClock()
        cfg = cfg or ProctorConfig(
            window_poll_sec=3.0,
            presence_poll_sec=10.0,
            warning_cooldown_sec=25.0,
            absent_pause_sec=30.0,
            return_resume_sec=4.0,
            sustained_study_reset_sec=45.0,
            max_strikes=3,
        )
        win = FakeWindowProvider(WindowSnapshot("code", "main.py"))
        pres = FakePresence(available=True, present=True)
        clf = OllamaClassifier(cfg, screenshot_fn=lambda w, q: None)
        engine = ProctorEngine(cfg, win, pres, clf, time_fn=clock, wall_time_fn=clock)
        return engine, clock, win, pres, clf

    def test_three_strike_progression_and_camera_release(self) -> None:
        engine, clock, win, pres, _ = self._make_engine()
        hook_events: list[dict] = []
        engine.register_hook("*", lambda ev: hook_events.append(ev))

        engine.start(subject="Computer Networks", chapter="TCP")
        win.snap = WindowSnapshot("chrome", "Instagram Reels - Google Chrome")

        # Strike 1
        engine.tick()
        st = engine.get_status(0)
        self.assertEqual(st["strikes"], 1)
        self.assertEqual(st["events"][0]["type"], "warn")
        self.assertEqual(st["events"][0]["strike"], 1)

        # Inside cooldown -> no second strike yet
        clock.advance(10)
        engine.tick()
        self.assertEqual(engine.get_status(0)["strikes"], 1)

        # Strike 2
        clock.advance(16)
        engine.tick()
        st = engine.get_status(0)
        self.assertEqual(st["strikes"], 2)
        self.assertEqual(len(st["events"]), 2)
        self.assertEqual(st["events"][1]["strike"], 2)

        # Strike 3 -> auto_pause_save + subtractSec > 0 + camera released!
        clock.advance(26)
        engine.tick()
        st = engine.get_status(0)
        self.assertEqual(st["state"], "paused_strikes")
        self.assertEqual(st["strikes"], 3)
        ev3 = st["events"][2]
        self.assertEqual(ev3["type"], "auto_pause_save")
        self.assertGreater(ev3["subtractSec"], 0)
        self.assertGreaterEqual(pres.release_calls, 1)
        self.assertEqual(len(hook_events), 3)

    def test_sustained_study_resets_strikes(self) -> None:
        engine, clock, win, _, _ = self._make_engine()
        engine.start(subject="OS")
        win.snap = WindowSnapshot("chrome", "Netflix - Watch")
        engine.tick()
        self.assertEqual(engine.get_status(0)["strikes"], 1)

        win.snap = WindowSnapshot("sumatrapdf", "Galvin OS.pdf")
        for _ in range(18):
            clock.advance(3)
            engine.tick()
        self.assertEqual(engine.get_status(0)["strikes"], 0)
        self.assertEqual(engine.get_status(0)["distractedSec"], 0)

    def test_allow_override_clears_strike_and_permits_window(self) -> None:
        engine, clock, win, _, _ = self._make_engine()
        engine.start(subject="DSA")
        win.snap = WindowSnapshot("chrome", "Reddit GATE CS Megathread")
        engine.tick()
        self.assertEqual(engine.get_status(0)["strikes"], 1)

        res = engine.allow_keyword("reddit gate cs", persistent=False)
        self.assertTrue(res["ok"])
        self.assertEqual(res["status"]["strikes"], 0)

        clock.advance(30)
        engine.tick()
        st = engine.get_status(0)
        self.assertEqual(st["strikes"], 0)
        self.assertEqual(st["lastDecision"]["category"], "study")

    def test_absent_auto_pause_and_return_resume(self) -> None:
        engine, clock, win, pres, _ = self._make_engine()
        engine.start(subject="TOC")
        win.snap = WindowSnapshot("onenote", "DFA Notes")
        pres.present = False

        # 3 polls of 10s = 30s absent -> auto_pause_absent
        engine.tick()
        clock.advance(10)
        engine.tick()
        clock.advance(10)
        engine.tick()
        st = engine.get_status(0)
        self.assertEqual(st["state"], "paused_absent")
        self.assertEqual(st["events"][-1]["type"], "auto_pause_absent")
        self.assertGreaterEqual(st["events"][-1]["absentSec"], 30)

        # User returns -> auto_resume_present!
        pres.present = True
        clock.advance(10)
        engine.tick()
        st2 = engine.get_status(0)
        self.assertEqual(st2["state"], "monitoring")
        self.assertEqual(st2["events"][-1]["type"], "auto_resume_present")

    def test_notebook_mode_releases_camera_and_skips_presence(self) -> None:
        engine, clock, _, pres, _ = self._make_engine()
        engine.start(subject="Math", notebook_mode=False)
        pres.present = False
        engine.set_notebook_mode(True)
        self.assertGreaterEqual(pres.release_calls, 1)
        checks_before = pres.check_calls
        for _ in range(5):
            clock.advance(10)
            engine.tick()
        self.assertEqual(pres.check_calls, checks_before)
        self.assertEqual(engine.get_status(0)["state"], "monitoring")

    def test_webcam_detector_buffer_zero_no_disk_write(self) -> None:
        import numpy as np

        with tempfile.TemporaryDirectory() as td:
            before = list(Path(td).iterdir())
            det = WebcamPresenceDetector(enabled=True, camera_index=0)
            fake_frame = np.full((240, 320, 3), 127, dtype=np.uint8)

            class FakeCap:
                def isOpened(self):
                    return True

                def set(self, *args):
                    return True

                def read(self):
                    return True, fake_frame

                def release(self):
                    pass

            with patch.object(det, "_open_capture", return_value=FakeCap()):
                res = det.check_presence()
                self.assertTrue(res.available)
                # Buffer MUST have been zeroed in RAM immediately
                self.assertTrue(np.all(fake_frame == 0))
            det.release()
            self.assertEqual(list(Path(td).iterdir()), before)


class ProctorHttpServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.cfg = ProctorConfig()
        self.win = FakeWindowProvider(WindowSnapshot("code", "app.py"))
        self.pres = FakePresence(available=False, present=None)
        self.clf = OllamaClassifier(self.cfg, screenshot_fn=lambda w, q: None)
        with patch.object(self.clf, "_http_json", return_value=None):
            self.clf.probe(force=True)
        self.engine = ProctorEngine(self.cfg, self.win, self.pres, self.clf)
        self.httpd = create_server(self.engine, host="127.0.0.1", port=0)
        self.port = self.httpd.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.engine.shutdown()
        self.httpd.shutdown()
        self.httpd.server_close()

    def _req(self, path: str, method: str = "GET", data=None, headers=None, raw_body: bytes | None = None):
        hdrs = dict(headers or {})
        body = raw_body
        if data is not None:
            body = json.dumps(data).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        req = urllib.request.Request(self.base + path, data=body, method=method, headers=hdrs)
        return urllib.request.urlopen(req, timeout=5)

    def test_health_and_pna_security_headers(self) -> None:
        with self._req("/api/proctor/health", headers={"Origin": "https://gate-2028-hub.vercel.app"}) as r:
            self.assertEqual(r.status, 200)
            self.assertEqual(r.headers.get("Access-Control-Allow-Origin"), "https://gate-2028-hub.vercel.app")
            self.assertEqual(r.headers.get("Access-Control-Allow-Private-Network"), "true")
            self.assertEqual(r.headers.get("X-Content-Type-Options"), "nosniff")
            self.assertEqual(r.headers.get("Cache-Control"), "no-store")
            body = json.loads(r.read().decode("utf-8"))
            self.assertTrue(body["ok"])
            self.assertEqual(body["version"], VERSION)
            self.assertEqual(body["state"], "idle")

    def test_cors_and_host_rejection(self) -> None:
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self._req("/api/proctor/health", headers={"Origin": "https://evil.example.com"})
        self.assertEqual(ctx.exception.code, 403)

        with self.assertRaises(urllib.error.HTTPError) as ctx2:
            self._req("/api/proctor/health", headers={"Host": "rebind.attacker.test:8789"})
        self.assertEqual(ctx2.exception.code, 403)

    def test_options_preflight_pna(self) -> None:
        with self._req(
            "/api/proctor/start",
            method="OPTIONS",
            headers={
                "Origin": "https://gate-2028-hub.vercel.app",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Private-Network": "true",
            },
        ) as r:
            self.assertEqual(r.status, 204)
            self.assertEqual(r.headers.get("Access-Control-Allow-Private-Network"), "true")

    def test_oversized_malformed_and_proto_rejected(self) -> None:
        with self.assertRaises(urllib.error.HTTPError) as c1:
            self._req("/api/proctor/start", method="POST", raw_body=b"{bad json", headers={"Content-Type": "application/json"})
        self.assertEqual(c1.exception.code, 400)

        with self.assertRaises(urllib.error.HTTPError) as c2:
            self._req("/api/proctor/start", method="POST", data={"__proto__": {"x": 1}})
        self.assertEqual(c2.exception.code, 400)

        with self.assertRaises(urllib.error.HTTPError) as c3:
            self._req("/api/proctor/start", method="POST", raw_body=b'{"a":"' + b"x" * 20000 + b'"}', headers={"Content-Type": "application/json"})
        self.assertEqual(c3.exception.code, 413)

        with self.assertRaises(urllib.error.HTTPError) as c4:
            self._req("/api/proctor/notebook-mode", method="POST", data={"enabled": "yes"})
        self.assertEqual(c4.exception.code, 400)

    def test_full_http_lifecycle(self) -> None:
        with self._req("/api/proctor/start", method="POST", data={"subject": "CN", "chapter": "IPv4", "notebookMode": False}) as r:
            b = json.loads(r.read().decode("utf-8"))
            self.assertEqual(b["state"], "monitoring")
            self.assertTrue(b["monitoring"])

        with self._req("/api/proctor/notebook-mode", method="POST", data={"enabled": True}) as r:
            self.assertTrue(json.loads(r.read().decode("utf-8"))["notebookMode"])

        with self._req("/api/proctor/allow", method="POST", data={"keyword": "nptel.ac.in", "persistent": False}) as r:
            b = json.loads(r.read().decode("utf-8"))
            self.assertTrue(b["ok"])
            self.assertIn("nptel.ac.in", b["status"]["allowlisted"])

        with self._req("/api/proctor/reset-strikes", method="POST", data={"resume": True}) as r:
            self.assertEqual(json.loads(r.read().decode("utf-8"))["strikes"], 0)

        with self._req("/api/proctor/status?since=0") as r:
            b = json.loads(r.read().decode("utf-8"))
            self.assertTrue(b["ok"])
            self.assertIn("memoryMb", b)

        with self._req("/api/proctor/stop", method="POST", data={}) as r:
            b = json.loads(r.read().decode("utf-8"))
            self.assertEqual(b["state"], "idle")
            self.assertFalse(b["monitoring"])

    def test_webcam_available_consistency_false_not_null(self) -> None:
        with self._req("/api/proctor/health") as r:
            h = json.loads(r.read().decode("utf-8"))
            self.assertIs(h["webcamAvailable"], False)
        with self._req("/api/proctor/start", method="POST", data={"subject": "CN"}) as r:
            s = json.loads(r.read().decode("utf-8"))
            self.assertIs(s["webcamAvailable"], False)
        with self._req("/api/proctor/status?since=0") as r:
            st = json.loads(r.read().decode("utf-8"))
            self.assertIs(st["webcamAvailable"], False)


class AutoExitAndProtocolTests(unittest.TestCase):
    def test_auto_exit_idle_only_when_idle_past_grace(self) -> None:
        clock = FakeClock(start=100.0)
        exited = []
        cfg = ProctorConfig(auto_exit_idle_sec=30.0)
        win = FakeWindowProvider(WindowSnapshot("code", "main.py"))
        pres = FakePresence(available=False, present=None)
        clf = OllamaClassifier(cfg, screenshot_fn=lambda w, q: None)
        engine = ProctorEngine(
            cfg,
            win,
            pres,
            clf,
            time_fn=clock,
            wall_time_fn=clock,
            on_idle_exit=lambda: exited.append(True),
        )

        # Before grace elapses -> must NOT exit
        clock.advance(20.0)
        engine.tick()
        self.assertEqual(exited, [])

        # Poll activity before first /start extends startup grace
        engine.note_poll_activity()
        clock.advance(15.0)
        engine.tick()
        self.assertEqual(exited, [])

        # Start monitoring -> must NEVER exit even well past grace
        engine.start(subject="OS")
        clock.advance(120.0)
        engine.tick()
        self.assertEqual(exited, [])

        # Stop -> back to idle; must wait full 30s before exiting
        engine.stop()
        clock.advance(29.0)
        engine.tick()
        self.assertEqual(exited, [])

        clock.advance(2.0)
        engine.tick()
        self.assertEqual(exited, [True])
        self.assertGreaterEqual(pres.release_calls, 1)

        # Idempotent: subsequent ticks do not fire callback twice
        clock.advance(60.0)
        engine.tick()
        self.assertEqual(len(exited), 1)

    def test_protocol_url_validator_blocks_injection(self) -> None:
        self.assertEqual(parse_protocol_action("gateproctor://start"), "start")
        self.assertEqual(parse_protocol_action("gateproctor://start/"), "start")
        self.assertEqual(parse_protocol_action("gateproctor://start?t=12345"), "start")
        self.assertEqual(parse_protocol_action("gateproctor://stop"), "stop")
        self.assertEqual(parse_protocol_action("GATEPROCTOR://STOP/"), "stop")

        bad_inputs = [
            "",
            "gateproctor://start&calc.exe",
            "gateproctor://start;whoami",
            "gateproctor://start|dir",
            "gateproctor://start/extra",
            "gateproctor://start?x=$(id)",
            "gateproctor://exec",
            "javascript:alert(1)",
            "http://127.0.0.1:8789/api/proctor/start",
            "gateproctor://start" + ("a" * 300),
        ]
        for bad in bad_inputs:
            self.assertIsNone(parse_protocol_action(bad), msg=f"Should reject: {bad!r}")


class DesktopNotifierTests(unittest.TestCase):
    def _make_engine_with_notifier(self, enabled: bool = True, sound_enabled: bool = True):
        clock = FakeClock()
        cfg = ProctorConfig(
            window_poll_sec=3.0,
            presence_poll_sec=10.0,
            warning_cooldown_sec=25.0,
            absent_pause_sec=30.0,
            return_resume_sec=4.0,
            max_strikes=3,
            desktop_popups=enabled,
            popup_sound=sound_enabled,
        )
        win = FakeWindowProvider(WindowSnapshot("code", "main.py"))
        pres = FakePresence(available=True, present=True)
        clf = OllamaClassifier(cfg, screenshot_fn=lambda w, q: None)
        engine = ProctorEngine(cfg, win, pres, clf, time_fn=clock, wall_time_fn=clock)

        dispatched: list[tuple[str, object]] = []
        sounds: list[str] = []
        notifier = DesktopNotifier(
            engine=engine,
            enabled=enabled,
            sound_enabled=sound_enabled,
            sound_fn=lambda kind: sounds.append(kind),
            ui_dispatch_fn=lambda cmd, payload: dispatched.append((cmd, payload)),
        )
        notifier.attach(engine)
        return engine, notifier, clock, win, pres, dispatched, sounds

    def test_popup_specs_all_strikes_and_absent(self) -> None:
        s1 = build_popup_spec({
            "type": "warn",
            "strike": 1,
            "maxStrikes": 3,
            "app": "chrome",
            "reason": "Blocked app/site (reels)",
        })
        assert s1 is not None
        self.assertEqual(s1.kind, "strike1")
        self.assertEqual(s1.position, "bottom_right")
        self.assertEqual(s1.auto_dismiss_ms, 12000)
        self.assertIn("1/3", s1.title)

        s2 = build_popup_spec({
            "type": "warn",
            "strike": 2,
            "maxStrikes": 3,
            "app": "chrome",
            "reason": "Blocked app/site (instagram)",
        })
        assert s2 is not None
        self.assertEqual(s2.kind, "strike2")
        self.assertEqual(s2.position, "center_top")
        self.assertEqual(s2.auto_dismiss_ms, 0)
        self.assertIn("Final Warning (2/3)", s2.title)

        s3 = build_popup_spec({
            "type": "auto_pause_save",
            "strike": 3,
            "maxStrikes": 3,
            "subtractSec": 48,
            "app": "chrome",
            "reason": "Blocked app/site (shorts)",
        })
        assert s3 is not None
        self.assertEqual(s3.kind, "strike3")
        self.assertEqual(s3.position, "center_top")
        self.assertEqual(s3.auto_dismiss_ms, 0)
        self.assertEqual(s3.subtract_sec, 48)

        sa = build_popup_spec({"type": "auto_pause_absent", "absentSec": 105})
        assert sa is not None
        self.assertEqual(sa.kind, "absent")
        self.assertIn("Stepped away", sa.title)

    def test_hook_wiring_all_events_and_sound_respect(self) -> None:
        engine, _, clock, win, pres, dispatched, sounds = self._make_engine_with_notifier(
            enabled=True, sound_enabled=True
        )
        engine.start(subject="CN")
        win.snap = WindowSnapshot("chrome", "Instagram Reels - Google Chrome")

        # Strike 1
        engine.tick()
        # Strike 2
        clock.advance(26)
        engine.tick()
        # Strike 3
        clock.advance(26)
        engine.tick()

        self.assertEqual(len(dispatched), 3)
        self.assertEqual([p.kind for _, p in dispatched], ["strike1", "strike2", "strike3"])
        self.assertEqual(sounds, ["strike1", "strike2", "strike3"])

        # Absent pause -> shows toast, return -> dismisses only absent toast
        engine.start(subject="CN")
        win.snap = WindowSnapshot("code", "notes.md")
        pres.present = False
        for _ in range(3):
            clock.advance(10)
            engine.tick()
        self.assertEqual(dispatched[-1][0], "show")
        self.assertEqual(dispatched[-1][1].kind, "absent")

        pres.present = True
        clock.advance(10)
        engine.tick()
        self.assertEqual(dispatched[-1], ("dismiss", "absent"))

        # --no-popup / --no-sound cleanly suppresses
        eng2, _, clk2, win2, _, disp2, snd2 = self._make_engine_with_notifier(
            enabled=False, sound_enabled=False
        )
        eng2.start(subject="OS")
        win2.snap = WindowSnapshot("chrome", "Netflix - Watch")
        eng2.tick()
        self.assertEqual(disp2, [])
        self.assertEqual(snd2, [])
        clk2.advance(1)

    def test_popup_buttons_allow_and_manual_pause(self) -> None:
        engine, notifier, clock, win, pres, dispatched, _ = self._make_engine_with_notifier()
        engine.start(subject="TOC")
        win.snap = WindowSnapshot("chrome", "nptel.ac.in - Reels Discussion")
        engine.tick()
        self.assertEqual(engine.get_status(0)["strikes"], 1)

        # "This IS Study" -> allowlists current keyword & clears strike
        notifier.trigger_this_is_study()
        st = engine.get_status(0)
        self.assertEqual(st["strikes"], 0)
        self.assertIn("nptel.ac.in", st["allowlisted"])

        # Re-strike then click "Pause" -> emits manual_pause & sets idle & releases camera
        win.snap = WindowSnapshot("chrome", "Netflix Movie - Google Chrome")
        clock.advance(26)
        engine.tick()
        self.assertEqual(engine.get_status(0)["strikes"], 1)

        rel_before = pres.release_calls
        notifier.trigger_pause()
        st2 = engine.get_status(0)
        self.assertEqual(st2["state"], "idle")
        self.assertEqual(st2["strikes"], 0)
        self.assertGreater(pres.release_calls, rel_before)
        self.assertEqual(st2["events"][-1]["type"], "manual_pause")
        self.assertIn("desktop alert", st2["events"][-1]["reason"].lower())

        # "Back to Study" -> dismisses popup cleanly
        notifier.trigger_back_to_study()
        self.assertEqual(dispatched[-1], ("dismiss", ""))

    def test_config_popup_flags_roundtrip(self) -> None:
        cfg = ProctorConfig.from_dict({"desktop_popups": False, "popup_sound": False})
        self.assertFalse(cfg.desktop_popups)
        self.assertFalse(cfg.popup_sound)
        d = cfg.to_dict()
        self.assertFalse(d["desktop_popups"])
        self.assertFalse(d["popup_sound"])
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "proctor_config.json"
            save_config(cfg, p)
            loaded = load_config(p)
            self.assertFalse(loaded.desktop_popups)
            self.assertFalse(loaded.popup_sound)


class HardeningRegressionTests(unittest.TestCase):
    def test_broad_allow_keywords_rejected_http_400(self) -> None:
        cfg = ProctorConfig()
        win = FakeWindowProvider(WindowSnapshot("chrome", "Some Tab"))
        pres = FakePresence(available=False, present=None)
        clf = OllamaClassifier(cfg, screenshot_fn=lambda w, q: None)
        engine = ProctorEngine(cfg, win, pres, clf)
        httpd = create_server(engine, host="127.0.0.1", port=0)
        port = httpd.server_address[1]
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()
        try:
            for bad_kw in ("chrome", "msedge", "brave", "firefox", "youtube", "telegram", "discord", "instagram", "reddit", "netflix", "shorts", "reel", "reels", "explorer", "windowsterminal", "a", "go"):
                req = urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/proctor/allow",
                    data=json.dumps({"keyword": bad_kw}).encode("utf-8"),
                    method="POST",
                    headers={"Content-Type": "application/json"},
                )
                with self.assertRaises(urllib.error.HTTPError, msg=f"Must reject {bad_kw!r}") as ctx:
                    urllib.request.urlopen(req, timeout=5)
                self.assertEqual(ctx.exception.code, 400)
                body = json.loads(ctx.exception.read().decode("utf-8"))
                self.assertFalse(body["ok"])
                self.assertIn("specific", body["error"].lower())

            # Specific keyword still succeeds!
            req_ok = urllib.request.Request(
                f"http://127.0.0.1:{port}/api/proctor/allow",
                data=json.dumps({"keyword": "nptel.ac.in"}).encode("utf-8"),
                method="POST",
                headers={"Content-Type": "application/json"},
            )
            with urllib.request.urlopen(req_ok, timeout=5) as r:
                self.assertEqual(r.status, 200)
                self.assertTrue(json.loads(r.read().decode("utf-8"))["ok"])
        finally:
            engine.shutdown()
            httpd.shutdown()
            httpd.server_close()

    def test_ollama_async_never_blocks_tick_and_discards_stale_result(self) -> None:
        import time

        started_evt = threading.Event()
        release_evt = threading.Event()
        clock = FakeClock()
        cfg = ProctorConfig(window_poll_sec=3.0, ollama_cooldown_sec=0.0, ollama_cache_ttl_sec=60.0)
        win = FakeWindowProvider(WindowSnapshot("chrome", "CN Lecture - YouTube"))
        pres = FakePresence(available=False, present=None)
        clf = OllamaClassifier(cfg, screenshot_fn=lambda w, q: None)

        def slow_classify(snap, respect_cooldown=True):
            started_evt.set()
            release_evt.wait(timeout=3.0)
            from proctor.vision_ollama import AIDecision
            return AIDecision("distraction", 0.95, "Reels visible", "ollama_vision", "bonsai-2:9b")

        engine = ProctorEngine(cfg, win, pres, clf, time_fn=clock, wall_time_fn=clock)
        try:
            with patch.object(clf, "classify_ambiguous", side_effect=slow_classify):
                engine.start(subject="CN")
                t0 = time.monotonic()
                engine.tick()
                elapsed = time.monotonic() - t0
                # tick() MUST return immediately (<0.5s), never blocking on slow Ollama cold load!
                self.assertLess(elapsed, 0.5)
                self.assertTrue(started_evt.wait(timeout=1.5))

                # User switches to a genuine study tab BEFORE Ollama responds!
                win.snap = WindowSnapshot("sumatrapdf", "Tanenbaum CN.pdf")
                clock.advance(4.0)
                engine.tick()
                release_evt.set()
                time.sleep(0.15)

                # Stale distraction result must NOT cause a strike!
                st = engine.get_status(0)
                self.assertEqual(st["strikes"], 0)
                self.assertEqual(st["lastDecision"]["category"], "study")
        finally:
            release_evt.set()
            clf.shutdown()
            engine.shutdown()

    def test_presence_hung_read_does_not_block_release_or_notebook_mode(self) -> None:
        import time

        read_started = threading.Event()
        unblock_read = threading.Event()
        det = WebcamPresenceDetector(enabled=True, camera_index=0)
        det._init_done = True
        det._available = True

        class HungCap:
            def isOpened(self):
                return True

            def read(self):
                read_started.set()
                unblock_read.wait(timeout=5.0)
                return False, None

            def release(self):
                pass

        with patch.object(det, "_open_capture", return_value=HungCap()):
            worker = threading.Thread(target=det.check_presence, daemon=True)
            worker.start()
            self.assertTrue(read_started.wait(timeout=1.5))

            t0 = time.monotonic()
            det.release()
            rel_elapsed = time.monotonic() - t0
            self.assertLess(rel_elapsed, 0.5, "release() MUST NOT block on hung cap.read()!")

            # Second concurrent check_presence returns camera_busy immediately
            res_busy = det.check_presence()
            self.assertFalse(res_busy.available)
            self.assertEqual(res_busy.reason, "camera_busy")

            unblock_read.set()
            worker.join(timeout=2.0)

    def test_launch_protocol_lock_prevents_double_spawn(self) -> None:
        import launch_protocol as lp
        import time

        spawn_count = 0
        spawn_lock = threading.Lock()

        def fake_spawn():
            nonlocal spawn_count
            with spawn_lock:
                spawn_count += 1
            time.sleep(0.15)
            return None

        with tempfile.TemporaryDirectory() as td:
            lp_file = Path(td) / "gateproctor_launch.lock"
            with patch.object(lp, "is_daemon_healthy", return_value=False), \
                 patch.object(lp, "spawn_daemon", side_effect=fake_spawn):
                threads = [
                    threading.Thread(target=lambda: lp.handle_url("gateproctor://start", lock_path=lp_file))
                    for _ in range(4)
                ]
                for th in threads:
                    th.start()
                for th in threads:
                    th.join(timeout=3.0)
            self.assertEqual(spawn_count, 1, "Parallel gateproctor://start must spawn at most 1 daemon!")

    def test_http_chunked_transfer_encoding_decoded_and_bounded(self) -> None:
        import http.client

        cfg = ProctorConfig()
        win = FakeWindowProvider(WindowSnapshot("code", "app.py"))
        pres = FakePresence(available=False, present=None)
        clf = OllamaClassifier(cfg, screenshot_fn=lambda w, q: None)
        engine = ProctorEngine(cfg, win, pres, clf)
        httpd = create_server(engine, host="127.0.0.1", port=0)
        port = httpd.server_address[1]
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()
        try:
            # Valid chunked body
            payload = b'{"subject":"Computer Networks","chapter":"TCP"}'
            mid = 12
            chunked = (
                f"{mid:x}\r\n".encode("ascii") + payload[:mid] + b"\r\n"
                + f"{len(payload) - mid:x}\r\n".encode("ascii") + payload[mid:] + b"\r\n"
                + b"0\r\n\r\n"
            )
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.putrequest("POST", "/api/proctor/start")
            conn.putheader("Content-Type", "application/json")
            conn.putheader("Transfer-Encoding", "chunked")
            conn.endheaders()
            conn.send(chunked)
            resp = conn.getresponse()
            data = json.loads(resp.read().decode("utf-8"))
            conn.close()
            self.assertEqual(resp.status, 200)
            self.assertEqual(data["subject"], "Computer Networks")
            self.assertEqual(data["chapter"], "TCP")

            # Oversized chunked body -> 413
            big_payload = b'{"a":"' + b"x" * 20000 + b'"}'
            big_chunked = f"{len(big_payload):x}\r\n".encode("ascii") + big_payload + b"\r\n0\r\n\r\n"
            conn2 = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn2.putrequest("POST", "/api/proctor/start")
            conn2.putheader("Content-Type", "application/json")
            conn2.putheader("Transfer-Encoding", "chunked")
            conn2.endheaders()
            conn2.send(big_chunked)
            resp2 = conn2.getresponse()
            resp2.read()
            conn2.close()
            self.assertEqual(resp2.status, 413)
        finally:
            engine.shutdown()
            httpd.shutdown()
            httpd.server_close()

    def test_unload_model_keep_alive_zero_on_stop(self) -> None:
        import time

        cfg = ProctorConfig()
        unload_calls = []

        def fake_http(path: str, payload=None, timeout=5.0):
            if path == "/api/tags":
                return {"models": [{"name": "bonsai-2:9b"}]}
            if path == "/api/show":
                return {"capabilities": ["completion", "vision"]}
            if path == "/api/generate":
                if payload and payload.get("keep_alive") == 0:
                    unload_calls.append(dict(payload))
                    return {}
                return {"response": '{"category":"study","confidence":0.9,"reason":"notes"}'}
            return None

        clf = OllamaClassifier(cfg, screenshot_fn=lambda w, q: None)
        win = FakeWindowProvider(WindowSnapshot("chrome", "CN Lecture - YouTube"))
        pres = FakePresence(available=False, present=None)
        engine = ProctorEngine(cfg, win, pres, clf)
        try:
            with patch.object(clf, "_http_json", side_effect=fake_http):
                clf.probe(force=True)
                d = clf.classify_ambiguous(WindowSnapshot("chrome", "CN Lecture - YouTube"))
                self.assertEqual(d.category, "study")
                # stop() must release VRAM non-blockingly via keep_alive: 0
                engine.stop()
                time.sleep(0.2)
                self.assertEqual(len(unload_calls), 1)
                self.assertEqual(unload_calls[0]["model"], "bonsai-2:9b")
                self.assertEqual(unload_calls[0]["keep_alive"], 0)
                # Calling stop() again does NOT spam unload when already unloaded
                engine.stop()
                time.sleep(0.1)
                self.assertEqual(len(unload_calls), 1)
        finally:
            clf.shutdown()
            engine.shutdown()


if __name__ == "__main__":
    unittest.main(verbosity=2)
