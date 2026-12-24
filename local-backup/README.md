# GATE 2028 Hub — Local PC Hybrid Backup

Lightweight, **Python 3 stdlib-only** loopback backup daemon (`127.0.0.1:8787`) that keeps tamper-verified local copies of your Roadmap, Tracker, Syllabus, and Mocks outside the git repository at:

`C:\Users\AVINASH KUMAR\GATE_2028_Backups`

## Quick Start

```powershell
# Start the local backup server
.\local-backup\start_backup.cmd

# Or run directly
python .\local-backup\backup_server.py
```

## Verify Integrity of All Backups

```powershell
python .\local-backup\backup_server.py --verify
```

Re-checks SHA-256 of every snapshot on disk vs `gate2028_backups.db`, `latest/*.json`, `MANIFEST.jsonl`, and any `initial_pre_wave3c_*` recovery folders.

## Optional: Auto-Start on Windows Login (No Admin)

```powershell
# Install per-user Startup shortcut
powershell -ExecutionPolicy Bypass -File .\local-backup\setup_autostart.ps1

# Remove later
powershell -ExecutionPolicy Bypass -File .\local-backup\setup_autostart.ps1 -Uninstall
```

## Optional: Cloud → PC Auto-Pull (Captures Phone/PWA Edits)

Create an **untracked** file **outside the git repo** at:

`C:\Users\AVINASH KUMAR\GATE_2028_Backups\cloud_config.json`

```json
{
  "enabled": true,
  "apiBase": "https://gate-2028-hub-api.onrender.com",
  "syncKey": "YOUR_RENDER_SYNC_ACCESS_KEY",
  "pullIntervalSeconds": 1800
}
```

Never commit `cloud_config.json` or put your key inside the repository. Use the interactive wizard (hidden key prompt, user-only ACL) or remove it anytime:

```powershell
powershell -ExecutionPolicy Bypass -File .\local-backup\setup_cloud_pull.ps1
powershell -ExecutionPolicy Bypass -File .\local-backup\setup_cloud_pull.ps1 -Remove
```

Run a one-time pull anytime:

```powershell
python .\local-backup\backup_server.py --pull-cloud
```

## Export a Single Verified Bundle

```powershell
python .\local-backup\backup_server.py --export-bundle "C:\Users\AVINASH KUMAR\GATE_2028_Backups\manual_bundle.json"
```

## Safety & Storage Layout

- `latest/<appKey>.json` — atomic `.tmp` + `fsync` + `os.replace` mirror
- `snapshots/YYYY-MM-DD/<HHMMSS_mmm>_<appKey>_<sha8>.json` — immutable, deduplicated snapshots
- `MANIFEST.jsonl` — append-only SHA-256 log
- `gate2028_backups.db` — SQLite WAL mirror (`PRAGMA synchronous=FULL`)
- Retention: all snapshots for **14 days**, latest per day for **180 days**, never deletes the only snapshot of any key or `initial_pre_wave3c_*` folders
- Security: binds strictly to `127.0.0.1`, strict CORS allowlist (`https://gate-2028-hub.vercel.app`, `http://127.0.0.1:8088`, `http://localhost:8088`), PNA preflight support, DNS-rebinding `Host` guard, size limits (`512 KB` single / `2 MB` bundle), recursive `__proto__` / `constructor` / `prototype` rejection, and path-traversal protection.

## Tests

```powershell
python .\local-backup\test_backup_server.py
```
