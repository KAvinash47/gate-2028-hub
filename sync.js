/* GATE 2028 Hub — PWA Registration + Local-First Spring Boot Sync Client */
(() => {
  "use strict";

  const CONFIG_KEY = "gate_2028_sync_config_v1";
  const TS_PREFIX = "gate_2028_sync_ts_";
  const KEY_MAP = {
    planner: "gate_2028_planner_state_v1",
    tracker: "gate_2028_daily_tracker_v1",
    syllabus: "gate_2028_syllabus_v1",
  };

  let pushTimers = {};
  let deferredInstallPrompt = null;
  let onRemoteHandlers = {};

  function loadConfig() {
    try {
      const raw = localStorage.getItem(CONFIG_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          enabled: Boolean(parsed.enabled),
          apiBase: typeof parsed.apiBase === "string" ? parsed.apiBase.trim().replace(/\/+$/, "") : "",
          accessKey: typeof parsed.accessKey === "string" ? parsed.accessKey.trim() : "",
        };
      }
    } catch {
      // ignore
    }
    return { enabled: false, apiBase: "", accessKey: "" };
  }

  function saveConfig(cfg) {
    try {
      localStorage.setItem(CONFIG_KEY, JSON.stringify(cfg));
    } catch {
      // ignore
    }
  }

  let config = loadConfig();

  function setStatus(text, tone = "muted") {
    const el = document.getElementById("save-indicator");
    if (!el) return;
    el.textContent = text;
    el.dataset.syncTone = tone;
  }

  function getLocalTs(appKey) {
    return Number(localStorage.getItem(TS_PREFIX + appKey) || 0);
  }

  function setLocalTs(appKey, tsMs) {
    try {
      localStorage.setItem(TS_PREFIX + appKey, String(tsMs));
    } catch {
      // ignore
    }
  }

  function buildUrl(path) {
    return `${config.apiBase}${path}`;
  }

  function buildHeaders() {
    const h = { "Content-Type": "application/json" };
    if (config.accessKey) h["X-Sync-Key"] = config.accessKey;
    return h;
  }

  async function pushNow(appKey, payload) {
    if (!config.enabled || !KEY_MAP[appKey]) return false;
    const nowMs = Date.now();
    setLocalTs(appKey, nowMs);
    setStatus("Syncing...", "busy");
    try {
      const res = await fetch(buildUrl(`/api/v1/state/${appKey}`), {
        method: "PUT",
        headers: buildHeaders(),
        body: JSON.stringify({ payload, updatedAtMs: nowMs }),
      });
      if (!res.ok) {
        setStatus(res.status === 401 ? "Sync auth failed" : "Sync retry queued", "warn");
        return false;
      }
      setStatus("Cloud synced", "ok");
      return true;
    } catch {
      setStatus("Offline (saved locally)", "warn");
      return false;
    }
  }

  function push(appKey, payload) {
    setLocalTs(appKey, Date.now());
    if (!config.enabled) {
      setStatus("Saved locally", "muted");
      return;
    }
    clearTimeout(pushTimers[appKey]);
    pushTimers[appKey] = setTimeout(() => {
      pushNow(appKey, payload);
    }, 800);
  }

  async function pullAndReconcile(appKey, forceToast = false) {
    if (!config.enabled || !KEY_MAP[appKey]) return;
    setStatus("Checking cloud...", "busy");
    try {
      const res = await fetch(buildUrl(`/api/v1/state/${appKey}`), {
        method: "GET",
        headers: buildHeaders(),
      });
      if (res.status === 404) {
        // Cloud empty — safely seed cloud from existing local data (never wipes local!)
        const localRaw = localStorage.getItem(KEY_MAP[appKey]);
        if (localRaw) {
          await pushNow(appKey, JSON.parse(localRaw));
        } else {
          setStatus("Cloud synced", "ok");
        }
        return;
      }
      if (!res.ok) {
        setStatus(res.status === 401 ? "Sync auth failed" : "Cloud unreachable", "warn");
        return;
      }
      const remote = await res.json();
      const localTs = getLocalTs(appKey);
      const remoteTs = Number(remote.updatedAtMs) || 0;
      const localRaw = localStorage.getItem(KEY_MAP[appKey]);

      if (!localRaw || remoteTs > localTs) {
        if (remote.payload && typeof remote.payload === "object") {
          const ser = JSON.stringify(remote.payload);
          localStorage.setItem(KEY_MAP[appKey], ser);
          localStorage.setItem(KEY_MAP[appKey] + "_bak", ser);
          setLocalTs(appKey, remoteTs || Date.now());
          if (typeof onRemoteHandlers[appKey] === "function") {
            onRemoteHandlers[appKey](remote.payload);
          }
          setStatus("Cloud synced", "ok");
          return;
        }
      } else if (localTs > remoteTs && localRaw) {
        await pushNow(appKey, JSON.parse(localRaw));
        return;
      }
      setStatus("Cloud synced", "ok");
      if (forceToast) setStatus("Up to date", "ok");
    } catch {
      setStatus("Offline (saved locally)", "warn");
    }
  }

  function register(appKey, onRemoteUpdate) {
    onRemoteHandlers[appKey] = onRemoteUpdate;
    if (config.enabled) {
      pullAndReconcile(appKey);
    }
  }

  function injectSyncUI() {
    const style = document.createElement("style");
    style.textContent = `
      #save-indicator {
        cursor: pointer;
        border: 1px solid transparent;
        border-radius: 999px;
        padding: 4px 10px;
        transition: background-color 150ms ease, border-color 150ms ease, color 150ms ease;
      }
      #save-indicator:hover {
        background-color: var(--bg-inset, #efece4);
        border-color: var(--line-hairline, #e2ddd2);
      }
      #save-indicator[data-sync-tone="ok"] { color: var(--done-ink, #1a663d); }
      #save-indicator[data-sync-tone="warn"] { color: var(--warn-ink, #a12c1d); }
      #save-indicator[data-sync-tone="busy"] { color: var(--tier2-ink, #27537c); }
    `;
    document.head.appendChild(style);

    const dialog = document.createElement("dialog");
    dialog.id = "modal-cloud-sync";
    dialog.className = "modal";
    dialog.setAttribute("aria-labelledby", "modal-sync-title");
    dialog.innerHTML = `
      <form id="form-cloud-sync" class="modal-inner" method="dialog">
        <div class="modal-head">
          <h3 id="modal-sync-title" class="modal-title">Cloud sync &amp; app install</h3>
          <button class="icon-btn" type="button" id="btn-sync-close" aria-label="Close">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        </div>
        <p class="modal-desc">Connect your Oracle Cloud + Spring Boot backend to sync Roadmap, Tracker, and Syllabus across phone and laptop. Leave off for local-only mode.</p>
        <label class="toggle-row" style="display:flex;align-items:center;gap:8px;padding:9px 11px;border-radius:6px;background:var(--bg-paper);border:1px solid var(--line-hairline);font-size:0.85rem;cursor:pointer;">
          <input id="sync-enabled" type="checkbox">
          <span><strong>Enable cloud sync</strong> (PostgreSQL on Oracle Cloud)</span>
        </label>
        <label class="field">
          <span class="field-label">Backend API URL (leave blank if same domain)</span>
          <input id="sync-api-base" class="input" type="url" placeholder="https://gate.yourdomain.com">
        </label>
        <label class="field">
          <span class="field-label">Sync Access Key (temporary before Google Sign-In)</span>
          <input id="sync-access-key" class="input" type="password" placeholder="Your server SYNC_ACCESS_KEY">
        </label>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <button id="btn-pwa-install" class="btn btn-secondary" type="button" hidden>Install on device</button>
          <button id="btn-sync-now" class="btn btn-ghost" type="button">Sync now</button>
        </div>
        <div class="modal-foot">
          <button class="btn btn-ghost" type="button" id="btn-sync-cancel">Cancel</button>
          <button class="btn btn-primary" type="submit">Save sync settings</button>
        </div>
      </form>
    `;
    document.body.appendChild(dialog);

    const indicator = document.getElementById("save-indicator");
    if (indicator) {
      indicator.title = "Click to configure Oracle Cloud sync or install app";
      indicator.setAttribute("role", "button");
      indicator.tabIndex = 0;
      const openModal = () => {
        document.getElementById("sync-enabled").checked = config.enabled;
        document.getElementById("sync-api-base").value = config.apiBase;
        document.getElementById("sync-access-key").value = config.accessKey;
        document.getElementById("btn-pwa-install").hidden = !deferredInstallPrompt;
        dialog.showModal();
      };
      indicator.addEventListener("click", openModal);
      indicator.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openModal();
        }
      });
    }

    dialog.querySelector("#btn-sync-close").addEventListener("click", () => dialog.close());
    dialog.querySelector("#btn-sync-cancel").addEventListener("click", () => dialog.close());

    dialog.querySelector("#btn-pwa-install").addEventListener("click", async () => {
      if (!deferredInstallPrompt) return;
      deferredInstallPrompt.prompt();
      await deferredInstallPrompt.userChoice;
      deferredInstallPrompt = null;
      dialog.querySelector("#btn-pwa-install").hidden = true;
    });

    dialog.querySelector("#btn-sync-now").addEventListener("click", async () => {
      for (const appKey of Object.keys(onRemoteHandlers)) {
        await pullAndReconcile(appKey, true);
      }
    });

    dialog.querySelector("#form-cloud-sync").addEventListener("submit", async (e) => {
      e.preventDefault();
      config = {
        enabled: document.getElementById("sync-enabled").checked,
        apiBase: document.getElementById("sync-api-base").value.trim().replace(/\/+$/, ""),
        accessKey: document.getElementById("sync-access-key").value.trim(),
      };
      saveConfig(config);
      dialog.close();
      if (config.enabled) {
        for (const appKey of Object.keys(onRemoteHandlers)) {
          await pullAndReconcile(appKey, true);
        }
      } else {
        setStatus("Saved locally", "muted");
      }
    });
  }

  // Register Service Worker for offline PWA install
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {
        // Keep silent in local dev if blocked
      });
    });
  }

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    const btn = document.getElementById("btn-pwa-install");
    if (btn) btn.hidden = false;
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", injectSyncUI);
  } else {
    injectSyncUI();
  }

  window.GateSync = { register, push, pullAndReconcile };
})();
