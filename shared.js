/* GATE 2028 Hub — Shared Theme, Mobile Bottom Nav, Undo Helper, FacePrep Reminder & Cross-Page Readers */
(() => {
  "use strict";

  const THEME_KEY = "gate2028_theme";
  const FACEPREP_DISMISS_KEY = "gate2028_faceprep_dismissed";
  const STORAGE_KEYS = {
    planner: "gate_2028_planner_state_v1",
    tracker: "gate_2028_daily_tracker_v1",
    syllabus: "gate_2028_syllabus_v1",
    mocks: "gate2028_mocks_v1",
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

  function readMocksState() {
    const m = safeReadJson(STORAGE_KEYS.mocks);
    if (!m || !Array.isArray(m.mocks)) return null;
    return m;
  }

  let sharedToastTimer = null;
  function showToast(message) {
    const toast = document.getElementById("toast");
    if (!toast) return;
    clearTimeout(sharedToastTimer);
    toast.classList.remove("has-action");
    toast.textContent = String(message ?? "");
    toast.hidden = false;
    sharedToastTimer = setTimeout(() => {
      toast.hidden = true;
    }, 3200);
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

  // ---- Command Palette (Ctrl+K / Cmd+K) ----
  const CMDK_ICONS = {
    page: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>',
    action: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>',
    subject: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>',
    chapter: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 11 12 14 22 4"></polyline><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"></path></svg>',
    formula: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"></path><path d="M9 3h6"></path><path d="M10 7l-3 14"></path><path d="M15 11l5 5"></path><path d="M20 11l-5 5"></path></svg>',
  };

  function getCommandItems() {
    const items = [];
    const path = (location.pathname || "").toLowerCase();
    const isTracker = path.includes("tracker");

    // Pages
    items.push(
      { group: "Pages", icon: "page", label: "Roadmap", subtitle: "Monthly schedule & subject bank", keywords: "index home planner schedule months", run: () => { location.href = "index.html"; } },
      { group: "Pages", icon: "page", label: "Daily tracker", subtitle: "Focus timer, heatmap & backlog", keywords: "tracker study log timer pomodoro heatmap", run: () => { location.href = "tracker.html"; } },
      { group: "Pages", icon: "page", label: "Syllabus", subtitle: "GATE '27 chapters, SRS & notes", keywords: "syllabus checklist chapters srs pyq", run: () => { location.href = "syllabus.html"; } },
      { group: "Pages", icon: "page", label: "Mock FLTs", subtitle: "Full-length test scores & error analysis", keywords: "mocks flt test analyzer scores accuracy", run: () => { location.href = "mocks.html"; } },
      { group: "Pages", icon: "page", label: "PYQ Machine", subtitle: "CBT runner, virtual calculator & PYQ bank", keywords: "pyq cbt practice sheet virtual calculator gateoverflow", run: () => { location.href = "mocks.html?tab=pyq"; } }
    );

    // Quick Actions
    const undoBtn = document.getElementById("btn-undo");
    const isDark = document.documentElement.dataset.theme === "dark";
    items.push(
      {
        group: "Quick Actions",
        icon: "action",
        label: "Toggle Dark Mode",
        subtitle: isDark ? "Switch to warm paper light mode" : "Switch to architectural dark mode",
        keywords: "theme light dark appearance night",
        run: () => { toggleTheme(); showToast(document.documentElement.dataset.theme === "dark" ? "Dark mode enabled" : "Light mode enabled"); },
      },
      {
        group: "Quick Actions",
        icon: "action",
        label: "Start 50/10 Pomodoro",
        subtitle: "Open tracker & start 50 min focus block",
        keywords: "focus timer pomodoro 50 10 deep work",
        run: () => { location.href = "tracker.html?start=1&mode=pomo50"; },
      },
      {
        group: "Quick Actions",
        icon: "action",
        label: "Start 25/5 Pomodoro",
        subtitle: "Open tracker & start 25 min sprint",
        keywords: "focus timer pomodoro 25 5 quick sprint",
        run: () => { location.href = "tracker.html?start=1&mode=pomo25"; },
      },
      {
        group: "Quick Actions",
        icon: "action",
        label: "Start Flowtime",
        subtitle: "Open tracker & start open-ended flow timer",
        keywords: "focus timer flow flowtime stopwatch",
        run: () => { location.href = "tracker.html?start=1&mode=flow"; },
      },
      {
        group: "Quick Actions",
        icon: "action",
        label: "Open Weekly Review",
        subtitle: "Sunday Audit & Pivot summary",
        keywords: "review weekly sunday audit pivot reflection",
        run: () => {
          const btn = document.getElementById("btn-weekly-review");
          if (isTracker && btn) btn.click();
          else location.href = "tracker.html?open=review";
        },
      },
      {
        group: "Quick Actions",
        icon: "action",
        label: "Cloud Sync Settings",
        subtitle: "Configure Render + Neon sync & PWA install",
        keywords: "sync cloud neon render backup settings install",
        run: () => {
          const ind = document.getElementById("save-indicator");
          if (ind) ind.click();
        },
      },
      {
        group: "Quick Actions",
        icon: "action",
        label: "Open Formula Vault",
        subtitle: "Saved formulas, trap rules & PYQ refs",
        keywords: "formula vault cheatsheet short notes trap rules revision",
        run: () => { location.href = "syllabus.html?vault=1"; },
      },
      {
        group: "Quick Actions",
        icon: "action",
        label: "Marks ROI & Finish Projection",
        subtitle: "Study time share vs GATE marks weightage",
        keywords: "roi marks weightage projection finish date pace velocity",
        run: () => { location.href = "tracker.html#roi-card"; },
      },
      {
        group: "Quick Actions",
        icon: "action",
        label: "Print Revision Booklet (PDF)",
        subtitle: "Clean ink-friendly formula & notes cheatsheet",
        keywords: "print pdf booklet cheatsheet export formula vault",
        run: () => { location.href = "syllabus.html?vault=1&print=1"; },
      },
      {
        group: "Quick Actions",
        icon: "action",
        label: "Undo Last Action",
        subtitle: undoBtn && !undoBtn.disabled ? "Revert most recent change (Ctrl+Z)" : "Nothing to undo on this page",
        keywords: "undo revert restore ctrl z",
        run: () => {
          if (undoBtn && !undoBtn.disabled) undoBtn.click();
          else showToast("Nothing to undo on this page.");
        },
      }
    );

    // Subjects (Syllabus + Roadmap deduped)
    const seenSub = new Set();
    const syl = readSyllabusState();
    if (syl && Array.isArray(syl.subjects)) {
      for (const sub of syl.subjects) {
        if (!sub || typeof sub.name !== "string") continue;
        const name = sub.name.trim();
        if (!name) continue;
        const norm = normalizeTitle(name);
        if (!seenSub.has(norm)) {
          seenSub.add(norm);
          const chCount = Array.isArray(sub.chapters) ? sub.chapters.length : 0;
          const shortKey = String(sub.id || "");
          items.push({
            group: "Subjects",
            icon: "subject",
            label: name,
            subtitle: `${chCount} chapters · Open in Syllabus`,
            keywords: `${shortKey} ${name} subject syllabus`,
            run: () => { location.href = `syllabus.html?q=${encodeURIComponent(name)}`; },
            altRun: () => { location.href = `tracker.html?start=1&subject=${encodeURIComponent(name.replace(/\s*\(.*\)\s*$/, ""))}`; },
          });
        }
      }
    }

    const planner = readPlannerState();
    if (planner && Array.isArray(planner.subjects)) {
      for (const sub of planner.subjects) {
        if (!sub || typeof sub.name !== "string") continue;
        const name = sub.name.trim();
        if (!name) continue;
        const norm = normalizeTitle(name);
        if (!seenSub.has(norm)) {
          seenSub.add(norm);
          const marks = Number(sub.marks);
          items.push({
            group: "Subjects",
            icon: "subject",
            label: name,
            subtitle: `${Number.isFinite(marks) ? `${marks}m · ` : ""}Roadmap subject`,
            keywords: `${String(sub.id || "")} ${name} roadmap subject`,
            run: () => { location.href = `syllabus.html?q=${encodeURIComponent(name)}`; },
            altRun: () => { location.href = `tracker.html?start=1&subject=${encodeURIComponent(name)}`; },
          });
        }
      }
    }

    // Chapters from Syllabus
    if (syl && Array.isArray(syl.subjects)) {
      for (const sub of syl.subjects) {
        if (!sub || !Array.isArray(sub.chapters)) continue;
        const subName = String(sub.name || "").trim();
        const subShort = subName.replace(/\s*\(.*\)\s*$/, "");
        for (const ch of sub.chapters) {
          if (!ch || typeof ch.title !== "string") continue;
          const title = ch.title.trim();
          if (!title) continue;
          const marks = [ch.lec ? "Lec" : "", ch.notes ? "Notes" : "", ch.pyq ? "PYQ" : ""].filter(Boolean);
          const status = marks.length === 3 ? "Done" : marks.length > 0 ? marks.join(" · ") : "Not started";
          items.push({
            group: "Chapters",
            icon: "chapter",
            label: title,
            subtitle: `${subShort} · ${status}`,
            keywords: `${String(sub.id || "")} ${subName} ${title} chapter`,
            run: () => { location.href = `syllabus.html?q=${encodeURIComponent(title)}`; },
            altRun: () => {
              const qp = new URLSearchParams({ start: "1", subject: subShort, chapter: title });
              location.href = `tracker.html?${qp.toString()}`;
            },
          });
          if (Array.isArray(ch.formulaNotes)) {
            for (const fn of ch.formulaNotes) {
              if (!fn || typeof fn !== "object") continue;
              const fLabel = typeof fn.label === "string" ? fn.label.trim() : "";
              const fContent = typeof fn.content === "string" ? fn.content.trim() : "";
              if (!fLabel && !fContent) continue;
              const fRef = typeof fn.pyqRef === "string" ? fn.pyqRef.trim() : "";
              const displayLabel = fLabel || fContent.slice(0, 48);
              const metaBits = [subShort, title, fRef, fn.pinned ? "Pinned" : ""].filter(Boolean);
              items.push({
                group: "Formulas",
                icon: "formula",
                label: displayLabel,
                subtitle: metaBits.join(" · "),
                keywords: `formula vault trap rule ${subName} ${title} ${fLabel} ${fContent} ${fRef}`,
                run: () => {
                  const qp = new URLSearchParams({ vault: "1", q: fLabel || fContent.slice(0, 40) });
                  location.href = `syllabus.html?${qp.toString()}`;
                },
              });
            }
          }
        }
      }
    }

    return items;
  }

  function initCommandPalette() {
    if (document.getElementById("modal-cmdk")) return;

    // Inject compact ⌘K trigger button in header actions on desktop
    const headerActions = document.querySelector(".header-actions");
    let triggerBtn = null;
    if (headerActions && !headerActions.querySelector(".cmdk-trigger")) {
      triggerBtn = document.createElement("button");
      triggerBtn.type = "button";
      triggerBtn.className = "cmdk-trigger";
      triggerBtn.setAttribute("aria-label", "Open command palette (Ctrl+K)");
      triggerBtn.title = "Search & commands (Ctrl+K)";
      triggerBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg><kbd class="cmdk-kbd">⌘K</kbd>`;
      const themeBtn = headerActions.querySelector(".theme-toggle-btn");
      if (themeBtn) headerActions.insertBefore(triggerBtn, themeBtn);
      else headerActions.prepend(triggerBtn);
    }

    const dialog = document.createElement("dialog");
    dialog.id = "modal-cmdk";
    dialog.className = "cmdk-modal";
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("aria-label", "Command palette");
    dialog.innerHTML = `
      <div class="cmdk-shell">
        <div class="cmdk-input-row">
          <svg class="cmdk-search-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
          <input id="cmdk-input" class="cmdk-input" type="text" role="combobox" aria-expanded="true" aria-controls="cmdk-listbox" aria-autocomplete="list" autocomplete="off" spellcheck="false" placeholder="Jump to page, subject, chapter, or action...">
          <kbd class="cmdk-esc">Esc</kbd>
        </div>
        <div id="cmdk-listbox" class="cmdk-list" role="listbox" aria-label="Command results"></div>
        <div class="cmdk-footer">
          <span><kbd>↑↓</kbd> Navigate</span>
          <span><kbd>Enter</kbd> Open</span>
          <span><kbd>Shift+Enter</kbd> Start focus</span>
          <span><kbd>Esc</kbd> Close</span>
        </div>
      </div>
    `;
    document.body.appendChild(dialog);

    const input = dialog.querySelector("#cmdk-input");
    const listEl = dialog.querySelector("#cmdk-listbox");

    let allItems = [];
    let filtered = [];
    let activeIdx = 0;

    function filterItems(query) {
      const q = String(query || "").trim().toLowerCase();
      if (!q) {
        const base = allItems.filter((it) => it.group === "Pages" || it.group === "Quick Actions");
        const subs = allItems.filter((it) => it.group === "Subjects").slice(0, 6);
        return [...base, ...subs];
      }
      const tokens = q.split(/\s+/).filter(Boolean);
      const matches = [];
      for (const it of allItems) {
        const hay = `${it.label} ${it.subtitle} ${it.keywords}`.toLowerCase();
        if (!tokens.every((tk) => hay.includes(tk))) continue;
        let score = 0;
        const lbl = it.label.toLowerCase();
        if (lbl === q) score += 100;
        else if (lbl.startsWith(q)) score += 60;
        else if (lbl.includes(q)) score += 35;
        if (it.group === "Pages") score += 20;
        else if (it.group === "Quick Actions") score += 15;
        else if (it.group === "Subjects") score += 12;
        matches.push({ it, score });
      }
      matches.sort((a, b) => b.score - a.score);
      return matches.slice(0, 32).map((m) => m.it);
    }

    function updateActive() {
      const options = listEl.querySelectorAll(".cmdk-item");
      options.forEach((opt, i) => {
        const active = i === activeIdx;
        opt.classList.toggle("is-active", active);
        opt.setAttribute("aria-selected", active ? "true" : "false");
        if (active) {
          input.setAttribute("aria-activedescendant", opt.id);
          opt.scrollIntoView({ block: "nearest" });
        }
      });
      if (options.length === 0) input.removeAttribute("aria-activedescendant");
    }

    function executeItem(item, useAlt = false) {
      if (!item) return;
      dialog.close();
      if (useAlt && typeof item.altRun === "function") {
        item.altRun();
      } else if (typeof item.run === "function") {
        item.run();
      }
    }

    function renderList() {
      if (filtered.length === 0) {
        listEl.innerHTML = `<div class="cmdk-empty">No matching pages, subjects, chapters, or actions.</div>`;
        input.removeAttribute("aria-activedescendant");
        return;
      }
      const groups = new Map();
      filtered.forEach((it, idx) => {
        if (!groups.has(it.group)) groups.set(it.group, []);
        groups.get(it.group).push({ it, idx });
      });
      const order = ["Pages", "Quick Actions", "Formulas", "Subjects", "Chapters"];
      const parts = [];
      let flatIdx = 0;
      const flatOrder = [];
      for (const g of order) {
        const arr = groups.get(g);
        if (!arr || arr.length === 0) continue;
        parts.push(`<div class="cmdk-group-label" role="presentation">${escapeHtml(g)}</div>`);
        for (const entry of arr) {
          const it = entry.it;
          flatOrder.push(it);
          const idx = flatIdx++;
          const active = idx === activeIdx;
          const iconSvg = CMDK_ICONS[it.icon] || CMDK_ICONS.page;
          parts.push(`
            <div id="cmdk-opt-${idx}" class="cmdk-item${active ? " is-active" : ""}" role="option" aria-selected="${active ? "true" : "false"}" data-idx="${idx}">
              <span class="cmdk-item-icon">${iconSvg}</span>
              <span class="cmdk-item-text">
                <span class="cmdk-item-label">${escapeHtml(it.label)}</span>
                <span class="cmdk-item-sub">${escapeHtml(it.subtitle || "")}</span>
              </span>
              ${it.altRun ? `<span class="cmdk-item-hint">⇧↵ Focus</span>` : ""}
            </div>
          `);
        }
      }
      filtered = flatOrder;
      listEl.innerHTML = parts.join("");
      updateActive();
    }

    function openPalette() {
      allItems = getCommandItems();
      input.value = "";
      activeIdx = 0;
      filtered = filterItems("");
      renderList();
      if (!dialog.open) dialog.showModal();
      setTimeout(() => input.focus(), 0);
    }

    if (triggerBtn) triggerBtn.addEventListener("click", openPalette);

    input.addEventListener("input", () => {
      activeIdx = 0;
      filtered = filterItems(input.value);
      renderList();
    });

    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (filtered.length > 0) {
          activeIdx = (activeIdx + 1) % filtered.length;
          updateActive();
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (filtered.length > 0) {
          activeIdx = (activeIdx - 1 + filtered.length) % filtered.length;
          updateActive();
        }
      } else if (e.key === "Enter") {
        if (filtered.length > 0) {
          e.preventDefault();
          executeItem(filtered[activeIdx], e.shiftKey);
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        dialog.close();
      }
    });

    listEl.addEventListener("click", (e) => {
      const opt = e.target.closest(".cmdk-item");
      if (!opt) return;
      const idx = Number(opt.dataset.idx);
      if (Number.isInteger(idx) && filtered[idx]) {
        executeItem(filtered[idx], e.shiftKey);
      }
    });

    listEl.addEventListener("pointermove", (e) => {
      const opt = e.target.closest(".cmdk-item");
      if (!opt) return;
      const idx = Number(opt.dataset.idx);
      if (Number.isInteger(idx) && idx !== activeIdx) {
        activeIdx = idx;
        updateActive();
      }
    });

    dialog.addEventListener("click", (e) => {
      if (e.target === dialog) dialog.close();
    });

    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k" && !e.altKey) {
        e.preventDefault();
        if (dialog.open) dialog.close();
        else openPalette();
      }
    });
  }

  const EXAM_DATE = new Date("2028-02-06T09:30:00+05:30");
  let countdownIntervalId = null;

  function mountUniversalCountdown() {
    const headerInner = document.querySelector(".header-inner");
    if (!headerInner || document.getElementById("universal-countdown")) return;

    const pill = document.createElement("div");
    pill.id = "universal-countdown";
    pill.className = "countdown-pill";
    pill.setAttribute("aria-label", "Live countdown to GATE 2028");
    pill.title = "Projected GATE 2028: Feb 6, 2028, 9:30 AM IST";
    pill.innerHTML = `
      <svg class="countdown-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9"></circle>
        <polyline points="12 7 12 12 15 14"></polyline>
      </svg>
      <span class="cd-unit"><strong id="cd-months">--</strong>mo</span>
      <span class="cd-unit"><strong id="cd-days">--</strong>d</span>
      <span class="cd-unit cd-time"><strong id="cd-hours">--</strong>h</span>
      <span class="cd-unit cd-time"><strong id="cd-mins">--</strong>m</span>
      <span class="cd-unit cd-sec"><strong id="cd-secs">--</strong>s</span>
    `;

    const nav = headerInner.querySelector(".page-switch");
    if (nav && nav.nextSibling) {
      headerInner.insertBefore(pill, nav.nextSibling);
    } else {
      headerInner.appendChild(pill);
    }

    const cdMonths = pill.querySelector("#cd-months");
    const cdDays = pill.querySelector("#cd-days");
    const cdHours = pill.querySelector("#cd-hours");
    const cdMins = pill.querySelector("#cd-mins");
    const cdSecs = pill.querySelector("#cd-secs");

    const addMonths = (base, n) => {
      const d = new Date(base.getTime());
      d.setMonth(d.getMonth() + n);
      return d;
    };

    const tick = () => {
      const now = new Date();
      if (now >= EXAM_DATE) {
        cdMonths.textContent = "0";
        cdDays.textContent = "0";
        cdHours.textContent = "00";
        cdMins.textContent = "00";
        cdSecs.textContent = "00";
        return;
      }
      let months = (EXAM_DATE.getFullYear() - now.getFullYear()) * 12 + (EXAM_DATE.getMonth() - now.getMonth());
      let anchor = addMonths(now, months);
      if (anchor > EXAM_DATE) {
        months -= 1;
        anchor = addMonths(now, months);
      }
      let rem = Math.max(0, EXAM_DATE.getTime() - anchor.getTime());
      const days = Math.floor(rem / 86400000);
      rem -= days * 86400000;
      const hours = Math.floor(rem / 3600000);
      rem -= hours * 3600000;
      const mins = Math.floor(rem / 60000);
      rem -= mins * 60000;
      const secs = Math.floor(rem / 1000);

      cdMonths.textContent = String(months);
      cdDays.textContent = String(days);
      cdHours.textContent = String(hours).padStart(2, "0");
      cdMins.textContent = String(mins).padStart(2, "0");
      cdSecs.textContent = String(secs).padStart(2, "0");
    };

    tick();
    if (countdownIntervalId) clearInterval(countdownIntervalId);
    countdownIntervalId = setInterval(tick, 1000);
  }

  // ---- Cross-Tab Floating Mini Timer Pill (non-tracker pages only) ----
  const SHORT_SUBJECT_MAP = [
    ["computer networks", "CN"],
    ["c programming", "C"],
    ["data structures", "DS"],
    ["discrete mathematics", "DM"],
    ["engineering mathematics", "EM"],
    ["algorithms", "Algo"],
    ["digital logic", "DL"],
    ["databases", "DBMS"],
    ["dbms", "DBMS"],
    ["coa", "COA"],
    ["computer organization", "COA"],
    ["theory of computation", "TOC"],
    ["compiler design", "CD"],
    ["operating systems", "OS"],
    ["general aptitude", "GA"],
    ["english", "Eng"],
    ["revision", "Rev"],
  ];

  function getShortSubjectLabel(subject) {
    const raw = String(subject || "").trim();
    if (!raw) return "Study";
    const norm = raw.toLowerCase();
    for (const [needle, label] of SHORT_SUBJECT_MAP) {
      if (norm.includes(needle)) return label;
    }
    const clean = raw.replace(/\s*\(.*\)\s*$/, "").trim();
    const first = clean.split(/\s+/)[0] || clean;
    return first.slice(0, 12);
  }

  function fmtMiniClock(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function initMiniTimerPill() {
    const path = (location.pathname || "").toLowerCase();
    if (path.includes("tracker")) return;
    if (document.getElementById("mini-timer-pill")) return;

    const pill = document.createElement("div");
    pill.id = "mini-timer-pill";
    pill.className = "mini-timer-pill";
    pill.setAttribute("role", "region");
    pill.setAttribute("aria-label", "Live study timer");
    pill.hidden = true;

    const link = document.createElement("a");
    link.href = "tracker.html";
    link.className = "mini-timer-link";
    link.title = "Return to Daily Tracker";

    const dot = document.createElement("span");
    dot.className = "mini-timer-dot";
    dot.setAttribute("aria-hidden", "true");

    const clock = document.createElement("span");
    clock.className = "mini-timer-clock";
    clock.textContent = "00:00";

    const sep = document.createElement("span");
    sep.className = "mini-timer-sep";
    sep.setAttribute("aria-hidden", "true");
    sep.textContent = "·";

    const label = document.createElement("span");
    label.className = "mini-timer-label";
    label.textContent = "Study";

    link.appendChild(dot);
    link.appendChild(clock);
    link.appendChild(sep);
    link.appendChild(label);

    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "mini-timer-btn";
    toggleBtn.setAttribute("aria-label", "Pause timer");
    toggleBtn.title = "Pause timer";
    toggleBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"></rect><rect x="14" y="5" width="4" height="14" rx="1"></rect></svg>';

    pill.appendChild(link);
    pill.appendChild(toggleBtn);
    document.body.appendChild(pill);

    const MODE_MS = { flow: 0, pomo25: 25 * 60 * 1000, pomo50: 50 * 60 * 1000 };
    let tickId = null;

    function computeState() {
      const tracker = readTrackerState();
      if (!tracker || !tracker.timer || typeof tracker.timer !== "object") return null;
      const t = tracker.timer;
      const now = Date.now();
      const breakUntil = Number.isFinite(Number(t.breakUntilMs)) ? Number(t.breakUntilMs) : 0;
      if (breakUntil > now) {
        return { kind: "break", displayMs: breakUntil - now, label: "Break", tracker };
      }
      const acc = Math.max(0, Number(t.accumulatedMs) || 0);
      const running = Boolean(t.running);
      const startedAt = Number.isFinite(Number(t.startedAt)) ? Number(t.startedAt) : null;
      const elapsed = running && startedAt ? acc + Math.max(0, now - startedAt) : acc;
      if (!running && elapsed < 1000) return null;
      const targetMs = MODE_MS[t.mode] || 0;
      const displayMs = targetMs > 0 ? Math.max(0, targetMs - elapsed) : elapsed;
      return {
        kind: running ? "running" : "paused",
        displayMs,
        label: getShortSubjectLabel(t.subject),
        tracker,
      };
    }

    function updatePill() {
      const info = computeState();
      if (!info) {
        pill.hidden = true;
        return;
      }
      pill.hidden = false;
      pill.classList.toggle("is-running", info.kind === "running");
      pill.classList.toggle("is-break", info.kind === "break");
      pill.classList.toggle("is-paused", info.kind === "paused");
      clock.textContent = fmtMiniClock(info.displayMs);
      label.textContent = info.kind === "paused" ? `${info.label} (paused)` : info.label;
      if (info.kind === "break") {
        toggleBtn.hidden = true;
      } else {
        toggleBtn.hidden = false;
        const isRun = info.kind === "running";
        toggleBtn.setAttribute("aria-label", isRun ? "Pause timer" : "Resume timer");
        toggleBtn.title = isRun ? "Pause timer" : "Resume timer";
        toggleBtn.innerHTML = isRun
          ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"></rect><rect x="14" y="5" width="4" height="14" rx="1"></rect></svg>'
          : '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>';
      }
    }

    function syncProctorForMiniPill(isPausing, timerObj) {
      let enabled = false;
      let notebookMode = false;
      try {
        enabled = localStorage.getItem("gate_2028_proctor_enabled_v1") === "1";
        notebookMode = localStorage.getItem("gate_2028_proctor_notebook_v1") === "1";
      } catch {
        return;
      }
      if (!enabled) return;
      const ctrl = typeof AbortController === "function" ? new AbortController() : null;
      const timerId = ctrl ? setTimeout(() => ctrl.abort(), 1800) : null;
      const url = isPausing
        ? "http://127.0.0.1:8789/api/proctor/stop"
        : "http://127.0.0.1:8789/api/proctor/start";
      const isResume = !isPausing && Number(timerObj && timerObj.accumulatedMs) >= 1000;
      const sessionId = !isPausing && timerObj && Number.isFinite(Number(timerObj.runStartedAt)) && Number(timerObj.runStartedAt) > 0
        ? `run-${Math.floor(Number(timerObj.runStartedAt))}`
        : "";
      const body = isPausing
        ? {}
        : {
            subject: String((timerObj && timerObj.subject) || "").slice(0, 80),
            chapter: String((timerObj && timerObj.chapter) || "").slice(0, 120),
            notebookMode,
            resume: isResume,
            sessionId,
          };
      try {
        fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          credentials: "omit",
          cache: "no-store",
          signal: ctrl ? ctrl.signal : undefined,
        })
          .catch(() => {})
          .finally(() => {
            if (timerId) clearTimeout(timerId);
          });
      } catch {
        if (timerId) clearTimeout(timerId);
      }
    }

    toggleBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const tracker = readTrackerState();
      if (!tracker || !tracker.timer) return;
      const t = tracker.timer;
      const now = Date.now();
      let pausing = false;
      if (!Array.isArray(t.segments)) t.segments = [];
      if (t.running) {
        pausing = true;
        const startedAt = Number.isFinite(Number(t.startedAt)) ? Number(t.startedAt) : now;
        const maxSplitMs = 16 * 3600 * 1000;
        const clampedStart = (now - startedAt > maxSplitMs) ? (now - maxSplitMs) : startedAt;
        if (now > clampedStart) {
          t.segments.push({ startMs: clampedStart, endMs: now });
          if (t.segments.length > 200) t.segments = t.segments.slice(-200);
        }
        t.accumulatedMs = Math.max(0, Number(t.accumulatedMs) || 0) + Math.max(0, now - startedAt);
        t.startedAt = null;
        t.running = false;
      } else {
        t.running = true;
        t.startedAt = now;
        if (!Number.isFinite(Number(t.runStartedAt)) || !t.runStartedAt) t.runStartedAt = now;
      }
      try {
        const serialized = JSON.stringify(tracker);
        localStorage.setItem(STORAGE_KEYS.tracker, serialized);
        localStorage.setItem(`${STORAGE_KEYS.tracker}_bak`, serialized);
        if (window.GateSync && typeof window.GateSync.push === "function") {
          window.GateSync.push("tracker", tracker);
        }
      } catch {
        // ignore storage errors
      }
      syncProctorForMiniPill(pausing, t);
      updatePill();
    });

    window.addEventListener("storage", (e) => {
      if (e.key === STORAGE_KEYS.tracker) updatePill();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") updatePill();
    });

    updatePill();
    if (tickId) clearInterval(tickId);
    tickId = setInterval(updatePill, 1000);
  }

  // ---- Mobile Bottom Tab Bar & Saturday FacePrep Pill ----
  function initSharedDOM() {
    applyTheme(document.documentElement.dataset.theme || resolveInitialTheme());

    document.querySelectorAll(".theme-toggle-btn").forEach((btn) => {
      btn.addEventListener("click", toggleTheme);
    });

    mountUniversalCountdown();
    initMiniTimerPill();

    // Inject Mobile Bottom Tab Bar (<=660px)
    if (!document.querySelector(".mobile-bottom-nav")) {
      const path = (location.pathname || "").toLowerCase();
      const active = path.includes("tracker")
        ? "tracker"
        : path.includes("syllabus")
          ? "syllabus"
          : path.includes("mocks")
            ? "mocks"
            : "roadmap";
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
        <a href="mocks.html" class="mobile-tab-link${active === "mocks" ? " is-active" : ""}"${active === "mocks" ? ' aria-current="page"' : ""}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"></polyline></svg>
          <span>Mocks</span>
        </a>
      `;
      document.body.appendChild(nav);
    }

    initCommandPalette();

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

  // ---- Wave 4A: Marks ROI & Projected Syllabus Finish Date ----
  function resolvePlannerTargetDate(planner) {
    // Prefer Oct–Nov 2027 target (before Nov/Dec 2027 ESE exams in default plan)
    if (planner && Array.isArray(planner.months)) {
      let lastStudyYm = "";
      for (const m of planner.months) {
        if (!m || !Array.isArray(m.slots)) continue;
        const ym = m.id && /^m-\d{4}-\d{2}$/.test(m.id) ? m.id.slice(2) : parseMonthLabelToYm(m.label);
        if (!ym) continue;
        const hasCoreSlot = m.slots.some((sid) => sid && sid !== "rev-mock");
        if (hasCoreSlot && ym > lastStudyYm) lastStudyYm = ym;
      }
      if (/^\d{4}-\d{2}$/.test(lastStudyYm)) {
        const [y, mo] = lastStudyYm.split("-").map(Number);
        const end = new Date(y, mo, 0);
        return { startKey: `${lastStudyYm}-01`, endKey: toDateKey(end), label: end.toLocaleDateString("en-IN", { month: "short", year: "numeric" }) };
      }
    }
    return { startKey: "2027-10-01", endKey: "2027-11-30", label: "Oct–Nov 2027" };
  }

  function matchTrackerSubjectToSyllabusId(rawSubject, syllabus, planner) {
    const norm = normalizeTitle(rawSubject);
    if (!norm) return "";
    // 1. Direct planner subject name -> planner id -> syllabus id
    if (planner && Array.isArray(planner.subjects)) {
      for (const ps of planner.subjects) {
        if (!ps || typeof ps.name !== "string") continue;
        if (normalizeTitle(ps.name) === norm) {
          const sylIds = getSyllabusIdsForPlannerId(ps.id);
          if (sylIds.length > 0) return sylIds[0];
        }
      }
    }
    // 2. Direct syllabus subject match
    if (syllabus && Array.isArray(syllabus.subjects)) {
      for (const ss of syllabus.subjects) {
        if (!ss || typeof ss.name !== "string") continue;
        const ssNorm = normalizeTitle(ss.name);
        const ssShort = normalizeTitle(ss.name.replace(/\s*\(.*\)\s*$/, ""));
        if (ssNorm === norm || ssShort === norm) return ss.id;
      }
      for (const ss of syllabus.subjects) {
        if (!ss || typeof ss.name !== "string") continue;
        const ssShort = normalizeTitle(ss.name.replace(/\s*\(.*\)\s*$/, ""));
        if (ssShort && (norm.includes(ssShort) || ssShort.includes(norm))) return ss.id;
      }
    }
    // 3. Common aliases
    if (norm.includes("c prog") || norm.includes("data struct")) return "cds";
    if (norm.includes("network")) return "cn";
    if (norm.includes("discrete")) return "dm";
    if (norm.includes("engineering math")) return "em";
    if (norm.includes("algorithm")) return "algo";
    if (norm.includes("digital logic")) return "dl";
    if (norm.includes("dbms") || norm.includes("database")) return "dbms";
    if (norm.includes("coa") || norm.includes("computer org")) return "coa";
    if (norm.includes("theory of comp") || norm === "toc") return "toc";
    if (norm.includes("compiler")) return "cd";
    if (norm.includes("operating sys") || norm === "os") return "os";
    if (norm.includes("english") || norm.includes("verbal")) return "eng";
    if (norm.includes("aptitude") || norm === "ga") return "ga";
    return "";
  }

  function computeSubjectRoi(plannerOverride, trackerOverride, syllabusOverride) {
    const planner = plannerOverride || readPlannerState();
    const tracker = trackerOverride || readTrackerState();
    const syllabus = syllabusOverride || readSyllabusState();

    // Build subject rows anchored to syllabus subjects (or planner fallback)
    const rowsMap = new Map();
    if (syllabus && Array.isArray(syllabus.subjects)) {
      for (const ss of syllabus.subjects) {
        if (!ss || typeof ss.id !== "string" || FORBIDDEN_KEYS.has(ss.id)) continue;
        const chapters = (ss.chapters || []).filter((c) => c.level !== "grey");
        const doneCh = chapters.filter((c) => c.lec && c.notes && c.pyq).length;
        rowsMap.set(ss.id, {
          id: ss.id,
          name: ss.name.replace(/\s*\(.*\)\s*$/, ""),
          fullName: ss.name,
          marks: Math.max(0, Number(ss.marks) || 0),
          hours: 0,
          doneCh,
          totalCh: chapters.length,
        });
      }
    }

    // Override marks from planner when available (reflects user's official GATE weightage edits)
    if (planner && Array.isArray(planner.subjects)) {
      const groupedMarks = {};
      for (const ps of planner.subjects) {
        if (!ps || ps.id === "rev-mock" || FORBIDDEN_KEYS.has(ps.id)) continue;
        const sylIds = getSyllabusIdsForPlannerId(ps.id);
        if (sylIds.length === 1) {
          groupedMarks[sylIds[0]] = (groupedMarks[sylIds[0]] || 0) + Math.max(0, Number(ps.marks) || 0);
        } else if (sylIds.length === 0 && !rowsMap.has(ps.id) && Number(ps.marks) > 0) {
          rowsMap.set(ps.id, {
            id: ps.id,
            name: ps.name,
            fullName: ps.name,
            marks: Math.max(0, Number(ps.marks) || 0),
            hours: 0,
            doneCh: 0,
            totalCh: 0,
          });
        }
      }
      for (const [sid, marksSum] of Object.entries(groupedMarks)) {
        if (rowsMap.has(sid) && marksSum > 0) {
          rowsMap.get(sid).marks = marksSum;
        }
      }
    }

    // Sum tracker session hours by subject
    let totalSessionHours = 0;
    let unattributedHours = 0;
    if (tracker && tracker.logs && typeof tracker.logs === "object") {
      for (const key of Object.keys(tracker.logs)) {
        if (FORBIDDEN_KEYS.has(key) || !SAFE_DATE_RE.test(key)) continue;
        const entry = tracker.logs[key];
        if (!entry || typeof entry !== "object") continue;
        const manual = Math.max(0, Number(entry.manualHours) || 0);
        if (manual > 0) unattributedHours += manual;
        if (!Array.isArray(entry.sessions)) continue;
        for (const s of entry.sessions) {
          if (!s || typeof s !== "object") continue;
          const hrs = Math.max(0, Number(s.hours) || 0);
          if (hrs <= 0) continue;
          const sid = matchTrackerSubjectToSyllabusId(s.subject, syllabus, planner);
          if (sid && rowsMap.has(sid)) {
            rowsMap.get(sid).hours += hrs;
            totalSessionHours += hrs;
          } else {
            unattributedHours += hrs;
          }
        }
      }
    }

    const rows = [...rowsMap.values()].filter((r) => r.marks > 0 || r.hours > 0);
    const totalMarks = rows.reduce((a, r) => a + r.marks, 0);

    const enriched = rows.map((r) => {
      const marksShare = totalMarks > 0 ? (r.marks / totalMarks) * 100 : 0;
      const timeShare = totalSessionHours > 0 ? (r.hours / totalSessionHours) * 100 : 0;
      const gap = marksShare - timeShare;
      let status = "starter";
      let statusLabel = "No logs";
      if (totalSessionHours > 0) {
        if (gap >= 4 && r.doneCh < r.totalCh) {
          status = "gap";
          statusLabel = "High-ROI gap";
        } else if (gap <= -6) {
          status = "over";
          statusLabel = "Over-invested";
        } else {
          status = "balanced";
          statusLabel = "Balanced";
        }
      }
      return {
        ...r,
        marksShare,
        timeShare,
        gap,
        status,
        statusLabel,
        chPct: r.totalCh > 0 ? Math.round((r.doneCh / r.totalCh) * 100) : 0,
      };
    });

    enriched.sort((a, b) => b.marks - a.marks || b.hours - a.hours);
    const topGap = enriched.find((r) => r.status === "gap") || null;

    return {
      rows: enriched,
      totalMarks,
      totalSessionHours,
      unattributedHours,
      topGap,
    };
  }

  function computeProjectedFinish(syllabusOverride, trackerOverride, plannerOverride) {
    const syl = syllabusOverride || readSyllabusState();
    const tracker = trackerOverride || readTrackerState();
    const planner = plannerOverride || readPlannerState();
    const todayKey = toDateKey();
    const key7 = addDaysToKey(todayKey, -6);
    const key30 = addDaysToKey(todayKey, -29);
    const target = resolvePlannerTargetDate(planner);

    let totalCh = 0;
    let doneCh = 0;
    let done7 = 0;
    let done30 = 0;

    if (syl && Array.isArray(syl.subjects)) {
      for (const sub of syl.subjects) {
        for (const c of sub.chapters || []) {
          if (c.level === "grey") continue;
          totalCh++;
          if (c.lec && c.notes && c.pyq) {
            doneCh++;
            const dt = (SAFE_DATE_RE.test(c.completedAt || "") ? c.completedAt : "")
              || (c.srs && SAFE_DATE_RE.test(c.srs.lastReviewed || "") ? c.srs.lastReviewed : "");
            if (dt && dt >= key30 && dt <= todayKey) done30++;
            if (dt && dt >= key7 && dt <= todayKey) done7++;
          }
        }
      }
    }

    let hours7 = 0;
    let hours30 = 0;
    if (tracker && tracker.logs && typeof tracker.logs === "object") {
      for (const key of Object.keys(tracker.logs)) {
        if (FORBIDDEN_KEYS.has(key) || !SAFE_DATE_RE.test(key)) continue;
        if (key < key30 || key > todayKey) continue;
        const entry = tracker.logs[key];
        if (!entry || typeof entry !== "object") continue;
        let hrs = Math.max(0, Number(entry.manualHours) || 0);
        if (Array.isArray(entry.sessions)) {
          for (const s of entry.sessions) hrs += Math.max(0, Number(s.hours) || 0);
        }
        hours30 += hrs;
        if (key >= key7) hours7 += hrs;
      }
    }

    const remainingCh = Math.max(0, totalCh - doneCh);
    if (totalCh > 0 && remainingCh === 0) {
      return {
        status: "done",
        statusLabel: "Syllabus complete",
        projectedKey: todayKey,
        projectedLabel: "Done",
        targetLabel: "Oct–Nov 2027",
        basis: `${doneCh}/${totalCh} chapters done`,
        velocityPerWeek: 0,
        remainingCh: 0,
        doneCh,
        totalCh,
        done7,
        done30,
        hours7,
        hours30,
      };
    }

    let chPerDay = 0;
    let basis = "";
    if (done30 >= 1) {
      const v30 = done30 / 30;
      const v7 = done7 / 7;
      chPerDay = done7 > 0 ? v7 * 0.5 + v30 * 0.5 : v30;
      basis = `7d/30d chapter pace (${done7} in 7d · ${done30} in 30d)`;
    } else if (hours30 >= 0.5) {
      const avgHrsPerDay = hours7 >= 0.5 ? (hours7 / 7) * 0.5 + (hours30 / 30) * 0.5 : hours30 / 30;
      chPerDay = avgHrsPerDay / 4.5; // ~4.5h per GATE chapter (lec + notes + PYQs)
      basis = `Estimate from study-hours pace (${fmtHrs(hours30)} / 30d · ~4.5h/ch)`;
    } else {
      return {
        status: "baseline",
        statusLabel: "Add baseline logs to project",
        projectedKey: "",
        projectedLabel: "—",
        targetLabel: "Oct–Nov 2027",
        basis: `Log sessions or complete chapters (${remainingCh} ch remaining)`,
        velocityPerWeek: 0,
        remainingCh,
        doneCh,
        totalCh,
        done7,
        done30,
        hours7,
        hours30,
      };
    }

    const daysNeeded = Math.max(1, Math.min(1825, Math.ceil(remainingCh / chPerDay)));
    const projectedKey = addDaysToKey(todayKey, daysNeeded);
    const projectedDate = parseDateKey(projectedKey);
    const projectedLabel = projectedDate.toLocaleDateString("en-IN", { month: "short", year: "numeric" });
    const projectedShort = projectedDate.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
    const octEnd = "2027-10-31";
    const novEnd = "2027-11-30";

    let status = "ontrack";
    let statusLabel = "On track";
    if (projectedKey > novEnd) {
      status = "behind";
      statusLabel = "Slightly behind";
    } else if (projectedKey > octEnd && projectedKey <= novEnd) {
      status = "tight";
      statusLabel = "On track (Nov buffer)";
    }

    return {
      status,
      statusLabel,
      projectedKey,
      projectedLabel,
      projectedShort,
      targetLabel: "Oct–Nov 2027",
      targetEndKey: target.endKey,
      basis,
      velocityPerWeek: Math.round(chPerDay * 7 * 10) / 10,
      remainingCh,
      doneCh,
      totalCh,
      done7,
      done30,
      hours7,
      hours30,
      daysNeeded,
    };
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
    readMocksState,
    showToast,
    detectExamPhase,
    computeSubjectProgressForPlannerId,
    computeChapterActivityMap,
    computeReadinessScore,
    computeNextBestAction,
    computeSubjectRoi,
    computeProjectedFinish,
    matchTrackerSubjectToSyllabusId,
    getShortSubjectLabel,
    normalizeTitle,
    createUndoManager,
  };
})();
