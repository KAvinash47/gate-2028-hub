/* GATE 2028 Hub — PWA Registration + Local-First Spring Boot Sync Client (Render + Neon) */
(() => {
  "use strict";

  const CONFIG_KEY = "gate_2028_sync_config_v1";
  const TS_PREFIX = "gate_2028_sync_ts_";
  const VERSIONS_KEY = "gate2028_sync_versions";
  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const KEY_MAP = {
    planner: "gate_2028_planner_state_v1",
    tracker: "gate_2028_daily_tracker_v1",
    syllabus: "gate_2028_syllabus_v1",
    mocks: "gate2028_mocks_v1",
  };

  const SYNC_TIMEOUT_MS = 25000;
  const WARMUP_TIMEOUT_MS = 10000;
  const COLD_START_HINT_MS = 3000;
  const MAX_RETRIES = 4;
  const BASE_BACKOFF_MS = 2000;
  const MAX_KEEPALIVE_BYTES = 60000;

  let pushTimers = {};
  let retryTimers = {};
  let pendingPayloads = {};
  let retryCounts = {};
  let authFailed = false;
  let deferredInstallPrompt = null;
  let onRemoteHandlers = {};
  let syncVersions = loadVersions();

  function loadVersions() {
    const out = Object.create(null);
    try {
      const raw = localStorage.getItem(VERSIONS_KEY);
      if (!raw) return out;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const k of Object.keys(KEY_MAP)) {
          if (FORBIDDEN_KEYS.has(k)) continue;
          const v = Number(parsed[k]);
          if (Number.isInteger(v) && v >= 1) out[k] = v;
        }
      }
    } catch {
      // ignore storage errors
    }
    return out;
  }

  function saveVersions() {
    try {
      const clean = {};
      for (const k of Object.keys(KEY_MAP)) {
        if (Number.isInteger(syncVersions[k]) && syncVersions[k] >= 1) {
          clean[k] = syncVersions[k];
        }
      }
      localStorage.setItem(VERSIONS_KEY, JSON.stringify(clean));
    } catch {
      // ignore
    }
  }

  function getVersion(appKey) {
    const v = Number(syncVersions[appKey]);
    return Number.isInteger(v) && v >= 1 ? v : null;
  }

  function setVersion(appKey, v) {
    const n = Number(v);
    if (!KEY_MAP[appKey] || !Number.isInteger(n) || n < 1) return;
    syncVersions[appKey] = n;
    saveVersions();
  }

  function parseEtagVersion(headerVal) {
    if (typeof headerVal !== "string") return null;
    let s = headerVal.trim();
    if (s.startsWith("W/") || s.startsWith("w/")) s = s.slice(2).trim();
    if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1).trim();
    if (s.startsWith("v") || s.startsWith("V")) s = s.slice(1).trim();
    if (!/^\d{1,18}$/.test(s)) return null;
    const n = Number(s);
    return Number.isInteger(n) && n >= 1 ? n : null;
  }

  function isValidApiBase(rawUrl) {
    if (!rawUrl) return true; // blank = same origin
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return false;
    }
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")) {
      return true;
    }
    return false;
  }

  function loadConfig() {
    try {
      const raw = localStorage.getItem(CONFIG_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        const apiBase = typeof parsed.apiBase === "string" ? parsed.apiBase.trim().replace(/\/+$/, "") : "";
        return {
          enabled: Boolean(parsed.enabled) && isValidApiBase(apiBase),
          apiBase: isValidApiBase(apiBase) ? apiBase : "",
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

  function notifyUser(message) {
    if (window.GateShared && typeof window.GateShared.showToast === "function") {
      window.GateShared.showToast(message);
      return;
    }
    const toast = document.getElementById("toast");
    if (!toast) return;
    toast.classList.remove("has-action");
    toast.textContent = message;
    toast.hidden = false;
    setTimeout(() => { toast.hidden = true; }, 3400);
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

  function buildHeaders(appKey, includeIfMatch = false) {
    const h = { "Content-Type": "application/json" };
    if (config.accessKey) h["X-Sync-Key"] = config.accessKey;
    if (includeIfMatch && appKey) {
      const ver = getVersion(appKey);
      if (ver !== null) h["If-Match"] = `"v${ver}"`;
    }
    return h;
  }

  async function fetchWithTimeout(url, options, timeoutMs, onSlow) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    const slowId = typeof onSlow === "function" ? setTimeout(onSlow, COLD_START_HINT_MS) : null;
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timeoutId);
      if (slowId) clearTimeout(slowId);
    }
  }

  function clearRetry(appKey) {
    clearTimeout(retryTimers[appKey]);
    delete retryTimers[appKey];
    retryCounts[appKey] = 0;
  }

  function scheduleRetry(appKey) {
    if (!config.enabled || authFailed || !pendingPayloads[appKey]) return;
    const attempt = (retryCounts[appKey] || 0) + 1;
    if (attempt > MAX_RETRIES) {
      setStatus("Saved locally (retry on reconnect)", "warn");
      return;
    }
    retryCounts[appKey] = attempt;
    const delay = BASE_BACKOFF_MS * Math.pow(2, attempt - 1);
    clearTimeout(retryTimers[appKey]);
    retryTimers[appKey] = setTimeout(() => {
      if (pendingPayloads[appKey]) {
        pushNow(appKey, pendingPayloads[appKey]);
      }
    }, delay);
  }

  async function warmupServer() {
    if (!config.enabled || !isValidApiBase(config.apiBase)) return;
    try {
      await fetchWithTimeout(
        buildUrl("/api/health"),
        { method: "GET", cache: "no-store" },
        WARMUP_TIMEOUT_MS
      );
    } catch {
      // Non-blocking best-effort wakeup for Render Free cold start
    }
  }

  async function handleConflict(appKey, payload, res, localTs, conflictRetried) {
    const conflict = await res.json().catch(() => null);
    const etagVer = parseEtagVersion(res.headers.get("ETag"));
    const remoteVer = (conflict && Number.isInteger(Number(conflict.currentVersion)) && Number(conflict.currentVersion) >= 1)
      ? Number(conflict.currentVersion)
      : etagVer;
    if (remoteVer !== null) setVersion(appKey, remoteVer);

    const remoteTs = conflict ? Number(conflict.updatedAtMs) || 0 : 0;
    const storageKey = KEY_MAP[appKey];

    // Always snapshot local state before resolving so zero user data is ever lost
    try {
      const prevLocal = localStorage.getItem(storageKey);
      if (prevLocal) localStorage.setItem(`${storageKey}_conflict_bak`, prevLocal);
      else if (payload && typeof payload === "object") {
        localStorage.setItem(`${storageKey}_conflict_bak`, JSON.stringify(payload));
      }
    } catch {
      // ignore backup quota errors
    }

    if (
      conflict &&
      conflict.payload &&
      typeof conflict.payload === "object" &&
      !Array.isArray(conflict.payload) &&
      remoteTs >= localTs
    ) {
      const ser = JSON.stringify(conflict.payload);
      localStorage.setItem(storageKey, ser);
      localStorage.setItem(`${storageKey}_bak`, ser);
      setLocalTs(appKey, remoteTs || Date.now());
      delete pendingPayloads[appKey];
      clearRetry(appKey);
      if (typeof onRemoteHandlers[appKey] === "function") {
        onRemoteHandlers[appKey](conflict.payload);
      }
      setStatus("Cloud synced", "ok");
      notifyUser("Synced newer version from another device");
      return true;
    }

    // Local edit is strictly newer than server row — retry once with refreshed version
    if (!conflictRetried && remoteVer !== null) {
      return pushNow(appKey, payload, true);
    }

    setStatus("Sync conflict — backup saved locally", "warn");
    return false;
  }

  async function pushNow(appKey, payload, conflictRetried = false) {
    if (!config.enabled || !KEY_MAP[appKey] || !isValidApiBase(config.apiBase)) return false;
    if (authFailed) {
      setStatus("Sync auth failed — check key", "warn");
      return false;
    }
    pendingPayloads[appKey] = payload;
    const nowMs = getLocalTs(appKey) || Date.now();
    setLocalTs(appKey, nowMs);
    setStatus("Syncing...", "busy");

    try {
      const res = await fetchWithTimeout(
        buildUrl(`/api/v1/state/${appKey}`),
        {
          method: "PUT",
          headers: buildHeaders(appKey, true),
          body: JSON.stringify({ payload, updatedAtMs: nowMs }),
        },
        SYNC_TIMEOUT_MS,
        () => setStatus("Waking cloud server...", "busy")
      );

      if (res.status === 401) {
        authFailed = true;
        clearRetry(appKey);
        setStatus("Sync auth failed — check key", "warn");
        return false;
      }
      if (res.status === 409) {
        return handleConflict(appKey, payload, res, nowMs, conflictRetried);
      }
      if (res.status === 429) {
        clearRetry(appKey);
        setStatus("Sync rate-limited (try later)", "warn");
        return false;
      }
      if (res.status === 413) {
        clearRetry(appKey);
        delete pendingPayloads[appKey];
        setStatus("Data too large for cloud sync", "warn");
        return false;
      }
      if (!res.ok) {
        setStatus(res.status >= 500 ? "Waking cloud server..." : "Sync retry queued", "warn");
        scheduleRetry(appKey);
        return false;
      }

      authFailed = false;
      delete pendingPayloads[appKey];
      clearRetry(appKey);

      const etagVer = parseEtagVersion(res.headers.get("ETag"));
      const data = await res.json().catch(() => null);
      if (data && Number.isFinite(Number(data.updatedAtMs))) {
        setLocalTs(appKey, Number(data.updatedAtMs));
      }
      const nextVer = (data && Number.isInteger(Number(data.version)) && Number(data.version) >= 1)
        ? Number(data.version)
        : etagVer;
      if (nextVer !== null) setVersion(appKey, nextVer);

      if (data && data.status === "ignored_stale") {
        await pullAndReconcile(appKey, false);
        return true;
      }
      setStatus("Cloud synced", "ok");
      return true;
    } catch {
      if (!navigator.onLine) {
        setStatus("Offline (saved locally)", "warn");
      } else {
        setStatus("Waking cloud server — retrying...", "busy");
        scheduleRetry(appKey);
      }
      return false;
    }
  }

  function push(appKey, payload) {
    setLocalTs(appKey, Date.now());
    pendingPayloads[appKey] = payload;
    if (!config.enabled || !isValidApiBase(config.apiBase)) {
      setStatus("Saved locally", "muted");
      return;
    }
    if (authFailed) {
      setStatus("Sync auth failed — check key", "warn");
      return;
    }
    clearTimeout(pushTimers[appKey]);
    pushTimers[appKey] = setTimeout(() => {
      pushNow(appKey, pendingPayloads[appKey]);
    }, 800);
  }

  function flush() {
    if (!config.enabled || authFailed || !isValidApiBase(config.apiBase)) return;
    for (const appKey of Object.keys(pendingPayloads)) {
      clearTimeout(pushTimers[appKey]);
      clearRetry(appKey);
      const payload = pendingPayloads[appKey];
      if (!payload || !KEY_MAP[appKey]) continue;
      const body = JSON.stringify({ payload, updatedAtMs: getLocalTs(appKey) || Date.now() });
      if (body.length > MAX_KEEPALIVE_BYTES) continue;
      try {
        fetch(buildUrl(`/api/v1/state/${appKey}`), {
          method: "PUT",
          headers: buildHeaders(appKey, true),
          body,
          keepalive: true,
        }).catch(() => {
          // Best effort on pagehide
        });
      } catch {
        // ignore
      }
    }
  }

  async function pullAndReconcile(appKey, forceToast = false) {
    if (!config.enabled || !KEY_MAP[appKey] || !isValidApiBase(config.apiBase)) return;
    setStatus("Checking cloud...", "busy");
    try {
      const res = await fetchWithTimeout(
        buildUrl(`/api/v1/state/${appKey}`),
        { method: "GET", headers: buildHeaders(appKey, false), cache: "no-store" },
        SYNC_TIMEOUT_MS,
        () => setStatus("Waking cloud server...", "busy")
      );

      if (res.status === 401) {
        authFailed = true;
        setStatus("Sync auth failed — check key", "warn");
        return;
      }
      if (res.status === 429) {
        setStatus("Sync rate-limited (try later)", "warn");
        return;
      }
      if (res.status === 404) {
        authFailed = false;
        const localRaw = localStorage.getItem(KEY_MAP[appKey]);
        if (localRaw) {
          await pushNow(appKey, JSON.parse(localRaw));
        } else {
          setStatus("Cloud synced", "ok");
        }
        return;
      }
      if (!res.ok) {
        setStatus(res.status >= 500 ? "Cloud server waking — retry soon" : "Cloud unreachable", "warn");
        return;
      }

      authFailed = false;
      const etagVer = parseEtagVersion(res.headers.get("ETag"));
      const remote = await res.json();
      const nextVer = (remote && Number.isInteger(Number(remote.version)) && Number(remote.version) >= 1)
        ? Number(remote.version)
        : etagVer;
      if (nextVer !== null) setVersion(appKey, nextVer);

      const localTs = getLocalTs(appKey);
      const remoteTs = Number(remote.updatedAtMs) || 0;
      const localRaw = localStorage.getItem(KEY_MAP[appKey]);

      if (!localRaw || remoteTs > localTs) {
        if (remote.payload && typeof remote.payload === "object" && !Array.isArray(remote.payload)) {
          const ser = JSON.stringify(remote.payload);
          localStorage.setItem(KEY_MAP[appKey], ser);
          localStorage.setItem(KEY_MAP[appKey] + "_bak", ser);
          setLocalTs(appKey, remoteTs || Date.now());
          delete pendingPayloads[appKey];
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
      setStatus(forceToast ? "Up to date" : "Cloud synced", "ok");
    } catch {
      setStatus(navigator.onLine ? "Cloud server slow (saved locally)" : "Offline (saved locally)", "warn");
    }
  }

  function register(appKey, onRemoteUpdate) {
    onRemoteHandlers[appKey] = onRemoteUpdate;
    if (config.enabled) {
      warmupServer();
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
      .sync-error {
        margin: 0;
        padding: 8px 10px;
        border-radius: 6px;
        font-size: 0.82rem;
        background: var(--warn-bg, #fceae7);
        color: var(--warn-ink, #a12c1d);
      }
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
        <p class="modal-desc">Connect your Render + Neon Spring Boot backend to sync Roadmap, Tracker, Syllabus, and Mocks across phone and laptop. Leave off for local-only mode. First request after idle may take ~30–60s to wake Render Free.</p>
        <label class="toggle-row" style="display:flex;align-items:center;gap:8px;padding:9px 11px;border-radius:6px;background:var(--bg-paper);border:1px solid var(--line-hairline);font-size:0.85rem;cursor:pointer;">
          <input id="sync-enabled" type="checkbox">
          <span><strong>Enable cloud sync</strong> (PostgreSQL on Neon via Render)</span>
        </label>
        <label class="field">
          <span class="field-label">Backend API URL (HTTPS required for remote servers)</span>
          <input id="sync-api-base" class="input" type="url" placeholder="https://gate-2028-hub-api.onrender.com">
        </label>
        <label class="field">
          <span class="field-label">Sync Access Key (temporary before Google Sign-In)</span>
          <input id="sync-access-key" class="input" type="password" autocomplete="off" placeholder="Your server SYNC_ACCESS_KEY">
        </label>
        <p id="sync-form-error" class="sync-error" role="alert" hidden></p>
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

    const errEl = dialog.querySelector("#sync-form-error");
    const showErr = (msg) => {
      errEl.textContent = msg;
      errEl.hidden = !msg;
    };

    const indicator = document.getElementById("save-indicator");
    if (indicator) {
      indicator.title = "Click to configure Render + Neon cloud sync or install app";
      indicator.setAttribute("role", "button");
      indicator.tabIndex = 0;
      const openModal = () => {
        document.getElementById("sync-enabled").checked = config.enabled;
        document.getElementById("sync-api-base").value = config.apiBase;
        document.getElementById("sync-access-key").value = config.accessKey;
        document.getElementById("btn-pwa-install").hidden = !deferredInstallPrompt;
        showErr("");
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
      authFailed = false;
      for (const appKey of Object.keys(onRemoteHandlers)) {
        await pullAndReconcile(appKey, true);
      }
    });

    dialog.querySelector("#form-cloud-sync").addEventListener("submit", async (e) => {
      e.preventDefault();
      const enabled = document.getElementById("sync-enabled").checked;
      const apiBase = document.getElementById("sync-api-base").value.trim().replace(/\/+$/, "");
      const accessKey = document.getElementById("sync-access-key").value.trim();

      if (enabled && !isValidApiBase(apiBase)) {
        showErr("Remote Backend API URL must use https:// (http:// is allowed only for localhost / 127.0.0.1).");
        return;
      }

      showErr("");
      authFailed = false;
      config = { enabled, apiBase, accessKey };
      saveConfig(config);
      dialog.close();
      if (config.enabled) {
        warmupServer();
        for (const appKey of Object.keys(onRemoteHandlers)) {
          await pullAndReconcile(appKey, true);
        }
      } else {
        setStatus("Saved locally", "muted");
      }
    });
  }

  window.addEventListener("online", () => {
    if (!config.enabled || authFailed) return;
    for (const appKey of Object.keys(pendingPayloads)) {
      retryCounts[appKey] = 0;
      pushNow(appKey, pendingPayloads[appKey]);
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });

  window.addEventListener("pagehide", flush);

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

  window.GateSync = { register, push, pullAndReconcile, flush, getVersion };
})();
