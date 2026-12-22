(() => {
  "use strict";

  const STORAGE_KEY = "gate_2028_daily_tracker_v1";
  const BACKUP_KEY = "gate_2028_daily_tracker_v1_bak";
  const PLANNER_STORAGE_KEY = "gate_2028_planner_state_v1";

  const DEFAULT_SUBJECTS = [
    "Computer Networks",
    "C Programming",
    "Discrete Mathematics",
    "Data Structures",
    "Engineering Mathematics",
    "Algorithms",
    "Digital Logic",
    "Databases (DBMS)",
    "COA",
    "Theory of Computation",
    "Compiler Design",
    "Operating Systems",
    "General Aptitude",
    "Revision & Mock",
  ];

  function toDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function parseDateKey(key) {
    const [y, m, d] = key.split("-").map(Number);
    return new Date(y, m - 1, d);
  }

  function addDays(date, n) {
    const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    d.setDate(d.getDate() + n);
    return d;
  }

  function fmtHrs(val) {
    const n = Number(val) || 0;
    return `${n.toFixed(1).replace(/\.0$/, "")}h`;
  }

  function fmtHrsShort(val) {
    const n = Number(val) || 0;
    return n.toFixed(1);
  }

  function fmtClock(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    return [h, m, s].map((v) => String(v).padStart(2, "0")).join(":");
  }

  function fmtShortDate(key) {
    const d = parseDateKey(key);
    return d.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  }

  function fmtLongDate(key) {
    const d = parseDateKey(key);
    return d.toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  }

  function fmtMonthKey(mKey) {
    const [y, m] = mKey.split("-").map(Number);
    return new Date(y, m - 1, 1).toLocaleDateString("en-IN", { month: "short", year: "numeric" });
  }

  function getTodayKey() {
    return toDateKey(new Date());
  }

  function getSubjectsList() {
    try {
      const raw = localStorage.getItem(PLANNER_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.subjects) && parsed.subjects.length > 0) {
          return parsed.subjects.map((s) => s.name);
        }
      }
    } catch {
      // Fallback
    }
    return DEFAULT_SUBJECTS;
  }

  function createDefaultState() {
    return {
      settings: {
        weekdayGoal: 3.0,
        weekendGoal: 4.5,
        startDate: getTodayKey(),
      },
      // Map of YYYY-MM-DD -> { manualHours: number, sessions: [{ id, hours, subject, note, source, ts }], exempt: boolean, exemptReason: string, note: string }
      logs: {},
      timer: {
        running: false,
        startedAt: null,
        accumulatedMs: 0,
        subject: DEFAULT_SUBJECTS[0],
      },
    };
  }

  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  function hasSafeKey(k) {
    return typeof k === "string" && !FORBIDDEN_KEYS.has(k);
  }

  function sanitizeTrackerState(parsed) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (!parsed.settings || typeof parsed.settings !== "object" || Array.isArray(parsed.settings)) return null;
    const wg = Number(parsed.settings?.weekdayGoal);
    const weg = Number(parsed.settings?.weekendGoal);
    const rawLogs = parsed.logs && typeof parsed.logs === "object" && !Array.isArray(parsed.logs) ? parsed.logs : null;
    if (!rawLogs) return null;

    const cleanLogs = {};
    let dayCount = 0;
    for (const key of Object.keys(rawLogs)) {
      if (dayCount >= 2000) break;
      if (!hasSafeKey(key) || !SAFE_DATE_RE.test(key)) continue;
      const entry = rawLogs[key];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const mh = Number(entry.manualHours);
      const rawSessions = Array.isArray(entry.sessions) ? entry.sessions.slice(0, 100) : [];
      const cleanSessions = rawSessions
        .filter((s) => s && typeof s === "object" && !Array.isArray(s))
        .map((s) => {
          const hrs = Number(s.hours);
          return {
            id: typeof s.id === "string" ? s.id.slice(0, 64) : `s-${Date.now()}`,
            hours: Number.isFinite(hrs) ? Math.max(0, Math.min(24, hrs)) : 0,
            subject: typeof s.subject === "string" ? s.subject.slice(0, 64) : "General / Revision",
            note: typeof s.note === "string" ? s.note.slice(0, 120) : "",
            source: s.source === "timer" ? "timer" : "manual",
            ts: Number.isFinite(Number(s.ts)) ? Number(s.ts) : 0,
          };
        });
      cleanLogs[key] = {
        manualHours: Number.isFinite(mh) ? Math.max(0, Math.min(24, mh)) : 0,
        sessions: cleanSessions,
        exempt: Boolean(entry.exempt),
        exemptReason: typeof entry.exemptReason === "string" ? entry.exemptReason.slice(0, 64) : "",
        note: typeof entry.note === "string" ? entry.note.slice(0, 160) : "",
      };
      dayCount++;
    }

    return {
      settings: {
        weekdayGoal: Number.isFinite(wg) && wg > 0 ? Math.max(0.5, Math.min(16, wg)) : 3.0,
        weekendGoal: Number.isFinite(weg) && weg > 0 ? Math.max(0.5, Math.min(16, weg)) : 4.5,
        startDate: typeof parsed.settings?.startDate === "string" && SAFE_DATE_RE.test(parsed.settings.startDate)
          ? parsed.settings.startDate
          : getTodayKey(),
      },
      logs: cleanLogs,
      timer: {
        running: Boolean(parsed.timer?.running),
        startedAt: Number.isFinite(Number(parsed.timer?.startedAt)) ? Number(parsed.timer.startedAt) : null,
        accumulatedMs: Number.isFinite(Number(parsed.timer?.accumulatedMs)) ? Math.max(0, Number(parsed.timer.accumulatedMs)) : 0,
        subject: typeof parsed.timer?.subject === "string" ? parsed.timer.subject.slice(0, 64) : DEFAULT_SUBJECTS[0],
      },
    };
  }

  function loadState() {
    for (const key of [STORAGE_KEY, BACKUP_KEY]) {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const clean = sanitizeTrackerState(JSON.parse(raw));
        if (clean) {
          if (key === BACKUP_KEY) localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
          return clean;
        }
      } catch {
        // Fallback to shadow backup
      }
    }
    return createDefaultState();
  }

  let state = loadState();
  let activeRange = "month";
  let activeBreakdown = "days";
  let toastTimer = null;

  const els = {
    todayHeading: document.getElementById("today-heading"),
    todayGoalLabel: document.getElementById("today-goal-label"),
    btnSkipToday: document.getElementById("btn-skip-today"),
    skipTodayLabel: document.getElementById("skip-today-label"),
    timerDisplay: document.getElementById("timer-display"),
    timerStateText: document.getElementById("timer-state-text"),
    timerSubject: document.getElementById("timer-subject"),
    btnTimerToggle: document.getElementById("btn-timer-toggle"),
    timerToggleText: document.getElementById("timer-toggle-text"),
    timerToggleIcon: document.getElementById("timer-toggle-icon"),
    btnTimerSave: document.getElementById("btn-timer-save"),
    btnTimerDiscard: document.getElementById("btn-timer-discard"),
    todayProgressText: document.getElementById("today-progress-text"),
    todayRemainingText: document.getElementById("today-remaining-text"),
    todayMeter: document.getElementById("today-meter"),
    formManual: document.getElementById("form-manual"),
    manualDate: document.getElementById("manual-date"),
    manualHours: document.getElementById("manual-hours"),
    manualSubject: document.getElementById("manual-subject"),
    manualNote: document.getElementById("manual-note"),
    kpiStreak: document.getElementById("kpi-streak"),
    kpiBestStreak: document.getElementById("kpi-best-streak"),
    kpiBacklog: document.getElementById("kpi-backlog"),
    kpiBacklogNote: document.getElementById("kpi-backlog-note"),
    kpiRangeTotalLabel: document.getElementById("kpi-range-total-label"),
    kpiRangeTotal: document.getElementById("kpi-range-total"),
    kpiRangeGoal: document.getElementById("kpi-range-goal"),
    meterRange: document.getElementById("meter-range"),
    kpiRangePctNote: document.getElementById("kpi-range-pct-note"),
    kpiLifetime: document.getElementById("kpi-lifetime"),
    kpiDaysMeta: document.getElementById("kpi-days-meta"),
    heatmapMonths: document.getElementById("heatmap-months"),
    heatmapGrid: document.getElementById("heatmap-grid"),
    heatmapSummaryLine: document.getElementById("heatmap-summary-line"),
    heatTooltip: document.getElementById("heat-tooltip"),
    chartTitle: document.getElementById("chart-title"),
    chartSubtitle: document.getElementById("chart-subtitle"),
    hoursChart: document.getElementById("hours-chart"),
    chartTooltip: document.getElementById("chart-tooltip"),
    breakdownHead: document.getElementById("breakdown-head"),
    breakdownBody: document.getElementById("breakdown-body"),
    footerStartEcho: document.getElementById("footer-start-echo"),
    saveIndicator: document.getElementById("save-indicator"),
    btnExport: document.getElementById("btn-export"),
    inputImport: document.getElementById("input-import"),
    btnExemptRange: document.getElementById("btn-exempt-range"),
    btnSettings: document.getElementById("btn-settings"),
    modalDay: document.getElementById("modal-day"),
    modalDayTitle: document.getElementById("modal-day-title"),
    modalDayMeta: document.getElementById("modal-day-meta"),
    formDay: document.getElementById("form-day"),
    dayEditDate: document.getElementById("day-edit-date"),
    dayExemptToggle: document.getElementById("day-exempt-toggle"),
    dayReasonField: document.getElementById("day-reason-field"),
    dayExemptReason: document.getElementById("day-exempt-reason"),
    dayManualHours: document.getElementById("day-manual-hours"),
    dayNote: document.getElementById("day-note"),
    daySessionsWrap: document.getElementById("day-sessions-wrap"),
    daySessionsList: document.getElementById("day-sessions-list"),
    btnClearDay: document.getElementById("btn-clear-day"),
    modalExemptRange: document.getElementById("modal-exempt-range"),
    formExemptRange: document.getElementById("form-exempt-range"),
    rangeStart: document.getElementById("range-start"),
    rangeEnd: document.getElementById("range-end"),
    rangeReason: document.getElementById("range-reason"),
    modalSettings: document.getElementById("modal-settings"),
    formSettings: document.getElementById("form-settings"),
    setWeekdayGoal: document.getElementById("set-weekday-goal"),
    setWeekendGoal: document.getElementById("set-weekend-goal"),
    setStartDate: document.getElementById("set-start-date"),
    toast: document.getElementById("toast"),
  };

  function saveState(skipCloud = false) {
    try {
      const serialized = JSON.stringify(state);
      localStorage.setItem(STORAGE_KEY, serialized);
      localStorage.setItem(BACKUP_KEY, serialized);
      els.saveIndicator.textContent = "Saved locally";
      if (!skipCloud && window.GateSync) window.GateSync.push("tracker", state);
    } catch {
      els.saveIndicator.textContent = "Storage full";
    }
  }

  function showToast(msg) {
    clearTimeout(toastTimer);
    els.toast.textContent = msg;
    els.toast.hidden = false;
    toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, 2800);
  }

  function ensureDay(key) {
    if (!state.logs[key]) {
      state.logs[key] = { manualHours: 0, sessions: [], exempt: false, exemptReason: "", note: "" };
    }
    return state.logs[key];
  }

  function getGoalForDate(key) {
    const day = parseDateKey(key).getDay();
    return day === 0 || day === 6 ? state.settings.weekendGoal : state.settings.weekdayGoal;
  }

  function getStudiedForDate(key) {
    const entry = state.logs[key];
    if (!entry) return 0;
    const sessSum = (entry.sessions || []).reduce((acc, s) => acc + (Number(s.hours) || 0), 0);
    return Math.max(0, (Number(entry.manualHours) || 0) + sessSum);
  }

  function getElapsedTimerMs() {
    if (!state.timer.running || !state.timer.startedAt) return state.timer.accumulatedMs;
    return state.timer.accumulatedMs + Math.max(0, Date.now() - state.timer.startedAt);
  }

  function populateSubjectSelects() {
    const subjects = getSubjectsList();
    [els.timerSubject, els.manualSubject].forEach((sel) => {
      const prev = sel.value;
      sel.innerHTML = "";
      subjects.forEach((name) => {
        const opt = document.createElement("option");
        opt.value = name;
        opt.textContent = name;
        sel.appendChild(opt);
      });
      const gen = document.createElement("option");
      gen.value = "General / Revision";
      gen.textContent = "General / Revision";
      sel.appendChild(gen);

      if (prev && [...sel.options].some((o) => o.value === prev)) {
        sel.value = prev;
      }
    });
    if ([...els.timerSubject.options].some((o) => o.value === state.timer.subject)) {
      els.timerSubject.value = state.timer.subject;
    }
  }

  function getRangeBounds(rangeKey) {
    const today = parseDateKey(getTodayKey());
    if (rangeKey === "day") return { start: today, end: today, label: "Today" };
    if (rangeKey === "week") return { start: addDays(today, -6), end: today, label: "Last 7 days" };
    if (rangeKey === "month") return { start: addDays(today, -29), end: today, label: "Last 30 days" };
    if (rangeKey === "3m") return { start: addDays(today, -89), end: today, label: "Last 3 months" };
    return { start: addDays(today, -181), end: today, label: "Last 6 months" };
  }

  function computeMetrics() {
    const todayKey = getTodayKey();
    const today = parseDateKey(todayKey);
    const startKey = state.settings.startDate <= todayKey ? state.settings.startDate : todayKey;
    const startDate = parseDateKey(startKey);

    let grossMissed = 0;
    let surplusPaid = 0;
    let lifetimeHours = 0;
    let studyDays = 0;
    let exemptDays = 0;

    // Collect all tracked keys from startDate through today (plus any older manually logged keys)
    const loggedKeys = Object.keys(state.logs).sort();
    loggedKeys.forEach((k) => {
      const hrs = getStudiedForDate(k);
      lifetimeHours += hrs;
      if (hrs > 0) studyDays++;
    });

    // Streaks & backlog over [startDate .. today]
    let currentStreak = 0;
    let bestStreak = 0;
    let runningStreak = 0;
    const dayStatusList = [];

    for (let d = new Date(startDate); d <= today; d = addDays(d, 1)) {
      const key = toDateKey(d);
      const entry = state.logs[key];
      const goal = getGoalForDate(key);
      const studied = getStudiedForDate(key);
      const isExempt = Boolean(entry?.exempt);
      const isToday = key === todayKey;

      if (isExempt) {
        exemptDays++;
        // Exempt/tour days protect streak without adding backlog
        dayStatusList.push({ key, goal, studied, isExempt, isToday, met: true });
        continue;
      }

      const met = studied >= goal - 1e-6;
      if (met) {
        runningStreak++;
        bestStreak = Math.max(bestStreak, runningStreak);
        surplusPaid += studied - goal;
      } else if (!isToday) {
        runningStreak = 0;
        grossMissed += goal - studied;
      }
      dayStatusList.push({ key, goal, studied, isExempt, isToday, met });
    }

    // Current streak: walk backwards from today (if today isn't done yet, don't break yesterday's live streak)
    for (let i = dayStatusList.length - 1; i >= 0; i--) {
      const row = dayStatusList[i];
      if (row.isExempt) continue;
      if (row.met) currentStreak++;
      else if (row.isToday) continue;
      else break;
    }

    const netBacklog = Math.max(0, grossMissed - surplusPaid);
    const excessBank = Math.max(0, surplusPaid - grossMissed);

    // Active range stats
    const bounds = getRangeBounds(activeRange);
    let rangeHours = 0;
    let rangeGoal = 0;
    const rangeDays = [];

    for (let d = new Date(bounds.start); d <= bounds.end; d = addDays(d, 1)) {
      const key = toDateKey(d);
      const entry = state.logs[key];
      const goal = getGoalForDate(key);
      const studied = getStudiedForDate(key);
      const isExempt = Boolean(entry?.exempt);
      const inTracking = key >= startKey;
      rangeHours += studied;
      if (inTracking && !isExempt) rangeGoal += goal;
      rangeDays.push({ key, date: new Date(d), goal, studied, isExempt, inTracking, reason: entry?.exemptReason || "" });
    }

    // Subject aggregation
    const subjectTotals = {};
    loggedKeys.forEach((k) => {
      const entry = state.logs[k];
      if (!entry) return;
      (entry.sessions || []).forEach((s) => {
        const name = s.subject || "General / Revision";
        subjectTotals[name] = (subjectTotals[name] || 0) + (Number(s.hours) || 0);
      });
      if ((Number(entry.manualHours) || 0) > 0) {
        subjectTotals["Direct manual edits"] = (subjectTotals["Direct manual edits"] || 0) + Number(entry.manualHours);
      }
    });

    // Month aggregation
    const monthMap = {};
    const allMonthKeys = new Set();
    for (let d = new Date(startDate); d <= today; d = addDays(d, 1)) {
      allMonthKeys.add(toDateKey(d).slice(0, 7));
    }
    loggedKeys.forEach((k) => allMonthKeys.add(k.slice(0, 7)));

    [...allMonthKeys].sort().forEach((mk) => {
      monthMap[mk] = { key: mk, studied: 0, goal: 0, exempt: 0, activeDays: 0 };
    });
    for (let d = new Date(startDate); d <= today; d = addDays(d, 1)) {
      const k = toDateKey(d);
      const mk = k.slice(0, 7);
      const e = state.logs[k];
      if (e?.exempt) monthMap[mk].exempt++;
      else monthMap[mk].goal += getGoalForDate(k);
    }
    loggedKeys.forEach((k) => {
      const mk = k.slice(0, 7);
      const hrs = getStudiedForDate(k);
      if (monthMap[mk]) {
        monthMap[mk].studied += hrs;
        if (hrs > 0) monthMap[mk].activeDays++;
      }
    });

    return {
      todayKey,
      startKey,
      netBacklog,
      grossMissed,
      surplusPaid,
      excessBank,
      lifetimeHours,
      studyDays,
      exemptDays,
      currentStreak,
      bestStreak,
      bounds,
      rangeHours,
      rangeGoal,
      rangeDays,
      subjectTotals,
      monthsList: Object.values(monthMap).reverse(),
    };
  }

  function renderTimerUI() {
    const todayKey = getTodayKey();
    const todayEntry = state.logs[todayKey];
    const todayGoal = getGoalForDate(todayKey);
    const todayStudied = getStudiedForDate(todayKey);
    const isExempt = Boolean(todayEntry?.exempt);
    const dayName = parseDateKey(todayKey).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "short" });

    els.todayHeading.textContent = `Today (${dayName})`;
    els.todayGoalLabel.textContent = isExempt
      ? `Off / Tour day (${todayEntry.exemptReason || "Exempt"}) — zero backlog`
      : `Daily goal: ${fmtHrs(todayGoal)} (${parseDateKey(todayKey).getDay() === 0 || parseDateKey(todayKey).getDay() === 6 ? "weekend" : "weekday"})`;

    els.btnSkipToday.classList.toggle("is-active", isExempt);
    els.skipTodayLabel.textContent = isExempt ? "Undo Off / Tour today" : "Can't study today (Off / Tour)";

    const elapsed = getElapsedTimerMs();
    els.timerDisplay.textContent = fmtClock(elapsed);
    els.timerDisplay.classList.toggle("is-running", state.timer.running);
    els.btnTimerToggle.classList.toggle("is-running", state.timer.running);
    els.timerToggleText.textContent = state.timer.running ? "Pause timer" : elapsed > 0 ? "Resume timer" : "Start timer";
    els.timerToggleIcon.innerHTML = state.timer.running
      ? '<rect x="6" y="5" width="4" height="14" rx="1"></rect><rect x="14" y="5" width="4" height="14" rx="1"></rect>'
      : '<polygon points="6 4 20 12 6 20 6 4"></polygon>';
    els.timerStateText.textContent = state.timer.running
      ? `Recording ${state.timer.subject}...`
      : elapsed > 0
        ? "Paused — hit Save session to log"
        : "Auto mode ready";

    els.btnTimerSave.disabled = elapsed < 1000;
    els.btnTimerDiscard.disabled = elapsed < 1000;

    const pct = todayGoal > 0 ? Math.min(1, todayStudied / todayGoal) : 0;
    els.todayProgressText.textContent = `${fmtHrs(todayStudied)} logged today`;
    if (isExempt) {
      els.todayRemainingText.textContent = "Protected off-day";
    } else if (todayStudied >= todayGoal) {
      els.todayRemainingText.textContent = `Goal hit (+${fmtHrs(todayStudied - todayGoal)} bonus)`;
    } else {
      els.todayRemainingText.textContent = `${fmtHrs(todayGoal - todayStudied)} left for today's goal`;
    }
    els.todayMeter.style.transform = `scaleX(${pct})`;
  }

  function renderKPIs(m) {
    els.kpiStreak.textContent = String(m.currentStreak);
    const streakUnit = els.kpiStreak.nextElementSibling;
    if (streakUnit) streakUnit.textContent = m.currentStreak === 1 ? "day" : "days";
    els.kpiBestStreak.textContent = `Best streak: ${m.bestStreak} ${m.bestStreak === 1 ? "day" : "days"}`;

    els.kpiBacklog.textContent = fmtHrsShort(m.netBacklog);
    els.kpiBacklog.classList.toggle("is-warn", m.netBacklog > 0.05);
    els.kpiBacklog.classList.toggle("is-good", m.netBacklog <= 0.05);
    if (m.netBacklog > 0.05) {
      els.kpiBacklogNote.textContent = `${fmtHrs(m.surplusPaid)} repaid by extra study`;
    } else if (m.excessBank > 0.05) {
      els.kpiBacklogNote.textContent = `Clear! +${fmtHrs(m.excessBank)} surplus buffer`;
    } else {
      els.kpiBacklogNote.textContent = "All caught up — zero backlog";
    }

    els.kpiRangeTotalLabel.textContent = `Studied (${m.bounds.label})`;
    els.kpiRangeTotal.textContent = fmtHrsShort(m.rangeHours);
    els.kpiRangeGoal.textContent = `/ ${fmtHrs(m.rangeGoal)}`;
    const pct = m.rangeGoal > 0 ? Math.round((m.rangeHours / m.rangeGoal) * 100) : 0;
    els.meterRange.style.transform = `scaleX(${Math.min(1, pct / 100)})`;
    els.kpiRangePctNote.textContent = m.rangeGoal > 0
      ? `${pct}% of tracked target`
      : "No active goal days in window";

    els.kpiLifetime.textContent = fmtHrsShort(m.lifetimeHours);
    els.kpiDaysMeta.textContent = `${m.studyDays} study days · ${m.exemptDays} off/tour days`;
    els.footerStartEcho.textContent = `Tracking from ${m.startKey}`;
  }

  function getHeatLevel(studied, goal, isExempt) {
    if (isExempt) return "heat-exempt";
    if (studied <= 0) return "heat-0";
    const ratio = studied / Math.max(0.5, goal);
    if (ratio < 0.4) return "heat-1";
    if (ratio < 0.75) return "heat-2";
    if (ratio < 1.0) return "heat-3";
    return "heat-4";
  }

  function renderHeatmap(m) {
    // Always display full 6-month (26-week) GitHub-style contribution bar, visually highlighting active window
    const today = parseDateKey(m.todayKey);
    const totalWeeks = 26;
    const endDow = (today.getDay() + 6) % 7; // Mon=0 .. Sun=6
    const lastSunday = addDays(today, 6 - endDow);
    const gridStart = addDays(lastSunday, -(totalWeeks * 7 - 1));
    const windowStartKey = toDateKey(m.bounds.start);
    const windowEndKey = toDateKey(m.bounds.end);

    els.heatmapMonths.innerHTML = "";
    els.heatmapGrid.innerHTML = "";

    let lastMonth = -1;
    for (let w = 0; w < totalWeeks; w++) {
      const colDate = addDays(gridStart, w * 7);
      const lbl = document.createElement("span");
      lbl.className = "heatmap-month-lbl";
      if (colDate.getMonth() !== lastMonth) {
        lbl.textContent = colDate.toLocaleDateString("en-IN", { month: "short" });
        lastMonth = colDate.getMonth();
      }
      els.heatmapMonths.appendChild(lbl);

      for (let r = 0; r < 7; r++) {
        const d = addDays(gridStart, w * 7 + r);
        const key = toDateKey(d);
        const isFuture = d > today;
        const entry = state.logs[key];
        const goal = getGoalForDate(key);
        const studied = getStudiedForDate(key);
        const isExempt = Boolean(entry?.exempt);
        const inWindow = key >= windowStartKey && key <= windowEndKey;

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `heat-cell ${getHeatLevel(studied, goal, isExempt)}${isFuture ? " is-out" : ""}${key === m.todayKey ? " is-today" : ""}${inWindow && !isFuture ? " is-in-window" : ""}`;
        if (!inWindow && !isFuture && activeRange !== "6m") {
          btn.style.opacity = "0.55";
        }
        btn.setAttribute("aria-label", `${fmtLongDate(key)}: ${isExempt ? "Off / Tour" : `${fmtHrs(studied)} of ${fmtHrs(goal)}`}`);

        if (!isFuture) {
          btn.addEventListener("mouseenter", (e) => {
            const rect = e.target.getBoundingClientRect();
            const statusText = isExempt
              ? `Off / Tour (${escapeHtml(entry.exemptReason || "Exempt")})`
              : studied >= goal
                ? `Goal met (+${fmtHrs(studied - goal)})`
                : `${fmtHrs(goal - studied)} below goal`;
            els.heatTooltip.innerHTML = `<strong>${escapeHtml(fmtLongDate(key))}</strong><br>${isExempt ? statusText : `${fmtHrs(studied)} / ${fmtHrs(goal)} · ${statusText}`}`;
            els.heatTooltip.style.left = `${rect.left + rect.width / 2}px`;
            els.heatTooltip.style.top = `${rect.top}px`;
            els.heatTooltip.hidden = false;
          });
          btn.addEventListener("mouseleave", () => {
            els.heatTooltip.hidden = true;
          });
          btn.addEventListener("click", () => openDayModal(key));
        }

        els.heatmapGrid.appendChild(btn);
      }
    }

    els.heatmapSummaryLine.textContent = `Goals: ${fmtHrs(state.settings.weekdayGoal)} Mon–Fri · ${fmtHrs(state.settings.weekendGoal)} Sat–Sun · Showing ${m.bounds.label}`;
  }

  function renderChart(m) {
    const svg = els.hoursChart;
    const NS = "http://www.w3.org/2000/svg";
    const mk = (tag, attrs = {}) => {
      const n = document.createElementNS(NS, tag);
      Object.entries(attrs).forEach(([k, v]) => n.setAttribute(k, v));
      return n;
    };

    const W = 680;
    const H = 245;
    const pad = { top: 18, right: 16, bottom: 32, left: 38 };
    const innerW = W - pad.left - pad.right;
    const innerH = H - pad.top - pad.bottom;

    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.innerHTML = "";

    // Aggregate bars cleanly if 3m or 6m so bars remain crisp & legible
    let bars = [];
    if (activeRange === "6m") {
      els.chartTitle.textContent = "Monthly hours studied";
      els.chartSubtitle.textContent = "Last 6 months aggregated totals";
      const map = {};
      m.rangeDays.forEach((d) => {
        const mkKey = d.key.slice(0, 7);
        if (!map[mkKey]) map[mkKey] = { label: fmtMonthKey(mkKey).split(" ")[0], fullLabel: fmtMonthKey(mkKey), studied: 0, goal: 0, isExempt: false };
        map[mkKey].studied += d.studied;
        if (!d.isExempt) map[mkKey].goal += d.goal;
      });
      bars = Object.values(map);
    } else if (activeRange === "3m") {
      els.chartTitle.textContent = "Weekly hours studied";
      els.chartSubtitle.textContent = "Last 13 weeks aggregated against weekly target";
      for (let i = 0; i < m.rangeDays.length; i += 7) {
        const chunk = m.rangeDays.slice(i, i + 7);
        const s = chunk.reduce((a, b) => a + b.studied, 0);
        const g = chunk.reduce((a, b) => a + (b.isExempt ? 0 : b.goal), 0);
        bars.push({
          label: fmtShortDate(chunk[0].key).split(" ")[0],
          fullLabel: `${fmtShortDate(chunk[0].key)} – ${fmtShortDate(chunk[chunk.length - 1].key)}`,
          studied: s,
          goal: g,
          isExempt: g === 0 && chunk.every((c) => c.isExempt),
        });
      }
    } else {
      els.chartTitle.textContent = `Hours studied vs daily goal (${m.bounds.label})`;
      els.chartSubtitle.textContent = "Click any bar to edit that day";
      bars = m.rangeDays.map((d) => ({
        label: activeRange === "month" ? String(d.date.getDate()) : d.date.toLocaleDateString("en-IN", { weekday: "short" }),
        fullLabel: fmtLongDate(d.key),
        key: d.key,
        studied: d.studied,
        goal: d.goal,
        isExempt: d.isExempt,
      }));
    }

    const maxVal = Math.max(6, ...bars.map((b) => Math.max(b.studied, b.goal)));
    [0, 0.25, 0.5, 0.75, 1].forEach((f) => {
      const val = Math.round(maxVal * f * 10) / 10;
      const y = pad.top + innerH - f * innerH;
      svg.appendChild(mk("line", {
        x1: pad.left,
        x2: W - pad.right,
        y1: y,
        y2: y,
        stroke: "var(--line-hairline)",
        "stroke-width": 1,
      }));
      const t = mk("text", {
        x: pad.left - 7,
        y: y + 4,
        "text-anchor": "end",
        fill: "var(--ink-tertiary)",
        "font-size": "10.5",
      });
      t.textContent = `${Math.round(val)}h`;
      svg.appendChild(t);
    });

    const step = innerW / Math.max(1, bars.length);
    const barW = Math.min(44, Math.max(5, step * 0.62));

    bars.forEach((b, i) => {
      const cx = pad.left + step * i + step / 2;
      const h = (b.studied / maxVal) * innerH;
      const y = pad.top + innerH - h;
      const color = b.isExempt
        ? "var(--heat-exempt-stripe)"
        : b.studied >= b.goal && b.goal > 0
          ? "var(--done-ink)"
          : "var(--signal)";

      // Goal marker tick
      if (!b.isExempt && b.goal > 0) {
        const gy = pad.top + innerH - (b.goal / maxVal) * innerH;
        svg.appendChild(mk("line", {
          x1: cx - barW / 2 - 2,
          x2: cx + barW / 2 + 2,
          y1: gy,
          y2: gy,
          stroke: "var(--ink-primary)",
          "stroke-width": 1.6,
          "stroke-dasharray": "3 2",
          opacity: "0.45",
        }));
      }

      const rect = mk("rect", {
        x: cx - barW / 2,
        y: Math.min(pad.top + innerH - 2, y),
        width: barW,
        height: Math.max(b.studied > 0 ? 3 : b.isExempt ? 6 : 2, h),
        rx: 3,
        fill: b.studied === 0 && !b.isExempt ? "var(--heat-0)" : color,
        class: "bar-rect",
      });

      rect.addEventListener("mouseenter", (e) => {
        const r = e.target.getBoundingClientRect();
        els.chartTooltip.innerHTML = `<strong>${escapeHtml(b.fullLabel)}</strong><br>${b.isExempt ? "Off / Tour day" : `${fmtHrs(b.studied)} / ${fmtHrs(b.goal)}`}`;
        els.chartTooltip.style.left = `${r.left + r.width / 2}px`;
        els.chartTooltip.style.top = `${r.top}px`;
        els.chartTooltip.hidden = false;
      });
      rect.addEventListener("mouseleave", () => {
        els.chartTooltip.hidden = true;
      });
      if (b.key) {
        rect.addEventListener("click", () => openDayModal(b.key));
      }
      svg.appendChild(rect);

      const showLbl = bars.length <= 15 || i % 2 === 0 || i === bars.length - 1;
      if (showLbl) {
        const lbl = mk("text", {
          x: cx,
          y: H - 10,
          "text-anchor": "middle",
          fill: "var(--ink-tertiary)",
          "font-size": "10.5",
        });
        lbl.textContent = b.label;
        svg.appendChild(lbl);
      }
    });
  }

  function renderBreakdown(m) {
    els.breakdownHead.innerHTML = "";
    els.breakdownBody.innerHTML = "";

    if (activeBreakdown === "days") {
      els.breakdownHead.innerHTML = `<tr><th>Date</th><th class="num-col">Goal</th><th class="num-col">Studied</th><th class="num-col">Balance</th><th>Status</th></tr>`;
      const rows = [...m.rangeDays].reverse();
      rows.forEach((d) => {
        const tr = document.createElement("tr");
        const bal = d.isExempt || !d.inTracking ? 0 : d.studied - d.goal;
        let pill = `<span class="status-pill pill-short">Missed</span>`;
        if (d.isExempt) pill = `<span class="status-pill pill-exempt">Off / Tour</span>`;
        else if (!d.inTracking && d.studied <= 0) pill = `<span class="status-pill pill-pre">Before start</span>`;
        else if (d.studied >= d.goal) pill = `<span class="status-pill pill-met">Met</span>`;
        else if (d.key === m.todayKey) pill = `<span class="status-pill pill-today">Today</span>`;

        tr.innerHTML = `
          <td><strong>${escapeHtml(fmtShortDate(d.key))}</strong></td>
          <td class="num-col">${d.isExempt || !d.inTracking ? "—" : fmtHrs(d.goal)}</td>
          <td class="num-col"><strong>${fmtHrs(d.studied)}</strong></td>
          <td class="num-col">${d.isExempt || !d.inTracking ? "—" : `${bal >= 0 ? "+" : ""}${fmtHrs(bal)}`}</td>
          <td>${pill}</td>
        `;
        tr.style.cursor = "pointer";
        tr.addEventListener("click", () => openDayModal(d.key));
        els.breakdownBody.appendChild(tr);
      });
    } else if (activeBreakdown === "months") {
      els.breakdownHead.innerHTML = `<tr><th>Month</th><th class="num-col">Goal</th><th class="num-col">Studied</th><th class="num-col">Off</th><th class="num-col">Hit %</th></tr>`;
      m.monthsList.forEach((row) => {
        const pct = row.goal > 0 ? Math.round((row.studied / row.goal) * 100) : 0;
        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td><strong>${escapeHtml(fmtMonthKey(row.key))}</strong></td>
          <td class="num-col">${fmtHrs(row.goal)}</td>
          <td class="num-col"><strong>${fmtHrs(row.studied)}</strong></td>
          <td class="num-col">${row.exempt}d</td>
          <td class="num-col">${pct}%</td>
        `;
        els.breakdownBody.appendChild(tr);
      });
    } else {
      els.breakdownHead.innerHTML = `<tr><th>Subject</th><th class="num-col">Hours</th><th class="num-col">Share</th></tr>`;
      const entries = Object.entries(m.subjectTotals).sort((a, b) => b[1] - a[1]);
      if (entries.length === 0) {
        els.breakdownBody.innerHTML = `<tr><td colspan="3" style="color:var(--ink-tertiary)">Start the timer or log hours to see subject totals.</td></tr>`;
        return;
      }
      const total = entries.reduce((a, b) => a + b[1], 0);
      entries.forEach(([name, hrs]) => {
        const share = total > 0 ? Math.round((hrs / total) * 100) : 0;
        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td><strong>${escapeHtml(name)}</strong></td>
          <td class="num-col"><strong>${fmtHrs(hrs)}</strong></td>
          <td class="num-col">${share}%</td>
        `;
        els.breakdownBody.appendChild(tr);
      });
    }
  }

  function openDayModal(key) {
    const entry = state.logs[key] || { manualHours: 0, sessions: [], exempt: false, exemptReason: "Tour / Travel", note: "" };
    els.dayEditDate.value = key;
    els.modalDayTitle.textContent = fmtLongDate(key);
    els.modalDayMeta.textContent = `Goal: ${fmtHrs(getGoalForDate(key))} · Total currently logged: ${fmtHrs(getStudiedForDate(key))}`;
    els.dayExemptToggle.checked = Boolean(entry.exempt);
    els.dayReasonField.hidden = !entry.exempt;
    els.dayExemptReason.value = entry.exemptReason || "Tour / Travel";
    els.dayManualHours.value = String(Number(entry.manualHours) || 0);
    els.dayNote.value = entry.note || "";

    const sessions = entry.sessions || [];
    els.daySessionsWrap.hidden = sessions.length === 0;
    els.daySessionsList.innerHTML = "";
    sessions.forEach((sess, idx) => {
      const div = document.createElement("div");
      div.className = "session-item";
      div.innerHTML = `
        <span><strong>${escapeHtml(sess.subject || "General")}</strong> — ${fmtHrs(sess.hours)}${sess.note ? ` · ${escapeHtml(sess.note)}` : ""}</span>
        <button type="button" class="icon-btn" aria-label="Remove session">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>
      `;
      div.querySelector("button").addEventListener("click", () => {
        ensureDay(key).sessions.splice(idx, 1);
        saveState();
        openDayModal(key);
        render();
      });
      els.daySessionsList.appendChild(div);
    });

    els.modalDay.showModal();
  }

  function render() {
    const metrics = computeMetrics();
    renderTimerUI();
    renderKPIs(metrics);
    renderHeatmap(metrics);
    renderChart(metrics);
    renderBreakdown(metrics);
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[ch]));
  }

  // Event bindings
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => document.getElementById(btn.dataset.closeModal).close());
  });

  els.timerSubject.addEventListener("change", () => {
    state.timer.subject = els.timerSubject.value;
    saveState();
    renderTimerUI();
  });

  els.btnTimerToggle.addEventListener("click", () => {
    if (state.timer.running) {
      state.timer.accumulatedMs = getElapsedTimerMs();
      state.timer.startedAt = null;
      state.timer.running = false;
    } else {
      state.timer.running = true;
      state.timer.startedAt = Date.now();
      state.timer.subject = els.timerSubject.value;
    }
    saveState();
    renderTimerUI();
  });

  els.btnTimerSave.addEventListener("click", () => {
    const ms = getElapsedTimerMs();
    if (ms < 1000) return;
    const hrs = Math.max(0.02, Math.round((ms / 3600000) * 100) / 100);
    const todayKey = getTodayKey();
    const day = ensureDay(todayKey);
    day.sessions.push({
      id: `s-${Date.now()}`,
      hours: hrs,
      subject: state.timer.subject || els.timerSubject.value,
      note: "Auto timer",
      source: "timer",
      ts: Date.now(),
    });
    state.timer.running = false;
    state.timer.startedAt = null;
    state.timer.accumulatedMs = 0;
    saveState();
    render();
    showToast(`Saved ${fmtHrs(hrs)} to today!`);
  });

  els.btnTimerDiscard.addEventListener("click", () => {
    state.timer.running = false;
    state.timer.startedAt = null;
    state.timer.accumulatedMs = 0;
    saveState();
    renderTimerUI();
    showToast("Timer reset.");
  });

  els.btnSkipToday.addEventListener("click", () => {
    const todayKey = getTodayKey();
    const day = ensureDay(todayKey);
    if (day.exempt) {
      day.exempt = false;
      day.exemptReason = "";
      showToast("Today counts toward your daily goal again.");
    } else {
      day.exempt = true;
      day.exemptReason = "Off / Tour";
      showToast("Today marked Off / Tour — zero backlog added.");
    }
    saveState();
    render();
  });

  document.querySelectorAll(".bump-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const add = Number(btn.dataset.bump) || 0;
      const cur = Number(els.manualHours.value) || 0;
      els.manualHours.value = String(Math.min(24, cur + add));
    });
  });

  els.formManual.addEventListener("submit", (e) => {
    e.preventDefault();
    const key = els.manualDate.value || getTodayKey();
    const hrs = Math.max(0, Math.min(24, parseFloat(els.manualHours.value) || 0));
    if (hrs <= 0) {
      showToast("Enter hours greater than 0.");
      return;
    }
    const day = ensureDay(key);
    day.sessions.push({
      id: `m-${Date.now()}`,
      hours: hrs,
      subject: els.manualSubject.value,
      note: els.manualNote.value.trim(),
      source: "manual",
      ts: Date.now(),
    });
    if (key < state.settings.startDate) {
      state.settings.startDate = key;
    }
    els.manualHours.value = "";
    els.manualNote.value = "";
    saveState();
    render();
    showToast(`Added ${fmtHrs(hrs)} to ${fmtShortDate(key)}.`);
  });

  document.querySelectorAll(".range-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      activeRange = tab.dataset.range;
      document.querySelectorAll(".range-tab").forEach((t) => {
        const a = t === tab;
        t.classList.toggle("is-active", a);
        t.setAttribute("aria-selected", a ? "true" : "false");
      });
      render();
    });
  });

  document.querySelectorAll(".bd-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      activeBreakdown = tab.dataset.bd;
      document.querySelectorAll(".bd-tab").forEach((t) => {
        const a = t === tab;
        t.classList.toggle("is-active", a);
        t.setAttribute("aria-selected", a ? "true" : "false");
      });
      renderBreakdown(computeMetrics());
    });
  });

  els.dayExemptToggle.addEventListener("change", () => {
    els.dayReasonField.hidden = !els.dayExemptToggle.checked;
  });

  els.formDay.addEventListener("submit", (e) => {
    e.preventDefault();
    const key = els.dayEditDate.value;
    const day = ensureDay(key);
    day.exempt = els.dayExemptToggle.checked;
    day.exemptReason = day.exempt ? els.dayExemptReason.value : "";
    day.manualHours = Math.max(0, Math.min(24, parseFloat(els.dayManualHours.value) || 0));
    day.note = els.dayNote.value.trim();
    saveState();
    els.modalDay.close();
    render();
    showToast(`Updated ${fmtShortDate(key)}.`);
  });

  els.btnClearDay.addEventListener("click", () => {
    const key = els.dayEditDate.value;
    delete state.logs[key];
    saveState();
    els.modalDay.close();
    render();
    showToast(`Cleared ${fmtShortDate(key)}.`);
  });

  els.btnExemptRange.addEventListener("click", () => {
    const today = getTodayKey();
    els.rangeStart.value = today;
    els.rangeEnd.value = toDateKey(addDays(parseDateKey(today), 2));
    els.modalExemptRange.showModal();
  });

  els.formExemptRange.addEventListener("submit", (e) => {
    e.preventDefault();
    const sKey = els.rangeStart.value;
    const eKey = els.rangeEnd.value;
    if (!sKey || !eKey || sKey > eKey) {
      showToast("Pick a valid start and end date.");
      return;
    }
    const reason = els.rangeReason.value;
    let count = 0;
    for (let d = parseDateKey(sKey); d <= parseDateKey(eKey) && count < 120; d = addDays(d, 1)) {
      const k = toDateKey(d);
      const day = ensureDay(k);
      day.exempt = true;
      day.exemptReason = reason;
      count++;
    }
    saveState();
    els.modalExemptRange.close();
    render();
    showToast(`Marked ${count} day(s) as ${reason} — zero backlog.`);
  });

  els.btnSettings.addEventListener("click", () => {
    els.setWeekdayGoal.value = String(state.settings.weekdayGoal);
    els.setWeekendGoal.value = String(state.settings.weekendGoal);
    els.setStartDate.value = state.settings.startDate;
    els.modalSettings.showModal();
  });

  els.formSettings.addEventListener("submit", (e) => {
    e.preventDefault();
    state.settings.weekdayGoal = Math.max(0.5, Math.min(16, parseFloat(els.setWeekdayGoal.value) || 3));
    state.settings.weekendGoal = Math.max(0.5, Math.min(16, parseFloat(els.setWeekendGoal.value) || 4.5));
    state.settings.startDate = els.setStartDate.value || getTodayKey();
    saveState();
    els.modalSettings.close();
    render();
    showToast("Goals updated.");
  });

  els.btnExport.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "gate-2028-daily-tracker.json";
    a.click();
    URL.revokeObjectURL(url);
    showToast("Exported gate-2028-daily-tracker.json");
  });

  els.inputImport.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        const clean = sanitizeTrackerState(parsed);
        if (!clean) throw new Error("Invalid");
        state = clean;
        saveState();
        populateSubjectSelects();
        render();
        showToast("Imported study tracker backup.");
      } catch {
        showToast("Invalid tracker JSON file.");
      }
      els.inputImport.value = "";
    };
    reader.readAsText(file);
  });

  window.addEventListener("storage", (e) => {
    if (e.key === PLANNER_STORAGE_KEY) {
      populateSubjectSelects();
    } else if (e.key === STORAGE_KEY && e.newValue) {
      try {
        const clean = sanitizeTrackerState(JSON.parse(e.newValue));
        if (clean) {
          state = clean;
          render();
        }
      } catch {
        // Ignore invalid cross-tab data
      }
    }
  });
  window.addEventListener("pagehide", () => {
    saveState(true);
    if (window.GateSync && typeof window.GateSync.flush === "function") window.GateSync.flush();
  });
  if (window.GateSync) {
    window.GateSync.register("tracker", (remote) => {
      const clean = sanitizeTrackerState(remote);
      if (clean) {
        state = clean;
        render();
      }
    });
  }

  // Init
  els.manualDate.value = getTodayKey();
  populateSubjectSelects();
  render();
  setInterval(() => {
    if (state.timer.running) {
      const elapsed = getElapsedTimerMs();
      els.timerDisplay.textContent = fmtClock(elapsed);
      if (elapsed >= 1000) {
        els.btnTimerSave.disabled = false;
        els.btnTimerDiscard.disabled = false;
      }
    }
  }, 1000);
})();
