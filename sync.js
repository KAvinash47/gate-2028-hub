/* GATE 2028 Hub — PWA Registration, Google Sign-In, Web Push Reminders & Local-First Sync Client */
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
  const GIS_SCRIPT_URL = "https://accounts.google.com/gsi/client";

  let pushTimers = {};
  let retryTimers = {};
  let pendingPayloads = {};
  let retryCounts = {};
  let authFailed = false;
  let deferredInstallPrompt = null;
  let onRemoteHandlers = {};
  let syncVersions = loadVersions();

  // In-memory only (never written to localStorage): Bearer fallback for browsers blocking 3P cookies
  let sessionToken = "";
  let googleUser = null;
  let gisLoadPromise = null;
  let gisInitializedClientId = "";
  let publicConfig = {
    googleSignInEnabled: false,
    googleClientId: "",
    webPushEnabled: false,
    vapidPublicKey: "",
    legacySyncKeyEnabled: false,
    loaded: false,
    error: false,
  };
  let pushStatus = {
    enabled: false,
    subscribed: false,
    count: 0,
    reminderHour: 21,
    faceprepAlerts: true,
  };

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

  function isSafeHttpsUrl(rawUrl) {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
    try {
      const u = new URL(rawUrl.trim());
      return u.protocol === "https:";
    } catch {
      return false;
    }
  }

  function urlBase64ToUint8Array(base64String) {
    const padded = base64String + "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");
    const rawData = atob(base64);
    const output = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; i++) {
      output[i] = rawData.charCodeAt(i);
    }
    return output;
  }

  function bufferToBase64Url(buf) {
    if (!buf) return "";
    const bytes = new Uint8Array(buf);
    let binary = "";
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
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

  function buildUrl(path, overrideBase) {
    const base = typeof overrideBase === "string" ? overrideBase.trim().replace(/\/+$/, "") : config.apiBase;
    return `${base}${path}`;
  }

  function buildHeaders(appKey, includeIfMatch = false) {
    const h = { "Content-Type": "application/json" };
    if (sessionToken) {
      h["Authorization"] = `Bearer ${sessionToken}`;
    }
    if (config.accessKey) {
      h["X-Sync-Key"] = config.accessKey;
    }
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
        { method: "GET", cache: "no-store", credentials: "omit" },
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

    if (!conflictRetried && remoteVer !== null) {
      return pushNow(appKey, payload, true);
    }

    setStatus("Sync conflict — backup saved locally", "warn");
    return false;
  }

  async function pushNow(appKey, payload, conflictRetried = false) {
    if (!config.enabled || !KEY_MAP[appKey] || !isValidApiBase(config.apiBase)) return false;
    if (authFailed) {
      setStatus("Sign in or check sync key", "warn");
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
          credentials: "include",
          headers: buildHeaders(appKey, true),
          body: JSON.stringify({ payload, updatedAtMs: nowMs }),
        },
        SYNC_TIMEOUT_MS,
        () => setStatus("Waking cloud server...", "busy")
      );

      if (res.status === 401) {
        authFailed = true;
        clearRetry(appKey);
        setStatus("Sign in or check sync key", "warn");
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
      setStatus("Sign in or check sync key", "warn");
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
          credentials: "include",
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
        {
          method: "GET",
          credentials: "include",
          headers: buildHeaders(appKey, false),
          cache: "no-store",
        },
        SYNC_TIMEOUT_MS,
        () => setStatus("Waking cloud server...", "busy")
      );

      if (res.status === 401) {
        authFailed = true;
        setStatus("Sign in or check sync key", "warn");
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

  async function fetchPublicConfig(overrideBase) {
    const base = typeof overrideBase === "string" ? overrideBase.trim().replace(/\/+$/, "") : config.apiBase;
    if (!base || !isValidApiBase(base)) {
      publicConfig = {
        googleSignInEnabled: false,
        googleClientId: "",
        webPushEnabled: false,
        vapidPublicKey: "",
        legacySyncKeyEnabled: false,
        loaded: false,
        error: false,
      };
      return publicConfig;
    }
    try {
      const res = await fetchWithTimeout(
        buildUrl("/api/public/config", base),
        { method: "GET", cache: "no-store", credentials: "include" },
        WARMUP_TIMEOUT_MS
      );
      if (!res.ok) {
        publicConfig = { ...publicConfig, loaded: false, error: true };
        return publicConfig;
      }
      const data = await res.json();
      publicConfig = {
        googleSignInEnabled: Boolean(data.googleSignInEnabled),
        googleClientId: typeof data.googleClientId === "string" ? data.googleClientId.trim() : "",
        webPushEnabled: Boolean(data.webPushEnabled),
        vapidPublicKey: typeof data.vapidPublicKey === "string" ? data.vapidPublicKey.trim() : "",
        legacySyncKeyEnabled: Boolean(data.legacySyncKeyEnabled),
        loaded: true,
        error: false,
      };
    } catch {
      publicConfig = { ...publicConfig, loaded: false, error: true };
    }
    return publicConfig;
  }

  async function fetchCurrentUser(overrideBase) {
    const base = typeof overrideBase === "string" ? overrideBase.trim().replace(/\/+$/, "") : config.apiBase;
    if (!base || !isValidApiBase(base)) {
      googleUser = null;
      return null;
    }
    try {
      const res = await fetchWithTimeout(
        buildUrl("/api/v1/auth/me", base),
        {
          method: "GET",
          cache: "no-store",
          credentials: "include",
          headers: buildHeaders(null, false),
        },
        WARMUP_TIMEOUT_MS
      );
      if (res.ok) {
        const data = await res.json();
        if (data && data.user && data.user.ownerId) {
          googleUser = data.user;
          return googleUser;
        }
      }
    } catch {
      // ignore network error silently
    }
    googleUser = null;
    return null;
  }

  async function fetchPushStatus(overrideBase) {
    const base = typeof overrideBase === "string" ? overrideBase.trim().replace(/\/+$/, "") : config.apiBase;
    if (!base || !isValidApiBase(base)) return pushStatus;
    try {
      const res = await fetchWithTimeout(
        buildUrl("/api/v1/push/status", base),
        {
          method: "GET",
          cache: "no-store",
          credentials: "include",
          headers: buildHeaders(null, false),
        },
        WARMUP_TIMEOUT_MS
      );
      if (res.ok) {
        const data = await res.json();
        pushStatus = {
          enabled: Boolean(data.enabled),
          subscribed: Boolean(data.subscribed),
          count: Number(data.count) || 0,
          reminderHour: Number.isInteger(Number(data.reminderHour)) ? Number(data.reminderHour) : 21,
          faceprepAlerts: data.faceprepAlerts !== false,
        };
      }
    } catch {
      // ignore silently
    }
    return pushStatus;
  }

  function loadGoogleIdentityScript() {
    if (window.google && window.google.accounts && window.google.accounts.id) {
      return Promise.resolve(true);
    }
    if (gisLoadPromise) return gisLoadPromise;
    gisLoadPromise = new Promise((resolve) => {
      const existing = document.querySelector(`script[src="${GIS_SCRIPT_URL}"]`);
      if (existing) {
        existing.addEventListener("load", () => resolve(true), { once: true });
        existing.addEventListener("error", () => resolve(false), { once: true });
        return;
      }
      const script = document.createElement("script");
      script.src = GIS_SCRIPT_URL;
      script.async = true;
      script.defer = true;
      script.addEventListener("load", () => resolve(true), { once: true });
      script.addEventListener("error", () => {
        gisLoadPromise = null;
        resolve(false);
      }, { once: true });
      document.head.appendChild(script);
    });
    return gisLoadPromise;
  }

  function register(appKey, onRemoteUpdate) {
    onRemoteHandlers[appKey] = onRemoteUpdate;
    if (config.enabled) {
      warmupServer();
      fetchPublicConfig();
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
      .sync-section {
        display: flex;
        flex-direction: column;
        gap: 8px;
        padding: 11px 12px;
        border-radius: 8px;
        background: var(--bg-paper, #f6f4ef);
        border: 1px solid var(--line-hairline, #e2ddd2);
      }
      .sync-section-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .sync-section-title {
        margin: 0;
        font-size: 0.8rem;
        font-weight: 700;
        letter-spacing: 0.02em;
        color: var(--ink-primary, #1f1e1b);
      }
      .sync-pill {
        font-size: 0.68rem;
        font-weight: 700;
        padding: 2px 7px;
        border-radius: 999px;
        background: var(--bg-inset, #efece4);
        color: var(--ink-secondary, #5c5952);
        white-space: nowrap;
      }
      .sync-pill.is-ok {
        background: var(--done-bg, #e6f4ec);
        color: var(--done-ink, #1a663d);
      }
      .sync-pill.is-warn {
        background: var(--warn-bg, #fceae7);
        color: var(--warn-ink, #a12c1d);
      }
      .sync-hint {
        margin: 0;
        font-size: 0.76rem;
        line-height: 1.45;
        color: var(--ink-secondary, #5c5952);
      }
      .sync-profile {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 8px 10px;
        border-radius: 6px;
        background: var(--bg-surface, #fff);
        border: 1px solid var(--line-hairline, #e2ddd2);
      }
      .sync-avatar {
        width: 34px;
        height: 34px;
        border-radius: 999px;
        object-fit: cover;
        flex-shrink: 0;
        background: var(--bg-inset, #efece4);
      }
      .sync-profile-meta {
        min-width: 0;
        flex: 1;
        display: flex;
        flex-direction: column;
        gap: 1px;
      }
      .sync-profile-name {
        font-size: 0.84rem;
        font-weight: 700;
        color: var(--ink-primary, #1f1e1b);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sync-profile-email {
        font-size: 0.74rem;
        color: var(--ink-secondary, #5c5952);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sync-row {
        display: flex;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
      }
      .sync-push-grid {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: 8px;
        align-items: center;
      }
      .sync-gis-slot {
        min-height: 40px;
        display: flex;
        align-items: center;
      }
      .sync-error {
        margin: 0;
        padding: 8px 10px;
        border-radius: 6px;
        font-size: 0.8rem;
        background: var(--warn-bg, #fceae7);
        color: var(--warn-ink, #a12c1d);
      }
      .sync-ok {
        margin: 0;
        padding: 8px 10px;
        border-radius: 6px;
        font-size: 0.8rem;
        background: var(--done-bg, #e6f4ec);
        color: var(--done-ink, #1a663d);
      }
      #modal-cloud-sync .modal-inner {
        max-height: 88vh;
        overflow-y: auto;
      }
      .sync-hour-select {
        height: 32px;
        padding: 0 8px;
        font-size: 0.8rem;
        width: auto;
        min-width: 112px;
      }
      @media (max-width: 480px) {
        .sync-push-grid {
          grid-template-columns: minmax(0, 1fr);
        }
      }
    `;
    document.head.appendChild(style);

    const hourOptions = Array.from({ length: 24 }, (_, h) => {
      const label = `${String(h).padStart(2, "0")}:00 IST`;
      return `<option value="${h}"${h === 21 ? " selected" : ""}>${label}</option>`;
    }).join("");

    const dialog = document.createElement("dialog");
    dialog.id = "modal-cloud-sync";
    dialog.className = "modal";
    dialog.setAttribute("aria-labelledby", "modal-sync-title");
    dialog.innerHTML = `
      <form id="form-cloud-sync" class="modal-inner" method="dialog">
        <div class="modal-head">
          <h3 id="modal-sync-title" class="modal-title">Cloud sync, sign-in &amp; reminders</h3>
          <button class="icon-btn" type="button" id="btn-sync-close" aria-label="Close">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        </div>
        <p class="modal-desc">Connect your Render + Neon Spring Boot backend to sync Roadmap, Tracker, Syllabus, and Mocks across devices. Leave off for local-only mode.</p>

        <label class="toggle-row" style="display:flex;align-items:center;gap:8px;padding:9px 11px;border-radius:6px;background:var(--bg-paper);border:1px solid var(--line-hairline);font-size:0.85rem;cursor:pointer;">
          <input id="sync-enabled" type="checkbox">
          <span><strong>Enable cloud sync</strong> (PostgreSQL on Neon via Render)</span>
        </label>

        <label class="field">
          <span class="field-label">Backend API URL (HTTPS required for remote servers)</span>
          <input id="sync-api-base" class="input" type="url" placeholder="https://gate-2028-hub-api.onrender.com">
        </label>

        <!-- Section 1: Google Sign-In -->
        <section class="sync-section" aria-label="Google Sign-In">
          <div class="sync-section-head">
            <h4 class="sync-section-title">Google Sign-In (HttpOnly Session)</h4>
            <span id="sync-google-badge" class="sync-pill">Setup needed</span>
          </div>
          <div id="sync-google-signed-out">
            <div id="sync-gis-btn" class="sync-gis-slot" hidden></div>
            <p id="sync-google-note" class="sync-hint">Add GOOGLE_CLIENT_ID in Render to enable Google Sign-In.</p>
          </div>
          <div id="sync-google-signed-in" hidden>
            <div class="sync-profile">
              <img id="sync-google-avatar" class="sync-avatar" alt="" hidden>
              <div class="sync-profile-meta">
                <span id="sync-google-name" class="sync-profile-name"></span>
                <span id="sync-google-email" class="sync-profile-email"></span>
              </div>
            </div>
            <div class="sync-row">
              <button id="btn-google-migrate" class="btn btn-secondary" type="button">Migrate legacy key data</button>
              <button id="btn-google-signout" class="btn btn-ghost" type="button">Sign out</button>
            </div>
          </div>
        </section>

        <!-- Section 2: Legacy Sync Key Fallback -->
        <section class="sync-section" aria-label="Legacy Sync Key">
          <div class="sync-section-head">
            <h4 class="sync-section-title">Legacy Sync Key (X-Sync-Key fallback)</h4>
            <span id="sync-legacy-badge" class="sync-pill">Fallback ready</span>
          </div>
          <label class="field" style="margin:0;">
            <span class="field-label">Sync Access Key (also used to migrate old data after Google Sign-In)</span>
            <input id="sync-access-key" class="input" type="password" autocomplete="off" placeholder="Your server SYNC_ACCESS_KEY">
          </label>
        </section>

        <!-- Section 3: Web Push Reminders -->
        <section class="sync-section" aria-label="Push Reminders">
          <div class="sync-section-head">
            <h4 class="sync-section-title">Push Reminders (VAPID Web Push)</h4>
            <span id="sync-push-badge" class="sync-pill">Off</span>
          </div>
          <label class="toggle-row" style="display:flex;align-items:center;gap:8px;font-size:0.83rem;cursor:pointer;">
            <input id="push-enabled-toggle" type="checkbox">
            <span><strong>Enable Reminders</strong> on this device</span>
          </label>
          <div class="sync-push-grid">
            <label style="display:flex;align-items:center;gap:8px;font-size:0.81rem;cursor:pointer;">
              <input id="push-faceprep-toggle" type="checkbox" checked>
              <span>Saturday FacePrep 10 AM alert</span>
            </label>
            <select id="push-reminder-hour" class="input sync-hour-select" aria-label="Daily reminder hour (IST)">
              ${hourOptions}
            </select>
          </div>
          <div class="sync-row">
            <button id="btn-push-test" class="btn btn-secondary" type="button">Send Test</button>
            <span id="sync-push-meta" class="sync-hint"></span>
          </div>
          <p class="sync-hint">iPhone/iPad (iOS 16.4+): tap Share → <strong>Add to Home Screen</strong> first, then open from your Home Screen to enable Push reminders.</p>
          <p class="sync-hint">Note: Render Free may sleep after 15 min idle — scheduled reminders fire once the server wakes.</p>
        </section>

        <p id="sync-form-error" class="sync-error" role="alert" hidden></p>
        <p id="sync-form-ok" class="sync-ok" role="status" hidden></p>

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
    const okEl = dialog.querySelector("#sync-form-ok");
    const showErr = (msg) => {
      errEl.textContent = msg;
      errEl.hidden = !msg;
      if (msg) okEl.hidden = true;
    };
    const showOk = (msg) => {
      okEl.textContent = msg;
      okEl.hidden = !msg;
      if (msg) errEl.hidden = true;
    };

    const googleBadge = dialog.querySelector("#sync-google-badge");
    const googleSignedOutEl = dialog.querySelector("#sync-google-signed-out");
    const googleSignedInEl = dialog.querySelector("#sync-google-signed-in");
    const googleNoteEl = dialog.querySelector("#sync-google-note");
    const gisBtnContainer = dialog.querySelector("#sync-gis-btn");
    const avatarEl = dialog.querySelector("#sync-google-avatar");
    const nameEl = dialog.querySelector("#sync-google-name");
    const emailEl = dialog.querySelector("#sync-google-email");
    const legacyBadge = dialog.querySelector("#sync-legacy-badge");
    const pushBadge = dialog.querySelector("#sync-push-badge");
    const pushEnabledToggle = dialog.querySelector("#push-enabled-toggle");
    const pushFaceprepToggle = dialog.querySelector("#push-faceprep-toggle");
    const pushHourSelect = dialog.querySelector("#push-reminder-hour");
    const pushMetaEl = dialog.querySelector("#sync-push-meta");
    const btnPushTest = dialog.querySelector("#btn-push-test");

    function renderGoogleSection() {
      if (publicConfig.loaded) {
        legacyBadge.textContent = publicConfig.legacySyncKeyEnabled ? "Active on server" : "Disabled on server";
        legacyBadge.className = publicConfig.legacySyncKeyEnabled ? "sync-pill is-ok" : "sync-pill";
      } else {
        legacyBadge.textContent = "Fallback ready";
        legacyBadge.className = "sync-pill";
      }

      if (googleUser) {
        googleBadge.textContent = "Signed in";
        googleBadge.className = "sync-pill is-ok";
        googleSignedOutEl.hidden = true;
        googleSignedInEl.hidden = false;
        nameEl.textContent = googleUser.name || "Google User";
        emailEl.textContent = googleUser.email || googleUser.ownerId || "";
        if (isSafeHttpsUrl(googleUser.picture)) {
          avatarEl.src = googleUser.picture;
          avatarEl.hidden = false;
        } else {
          avatarEl.removeAttribute("src");
          avatarEl.hidden = true;
        }
        return;
      }

      googleSignedInEl.hidden = true;
      googleSignedOutEl.hidden = false;

      if (publicConfig.googleSignInEnabled && publicConfig.googleClientId) {
        googleBadge.textContent = "Ready";
        googleBadge.className = "sync-pill is-ok";
        googleNoteEl.textContent = "Sign in with Google to isolate your synced data with an HttpOnly session cookie.";
        gisBtnContainer.hidden = false;
        mountGoogleButton(publicConfig.googleClientId);
      } else {
        gisBtnContainer.hidden = true;
        gisBtnContainer.innerHTML = "";
        googleBadge.textContent = publicConfig.loaded ? "Not configured" : "Setup needed";
        googleBadge.className = "sync-pill";
        const baseInput = dialog.querySelector("#sync-api-base").value.trim();
        if (!baseInput) {
          googleNoteEl.textContent = "Enter your Backend API URL and add GOOGLE_CLIENT_ID in Render to enable Google Sign-In.";
        } else if (publicConfig.error) {
          googleNoteEl.textContent = "Could not reach /api/public/config yet (Render Free may be waking up).";
        } else {
          googleNoteEl.textContent = "Add GOOGLE_CLIENT_ID in Render to enable Google Sign-In.";
        }
      }
    }

    function renderPushSection() {
      const browserSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
      pushHourSelect.value = String(pushStatus.reminderHour ?? 21);
      pushFaceprepToggle.checked = pushStatus.faceprepAlerts !== false;

      if (!publicConfig.webPushEnabled || !publicConfig.vapidPublicKey) {
        pushBadge.textContent = publicConfig.loaded ? "Not configured" : "Setup needed";
        pushBadge.className = "sync-pill";
        pushEnabledToggle.checked = false;
        pushEnabledToggle.disabled = !publicConfig.webPushEnabled;
        btnPushTest.disabled = true;
        pushMetaEl.textContent = "Add VAPID_PUBLIC_KEY & VAPID_PRIVATE_KEY in Render to activate.";
        return;
      }
      if (!browserSupported) {
        pushBadge.textContent = "Unsupported";
        pushBadge.className = "sync-pill is-warn";
        pushEnabledToggle.checked = false;
        pushEnabledToggle.disabled = true;
        btnPushTest.disabled = true;
        pushMetaEl.textContent = "This browser context doesn't support Web Push (see iOS hint below).";
        return;
      }

      pushEnabledToggle.disabled = false;
      pushEnabledToggle.checked = pushStatus.subscribed;
      btnPushTest.disabled = !pushStatus.subscribed;
      if (pushStatus.subscribed) {
        pushBadge.textContent = `Active (${pushStatus.count})`;
        pushBadge.className = "sync-pill is-ok";
        pushMetaEl.textContent = `Daily check at ${String(pushStatus.reminderHour).padStart(2, "0")}:00 IST`;
      } else {
        pushBadge.textContent = "Off";
        pushBadge.className = "sync-pill";
        pushMetaEl.textContent = "Toggle above to subscribe this device.";
      }
    }

    async function handleGoogleCredential(response) {
      if (!response || !response.credential) {
        showErr("Google did not return a sign-in credential.");
        return;
      }
      const base = dialog.querySelector("#sync-api-base").value.trim().replace(/\/+$/, "") || config.apiBase;
      if (!base || !isValidApiBase(base)) {
        showErr("Enter a valid HTTPS Backend API URL before signing in.");
        return;
      }
      try {
        showErr("");
        const res = await fetchWithTimeout(
          buildUrl("/api/v1/auth/google", base),
          {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ credential: response.credential }),
          },
          SYNC_TIMEOUT_MS
        );
        const data = await res.json().catch(() => null);
        if (!res.ok || !data || !data.user) {
          showErr((data && data.error) || "Google Sign-In failed on server.");
          return;
        }
        googleUser = data.user;
        sessionToken = typeof data.sessionToken === "string" ? data.sessionToken : "";
        authFailed = false;
        config = { ...config, enabled: true, apiBase: base };
        dialog.querySelector("#sync-enabled").checked = true;
        saveConfig(config);
        renderGoogleSection();
        await fetchPushStatus(base);
        renderPushSection();
        showOk(`Signed in as ${googleUser.email || googleUser.name}. Syncing...`);
        for (const appKey of Object.keys(onRemoteHandlers)) {
          await pullAndReconcile(appKey, false);
        }
      } catch {
        showErr("Network error while verifying Google Sign-In.");
      }
    }

    async function mountGoogleButton(clientId) {
      const ok = await loadGoogleIdentityScript();
      if (!ok || !window.google || !window.google.accounts || !window.google.accounts.id) {
        googleNoteEl.textContent = "Google Identity script could not load (check network/ad-blocker).";
        return;
      }
      if (gisInitializedClientId !== clientId) {
        window.google.accounts.id.initialize({
          client_id: clientId,
          callback: handleGoogleCredential,
          auto_select: false,
          cancel_on_tap_outside: true,
        });
        gisInitializedClientId = clientId;
      }
      gisBtnContainer.innerHTML = "";
      const isDark = document.documentElement.dataset.theme === "dark";
      window.google.accounts.id.renderButton(gisBtnContainer, {
        theme: isDark ? "filled_black" : "outline",
        size: "large",
        shape: "pill",
        text: "signin_with",
        width: 248,
      });
    }

    async function refreshModalRemoteState() {
      const base = dialog.querySelector("#sync-api-base").value.trim().replace(/\/+$/, "") || config.apiBase;
      if (!base || !isValidApiBase(base)) {
        renderGoogleSection();
        renderPushSection();
        return;
      }
      await fetchPublicConfig(base);
      await fetchCurrentUser(base);
      await fetchPushStatus(base);
      renderGoogleSection();
      renderPushSection();
    }

    const indicator = document.getElementById("save-indicator");
    if (indicator) {
      indicator.title = "Click to configure cloud sync, Google Sign-In, reminders, or install app";
      indicator.setAttribute("role", "button");
      indicator.tabIndex = 0;
      const openModal = () => {
        document.getElementById("sync-enabled").checked = config.enabled;
        document.getElementById("sync-api-base").value = config.apiBase;
        document.getElementById("sync-access-key").value = config.accessKey;
        document.getElementById("btn-pwa-install").hidden = !deferredInstallPrompt;
        showErr("");
        showOk("");
        renderGoogleSection();
        renderPushSection();
        dialog.showModal();
        refreshModalRemoteState();
      };
      indicator.addEventListener("click", openModal);
      indicator.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openModal();
        }
      });
    }

    dialog.querySelector("#sync-api-base").addEventListener("change", () => {
      refreshModalRemoteState();
    });

    dialog.querySelector("#btn-google-signout").addEventListener("click", async () => {
      const base = dialog.querySelector("#sync-api-base").value.trim().replace(/\/+$/, "") || config.apiBase;
      try {
        if (base && isValidApiBase(base)) {
          await fetchWithTimeout(
            buildUrl("/api/v1/auth/logout", base),
            { method: "POST", credentials: "include" },
            WARMUP_TIMEOUT_MS
          );
        }
      } catch {
        // ignore logout network failure
      }
      googleUser = null;
      sessionToken = "";
      if (window.google && window.google.accounts && window.google.accounts.id) {
        window.google.accounts.id.disableAutoSelect();
      }
      renderGoogleSection();
      showOk("Signed out from Google session.");
    });

    dialog.querySelector("#btn-google-migrate").addEventListener("click", async () => {
      const base = dialog.querySelector("#sync-api-base").value.trim().replace(/\/+$/, "") || config.apiBase;
      const legacyKey = document.getElementById("sync-access-key").value.trim();
      if (!legacyKey) {
        showErr("Enter your Legacy Sync Access Key below first, then click Migrate.");
        return;
      }
      try {
        const res = await fetchWithTimeout(
          buildUrl("/api/v1/auth/migrate-legacy", base),
          {
            method: "POST",
            credentials: "include",
            headers: { ...buildHeaders(null, false), "X-Sync-Key": legacyKey },
            body: JSON.stringify({ legacyKey }),
          },
          SYNC_TIMEOUT_MS
        );
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          showErr((data && data.error) || "Migration failed — verify your legacy key.");
          return;
        }
        const migrated = Array.isArray(data.migrated) ? data.migrated : [];
        showOk(migrated.length
          ? `Migrated ${migrated.join(", ")} into your Google account (legacy rows preserved).`
          : "All keys already up to date in your Google account.");
        for (const appKey of Object.keys(onRemoteHandlers)) {
          await pullAndReconcile(appKey, false);
        }
      } catch {
        showErr("Network error while migrating legacy data.");
      }
    });

    async function savePushSubscription(base) {
      if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
        throw new Error("Push notifications are not supported in this browser.");
      }
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        throw new Error("Notification permission denied.");
      }
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicConfig.vapidPublicKey),
        });
      }
      const endpoint = sub.endpoint;
      const p256dh = bufferToBase64Url(sub.getKey("p256dh"));
      const auth = bufferToBase64Url(sub.getKey("auth"));
      const reminderHour = Number(pushHourSelect.value);
      const faceprepAlerts = pushFaceprepToggle.checked;

      const res = await fetchWithTimeout(
        buildUrl("/api/v1/push/subscribe", base),
        {
          method: "POST",
          credentials: "include",
          headers: buildHeaders(null, false),
          body: JSON.stringify({
            endpoint,
            p256dh,
            auth,
            reminderHour,
            faceprepAlerts,
            tz: "Asia/Kolkata",
          }),
        },
        SYNC_TIMEOUT_MS
      );
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error((data && data.error) || "Could not save push subscription (sign in or check sync key).");
      }
      await fetchPushStatus(base);
      renderPushSection();
    }

    pushEnabledToggle.addEventListener("change", async () => {
      const base = dialog.querySelector("#sync-api-base").value.trim().replace(/\/+$/, "") || config.apiBase;
      if (!base || !isValidApiBase(base)) {
        pushEnabledToggle.checked = false;
        showErr("Enter a valid HTTPS Backend API URL first.");
        return;
      }
      try {
        showErr("");
        if (pushEnabledToggle.checked) {
          await savePushSubscription(base);
          showOk("Push reminders enabled on this device!");
        } else {
          const reg = await navigator.serviceWorker.ready;
          const sub = await reg.pushManager.getSubscription();
          if (sub) {
            await fetchWithTimeout(
              buildUrl("/api/v1/push/subscribe", base),
              {
                method: "DELETE",
                credentials: "include",
                headers: buildHeaders(null, false),
                body: JSON.stringify({ endpoint: sub.endpoint }),
              },
              WARMUP_TIMEOUT_MS
            ).catch(() => {});
            await sub.unsubscribe().catch(() => {});
          }
          await fetchPushStatus(base);
          renderPushSection();
          showOk("Push reminders disabled on this device.");
        }
      } catch (err) {
        pushEnabledToggle.checked = pushStatus.subscribed;
        showErr(err && err.message ? err.message : "Failed to update push reminders.");
      }
    });

    const updatePrefsIfSubscribed = async () => {
      if (!pushStatus.subscribed || !publicConfig.webPushEnabled) return;
      const base = dialog.querySelector("#sync-api-base").value.trim().replace(/\/+$/, "") || config.apiBase;
      try {
        await savePushSubscription(base);
        showOk("Reminder preferences updated.");
      } catch (err) {
        showErr(err && err.message ? err.message : "Could not update reminder preferences.");
      }
    };
    pushHourSelect.addEventListener("change", updatePrefsIfSubscribed);
    pushFaceprepToggle.addEventListener("change", updatePrefsIfSubscribed);

    btnPushTest.addEventListener("click", async () => {
      const base = dialog.querySelector("#sync-api-base").value.trim().replace(/\/+$/, "") || config.apiBase;
      try {
        const res = await fetchWithTimeout(
          buildUrl("/api/v1/push/test", base),
          {
            method: "POST",
            credentials: "include",
            headers: buildHeaders(null, false),
          },
          SYNC_TIMEOUT_MS
        );
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          showErr((data && data.error) || "Test push failed.");
          return;
        }
        showOk(`Test notification sent (${data.sent || 0} delivered).`);
      } catch {
        showErr("Network error sending test push.");
      }
    });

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
        fetchPublicConfig();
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

  // Register Service Worker for offline PWA install + Web Push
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
