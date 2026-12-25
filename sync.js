/* GATE 2028 Hub — PWA Registration, Direct Google Drive Sync (drive.file) & Optional Render/Neon Sync */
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
    schedule: "gate_2028_schedule_v1",
    pyq: "gate_2028_pyq_v1",
  };
  const LEGACY_KEYS = ["planner", "tracker", "syllabus", "mocks"];
  // Keys stored exclusively in Google Drive (never sent to Render/Neon 256 KB API)
  const DRIVE_ONLY_KEYS = new Set(["schedule", "pyq"]);
  const SCHEDULE_PRIORITIES = new Set(["high", "normal", "low"]);
  const SCHEDULE_STATUSES = new Set(["planned", "done", "postponed", "skipped"]);
  const SCHEDULE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const SCHEDULE_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
  const SCHEDULE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
  const SCHEDULE_MAX_ITEMS = 500;

  const SYNC_TIMEOUT_MS = 25000;
  const WARMUP_TIMEOUT_MS = 10000;
  const COLD_START_HINT_MS = 3000;
  const MAX_RETRIES = 4;
  const BASE_BACKOFF_MS = 2000;
  const MAX_KEEPALIVE_BYTES = 60000;
  const GIS_SCRIPT_URL = "https://accounts.google.com/gsi/client";

  // Direct Google Drive Cloud Sync & Backup (drive.file scope — zero PC server, zero Render cold start)
  const GDRIVE_CONFIG_KEY = "gate_2028_gdrive_config_v1";
  const GDRIVE_PENDING_UPLOAD_KEY = "gate_2028_gdrive_pending_upload_v1";
  const PRE_RESTORE_META_KEY = "gate_2028_pre_restore_meta_v1";
  const GDRIVE_OAUTH_STATE_KEY = "gate_2028_gdrive_oauth_state_v1";
  const GDRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
  const GDRIVE_REFRESH_BUFFER_MS = 120000; // Silently refresh when < 2 min left
  let gdrivePendingReconcile = false;
  let gdriveRedirectError = "";
  let gdriveRedirectNotice = null; // { type: "linked" | "error", reason?: string }
  let gdrivePermanentLinked = false;
  let gdrivePermanentUpdatedAtMs = 0;
  let gdrivePermanentNeedsReconnect = false;
  let gdrivePermanentRefreshInFlight = null;

  function consumeGdrivePermanentReturnParam() {
    try {
      const url = new URL(window.location.href);
      const gdriveParam = url.searchParams.get("gdrive");
      if (!gdriveParam) return;
      const reasonParam = url.searchParams.get("reason") || "";
      url.searchParams.delete("gdrive");
      url.searchParams.delete("reason");
      const nextUrl = url.pathname + url.search + url.hash;
      try {
        history.replaceState(null, "", nextUrl);
      } catch {
        // ignore history API errors
      }
      if (gdriveParam === "linked") {
        gdriveRedirectNotice = { type: "linked" };
      } else if (gdriveParam === "error") {
        const safeReason = reasonParam.replace(/[^a-zA-Z0-9_ -]/g, "").slice(0, 64);
        gdriveRedirectNotice = { type: "error", reason: safeReason || "oauth_error" };
      }
    } catch {
      // ignore invalid location URL
    }
  }

  function makeRandomStateHex(bytesLen = 16) {
    const arr = new Uint8Array(bytesLen);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(arr);
    } else {
      for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function consumeGdriveRedirectToken() {
    const rawHash = window.location.hash || "";
    if (!rawHash || rawHash.length < 2) return;
    if (!rawHash.includes("access_token=") && !rawHash.includes("error=")) return;
    const params = new URLSearchParams(rawHash.slice(1));
    const returnedState = params.get("state") || "";
    let savedState = "";
    try {
      const raw = sessionStorage.getItem(GDRIVE_OAUTH_STATE_KEY);
      sessionStorage.removeItem(GDRIVE_OAUTH_STATE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.state === "string" && Date.now() - Number(parsed.createdAtMs || 0) < 15 * 60 * 1000) {
          savedState = parsed.state;
        }
      }
    } catch {
      // ignore storage errors
    }
    // Always scrub token fragment from address bar & history immediately
    try {
      history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch {
      window.location.hash = "";
    }
    if (!savedState || !returnedState || savedState !== returnedState) {
      return; // Ignore unsolicited or mismatched fragments (CSRF defense)
    }
    const err = params.get("error");
    if (err) {
      gdriveRedirectError = params.get("error_description") || `Google Drive sign-in error: ${err}`;
      return;
    }
    const token = params.get("access_token");
    if (!token) return;
    const expiresInSec = Number(params.get("expires_in")) || 3500;
    gdriveAccessToken = String(token);
    gdriveTokenExpiresAtMs = Date.now() + expiresInSec * 1000;
    gdrivePendingReconcile = true;
  }

  function startDriveRedirectOAuth(clientId) {
    if (!GDRIVE_CLIENT_ID_RE.test(clientId)) {
      throw new Error("Enter a valid Google OAuth Web Client ID ending in .apps.googleusercontent.com.");
    }
    const stateHex = makeRandomStateHex(16);
    try {
      sessionStorage.setItem(GDRIVE_OAUTH_STATE_KEY, JSON.stringify({ state: stateHex, createdAtMs: Date.now() }));
    } catch {
      throw new Error("Could not store OAuth state in sessionStorage.");
    }
    const redirectUri = `${window.location.origin}/`;
    const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "token");
    authUrl.searchParams.set("scope", GDRIVE_SCOPE);
    authUrl.searchParams.set("include_granted_scopes", "true");
    authUrl.searchParams.set("prompt", "select_account");
    authUrl.searchParams.set("state", stateHex);
    window.location.assign(authUrl.toString());
  }
  const GDRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
  const GDRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
  const GDRIVE_FOLDER_NAME = "GATE_2028_Hub";
  const GDRIVE_SNAPSHOTS_FOLDER_NAME = "snapshots";
  const GDRIVE_BACKUP_FILENAME = "gate_2028_hub_backup.json";
  const GDRIVE_CLIENT_ID_RE = /^[0-9a-zA-Z._-]+\.apps\.googleusercontent\.com$/;
  const GDRIVE_FILE_ID_RE = /^[a-zA-Z0-9._-]{4,128}$/;
  const GDRIVE_SNAPSHOT_NAME_RE = /^gate_2028_(\d{4}-\d{2}-\d{2})\.json$/;
  const GDRIVE_TIMEOUT_MS = 20000;
  const GDRIVE_DEBOUNCE_MS = 2500;
  const GDRIVE_MAX_DAILY_SNAPSHOTS = 14;
  const MAX_BACKUP_FILE_BYTES = 4 * 1024 * 1024;

  const BACKUP_FORMAT = "gate-2028-hub-backup-v1";
  const LAST_BACKUP_OK_KEY = "gate_2028_last_backup_ok_ms";
  const BACKUP_STALE_MS = 3 * 86400000;
  const APP_LABELS = {
    planner: "Roadmap",
    tracker: "Tracker",
    syllabus: "Syllabus",
    mocks: "Mocks",
    schedule: "Schedule",
    pyq: "PYQ Bank",
  };

  let pushTimers = {};
  let retryTimers = {};
  let pendingPayloads = {};
  let retryCounts = {};

  // Google Drive state — accessToken lives STRICTLY in memory, NEVER in localStorage/sessionStorage
  let gdriveAccessToken = "";
  let gdriveTokenExpiresAtMs = 0;
  let gdriveTokenClient = null;
  let gdriveTokenClientId = "";
  let gdriveTokenWaiter = null;
  let gdriveState = "disconnected"; // disconnected | connecting | connected | syncing | paused | conflict | error
  let gdriveStatusNote = "";
  let gdriveUploadTimer = null;
  let gdriveUploadInFlight = false;
  let gdrivePendingAutoUpload = false;
  let gdriveSnapshotsLoadedOnce = false;
  let gdriveConfig = loadGdriveConfig();

  function getGdrivePendingUpload() {
    try {
      return localStorage.getItem(GDRIVE_PENDING_UPLOAD_KEY) === "1";
    } catch {
      return false;
    }
  }

  function setGdrivePendingUpload(flag) {
    try {
      if (flag) localStorage.setItem(GDRIVE_PENDING_UPLOAD_KEY, "1");
      else localStorage.removeItem(GDRIVE_PENDING_UPLOAD_KEY);
    } catch {
      // ignore storage errors
    }
  }

  function loadPreRestoreSnapshotFromStorage() {
    try {
      const rawMeta = localStorage.getItem(PRE_RESTORE_META_KEY);
      if (!rawMeta) return null;
      const meta = JSON.parse(rawMeta);
      if (!meta || typeof meta !== "object" || !meta.keys || typeof meta.keys !== "object") return null;
      const snapshot = {};
      let hasAny = false;
      for (const [ak, storageKey] of Object.entries(KEY_MAP)) {
        const km = meta.keys[ak];
        if (!km || typeof km !== "object") continue;
        if (km.existed) {
          const raw = localStorage.getItem(`${storageKey}_pre_restore_bak`);
          if (typeof raw === "string") {
            snapshot[ak] = { existed: true, raw };
            hasAny = true;
          }
        } else {
          snapshot[ak] = { existed: false, raw: null };
          hasAny = true;
        }
      }
      return hasAny ? snapshot : null;
    } catch {
      return null;
    }
  }

  let lastPreRestoreBackup = loadPreRestoreSnapshotFromStorage();
  let pendingRestoreBundle = null;
  let activeConflict = null;
  let conflictQueue = [];
  let openConflictResolver = null;
  let refreshFreshnessUI = null;
  let refreshGdriveUI = null;
  let openSyncModalFn = null;
  let swUserApprovedReload = false;
  let swReloading = false;
  let swUpdateToastVisible = false;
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
    gdrivePermanentEnabled: false,
    gdriveCallbackUrl: "",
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

  function loadGdriveConfig() {
    const defaults = {
      clientId: "",
      autoSync: true,
      fileId: "",
      folderId: "",
      snapshotsFolderId: "",
      lastModifiedTime: "",
      lastSyncMs: 0,
      lastChecksum: "",
      lastSnapshotDate: "",
    };
    try {
      const raw = localStorage.getItem(GDRIVE_CONFIG_KEY);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return defaults;
      const clientId = typeof parsed.clientId === "string" ? parsed.clientId.trim() : "";
      const fileId = typeof parsed.fileId === "string" && GDRIVE_FILE_ID_RE.test(parsed.fileId) ? parsed.fileId : "";
      const folderId = typeof parsed.folderId === "string" && GDRIVE_FILE_ID_RE.test(parsed.folderId) ? parsed.folderId : "";
      const snapshotsFolderId = typeof parsed.snapshotsFolderId === "string" && GDRIVE_FILE_ID_RE.test(parsed.snapshotsFolderId) ? parsed.snapshotsFolderId : "";
      const lastModifiedTime = typeof parsed.lastModifiedTime === "string" ? parsed.lastModifiedTime.slice(0, 64) : "";
      const lastSyncMs = Number(parsed.lastSyncMs) || 0;
      const lastChecksum = typeof parsed.lastChecksum === "string" && /^[0-9a-f]{64}$/i.test(parsed.lastChecksum)
        ? parsed.lastChecksum.toLowerCase()
        : "";
      const lastSnapshotDate = typeof parsed.lastSnapshotDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.lastSnapshotDate)
        ? parsed.lastSnapshotDate
        : "";
      return {
        clientId: GDRIVE_CLIENT_ID_RE.test(clientId) ? clientId : "",
        autoSync: parsed.autoSync !== false,
        fileId,
        folderId,
        snapshotsFolderId,
        lastModifiedTime,
        lastSyncMs: Number.isFinite(lastSyncMs) && lastSyncMs > 0 ? Math.floor(lastSyncMs) : 0,
        lastChecksum,
        lastSnapshotDate,
      };
    } catch {
      return defaults;
    }
  }

  function saveGdriveConfig() {
    try {
      // Strictly persist only non-secret metadata — NEVER accessToken
      const clean = {
        clientId: GDRIVE_CLIENT_ID_RE.test(gdriveConfig.clientId) ? gdriveConfig.clientId : "",
        autoSync: Boolean(gdriveConfig.autoSync),
        fileId: gdriveConfig.fileId && GDRIVE_FILE_ID_RE.test(gdriveConfig.fileId) ? gdriveConfig.fileId : "",
        folderId: gdriveConfig.folderId && GDRIVE_FILE_ID_RE.test(gdriveConfig.folderId) ? gdriveConfig.folderId : "",
        snapshotsFolderId: gdriveConfig.snapshotsFolderId && GDRIVE_FILE_ID_RE.test(gdriveConfig.snapshotsFolderId)
          ? gdriveConfig.snapshotsFolderId
          : "",
        lastModifiedTime: typeof gdriveConfig.lastModifiedTime === "string" ? gdriveConfig.lastModifiedTime.slice(0, 64) : "",
        lastSyncMs: Number.isFinite(Number(gdriveConfig.lastSyncMs)) ? Math.floor(Number(gdriveConfig.lastSyncMs)) : 0,
        lastChecksum: typeof gdriveConfig.lastChecksum === "string" ? gdriveConfig.lastChecksum : "",
        lastSnapshotDate: typeof gdriveConfig.lastSnapshotDate === "string" ? gdriveConfig.lastSnapshotDate : "",
      };
      localStorage.setItem(GDRIVE_CONFIG_KEY, JSON.stringify(clean));
    } catch {
      // ignore storage errors
    }
  }

  function gdriveHasLiveToken() {
    return Boolean(gdriveAccessToken && Date.now() < gdriveTokenExpiresAtMs - 15000);
  }

  function gdriveTokenExpiringSoon() {
    return !gdriveAccessToken || Date.now() >= gdriveTokenExpiresAtMs - GDRIVE_REFRESH_BUFFER_MS;
  }

  function hasRenderAuth() {
    return Boolean(config.apiBase && isValidApiBase(config.apiBase) && (googleUser || sessionToken || config.accessKey));
  }

  function canUsePermanentGdrive() {
    return Boolean(publicConfig.gdrivePermanentEnabled && gdrivePermanentLinked && hasRenderAuth());
  }

  async function refreshPermanentGdriveToken() {
    if (!publicConfig.gdrivePermanentEnabled || !hasRenderAuth()) {
      return { ok: false, unconfigured: true };
    }
    if (gdrivePermanentRefreshInFlight) {
      return gdrivePermanentRefreshInFlight;
    }
    gdrivePermanentRefreshInFlight = (async () => {
      try {
        const res = await fetchWithTimeout(
          buildUrl("/api/v1/gdrive/access-token", config.apiBase),
          {
            method: "GET",
            credentials: "include",
            headers: buildHeaders(null, false),
            cache: "no-store",
          },
          WARMUP_TIMEOUT_MS
        );
        if (res.status === 401 || res.status === 403) {
          return { ok: false, unauthorized: true };
        }
        if (res.status === 503) {
          return { ok: false, unconfigured: true };
        }
        if (!res.ok) {
          return { ok: false, transient: true };
        }
        const data = await res.json().catch(() => null);
        if (data && data.ok && typeof data.accessToken === "string" && data.accessToken.trim()) {
          const expiresInSec = Math.max(60, Number(data.expiresIn) || 3500);
          // Token lives strictly in memory — never written to localStorage/sessionStorage
          gdriveAccessToken = data.accessToken.trim();
          gdriveTokenExpiresAtMs = Date.now() + expiresInSec * 1000;
          gdrivePermanentLinked = true;
          gdrivePermanentNeedsReconnect = false;
          if (gdriveState === "disconnected" || gdriveState === "paused") {
            gdriveState = "connected";
            gdriveStatusNote = "Linked forever · auto-refresh active";
            setStatus("Drive synced", "ok");
          }
          if (typeof refreshGdriveUI === "function") refreshGdriveUI();
          return { ok: true, accessToken: gdriveAccessToken };
        }
        if (data && data.needsReconnect) {
          gdrivePermanentLinked = false;
          gdrivePermanentNeedsReconnect = true;
          gdriveMarkPaused("Permanent Drive link expired — click Enable Permanent Sync to relink", getGdrivePendingUpload());
          return { ok: false, needsReconnect: true };
        }
        gdrivePermanentLinked = false;
        gdrivePermanentNeedsReconnect = false;
        if (typeof refreshGdriveUI === "function") refreshGdriveUI();
        return { ok: false, linked: false };
      } catch {
        return { ok: false, transient: true };
      } finally {
        gdrivePermanentRefreshInFlight = null;
      }
    })();
    return gdrivePermanentRefreshInFlight;
  }

  async function fetchPermanentGdriveStatus(overrideBase) {
    const base = typeof overrideBase === "string" ? overrideBase.trim().replace(/\/+$/, "") : config.apiBase;
    if (!publicConfig.gdrivePermanentEnabled || !base || !isValidApiBase(base) || !(googleUser || sessionToken || config.accessKey)) {
      return { linked: false, updatedAtMs: 0 };
    }
    try {
      const res = await fetchWithTimeout(
        buildUrl("/api/v1/gdrive/status", base),
        {
          method: "GET",
          credentials: "include",
          headers: buildHeaders(null, false),
          cache: "no-store",
        },
        WARMUP_TIMEOUT_MS
      );
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data && data.ok) {
          gdrivePermanentLinked = Boolean(data.linked);
          gdrivePermanentUpdatedAtMs = Number(data.updatedAtMs) || 0;
          if (gdrivePermanentLinked) gdrivePermanentNeedsReconnect = false;
          return { linked: gdrivePermanentLinked, updatedAtMs: gdrivePermanentUpdatedAtMs };
        }
      }
    } catch {
      // ignore silently
    }
    return { linked: gdrivePermanentLinked, updatedAtMs: gdrivePermanentUpdatedAtMs };
  }

  async function ensureFreshDriveToken() {
    if (gdriveHasLiveToken() && !gdriveTokenExpiringSoon()) {
      return true;
    }
    if (canUsePermanentGdrive()) {
      const res = await refreshPermanentGdriveToken();
      if (res.ok) return true;
    }
    return gdriveHasLiveToken();
  }

  function gdriveMarkPaused(note = "Drive paused — reconnect (1 click)", preservePending = false) {
    const hadPending = Boolean(preservePending || gdriveUploadTimer || gdriveUploadInFlight || gdrivePendingAutoUpload || getGdrivePendingUpload());
    if (hadPending) {
      setGdrivePendingUpload(true);
    }
    gdriveAccessToken = "";
    gdriveTokenExpiresAtMs = 0;
    clearTimeout(gdriveUploadTimer);
    gdriveUploadTimer = null;
    gdrivePendingAutoUpload = false;
    gdriveState = "paused";
    gdriveStatusNote = hadPending
      ? `${note} (unsynced edits queued)`
      : note;
    setStatus("Drive paused", "warn");
    if (typeof refreshGdriveUI === "function") refreshGdriveUI();
  }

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
    if (swUpdateToastVisible) return;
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

  function showUpdateToast(waitingWorker) {
    if (!waitingWorker || swUpdateToastVisible) return;
    const toast = document.getElementById("toast");
    if (!toast) return;
    swUpdateToastVisible = true;
    toast.textContent = "";
    toast.classList.add("has-action");

    const msg = document.createElement("span");
    msg.textContent = "New version available — timer keeps running safely";
    const reloadBtn = document.createElement("button");
    reloadBtn.type = "button";
    reloadBtn.className = "toast-action-btn";
    reloadBtn.id = "btn-sw-reload";
    reloadBtn.textContent = "Reload";
    reloadBtn.addEventListener("click", () => {
      swUserApprovedReload = true;
      reloadBtn.disabled = true;
      reloadBtn.textContent = "Updating...";
      try {
        waitingWorker.postMessage({ type: "SKIP_WAITING" });
      } catch {
        swUpdateToastVisible = false;
        toast.hidden = true;
      }
    });

    const laterBtn = document.createElement("button");
    laterBtn.type = "button";
    laterBtn.className = "toast-action-btn";
    laterBtn.id = "btn-sw-later";
    laterBtn.textContent = "Later";
    laterBtn.addEventListener("click", () => {
      swUpdateToastVisible = false;
      toast.hidden = true;
      toast.classList.remove("has-action");
    });

    toast.appendChild(msg);
    toast.appendChild(reloadBtn);
    toast.appendChild(laterBtn);
    toast.hidden = false;
  }

  function formatBytes(n) {
    const num = Number(n) || 0;
    if (num < 1024) return `${num} B`;
    return `${(num / 1024).toFixed(1)} KB`;
  }

  function formatDateTimeShort(val) {
    if (!val) return "No timestamp";
    const d = typeof val === "number" ? new Date(val) : new Date(val);
    if (Number.isNaN(d.getTime()) || d.getTime() <= 0) return "No timestamp";
    return d.toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function getLocalDateKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function getLastBackupOkMs() {
    try {
      const n = Number(localStorage.getItem(LAST_BACKUP_OK_KEY) || 0);
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  function recordBackupSuccess(tsMs = Date.now()) {
    try {
      const n = Number(tsMs);
      if (Number.isFinite(n) && n > 0) {
        localStorage.setItem(LAST_BACKUP_OK_KEY, String(Math.floor(n)));
      }
    } catch {
      // ignore quota errors
    }
    if (typeof refreshFreshnessUI === "function") {
      refreshFreshnessUI();
    }
  }

  function hasAnyUserStudyData() {
    try {
      const pRaw = localStorage.getItem(KEY_MAP.planner);
      if (pRaw) {
        const p = JSON.parse(pRaw);
        if (p && typeof p === "object") {
          if (Array.isArray(p.months) && p.months.some((m) => m && Array.isArray(m.slots) && m.slots.some(Boolean))) return true;
          if (Array.isArray(p.subjects) && p.subjects.some((s) => s && s.done)) return true;
          if (p.assignments && typeof p.assignments === "object" && Object.keys(p.assignments).length > 0) return true;
        }
      }
      const tRaw = localStorage.getItem(KEY_MAP.tracker);
      if (tRaw) {
        const t = JSON.parse(tRaw);
        if (t && typeof t === "object") {
          if (t.logs && typeof t.logs === "object" && Object.keys(t.logs).length > 0) return true;
          if (t.days && typeof t.days === "object" && Object.keys(t.days).length > 0) return true;
        }
      }
      const sRaw = localStorage.getItem(KEY_MAP.syllabus);
      if (sRaw) {
        const s = JSON.parse(sRaw);
        if (s && Array.isArray(s.subjects)) {
          for (const sub of s.subjects) {
            if (!sub || !Array.isArray(sub.chapters)) continue;
            if (sub.chapters.some((c) => c && (c.lec || c.notes || c.pyq || (Array.isArray(c.formulaNotes) && c.formulaNotes.length > 0)))) {
              return true;
            }
          }
        }
      }
      const mRaw = localStorage.getItem(KEY_MAP.mocks);
      if (mRaw) {
        const m = JSON.parse(mRaw);
        if (m && Array.isArray(m.mocks) && m.mocks.length > 0) return true;
      }
      const schRaw = localStorage.getItem(KEY_MAP.schedule);
      if (schRaw) {
        const sch = JSON.parse(schRaw);
        if (sch && Array.isArray(sch.items) && sch.items.some((it) => it && !it.deleted)) return true;
      }
      const pyqRaw = localStorage.getItem(KEY_MAP.pyq);
      if (pyqRaw) {
        const pyq = JSON.parse(pyqRaw);
        if (pyq && ((Array.isArray(pyq.sheets) && pyq.sheets.some((s) => s && !s.deleted)) || (pyq.questionStats && typeof pyq.questionStats === "object" && Object.keys(pyq.questionStats).length > 0))) return true;
      }
    } catch {
      // ignore parse errors
    }
    return false;
  }

  function getBackupFreshnessState() {
    if (!hasAnyUserStudyData()) return { stale: false, label: "", title: "" };
    const lastMs = getLastBackupOkMs();
    if (!lastMs) return { stale: false, label: "", title: "" };
    const now = new Date();
    const lastDate = new Date(lastMs);
    if (lastDate.toDateString() === now.toDateString()) {
      return { stale: false, label: "", title: "" };
    }
    const ageMs = now.getTime() - lastMs;
    if (ageMs <= BACKUP_STALE_MS) {
      return { stale: false, label: "", title: "" };
    }
    const days = Math.floor(ageMs / 86400000);
    return {
      stale: true,
      label: `Backup ${days}d ago`,
      title: `Last verified backup was ${days} days ago (${formatDateTimeShort(lastMs)}). Back up to Google Drive or download JSON.`,
    };
  }

  function downloadJsonFile(filename, dataObj) {
    const blob = new Blob([JSON.stringify(dataObj, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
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

  function hasForbiddenKeyRecursive(value, depth = 0) {
    if (depth > 64) return true;
    if (!value || typeof value !== "object") return false;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (hasForbiddenKeyRecursive(item, depth + 1)) return true;
      }
      return false;
    }
    for (const k of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(k)) return true;
      if (hasForbiddenKeyRecursive(value[k], depth + 1)) return true;
    }
    return false;
  }

  function sanitizeDeep(value, stats = { stripped: 0 }, depth = 0) {
    if (depth > 64) return null;
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeDeep(item, stats, depth + 1));
    }
    const clean = {};
    for (const k of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(k)) {
        stats.stripped += 1;
        continue;
      }
      clean[k] = sanitizeDeep(value[k], stats, depth + 1);
    }
    return clean;
  }

  function parseSafeJson(rawText) {
    const rawParsed = JSON.parse(rawText);
    const stats = { stripped: 0 };
    const value = sanitizeDeep(rawParsed, stats, 0);
    return { value, strippedKeys: stats.stripped };
  }

  function canonicalJsonString(value) {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map((v) => canonicalJsonString(v)).join(",")}]`;
    const keys = Object.keys(value).filter((k) => !FORBIDDEN_KEYS.has(k)).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonString(value[k])}`).join(",")}}`;
  }

  async function sha256Hex(text) {
    try {
      if (!window.crypto || !window.crypto.subtle) return "";
      const bytes = new TextEncoder().encode(text);
      const buf = await window.crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
    } catch {
      return "";
    }
  }

  function collectLocalBundleData() {
    const data = {};
    for (const [appKey, storageKey] of Object.entries(KEY_MAP)) {
      try {
        const raw = localStorage.getItem(storageKey);
        if (!raw) continue;
        const { value } = parseSafeJson(raw);
        if (value && typeof value === "object" && !Array.isArray(value)) {
          data[appKey] = value;
        }
      } catch {
        // skip unreadable entry
      }
    }
    return data;
  }

  async function buildVerifiedBundleObject(source = "gate-2028-hub-web") {
    const data = collectLocalBundleData();
    const canonical = canonicalJsonString(data);
    const sha256 = await sha256Hex(canonical);
    const timestamps = {};
    for (const ak of Object.keys(KEY_MAP)) {
      const ts = getLocalTs(ak);
      if (ts > 0) timestamps[ak] = ts;
    }
    const nowMs = Date.now();
    return {
      format: BACKUP_FORMAT,
      schemaVersion: 1,
      source,
      exportedAtMs: nowMs,
      exportedAt: new Date(nowMs).toISOString(),
      timestamps,
      sha256,
      appVersions: { ...syncVersions },
      data,
    };
  }

  function sanitizeScheduleText(raw, maxLen) {
    if (typeof raw !== "string") return "";
    let s = raw
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]*>/g, "")
      .replace(/[<>]/g, "")
      .replace(/javascript\s*:/gi, "")
      .replace(/\bon[a-z]+\s*=/gi, "")
      .trim();
    return s.slice(0, maxLen);
  }

  function hasOwnForbiddenKey(obj) {
    if (!obj || typeof obj !== "object") return false;
    for (const k of Object.keys(obj)) {
      if (FORBIDDEN_KEYS.has(k)) return true;
    }
    return false;
  }

  function sanitizeScheduleItem(raw, idx = 0) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (hasOwnForbiddenKey(raw)) return null;
    const rawId = typeof raw.id === "string" ? raw.id.trim() : "";
    const id = rawId && !FORBIDDEN_KEYS.has(rawId) && SCHEDULE_ID_RE.test(rawId)
      ? rawId
      : `sch-${Date.now()}-${idx}`;
    const date = typeof raw.date === "string" && SCHEDULE_DATE_RE.test(raw.date.trim())
      ? raw.date.trim()
      : getLocalDateKey();
    const startTime = typeof raw.startTime === "string" && SCHEDULE_TIME_RE.test(raw.startTime.trim())
      ? raw.startTime.trim()
      : "18:00";
    const durNum = Number(raw.durationMin);
    const durationMin = Number.isFinite(durNum) ? Math.max(5, Math.min(480, Math.round(durNum))) : 50;
    const subject = sanitizeScheduleText(raw.subject, 64) || "General / Revision";
    const chapter = sanitizeScheduleText(raw.chapter, 120);
    const rawChId = typeof raw.chapterId === "string" ? raw.chapterId.trim() : "";
    const chapterId = rawChId && !FORBIDDEN_KEYS.has(rawChId) && SCHEDULE_ID_RE.test(rawChId) ? rawChId : "";
    const intent = sanitizeScheduleText(raw.intent, 90);
    const priority = SCHEDULE_PRIORITIES.has(raw.priority) ? raw.priority : "normal";
    const status = SCHEDULE_STATUSES.has(raw.status) ? raw.status : "planned";
    const notebookMode = Boolean(raw.notebookMode);
    const notes = sanitizeScheduleText(raw.notes, 400);
    const updNum = Number(raw.updatedAtMs);
    const updatedAtMs = Number.isFinite(updNum) && updNum >= 0 ? Math.floor(updNum) : 0;
    const deleted = Boolean(raw.deleted);
    return {
      id,
      date,
      startTime,
      durationMin,
      subject,
      chapter,
      chapterId,
      intent,
      priority,
      status,
      notebookMode,
      notes,
      updatedAtMs,
      deleted,
    };
  }

  function sanitizeSchedulePrefs(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || hasOwnForbiddenKey(raw)) return null;
    const quietStart = typeof raw.quietStart === "string" && SCHEDULE_TIME_RE.test(raw.quietStart.trim())
      ? raw.quietStart.trim()
      : "23:00";
    const quietEnd = typeof raw.quietEnd === "string" && SCHEDULE_TIME_RE.test(raw.quietEnd.trim())
      ? raw.quietEnd.trim()
      : "07:00";
    const dailyDigestTime = typeof raw.dailyDigestTime === "string" && SCHEDULE_TIME_RE.test(raw.dailyDigestTime.trim())
      ? raw.dailyDigestTime.trim()
      : "08:30";
    const preAlert = Number(raw.faceprepPreAlertMin);
    const updNum = Number(raw.updatedAtMs);
    return {
      quietStart,
      quietEnd,
      faceprepEnabled: raw.faceprepEnabled !== false,
      faceprepPreAlertMin: Number.isFinite(preAlert) ? Math.max(0, Math.min(180, Math.round(preAlert))) : 30,
      remind60: raw.remind60 !== false,
      remind30: raw.remind30 !== false,
      remind10: raw.remind10 !== false,
      missedCheckin15: raw.missedCheckin15 !== false,
      dailyDigestEnabled: raw.dailyDigestEnabled !== false,
      dailyDigestTime,
      updatedAtMs: Number.isFinite(updNum) && updNum >= 0 ? Math.floor(updNum) : 0,
    };
  }

  function sanitizeScheduleState(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { version: 1, updatedAtMs: 0, items: [] };
    }
    const rawItemsIn = Array.isArray(raw.items) ? raw.items : [];
    const byId = new Map();
    let maxItemTs = 0;
    for (let i = 0; i < rawItemsIn.length && i < SCHEDULE_MAX_ITEMS * 2; i++) {
      const candidate = rawItemsIn[i];
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate) || hasOwnForbiddenKey(candidate)) {
        continue;
      }
      const item = sanitizeScheduleItem(sanitizeDeep(candidate), i);
      if (!item) continue;
      if (item.updatedAtMs > maxItemTs) maxItemTs = item.updatedAtMs;
      const existing = byId.get(item.id);
      if (!existing || item.updatedAtMs > existing.updatedAtMs || (item.updatedAtMs === existing.updatedAtMs && item.deleted && !existing.deleted)) {
        byId.set(item.id, item);
      }
    }
    const items = Array.from(byId.values())
      .sort((a, b) => {
        if (a.deleted !== b.deleted) return a.deleted ? 1 : -1;
        return `${a.date}T${a.startTime}`.localeCompare(`${b.date}T${b.startTime}`) || b.updatedAtMs - a.updatedAtMs;
      })
      .slice(0, SCHEDULE_MAX_ITEMS);
    const rootTs = Number(raw.updatedAtMs);
    const updatedAtMs = Math.max(Number.isFinite(rootTs) && rootTs > 0 ? Math.floor(rootTs) : 0, maxItemTs);
    const out = { version: 1, updatedAtMs, items };
    const cleanPrefs = raw.prefs && typeof raw.prefs === "object" && !Array.isArray(raw.prefs) && !hasOwnForbiddenKey(raw.prefs)
      ? sanitizeSchedulePrefs(sanitizeDeep(raw.prefs))
      : null;
    if (cleanPrefs) out.prefs = cleanPrefs;
    return out;
  }

  function mergeScheduleStates(localRaw, remoteRaw) {
    const local = sanitizeScheduleState(localRaw);
    const remote = sanitizeScheduleState(remoteRaw);
    const mergedMap = new Map();

    for (const item of local.items) {
      mergedMap.set(item.id, item);
    }
    for (const item of remote.items) {
      const prev = mergedMap.get(item.id);
      if (!prev) {
        mergedMap.set(item.id, item);
      } else if (item.updatedAtMs > prev.updatedAtMs) {
        mergedMap.set(item.id, item);
      } else if (item.updatedAtMs === prev.updatedAtMs && item.deleted && !prev.deleted) {
        // Tombstone wins exact-millisecond tie so deleted sessions don't resurrect
        mergedMap.set(item.id, item);
      }
    }

    const items = Array.from(mergedMap.values())
      .sort((a, b) => {
        if (a.deleted !== b.deleted) return a.deleted ? 1 : -1;
        return `${a.date}T${a.startTime}`.localeCompare(`${b.date}T${b.startTime}`) || b.updatedAtMs - a.updatedAtMs;
      })
      .slice(0, SCHEDULE_MAX_ITEMS);

    let maxTs = Math.max(local.updatedAtMs, remote.updatedAtMs);
    for (const it of items) {
      if (it.updatedAtMs > maxTs) maxTs = it.updatedAtMs;
    }

    const merged = { version: 1, updatedAtMs: maxTs, items };
    if (local.prefs && remote.prefs) {
      const lTs = local.prefs.updatedAtMs || local.updatedAtMs;
      const rTs = remote.prefs.updatedAtMs || remote.updatedAtMs;
      merged.prefs = rTs > lTs ? remote.prefs : local.prefs;
    } else if (remote.prefs) {
      merged.prefs = remote.prefs;
    } else if (local.prefs) {
      merged.prefs = local.prefs;
    }
    return merged;
  }

  function readLocalScheduleState() {
    try {
      const raw = localStorage.getItem(KEY_MAP.schedule);
      if (!raw) return { version: 1, updatedAtMs: 0, items: [] };
      const { value } = parseSafeJson(raw);
      return sanitizeScheduleState(value);
    } catch {
      return { version: 1, updatedAtMs: 0, items: [] };
    }
  }

  function getUpcomingScheduleItems(limit = 5) {
    const state = readLocalScheduleState();
    const today = getLocalDateKey();
    return state.items
      .filter((it) => !it.deleted && (it.status === "planned" || it.status === "postponed") && it.date >= today)
      .sort((a, b) => `${a.date}T${a.startTime}`.localeCompare(`${b.date}T${b.startTime}`))
      .slice(0, Math.max(1, Math.min(50, limit)));
  }

  function sanitizePyqStateSync(raw) {
    if (window.GatePyqStore && typeof window.GatePyqStore.sanitizePyqState === "function") {
      return window.GatePyqStore.sanitizePyqState(raw);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { version: 1, updatedAtMs: 0, sheets: [], questionStats: {}, attempts: [] };
    }
    const clean = sanitizeDeep(raw);
    return {
      version: 1,
      updatedAtMs: Math.max(0, Math.floor(Number(clean.updatedAtMs) || 0)),
      sheets: Array.isArray(clean.sheets) ? clean.sheets.slice(0, 150) : [],
      questionStats: clean.questionStats && typeof clean.questionStats === "object" && !Array.isArray(clean.questionStats) ? clean.questionStats : {},
      attempts: Array.isArray(clean.attempts) ? clean.attempts.slice(0, 300) : [],
    };
  }

  function mergePyqStatesSync(localRaw, remoteRaw) {
    if (window.GatePyqStore && typeof window.GatePyqStore.mergePyqStates === "function") {
      return window.GatePyqStore.mergePyqStates(localRaw, remoteRaw);
    }
    const local = sanitizePyqStateSync(localRaw);
    const remote = sanitizePyqStateSync(remoteRaw);
    const sMap = new Map();
    for (const s of local.sheets) if (s && s.id) sMap.set(s.id, s);
    for (const s of remote.sheets) {
      if (!s || !s.id) continue;
      const p = sMap.get(s.id);
      if (!p || (s.updatedAtMs || 0) > (p.updatedAtMs || 0) || ((s.updatedAtMs || 0) === (p.updatedAtMs || 0) && s.deleted && !p.deleted)) sMap.set(s.id, s);
    }
    const qKeys = new Set([...Object.keys(local.questionStats), ...Object.keys(remote.questionStats)]);
    const questionStats = {};
    for (const k of qKeys) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      const ls = local.questionStats[k];
      const rs = remote.questionStats[k];
      if (!ls) questionStats[k] = rs;
      else if (!rs) questionStats[k] = ls;
      else if ((rs.updatedAtMs || 0) > (ls.updatedAtMs || 0)) questionStats[k] = rs;
      else if ((ls.updatedAtMs || 0) > (rs.updatedAtMs || 0)) questionStats[k] = ls;
      else questionStats[k] = (rs.deleted && !ls.deleted) ? rs : ls;
    }
    const aMap = new Map();
    for (const a of local.attempts) if (a && a.id) aMap.set(a.id, a);
    for (const a of remote.attempts) {
      if (!a || !a.id) continue;
      const p = aMap.get(a.id);
      if (!p || (a.updatedAtMs || 0) > (p.updatedAtMs || 0) || ((a.updatedAtMs || 0) === (p.updatedAtMs || 0) && a.deleted && !p.deleted)) aMap.set(a.id, a);
    }
    const sheets = Array.from(sMap.values()).slice(0, 150);
    const attempts = Array.from(aMap.values()).slice(0, 300);
    let maxTs = Math.max(local.updatedAtMs || 0, remote.updatedAtMs || 0);
    for (const s of sheets) if ((s.updatedAtMs || 0) > maxTs) maxTs = s.updatedAtMs;
    for (const st of Object.values(questionStats)) if (st && (st.updatedAtMs || 0) > maxTs) maxTs = st.updatedAtMs;
    for (const a of attempts) if ((a.updatedAtMs || 0) > maxTs) maxTs = a.updatedAtMs;
    return { version: 1, updatedAtMs: maxTs, sheets, questionStats, attempts };
  }

  function summarizeAppKey(appKey, obj) {
    if (!obj || typeof obj !== "object") return "0 items";
    if (appKey === "planner") {
      if (Array.isArray(obj.months)) {
        const filled = obj.months.filter((m) => m && Array.isArray(m.slots) && m.slots.some(Boolean)).length;
        const done = Array.isArray(obj.subjects) ? obj.subjects.filter((s) => s && s.done).length : 0;
        return `${filled}/${obj.months.length} months filled · ${done} done`;
      }
      const months = obj.assignments && typeof obj.assignments === "object" ? Object.keys(obj.assignments).length : 0;
      const done = Array.isArray(obj.completed) ? obj.completed.length : 0;
      return `${months} months · ${done} done`;
    }
    if (appKey === "tracker") {
      if (obj.logs && typeof obj.logs === "object" && !Array.isArray(obj.logs)) {
        let studyDays = 0;
        let totalHrs = 0;
        for (const entry of Object.values(obj.logs)) {
          if (!entry || typeof entry !== "object") continue;
          const sessHrs = Array.isArray(entry.sessions)
            ? entry.sessions.reduce((a, s) => a + (Number(s && s.hours) || 0), 0)
            : 0;
          const manHrs = Number(entry.manualHours) || 0;
          if (sessHrs > 0 || manHrs > 0 || entry.exempt) studyDays++;
          totalHrs += sessHrs + manHrs;
        }
        return `${studyDays} study days · ${totalHrs.toFixed(1).replace(/\.0$/, "")}h logged`;
      }
      const days = obj.days && typeof obj.days === "object" ? Object.keys(obj.days).length : 0;
      const logs = Array.isArray(obj.logs) ? obj.logs.length : 0;
      const backlog = Array.isArray(obj.backlog) ? obj.backlog.length : 0;
      return `${days} days · ${logs} logs · ${backlog} backlog`;
    }
    if (appKey === "syllabus") {
      if (Array.isArray(obj.subjects)) {
        let chTotal = 0;
        let chDone = 0;
        let chStarted = 0;
        for (const sub of obj.subjects) {
          if (!sub || !Array.isArray(sub.chapters)) continue;
          chTotal += sub.chapters.length;
          for (const ch of sub.chapters) {
            if (!ch || typeof ch !== "object") continue;
            if (ch.lec && ch.notes && ch.pyq) chDone++;
            if (ch.lec || ch.notes || ch.pyq) chStarted++;
          }
        }
        return `${obj.subjects.length} subjects · ${chDone}/${chTotal} done (${chStarted} started)`;
      }
      const subsObj = obj.subjects && typeof obj.subjects === "object" ? obj.subjects : obj;
      const subCount = Object.keys(subsObj).length;
      let chCount = 0;
      for (const v of Object.values(subsObj)) {
        if (Array.isArray(v)) chCount += v.length;
        else if (v && typeof v === "object" && Array.isArray(v.chapters)) chCount += v.chapters.length;
      }
      return `${subCount} subjects · ${chCount} chapters`;
    }
    if (appKey === "mocks") {
      const list = Array.isArray(obj.mocks) ? obj.mocks : (Array.isArray(obj.entries) ? obj.entries : []);
      if (list.length > 0) {
        const best = Math.max(...list.map((m) => Number(m && m.score) || 0));
        return `${list.length} mock tests · best ${best.toFixed(1)}`;
      }
      return "0 mock tests";
    }
    if (appKey === "schedule") {
      const rawItems = Array.isArray(obj.items) ? obj.items : [];
      const active = rawItems.filter((it) => it && typeof it === "object" && !it.deleted);
      const done = active.filter((it) => it.status === "done").length;
      const planned = active.filter((it) => it.status === "planned" || it.status === "postponed").length;
      return `${planned} scheduled · ${done} done`;
    }
    if (appKey === "pyq") {
      const activeSheets = Array.isArray(obj.sheets) ? obj.sheets.filter((s) => s && !s.deleted) : [];
      const totalQs = activeSheets.reduce((a, s) => a + (Array.isArray(s.questions) ? s.questions.length : 0), 0);
      const attempted = obj.questionStats && typeof obj.questionStats === "object"
        ? Object.values(obj.questionStats).filter((st) => st && !st.deleted && (Number(st.attempts) || 0) > 0).length
        : 0;
      return `${activeSheets.length} sheet${activeSheets.length === 1 ? "" : "s"} · ${totalQs} Qs · ${attempted} done`;
    }
    return "object";
  }

  function summarizeBundleInline(dataMap) {
    const parts = [];
    for (const ak of Object.keys(KEY_MAP)) {
      if (dataMap && dataMap[ak] && typeof dataMap[ak] === "object") {
        parts.push(`${APP_LABELS[ak]}: ${summarizeAppKey(ak, dataMap[ak])}`);
      }
    }
    return parts.length ? parts.join(" · ") : "Empty";
  }

  function extractCleanBundleData(parsedObj) {
    const inner = (parsedObj && parsedObj.data && typeof parsedObj.data === "object" && !Array.isArray(parsedObj.data))
      ? parsedObj.data
      : parsedObj;
    const cleanData = {};
    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      for (const ak of Object.keys(KEY_MAP)) {
        if (inner[ak] && typeof inner[ak] === "object" && !Array.isArray(inner[ak])) {
          cleanData[ak] = inner[ak];
        }
      }
    }
    return cleanData;
  }

  function savePreRestoreSnapshot() {
    const snapshot = {};
    const metaKeys = {};
    for (const [ak, storageKey] of Object.entries(KEY_MAP)) {
      const prev = localStorage.getItem(storageKey);
      snapshot[ak] = prev !== null ? { existed: true, raw: prev } : { existed: false, raw: null };
      metaKeys[ak] = { existed: prev !== null };
      try {
        if (prev !== null) {
          localStorage.setItem(`${storageKey}_pre_restore_bak`, prev);
        } else {
          localStorage.removeItem(`${storageKey}_pre_restore_bak`);
        }
      } catch {}
    }
    try {
      localStorage.setItem(PRE_RESTORE_META_KEY, JSON.stringify({ savedAtMs: Date.now(), keys: metaKeys }));
    } catch {}
    lastPreRestoreBackup = snapshot;
  }

  function saveConflictBackupsAllKeys() {
    for (const storageKey of Object.values(KEY_MAP)) {
      try {
        const prev = localStorage.getItem(storageKey);
        if (prev !== null) {
          localStorage.setItem(`${storageKey}_conflict_bak`, prev);
        }
      } catch {
        // ignore quota errors
      }
    }
  }

  function applyBundleDataToLocal(cleanData, timestampsMap = null) {
    savePreRestoreSnapshot();
    const appliedKeys = [];
    const nowMs = Date.now();
    for (const [ak, obj] of Object.entries(cleanData)) {
      if (!KEY_MAP[ak] || !obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      const sanitized = ak === "schedule"
        ? sanitizeScheduleState(obj)
        : ak === "pyq"
          ? sanitizePyqStateSync(obj)
          : sanitizeDeep(obj);
      const ser = JSON.stringify(sanitized);
      localStorage.setItem(KEY_MAP[ak], ser);
      try { localStorage.setItem(`${KEY_MAP[ak]}_bak`, ser); } catch {}
      const ts = timestampsMap && Number(timestampsMap[ak]) > 0 ? Number(timestampsMap[ak]) : nowMs;
      setLocalTs(ak, ts);
      delete pendingPayloads[ak];
      appliedKeys.push(ak);
      if (typeof onRemoteHandlers[ak] === "function") {
        onRemoteHandlers[ak](sanitized);
      }
    }
    return appliedKeys;
  }

  // ---- Google Identity Services Loader (supports both OAuth2 Token Client & Sign-In) ----
  function loadGoogleIdentityScript() {
    if (window.google && window.google.accounts && (window.google.accounts.oauth2 || window.google.accounts.id)) {
      return Promise.resolve(true);
    }
    if (gisLoadPromise) return gisLoadPromise;
    gisLoadPromise = new Promise((resolve) => {
      const existing = document.querySelector(`script[src="${GIS_SCRIPT_URL}"]`);
      if (existing) {
        if (window.google && window.google.accounts) {
          resolve(true);
          return;
        }
        existing.addEventListener("load", () => resolve(true), { once: true });
        existing.addEventListener("error", () => {
          gisLoadPromise = null;
          resolve(false);
        }, { once: true });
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

  function invokeDriveTokenClient(clientId, promptMode = "") {
    return new Promise((resolve, reject) => {
      if (!gdriveTokenClient || gdriveTokenClientId !== clientId) {
        gdriveTokenClientId = clientId;
        gdriveTokenClient = window.google.accounts.oauth2.initTokenClient({
          client_id: clientId,
          scope: GDRIVE_SCOPE,
          callback: (resp) => {
            const waiter = gdriveTokenWaiter;
            gdriveTokenWaiter = null;
            if (!resp || resp.error || !resp.access_token) {
              const errMsg = (resp && (resp.error_description || resp.error)) || "Google Drive authorization cancelled.";
              if (waiter) waiter.reject(new Error(String(errMsg)));
              return;
            }
            const expiresInSec = Number(resp.expires_in) || 3500;
            gdriveAccessToken = String(resp.access_token);
            gdriveTokenExpiresAtMs = Date.now() + expiresInSec * 1000;
            if (waiter) waiter.resolve(gdriveAccessToken);
          },
          error_callback: (err) => {
            const waiter = gdriveTokenWaiter;
            gdriveTokenWaiter = null;
            const rawType = err && err.type ? String(err.type) : "";
            const rawMsg = (err && (err.message || err.type)) || "Google sign-in popup was closed or blocked.";
            const isPopupBlocked = /popup_failed_to_open|failed to open popup/i.test(`${rawType} ${rawMsg}`);
            const friendly = isPopupBlocked
              ? "Popup was blocked by your browser — allow popups for this site (address bar icon) and click Connect Google Drive again."
              : String(rawMsg);
            if (waiter) waiter.reject(new Error(friendly));
          },
        });
      }
      if (gdriveTokenWaiter) {
        gdriveTokenWaiter.reject(new Error("Previous authorization cancelled."));
      }
      gdriveTokenWaiter = { resolve, reject };
      try {
        // Call synchronously inside click handler so Chrome preserves user gesture activation
        gdriveTokenClient.requestAccessToken(promptMode ? { prompt: promptMode } : {});
      } catch (err) {
        gdriveTokenWaiter = null;
        reject(err instanceof Error ? err : new Error("Could not open Google Drive authorization."));
      }
    });
  }

  function requestDriveAccessToken(clientId, promptMode = "") {
    if (!GDRIVE_CLIENT_ID_RE.test(clientId)) {
      return Promise.reject(new Error("Enter a valid Google OAuth Web Client ID ending in .apps.googleusercontent.com."));
    }
    // Fast synchronous path preserves user click gesture (prevents Chrome popup blocker)
    if (window.google && window.google.accounts && window.google.accounts.oauth2) {
      return invokeDriveTokenClient(clientId, promptMode);
    }
    return loadGoogleIdentityScript().then((ok) => {
      if (!ok || !window.google || !window.google.accounts || !window.google.accounts.oauth2) {
        throw new Error("Google Identity Services could not load (check network or ad-blocker).");
      }
      return invokeDriveTokenClient(clientId, promptMode).catch((err) => {
        const msg = err && err.message ? err.message : "";
        if (/popup/i.test(msg)) {
          throw new Error("Google sign-in finished loading — click Connect Google Drive once more.");
        }
        throw err;
      });
    });
  }

  // ---- Direct Google Drive REST v3 Helpers ----
  function escapeDriveQueryValue(val) {
    return String(val ?? "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  }

  function makeMultipartBoundary(jsonText) {
    for (let i = 0; i < 6; i++) {
      const bytes = new Uint8Array(12);
      if (window.crypto && window.crypto.getRandomValues) {
        window.crypto.getRandomValues(bytes);
      } else {
        for (let j = 0; j < bytes.length; j++) bytes[j] = Math.floor(Math.random() * 256);
      }
      const boundary = `gate2028_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
      if (!jsonText.includes(boundary)) return boundary;
    }
    return `gate2028_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }

  async function gdriveFetch(url, options = {}, _retried = false) {
    if (!gdriveHasLiveToken() || (gdriveTokenExpiringSoon() && canUsePermanentGdrive())) {
      await ensureFreshDriveToken();
    }
    if (!gdriveHasLiveToken()) {
      gdriveMarkPaused();
      const err = new Error("Drive session expired — click Reconnect Google Drive.");
      err.isAuthExpired = true;
      throw err;
    }
    // Strictly isolate Google Drive requests: NEVER send cookies, X-Sync-Key, or Render sessionToken
    const headers = new Headers(options.headers || {});
    headers.set("Authorization", `Bearer ${gdriveAccessToken}`);
    const res = await fetchWithTimeout(
      url,
      {
        ...options,
        headers,
        credentials: "omit",
        cache: "no-store",
      },
      GDRIVE_TIMEOUT_MS
    );
    if (res.status === 401) {
      if (!_retried && canUsePermanentGdrive()) {
        gdriveAccessToken = "";
        gdriveTokenExpiresAtMs = 0;
        const ref = await refreshPermanentGdriveToken();
        if (ref.ok) {
          return gdriveFetch(url, options, true);
        }
      }
      gdriveMarkPaused("Drive token expired — click Reconnect Google Drive (1 click).", true);
      const err = new Error("Drive token expired — click Reconnect Google Drive (1 click).");
      err.isAuthExpired = true;
      throw err;
    }
    return res;
  }

  async function gdriveVerifyFileExists(fileId, expectFolder = false) {
    if (!fileId || !GDRIVE_FILE_ID_RE.test(fileId)) return null;
    try {
      const res = await gdriveFetch(
        `${GDRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,modifiedTime,size,trashed`
      );
      if (res.status === 404) return null;
      if (!res.ok) return null;
      const meta = await res.json();
      if (!meta || meta.trashed || !meta.id) return null;
      if (expectFolder && meta.mimeType !== "application/vnd.google-apps.folder") return null;
      return meta;
    } catch (err) {
      if (err && err.isAuthExpired) throw err;
      return null;
    }
  }

  async function gdriveFindFolder(name, parentId = "") {
    const parts = [
      "mimeType='application/vnd.google-apps.folder'",
      `name='${escapeDriveQueryValue(name)}'`,
      "trashed=false",
    ];
    if (parentId && GDRIVE_FILE_ID_RE.test(parentId)) {
      parts.push(`'${escapeDriveQueryValue(parentId)}' in parents`);
    }
    const q = encodeURIComponent(parts.join(" and "));
    const res = await gdriveFetch(
      `${GDRIVE_API_BASE}/files?q=${q}&pageSize=5&fields=files(id,name,modifiedTime)`
    );
    if (!res.ok) throw new Error(`Drive folder lookup failed (HTTP ${res.status}).`);
    const data = await res.json();
    const files = Array.isArray(data.files) ? data.files : [];
    return files[0] || null;
  }

  async function gdriveCreateFolder(name, parentId = "") {
    const metadata = {
      name,
      mimeType: "application/vnd.google-apps.folder",
    };
    if (parentId && GDRIVE_FILE_ID_RE.test(parentId)) {
      metadata.parents = [parentId];
    }
    const res = await gdriveFetch(
      `${GDRIVE_API_BASE}/files?fields=id,name,modifiedTime`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(metadata),
      }
    );
    if (!res.ok) throw new Error(`Could not create Drive folder "${name}" (HTTP ${res.status}).`);
    return res.json();
  }

  async function gdriveEnsureFolder() {
    if (gdriveConfig.folderId) {
      const existing = await gdriveVerifyFileExists(gdriveConfig.folderId, true);
      if (existing) return existing.id;
    }
    const found = await gdriveFindFolder(GDRIVE_FOLDER_NAME);
    if (found && found.id && GDRIVE_FILE_ID_RE.test(found.id)) {
      gdriveConfig.folderId = found.id;
      saveGdriveConfig();
      return found.id;
    }
    const created = await gdriveCreateFolder(GDRIVE_FOLDER_NAME);
    if (!created || !created.id) throw new Error("Google Drive did not return a folder ID.");
    gdriveConfig.folderId = created.id;
    saveGdriveConfig();
    return created.id;
  }

  async function gdriveEnsureSnapshotsFolder(parentFolderId) {
    if (gdriveConfig.snapshotsFolderId) {
      const existing = await gdriveVerifyFileExists(gdriveConfig.snapshotsFolderId, true);
      if (existing) return existing.id;
    }
    const found = await gdriveFindFolder(GDRIVE_SNAPSHOTS_FOLDER_NAME, parentFolderId);
    if (found && found.id && GDRIVE_FILE_ID_RE.test(found.id)) {
      gdriveConfig.snapshotsFolderId = found.id;
      saveGdriveConfig();
      return found.id;
    }
    const created = await gdriveCreateFolder(GDRIVE_SNAPSHOTS_FOLDER_NAME, parentFolderId);
    if (!created || !created.id) throw new Error("Google Drive did not return a snapshots folder ID.");
    gdriveConfig.snapshotsFolderId = created.id;
    saveGdriveConfig();
    return created.id;
  }

  async function gdriveFindFileInFolder(name, folderId) {
    const q = encodeURIComponent(
      `name='${escapeDriveQueryValue(name)}' and '${escapeDriveQueryValue(folderId)}' in parents and trashed=false`
    );
    const res = await gdriveFetch(
      `${GDRIVE_API_BASE}/files?q=${q}&pageSize=5&fields=files(id,name,modifiedTime,size)`
    );
    if (!res.ok) throw new Error(`Drive file lookup failed (HTTP ${res.status}).`);
    const data = await res.json();
    const files = Array.isArray(data.files) ? data.files : [];
    return files[0] || null;
  }

  async function gdriveFindMainBackup(folderId) {
    if (gdriveConfig.fileId) {
      const existing = await gdriveVerifyFileExists(gdriveConfig.fileId, false);
      if (existing && existing.name === GDRIVE_BACKUP_FILENAME) {
        return existing;
      }
    }
    const found = await gdriveFindFileInFolder(GDRIVE_BACKUP_FILENAME, folderId);
    if (found && found.id && GDRIVE_FILE_ID_RE.test(found.id)) {
      gdriveConfig.fileId = found.id;
      saveGdriveConfig();
      return found;
    }
    return null;
  }

  async function gdriveUploadJsonMultipart({ fileId = "", name, parentId = "", payloadObj }) {
    const jsonText = JSON.stringify(payloadObj);
    const boundary = makeMultipartBoundary(jsonText);
    const meta = fileId
      ? { name, mimeType: "application/json" }
      : { name, mimeType: "application/json", ...(parentId ? { parents: [parentId] } : {}) };
    const body = [
      `--${boundary}`,
      "Content-Type: application/json; charset=UTF-8",
      "",
      JSON.stringify(meta),
      `--${boundary}`,
      "Content-Type: application/json; charset=UTF-8",
      "",
      jsonText,
      `--${boundary}--`,
      "",
    ].join("\r\n");

    const url = fileId
      ? `${GDRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}?uploadType=multipart&fields=id,name,modifiedTime,size`
      : `${GDRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,modifiedTime,size`;

    const res = await gdriveFetch(url, {
      method: fileId ? "PATCH" : "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    });
    if (!res.ok) {
      throw new Error(`Drive upload failed (HTTP ${res.status}).`);
    }
    return res.json();
  }

  async function gdriveDownloadJsonFile(fileId) {
    if (!fileId || !GDRIVE_FILE_ID_RE.test(fileId)) {
      throw new Error("Invalid Google Drive file ID.");
    }
    const res = await gdriveFetch(
      `${GDRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`
    );
    if (!res.ok) {
      throw new Error(`Could not download file from Drive (HTTP ${res.status}).`);
    }
    const rawText = await res.text();
    if (rawText.length > MAX_BACKUP_FILE_BYTES) {
      throw new Error("Drive backup file exceeds 4 MB safety limit.");
    }
    let parsedRes;
    try {
      parsedRes = parseSafeJson(rawText);
    } catch {
      throw new Error("Drive backup file is not valid JSON.");
    }
    if (!parsedRes.value || typeof parsedRes.value !== "object" || Array.isArray(parsedRes.value)) {
      throw new Error("Drive backup file must contain a JSON object.");
    }
    return parsedRes; // { value, strippedKeys }
  }

  async function gdriveListDailySnapshots(snapshotsFolderId) {
    const q = encodeURIComponent(
      `'${escapeDriveQueryValue(snapshotsFolderId)}' in parents and trashed=false and mimeType!='application/vnd.google-apps.folder'`
    );
    const res = await gdriveFetch(
      `${GDRIVE_API_BASE}/files?q=${q}&pageSize=100&orderBy=name%20desc&fields=files(id,name,modifiedTime,size)`
    );
    if (!res.ok) throw new Error(`Could not list Drive snapshots (HTTP ${res.status}).`);
    const data = await res.json();
    const files = Array.isArray(data.files) ? data.files : [];
    return files
      .filter((f) => f && GDRIVE_FILE_ID_RE.test(String(f.id || "")) && GDRIVE_SNAPSHOT_NAME_RE.test(String(f.name || "")))
      .sort((a, b) => String(b.name).localeCompare(String(a.name)));
  }

  async function gdrivePruneOldSnapshots(snapshotsFolderId) {
    const list = await gdriveListDailySnapshots(snapshotsFolderId);
    if (list.length <= GDRIVE_MAX_DAILY_SNAPSHOTS) return;
    const toDelete = list.slice(GDRIVE_MAX_DAILY_SNAPSHOTS);
    for (const oldFile of toDelete) {
      // Extra guard: only delete matching snapshot filenames inside snapshots/
      if (!GDRIVE_SNAPSHOT_NAME_RE.test(String(oldFile.name || ""))) continue;
      if (!GDRIVE_FILE_ID_RE.test(String(oldFile.id || ""))) continue;
      try {
        await gdriveFetch(`${GDRIVE_API_BASE}/files/${encodeURIComponent(oldFile.id)}`, { method: "DELETE" });
      } catch (err) {
        if (err && err.isAuthExpired) throw err;
        // best-effort pruning
      }
    }
  }

  async function gdriveUpsertDailySnapshot(folderId, bundle) {
    const today = getLocalDateKey();
    if (gdriveConfig.lastSnapshotDate === today) return false;
    const snapshotsFolderId = await gdriveEnsureSnapshotsFolder(folderId);
    const snapName = `gate_2028_${today}.json`;
    const existing = await gdriveFindFileInFolder(snapName, snapshotsFolderId);
    await gdriveUploadJsonMultipart({
      fileId: existing && existing.id ? existing.id : "",
      name: snapName,
      parentId: snapshotsFolderId,
      payloadObj: bundle,
    });
    gdriveConfig.lastSnapshotDate = today;
    saveGdriveConfig();
    await gdrivePruneOldSnapshots(snapshotsFolderId);
    return true;
  }

  async function verifyAndSummarizeBundle(parsedValue, strippedKeys = 0, label = GDRIVE_BACKUP_FILENAME) {
    const cleanData = extractCleanBundleData(parsedValue);
    if (!Object.keys(cleanData).length) {
      throw new Error("No recognized GATE 2028 data (planner, tracker, syllabus, mocks, schedule, pyq) found in backup.");
    }
    const timestamps = (parsedValue.timestamps && typeof parsedValue.timestamps === "object" && !Array.isArray(parsedValue.timestamps))
      ? parsedValue.timestamps
      : null;

    let checksumOk = true;
    let checksumMsg = "No embedded SHA-256 digest.";
    const computed = await sha256Hex(canonicalJsonString(cleanData));
    if (typeof parsedValue.sha256 === "string" && /^[0-9a-f]{64}$/i.test(parsedValue.sha256)) {
      const expected = parsedValue.sha256.toLowerCase();
      if (computed && computed === expected) {
        checksumMsg = `SHA-256 verified (${expected.slice(0, 12)}…)`;
      } else if (computed) {
        checksumOk = false;
        checksumMsg = `WARNING: SHA-256 mismatch (expected ${expected.slice(0, 10)}…).`;
      } else {
        checksumMsg = `Digest: ${expected.slice(0, 12)}… (WebCrypto unavailable)`;
      }
    }
    if (strippedKeys > 0) {
      checksumMsg += ` · Stripped ${strippedKeys} unsafe key${strippedKeys === 1 ? "" : "s"}`;
    }

    return {
      data: cleanData,
      timestamps,
      checksumOk,
      checksumMsg,
      computedSha: computed,
      exportedAtMs: Number(parsedValue.exportedAtMs) || 0,
      filename: label,
      strippedKeys,
    };
  }

  async function uploadToGoogleDrive({ reason = "manual", skipDailySnapshot = false } = {}) {
    if (!gdriveHasLiveToken() || (gdriveTokenExpiringSoon() && canUsePermanentGdrive())) {
      await ensureFreshDriveToken();
    }
    if (!gdriveHasLiveToken()) {
      gdriveMarkPaused();
      return { ok: false, authExpired: true };
    }
    if (gdriveUploadInFlight) {
      gdrivePendingAutoUpload = true;
      return { ok: false, busy: true };
    }
    gdriveUploadInFlight = true;
    gdriveState = "syncing";
    gdriveStatusNote = "Uploading backup to Google Drive...";
    setStatus("Uploading to Drive...", "busy");
    if (typeof refreshGdriveUI === "function") refreshGdriveUI();

    try {
      const bundle = await buildVerifiedBundleObject("gate-2028-hub-web");
      const folderId = await gdriveEnsureFolder();
      let fileId = gdriveConfig.fileId;
      if (fileId) {
        const verified = await gdriveVerifyFileExists(fileId, false);
        if (!verified || verified.name !== GDRIVE_BACKUP_FILENAME) fileId = "";
      }
      if (!fileId) {
        const found = await gdriveFindFileInFolder(GDRIVE_BACKUP_FILENAME, folderId);
        if (found && found.id) fileId = found.id;
      }

      const uploadedMeta = await gdriveUploadJsonMultipart({
        fileId,
        name: GDRIVE_BACKUP_FILENAME,
        parentId: folderId,
        payloadObj: bundle,
      });

      const nowMs = Date.now();
      gdriveConfig.folderId = folderId;
      gdriveConfig.fileId = uploadedMeta && uploadedMeta.id ? String(uploadedMeta.id) : fileId;
      gdriveConfig.lastModifiedTime = uploadedMeta && uploadedMeta.modifiedTime ? String(uploadedMeta.modifiedTime) : new Date(nowMs).toISOString();
      gdriveConfig.lastSyncMs = nowMs;
      gdriveConfig.lastChecksum = bundle.sha256 || "";
      saveGdriveConfig();

      let snapshotCreated = false;
      if (!skipDailySnapshot) {
        snapshotCreated = await gdriveUpsertDailySnapshot(folderId, bundle).catch((err) => {
          if (err && err.isAuthExpired) throw err;
          return false;
        });
      }

      recordBackupSuccess(nowMs);
      setGdrivePendingUpload(false);
      gdriveState = "connected";
      gdriveStatusNote = `Synced ${formatDateTimeShort(nowMs)}${snapshotCreated ? " · daily snapshot saved" : ""}`;
      setStatus("Drive synced", "ok");
      if (typeof refreshGdriveUI === "function") refreshGdriveUI();
      return {
        ok: true,
        sha256: bundle.sha256 || "",
        modules: Object.keys(bundle.data).length,
        snapshotCreated,
        reason,
      };
    } catch (err) {
      if (err && err.isAuthExpired) {
        return { ok: false, authExpired: true };
      }
      gdriveState = "error";
      gdriveStatusNote = err && err.message ? err.message : "Google Drive upload failed.";
      setStatus("Drive retry needed", "warn");
      if (typeof refreshGdriveUI === "function") refreshGdriveUI();
      return { ok: false, error: gdriveStatusNote };
    } finally {
      gdriveUploadInFlight = false;
      if (gdrivePendingAutoUpload && gdriveHasLiveToken() && gdriveConfig.autoSync) {
        gdrivePendingAutoUpload = false;
        if (reason === "auto-immediate" || reason === "auto-followup") {
          setTimeout(() => {
            if (gdriveConfig.autoSync && gdriveHasLiveToken() && gdriveState !== "disconnected" && gdriveState !== "conflict") {
              uploadToGoogleDrive({ reason: "auto-followup" });
            }
          }, 30);
        } else {
          scheduleGdriveUpload();
        }
      } else {
        gdrivePendingAutoUpload = false;
      }
    }
  }

  function getDriveStatus() {
    const liveToken = gdriveHasLiveToken();
    const state = gdriveState === "connected" && !liveToken ? "paused" : gdriveState;
    return {
      state,
      connected: state === "connected" && liveToken,
      liveToken,
      autoSync: Boolean(gdriveConfig.autoSync),
      pending: Boolean(gdriveUploadTimer || gdriveUploadInFlight || gdrivePendingAutoUpload || getGdrivePendingUpload()),
      hasClientId: Boolean(gdriveConfig.clientId),
      lastSyncMs: Number(gdriveConfig.lastSyncMs) || 0,
    };
  }

  function syncDriveNow(reason = "manual") {
    if (!gdriveHasLiveToken() && !canUsePermanentGdrive()) {
      setGdrivePendingUpload(true);
      if (gdriveState === "connected" || gdriveState === "syncing") {
        gdriveMarkPaused("Drive paused — reconnect (1 click)", true);
      }
      return Promise.resolve({ ok: false, authExpired: true });
    }
    clearTimeout(gdriveUploadTimer);
    gdriveUploadTimer = null;
    return uploadToGoogleDrive({ reason });
  }

  function scheduleGdriveUpload() {
    if (!gdriveConfig.autoSync) return;
    if (gdriveState === "disconnected" || gdriveState === "conflict") return;
    if (!gdriveHasLiveToken() && !canUsePermanentGdrive()) {
      setGdrivePendingUpload(true);
      if (gdriveState === "connected" || gdriveState === "syncing") {
        gdriveMarkPaused("Drive paused — reconnect (1 click)", true);
      }
      return;
    }
    setGdrivePendingUpload(true);
    clearTimeout(gdriveUploadTimer);
    gdriveUploadTimer = setTimeout(() => {
      if (gdriveConfig.autoSync && (gdriveHasLiveToken() || canUsePermanentGdrive())) {
        uploadToGoogleDrive({ reason: "auto" });
      } else if (gdriveState === "connected") {
        gdriveMarkPaused("Drive paused — reconnect (1 click)", true);
      }
    }, GDRIVE_DEBOUNCE_MS);
  }

  // ---- Optional Render / Neon Sync ----
  function clearRetry(appKey) {
    clearTimeout(retryTimers[appKey]);
    delete retryTimers[appKey];
    retryCounts[appKey] = 0;
  }

  function scheduleRetry(appKey) {
    if (!config.enabled || authFailed || !pendingPayloads[appKey]) return;
    const attempt = (retryCounts[appKey] || 0) + 1;
    if (attempt > MAX_RETRIES) {
      setStatus("Saved locally", "warn");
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

    // Always save local conflict backup FIRST — never lose a byte
    let localCopy = payload;
    try {
      const prevLocal = localStorage.getItem(storageKey);
      if (prevLocal) {
        localStorage.setItem(`${storageKey}_conflict_bak`, prevLocal);
        if (!localCopy || typeof localCopy !== "object") {
          localCopy = JSON.parse(prevLocal);
        }
      } else if (payload && typeof payload === "object") {
        localStorage.setItem(`${storageKey}_conflict_bak`, JSON.stringify(payload));
      }
    } catch {
      // ignore backup quota errors
    }

    const hasRemotePayload = Boolean(
      conflict &&
      conflict.payload &&
      typeof conflict.payload === "object" &&
      !Array.isArray(conflict.payload) &&
      !hasForbiddenKeyRecursive(conflict.payload)
    );

    if (!hasRemotePayload || typeof openConflictResolver !== "function") {
      clearRetry(appKey);
      setStatus("Sync conflict", "warn");
      return false;
    }

    clearRetry(appKey);
    setStatus("Sync conflict", "warn");
    openConflictResolver({
      source: "neon",
      appKey,
      localPayload: localCopy && typeof localCopy === "object" ? localCopy : {},
      localTs: Number(localTs) || getLocalTs(appKey) || Date.now(),
      remotePayload: conflict.payload,
      remoteTs,
      remoteVer,
      conflictRetried: Boolean(conflictRetried),
    });
    return false;
  }

  async function pushNow(appKey, payload, conflictRetried = false) {
    if (DRIVE_ONLY_KEYS.has(appKey)) return false;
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
        setStatus("Sync rate-limited", "warn");
        return false;
      }
      if (res.status === 413) {
        clearRetry(appKey);
        delete pendingPayloads[appKey];
        setStatus("Data too large", "warn");
        return false;
      }
      if (!res.ok) {
        setStatus("Sync retry queued", "warn");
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
      recordBackupSuccess();
      setStatus(gdriveHasLiveToken() && gdriveState === "connected" ? "Drive synced" : "Cloud synced", "ok");
      return true;
    } catch {
      if (!navigator.onLine) {
        setStatus("Offline (saved locally)", "warn");
      } else {
        setStatus("Retrying sync...", "busy");
        scheduleRetry(appKey);
      }
      return false;
    }
  }

  function push(appKey, payload, opts) {
    const immediate = Boolean(opts && opts.immediate);
    setLocalTs(appKey, Date.now());
    pendingPayloads[appKey] = payload;

    let driveUploadPromise = null;
    if (immediate && gdriveConfig.autoSync && (gdriveHasLiveToken() || canUsePermanentGdrive()) && gdriveState !== "disconnected" && gdriveState !== "conflict") {
      setGdrivePendingUpload(true);
      clearTimeout(gdriveUploadTimer);
      gdriveUploadTimer = null;
      driveUploadPromise = uploadToGoogleDrive({ reason: "auto-immediate" });
    } else {
      scheduleGdriveUpload();
    }

    if (DRIVE_ONLY_KEYS.has(appKey)) {
      if (gdriveState === "syncing") setStatus("Uploading to Drive...", "busy");
      else if (gdriveState === "paused") setStatus("Drive paused", "warn");
      else if (gdriveState === "conflict") setStatus("Drive conflict", "warn");
      else if (gdriveState === "connected" && gdriveHasLiveToken()) {
        setStatus(gdriveConfig.autoSync ? "Queued for Drive..." : "Saved locally", gdriveConfig.autoSync ? "busy" : "muted");
      } else {
        setStatus("Saved locally", "muted");
      }
      return driveUploadPromise;
    }

    if (!config.enabled || !isValidApiBase(config.apiBase)) {
      if (gdriveState === "syncing") {
        setStatus("Uploading to Drive...", "busy");
      } else if (gdriveState === "paused") {
        setStatus("Drive paused", "warn");
      } else if (gdriveState === "conflict") {
        setStatus("Drive conflict", "warn");
      } else if (gdriveState === "connected" && gdriveHasLiveToken()) {
        setStatus(gdriveConfig.autoSync ? "Queued for Drive..." : "Saved locally", gdriveConfig.autoSync ? "busy" : "muted");
      } else {
        setStatus("Saved locally", "muted");
      }
      return driveUploadPromise;
    }
    if (authFailed) {
      setStatus("Sign in or check sync key", "warn");
      return driveUploadPromise;
    }
    clearTimeout(pushTimers[appKey]);
    pushTimers[appKey] = setTimeout(() => {
      pushNow(appKey, pendingPayloads[appKey]);
    }, 800);
    return driveUploadPromise;
  }

  function flush() {
    if (!config.enabled || authFailed || !isValidApiBase(config.apiBase)) return;
    for (const appKey of Object.keys(pendingPayloads)) {
      if (DRIVE_ONLY_KEYS.has(appKey)) continue;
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
        }).catch(() => {});
      } catch {
        // ignore
      }
    }
  }

  async function pullAndReconcile(appKey, forceToast = false) {
    if (DRIVE_ONLY_KEYS.has(appKey)) return;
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
        setStatus("Sync rate-limited", "warn");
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
        setStatus("Cloud unreachable", "warn");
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
        if (remote.payload && typeof remote.payload === "object" && !Array.isArray(remote.payload) && !hasForbiddenKeyRecursive(remote.payload)) {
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
      setStatus(navigator.onLine ? "Saved locally" : "Offline (saved locally)", "warn");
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
        gdrivePermanentEnabled: false,
        gdriveCallbackUrl: "",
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
        gdrivePermanentEnabled: Boolean(data.gdrivePermanentEnabled),
        gdriveCallbackUrl: typeof data.gdriveCallbackUrl === "string" ? data.gdriveCallbackUrl.trim() : "",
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
        white-space: nowrap;
        transition: background-color 150ms ease, border-color 150ms ease, color 150ms ease;
      }
      #save-indicator:hover {
        background-color: var(--bg-inset, #efece4);
        border-color: var(--line-hairline, #e2ddd2);
      }
      #save-indicator[data-sync-tone="ok"] { color: var(--done-ink, #1a663d); }
      #save-indicator[data-sync-tone="warn"] { color: var(--warn-ink, #a12c1d); }
      #save-indicator[data-sync-tone="busy"] { color: var(--tier2-ink, #27537c); }
      #modal-cloud-sync {
        width: min(760px, calc(100% - 28px));
        max-height: 92vh;
      }
      #modal-cloud-sync .modal-inner {
        padding: 15px 18px;
        gap: 10px;
        max-height: 92vh;
        overflow-y: auto;
      }
      #modal-cloud-sync .modal-desc {
        font-size: 0.8rem;
        line-height: 1.38;
        margin: 0;
      }
      .sync-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 9px;
        align-items: stretch;
      }
      .sync-top-controls {
        display: grid;
        grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.3fr);
        gap: 9px;
        align-items: end;
      }
      .sync-section {
        display: flex;
        flex-direction: column;
        gap: 7px;
        padding: 11px 12px;
        border-radius: 8px;
        background: var(--bg-paper, #f6f4ef);
        border: 1px solid var(--line-hairline, #e2ddd2);
        min-width: 0;
      }
      .sync-section-primary {
        border-color: var(--signal-border, #e8a596);
        background: var(--bg-paper, #f6f4ef);
      }
      .sync-section-wide {
        grid-column: 1 / -1;
      }
      .sync-section-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }
      .sync-section-title {
        margin: 0;
        font-size: 0.82rem;
        font-weight: 700;
        letter-spacing: 0.01em;
        color: var(--ink-primary, #1f1e1b);
      }
      .sync-pill {
        font-size: 0.68rem;
        font-weight: 700;
        padding: 2px 8px;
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
      .sync-pill.is-busy {
        background: var(--tier2-bg, #e8f0f8);
        color: var(--tier2-ink, #27537c);
      }
      .sync-hint {
        margin: 0;
        font-size: 0.73rem;
        line-height: 1.38;
        color: var(--ink-secondary, #5c5952);
      }
      .sync-btn-sm {
        height: 31px;
        padding: 0 11px;
        font-size: 0.77rem;
        white-space: nowrap;
      }
      .gdrive-config-row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: 10px;
        align-items: end;
      }
      .gdrive-auto-label {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        height: 34px;
        padding: 0 10px;
        border-radius: 6px;
        border: 1px solid var(--line-hairline, #e2ddd2);
        background: var(--bg-surface, #fff);
        font-size: 0.77rem;
        font-weight: 600;
        color: var(--ink-primary, #1f1e1b);
        cursor: pointer;
        white-space: nowrap;
      }
      .gdrive-local-bar {
        display: flex;
        align-items: center;
        gap: 7px;
        flex-wrap: wrap;
        padding-top: 6px;
        border-top: 1px dashed var(--line-hairline, #e2ddd2);
      }
      .gdrive-local-label {
        font-size: 0.71rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.03em;
        color: var(--ink-tertiary, #66625a);
        margin-right: 2px;
      }
      .sync-setup-steps {
        margin: 4px 0 2px;
        padding-left: 18px;
        font-size: 0.74rem;
        line-height: 1.48;
        color: var(--ink-secondary, #5c5952);
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .sync-setup-steps code {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 0.71rem;
        background: var(--bg-inset, #efece4);
        color: var(--ink-primary, #1f1e1b);
        padding: 1px 4px;
        border-radius: 4px;
        word-break: break-all;
      }
      .sync-optional-details {
        border: 1px solid var(--line-hairline, #e2ddd2);
        border-radius: 8px;
        background: var(--bg-paper, #f6f4ef);
        padding: 7px 11px;
      }
      .sync-optional-summary {
        cursor: pointer;
        list-style: none;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 0.78rem;
        font-weight: 700;
        color: var(--ink-secondary, #5c5952);
        user-select: none;
      }
      .sync-optional-summary::-webkit-details-marker {
        display: none;
      }
      .sync-optional-summary-left::before {
        content: "▸";
        display: inline-block;
        margin-right: 6px;
        transition: transform 140ms ease;
      }
      .sync-optional-details[open] .sync-optional-summary-left::before {
        transform: rotate(90deg);
      }
      .sync-optional-summary-left {
        display: inline-flex;
        align-items: center;
      }
      .sync-optional-summary:hover {
        color: var(--ink-primary, #1f1e1b);
      }
      .sync-optional-body {
        display: flex;
        flex-direction: column;
        gap: 9px;
        padding-top: 9px;
        margin-top: 7px;
        border-top: 1px solid var(--line-hairline, #e2ddd2);
      }
      .sync-restore-preview {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 9px 11px;
        border-radius: 6px;
        background: var(--bg-surface, #fff);
        border: 1px solid var(--signal-border, #e8a596);
        font-size: 0.76rem;
      }
      .sync-restore-list {
        margin: 0;
        padding-left: 16px;
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 2px 12px;
        color: var(--ink-primary, #1f1e1b);
      }
      .sync-foot-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
        padding-top: 6px;
        border-top: 1px solid var(--line-hairline, #e2ddd2);
      }
      .sync-foot-group {
        display: flex;
        align-items: center;
        gap: 7px;
        flex-wrap: wrap;
      }
      .sync-profile {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 7px 9px;
        border-radius: 6px;
        background: var(--bg-surface, #fff);
        border: 1px solid var(--line-hairline, #e2ddd2);
      }
      .sync-avatar {
        width: 32px;
        height: 32px;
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
        font-size: 0.82rem;
        font-weight: 700;
        color: var(--ink-primary, #1f1e1b);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sync-profile-email {
        font-size: 0.72rem;
        color: var(--ink-secondary, #5c5952);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sync-row {
        display: flex;
        align-items: center;
        gap: 7px;
        flex-wrap: wrap;
      }
      .sync-push-grid {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        gap: 7px;
        align-items: center;
      }
      .sync-gis-slot {
        min-height: 38px;
        display: flex;
        align-items: center;
      }
      .sync-error {
        margin: 0;
        padding: 7px 10px;
        border-radius: 6px;
        font-size: 0.78rem;
        background: var(--warn-bg, #fceae7);
        color: var(--warn-ink, #a12c1d);
      }
      .sync-ok {
        margin: 0;
        padding: 7px 10px;
        border-radius: 6px;
        font-size: 0.78rem;
        background: var(--done-bg, #e6f4ec);
        color: var(--done-ink, #1a663d);
      }
      .sync-hour-select {
        height: 30px;
        padding: 0 7px;
        font-size: 0.78rem;
        width: auto;
        min-width: 104px;
      }
      @media (max-width: 720px) {
        #modal-cloud-sync {
          width: calc(100% - 16px);
        }
        .sync-grid,
        .sync-top-controls,
        .sync-restore-list,
        .gdrive-config-row {
          grid-template-columns: minmax(0, 1fr);
        }
        .gdrive-auto-label {
          justify-self: start;
        }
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
          <h3 id="modal-sync-title" class="modal-title">Google Drive Cloud Backup &amp; Sync</h3>
          <button class="icon-btn" type="button" id="btn-sync-close" aria-label="Close">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        </div>
        <p class="modal-desc">Direct browser-to-Google-Drive sync (<code>drive.file</code> scope) — zero PC server, zero Render cold start. Only accesses files created by this app in your <strong>GATE_2028_Hub</strong> folder.</p>

        <!-- PRIMARY: Google Drive Cloud Sync & Backup -->
        <section class="sync-section sync-section-primary" aria-label="Google Drive Cloud Sync">
          <div class="sync-section-head">
            <h4 class="sync-section-title">Google Drive Backup &amp; Sync (drive.file)</h4>
            <div class="sync-row" style="gap:6px;">
              <span id="gdrive-permanent-badge" class="sync-pill is-ok" hidden>Linked forever</span>
              <span id="gdrive-status-badge" class="sync-pill">Not connected</span>
            </div>
          </div>

          <div class="gdrive-config-row">
            <label class="field" style="margin:0;">
              <span class="field-label" style="font-size:0.73rem;">Google OAuth Web Client ID</span>
              <input id="gdrive-client-id" class="input" type="text" autocomplete="off" spellcheck="false" style="height:34px;font-size:0.8rem;" placeholder="123456789-abcdef.apps.googleusercontent.com">
            </label>
            <label class="gdrive-auto-label" title="Auto-upload 2.5s after edits while connected">
              <input id="gdrive-auto-sync" type="checkbox" checked>
              <span>Auto-sync</span>
            </label>
          </div>

          <p id="gdrive-status-meta" class="sync-hint">Paste your free Google OAuth Web Client ID and click Connect Google Drive. OAuth token stays in memory only — never saved to browser storage.</p>

          <div class="sync-row">
            <button id="btn-gdrive-permanent" class="btn btn-primary sync-btn-sm" type="button" hidden>Enable Permanent Sync (No Expiry)</button>
            <button id="btn-gdrive-connect" class="btn btn-primary sync-btn-sm" type="button">Connect Google Drive</button>
            <button id="btn-gdrive-redirect" class="btn btn-secondary sync-btn-sm" type="button" title="Sign in inside this tab — bypasses popup blockers &amp; works on mobile PWAs">Same-tab login</button>
            <button id="btn-gdrive-backup-now" class="btn btn-secondary sync-btn-sm" type="button" disabled>Backup to Drive Now</button>
            <button id="btn-gdrive-restore-now" class="btn btn-secondary sync-btn-sm" type="button" disabled>Restore from Drive</button>
            <button id="btn-gdrive-permanent-disconnect" class="btn btn-ghost sync-btn-sm" type="button" hidden>Unlink permanent sync</button>
            <button id="btn-gdrive-disconnect" class="btn btn-ghost sync-btn-sm" type="button" hidden>Disconnect</button>
          </div>

          <div class="gdrive-local-bar">
            <span class="gdrive-local-label">Manual file:</span>
            <button id="btn-full-backup-download" class="btn btn-secondary sync-btn-sm" type="button">Download Full Backup (.json)</button>
            <button id="btn-full-backup-restore" class="btn btn-secondary sync-btn-sm" type="button">Restore Full Backup (.json)</button>
            <button id="btn-restore-undo" class="btn btn-ghost sync-btn-sm" type="button" hidden>Undo Last Restore</button>
            <input id="input-full-backup-file" type="file" accept=".json,application/json" hidden>
          </div>

          <div id="sync-restore-preview" class="sync-restore-preview" hidden>
            <strong id="sync-restore-heading">Preview backup before restoring</strong>
            <ul id="sync-restore-list" class="sync-restore-list"></ul>
            <p id="sync-restore-checksum" class="sync-hint"></p>
            <div class="sync-row">
              <button id="btn-restore-confirm" class="btn btn-primary sync-btn-sm" type="button">Confirm Restore</button>
              <button id="btn-restore-cancel" class="btn btn-ghost sync-btn-sm" type="button">Cancel</button>
            </div>
          </div>

          <details id="sync-history-details" class="sync-history-details">
            <summary class="sync-history-summary">
              <span class="sync-history-summary-left">Browse Drive Daily Snapshots</span>
              <span id="sync-history-count" class="sync-history-count">Last 14 days</span>
            </summary>
            <div class="sync-history-body">
              <div class="sync-history-bar">
                <span class="sync-hint">Folder: <code>GATE_2028_Hub/snapshots/</code> (1 rolling file/day, max 14)</span>
                <button id="btn-history-refresh" class="btn btn-ghost sync-btn-sm" type="button">Refresh</button>
              </div>
              <div id="sync-history-list" class="sync-history-list" aria-live="polite">
                <div class="sync-history-empty">Connect Google Drive and expand to browse daily snapshots.</div>
              </div>
            </div>
          </details>

          <details id="gdrive-setup-details" class="sync-history-details">
            <summary class="sync-history-summary">
              <span class="sync-history-summary-left">3-Step Free Setup Guide (no credit card)</span>
              <span class="sync-history-count">~2 min once</span>
            </summary>
            <ol class="sync-setup-steps">
              <li>Open <strong>Google Cloud Console</strong>, create/select a project, and enable the <strong>Google Drive API</strong> (free).</li>
              <li>Go to <strong>Credentials → Create Credentials → OAuth client ID → Web application</strong>. Add Authorized JavaScript origin <code>https://gate-2028-hub.vercel.app</code> (and <code>http://127.0.0.1:8088</code> if testing locally).</li>
              <li>Under <strong>OAuth consent screen / Audience</strong>, add your Gmail as a <strong>Test user</strong> (scope <code>drive.file</code>). Copy the Client ID ending in <code>.apps.googleusercontent.com</code> and paste it above — never share or paste a client secret.</li>
            </ol>
          </details>
        </section>

        <!-- SECONDARY (COLLAPSED): Optional Render / Neon Sync & Web Push Alerts -->
        <details id="sync-optional-details" class="sync-optional-details">
          <summary class="sync-optional-summary">
            <span class="sync-optional-summary-left">Optional: Render/Neon Sync &amp; Web Push Alerts</span>
            <span id="sync-optional-badge" class="sync-pill">Off</span>
          </summary>
          <div class="sync-optional-body">
            <div class="sync-top-controls">
              <label class="toggle-row" style="display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:6px;background:var(--bg-surface);border:1px solid var(--line-hairline);font-size:0.81rem;cursor:pointer;min-height:38px;">
                <input id="sync-enabled" type="checkbox">
                <span><strong>Enable Render/Neon sync</strong></span>
              </label>
              <label class="field" style="margin:0;">
                <span class="field-label" style="font-size:0.73rem;">Backend API URL (HTTPS for remote)</span>
                <input id="sync-api-base" class="input" type="url" style="height:34px;font-size:0.8rem;" placeholder="https://gate-2028-hub-api.onrender.com">
              </label>
            </div>

            <div class="sync-grid">
              <section class="sync-section" style="background:var(--bg-surface);" aria-label="Google Sign-In">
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
                  <div class="sync-row" style="margin-top:6px;">
                    <button id="btn-google-migrate" class="btn btn-secondary sync-btn-sm" type="button">Migrate legacy data</button>
                    <button id="btn-google-signout" class="btn btn-ghost sync-btn-sm" type="button">Sign out</button>
                  </div>
                </div>
              </section>

              <section class="sync-section" style="background:var(--bg-surface);" aria-label="Legacy Sync Key">
                <div class="sync-section-head">
                  <h4 class="sync-section-title">Legacy Sync Key (X-Sync-Key)</h4>
                  <span id="sync-legacy-badge" class="sync-pill">Fallback ready</span>
                </div>
                <label class="field" style="margin:0;">
                  <span class="field-label" style="font-size:0.73rem;">Sync Access Key (never sent to Google)</span>
                  <input id="sync-access-key" class="input" type="password" autocomplete="off" style="height:34px;font-size:0.8rem;" placeholder="Your server SYNC_ACCESS_KEY">
                </label>
              </section>

              <section class="sync-section sync-section-wide" style="background:var(--bg-surface);" aria-label="Push Reminders">
                <div class="sync-section-head">
                  <h4 class="sync-section-title">Push Reminders (VAPID Web Push)</h4>
                  <span id="sync-push-badge" class="sync-pill">Off</span>
                </div>
                <div class="sync-push-grid">
                  <div class="sync-row" style="gap:14px;">
                    <label style="display:flex;align-items:center;gap:6px;font-size:0.8rem;cursor:pointer;">
                      <input id="push-enabled-toggle" type="checkbox">
                      <span><strong>Enable Reminders</strong></span>
                    </label>
                    <label style="display:flex;align-items:center;gap:6px;font-size:0.79rem;cursor:pointer;">
                      <input id="push-faceprep-toggle" type="checkbox" checked>
                      <span>Sat FacePrep 10 AM</span>
                    </label>
                  </div>
                  <div class="sync-row">
                    <select id="push-reminder-hour" class="input sync-hour-select" aria-label="Daily reminder hour (IST)">
                      ${hourOptions}
                    </select>
                    <button id="btn-push-test" class="btn btn-secondary sync-btn-sm" type="button">Send Test</button>
                  </div>
                </div>
                <p class="sync-hint"><span id="sync-push-meta"></span> iOS 16.4+: Share → <strong>Add to Home Screen</strong> first. Render Free sleeps after 15 min idle.</p>
              </section>
            </div>

            <div class="sync-row" style="justify-content:flex-end;">
              <button id="btn-sync-now" class="btn btn-ghost sync-btn-sm" type="button">Sync Render now</button>
            </div>
          </div>
        </details>

        <p id="sync-form-error" class="sync-error" role="alert" hidden></p>
        <p id="sync-form-ok" class="sync-ok" role="status" hidden></p>

        <div class="sync-foot-bar">
          <div class="sync-foot-group">
            <button id="btn-pwa-install" class="btn btn-secondary sync-btn-sm" type="button" hidden>Install on device</button>
            <span id="sync-freshness-badge" class="sync-pill is-amber" hidden></span>
          </div>
          <div class="sync-foot-group">
            <button class="btn btn-ghost sync-btn-sm" type="button" id="btn-sync-cancel">Close</button>
            <button class="btn btn-primary sync-btn-sm" type="submit">Save settings</button>
          </div>
        </div>
      </form>
    `;
    document.body.appendChild(dialog);

    // Unified Conflict Resolver Modal (supports both Google Drive bundle & Neon 409 conflicts)
    const conflictDialog = document.createElement("dialog");
    conflictDialog.id = "modal-sync-conflict";
    conflictDialog.className = "modal";
    conflictDialog.setAttribute("aria-labelledby", "modal-conflict-title");
    conflictDialog.innerHTML = `
      <div class="modal-inner">
        <div class="modal-head">
          <h3 id="modal-conflict-title" class="modal-title">Sync conflict detected</h3>
          <button class="icon-btn" type="button" id="btn-conflict-close" aria-label="Close">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        </div>
        <p id="conflict-desc-text" class="modal-desc">Your <strong id="conflict-app-label">data</strong> changed in both places. A safety backup of your browser copy (<code>_conflict_bak</code>) was saved automatically before showing this dialog.</p>
        <div class="conflict-grid">
          <div class="conflict-card is-local">
            <div class="conflict-card-head">
              <span class="conflict-card-title">Browser version</span>
              <span class="sync-pill is-amber">This device</span>
            </div>
            <p id="conflict-local-summary" class="conflict-summary"></p>
            <p id="conflict-local-time" class="conflict-time"></p>
          </div>
          <div class="conflict-card is-cloud">
            <div class="conflict-card-head">
              <span id="conflict-remote-title" class="conflict-card-title">Cloud version</span>
              <span id="conflict-cloud-ver" class="sync-pill">Server</span>
            </div>
            <p id="conflict-cloud-summary" class="conflict-summary"></p>
            <p id="conflict-cloud-time" class="conflict-time"></p>
          </div>
        </div>
        <p id="conflict-feedback" class="sync-ok" role="status" hidden></p>
        <div class="conflict-actions">
          <div class="conflict-primary-row">
            <button id="btn-conflict-keep-local" class="btn btn-primary" type="button">Keep Browser</button>
            <button id="btn-conflict-keep-cloud" class="btn btn-secondary" type="button">Restore from Cloud</button>
          </div>
          <button id="btn-conflict-download" class="btn btn-ghost" type="button">Download Local Backup First (.json)</button>
        </div>
        <p class="conflict-note">Closing without choosing keeps your browser copy safely and pauses auto-upload.</p>
      </div>
    `;
    document.body.appendChild(conflictDialog);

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

    // Also make sure .sync-optional-details & .sync-history-details triangles align cleanly
    // (already styled via *-summary-left::before)
    const gdriveBadge = dialog.querySelector("#gdrive-status-badge");
    const gdrivePermanentBadge = dialog.querySelector("#gdrive-permanent-badge");
    const gdriveClientInput = dialog.querySelector("#gdrive-client-id");
    const gdriveAutoToggle = dialog.querySelector("#gdrive-auto-sync");
    const gdriveMetaEl = dialog.querySelector("#gdrive-status-meta");
    const btnGdrivePermanent = dialog.querySelector("#btn-gdrive-permanent");
    const btnGdrivePermanentDisconnect = dialog.querySelector("#btn-gdrive-permanent-disconnect");
    const btnGdriveConnect = dialog.querySelector("#btn-gdrive-connect");
    const btnGdriveRedirect = dialog.querySelector("#btn-gdrive-redirect");
    const btnGdriveBackup = dialog.querySelector("#btn-gdrive-backup-now");
    const btnGdriveRestore = dialog.querySelector("#btn-gdrive-restore-now");
    const btnGdriveDisconnect = dialog.querySelector("#btn-gdrive-disconnect");

    // Manual file backup / restore preview elements
    const btnDownloadFull = dialog.querySelector("#btn-full-backup-download");
    const btnRestoreFull = dialog.querySelector("#btn-full-backup-restore");
    const btnRestoreUndo = dialog.querySelector("#btn-restore-undo");
    const inputRestoreFile = dialog.querySelector("#input-full-backup-file");
    const restorePreviewEl = dialog.querySelector("#sync-restore-preview");
    const restoreHeadingEl = dialog.querySelector("#sync-restore-heading");
    const restoreListEl = dialog.querySelector("#sync-restore-list");
    const restoreChecksumEl = dialog.querySelector("#sync-restore-checksum");
    const btnRestoreConfirm = dialog.querySelector("#btn-restore-confirm");
    const btnRestoreCancel = dialog.querySelector("#btn-restore-cancel");
    const freshnessBadge = dialog.querySelector("#sync-freshness-badge");

    // Drive Daily Snapshots drawer
    const historyDetails = dialog.querySelector("#sync-history-details");
    const historyCountEl = dialog.querySelector("#sync-history-count");
    const historyListEl = dialog.querySelector("#sync-history-list");
    const btnHistoryRefresh = dialog.querySelector("#btn-history-refresh");

    // Optional Render/Neon elements
    const optionalBadge = dialog.querySelector("#sync-optional-badge");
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

    // Conflict modal elements
    const conflictTitleEl = conflictDialog.querySelector("#modal-conflict-title");
    const conflictAppLabel = conflictDialog.querySelector("#conflict-app-label");
    const conflictRemoteTitle = conflictDialog.querySelector("#conflict-remote-title");
    const conflictLocalSummary = conflictDialog.querySelector("#conflict-local-summary");
    const conflictLocalTime = conflictDialog.querySelector("#conflict-local-time");
    const conflictCloudVer = conflictDialog.querySelector("#conflict-cloud-ver");
    const conflictCloudSummary = conflictDialog.querySelector("#conflict-cloud-summary");
    const conflictCloudTime = conflictDialog.querySelector("#conflict-cloud-time");
    const conflictFeedback = conflictDialog.querySelector("#conflict-feedback");
    const btnConflictKeepLocal = conflictDialog.querySelector("#btn-conflict-keep-local");
    const btnConflictKeepCloud = conflictDialog.querySelector("#btn-conflict-keep-cloud");
    const btnConflictDownload = conflictDialog.querySelector("#btn-conflict-download");
    const btnConflictClose = conflictDialog.querySelector("#btn-conflict-close");

    function updateFreshnessDisplay() {
      const info = getBackupFreshnessState();
      if (freshnessBadge) {
        freshnessBadge.hidden = !info.stale;
        freshnessBadge.textContent = info.label;
        freshnessBadge.title = info.title;
      }
      const pill = document.getElementById("save-indicator");
      if (pill) {
        pill.classList.toggle("has-backup-stale", info.stale);
        pill.title = info.stale
          ? `${info.title} — Click to open Google Drive Backup & Sync`
          : "Click to configure Google Drive Cloud Backup & Sync";
      }
    }
    refreshFreshnessUI = updateFreshnessDisplay;
    updateFreshnessDisplay();

    function renderRestorePreview(bundleInfo) {
      pendingRestoreBundle = bundleInfo;
      restoreHeadingEl.textContent = `Preview restore: ${bundleInfo.filename}`;
      restoreListEl.textContent = "";
      for (const ak of Object.keys(bundleInfo.data)) {
        const li = document.createElement("li");
        li.textContent = `${APP_LABELS[ak] || ak}: ${summarizeAppKey(ak, bundleInfo.data[ak])}`;
        restoreListEl.appendChild(li);
      }
      restoreChecksumEl.textContent = bundleInfo.checksumMsg || "";
      restoreChecksumEl.style.color = bundleInfo.checksumOk ? "var(--done-ink, #1a663d)" : "var(--warn-ink, #a12c1d)";
      restorePreviewEl.hidden = false;
      restorePreviewEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }

    function renderGdriveSection() {
      gdriveAutoToggle.checked = Boolean(gdriveConfig.autoSync);
      btnRestoreUndo.hidden = !lastPreRestoreBackup;

      // Permanent zero-click sync UI (strictly gated on backend flag + Render auth)
      const permEnabled = Boolean(publicConfig.gdrivePermanentEnabled);
      const permAuthed = hasRenderAuth();
      if (permEnabled && permAuthed) {
        if (gdrivePermanentLinked) {
          gdrivePermanentBadge.hidden = false;
          btnGdrivePermanent.hidden = true;
          btnGdrivePermanentDisconnect.hidden = false;
          btnGdriveConnect.classList.remove("btn-primary");
          btnGdriveConnect.classList.add("btn-secondary");
        } else {
          gdrivePermanentBadge.hidden = true;
          btnGdrivePermanent.hidden = false;
          btnGdrivePermanent.textContent = gdrivePermanentNeedsReconnect
            ? "Relink Permanent Sync (No Expiry)"
            : "Enable Permanent Sync (No Expiry)";
          btnGdrivePermanentDisconnect.hidden = true;
          btnGdriveConnect.classList.remove("btn-primary");
          btnGdriveConnect.classList.add("btn-secondary");
        }
      } else {
        gdrivePermanentBadge.hidden = true;
        btnGdrivePermanent.hidden = true;
        btnGdrivePermanentDisconnect.hidden = true;
        btnGdriveConnect.classList.add("btn-primary");
        btnGdriveConnect.classList.remove("btn-secondary");
      }

      // Auto-prefill publicConfig.googleClientId if user hasn't saved one yet
      if (!gdriveClientInput.value.trim()) {
        if (gdriveConfig.clientId) {
          gdriveClientInput.value = gdriveConfig.clientId;
        } else if (publicConfig.googleClientId && GDRIVE_CLIENT_ID_RE.test(publicConfig.googleClientId)) {
          gdriveClientInput.placeholder = publicConfig.googleClientId;
          gdriveClientInput.value = publicConfig.googleClientId;
        }
      }

      const live = gdriveHasLiveToken();
      if (gdriveState === "connected" && !live) {
        gdriveState = "paused";
        gdriveStatusNote = "Drive paused — reconnect (1 click)";
      }

      if (gdriveState === "syncing") {
        gdriveBadge.textContent = "Uploading...";
        gdriveBadge.className = "sync-pill is-busy";
        btnGdriveConnect.disabled = true;
        btnGdriveBackup.disabled = true;
        btnGdriveRestore.disabled = true;
        btnGdriveDisconnect.hidden = false;
        gdriveMetaEl.textContent = gdriveStatusNote || "Syncing with GATE_2028_Hub on Google Drive...";
      } else if (gdriveState === "connecting") {
        gdriveBadge.textContent = "Connecting...";
        gdriveBadge.className = "sync-pill is-busy";
        btnGdriveConnect.disabled = true;
        btnGdriveBackup.disabled = true;
        btnGdriveRestore.disabled = true;
        btnGdriveDisconnect.hidden = true;
        gdriveMetaEl.textContent = "Waiting for Google Drive authorization...";
      } else if (gdriveState === "connected" && live) {
        gdriveBadge.textContent = "Drive synced";
        gdriveBadge.className = "sync-pill is-ok";
        btnGdriveConnect.textContent = "Reconnect Drive";
        btnGdriveConnect.disabled = false;
        btnGdriveBackup.disabled = false;
        btnGdriveRestore.disabled = false;
        btnGdriveDisconnect.hidden = false;
        const lastTxt = gdriveConfig.lastSyncMs ? formatDateTimeShort(gdriveConfig.lastSyncMs) : "just connected";
        gdriveMetaEl.textContent = gdriveStatusNote || `Folder: ${GDRIVE_FOLDER_NAME} · Last sync: ${lastTxt} · Token in memory only.`;
      } else if (gdriveState === "paused") {
        gdriveBadge.textContent = "Drive paused";
        gdriveBadge.className = "sync-pill is-warn";
        btnGdriveConnect.textContent = "Reconnect Google Drive";
        btnGdriveConnect.disabled = false;
        btnGdriveBackup.disabled = true;
        btnGdriveRestore.disabled = true;
        btnGdriveDisconnect.hidden = false;
        gdriveMetaEl.textContent = gdriveStatusNote || "Drive paused — reconnect (1 click). Local data is completely safe.";
      } else if (gdriveState === "conflict") {
        gdriveBadge.textContent = "Conflict";
        gdriveBadge.className = "sync-pill is-warn";
        btnGdriveConnect.textContent = "Reconnect Google Drive";
        btnGdriveConnect.disabled = false;
        btnGdriveBackup.disabled = !live;
        btnGdriveRestore.disabled = !live;
        btnGdriveDisconnect.hidden = false;
        gdriveMetaEl.textContent = "Choose Browser vs Google Drive copy in the conflict dialog.";
      } else if (gdriveState === "error") {
        gdriveBadge.textContent = "Attention";
        gdriveBadge.className = "sync-pill is-warn";
        btnGdriveConnect.textContent = live ? "Reconnect Drive" : "Connect Google Drive";
        btnGdriveConnect.disabled = false;
        btnGdriveBackup.disabled = !live;
        btnGdriveRestore.disabled = !live;
        btnGdriveDisconnect.hidden = !live;
        gdriveMetaEl.textContent = gdriveStatusNote || "Could not reach Google Drive. Retry in a moment.";
      } else {
        gdriveBadge.textContent = "Not connected";
        gdriveBadge.className = "sync-pill";
        btnGdriveConnect.textContent = "Connect Google Drive";
        btnGdriveConnect.disabled = false;
        btnGdriveBackup.disabled = true;
        btnGdriveRestore.disabled = true;
        btnGdriveDisconnect.hidden = true;
        gdriveMetaEl.textContent = gdriveConfig.lastSyncMs
          ? `Last Drive sync: ${formatDateTimeShort(gdriveConfig.lastSyncMs)} · Click Connect Google Drive to resume.`
          : "Paste your free Google OAuth Web Client ID and click Connect Google Drive. OAuth token stays in memory only.";
      }

      if (optionalBadge) {
        optionalBadge.textContent = config.enabled ? "On" : "Off";
        optionalBadge.className = config.enabled ? "sync-pill is-ok" : "sync-pill";
      }
    }
    refreshGdriveUI = renderGdriveSection;

    function renderSnapshotHistoryEmpty(msg) {
      historyListEl.textContent = "";
      const empty = document.createElement("div");
      empty.className = "sync-history-empty";
      empty.textContent = msg;
      historyListEl.appendChild(empty);
    }

    async function loadDriveSnapshots() {
      if (!gdriveHasLiveToken()) {
        historyCountEl.textContent = gdriveState === "paused" ? "paused" : "not connected";
        renderSnapshotHistoryEmpty("Connect Google Drive to browse daily snapshots inside GATE_2028_Hub/snapshots/.");
        return;
      }
      renderSnapshotHistoryEmpty("Loading daily snapshots from Google Drive...");
      try {
        const folderId = await gdriveEnsureFolder();
        const snapFolderId = await gdriveEnsureSnapshotsFolder(folderId);
        const rows = await gdriveListDailySnapshots(snapFolderId);
        gdriveSnapshotsLoadedOnce = true;
        historyCountEl.textContent = `${rows.length} / ${GDRIVE_MAX_DAILY_SNAPSHOTS}`;

        if (!rows.length) {
          renderSnapshotHistoryEmpty("No daily snapshots yet. Click Backup to Drive Now to create today's snapshot.");
          return;
        }

        historyListEl.textContent = "";
        for (const file of rows) {
          const match = GDRIVE_SNAPSHOT_NAME_RE.exec(String(file.name || ""));
          const dateLabel = match ? match[1] : String(file.name || "");
          const safeId = String(file.id || "");
          if (!GDRIVE_FILE_ID_RE.test(safeId)) continue;

          const rowEl = document.createElement("div");
          rowEl.className = "sync-history-row";

          const meta = document.createElement("div");
          meta.className = "sync-history-meta";

          const keyEl = document.createElement("span");
          keyEl.className = "sync-history-key";
          keyEl.textContent = dateLabel;

          const srcEl = document.createElement("span");
          srcEl.className = "sync-history-src src-cloud";
          srcEl.textContent = "drive";

          const nameEl = document.createElement("span");
          nameEl.className = "sync-history-sha";
          nameEl.textContent = String(file.name || "");

          const sizeEl = document.createElement("span");
          sizeEl.className = "sync-history-size";
          sizeEl.textContent = formatBytes(file.size);

          const timeEl = document.createElement("span");
          timeEl.className = "sync-history-time";
          timeEl.textContent = formatDateTimeShort(file.modifiedTime);

          meta.appendChild(keyEl);
          meta.appendChild(srcEl);
          meta.appendChild(nameEl);
          meta.appendChild(sizeEl);
          meta.appendChild(timeEl);

          const restoreBtn = document.createElement("button");
          restoreBtn.type = "button";
          restoreBtn.className = "btn btn-secondary sync-btn-sm";
          restoreBtn.dataset.restoreDriveId = safeId;
          restoreBtn.dataset.restoreDriveName = String(file.name || dateLabel);
          restoreBtn.textContent = "Restore";

          rowEl.appendChild(meta);
          rowEl.appendChild(restoreBtn);
          historyListEl.appendChild(rowEl);
        }
      } catch (err) {
        if (err && err.isAuthExpired) {
          historyCountEl.textContent = "paused";
          renderSnapshotHistoryEmpty("Drive paused — reconnect (1 click) to browse snapshots.");
          return;
        }
        historyCountEl.textContent = "error";
        renderSnapshotHistoryEmpty(err && err.message ? err.message : "Could not load Drive snapshots.");
      }
    }

    async function previewDriveFileRestore(fileId, label, fromGdriveMain = false) {
      try {
        showErr("");
        const { value, strippedKeys } = await gdriveDownloadJsonFile(fileId);
        const bundleInfo = await verifyAndSummarizeBundle(value, strippedKeys, label);
        bundleInfo.fromGdriveMain = fromGdriveMain;
        renderRestorePreview(bundleInfo);
        showOk("");
      } catch (err) {
        showErr(err && err.message ? err.message : "Could not load backup from Google Drive.");
      }
    }

    async function reconcileDriveWithActiveToken() {
      gdriveState = "syncing";
      gdriveStatusNote = "Checking GATE_2028_Hub folder on Google Drive...";
      renderGdriveSection();
      showErr("");
      showOk("");

      try {
        const folderId = await gdriveEnsureFolder();
        const remoteMeta = await gdriveFindMainBackup(folderId);
        const browserHasData = hasAnyUserStudyData();

        if (!remoteMeta) {
          if (browserHasData) {
            const res = await uploadToGoogleDrive({ reason: "initial" });
            if (res.ok) {
              showOk(`Connected! Created GATE_2028_Hub/${GDRIVE_BACKUP_FILENAME} (${res.modules} modules).`);
              if (historyDetails.open) loadDriveSnapshots();
            } else if (!res.authExpired) {
              showErr(res.error || "Could not upload initial backup to Drive.");
            }
          } else {
            gdriveState = "connected";
            gdriveStatusNote = "Connected — no Drive backup yet. Start studying or upload a backup.";
            setStatus("Drive synced", "ok");
            renderGdriveSection();
            showOk("Connected to Google Drive (GATE_2028_Hub folder ready).");
          }
          return;
        }

        // Drive has an existing backup file
        const { value, strippedKeys } = await gdriveDownloadJsonFile(remoteMeta.id);
        const driveBundle = await verifyAndSummarizeBundle(value, strippedKeys, GDRIVE_BACKUP_FILENAME);

        if (!browserHasData) {
          // Cleared browser data or fresh phone — offer clean 1-click restore preview!
          gdriveState = "connected";
          gdriveStatusNote = "Existing Drive backup found — review preview below to restore.";
          setStatus("Drive backup found", "busy");
          renderGdriveSection();
          driveBundle.fromGdriveMain = true;
          driveBundle.driveModifiedTime = remoteMeta.modifiedTime || "";
          renderRestorePreview(driveBundle);
          showOk("Found your existing Google Drive backup! Review counts below and click Confirm Restore.");
          if (historyDetails.open) loadDriveSnapshots();
          return;
        }

        // BOTH browser and Drive have data — compare checksum & modifiedTime
        const localData = collectLocalBundleData();
        const localSha = await sha256Hex(canonicalJsonString(localData));
        const driveSha = driveBundle.computedSha || "";

        if (localSha && driveSha && localSha === driveSha) {
          const nowMs = Date.now();
          gdriveConfig.fileId = remoteMeta.id;
          gdriveConfig.lastModifiedTime = remoteMeta.modifiedTime || "";
          gdriveConfig.lastSyncMs = nowMs;
          gdriveConfig.lastChecksum = localSha;
          saveGdriveConfig();
          setGdrivePendingUpload(false);
          recordBackupSuccess(nowMs);
          gdriveState = "connected";
          gdriveStatusNote = `Up to date · ${formatDateTimeShort(nowMs)}`;
          setStatus("Drive synced", "ok");
          renderGdriveSection();
          showOk("Connected to Google Drive — browser and Drive backups already match.");
          if (historyDetails.open) loadDriveSnapshots();
          return;
        }

        if (
          (gdriveConfig.lastModifiedTime && remoteMeta.modifiedTime === gdriveConfig.lastModifiedTime)
          || (getGdrivePendingUpload() && (!gdriveConfig.lastModifiedTime || remoteMeta.modifiedTime === gdriveConfig.lastModifiedTime))
        ) {
          // Drive unchanged since our last sync (or pending local edits queued before 401) -> upload
          const res = await uploadToGoogleDrive({ reason: "reconnect-push" });
          if (res.ok) {
            showOk("Connected and synced your queued browser edits to Google Drive.");
            if (historyDetails.open) loadDriveSnapshots();
          }
          return;
        }

        // Auto-merge if the ONLY difference is tombstone-safe Drive-only keys (schedule / pyq)
        const legacySubset = (obj) => {
          const out = {};
          for (const k of LEGACY_KEYS) {
            if (obj && obj[k] && typeof obj[k] === "object") out[k] = obj[k];
          }
          return out;
        };
        const localLegacySha = await sha256Hex(canonicalJsonString(legacySubset(localData)));
        const driveLegacySha = await sha256Hex(canonicalJsonString(legacySubset(driveBundle.data)));
        const hasDriveOnlyDiff = Boolean(
          localLegacySha
          && driveLegacySha
          && localLegacySha === driveLegacySha
          && (localData.schedule || driveBundle.data.schedule || localData.pyq || driveBundle.data.pyq)
        );
        if (hasDriveOnlyDiff) {
          const mergedNames = [];
          if (localData.schedule || driveBundle.data.schedule) {
            const mergedSchedule = mergeScheduleStates(localData.schedule, driveBundle.data.schedule);
            const serSch = JSON.stringify(mergedSchedule);
            localStorage.setItem(KEY_MAP.schedule, serSch);
            try { localStorage.setItem(`${KEY_MAP.schedule}_bak`, serSch); } catch {}
            setLocalTs("schedule", mergedSchedule.updatedAtMs || Date.now());
            if (typeof onRemoteHandlers.schedule === "function") {
              onRemoteHandlers.schedule(mergedSchedule);
            }
            mergedNames.push("schedule");
          }
          if (localData.pyq || driveBundle.data.pyq) {
            const mergedPyq = mergePyqStatesSync(localData.pyq, driveBundle.data.pyq);
            const serPyq = JSON.stringify(mergedPyq);
            localStorage.setItem(KEY_MAP.pyq, serPyq);
            try { localStorage.setItem(`${KEY_MAP.pyq}_bak`, serPyq); } catch {}
            setLocalTs("pyq", mergedPyq.updatedAtMs || Date.now());
            if (typeof onRemoteHandlers.pyq === "function") {
              onRemoteHandlers.pyq(mergedPyq);
            }
            mergedNames.push("PYQ bank");
          }
          const res = await uploadToGoogleDrive({ reason: "drive-only-merge" });
          if (res.ok) {
            showOk(`Synced & merged ${mergedNames.join(" + ")} cleanly across devices (tombstone-safe).`);
            if (historyDetails.open) loadDriveSnapshots();
          } else {
            gdriveState = gdriveHasLiveToken() ? "connected" : "paused";
            renderGdriveSection();
          }
          return;
        }

        // Conflict: Drive modifiedTime differs (or fresh browser with existing data) AND checksum differs
        saveConflictBackupsAllKeys();
        gdriveState = "conflict";
        setStatus("Drive conflict", "warn");
        renderGdriveSection();

        const localLatestTs = Object.keys(KEY_MAP).reduce((max, k) => Math.max(max, getLocalTs(k)), 0) || Date.now();
        const driveTs = driveBundle.exportedAtMs || (remoteMeta.modifiedTime ? new Date(remoteMeta.modifiedTime).getTime() : 0);

        openConflictResolver({
          source: "gdrive",
          appKey: "bundle",
          localBundleData: localData,
          localTs: localLatestTs,
          remoteBundle: driveBundle,
          remoteMeta,
          remoteTs: driveTs,
        });
      } catch (err) {
        if (err && err.isAuthExpired) {
          showErr("Drive paused — reconnect (1 click).");
          return;
        }
        gdriveState = "error";
        gdriveStatusNote = err && err.message ? err.message : "Could not connect to Google Drive.";
        renderGdriveSection();
        showErr(gdriveStatusNote);
      }
    }

    async function connectAndReconcileDrive() {
      const clientId = gdriveClientInput.value.trim();
      if (!GDRIVE_CLIENT_ID_RE.test(clientId)) {
        showErr("Please enter a valid Google OAuth Web Client ID ending in .apps.googleusercontent.com (never a client secret).");
        gdriveClientInput.focus();
        return;
      }

      gdriveConfig.clientId = clientId;
      saveGdriveConfig();
      gdriveState = "connecting";
      gdriveStatusNote = "";
      renderGdriveSection();
      showErr("");
      showOk("");

      try {
        await requestDriveAccessToken(clientId);
        await reconcileDriveWithActiveToken();
      } catch (err) {
        if (err && err.isAuthExpired) {
          showErr("Drive paused — reconnect (1 click).");
          return;
        }
        gdriveState = "error";
        gdriveStatusNote = err && err.message ? err.message : "Could not connect to Google Drive.";
        renderGdriveSection();
        showErr(gdriveStatusNote);
      }
    }

    // ---- Conflict Resolver Modal ----
    function showNextConflict() {
      if (activeConflict || conflictQueue.length === 0) return;
      const entry = conflictQueue.shift();
      activeConflict = entry;

      if (entry.source === "gdrive") {
        conflictTitleEl.textContent = "Google Drive backup conflict";
        conflictAppLabel.textContent = "study data";
        conflictRemoteTitle.textContent = "Google Drive";
        conflictCloudVer.textContent = "Drive backup";
        conflictLocalSummary.textContent = summarizeBundleInline(entry.localBundleData);
        conflictLocalTime.textContent = `Updated: ${formatDateTimeShort(entry.localTs)}`;
        conflictCloudSummary.textContent = summarizeBundleInline(entry.remoteBundle.data);
        conflictCloudTime.textContent = `Modified: ${formatDateTimeShort(entry.remoteTs)}`;
        btnConflictKeepLocal.textContent = "Keep Browser (upload to Drive)";
        btnConflictKeepCloud.textContent = "Restore from Drive";
      } else {
        const label = APP_LABELS[entry.appKey] || entry.appKey;
        conflictTitleEl.textContent = "Sync conflict detected";
        conflictAppLabel.textContent = label;
        conflictRemoteTitle.textContent = "Cloud version";
        conflictCloudVer.textContent = entry.remoteVer !== null ? `v${entry.remoteVer}` : "Server";
        conflictLocalSummary.textContent = summarizeAppKey(entry.appKey, entry.localPayload);
        conflictLocalTime.textContent = `Updated: ${formatDateTimeShort(entry.localTs)}`;
        conflictCloudSummary.textContent = summarizeAppKey(entry.appKey, entry.remotePayload);
        conflictCloudTime.textContent = `Updated: ${formatDateTimeShort(entry.remoteTs)}`;
        btnConflictKeepLocal.textContent = "Keep Browser (overwrite cloud)";
        btnConflictKeepCloud.textContent = "Keep Cloud (use server)";
      }

      conflictFeedback.hidden = true;
      conflictFeedback.textContent = "";
      if (!conflictDialog.open) {
        conflictDialog.showModal();
      }
    }

    openConflictResolver = (entry) => {
      const key = entry.source === "gdrive" ? "gdrive:bundle" : `neon:${entry.appKey}`;
      if (activeConflict && (activeConflict.source === "gdrive" ? "gdrive:bundle" : `neon:${activeConflict.appKey}`) === key) {
        activeConflict = entry;
        return;
      }
      const existingIdx = conflictQueue.findIndex((c) => (c.source === "gdrive" ? "gdrive:bundle" : `neon:${c.appKey}`) === key);
      if (existingIdx >= 0) {
        conflictQueue[existingIdx] = entry;
      } else {
        conflictQueue.push(entry);
      }
      showNextConflict();
    };

    function finishActiveConflict() {
      const done = activeConflict;
      activeConflict = null;
      if (conflictDialog.open) conflictDialog.close();
      if (conflictQueue.length > 0) {
        setTimeout(showNextConflict, 40);
      }
      return done;
    }

    btnConflictDownload.addEventListener("click", async () => {
      if (!activeConflict) return;
      const dateStr = new Date().toISOString().slice(0, 10);
      if (activeConflict.source === "gdrive") {
        const bundle = await buildVerifiedBundleObject("conflict-safety");
        downloadJsonFile(`gate-2028-browser-conflict-${dateStr}.json`, bundle);
        conflictFeedback.textContent = "Local browser backup downloaded. Now pick Keep Browser or Restore from Drive.";
      } else {
        const { appKey, localPayload } = activeConflict;
        const dataMap = { [appKey]: localPayload };
        const sha256 = await sha256Hex(canonicalJsonString(dataMap));
        downloadJsonFile(`gate-2028-${appKey}-local-conflict-${dateStr}.json`, {
          format: BACKUP_FORMAT,
          exportedAt: new Date().toISOString(),
          source: "conflict-safety",
          sha256,
          data: dataMap,
        });
        conflictFeedback.textContent = "Local safety backup downloaded. Now pick Keep Browser or Keep Cloud.";
      }
      conflictFeedback.hidden = false;
    });

    btnConflictKeepLocal.addEventListener("click", async () => {
      const c = finishActiveConflict();
      if (!c) return;
      if (c.source === "gdrive") {
        const res = await uploadToGoogleDrive({ reason: "conflict-keep-local" });
        if (res.ok) {
          showOk("Kept browser data and updated Google Drive backup.");
          notifyUser("Kept browser data & updated Drive");
          if (historyDetails.open) loadDriveSnapshots();
        } else if (!res.authExpired) {
          showErr(res.error || "Could not upload to Google Drive.");
        }
        return;
      }
      if (c.remoteVer !== null) setVersion(c.appKey, c.remoteVer);
      pendingPayloads[c.appKey] = c.localPayload;
      const ok = await pushNow(c.appKey, c.localPayload, true);
      if (ok) {
        notifyUser(`Kept local version of ${APP_LABELS[c.appKey] || c.appKey}`);
      }
    });

    btnConflictKeepCloud.addEventListener("click", async () => {
      const c = finishActiveConflict();
      if (!c) return;
      if (c.source === "gdrive") {
        // Preserve merged schedule (tombstone-safe LWW parity with Mobile) so phone/laptop schedule edits are never lost
        const dataToApply = { ...c.remoteBundle.data };
        const hasAnySchedule = Boolean(
          (c.localBundleData && c.localBundleData.schedule)
          || (c.remoteBundle && c.remoteBundle.data && c.remoteBundle.data.schedule)
        );
        let mergedSchedule = null;
        if (hasAnySchedule) {
          mergedSchedule = mergeScheduleStates(
            c.localBundleData ? c.localBundleData.schedule : null,
            c.remoteBundle.data ? c.remoteBundle.data.schedule : null
          );
          dataToApply.schedule = mergedSchedule;
        }
        const hasAnyPyq = Boolean(
          (c.localBundleData && c.localBundleData.pyq)
          || (c.remoteBundle && c.remoteBundle.data && c.remoteBundle.data.pyq)
        );
        let mergedPyq = null;
        if (hasAnyPyq) {
          mergedPyq = mergePyqStatesSync(
            c.localBundleData ? c.localBundleData.pyq : null,
            c.remoteBundle.data ? c.remoteBundle.data.pyq : null
          );
          dataToApply.pyq = mergedPyq;
        }
        const appliedKeys = applyBundleDataToLocal(dataToApply, c.remoteBundle.timestamps);
        const nowMs = Date.now();
        gdriveConfig.fileId = c.remoteMeta && c.remoteMeta.id ? c.remoteMeta.id : gdriveConfig.fileId;
        gdriveConfig.lastModifiedTime = c.remoteMeta && c.remoteMeta.modifiedTime ? c.remoteMeta.modifiedTime : gdriveConfig.lastModifiedTime;
        gdriveConfig.lastSyncMs = nowMs;
        gdriveConfig.lastChecksum = await sha256Hex(canonicalJsonString(collectLocalBundleData())) || c.remoteBundle.computedSha || "";
        saveGdriveConfig();
        setGdrivePendingUpload(false);
        recordBackupSuccess(nowMs);
        gdriveState = "connected";
        gdriveStatusNote = `Restored from Drive · ${formatDateTimeShort(nowMs)}`;
        setStatus("Drive synced", "ok");
        renderGdriveSection();
        // If merged schedule/pyq added local-only changes not present on Drive, push merged state back
        const driveSchSha = c.remoteBundle.data.schedule
          ? await sha256Hex(canonicalJsonString({ schedule: c.remoteBundle.data.schedule }))
          : "";
        const mergedSchSha = mergedSchedule
          ? await sha256Hex(canonicalJsonString({ schedule: mergedSchedule }))
          : "";
        const drivePyqSha = c.remoteBundle.data.pyq
          ? await sha256Hex(canonicalJsonString({ pyq: c.remoteBundle.data.pyq }))
          : "";
        const mergedPyqSha = mergedPyq
          ? await sha256Hex(canonicalJsonString({ pyq: mergedPyq }))
          : "";
        if (((mergedSchedule && driveSchSha !== mergedSchSha) || (mergedPyq && drivePyqSha !== mergedPyqSha)) && gdriveHasLiveToken()) {
          await uploadToGoogleDrive({ reason: "conflict-keep-cloud-merged-drive-only" });
        }
        const mergedTags = [];
        if (mergedSchedule) mergedTags.push("schedule");
        if (mergedPyq) mergedTags.push("PYQ bank");
        showOk(`Restored ${appliedKeys.join(", ")} from Google Drive${mergedTags.length ? ` (merged ${mergedTags.join(" + ")} preserved)` : ""}. Previous data saved for Undo.`);
        notifyUser(`Restored ${appliedKeys.length} modules from Drive`);
        return;
      }
      const storageKey = KEY_MAP[c.appKey];
      if (!storageKey || hasForbiddenKeyRecursive(c.remotePayload)) {
        setStatus("Sync conflict", "warn");
        return;
      }
      const ser = JSON.stringify(c.remotePayload);
      localStorage.setItem(storageKey, ser);
      try { localStorage.setItem(`${storageKey}_bak`, ser); } catch {}
      setLocalTs(c.appKey, c.remoteTs || Date.now());
      delete pendingPayloads[c.appKey];
      clearRetry(c.appKey);
      if (typeof onRemoteHandlers[c.appKey] === "function") {
        onRemoteHandlers[c.appKey](c.remotePayload);
      }
      setStatus("Cloud synced", "ok");
      notifyUser(`Using cloud version of ${APP_LABELS[c.appKey] || c.appKey}`);
    });

    const dismissConflictSafely = () => {
      const c = finishActiveConflict();
      if (!c) return;
      if (c.source === "gdrive") {
        gdriveState = gdriveHasLiveToken() ? "connected" : "paused";
        gdriveStatusNote = "Conflict dismissed — browser copy kept safely (_conflict_bak saved).";
        setStatus("Drive paused", "warn");
        renderGdriveSection();
        return;
      }
      clearRetry(c.appKey);
      setStatus("Sync conflict", "warn");
    };

    btnConflictClose.addEventListener("click", dismissConflictSafely);
    conflictDialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      dismissConflictSafely();
    });

    // ---- Google Drive Event Handlers ----
    gdriveClientInput.addEventListener("change", () => {
      const val = gdriveClientInput.value.trim();
      if (!val) {
        gdriveConfig.clientId = "";
        saveGdriveConfig();
        return;
      }
      if (!GDRIVE_CLIENT_ID_RE.test(val)) {
        // Defer error banner to Connect/Save click so mid-click blur never shifts the centered modal
        return;
      }
      gdriveConfig.clientId = val;
      saveGdriveConfig();
    });

    gdriveAutoToggle.addEventListener("change", () => {
      gdriveConfig.autoSync = gdriveAutoToggle.checked;
      saveGdriveConfig();
      if (gdriveConfig.autoSync) {
        showOk("Google Drive auto-sync ON (uploads 2.5s after edits while connected).");
      } else {
        clearTimeout(gdriveUploadTimer);
        showOk("Google Drive auto-sync paused (manual backups still work).");
      }
      renderGdriveSection();
    });

    btnGdrivePermanent.addEventListener("click", async () => {
      if (!publicConfig.gdrivePermanentEnabled || !hasRenderAuth()) {
        showErr("Sign in to your Render backend (or enter your Sync Access Key) first.");
        return;
      }
      try {
        showErr("");
        showOk("Opening Google Drive permanent link...");
        btnGdrivePermanent.disabled = true;
        const returnTo = encodeURIComponent(window.location.origin);
        const res = await fetchWithTimeout(
          buildUrl(`/api/v1/gdrive/auth-url?returnTo=${returnTo}`, config.apiBase),
          {
            method: "GET",
            credentials: "include",
            headers: buildHeaders(null, false),
            cache: "no-store",
          },
          SYNC_TIMEOUT_MS
        );
        const data = await res.json().catch(() => null);
        if (!res.ok || !data || !data.ok || typeof data.url !== "string") {
          showErr((data && data.error) || "Could not start permanent Google Drive linking.");
          btnGdrivePermanent.disabled = false;
          return;
        }
        let targetUrl;
        try {
          targetUrl = new URL(data.url);
        } catch {
          showErr("Server returned an invalid Google OAuth URL.");
          btnGdrivePermanent.disabled = false;
          return;
        }
        if (targetUrl.origin !== "https://accounts.google.com" || targetUrl.pathname !== "/o/oauth2/v2/auth") {
          showErr("Blocked unexpected OAuth redirect destination.");
          btnGdrivePermanent.disabled = false;
          return;
        }
        window.location.assign(targetUrl.toString());
      } catch {
        btnGdrivePermanent.disabled = false;
        showErr("Network error while starting permanent Google Drive sync.");
      }
    });

    btnGdrivePermanentDisconnect.addEventListener("click", async () => {
      if (!hasRenderAuth()) return;
      try {
        btnGdrivePermanentDisconnect.disabled = true;
        await fetchWithTimeout(
          buildUrl("/api/v1/gdrive/disconnect", config.apiBase),
          {
            method: "POST",
            credentials: "include",
            headers: buildHeaders(null, false),
          },
          SYNC_TIMEOUT_MS
        );
      } catch {
        // ignore network error; still clear local memory state
      } finally {
        btnGdrivePermanentDisconnect.disabled = false;
      }
      gdrivePermanentLinked = false;
      gdrivePermanentNeedsReconnect = false;
      gdrivePermanentUpdatedAtMs = 0;
      gdriveAccessToken = "";
      gdriveTokenExpiresAtMs = 0;
      gdriveState = "disconnected";
      gdriveStatusNote = "";
      setStatus(config.enabled ? "Cloud synced" : "Saved locally", config.enabled ? "ok" : "muted");
      renderGdriveSection();
      showOk("Permanent Google Drive sync unlinked (existing Drive backup files kept safely).");
    });

    btnGdriveConnect.addEventListener("click", connectAndReconcileDrive);

    btnGdriveRedirect.addEventListener("click", () => {
      const clientId = gdriveClientInput.value.trim();
      if (!GDRIVE_CLIENT_ID_RE.test(clientId)) {
        showErr("Please enter a valid Google OAuth Web Client ID ending in .apps.googleusercontent.com (never a client secret).");
        gdriveClientInput.focus();
        return;
      }
      gdriveConfig.clientId = clientId;
      saveGdriveConfig();
      showErr("");
      showOk("Opening Google Drive sign-in in this tab...");
      try {
        startDriveRedirectOAuth(clientId);
      } catch (err) {
        showErr(err && err.message ? err.message : "Could not start Google Drive sign-in.");
      }
    });

    btnGdriveBackup.addEventListener("click", async () => {
      if (!hasAnyUserStudyData()) {
        showErr("No study data found in this browser yet to back up.");
        return;
      }
      const res = await uploadToGoogleDrive({ reason: "manual" });
      if (res.ok) {
        const shortSha = res.sha256 ? res.sha256.slice(0, 10) : "verified";
        showOk(`Backed up ${res.modules} modules to Google Drive (SHA-256 ${shortSha}…)${res.snapshotCreated ? " + daily snapshot." : "."}`);
        if (historyDetails.open || gdriveSnapshotsLoadedOnce) {
          loadDriveSnapshots();
        }
      } else if (!res.authExpired && !res.busy) {
        showErr(res.error || "Google Drive backup failed.");
      }
    });

    btnGdriveRestore.addEventListener("click", async () => {
      if (!gdriveHasLiveToken()) {
        gdriveMarkPaused();
        showErr("Drive paused — click Reconnect Google Drive first.");
        return;
      }
      try {
        const folderId = await gdriveEnsureFolder();
        const remoteMeta = await gdriveFindMainBackup(folderId);
        if (!remoteMeta) {
          showErr(`No ${GDRIVE_BACKUP_FILENAME} found in GATE_2028_Hub yet.`);
          return;
        }
        await previewDriveFileRestore(remoteMeta.id, `Google Drive (${GDRIVE_BACKUP_FILENAME})`, true);
      } catch (err) {
        showErr(err && err.message ? err.message : "Could not read backup from Google Drive.");
      }
    });

    btnGdriveDisconnect.addEventListener("click", () => {
      clearTimeout(gdriveUploadTimer);
      gdriveUploadTimer = null;
      gdrivePendingAutoUpload = false;
      gdriveAccessToken = "";
      gdriveTokenExpiresAtMs = 0;
      gdriveState = "disconnected";
      gdriveStatusNote = "";
      gdriveSnapshotsLoadedOnce = false;
      historyDetails.open = false;
      setStatus(config.enabled ? "Cloud synced" : "Saved locally", config.enabled ? "ok" : "muted");
      renderGdriveSection();
      showOk("Disconnected Google Drive (in-memory token cleared; browser data untouched).");
    });

    historyDetails.addEventListener("toggle", () => {
      if (historyDetails.open) {
        loadDriveSnapshots();
      }
    });

    btnHistoryRefresh.addEventListener("click", () => {
      loadDriveSnapshots();
    });

    historyListEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-restore-drive-id]");
      if (!btn) return;
      previewDriveFileRestore(btn.dataset.restoreDriveId, `Drive Snapshot: ${btn.dataset.restoreDriveName || "backup"}`, false);
    });

    // ---- Manual Local File Backup / Restore ----
    btnDownloadFull.addEventListener("click", async () => {
      const bundle = await buildVerifiedBundleObject("gate-2028-hub-web");
      const dateStr = getLocalDateKey();
      downloadJsonFile(`gate-2028-full-backup-${dateStr}.json`, bundle);
      recordBackupSuccess();
      const shortSha = bundle.sha256 ? bundle.sha256.slice(0, 10) : "ready";
      showOk(`Downloaded full backup (${Object.keys(bundle.data).length} modules · SHA-256 ${shortSha}…).`);
    });

    btnRestoreFull.addEventListener("click", () => {
      inputRestoreFile.value = "";
      inputRestoreFile.click();
    });

    inputRestoreFile.addEventListener("change", async () => {
      const file = inputRestoreFile.files && inputRestoreFile.files[0];
      if (!file) return;
      if (file.size > MAX_BACKUP_FILE_BYTES) {
        showErr("Backup file is too large (> 4 MB).");
        return;
      }
      let parsedRes;
      try {
        parsedRes = parseSafeJson(await file.text());
      } catch {
        showErr("Selected file is not valid JSON.");
        return;
      }
      if (!parsedRes.value || typeof parsedRes.value !== "object" || Array.isArray(parsedRes.value)) {
        showErr("Backup file must contain a JSON object.");
        return;
      }
      try {
        const bundleInfo = await verifyAndSummarizeBundle(parsedRes.value, parsedRes.strippedKeys, file.name);
        renderRestorePreview(bundleInfo);
        showErr("");
        showOk("");
      } catch (err) {
        showErr(err && err.message ? err.message : "Could not read backup file.");
      }
    });

    btnRestoreCancel.addEventListener("click", () => {
      pendingRestoreBundle = null;
      restorePreviewEl.hidden = true;
    });

    btnRestoreConfirm.addEventListener("click", () => {
      if (!pendingRestoreBundle || !pendingRestoreBundle.data) return;
      const appliedKeys = applyBundleDataToLocal(pendingRestoreBundle.data, pendingRestoreBundle.timestamps);
      const fromMain = Boolean(pendingRestoreBundle.fromGdriveMain);
      const restoredSha = pendingRestoreBundle.computedSha || "";
      const restoredModTime = pendingRestoreBundle.driveModifiedTime || "";
      pendingRestoreBundle = null;
      restorePreviewEl.hidden = true;
      btnRestoreUndo.hidden = false;

      if (fromMain) {
        const nowMs = Date.now();
        if (restoredModTime) gdriveConfig.lastModifiedTime = restoredModTime;
        gdriveConfig.lastSyncMs = nowMs;
        if (restoredSha) gdriveConfig.lastChecksum = restoredSha;
        saveGdriveConfig();
        recordBackupSuccess(nowMs);
        gdriveState = gdriveHasLiveToken() ? "connected" : gdriveState;
        gdriveStatusNote = `Restored from Drive · ${formatDateTimeShort(nowMs)}`;
        setStatus("Drive synced", "ok");
        renderGdriveSection();
      }

      showOk(`Restored ${appliedKeys.join(", ")}. Previous data saved for Undo.`);
      notifyUser(`Restored ${appliedKeys.length} modules from backup`);
    });

    btnRestoreUndo.addEventListener("click", () => {
      if (!lastPreRestoreBackup) {
        lastPreRestoreBackup = loadPreRestoreSnapshotFromStorage();
      }
      if (!lastPreRestoreBackup) return;
      const nowMs = Date.now();
      for (const [ak, entry] of Object.entries(lastPreRestoreBackup)) {
        if (!KEY_MAP[ak]) continue;
        if (entry && entry.existed && typeof entry.raw === "string") {
          localStorage.setItem(KEY_MAP[ak], entry.raw);
          try { localStorage.setItem(`${KEY_MAP[ak]}_bak`, entry.raw); } catch {}
          setLocalTs(ak, nowMs);
          if (typeof onRemoteHandlers[ak] === "function") {
            try { onRemoteHandlers[ak](JSON.parse(entry.raw)); } catch {}
          }
          if (config.enabled && !authFailed) {
            try { pushNow(ak, JSON.parse(entry.raw), true); } catch {}
          }
        } else {
          localStorage.removeItem(KEY_MAP[ak]);
          try { localStorage.removeItem(`${KEY_MAP[ak]}_bak`); } catch {}
          localStorage.removeItem(TS_PREFIX + ak);
          if (typeof onRemoteHandlers[ak] === "function") {
            onRemoteHandlers[ak](null);
          }
        }
        try { localStorage.removeItem(`${KEY_MAP[ak]}_pre_restore_bak`); } catch {}
      }
      try { localStorage.removeItem(PRE_RESTORE_META_KEY); } catch {}
      lastPreRestoreBackup = null;
      btnRestoreUndo.hidden = true;
      if (gdriveHasLiveToken() && gdriveConfig.autoSync) {
        scheduleGdriveUpload();
      } else if (gdriveState === "paused") {
        setGdrivePendingUpload(true);
      }
      showOk("Undid last restore and recovered previous local state.");
      notifyUser("Undid last restore");
    });

    // ---- Optional Render / Neon + Google Sign-In + Web Push ----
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
        renderGdriveSection();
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
        renderGdriveSection();
        renderGoogleSection();
        renderPushSection();
        return;
      }
      await fetchPublicConfig(base);
      renderGdriveSection(); // auto-prefill publicConfig.googleClientId if present
      await fetchCurrentUser(base);
      await fetchPermanentGdriveStatus(base);
      await fetchPushStatus(base);
      renderGdriveSection();
      renderGoogleSection();
      renderPushSection();
    }

    async function bootstrapPermanentGdriveIfEnabled(forceUpload = false) {
      if (!config.apiBase || !isValidApiBase(config.apiBase)) return;
      if (!config.enabled && !forceUpload) return;
      await fetchPublicConfig(config.apiBase);
      if (!publicConfig.gdrivePermanentEnabled) {
        renderGdriveSection();
        return;
      }
      if (!config.accessKey && !sessionToken && !googleUser) {
        await fetchCurrentUser(config.apiBase);
      }
      if (!hasRenderAuth()) {
        renderGdriveSection();
        return;
      }
      const res = await refreshPermanentGdriveToken();
      if (res.ok) {
        if (getGdrivePendingUpload() || forceUpload) {
          if (hasAnyUserStudyData()) {
            await uploadToGoogleDrive({ reason: "auto-permanent" });
          }
        }
      } else {
        renderGdriveSection();
      }
    }

    openSyncModalFn = () => {
      document.getElementById("sync-enabled").checked = config.enabled;
      document.getElementById("sync-api-base").value = config.apiBase;
      document.getElementById("sync-access-key").value = config.accessKey;
      document.getElementById("btn-pwa-install").hidden = !deferredInstallPrompt;
      gdriveClientInput.value = gdriveConfig.clientId || (
        publicConfig.googleClientId && GDRIVE_CLIENT_ID_RE.test(publicConfig.googleClientId)
          ? publicConfig.googleClientId
          : ""
      );
      pendingRestoreBundle = null;
      restorePreviewEl.hidden = true;
      historyDetails.open = false;
      dialog.querySelector("#sync-optional-details").open = false;
      showErr("");
      showOk("");
      updateFreshnessDisplay();
      renderGdriveSection();
      renderGoogleSection();
      renderPushSection();
      if (!dialog.open) dialog.showModal();
      loadGoogleIdentityScript();
      refreshModalRemoteState();
    };

    const indicator = document.getElementById("save-indicator");
    if (indicator) {
      indicator.title = "Click to configure Google Drive Cloud Backup & Sync";
      indicator.setAttribute("role", "button");
      indicator.tabIndex = 0;
      indicator.addEventListener("click", openSyncModalFn);
      indicator.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openSyncModalFn();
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
        throw new Error((data && data.error) || "Could not save push subscription.");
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
      const rawClientId = gdriveClientInput.value.trim();
      if (rawClientId && !GDRIVE_CLIENT_ID_RE.test(rawClientId)) {
        showErr("Google OAuth Client ID must end in .apps.googleusercontent.com (never a client secret).");
        return;
      }

      const enabled = document.getElementById("sync-enabled").checked;
      const apiBase = document.getElementById("sync-api-base").value.trim().replace(/\/+$/, "");
      const accessKey = document.getElementById("sync-access-key").value.trim();

      if (enabled && !isValidApiBase(apiBase)) {
        showErr("Remote Backend API URL must use https:// (http:// is allowed only for localhost / 127.0.0.1).");
        return;
      }

      showErr("");
      gdriveConfig.clientId = rawClientId;
      gdriveConfig.autoSync = gdriveAutoToggle.checked;
      saveGdriveConfig();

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
      } else if (gdriveState === "connected" && gdriveHasLiveToken()) {
        setStatus("Drive synced", "ok");
      } else if (gdriveState === "paused") {
        setStatus("Drive paused", "warn");
      } else {
        setStatus("Saved locally", "muted");
      }
    });

    let gdriveJustLinked = false;
    if (gdriveRedirectNotice) {
      const notice = gdriveRedirectNotice;
      gdriveRedirectNotice = null;
      if (notice.type === "linked") {
        gdriveJustLinked = true;
        gdrivePermanentLinked = true;
        gdrivePermanentNeedsReconnect = false;
        notifyUser("Permanent Google Drive sync linked (no hourly expiry)!");
        showOk("Permanent Google Drive sync linked — automatic background backups enabled.");
      } else {
        const msg = `Could not link permanent Google Drive sync (${notice.reason || "oauth_error"}).`;
        notifyUser(msg);
        showErr(msg);
      }
    }

    if (gdrivePendingReconcile && gdriveHasLiveToken()) {
      gdrivePendingReconcile = false;
      if (!dialog.open) dialog.showModal();
      loadGoogleIdentityScript();
      reconcileDriveWithActiveToken();
    } else if (gdriveRedirectError) {
      const msg = gdriveRedirectError;
      gdriveRedirectError = "";
      if (!dialog.open) dialog.showModal();
      showErr(msg);
    } else if (config.enabled || gdriveJustLinked) {
      bootstrapPermanentGdriveIfEnabled(gdriveJustLinked);
    }
  }

  window.addEventListener("online", () => {
    if (gdriveState === "connected" && (gdriveHasLiveToken() || canUsePermanentGdrive()) && gdriveConfig.autoSync) {
      scheduleGdriveUpload();
    }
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

  // Register Service Worker for offline PWA install, safe updates + Web Push
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (swUserApprovedReload && !swReloading) {
        swReloading = true;
        window.location.reload();
      }
    });
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").then((reg) => {
        if (!reg) return;
        if (reg.waiting && navigator.serviceWorker.controller) {
          showUpdateToast(reg.waiting);
        }
        reg.addEventListener("updatefound", () => {
          const installing = reg.installing;
          if (!installing) return;
          installing.addEventListener("statechange", () => {
            if (installing.state === "installed" && navigator.serviceWorker.controller) {
              showUpdateToast(installing);
            }
          });
        });
      }).catch(() => {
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

  consumeGdrivePermanentReturnParam();
  consumeGdriveRedirectToken();

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", injectSyncUI);
  } else {
    injectSyncUI();
  }

  window.GateSchedule = {
    STORAGE_KEY: KEY_MAP.schedule,
    sanitizeState: sanitizeScheduleState,
    sanitizeItem: sanitizeScheduleItem,
    mergeStates: mergeScheduleStates,
    readState: readLocalScheduleState,
    getUpcoming: getUpcomingScheduleItems,
    getNextItem: () => getUpcomingScheduleItems(1)[0] || null,
  };

  window.GateSync = {
    register,
    push,
    pullAndReconcile,
    flush,
    getVersion,
    canonicalJsonString,
    verifyAndSummarizeBundle,
    buildVerifiedBundleObject,
    sanitizeScheduleState,
    mergeScheduleStates,
    sanitizePyqState: sanitizePyqStateSync,
    mergePyqStates: mergePyqStatesSync,
    getDriveStatus,
    syncDriveNow,
    DRIVE_ONLY_KEYS: Array.from(DRIVE_ONLY_KEYS),
  };
})();
