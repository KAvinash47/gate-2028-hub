#!/usr/bin/env python3
"""
GATE 2028 Hub — Local PC Hybrid Backup Server & CLI (Python 3 stdlib only).

Binds strictly to loopback (127.0.0.1 / localhost) on port 8787 by default.
Provides:
  - Atomic JSON writes (.tmp + fsync + os.replace) for latest/<appKey>.json
  - Immutable versioned snapshots in snapshots/YYYY-MM-DD/<HHMMSS>_<appKey>_<sha8>.json
  - Append-only MANIFEST.jsonl with SHA-256 checksums
  - SQLite WAL mirror (gate2028_backups.db) for indexed metadata & integrity checks
  - Safe retention policy (14 days all snapshots, 180 days daily latest, never delete sole snapshot or initial_pre_wave3c_*)
  - Strict CORS allowlist, Chrome Private Network Access (PNA), Host DNS-rebinding guard,
    size limits, recursive __proto__/constructor/prototype guard, path-traversal protection
  - Optional read-only Cloud -> PC pull backup using untracked cloud_config.json or env vars
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

VERSION = "1.0.0"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8787
DEFAULT_BACKUP_DIR = r"C:\Users\AVINASH KUMAR\GATE_2028_Backups"

VALID_APP_KEYS = frozenset({"planner", "tracker", "syllabus", "mocks", "bundle"})
SYNC_APP_KEYS = ("planner", "tracker", "syllabus", "mocks")
VALID_SOURCES = frozenset({"browser", "cloud", "manual"})
FORBIDDEN_KEYS = frozenset({"__proto__", "constructor", "prototype"})

MAX_SINGLE_BYTES = 512 * 1024      # 512 KB per single appKey request
MAX_BUNDLE_BYTES = 2 * 1024 * 1024 # 2 MB for full bundle request
MAX_JSON_DEPTH = 64

ALLOWED_ORIGINS = frozenset({
    "https://gate-2028-hub.vercel.app",
    "http://127.0.0.1:8088",
    "http://localhost:8088",
})
ALLOWED_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

RETENTION_FULL_DAYS = 14
RETENTION_DAILY_DAYS = 180

SAFE_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
SAFE_HOST_RE = re.compile(r"^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$", re.IGNORECASE)
SAFE_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


def utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat()


def utc_now_ms() -> int:
    return int(time.time() * 1000)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def canonical_json_bytes(obj: Any) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def validate_json_safe(value: Any, depth: int = 0) -> None:
    if depth > MAX_JSON_DEPTH:
        raise ValueError("JSON nesting exceeds maximum allowed depth")
    if isinstance(value, dict):
        for k, v in value.items():
            if not isinstance(k, str):
                raise ValueError("JSON object keys must be strings")
            if k in FORBIDDEN_KEYS:
                raise ValueError(f"Forbidden key rejected: {k}")
            validate_json_safe(v, depth + 1)
    elif isinstance(value, list):
        for item in value:
            validate_json_safe(item, depth + 1)


def atomic_write_bytes(target: Path, data: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, target)
    except Exception:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        raise


def is_path_within(child: Path, parent: Path) -> bool:
    try:
        child.resolve().relative_to(parent.resolve())
        return True
    except (ValueError, OSError):
        return False


def is_loopback_ip(addr: str) -> bool:
    return addr in ALLOWED_LOOPBACK_HOSTS


def load_cloud_config(backup_dir: Path) -> dict[str, Any]:
    """Load optional untracked cloud_config.json (outside repo) or env vars."""
    cfg: dict[str, Any] = {
        "enabled": False,
        "apiBase": "",
        "syncKey": "",
        "pullIntervalSeconds": 1800,
    }
    cfg_path = backup_dir / "cloud_config.json"
    if cfg_path.is_file():
        try:
            raw = json.loads(cfg_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                if isinstance(raw.get("apiBase"), str):
                    cfg["apiBase"] = raw["apiBase"].strip().rstrip("/")
                if isinstance(raw.get("syncKey"), str):
                    cfg["syncKey"] = raw["syncKey"].strip()
                if isinstance(raw.get("pullIntervalSeconds"), (int, float)):
                    cfg["pullIntervalSeconds"] = max(60, int(raw["pullIntervalSeconds"]))
                cfg["enabled"] = bool(raw.get("enabled", True))
        except Exception:
            pass

    env_base = os.environ.get("GATE_API_BASE", "").strip().rstrip("/")
    env_key = os.environ.get("GATE_SYNC_KEY", "").strip()
    env_interval = os.environ.get("GATE_PULL_INTERVAL", "").strip()
    if env_base:
        cfg["apiBase"] = env_base
    if env_key:
        cfg["syncKey"] = env_key
    if env_interval.isdigit():
        cfg["pullIntervalSeconds"] = max(60, int(env_interval))
    if env_base and env_key:
        cfg["enabled"] = True

    api_base = cfg["apiBase"]
    if api_base:
        parsed = urllib.parse.urlparse(api_base)
        valid_scheme = parsed.scheme == "https" or (
            parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "localhost")
        )
        if not valid_scheme:
            cfg["enabled"] = False

    if not cfg["apiBase"] or not cfg["syncKey"]:
        cfg["enabled"] = False
    return cfg


class BackupStore:
    """Thread-safe local backup storage with SQLite WAL + atomic JSON + immutable snapshots."""

    def __init__(self, backup_dir: Path, init_db: bool = True) -> None:
        self.backup_dir = backup_dir.resolve()
        self.latest_dir = self.backup_dir / "latest"
        self.snapshots_dir = self.backup_dir / "snapshots"
        self.manifest_path = self.backup_dir / "MANIFEST.jsonl"
        self.db_path = self.backup_dir / "gate2028_backups.db"
        self._lock = threading.RLock()
        if init_db:
            self._ensure_initialized()

    def _connect(self, readonly: bool = False) -> sqlite3.Connection:
        if readonly:
            uri = f"file:{urllib.parse.quote(str(self.db_path))}?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=10.0)
        else:
            conn = sqlite3.connect(str(self.db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        if not readonly:
            conn.execute("PRAGMA journal_mode=WAL;")
            conn.execute("PRAGMA synchronous=FULL;")
            conn.execute("PRAGMA foreign_keys=ON;")
        return conn

    def _ensure_initialized(self) -> None:
        with self._lock:
            self.backup_dir.mkdir(parents=True, exist_ok=True)
            self.latest_dir.mkdir(parents=True, exist_ok=True)
            self.snapshots_dir.mkdir(parents=True, exist_ok=True)
            conn = self._connect(readonly=False)
            try:
                conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS snapshots (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        app_key TEXT NOT NULL,
                        source TEXT NOT NULL,
                        sha256 TEXT NOT NULL,
                        bytes INTEGER NOT NULL,
                        rel_path TEXT NOT NULL,
                        payload_json TEXT NOT NULL,
                        saved_at TEXT NOT NULL,
                        updated_at_ms INTEGER NOT NULL,
                        client_updated_at_ms INTEGER
                    );
                    CREATE INDEX IF NOT EXISTS idx_snapshots_app_key_id
                        ON snapshots(app_key, id DESC);
                    CREATE INDEX IF NOT EXISTS idx_snapshots_saved_at
                        ON snapshots(saved_at);
                    CREATE TABLE IF NOT EXISTS latest_state (
                        app_key TEXT PRIMARY KEY,
                        snapshot_id INTEGER NOT NULL,
                        sha256 TEXT NOT NULL,
                        bytes INTEGER NOT NULL,
                        source TEXT NOT NULL,
                        payload_json TEXT NOT NULL,
                        updated_at_ms INTEGER NOT NULL,
                        saved_at TEXT NOT NULL,
                        FOREIGN KEY (snapshot_id) REFERENCES snapshots(id)
                    );
                    """
                )
                conn.commit()
            finally:
                conn.close()

    def _append_manifest(self, record: dict[str, Any]) -> None:
        line = (json.dumps(record, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")
        with open(self.manifest_path, "ab") as f:
            f.write(line)
            f.flush()
            os.fsync(f.fileno())

    def save_snapshot(
        self,
        app_key: str,
        payload: dict[str, Any],
        source: str = "browser",
        client_updated_at_ms: int | None = None,
    ) -> dict[str, Any]:
        if app_key not in VALID_APP_KEYS:
            raise ValueError(f"Invalid appKey: {app_key}")
        if source not in VALID_SOURCES:
            source = "manual"
        if not isinstance(payload, dict):
            raise ValueError("Snapshot payload must be a JSON object")
        validate_json_safe(payload)

        raw_bytes = canonical_json_bytes(payload)
        limit = MAX_BUNDLE_BYTES if app_key == "bundle" else MAX_SINGLE_BYTES
        if len(raw_bytes) > limit:
            raise OverflowError(f"Payload exceeds {limit} byte limit")

        payload_text = raw_bytes.decode("utf-8")
        digest = sha256_bytes(raw_bytes)
        now = dt.datetime.now(dt.timezone.utc)
        saved_at = now.isoformat()
        now_ms = int(now.timestamp() * 1000)

        with self._lock:
            conn = self._connect(readonly=False)
            try:
                latest = conn.execute(
                    "SELECT snapshot_id, sha256, bytes, saved_at FROM latest_state WHERE app_key = ?",
                    (app_key,),
                ).fetchone()
                if latest and latest["sha256"] == digest:
                    total = conn.execute("SELECT COUNT(*) FROM snapshots").fetchone()[0]
                    return {
                        "ok": True,
                        "appKey": app_key,
                        "id": int(latest["snapshot_id"]),
                        "sha256": digest,
                        "bytes": len(raw_bytes),
                        "deduplicated": True,
                        "savedAt": latest["saved_at"],
                        "totalSnapshots": int(total),
                        "integrityOk": True,
                    }

                date_folder = now.strftime("%Y-%m-%d")
                time_stamp = now.strftime("%H%M%S_%f")[:10]  # HHMMSS_mmm
                filename = f"{time_stamp}_{app_key}_{digest[:8]}.json"
                rel_path = f"snapshots/{date_folder}/{filename}"
                snap_path = self.backup_dir / rel_path
                if not is_path_within(snap_path, self.snapshots_dir):
                    raise ValueError("Resolved snapshot path escaped snapshots directory")

                # Handle rare sub-millisecond collision cleanly
                counter = 1
                while snap_path.exists():
                    filename = f"{time_stamp}_{counter}_{app_key}_{digest[:8]}.json"
                    rel_path = f"snapshots/{date_folder}/{filename}"
                    snap_path = self.backup_dir / rel_path
                    counter += 1

                # 1) Immutable versioned snapshot (atomic)
                atomic_write_bytes(snap_path, raw_bytes)
                # 2) Verify written bytes match expected SHA-256
                verify_digest = sha256_bytes(snap_path.read_bytes())
                if verify_digest != digest:
                    raise IOError("Post-write SHA-256 verification failed")

                # 3) Atomic latest/<appKey>.json mirror
                latest_path = self.latest_dir / f"{app_key}.json"
                atomic_write_bytes(latest_path, raw_bytes)

                # 4) SQLite WAL insert + latest_state upsert
                cur = conn.execute(
                    """
                    INSERT INTO snapshots
                        (app_key, source, sha256, bytes, rel_path, payload_json, saved_at, updated_at_ms, client_updated_at_ms)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (app_key, source, digest, len(raw_bytes), rel_path, payload_text, saved_at, now_ms, client_updated_at_ms),
                )
                snap_id = int(cur.lastrowid)
                conn.execute(
                    """
                    INSERT INTO latest_state
                        (app_key, snapshot_id, sha256, bytes, source, payload_json, updated_at_ms, saved_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(app_key) DO UPDATE SET
                        snapshot_id = excluded.snapshot_id,
                        sha256 = excluded.sha256,
                        bytes = excluded.bytes,
                        source = excluded.source,
                        payload_json = excluded.payload_json,
                        updated_at_ms = excluded.updated_at_ms,
                        saved_at = excluded.saved_at
                    """,
                    (app_key, snap_id, digest, len(raw_bytes), source, payload_text, now_ms, saved_at),
                )
                conn.commit()

                # 5) Append-only MANIFEST.jsonl
                self._append_manifest({
                    "id": snap_id,
                    "appKey": app_key,
                    "source": source,
                    "sha256": digest,
                    "bytes": len(raw_bytes),
                    "relPath": rel_path,
                    "savedAt": saved_at,
                })

                total = conn.execute("SELECT COUNT(*) FROM snapshots").fetchone()[0]
                return {
                    "ok": True,
                    "appKey": app_key,
                    "id": snap_id,
                    "sha256": digest,
                    "bytes": len(raw_bytes),
                    "deduplicated": False,
                    "savedAt": saved_at,
                    "totalSnapshots": int(total),
                    "integrityOk": True,
                }
            finally:
                conn.close()

    def list_snapshots(self, app_key: str | None = None, limit: int = 50) -> list[dict[str, Any]]:
        limit = max(1, min(200, int(limit)))
        with self._lock:
            if not self.db_path.is_file():
                return []
            conn = self._connect(readonly=True)
            try:
                if app_key:
                    if app_key not in VALID_APP_KEYS:
                        raise ValueError(f"Invalid appKey: {app_key}")
                    rows = conn.execute(
                        """
                        SELECT id, app_key, source, sha256, bytes, rel_path, saved_at
                        FROM snapshots
                        WHERE app_key = ?
                        ORDER BY id DESC
                        LIMIT ?
                        """,
                        (app_key, limit),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        """
                        SELECT id, app_key, source, sha256, bytes, rel_path, saved_at
                        FROM snapshots
                        ORDER BY id DESC
                        LIMIT ?
                        """,
                        (limit,),
                    ).fetchall()
                return [
                    {
                        "id": int(r["id"]),
                        "appKey": r["app_key"],
                        "source": r["source"],
                        "sha256": r["sha256"],
                        "bytes": int(r["bytes"]),
                        "relPath": r["rel_path"],
                        "savedAt": r["saved_at"],
                    }
                    for r in rows
                ]
            finally:
                conn.close()

    def restore_snapshot(self, app_key: str | None = None, snap_id: int | None = None) -> dict[str, Any]:
        """Restore a snapshot by numeric id or appKey, strictly verifying SHA-256 on disk and DB."""
        with self._lock:
            conn = self._connect(readonly=True)
            try:
                if snap_id is not None:
                    row = conn.execute(
                        """
                        SELECT id, app_key, source, sha256, bytes, rel_path, payload_json, saved_at
                        FROM snapshots WHERE id = ?
                        """,
                        (int(snap_id),),
                    ).fetchone()
                elif app_key is not None:
                    if app_key not in VALID_APP_KEYS:
                        raise ValueError(f"Invalid appKey: {app_key}")
                    row = conn.execute(
                        """
                        SELECT s.id, s.app_key, s.source, s.sha256, s.bytes, s.rel_path, s.payload_json, s.saved_at
                        FROM latest_state l
                        JOIN snapshots s ON s.id = l.snapshot_id
                        WHERE l.app_key = ?
                        """,
                        (app_key,),
                    ).fetchone()
                else:
                    raise ValueError("Provide either appKey or id")

                if row is None:
                    raise KeyError("Snapshot not found")

                expected_sha = str(row["sha256"])
                rel_path = str(row["rel_path"])
                snap_path = (self.backup_dir / rel_path).resolve()
                if not is_path_within(snap_path, self.snapshots_dir):
                    raise PermissionError("Invalid snapshot path")

                db_bytes = str(row["payload_json"]).encode("utf-8")
                db_sha = sha256_bytes(db_bytes)
                if db_sha != expected_sha:
                    raise RuntimeError("Integrity check failed: DB payload SHA-256 mismatch")

                if not snap_path.is_file():
                    raise RuntimeError("Integrity check failed: snapshot file missing on disk")
                disk_bytes = snap_path.read_bytes()
                disk_sha = sha256_bytes(disk_bytes)
                if disk_sha != expected_sha:
                    raise RuntimeError("Integrity check failed: disk file SHA-256 mismatch")

                payload = json.loads(disk_bytes.decode("utf-8"))
                validate_json_safe(payload)
                return {
                    "ok": True,
                    "id": int(row["id"]),
                    "appKey": row["app_key"],
                    "source": row["source"],
                    "sha256": expected_sha,
                    "bytes": len(disk_bytes),
                    "savedAt": row["saved_at"],
                    "payload": payload,
                }
            finally:
                conn.close()

    def get_health(self, cloud_pull_enabled: bool = False) -> dict[str, Any]:
        with self._lock:
            counts: dict[str, int] = {k: 0 for k in sorted(VALID_APP_KEYS)}
            total = 0
            last_backup_at = None
            integrity = "ok"
            if self.db_path.is_file():
                conn = self._connect(readonly=True)
                try:
                    for r in conn.execute("SELECT app_key, COUNT(*) AS cnt FROM snapshots GROUP BY app_key"):
                        if r["app_key"] in counts:
                            counts[r["app_key"]] = int(r["cnt"])
                    total = sum(counts.values())
                    last_row = conn.execute("SELECT saved_at FROM snapshots ORDER BY id DESC LIMIT 1").fetchone()
                    if last_row:
                        last_backup_at = last_row["saved_at"]
                    chk = conn.execute("PRAGMA quick_check").fetchone()
                    if not chk or chk[0] != "ok":
                        integrity = "error"
                except Exception:
                    integrity = "error"
                finally:
                    conn.close()
            return {
                "ok": integrity == "ok",
                "version": VERSION,
                "backupDir": str(self.backup_dir),
                "lastBackupAt": last_backup_at,
                "snapshotCounts": counts,
                "totalSnapshots": total,
                "cloudPullEnabled": cloud_pull_enabled,
                "integrity": integrity,
            }

    def verify_all(self) -> dict[str, Any]:
        """Re-verify SHA-256 of ALL snapshots in DB, on disk, latest/*.json, MANIFEST.jsonl, and initial_pre_wave3c_*."""
        issues: list[str] = []
        checked_snapshots = 0
        checked_latest = 0
        checked_manifest = 0
        checked_initial = 0

        with self._lock:
            if self.db_path.is_file():
                conn = self._connect(readonly=True)
                try:
                    chk = conn.execute("PRAGMA integrity_check").fetchone()
                    if not chk or chk[0] != "ok":
                        issues.append(f"SQLite integrity_check failed: {chk}")

                    rows = conn.execute(
                        "SELECT id, app_key, sha256, bytes, rel_path, payload_json FROM snapshots ORDER BY id ASC"
                    ).fetchall()
                    for r in rows:
                        checked_snapshots += 1
                        sid = r["id"]
                        expected = r["sha256"]
                        if not SAFE_SHA256_RE.match(str(expected)):
                            issues.append(f"Snapshot {sid}: invalid sha256 format")
                            continue
                        db_sha = sha256_bytes(str(r["payload_json"]).encode("utf-8"))
                        if db_sha != expected:
                            issues.append(f"Snapshot {sid} ({r['app_key']}): DB SHA-256 mismatch")
                        rel = str(r["rel_path"])
                        snap_path = (self.backup_dir / rel).resolve()
                        if not is_path_within(snap_path, self.snapshots_dir):
                            issues.append(f"Snapshot {sid}: path escapes snapshots dir")
                            continue
                        if not snap_path.is_file():
                            issues.append(f"Snapshot {sid} ({rel}): file missing on disk")
                            continue
                        disk_bytes = snap_path.read_bytes()
                        if sha256_bytes(disk_bytes) != expected:
                            issues.append(f"Snapshot {sid} ({rel}): disk SHA-256 mismatch")
                        if len(disk_bytes) != int(r["bytes"]):
                            issues.append(f"Snapshot {sid} ({rel}): byte length mismatch")

                    latest_rows = conn.execute("SELECT app_key, sha256 FROM latest_state").fetchall()
                    for lr in latest_rows:
                        checked_latest += 1
                        lpath = self.latest_dir / f"{lr['app_key']}.json"
                        if not lpath.is_file():
                            issues.append(f"latest/{lr['app_key']}.json missing")
                            continue
                        if sha256_bytes(lpath.read_bytes()) != lr["sha256"]:
                            issues.append(f"latest/{lr['app_key']}.json SHA-256 mismatch")
                finally:
                    conn.close()

            if self.manifest_path.is_file():
                for idx, line in enumerate(self.manifest_path.read_text(encoding="utf-8").splitlines(), start=1):
                    if not line.strip():
                        continue
                    checked_manifest += 1
                    try:
                        rec = json.loads(line)
                        rel = str(rec["relPath"])
                        fpath = (self.backup_dir / rel).resolve()
                        if not is_path_within(fpath, self.snapshots_dir):
                            issues.append(f"MANIFEST.jsonl line {idx}: invalid path")
                            continue
                        if not fpath.is_file():
                            # Retained/pruned old snapshots are allowed only if removed by retention
                            continue
                        if sha256_bytes(fpath.read_bytes()) != rec["sha256"]:
                            issues.append(f"MANIFEST.jsonl line {idx} ({rel}): SHA-256 mismatch")
                    except Exception as e:
                        issues.append(f"MANIFEST.jsonl line {idx}: parse error ({e})")

            # Also verify read-only pre-wave3c initial backup manifests if present
            if self.backup_dir.is_dir():
                for entry in sorted(self.backup_dir.iterdir()):
                    if entry.is_dir() and entry.name.startswith("initial_pre_wave3c_"):
                        mpath = entry / "MANIFEST.json"
                        if not mpath.is_file():
                            continue
                        try:
                            mdata = json.loads(mpath.read_text(encoding="utf-8"))
                            for item in mdata.get("files", []):
                                checked_initial += 1
                                fpath = (entry / item["file"]).resolve()
                                if not is_path_within(fpath, entry):
                                    issues.append(f"{entry.name}/{item['file']}: path escape")
                                    continue
                                if not fpath.is_file():
                                    issues.append(f"{entry.name}/{item['file']}: missing")
                                    continue
                                actual = sha256_bytes(fpath.read_bytes())
                                if actual != item["sha256"]:
                                    issues.append(f"{entry.name}/{item['file']}: SHA-256 mismatch")
                        except Exception as e:
                            issues.append(f"{entry.name}/MANIFEST.json: {e}")

        return {
            "ok": len(issues) == 0,
            "backupDir": str(self.backup_dir),
            "checkedSnapshots": checked_snapshots,
            "checkedLatest": checked_latest,
            "checkedManifestEntries": checked_manifest,
            "checkedInitialFiles": checked_initial,
            "issues": issues,
        }

    def apply_retention(self, now: dt.datetime | None = None) -> dict[str, int]:
        """
        Keep ALL snapshots from last 14 days.
        From days 15..180, keep latest snapshot per (date, appKey).
        Older than 180 days: prune only if at least one newer snapshot exists for that appKey.
        Never delete initial_pre_wave3c_* directories.
        """
        now = now or dt.datetime.now(dt.timezone.utc)
        cutoff_full = now - dt.timedelta(days=RETENTION_FULL_DAYS)
        cutoff_daily = now - dt.timedelta(days=RETENTION_DAILY_DAYS)
        removed = 0

        with self._lock:
            conn = self._connect(readonly=False)
            try:
                rows = conn.execute(
                    "SELECT id, app_key, rel_path, saved_at FROM snapshots ORDER BY id DESC"
                ).fetchall()
                by_key_count: dict[str, int] = {}
                latest_id_for_key: dict[str, int] = {}
                for r in rows:
                    ak = r["app_key"]
                    by_key_count[ak] = by_key_count.get(ak, 0) + 1
                    latest_id_for_key.setdefault(ak, int(r["id"]))

                kept_daily: set[tuple[str, str]] = set()
                to_delete: list[tuple[int, str, str]] = []

                for r in rows:
                    sid = int(r["id"])
                    ak = r["app_key"]
                    rel = r["rel_path"]
                    # Never delete the latest/sole snapshot for any appKey
                    if sid == latest_id_for_key[ak] or by_key_count[ak] <= 1:
                        continue
                    try:
                        ts = dt.datetime.fromisoformat(str(r["saved_at"]).replace("Z", "+00:00"))
                        if ts.tzinfo is None:
                            ts = ts.replace(tzinfo=dt.timezone.utc)
                    except ValueError:
                        continue

                    if ts >= cutoff_full:
                        continue
                    date_key = ts.strftime("%Y-%m-%d")
                    if ts >= cutoff_daily:
                        pair = (date_key, ak)
                        if pair in kept_daily:
                            to_delete.append((sid, ak, rel))
                            by_key_count[ak] -= 1
                        else:
                            kept_daily.add(pair)
                    else:
                        to_delete.append((sid, ak, rel))
                        by_key_count[ak] -= 1

                for sid, _ak, rel in to_delete:
                    fpath = (self.backup_dir / rel).resolve()
                    if is_path_within(fpath, self.snapshots_dir) and fpath.is_file():
                        try:
                            fpath.unlink()
                        except OSError:
                            continue
                    conn.execute("DELETE FROM snapshots WHERE id = ?", (sid,))
                    removed += 1
                conn.commit()
            finally:
                conn.close()
        return {"removed": removed}

    def export_bundle(self, output_path: Path) -> dict[str, Any]:
        data: dict[str, Any] = {}
        with self._lock:
            if self.db_path.is_file():
                conn = self._connect(readonly=True)
                try:
                    for ak in SYNC_APP_KEYS:
                        row = conn.execute(
                            "SELECT payload_json FROM latest_state WHERE app_key = ?", (ak,)
                        ).fetchone()
                        if row:
                            data[ak] = json.loads(row["payload_json"])
                finally:
                    conn.close()

        inner_sha = sha256_bytes(canonical_json_bytes(data))
        bundle = {
            "format": "gate-2028-hub-backup-v1",
            "exportedAt": utc_now_iso(),
            "source": "pc-local-backup-cli",
            "sha256": inner_sha,
            "data": data,
        }
        raw = json.dumps(bundle, indent=2, ensure_ascii=False).encode("utf-8")
        atomic_write_bytes(output_path.resolve(), raw)
        return {"ok": True, "path": str(output_path.resolve()), "keys": sorted(data.keys()), "bytes": len(raw), "sha256": inner_sha}


def pull_from_cloud(store: BackupStore, cloud_cfg: dict[str, Any]) -> dict[str, Any]:
    """Read-only GET pull from Render/Neon backend into local backup store."""
    if not cloud_cfg.get("enabled"):
        return {
            "ok": False,
            "cloudPullEnabled": False,
            "message": "Cloud pull not configured. Add cloud_config.json inside backup directory or set GATE_API_BASE & GATE_SYNC_KEY.",
        }

    api_base = str(cloud_cfg["apiBase"]).rstrip("/")
    sync_key = str(cloud_cfg["syncKey"])
    results: dict[str, Any] = {}
    errors: list[str] = []

    for ak in SYNC_APP_KEYS:
        url = f"{api_base}/api/v1/state/{ak}"
        req = urllib.request.Request(
            url,
            method="GET",
            headers={
                "X-Sync-Key": sync_key,
                "Accept": "application/json",
                "Cache-Control": "no-store",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                if resp.status != 200:
                    errors.append(f"{ak}: HTTP {resp.status}")
                    continue
                body = json.loads(resp.read(MAX_SINGLE_BYTES + 16384).decode("utf-8"))
                payload = body.get("payload")
                if not isinstance(payload, dict):
                    errors.append(f"{ak}: invalid payload shape")
                    continue
                client_ts = body.get("updatedAtMs")
                res = store.save_snapshot(
                    ak,
                    payload,
                    source="cloud",
                    client_updated_at_ms=int(client_ts) if isinstance(client_ts, (int, float)) else None,
                )
                results[ak] = {
                    "id": res["id"],
                    "sha256": res["sha256"][:16],
                    "deduplicated": res["deduplicated"],
                    "bytes": res["bytes"],
                }
        except urllib.error.HTTPError as e:
            if e.code == 404:
                results[ak] = {"status": "empty_on_cloud"}
            else:
                errors.append(f"{ak}: HTTP {e.code}")
        except Exception as e:
            errors.append(f"{ak}: {type(e).__name__}")

    return {
        "ok": len(errors) == 0,
        "cloudPullEnabled": True,
        "pulled": results,
        "errors": errors,
        "pulledAt": utc_now_iso(),
    }


def make_handler(store: BackupStore, cloud_cfg: dict[str, Any], allowed_origins: frozenset[str] = ALLOWED_ORIGINS):
    class BackupRequestHandler(BaseHTTPRequestHandler):
        server_version = f"Gate2028LocalBackup/{VERSION}"
        sys_version = ""

        def log_message(self, format: str, *args: Any) -> None:
            # Keep logs concise and never print payloads or secrets
            sys.stderr.write(f"[backup] {self.address_string()} - {format % args}\n")

        def _check_host(self) -> bool:
            host = (self.headers.get("Host") or "").strip()
            if not host:
                return False
            return bool(SAFE_HOST_RE.match(host))

        def _resolve_origin(self) -> tuple[bool, str | None]:
            origin = (self.headers.get("Origin") or "").strip()
            if not origin:
                return True, None # Direct curl / CLI / same-machine non-browser call
            if origin in allowed_origins:
                return True, origin
            return False, None

        def _set_common_headers(self, origin: str | None) -> None:
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Vary", "Origin")
            if origin:
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
                self.send_header("Access-Control-Allow-Headers", "Content-Type, Access-Control-Request-Private-Network")
                self.send_header("Access-Control-Allow-Private-Network", "true")
                self.send_header("Access-Control-Max-Age", "600")

        def _send_json(self, code: int, data: dict[str, Any], origin: str | None) -> None:
            body = json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self._set_common_headers(origin)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _guard(self) -> tuple[bool, str | None]:
            if not is_loopback_ip(self.client_address[0]):
                self.send_error(HTTPStatus.FORBIDDEN, "Loopback only")
                return False, None
            if not self._check_host():
                self._send_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "Invalid Host header"}, None)
                return False, None
            ok_origin, origin = self._resolve_origin()
            if not ok_origin:
                self._send_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": "Origin not allowed"}, None)
                return False, None
            return True, origin

        def do_OPTIONS(self) -> None:
            ok, origin = self._guard()
            if not ok:
                return
            self.send_response(HTTPStatus.NO_CONTENT)
            self._set_common_headers(origin)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:
            ok, origin = self._guard()
            if not ok:
                return
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            qs = urllib.parse.parse_qs(parsed.query)

            if path == "/api/backup/health":
                health = store.get_health(cloud_pull_enabled=bool(cloud_cfg.get("enabled")))
                self._send_json(HTTPStatus.OK, health, origin)
                return

            if path == "/api/backup/list":
                app_key = qs.get("appKey", [None])[0]
                raw_limit = qs.get("limit", ["50"])[0]
                try:
                    limit = int(raw_limit)
                    items = store.list_snapshots(app_key=app_key, limit=limit)
                    self._send_json(HTTPStatus.OK, {"ok": True, "snapshots": items}, origin)
                except ValueError as e:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(e)}, origin)
                return

            if path == "/api/backup/restore":
                app_key = qs.get("appKey", [None])[0]
                raw_id = qs.get("id", [None])[0]
                if raw_id is not None and (not raw_id.isdigit() or len(raw_id) > 12):
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid snapshot id"}, origin)
                    return
                if app_key is not None and app_key not in VALID_APP_KEYS:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid appKey"}, origin)
                    return
                try:
                    res = store.restore_snapshot(
                        app_key=app_key if raw_id is None else None,
                        snap_id=int(raw_id) if raw_id is not None else None,
                    )
                    self._send_json(HTTPStatus.OK, res, origin)
                except ValueError as e:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(e)}, origin)
                except KeyError:
                    self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Snapshot not found"}, origin)
                except PermissionError as e:
                    self._send_json(HTTPStatus.FORBIDDEN, {"ok": False, "error": str(e)}, origin)
                except RuntimeError as e:
                    self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"ok": False, "error": str(e)}, origin)
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Not found"}, origin)

        def do_POST(self) -> None:
            ok, origin = self._guard()
            if not ok:
                return
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path

            if path == "/api/backup/pull-now":
                res = pull_from_cloud(store, cloud_cfg)
                code = HTTPStatus.OK if res.get("ok") else (HTTPStatus.PRECONDITION_REQUIRED if not res.get("cloudPullEnabled") else HTTPStatus.BAD_GATEWAY)
                self._send_json(code, res, origin)
                return

            if path == "/api/backup/snapshot":
                raw_len = self.headers.get("Content-Length")
                if raw_len is None or not raw_len.isdigit():
                    self._send_json(HTTPStatus.LENGTH_REQUIRED, {"ok": False, "error": "Content-Length required"}, origin)
                    return
                content_len = int(raw_len)
                if content_len <= 0 or content_len > MAX_BUNDLE_BYTES + 4096:
                    self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"ok": False, "error": "Request body too large"}, origin)
                    return

                raw_body = self.rfile.read(content_len)
                try:
                    body = json.loads(raw_body.decode("utf-8"))
                except Exception:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid JSON body"}, origin)
                    return

                if not isinstance(body, dict):
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Body must be a JSON object"}, origin)
                    return

                try:
                    validate_json_safe(body)
                except ValueError as e:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(e)}, origin)
                    return

                app_key = body.get("appKey")
                source = body.get("source", "browser")
                if source not in VALID_SOURCES:
                    source = "browser"
                client_ts = body.get("clientUpdatedAtMs")
                client_ts_int = int(client_ts) if isinstance(client_ts, (int, float)) and client_ts >= 0 else None

                if app_key == "bundle":
                    bundle_payload = body.get("payload")
                    if bundle_payload is None:
                        bundle_payload = body.get("bundle")
                    if not isinstance(bundle_payload, dict):
                        self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Bundle payload must be an object"}, origin)
                        return
                    try:
                        res = store.save_snapshot("bundle", bundle_payload, source=source, client_updated_at_ms=client_ts_int)
                        # Also update individual appKey snapshots inside the bundle if present
                        data_map = bundle_payload.get("data") if isinstance(bundle_payload.get("data"), dict) else bundle_payload
                        per_key: dict[str, Any] = {}
                        for k in SYNC_APP_KEYS:
                            if isinstance(data_map.get(k), dict):
                                r = store.save_snapshot(k, data_map[k], source=source, client_updated_at_ms=client_ts_int)
                                per_key[k] = {"id": r["id"], "deduplicated": r["deduplicated"], "sha256": r["sha256"][:12]}
                        res["keys"] = per_key
                        store.apply_retention()
                        self._send_json(HTTPStatus.OK, res, origin)
                    except OverflowError as e:
                        self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"ok": False, "error": str(e)}, origin)
                    except ValueError as e:
                        self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(e)}, origin)
                    return

                if app_key not in VALID_APP_KEYS:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "Invalid appKey"}, origin)
                    return

                if content_len > MAX_SINGLE_BYTES + 4096:
                    self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"ok": False, "error": "Single snapshot exceeds 512 KB limit"}, origin)
                    return

                payload = body.get("payload")
                if not isinstance(payload, dict):
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "payload must be a JSON object"}, origin)
                    return

                try:
                    res = store.save_snapshot(app_key, payload, source=source, client_updated_at_ms=client_ts_int)
                    if not res.get("deduplicated"):
                        store.apply_retention()
                    self._send_json(HTTPStatus.OK, res, origin)
                except OverflowError as e:
                    self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"ok": False, "error": str(e)}, origin)
                except ValueError as e:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(e)}, origin)
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "Not found"}, origin)

    return BackupRequestHandler


def start_cloud_pull_thread(store: BackupStore, cloud_cfg: dict[str, Any], stop_event: threading.Event) -> threading.Thread | None:
    if not cloud_cfg.get("enabled"):
        return None
    interval = max(60, int(cloud_cfg.get("pullIntervalSeconds", 1800)))

    def _loop() -> None:
        # Initial brief delay so HTTP server binds immediately
        if stop_event.wait(10):
            return
        while not stop_event.is_set():
            res = pull_from_cloud(store, cloud_cfg)
            sys.stderr.write(f"[backup] cloud-pull ok={res.get('ok')} errors={len(res.get('errors', []))}\n")
            if stop_event.wait(interval):
                break

    t = threading.Thread(target=_loop, name="gate2028-cloud-pull", daemon=True)
    t.start()
    return t


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="GATE 2028 Hub — Local PC Hybrid Backup Server")
    p.add_argument("--host", default=DEFAULT_HOST, help="Bind host (loopback only: 127.0.0.1)")
    p.add_argument("--port", type=int, default=DEFAULT_PORT, help="Bind port (default: 8787)")
    p.add_argument("--dir", default=os.environ.get("GATE_BACKUP_DIR", DEFAULT_BACKUP_DIR), help="Backup root directory")
    p.add_argument("--backup-now", "--pull-cloud", dest="pull_cloud", action="store_true", help="Run a single read-only pull from Render/Neon and exit")
    p.add_argument("--verify", action="store_true", help="Verify SHA-256 integrity of all snapshots and manifests")
    p.add_argument("--export-bundle", metavar="PATH", help="Export latest snapshots to a single verified JSON bundle")
    p.add_argument("--install-startup", action="store_true", help="Print safe Windows auto-start setup instructions")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.host not in ALLOWED_LOOPBACK_HOSTS:
        sys.stderr.write("Refusing to bind non-loopback address. Use 127.0.0.1 or localhost.\n")
        return 2

    backup_dir = Path(args.dir).expanduser().resolve()

    if args.install_startup:
        script_dir = Path(__file__).resolve().parent
        print("To start automatically when you sign in to Windows (reversible, no Admin needed):")
        print(f'  powershell -ExecutionPolicy Bypass -File "{script_dir / "setup_autostart.ps1"}"')
        print("To remove auto-start later:")
        print(f'  powershell -ExecutionPolicy Bypass -File "{script_dir / "setup_autostart.ps1"}" -Uninstall')
        return 0

    if args.verify:
        store = BackupStore(backup_dir, init_db=False)
        report = store.verify_all()
        print(json.dumps(report, indent=2))
        return 0 if report["ok"] else 1

    store = BackupStore(backup_dir, init_db=True)
    cloud_cfg = load_cloud_config(backup_dir)

    if args.pull_cloud:
        res = pull_from_cloud(store, cloud_cfg)
        print(json.dumps(res, indent=2))
        return 0 if res["ok"] else 1

    if args.export_bundle:
        res = store.export_bundle(Path(args.export_bundle))
        print(json.dumps(res, indent=2))
        return 0 if res["ok"] else 1

    handler = make_handler(store, cloud_cfg)
    httpd = ThreadingHTTPServer((args.host, args.port), handler)
    httpd.daemon_threads = True
    stop_event = threading.Event()
    start_cloud_pull_thread(store, cloud_cfg, stop_event)

    print(
        f"GATE 2028 Local Backup Server v{VERSION} listening on http://{args.host}:{args.port} "
        f"| dir={backup_dir} | cloudPull={'on' if cloud_cfg['enabled'] else 'off'}",
        flush=True,
    )
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
