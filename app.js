(() => {
  "use strict";

  const STORAGE_KEY = "gate_2028_planner_state_v1";
  const BACKUP_KEY = "gate_2028_planner_state_v1_bak";
  const EXAM_DATE = new Date("2028-02-06T09:30:00+05:30");
  const TARGET_MARKS = 100;
  const MAX_SLOTS_PER_MONTH = 2;

  const TIER_META = {
    tier1: {
      label: "Backend core",
      desc: "High overlap with Backend SDE interviews and OAs",
      colorVar: "var(--tier1-bar)",
    },
    tier2: {
      label: "Math & GA",
      desc: "Aptitude rounds, graph/probability intuition, latency mental model",
      colorVar: "var(--tier2-bar)",
    },
    tier3: {
      label: "GATE focus",
      desc: "Dedicated exam theory with lower direct interview overlap",
      colorVar: "var(--tier3-bar)",
    },
  };

  function createDefaultState() {
    return {
      subjects: [
        {
          id: "dm",
          name: "Discrete Mathematics",
          marks: 8,
          tier: "tier2",
          done: false,
          notes: "Logic, sets/relations/functions, posets & lattices, monoids/groups, graphs (connectivity, matching, colouring), combinatorics, recurrence relations, generating functions. Matches Sem 4 DMS.",
        },
        {
          id: "cprog",
          name: "C Programming",
          marks: 5,
          tier: "tier1",
          done: false,
          notes: "Pointers, arrays, strings, recursion, parameter passing, static/dynamic scoping. Solve GateOverflow C tracing PYQs early.",
        },
        {
          id: "cn",
          name: "Computer Networks",
          marks: 8,
          tier: "tier1",
          done: false,
          notes: "GATE 2027 streamlined: Layering, switching & performance metrics, error detection, MAC, Ethernet, DV/LS routing, IPv4 fragmentation/CIDR/NAT, TCP flow & congestion control, Socket API, DNS & HTTP. (Dropped: framing, bridging, ARP/DHCP/ICMP, UDP, SMTP, FTP, Email.)",
        },
        {
          id: "ds",
          name: "Data Structures",
          marks: 7,
          tier: "tier1",
          done: false,
          notes: "Stacks, queues, linked lists, trees, BST, binary heaps, graphs. Aligns with Sem 4 ADS. Pair with Java LeetCode practice.",
        },
        {
          id: "em",
          name: "Engineering Mathematics",
          marks: 7,
          tier: "tier2",
          done: false,
          notes: "Linear Algebra (eigenvalues, LU decomposition), Calculus (limits, differentiability, maxima/minima, integration), Probability & Statistics (Bayes, distributions).",
        },
        {
          id: "algo",
          name: "Algorithms",
          marks: 8,
          tier: "tier1",
          done: false,
          notes: "Searching, sorting, hashing, asymptotic worst-case complexity, greedy, DP, divide-and-conquer, traversals, MST, shortest paths.",
        },
        {
          id: "dl",
          name: "Digital Logic",
          marks: 6,
          tier: "tier3",
          done: false,
          notes: "GATE 2027 wording: Boolean algebra & minimization (algebraic, K-map, tabular), design of combinational & sequential circuits, fixed & floating point arithmetic.",
        },
        {
          id: "dbms",
          name: "Databases (DBMS)",
          marks: 7,
          tier: "tier1",
          done: false,
          notes: "ER model, relational algebra, tuple calculus, SQL, normal forms, B/B+ tree indexing, ACID transactions & concurrency control. Core Backend interview topic.",
        },
        {
          id: "coa",
          name: "COA",
          marks: 10,
          tier: "tier2",
          done: false,
          notes: "GATE 2027 update: Instruction set & addressing modes, ALU design, hardwired & microprogrammed control unit, memory interfacing/hierarchy/cache mapping, interrupt & DMA, pipelining & hazards.",
        },
        {
          id: "toc",
          name: "Theory of Computation",
          marks: 7,
          tier: "tier3",
          done: false,
          notes: "Regex & finite automata, CFG & PDA, pumping lemma, Myhill-Nerode, Turing machines & undecidability. Focus on proofs over rote tables.",
        },
        {
          id: "cd",
          name: "Compiler Design",
          marks: 5,
          tier: "tier3",
          done: false,
          notes: "Lexical analysis, parsing (LL/LR), SDT, runtime environments, intermediate code generation, local optimization & data flow analysis.",
        },
        {
          id: "os",
          name: "Operating Systems",
          marks: 7,
          tier: "tier1",
          done: false,
          notes: "System calls, processes, threads, IPC, concurrency & synchronization, deadlock, CPU/I/O scheduling, virtual memory, file systems. Core Backend interview topic.",
        },
        {
          id: "ga",
          name: "General Aptitude",
          marks: 15,
          tier: "tier2",
          done: false,
          notes: "Fixed 15 marks: Verbal/English (~5m) + Quantitative, Analytical & Spatial (~10m). Practice 20 min/day from Aug + Saturday FacePrep.",
        },
        {
          id: "rev-mock",
          name: "Revision & Mock",
          marks: 0,
          tier: "tier1",
          done: false,
          notes: "Dedicated full-length mocks (20-25 FLTs), 3-4 hr error analysis, Chandu's Checkbox MSQ method, and compressed short notes.",
        },
      ],
      months: [
        { id: "m-2026-12", label: "Dec 2026", tag: "", tagType: "", note: "", slots: ["cn", "cprog"], isExam: false },
        { id: "m-2027-01", label: "Jan 2027", tag: "", tagType: "", note: "", slots: ["dm", null], isExam: false },
        { id: "m-2027-02", label: "Feb 2027", tag: "Exams", tagType: "exam", note: "", slots: [null, null], isExam: false },
        { id: "m-2027-03", label: "Mar 2027", tag: "Exams", tagType: "exam", note: "", slots: [null, null], isExam: false },
        { id: "m-2027-04", label: "Apr 2027", tag: "", tagType: "", note: "", slots: ["ds", null], isExam: false },
        { id: "m-2027-05", label: "May 2027", tag: "", tagType: "", note: "", slots: ["em", "dl"], isExam: false },
        { id: "m-2027-06", label: "Jun 2027", tag: "", tagType: "", note: "", slots: ["algo", "dbms"], isExam: false },
        { id: "m-2027-07", label: "Jul 2027", tag: "", tagType: "", note: "", slots: ["coa", null], isExam: false },
        { id: "m-2027-08", label: "Aug 2027", tag: "", tagType: "", note: "", slots: ["toc", "os"], isExam: false },
        { id: "m-2027-09", label: "Sep 2027", tag: "", tagType: "", note: "", slots: ["cd", null], isExam: false },
        { id: "m-2027-10", label: "Oct 2027", tag: "", tagType: "", note: "", slots: ["ga", null], isExam: false },
        { id: "m-2027-11", label: "Nov 2027", tag: "ESE Exams", tagType: "exam", note: "", slots: [null, null], isExam: false },
        { id: "m-2027-12", label: "Dec 2027", tag: "ESE Exams", tagType: "exam", note: "", slots: [null, null], isExam: false },
        { id: "m-2028-01", label: "Jan 2028", tag: "Revision & Practice", tagType: "rev", note: "", slots: ["rev-mock", null], isExam: false },
        { id: "m-2028-02", label: "Feb 2028", tag: "GATE Exam", tagType: "gate", note: "", slots: [null, null], isExam: true },
      ],
    };
  }

  let state = loadState();
  let undoStack = [];
  let activeFilter = "all";
  let currentView = "grid";
  let assignTarget = null;
  let pendingDeleteMonthIdx = null;
  let dragPayload = null;
  let prevDisplayed = { planned: 0, completed: 0, slots: 0 };
  let toastTimer = null;

  const els = {
    kpiPlanned: document.getElementById("kpi-planned"),
    kpiSubjects: document.getElementById("kpi-subjects"),
    kpiSubjectsMax: document.getElementById("kpi-subjects-max"),
    nbaRoadmapStrip: document.getElementById("nba-roadmap-strip"),
    cdMonths: document.getElementById("cd-months"),
    cdDays: document.getElementById("cd-days"),
    cdHours: document.getElementById("cd-hours"),
    cdMins: document.getElementById("cd-mins"),
    cdSecs: document.getElementById("cd-secs"),
    saveIndicator: document.getElementById("save-indicator"),
    footerTotalEcho: document.getElementById("footer-total-echo"),
    subjectBank: document.getElementById("subject-bank"),
    monthsContainer: document.getElementById("months-container"),
    monthsTableWrap: document.getElementById("months-table-wrap"),
    monthsTableBody: document.getElementById("months-table-body"),
    btnUndo: document.getElementById("btn-undo"),
    btnExport: document.getElementById("btn-export"),
    inputImport: document.getElementById("input-import"),
    btnReset: document.getElementById("btn-reset"),
    btnConfirmReset: document.getElementById("btn-confirm-reset"),
    btnAddMonth: document.getElementById("btn-add-month"),
    btnOpenCustom: document.getElementById("btn-open-custom"),
    viewGrid: document.getElementById("view-grid"),
    viewTable: document.getElementById("view-table"),
    modalAssign: document.getElementById("modal-assign"),
    modalAssignDesc: document.getElementById("modal-assign-desc"),
    assignPickerList: document.getElementById("assign-picker-list"),
    btnAssignCreate: document.getElementById("btn-assign-create"),
    modalSubject: document.getElementById("modal-subject"),
    modalSubjectTitle: document.getElementById("modal-subject-title"),
    formSubject: document.getElementById("form-subject"),
    subEditId: document.getElementById("sub-edit-id"),
    subName: document.getElementById("sub-name"),
    subMarks: document.getElementById("sub-marks"),
    subTier: document.getElementById("sub-tier"),
    subNotes: document.getElementById("sub-notes"),
    btnDeleteSubject: document.getElementById("btn-delete-subject"),
    modalMonth: document.getElementById("modal-month"),
    formMonth: document.getElementById("form-month"),
    monthLabel: document.getElementById("month-label"),
    monthNote: document.getElementById("month-note"),
    modalReset: document.getElementById("modal-reset"),
    modalDeleteMonth: document.getElementById("modal-delete-month"),
    modalDelMonthDesc: document.getElementById("modal-del-month-desc"),
    btnConfirmDelMonth: document.getElementById("btn-confirm-del-month"),
    toast: document.getElementById("toast"),
  };

  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const VALID_TIERS = new Set(["tier1", "tier2", "tier3"]);
  const VALID_TAG_TYPES = new Set(["", "exam", "rev", "gate"]);

  function sanitizeState(parsed) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (!Array.isArray(parsed.subjects) || !Array.isArray(parsed.months) || parsed.months.length === 0) {
      return null;
    }
    const subjects = parsed.subjects
      .slice(0, 100)
      .filter((s) => s && typeof s === "object" && !Array.isArray(s)
        && typeof s.id === "string" && !FORBIDDEN_KEYS.has(s.id) && s.id.length <= 64
        && typeof s.name === "string" && s.name.trim().length > 0)
      .map((s) => ({
        id: s.id,
        name: s.name.slice(0, 64),
        marks: Number.isFinite(Number(s.marks)) ? Math.max(0, Math.min(100, Number(s.marks))) : 0,
        tier: VALID_TIERS.has(s.tier) ? s.tier : "tier1",
        done: Boolean(s.done),
        notes: typeof s.notes === "string" ? s.notes.slice(0, 1000) : "",
      }));
    const validIds = new Set(subjects.map((s) => s.id));
    const months = parsed.months
      .slice(0, 60)
      .filter((m) => m && typeof m === "object" && !Array.isArray(m)
        && typeof m.id === "string" && !FORBIDDEN_KEYS.has(m.id) && m.id.length <= 64
        && typeof m.label === "string" && m.label.trim().length > 0)
      .map((m) => ({
        id: m.id,
        label: m.label.slice(0, 32),
        tag: typeof m.tag === "string" ? m.tag.slice(0, 32) : "",
        tagType: VALID_TAG_TYPES.has(m.tagType) ? m.tagType : "",
        note: typeof m.note === "string" ? m.note.slice(0, 120) : "",
        slots: [
          typeof m.slots?.[0] === "string" && validIds.has(m.slots[0]) ? m.slots[0] : null,
          typeof m.slots?.[1] === "string" && validIds.has(m.slots[1]) ? m.slots[1] : null,
        ],
        isExam: Boolean(m.isExam),
      }));
    return months.length > 0 ? { subjects, months } : null;
  }

  function loadState() {
    for (const key of [STORAGE_KEY, BACKUP_KEY]) {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const clean = sanitizeState(JSON.parse(raw));
        if (clean) {
          if (key === BACKUP_KEY) {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
          }
          return clean;
        }
      } catch {
        // Try backup key before falling back
      }
    }
    return createDefaultState();
  }

  function pushUndo() {
    undoStack.push(JSON.stringify(state));
    if (undoStack.length > 30) undoStack.shift();
    els.btnUndo.disabled = undoStack.length === 0;
  }

  function saveState(skipCloud = false) {
    try {
      const serialized = JSON.stringify(state);
      localStorage.setItem(STORAGE_KEY, serialized);
      localStorage.setItem(BACKUP_KEY, serialized);
      els.saveIndicator.textContent = "Saved locally";
      if (!skipCloud && window.GateSync) window.GateSync.push("planner", state);
    } catch {
      els.saveIndicator.textContent = "Storage full";
    }
  }

  function formatNum(val) {
    const num = Number(val) || 0;
    return Number.isInteger(num) ? String(num) : num.toFixed(1).replace(/\.0$/, "");
  }

  function getSubject(id) {
    return state.subjects.find((s) => s.id === id) || null;
  }

  function findSubjectLocation(subjectId) {
    for (let mi = 0; mi < state.months.length; mi++) {
      const si = state.months[mi].slots.indexOf(subjectId);
      if (si !== -1) return { monthIndex: mi, slotIndex: si };
    }
    return null;
  }

  function showToast(msg) {
    clearTimeout(toastTimer);
    els.toast.textContent = msg;
    els.toast.hidden = false;
    toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, 2800);
  }

  function popElement(el) {
    if (!el) return;
    el.classList.remove("is-popping");
    void el.offsetWidth;
    el.classList.add("is-popping");
  }

  function animateValue(el, start, end, duration = 360) {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || start === end) {
      el.textContent = formatNum(end);
      return;
    }
    const t0 = performance.now();
    function tick(now) {
      const p = Math.min(1, (now - t0) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      const cur = start + (end - start) * eased;
      el.textContent = Number.isInteger(end) ? String(Math.round(cur)) : cur.toFixed(1).replace(/\.0$/, "");
      if (p < 1) requestAnimationFrame(tick);
      else el.textContent = formatNum(end);
    }
    requestAnimationFrame(tick);
  }

  function computeTotals() {
    let cumulative = 0;
    let cumulativeDone = 0;
    let filledSlots = 0;
    const tierTotals = { tier1: 0, tier2: 0, tier3: 0 };

    const monthStats = state.months.map((m) => {
      let monthMarks = 0;
      let monthDone = 0;
      const resolved = m.slots.map((sid) => {
        if (!sid) return null;
        const s = getSubject(sid);
        if (!s) return null;
        filledSlots++;
        const val = Math.max(0, Number(s.marks) || 0);
        monthMarks += val;
        if (s.done) monthDone += val;
        tierTotals[s.tier] = (tierTotals[s.tier] || 0) + val;
        return s;
      });
      cumulative += monthMarks;
      cumulativeDone += monthDone;
      return {
        month: m,
        resolved,
        monthMarks,
        monthDone,
        cumulative,
        cumulativeDone,
        usedSlots: resolved.filter(Boolean).length,
      };
    });

    const totalMarks = cumulative;
    const completedMarks = cumulativeDone;
    const maxSlots = state.months.length * MAX_SLOTS_PER_MONTH;
    const unassignedCount = state.subjects.filter((s) => !findSubjectLocation(s.id)).length;

    return {
      monthStats,
      totalMarks,
      completedMarks,
      filledSlots,
      maxSlots,
      unassignedCount,
      tierTotals,
    };
  }

  function updateCountdown() {
    const now = new Date();
    if (now >= EXAM_DATE) {
      els.cdMonths.textContent = "0";
      els.cdDays.textContent = "0";
      els.cdHours.textContent = "00";
      els.cdMins.textContent = "00";
      els.cdSecs.textContent = "00";
      return;
    }

    // Calendar-accurate months + remaining days/hours/minutes/seconds
    const addMonths = (base, n) => {
      const d = new Date(base.getTime());
      d.setMonth(d.getMonth() + n);
      return d;
    };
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

    els.cdMonths.textContent = String(months);
    els.cdDays.textContent = String(days);
    els.cdHours.textContent = String(hours).padStart(2, "0");
    els.cdMins.textContent = String(mins).padStart(2, "0");
    els.cdSecs.textContent = String(secs).padStart(2, "0");
  }

  function renderKPIs(totals) {
    animateValue(els.kpiPlanned, prevDisplayed.planned, totals.totalMarks);
    animateValue(els.kpiSubjects, prevDisplayed.slots, totals.filledSlots);

    prevDisplayed.planned = totals.totalMarks;
    prevDisplayed.completed = totals.completedMarks;
    prevDisplayed.slots = totals.filledSlots;

    const over = totals.totalMarks > TARGET_MARKS;
    els.kpiPlanned.classList.toggle("is-over", over);
    els.kpiSubjectsMax.textContent = `/${totals.maxSlots}`;
    els.footerTotalEcho.textContent = `Total planned: ${formatNum(totals.totalMarks)} marks (${formatNum(totals.completedMarks)} done)`;
  }

  function renderBank() {
    els.subjectBank.innerHTML = "";
    const filtered = state.subjects.filter((s) => {
      if (activeFilter === "all") return true;
      if (activeFilter === "unassigned") return !findSubjectLocation(s.id);
      return s.tier === activeFilter;
    });

    if (filtered.length === 0) {
      const empty = document.createElement("p");
      empty.className = "bank-empty";
      empty.textContent = activeFilter === "unassigned"
        ? "All subjects are assigned to months."
        : "No subjects match this filter.";
      els.subjectBank.appendChild(empty);
      return;
    }

    filtered.forEach((s) => {
      const loc = findSubjectLocation(s.id);
      const monthRef = loc ? state.months[loc.monthIndex].label.replace(" 20", " '") : "";
      const chip = document.createElement("div");
      chip.className = `subject-chip${loc ? " is-placed" : ""}`;
      chip.draggable = true;
      chip.dataset.subjectId = s.id;
      chip.setAttribute("role", "button");
      chip.tabIndex = 0;
      chip.setAttribute("aria-label", `${s.name}, ${formatNum(s.marks)} marks${loc ? `, placed in ${state.months[loc.monthIndex].label}` : ", unassigned"}. Press Enter to edit.`);
      chip.title = loc ? `Placed in ${state.months[loc.monthIndex].label} — click to edit details` : "Drag into a month slot or click to edit";
      chip.innerHTML = `
        <span class="chip-left">
          <span class="tier-tag tier-tag-${s.tier}" aria-hidden="true"></span>
          <span class="chip-name">${escapeHtml(s.name)}</span>
        </span>
        <span class="chip-right">
          ${monthRef ? `<span class="chip-month-ref">${escapeHtml(monthRef)}</span>` : ""}
          <span class="chip-marks chip-marks-${s.tier}">${formatNum(s.marks)}m</span>
        </span>
      `;

      chip.addEventListener("dragstart", (e) => {
        dragPayload = { source: "bank", subjectId: s.id };
        chip.classList.add("is-dragging");
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", s.id);
      });
      chip.addEventListener("dragend", () => {
        chip.classList.remove("is-dragging");
        dragPayload = null;
      });
      chip.addEventListener("click", () => openSubjectModal(s.id));
      chip.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openSubjectModal(s.id);
        }
      });

      els.subjectBank.appendChild(chip);
    });
  }

  function renderMonths(totals) {
    els.monthsContainer.innerHTML = "";
    const shared = window.GateShared;
    const syllabusData = shared ? shared.readSyllabusState() : null;
    totals.monthStats.forEach((ms, mIdx) => {
      const m = ms.month;
      const card = document.createElement("article");
      card.className = `month-card${m.isExam ? " is-exam-month" : ""}`;
      card.style.animationDelay = `${Math.min(mIdx * 28, 280)}ms`;
      card.dataset.monthId = m.id;

      // Top row (clean, no subtitle/caption input)
      const tagHtml = m.tag
        ? `<span class="month-tag month-tag-${escapeAttr(m.tagType || "exam")}">${escapeHtml(m.tag)}</span>`
        : "";
      const top = document.createElement("div");
      top.className = "month-top";
      top.innerHTML = `
        <div class="month-title-wrap">
          <div class="month-name-row">
            <h3 class="month-title">${escapeHtml(m.label)}</h3>
            <span class="slot-count-badge${ms.usedSlots === MAX_SLOTS_PER_MONTH ? " is-full" : ""}">${ms.usedSlots}/${MAX_SLOTS_PER_MONTH}</span>
            ${tagHtml}
          </div>
        </div>
        <button class="icon-btn" type="button" title="Remove month" aria-label="Remove ${escapeAttr(m.label)}">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="3 6 5 6 21 6"></polyline>
            <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path>
            <path d="M10 11v6"></path>
            <path d="M14 11v6"></path>
          </svg>
        </button>
      `;

      const delBtn = top.querySelector(".icon-btn");
      delBtn.addEventListener("click", () => {
        if (state.months.length <= 1) {
          showToast("Keep at least one month in your roadmap.");
          return;
        }
        pendingDeleteMonthIdx = mIdx;
        const usedNames = ms.resolved.filter(Boolean).map((s) => s.name).join(" and ");
        els.modalDelMonthDesc.textContent = usedNames
          ? `Remove ${m.label}? ${usedNames} will move back to the Subject Bank.`
          : `Remove empty month ${m.label}? You can always undo or add it back.`;
        els.modalDeleteMonth.showModal();
      });

      // Slots stack (strictly 2 slots)
      const stack = document.createElement("div");
      stack.className = "slots-stack";
      let monthDoneCh = 0;
      let monthTotalCh = 0;
      let monthDoneChecks = 0;
      let monthTotalChecks = 0;

      for (let sIdx = 0; sIdx < MAX_SLOTS_PER_MONTH; sIdx++) {
        const sub = ms.resolved[sIdx];
        const slotEl = document.createElement("div");
        slotEl.className = `slot-box${sub ? " is-filled" : ""}${sub && sub.done ? " is-done" : ""}`;
        slotEl.dataset.monthIndex = String(mIdx);
        slotEl.dataset.slotIndex = String(sIdx);

        if (!sub) {
          const emptyBtn = document.createElement("button");
          emptyBtn.type = "button";
          emptyBtn.className = "slot-empty-btn";
          emptyBtn.innerHTML = `
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19"></line>
              <line x1="5" y1="12" x2="19" y2="12"></line>
            </svg>
            <span>Assign subject (slot ${sIdx + 1})</span>
          `;
          emptyBtn.addEventListener("click", () => openAssignModal(mIdx, sIdx));
          slotEl.appendChild(emptyBtn);
        } else {
          const subProg = shared && syllabusData ? shared.computeSubjectProgressForPlannerId(sub.id, syllabusData) : null;
          if (subProg) {
            monthDoneCh += subProg.doneCh;
            monthTotalCh += subProg.totalCh;
            monthDoneChecks += subProg.doneChecks || 0;
            monthTotalChecks += subProg.totalChecks || 0;
          }
          const slotBarHtml = subProg
            ? `<div class="slot-progress-track" title="Live Syllabus: ${subProg.pct}% (${subProg.doneCh}/${subProg.totalCh} chapters)"><div class="slot-progress-fill" style="transform:scaleX(${subProg.pct / 100})"></div></div>`
            : "";
          slotEl.draggable = true;
          slotEl.innerHTML = `
            <div class="slot-content">
              <div class="slot-left">
                <button class="done-check${sub.done ? " is-checked" : ""}" type="button" aria-label="Mark ${escapeAttr(sub.name)} complete" aria-pressed="${sub.done ? "true" : "false"}">
                  ${sub.done ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>' : ""}
                </button>
                <div class="slot-title-group">
                  <span class="slot-subject-name" title="${escapeAttr(sub.name)}">${escapeHtml(sub.name)}</span>
                  <span class="slot-tier-label">${TIER_META[sub.tier].label}${subProg ? ` · ${subProg.pct}%` : ""}</span>
                  ${slotBarHtml}
                </div>
              </div>
              <div class="slot-right">
                <label class="inline-marks-wrap" title="Edit marks">
                  <input class="inline-marks-input" type="number" min="0" max="100" step="0.5" value="${formatNum(sub.marks)}" aria-label="Marks for ${escapeAttr(sub.name)}">
                  <span class="inline-marks-suffix">m</span>
                </label>
                <button class="icon-btn btn-info-sub" type="button" title="Syllabus notes & edit" aria-label="Edit ${escapeAttr(sub.name)} details">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="10"></circle>
                    <line x1="12" y1="16" x2="12" y2="12"></line>
                    <line x1="12" y1="8" x2="12.01" y2="8"></line>
                  </svg>
                </button>
                <button class="icon-btn btn-unassign" type="button" title="Remove from slot" aria-label="Remove ${escapeAttr(sub.name)} from ${escapeAttr(m.label)}">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                  </svg>
                </button>
              </div>
            </div>
          `;

          const doneBtn = slotEl.querySelector(".done-check");
          doneBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            pushUndo();
            sub.done = !sub.done;
            saveState();
            render();
          });

          const marksInput = slotEl.querySelector(".inline-marks-input");
          marksInput.addEventListener("click", (e) => e.stopPropagation());
          marksInput.addEventListener("change", () => {
            const val = Math.max(0, Math.min(100, parseFloat(marksInput.value) || 0));
            pushUndo();
            sub.marks = val;
            saveState();
            render();
            popElement(document.querySelector(`[data-month-id="${m.id}"] .month-subtotal`));
          });

          slotEl.querySelector(".btn-info-sub").addEventListener("click", (e) => {
            e.stopPropagation();
            openSubjectModal(sub.id);
          });

          slotEl.querySelector(".btn-unassign").addEventListener("click", (e) => {
            e.stopPropagation();
            pushUndo();
            m.slots[sIdx] = null;
            saveState();
            render();
          });

          slotEl.addEventListener("dragstart", (e) => {
            if (e.target.closest("input, button")) {
              e.preventDefault();
              return;
            }
            dragPayload = { source: "slot", subjectId: sub.id, monthIndex: mIdx, slotIndex: sIdx };
            slotEl.classList.add("is-dragging");
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", sub.id);
          });
          slotEl.addEventListener("dragend", () => {
            slotEl.classList.remove("is-dragging");
            dragPayload = null;
          });
        }

        // Drop target handlers
        slotEl.addEventListener("dragover", (e) => {
          e.preventDefault();
          slotEl.classList.add("is-drop-over");
        });
        slotEl.addEventListener("dragleave", () => {
          slotEl.classList.remove("is-drop-over");
        });
        slotEl.addEventListener("drop", (e) => {
          e.preventDefault();
          slotEl.classList.remove("is-drop-over");
          handleDropOnSlot(mIdx, sIdx, card);
        });

        stack.appendChild(slotEl);
      }

      // Month card-level drop enforces 2-subject cap politely
      card.addEventListener("dragover", (e) => {
        if (!e.target.closest(".slot-box")) e.preventDefault();
      });
      card.addEventListener("drop", (e) => {
        if (e.target.closest(".slot-box")) return;
        e.preventDefault();
        const emptyIdx = m.slots.indexOf(null);
        if (emptyIdx === -1) {
          card.classList.remove("is-shake");
          void card.offsetWidth;
          card.classList.add("is-shake");
          showToast(`${m.label} already has 2 subjects. Drop onto a slot to swap.`);
          return;
        }
        handleDropOnSlot(mIdx, emptyIdx, card);
      });

      // Footer totals + live Syllabus progress bar
      const foot = document.createElement("div");
      foot.className = "month-foot";
      const livePct = monthTotalChecks > 0 ? Math.round((monthDoneChecks / monthTotalChecks) * 100) : null;
      const liveBarHtml = livePct !== null
        ? `<div class="month-live-progress" title="${monthDoneCh}/${monthTotalCh} chapters done (${monthDoneChecks}/${monthTotalChecks} checks)"><div class="month-live-track"><div class="month-live-fill" style="transform:scaleX(${livePct / 100})"></div></div><span>${livePct}%</span></div>`
        : "";
      foot.innerHTML = `
        <span class="month-subtotal">Month: ${formatNum(ms.monthMarks)} marks</span>
        <span class="month-cumulative">Running total: ${formatNum(ms.cumulative)}</span>
      `;

      card.appendChild(top);
      card.appendChild(stack);
      if (liveBarHtml) {
        const barWrap = document.createElement("div");
        barWrap.innerHTML = liveBarHtml;
        card.appendChild(barWrap.firstElementChild);
      }
      card.appendChild(foot);
      els.monthsContainer.appendChild(card);
    });
  }

  function renderTable(totals) {
    els.monthsTableBody.innerHTML = "";
    totals.monthStats.forEach((ms) => {
      const m = ms.month;
      const tr = document.createElement("tr");
      const slotHtml = (sub) => {
        if (!sub) return `<span class="table-empty">Open</span>`;
        return `<span class="table-slot-pill"><span class="tier-tag tier-tag-${sub.tier}"></span>${escapeHtml(sub.name)} (${formatNum(sub.marks)}m)</span>`;
      };
      const tagHtml = m.tag
        ? ` <span class="month-tag month-tag-${escapeAttr(m.tagType || "exam")}">${escapeHtml(m.tag)}</span>`
        : "";
      tr.innerHTML = `
        <td><strong>${escapeHtml(m.label)}</strong>${tagHtml}</td>
        <td>${slotHtml(ms.resolved[0])}</td>
        <td>${slotHtml(ms.resolved[1])}</td>
        <td class="num-col"><strong>${formatNum(ms.monthMarks)}</strong></td>
        <td class="num-col">${formatNum(ms.cumulative)}</td>
      `;
      els.monthsTableBody.appendChild(tr);
    });
  }

  function handleDropOnSlot(targetMonthIdx, targetSlotIdx, cardEl) {
    if (!dragPayload) return;
    const targetMonth = state.months[targetMonthIdx];
    const incomingId = dragPayload.subjectId;
    const existingTargetId = targetMonth.slots[targetSlotIdx];

    if (existingTargetId === incomingId) return;

    pushUndo();

    if (dragPayload.source === "slot") {
      const srcMonth = state.months[dragPayload.monthIndex];
      const srcSlotIdx = dragPayload.slotIndex;
      srcMonth.slots[srcSlotIdx] = existingTargetId || null;
      targetMonth.slots[targetSlotIdx] = incomingId;
    } else {
      const prevLoc = findSubjectLocation(incomingId);
      if (prevLoc) {
        state.months[prevLoc.monthIndex].slots[prevLoc.slotIndex] = existingTargetId || null;
      }
      targetMonth.slots[targetSlotIdx] = incomingId;
    }

    saveState();
    render();
    if (cardEl) {
      const subEl = document.querySelector(`[data-month-id="${targetMonth.id}"] .month-subtotal`);
      popElement(subEl);
    }
    showToast(existingTargetId ? `Swapped into ${targetMonth.label}.` : `Moved to ${targetMonth.label}.`);
  }

  function openAssignModal(monthIdx, slotIdx) {
    assignTarget = { monthIdx, slotIdx };
    const month = state.months[monthIdx];
    els.modalAssignDesc.textContent = `Choose a subject for ${month.label} (slot ${slotIdx + 1} of ${MAX_SLOTS_PER_MONTH}).`;
    els.assignPickerList.innerHTML = "";

    const sorted = [...state.subjects].sort((a, b) => {
      const aPlaced = findSubjectLocation(a.id) ? 1 : 0;
      const bPlaced = findSubjectLocation(b.id) ? 1 : 0;
      return aPlaced - bPlaced;
    });

    sorted.forEach((s) => {
      const loc = findSubjectLocation(s.id);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "picker-item";
      btn.innerHTML = `
        <span class="picker-meta">
          <span class="tier-tag tier-tag-${s.tier}"></span>
          <span>${escapeHtml(s.name)}</span>
        </span>
        <span class="picker-sub">${formatNum(s.marks)} marks${loc ? ` · Currently ${state.months[loc.monthIndex].label}` : " · Unassigned"}</span>
      `;
      btn.addEventListener("click", () => {
        pushUndo();
        if (loc) state.months[loc.monthIndex].slots[loc.slotIndex] = null;
        state.months[monthIdx].slots[slotIdx] = s.id;
        saveState();
        els.modalAssign.close();
        render();
        showToast(`Assigned ${s.name} to ${month.label}.`);
      });
      els.assignPickerList.appendChild(btn);
    });

    els.modalAssign.showModal();
  }

  function openSubjectModal(subjectId = null) {
    const sub = subjectId ? getSubject(subjectId) : null;
    els.modalSubjectTitle.textContent = sub ? `Edit ${sub.name}` : "New custom subject";
    els.subEditId.value = sub ? sub.id : "";
    els.subName.value = sub ? sub.name : "";
    els.subMarks.value = sub ? formatNum(sub.marks) : "5";
    els.subTier.value = sub ? sub.tier : "tier1";
    els.subNotes.value = sub ? sub.notes || "" : "";
    els.btnDeleteSubject.hidden = !sub;
    els.modalSubject.showModal();
  }

  function renderNextBestActionStrip() {
    if (!els.nbaRoadmapStrip || !window.GateShared) return;
    const nba = window.GateShared.computeNextBestAction(state);
    const readiness = window.GateShared.computeReadinessScore();
    const proj = typeof window.GateShared.computeProjectedFinish === "function"
      ? window.GateShared.computeProjectedFinish(null, null, state)
      : null;
    const pacePillHtml = proj
      ? `<a href="tracker.html#roi-card" class="pace-pill is-${escapeAttr(proj.status)}" title="Projected syllabus finish vs Oct–Nov 2027 target (${escapeAttr(proj.basis)})">${escapeHtml(proj.status === "baseline" ? "Pace: Add logs" : proj.status === "done" ? "Syllabus complete" : `${proj.statusLabel} · ${proj.projectedLabel}`)}</a>`
      : "";
    if (!nba) {
      if (pacePillHtml) {
        els.nbaRoadmapStrip.hidden = false;
        els.nbaRoadmapStrip.innerHTML = `<div class="nba-slim-left"><span class="nba-slim-badge">Pace</span><span class="nba-slim-text">Track Marks ROI &amp; syllabus finish velocity</span></div><div class="nba-slim-right">${pacePillHtml}</div>`;
      } else {
        els.nbaRoadmapStrip.hidden = true;
      }
      return;
    }
    els.nbaRoadmapStrip.hidden = false;
    els.nbaRoadmapStrip.innerHTML = `
      <div class="nba-slim-left">
        <span class="nba-slim-badge">Next up</span>
        <span class="nba-slim-text" title="${escapeAttr(`${nba.subjectName}: ${nba.chapterTitle} (${nba.step})`)}">${escapeHtml(nba.trackerSubject)} — ${escapeHtml(nba.chapterTitle)} · ${escapeHtml(nba.step)} (~${nba.estMin}m)</span>
      </div>
      <div class="nba-slim-right">
        ${pacePillHtml}
        <span class="readiness-pill" title="Weighted by marks × completion × freshness">Readiness <strong>${readiness.score}%</strong></span>
        <a class="btn btn-primary btn-sm" href="${escapeAttr(nba.url)}">Start session</a>
      </div>
    `;
  }

  function render() {
    const totals = computeTotals();
    renderKPIs(totals);
    renderNextBestActionStrip();
    renderBank();
    renderMonths(totals);
    renderTable(totals);
    els.monthsContainer.hidden = currentView !== "grid";
    els.monthsTableWrap.hidden = currentView !== "table";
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

  function escapeAttr(str) {
    return escapeHtml(str);
  }

  // Event bindings
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById(btn.dataset.closeModal).close();
    });
  });

  document.querySelectorAll(".filter-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      activeFilter = tab.dataset.filter;
      document.querySelectorAll(".filter-tab").forEach((t) => {
        const active = t === tab;
        t.classList.toggle("is-active", active);
        t.setAttribute("aria-selected", active ? "true" : "false");
      });
      renderBank();
    });
  });

  els.viewGrid.addEventListener("click", () => {
    currentView = "grid";
    els.viewGrid.classList.add("is-active");
    els.viewGrid.setAttribute("aria-pressed", "true");
    els.viewTable.classList.remove("is-active");
    els.viewTable.setAttribute("aria-pressed", "false");
    render();
  });

  els.viewTable.addEventListener("click", () => {
    currentView = "table";
    els.viewTable.classList.add("is-active");
    els.viewTable.setAttribute("aria-pressed", "true");
    els.viewGrid.classList.remove("is-active");
    els.viewGrid.setAttribute("aria-pressed", "false");
    render();
  });

  els.btnOpenCustom.addEventListener("click", () => openSubjectModal(null));

  els.btnAssignCreate.addEventListener("click", () => {
    els.modalAssign.close();
    openSubjectModal(null);
  });

  els.formSubject.addEventListener("submit", (e) => {
    e.preventDefault();
    const id = els.subEditId.value.trim();
    const name = els.subName.value.trim();
    const marks = Math.max(0, Math.min(100, parseFloat(els.subMarks.value) || 0));
    const tier = els.subTier.value;
    const notes = els.subNotes.value.trim();
    if (!name) return;

    pushUndo();
    if (id) {
      const s = getSubject(id);
      if (s) {
        s.name = name;
        s.marks = marks;
        s.tier = tier;
        s.notes = notes;
      }
      showToast(`Updated ${name}.`);
    } else {
      const newId = `custom-${Date.now()}`;
      state.subjects.push({ id: newId, name, marks, tier, done: false, notes });
      if (assignTarget && !state.months[assignTarget.monthIdx].slots[assignTarget.slotIdx]) {
        state.months[assignTarget.monthIdx].slots[assignTarget.slotIdx] = newId;
        assignTarget = null;
      }
      showToast(`Added ${name} (${formatNum(marks)} marks).`);
    }
    saveState();
    els.modalSubject.close();
    render();
  });

  els.btnDeleteSubject.addEventListener("click", () => {
    const id = els.subEditId.value.trim();
    const s = getSubject(id);
    if (!s) return;
    pushUndo();
    state.subjects = state.subjects.filter((item) => item.id !== id);
    state.months.forEach((m) => {
      m.slots = m.slots.map((sid) => (sid === id ? null : sid));
    });
    saveState();
    els.modalSubject.close();
    render();
    showToast(`Deleted ${s.name}.`);
  });

  els.btnAddMonth.addEventListener("click", () => {
    els.monthLabel.value = "";
    els.monthNote.value = "";
    els.modalMonth.showModal();
  });

  els.formMonth.addEventListener("submit", (e) => {
    e.preventDefault();
    const label = els.monthLabel.value.trim();
    if (!label) return;
    pushUndo();
    state.months.push({
      id: `m-${Date.now()}`,
      label,
      note: els.monthNote.value.trim(),
      slots: [null, null],
      isExam: false,
    });
    saveState();
    els.modalMonth.close();
    render();
    showToast(`Added ${label} with 2 open slots.`);
  });

  els.btnUndo.addEventListener("click", doUndo);

  function doUndo() {
    if (undoStack.length === 0) return;
    state = JSON.parse(undoStack.pop());
    els.btnUndo.disabled = undoStack.length === 0;
    saveState();
    render();
    showToast("Undid last change.");
  }

  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.target.closest("input, textarea")) {
      e.preventDefault();
      doUndo();
    }
  });

  els.btnReset.addEventListener("click", () => els.modalReset.showModal());

  els.btnConfirmReset.addEventListener("click", () => {
    pushUndo();
    state = createDefaultState();
    saveState();
    els.modalReset.close();
    render();
    showToast("Default GATE 2028 roadmap restored.");
  });

  els.btnExport.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "gate-2028-roadmap.json";
    a.click();
    URL.revokeObjectURL(url);
    showToast("Exported gate-2028-roadmap.json");
  });

  els.inputImport.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        const clean = sanitizeState(parsed);
        if (!clean) {
          throw new Error("Invalid shape");
        }
        pushUndo();
        state = clean;
        saveState();
        render();
        showToast("Imported roadmap successfully.");
      } catch {
        showToast("Could not import JSON — invalid planner file.");
      }
      els.inputImport.value = "";
    };
    reader.readAsText(file);
  });

  els.btnConfirmDelMonth.addEventListener("click", () => {
    if (pendingDeleteMonthIdx === null) return;
    const removed = state.months[pendingDeleteMonthIdx];
    if (!removed) return;
    pushUndo();
    state.months.splice(pendingDeleteMonthIdx, 1);
    pendingDeleteMonthIdx = null;
    saveState();
    els.modalDeleteMonth.close();
    render();
    showToast(`Removed ${removed.label}. Press Ctrl+Z to undo.`);
  });

  // Smooth edge auto-scroll while dragging subjects across months
  document.addEventListener("dragover", (e) => {
    if (!dragPayload) return;
    const edge = 95;
    if (e.clientY < edge) {
      window.scrollBy({ top: -Math.ceil((edge - e.clientY) * 0.25), behavior: "instant" });
    } else if (window.innerHeight - e.clientY < edge) {
      window.scrollBy({ top: Math.ceil((edge - (window.innerHeight - e.clientY)) * 0.25), behavior: "instant" });
    }
  });

  // Clean minor stale assign target when dialog closes via Escape/Cancel
  els.modalAssign.addEventListener("cancel", () => {
    assignTarget = null;
  });

  window.addEventListener("storage", (e) => {
    if (e.key === STORAGE_KEY && e.newValue) {
      try {
        const clean = sanitizeState(JSON.parse(e.newValue));
        if (clean) {
          state = clean;
          render();
        }
      } catch {
        // Ignore corrupt cross-tab event
      }
    } else if (e.key === "gate_2028_syllabus_v1" || e.key === "gate_2028_daily_tracker_v1") {
      render();
    }
  });
  window.addEventListener("pagehide", () => {
    saveState(true);
    if (window.GateSync && typeof window.GateSync.flush === "function") window.GateSync.flush();
  });
  if (window.GateSync) {
    window.GateSync.register("planner", (remote) => {
      const clean = sanitizeState(remote);
      if (clean) {
        state = clean;
        render();
      }
    });
  }

  updateCountdown();
  setInterval(updateCountdown, 1000);
  render();
})();
