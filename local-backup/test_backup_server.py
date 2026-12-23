#!/usr/bin/env python3
"""Isolated unittest suite for GATE 2028 Hub local backup server (temp dirs only)."""

from __future__ import annotations

import datetime as dt
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import backup_server as bs  # noqa: E402


class BackupStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.store = bs.BackupStore(self.root)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_save_dedup_restore_and_verify(self) -> None:
        payload = {"assignments": {"2027-01": ["dsa", "os"]}, "completed": ["dsa"]}
        r1 = self.store.save_snapshot("planner", payload, source="browser")
        self.assertTrue(r1["ok"])
        self.assertFalse(r1["deduplicated"])
        self.assertEqual(r1["totalSnapshots"], 1)

        # Identical save is deduplicated
        r2 = self.store.save_snapshot("planner", payload, source="browser")
        self.assertTrue(r2["deduplicated"])
        self.assertEqual(r2["id"], r1["id"])
        self.assertEqual(r2["totalSnapshots"], 1)

        # Latest JSON mirror exists and matches
        latest_file = self.root / "latest" / "planner.json"
        self.assertTrue(latest_file.is_file())
        self.assertEqual(json.loads(latest_file.read_text(encoding="utf-8")), payload)

        # Restore roundtrip
        restored = self.store.restore_snapshot(app_key="planner")
        self.assertEqual(restored["payload"], payload)
        self.assertEqual(restored["sha256"], r1["sha256"])

        # Full verify passes
        v = self.store.verify_all()
        self.assertTrue(v["ok"], v["issues"])
        self.assertEqual(v["checkedSnapshots"], 1)
        self.assertEqual(v["checkedLatest"], 1)

    def test_tamper_detection_on_disk(self) -> None:
        r = self.store.save_snapshot("tracker", {"days": {"2026-12-23": {"hours": 3}}}, source="browser")
        listed = self.store.list_snapshots(app_key="tracker")
        snap_file = self.root / listed[0]["relPath"]
        snap_file.write_text('{"days":{"2026-12-23":{"hours":999}}}', encoding="utf-8")

        with self.assertRaises(RuntimeError):
            self.store.restore_snapshot(snap_id=r["id"])

        v = self.store.verify_all()
        self.assertFalse(v["ok"])
        self.assertTrue(any("disk SHA-256 mismatch" in msg for msg in v["issues"]))

    def test_rejects_forbidden_keys_and_invalid_appkey(self) -> None:
        with self.assertRaises(ValueError):
            self.store.save_snapshot("planner", {"nested": {"__proto__": {"polluted": True}}})
        with self.assertRaises(ValueError):
            self.store.save_snapshot("planner", {"constructor": {}})
        with self.assertRaises(ValueError):
            self.store.save_snapshot("planner", {"a": [{"prototype": 1}]})
        with self.assertRaises(ValueError):
            self.store.save_snapshot("evil/../key", {"a": 1})

    def test_oversized_payload_rejected(self) -> None:
        big = {"pad": "x" * (bs.MAX_SINGLE_BYTES + 100)}
        with self.assertRaises(OverflowError):
            self.store.save_snapshot("syllabus", big)

    def test_export_bundle_and_initial_manifest_verify(self) -> None:
        self.store.save_snapshot("planner", {"assignments": {}}, source="browser")
        self.store.save_snapshot("mocks", {"mocks": [{"name": "FLT 1", "score": 52}]}, source="browser")

        out = self.root / "exported_bundle.json"
        res = self.store.export_bundle(out)
        self.assertTrue(res["ok"])
        data = json.loads(out.read_text(encoding="utf-8"))
        self.assertEqual(data["format"], "gate-2028-hub-backup-v1")
        self.assertIn("planner", data["data"])
        self.assertIn("mocks", data["data"])

        # Pre-wave3c initial backup directory is untouched and verified
        init_dir = self.root / "initial_pre_wave3c_test"
        init_dir.mkdir()
        sample = b'{"ok":true}'
        (init_dir / "sample.json").write_bytes(sample)
        (init_dir / "MANIFEST.json").write_text(
            json.dumps({"files": [{"file": "sample.json", "sha256": bs.sha256_bytes(sample)}]}),
            encoding="utf-8",
        )
        v = self.store.verify_all()
        self.assertTrue(v["ok"], v["issues"])
        self.assertEqual(v["checkedInitialFiles"], 1)

    def test_retention_keeps_sole_snapshot_and_prunes_old_duplicates(self) -> None:
        # Save 3 distinct snapshots and manually backdate 2 of them
        r1 = self.store.save_snapshot("planner", {"v": 1})
        r2 = self.store.save_snapshot("planner", {"v": 2})
        r3 = self.store.save_snapshot("planner", {"v": 3})

        conn = self.store._connect(readonly=False)
        old_ts = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=30)).isoformat()
        old_ts_same_day = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=30, seconds=120)).isoformat()
        conn.execute("UPDATE snapshots SET saved_at = ? WHERE id = ?", (old_ts_same_day, r1["id"]))
        conn.execute("UPDATE snapshots SET saved_at = ? WHERE id = ?", (old_ts, r2["id"]))
        conn.commit()
        conn.close()

        ret = self.store.apply_retention()
        self.assertEqual(ret["removed"], 1)  # r1 pruned, r2 kept as daily latest, r3 kept as latest
        remaining = {item["id"] for item in self.store.list_snapshots("planner")}
        self.assertEqual(remaining, {r2["id"], r3["id"]})

    def test_sqlite_wal_mode(self) -> None:
        conn = self.store._connect(readonly=False)
        try:
            mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
            self.assertEqual(str(mode).lower(), "wal")
        finally:
            conn.close()


class BackupHttpServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.store = bs.BackupStore(self.root)
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), bs.make_handler(self.store, {"enabled": False}))
        self.port = self.httpd.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self._tmp.cleanup()

    def _req(self, path: str, method: str = "GET", data: dict | None = None, headers: dict | None = None):
        hdrs = dict(headers or {})
        body = None
        if data is not None:
            body = json.dumps(data).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
        req = urllib.request.Request(self.base + path, data=body, method=method, headers=hdrs)
        return urllib.request.urlopen(req, timeout=5)

    def test_health_and_security_headers(self) -> None:
        with self._req("/api/backup/health", headers={"Origin": "https://gate-2028-hub.vercel.app"}) as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "https://gate-2028-hub.vercel.app")
            self.assertEqual(resp.headers.get("Access-Control-Allow-Private-Network"), "true")
            self.assertEqual(resp.headers.get("X-Content-Type-Options"), "nosniff")
            self.assertEqual(resp.headers.get("Cache-Control"), "no-store")
            body = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(body["ok"])
            self.assertEqual(body["integrity"], "ok")

    def test_preflight_options_pna(self) -> None:
        with self._req(
            "/api/backup/snapshot",
            method="OPTIONS",
            headers={
                "Origin": "https://gate-2028-hub.vercel.app",
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Private-Network": "true",
            },
        ) as resp:
            self.assertEqual(resp.status, 204)
            self.assertEqual(resp.headers.get("Access-Control-Allow-Origin"), "https://gate-2028-hub.vercel.app")
            self.assertEqual(resp.headers.get("Access-Control-Allow-Private-Network"), "true")

    def test_rejects_disallowed_origin_and_host(self) -> None:
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self._req("/api/backup/health", headers={"Origin": "https://evil.example.com"})
        self.assertEqual(ctx.exception.code, 403)

        with self.assertRaises(urllib.error.HTTPError) as ctx2:
            self._req("/api/backup/health", headers={"Host": "attacker.example.com:8787"})
        self.assertEqual(ctx2.exception.code, 403)

    def test_snapshot_bundle_list_and_restore_roundtrip(self) -> None:
        bundle_payload = {
            "format": "gate-2028-hub-backup-v1",
            "data": {
                "planner": {"assignments": {"2027-02": ["algo"]}},
                "tracker": {"logs": []},
                "syllabus": {"subjects": {}},
                "mocks": {"mocks": []},
            },
        }
        with self._req(
            "/api/backup/snapshot",
            method="POST",
            data={"appKey": "bundle", "payload": bundle_payload, "source": "browser"},
            headers={"Origin": "http://127.0.0.1:8088"},
        ) as resp:
            self.assertEqual(resp.status, 200)
            res = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(res["ok"])
            self.assertIn("planner", res["keys"])
            self.assertIn("mocks", res["keys"])

        with self._req("/api/backup/list?limit=10") as resp:
            items = json.loads(resp.read().decode("utf-8"))["snapshots"]
            self.assertEqual(len(items), 5)  # bundle + 4 individual keys

        with self._req("/api/backup/restore?appKey=planner") as resp:
            rest = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(rest["ok"])
            self.assertEqual(rest["payload"], {"assignments": {"2027-02": ["algo"]}})

    def test_path_traversal_and_proto_rejected_over_http(self) -> None:
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self._req("/api/backup/restore?appKey=../../etc/passwd")
        self.assertEqual(ctx.exception.code, 400)

        with self.assertRaises(urllib.error.HTTPError) as ctx2:
            self._req("/api/backup/restore?id=../../secret")
        self.assertEqual(ctx2.exception.code, 400)

        with self.assertRaises(urllib.error.HTTPError) as ctx3:
            self._req(
                "/api/backup/snapshot",
                method="POST",
                data={"appKey": "planner", "payload": {"__proto__": {"admin": True}}},
            )
        self.assertEqual(ctx3.exception.code, 400)


if __name__ == "__main__":
    unittest.main(verbosity=2)
