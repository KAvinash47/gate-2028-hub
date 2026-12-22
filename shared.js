/* GATE 2028 Hub — Shared Theme, Mobile Bottom Nav, Undo Helper, FacePrep Reminder & Cross-Page Readers */
(() => {
  "use strict";

  const THEME_KEY = "gate2028_theme";
  const FACEPREP_DISMISS_KEY = "gate2028_faceprep_dismissed";
  const STORAGE_KEYS = {
    planner: "gate_2028_planner_state_v1",
    tracker: "gate_2028_daily_tracker_v1",
    syllabus: "gate_2028_syllabus_v1",
  };
  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  const PLANNER_ID_MAP = {
    cn: ["cn"],
    cds: ["cprog", "ds"],
    dm: ["dm"],
    em: ["em"],
    dl: ["dl"],
    algo: ["algo"],
    dbms: ["dbms"],
    coa: ["coa"],
    toc: ["toc"],
    os: ["os"],
    cd: ["cd"],
    ga: ["ga"],
    eng: ["ga"],
  };

  function escapeHtml(str) {
    return String(str ?? "").replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[ch]));
  }

  function toDateKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function parseDateKey(key) {
    if (!SAFE_DATE_RE.test(String(key || ""))) return new Date();
    const [y, m, d] = key.split("-").map(Number);
    return new Date(y, m - 1, d);
  }

  function addDaysToKey(key, n) {
    const d = parseDateKey(key);
    d.setDate(d.getDate() + n);
    return toDateKey(d);
  }

  function daysBetween(fromKey, toKey) {
    const a = parseDateKey(fromKey);
    const b = parseDateKey(toKey);
    return Math.round((b.getTime() - a.getTime()) / 86400000);
  }

  function fmtHrs(val) {
    const n = Number(val) || 0;
    return `${n.toFixed(1).replace(/\.0$/, "")}h`;
  }

  // ---- Theme Manager (runs synchronously before first paint to prevent FOUC) ----
  function resolveInitialTheme() {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      if (saved === "dark" || saved === "light") return saved;
    } catch {
      // ignore storage errors
    }
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function applyTheme(theme) {
    const t = theme === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = t;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", t === "dark" ? "#121210" : "#161614");
    document.querySelectorAll(".theme-toggle-btn").forEach((btn) => {
      btn.setAttribute("aria-label", t === "dark" ? "Switch to light mode" : "Switch to dark mode");
      btn.title = t === "dark" ? "Switch to light mode" : "Switch to dark mode";
      btn.setAttribute("aria-pressed", t === "dark" ? "true" : "false");
    });
  }

  function toggleTheme() {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // ignore
    }
    applyTheme(next);
  }

  applyTheme(resolveInitialTheme());

  window.addEventListener("storage", (e) => {
    if (e.key === THEME_KEY && (e.newValue === "dark" || e.newValue === "light")) {
      applyTheme(e.newValue);
    }
  });

  // ---- Safe Cross-Page State Readers ----
  function safeReadJson(key) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function readPlannerState() {
    const p = safeReadJson(STORAGE_KEYS.planner);
    if (!p || !Array.isArray(p.subjects) || !Array.isArray(p.months)) return null;
    return p;
  }

  function readTrackerState() {
    const t = safeReadJson(STORAGE_KEYS.tracker);
    if (!t || !t.settings || !t.logs || typeof t.logs !== "object") return null;
    return t;
  }

  function readSyllabusState() {
    const s = safeReadJson(STORAGE_KEYS.syllabus);
    if (!s || !Array.isArray(s.subjects)) return null;
    return s;
  }

  function parseMonthLabelToYm(label) {
    if (typeof label !== "string") return "";
    const parts = label.trim().split(/\s+/);
    if (parts.length < 2) return "";
    const mMap = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
    const mm = mMap[parts[0].slice(0, 3).toLowerCase()];
    const yy = parts[1].length === 2 ? `20${parts[1]}` : parts[1];
    return mm && /^\d{4}$/.test(yy) ? `${yy}-${mm}` : "";
  }

  function getActiveRoadmapMonth(planner) {
    if (!planner || !Array.isArray(planner.months) || planner.months.length === 0) return null;
    const nowYm = toDateKey().slice(0, 7);
    const enriched = planner.months.map((m) => ({
      month: m,
      ym: m.id && /^m-\d{4}-\d{2}$/.test(m.id) ? m.id.slice(2) : parseMonthLabelToYm(m.label),
      hasSubjects: Array.isArray(m.slots) && m.slots.some(Boolean),
    }));
    const exact = enriched.find((x) => x.ym === nowYm);
    if (exact && exact.hasSubjects) return exact;
    const nextWithSub = enriched.find((x) => x.ym >= nowYm && x.hasSubjects);
    if (nextWithSub) return nextWithSub;
    return enriched.find((x) => x.hasSubjects) || enriched[0] || null;
  }

  function detectExamPhase() {
    const planner = readPlannerState();
    if (!planner) return null;
    const nowYm = toDateKey().slice(0, 7);
    for (const m of planner.months) {
      const ym = m.id && /^m-\d{4}-\d{2}$/.test(m.id) ? m.id.slice(2) : parseMonthLabelToYm(m.label);
      if (ym === nowYm && m.tagType === "exam") {
        return { label: m.label, tag: m.tag || "Exams", ym };
      }
    }
    return null;
  }

  function getSyllabusIdsForPlannerId(plannerId) {
    const out = [];
    for (const [sylId, pIds] of Object.entries(PLANNER_ID_MAP)) {
      if (pIds.includes(plannerId)) out.push(sylId);
    }
    return out;
  }

  function computeSubjectProgressForPlannerId(plannerId, syllabusOverride) {
    const syl = syllabusOverride || readSyllabusState();
    if (!syl || !Array.isArray(syl.subjects)) return null;
    const sylIds = getSyllabusIdsForPlannerId(plannerId);
    if (sylIds.length === 0) return null;

    let doneChecks = 0;
    let totalChecks = 0;
    let doneCh = 0;
    let totalCh = 0;
    for (const sub of syl.subjects) {
      if (!sylIds.includes(sub.id)) continue;
      for (const c of sub.chapters || []) {
        if (c.level === "grey") continue;
        totalCh++;
        totalChecks += 3;
        if (c.lec) doneChecks++;
        if (c.notes) doneChecks++;
        if (c.pyq) doneChecks++;
        if (c.lec && c.notes && c.pyq) doneCh++;
      }
    }
    if (totalChecks === 0) return null;
    return {
      pct: Math.round((doneChecks / totalChecks) * 100),
      doneCh,
      totalCh,
      doneChecks,
      totalChecks,
    };
  }

  function normalizeTitle(str) {
    return String(str || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  }

  function computeChapterActivityMap(trackerOverride) {
    const tracker = trackerOverride || readTrackerState();
    const byChapter = {};
    const bySubject = {};
    if (!tracker || !tracker.logs) return { byChapter, bySubject };

    for (const key of Object.keys(tracker.logs)) {
      if (FORBIDDEN_KEYS.has(key) || !SAFE_DATE_RE.test(key)) continue;
      const entry = tracker.logs[key];
      if (!entry || !Array.isArray(entry.sessions)) continue;
      for (const s of entry.sessions) {
        const hrs = Math.max(0, Number(s.hours) || 0);
        const ts = Number(s.ts) || parseDateKey(key).getTime();
        const subKey = normalizeTitle(s.subject);
        if (subKey) {
          if (!bySubject[subKey]) bySubject[subKey] = { hours: 0, lastKey: "", lastTs: 0 };
          bySubject[subKey].hours += hrs;
          if (ts >= bySubject[subKey].lastTs) {
            bySubject[subKey].lastTs = ts;
            bySubject[subKey].lastKey = key;
          }
        }
        const chKey = normalizeTitle(s.chapter);
        if (chKey) {
          if (!byChapter[chKey]) byChapter[chKey] = { hours: 0, lastKey: "", lastTs: 0 };
          byChapter[chKey].hours += hrs;
          if (ts >= byChapter[chKey].lastTs) {
            byChapter[chKey].lastTs = ts;
            byChapter[chKey].lastKey = key;
          }
        }
      }
    }
    return { byChapter, bySubject };
  }

  function computeReadinessScore(syllabusOverride, trackerOverride) {
    const syl = syllabusOverride || readSyllabusState();
    const activity = computeChapterActivityMap(trackerOverride);
    const todayKey = toDateKey();
    if (!syl || !Array.isArray(syl.subjects) || syl.subjects.length === 0) {
      return { score: 0, completedPct: 0, totalMarks: 0 };
    }

    let totalMarks = 0;
    let weightedSum = 0;
    let doneChecks = 0;
    let totalChecks = 0;

    for (const sub of syl.subjects) {
      const marks = Math.max(0, Number(sub.marks) || 0);
      totalMarks += marks;
      const chapters = (sub.chapters || []).filter((c) => c.level !== "grey");
      if (chapters.length === 0) continue;

      let subChecks = 0;
      let subTotal = chapters.length * 3;
      let freshFactor = 0;
      let touchedCount = 0;

      for (const c of chapters) {
        if (c.lec) subChecks++;
        if (c.notes) subChecks++;
        if (c.pyq) subChecks++;

        const chAct = activity.byChapter[normalizeTitle(c.title)];
        const lastDate = (c.srs && SAFE_DATE_RE.test(c.srs.lastReviewed) ? c.srs.lastReviewed : "")
          || (chAct ? chAct.lastKey : "");
        if (c.lec || c.notes || c.pyq) {
          touchedCount++;
          if (lastDate) {
            const age = Math.max(0, daysBetween(lastDate, todayKey));
            freshFactor += age <= 7 ? 1.0 : age <= 16 ? 0.88 : age <= 30 ? 0.75 : 0.62;
          } else {
            freshFactor += 0.8;
          }
        }
      }

      doneChecks += subChecks;
      totalChecks += subTotal;
      const completion = subTotal > 0 ? subChecks / subTotal : 0;
      const avgFreshness = touchedCount > 0 ? freshFactor / touchedCount : 1.0;
      weightedSum += marks * completion * avgFreshness;
    }

    const score = totalMarks > 0 ? Math.min(100, Math.round((weightedSum / totalMarks) * 100)) : 0;
    const completedPct = totalChecks > 0 ? Math.round((doneChecks / totalChecks) * 100) : 0;
    return { score, completedPct, totalMarks };
  }

  function computeNextBestAction(plannerOverride, syllabusOverride) {
    const planner = plannerOverride || readPlannerState();
    const syl = syllabusOverride || readSyllabusState();
    if (!syl || !Array.isArray(syl.subjects) || syl.subjects.length === 0) return null;

    const candidateSylIds = [];
    let monthLabel = "";
    let plannerSubjectNameBySylId = {};

    if (planner) {
      const activeMonth = getActiveRoadmapMonth(planner);
      if (activeMonth && activeMonth.month) {
        monthLabel = activeMonth.month.label || "";
        const subMap = new Map(planner.subjects.map((s) => [s.id, s]));
        for (const pid of activeMonth.month.slots || []) {
          if (!pid) continue;
          const pSub = subMap.get(pid);
          for (const sylId of getSyllabusIdsForPlannerId(pid)) {
            if (!candidateSylIds.includes(sylId)) candidateSylIds.push(sylId);
            if (pSub && !plannerSubjectNameBySylId[sylId]) plannerSubjectNameBySylId[sylId] = pSub.name;
          }
        }
      }
    }

    const orderedSubjects = [
      ...candidateSylIds.map((id) => syl.subjects.find((s) => s.id === id)).filter(Boolean),
      ...syl.subjects.filter((s) => !candidateSylIds.includes(s.id)),
    ];

    for (const sub of orderedSubjects) {
      const chapters = (sub.chapters || []).filter((c) => c.level !== "grey");
      for (const c of chapters) {
        if (!c.lec || !c.notes || !c.pyq) {
          const step = !c.lec ? "Lecture" : !c.notes ? "Notes" : "PYQ";
          const estMin = step === "Lecture" ? 45 : step === "Notes" ? 25 : 35;
          const trackerSubject = plannerSubjectNameBySylId[sub.id] || sub.name.replace(/\s*\(.*\)\s*$/, "");
          const params = new URLSearchParams({
            start: "1",
            subject: trackerSubject,
            chapter: c.title,
            mode: "pomo50",
          });
          return {
            subjectId: sub.id,
            subjectName: sub.name,
            trackerSubject,
            chapterId: c.id,
            chapterTitle: c.title,
            step,
            estMin,
            monthLabel: candidateSylIds.includes(sub.id) ? monthLabel : "",
            url: `tracker.html?${params.toString()}`,
          };
        }
      }
    }
    return null;
  }

  // ---- Reusable Undo Manager (Ctrl+Z / Cmd+Z + floating Undo toast, 8s window) ----
  function createUndoManager({ getSnapshot, applySnapshot, buttonEl, toastEl, showToastFn }) {
    const stack = [];
    let toastTimer = null;

    function updateButton() {
      if (buttonEl) buttonEl.disabled = stack.length === 0;
    }

    function push(label = "Last change") {
      try {
        stack.push({ data: getSnapshot(), label });
        if (stack.length > 25) stack.shift();
        updateButton();
      } catch {
        // ignore snapshot errors
      }
    }

    function undo() {
      if (stack.length === 0) return false;
      const item = stack.pop();
      updateButton();
      applySnapshot(item.data);
      if (typeof showToastFn === "function") {
        showToastFn(`Undid: ${item.label}`);
      } else if (toastEl) {
        toastEl.classList.remove("has-action");
        toastEl.textContent = `Undid: ${item.label}`;
        toastEl.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2600);
      }
      return true;
    }

    function showUndoToast(message) {
      if (!toastEl) return;
      clearTimeout(toastTimer);
      toastEl.innerHTML = "";
      toastEl.classList.add("has-action");
      const textSpan = document.createElement("span");
      textSpan.textContent = message;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "toast-action-btn";
      btn.textContent = "Undo";
      btn.addEventListener("click", () => {
        clearTimeout(toastTimer);
        toastEl.classList.remove("has-action");
        undo();
      });
      toastEl.appendChild(textSpan);
      toastEl.appendChild(btn);
      toastEl.hidden = false;
      toastTimer = setTimeout(() => {
        toastEl.hidden = true;
        toastEl.classList.remove("has-action");
      }, 8000);
    }

    if (buttonEl) buttonEl.addEventListener("click", undo);

    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        if (e.target && e.target.closest && e.target.closest("input, textarea, select, [contenteditable]")) return;
        if (stack.length > 0) {
          e.preventDefault();
          undo();
        }
      }
    });

    updateButton();
    return { push, undo, showUndoToast, canUndo: () => stack.length > 0 };
  }

  // ---- Mobile Bottom Tab Bar & Saturday FacePrep Pill ----
  function initSharedDOM() {
    applyTheme(document.documentElement.dataset.theme || resolveInitialTheme());

    document.querySelectorAll(".theme-toggle-btn").forEach((btn) => {
      btn.addEventListener("click", toggleTheme);
    });

    // Inject Mobile Bottom Tab Bar (<=660px)
    if (!document.querySelector(".mobile-bottom-nav")) {
      const path = (location.pathname || "").toLowerCase();
      const active = path.includes("tracker") ? "tracker" : path.includes("syllabus") ? "syllabus" : "roadmap";
      const nav = document.createElement("nav");
      nav.className = "mobile-bottom-nav";
      nav.setAttribute("aria-label", "Mobile navigation");
      nav.innerHTML = `
        <a href="index.html" class="mobile-tab-link${active === "roadmap" ? " is-active" : ""}"${active === "roadmap" ? ' aria-current="page"' : ""}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"></rect><line x1="3" y1="10" x2="21" y2="10"></line><line x1="9" y1="4" x2="9" y2="20"></line></svg>
          <span>Roadmap</span>
        </a>
        <a href="tracker.html" class="mobile-tab-link${active === "tracker" ? " is-active" : ""}"${active === "tracker" ? ' aria-current="page"' : ""}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15 14"></polyline></svg>
          <span>Tracker</span>
        </a>
        <a href="syllabus.html" class="mobile-tab-link${active === "syllabus" ? " is-active" : ""}"${active === "syllabus" ? ' aria-current="page"' : ""}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 11l3 3L22 4"></path><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>
          <span>Syllabus</span>
        </a>
      `;
      document.body.appendChild(nav);
    }

    // Subtle Saturday FacePrep reminder pill (only Saturdays 10:00 AM–12:00 PM)
    const now = new Date();
    const todayKey = toDateKey(now);
    const isSatWindow = now.getDay() === 6 && now.getHours() >= 10 && now.getHours() < 12;
    let dismissedToday = false;
    try {
      dismissedToday = localStorage.getItem(FACEPREP_DISMISS_KEY) === todayKey;
    } catch {
      dismissedToday = false;
    }
    if (isSatWindow && !dismissedToday) {
      const pill = document.createElement("div");
      pill.className = "faceprep-pill";
      pill.setAttribute("role", "status");
      pill.innerHTML = `<span>Saturday FacePrep assessment window (10:00 AM–12:00 PM)</span><button type="button" class="faceprep-dismiss" aria-label="Dismiss reminder for today">&times;</button>`;
      pill.querySelector(".faceprep-dismiss").addEventListener("click", () => {
        try {
          localStorage.setItem(FACEPREP_DISMISS_KEY, todayKey);
        } catch {
          // ignore
        }
        pill.remove();
      });
      document.body.appendChild(pill);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initSharedDOM);
  } else {
    initSharedDOM();
  }

  window.GateShared = {
    STORAGE_KEYS,
    PLANNER_ID_MAP,
    FORBIDDEN_KEYS,
    SAFE_DATE_RE,
    escapeHtml,
    toDateKey,
    parseDateKey,
    addDaysToKey,
    daysBetween,
    fmtHrs,
    toggleTheme,
    applyTheme,
    readPlannerState,
    readTrackerState,
    readSyllabusState,
    detectExamPhase,
    computeSubjectProgressForPlannerId,
    computeChapterActivityMap,
    computeReadinessScore,
    computeNextBestAction,
    normalizeTitle,
    createUndoManager,
  };
})();
