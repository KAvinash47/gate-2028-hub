# Local AI Study Proctor (`study-proctor/`)

100% local, privacy-first, RAM-only focus monitor with an opt-in bridge to **GATE 2028 Hub** (`tracker.html`).

## Privacy Guarantee
- **Zero photos or screenshots are ever saved to disk.**
- Webcam frames (`320×240` grayscale) and ambiguous screenshots (`<= 768px` JPEG in `io.BytesIO`) are processed strictly in RAM and explicitly zeroed immediately after inference.
- Webcam device is **immediately released** when the timer pauses/stops, when Strike 3 auto-pauses, or when **Notebook mode** is enabled.
- Binds strictly to loopback `127.0.0.1:8789` with CORS allowlist, Chrome PNA header, Host DNS-rebinding check, `nosniff`, and `no-store`.
- Strictly blocked from Vercel deploys via `.vercelignore`.

## 3-Layer Detection Engine
1. **Layer 1 — Instant Win32 Rules (`3s` poll, ~0.1% CPU, 0% GPU):** Pure `ctypes` active window & process name matching (`study_allowlist`, `distraction_blocklist`, `ambiguous_apps`).
2. **Layer 2 — RAM-Only Presence (`10s` poll):** OpenCV Haar cascade face check (`absent_pause_sec = 105s` tolerates looking down at notebook/water; `return_resume_sec = 4s` resumes automatically).
3. **Layer 3 — Local Ollama Vision AI (`20s` cooldown + `5m` TTL cache):** Only called for ambiguous windows (browsers, YouTube, Telegram). Auto-selects the best installed vision model (e.g. `bonsai-2:9b`), uses `think: false`, `format: "json"`, `temperature: 0`, `num_predict: 80`, `keep_alive: "5m"`. Falls back calmly to `uncertain` if Ollama is offline/slow (zero false strikes).

## Quickstart (1-Time Auto-Launch Setup — Recommended)
Register the safe per-user **`gateproctor://`** handler (no Admin required, `HKCU` only, zero terminal window flash):
```powershell
cd "C:\Users\AVINASH KUMAR\Downloads\4th_Sem\GATE_2028_Planner\study-proctor"
powershell -ExecutionPolicy Bypass -File .\install_protocol.ps1
```
After that, just click **Start timer** in `tracker.html` (with **AI Proctor** toggled ON) — it auto-launches `study-proctor` on demand and auto-exits after `180s` idle (`0 MB` RAM when not studying).

To uninstall the protocol handler cleanly:
```powershell
powershell -ExecutionPolicy Bypass -File .\install_protocol.ps1 -Uninstall
```

## Manual Start
```powershell
cd "C:\Users\AVINASH KUMAR\Downloads\4th_Sem\GATE_2028_Planner\study-proctor"
.\start_proctor.cmd
```
Then open `tracker.html` and toggle **AI Proctor** ON (it stays **OFF** by default).

### Optional Tiny Vision Model
If you ever want an even smaller/faster dedicated vision model:
```powershell
ollama pull moondream
# or
ollama pull qwen2.5vl:3b
```
(Already works out-of-the-box with your installed `bonsai-2:9b` vision model!)

## Optional CLI Flags
- `--no-webcam` — disable camera presence layer
- `--no-ollama` — run pure rules + presence only
- `--port 8789` — custom loopback port
- `--model <name>` — force a specific Ollama model
- `--config <path>` — custom `proctor_config.json` path (untracked in git)
- `--auto-exit-idle <seconds>` — auto-exit cleanly after N continuous seconds idle (`0` = disabled; `gateproctor://start` uses `180`)

## Tests
```powershell
python test_proctor.py
```
