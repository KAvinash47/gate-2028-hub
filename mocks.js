/* GATE 2028 Hub — Mock FLT Analyzer */
(() => {
  "use strict";

  const STORAGE_KEY = "gate2028_mocks_v1";
  const BACKUP_KEY = "gate2028_mocks_v1_bak";
  const VALID_SOURCES = ["GO Classes", "Made Easy", "GateOverflow", "ACE", "PYQ Mock", "Other"];
  const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const MAX_MOCKS = 200;

  const esc = (s) => (window.GateShared ? window.GateShared.escapeHtml(s) : String(s ?? ""));
  const todayKey = () => (window.GateShared ? window.GateShared.toDateKey() : new Date().toISOString().slice(0, 10));

  function clampInt(val, min, max, fallback = 0) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  }

  function clampScore(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 0;
    return Math.round(Math.max(0, Math.min(100, n)) * 100) / 100;
  }

  function sanitizeMockEntry(raw, idx = 0) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 80) : "";
    if (!name) return null;
    const rawId = typeof raw.id === "string" ? raw.id.trim().slice(0, 64) : "";
    const id = rawId && !FORBIDDEN_KEYS.has(rawId) && /^[a-zA-Z0-9_-]+$/.test(rawId)
      ? rawId
      : `flt-${Date.now()}-${idx}`;
    const source = VALID_SOURCES.includes(raw.source) ? raw.source : "Other";
    const date = typeof raw.date === "string" && SAFE_DATE_RE.test(raw.date) ? raw.date : todayKey();
    const score = clampScore(raw.score);
    const attempted = clampInt(raw.attempted, 0, 65, 0);
    const correct = clampInt(raw.correct, 0, 65, 0);
    const incorrect = clampInt(raw.incorrect, 0, 65, 0);
    const unattempted = clampInt(
      raw.unattempted !== undefined ? raw.unattempted : Math.max(0, 65 - attempted),
      0,
      65,
      Math.max(0, 65 - attempted)
    );
    const timeUsed = clampInt(raw.timeUsed, 1, 180, 180);
    const conceptErrors = clampInt(raw.conceptErrors, 0, 65, 0);
    const sillyErrors = clampInt(raw.sillyErrors, 0, 65, 0);
    const timeErrors = clampInt(raw.timeErrors, 0, 65, 0);
    const note = typeof raw.note === "string" ? raw.note.trim().slice(0, 400) : "";
    const createdAt = Number.isFinite(Number(raw.createdAt)) && Number(raw.createdAt) > 0
      ? Number(raw.createdAt)
      : Date.now() + idx;

    return {
      id,
      name,
      source,
      date,
      score,
      attempted,
      correct,
      incorrect,
      unattempted,
      timeUsed,
      conceptErrors,
      sillyErrors,
      timeErrors,
      note,
      createdAt,
    };
  }

  function sanitizeMocksState(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (!Array.isArray(raw.mocks)) return null;
    const targetMocks = clampInt(raw.targetMocks, 1, 100, 25);
    const seenIds = new Set();
    const mocks = [];
    for (let i = 0; i < Math.min(raw.mocks.length, MAX_MOCKS); i++) {
      const clean = sanitizeMockEntry(raw.mocks[i], i);
      if (!clean) continue;
      if (seenIds.has(clean.id)) {
        clean.id = `${clean.id}-${i}`;
      }
      seenIds.add(clean.id);
      mocks.push(clean);
    }
    return { targetMocks, mocks };
  }

  function createDefaultState() {
    return { targetMocks: 25, mocks: [] };
  }

  function loadState() {
    for (const key of [STORAGE_KEY, BACKUP_KEY]) {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const clean = sanitizeMocksState(JSON.parse(raw));
        if (clean) return clean;
      } catch {
        // try backup
      }
    }
    return createDefaultState();
  }

  let state = loadState();
  let filterSource = "all";
  let sortMode = "date-desc";
  let toastTimer = null;

  const els = {
    kpiTaken: document.getElementById("kpi-taken"),
    kpiTargetUnit: document.getElementById("kpi-target-unit"),
    kpiTakenNote: document.getElementById("kpi-taken-note"),
    meterMocks: document.getElementById("meter-mocks"),
    kpiAvgScore: document.getElementById("kpi-avg-score"),
    meterAvgScore: document.getElementById("meter-avg-score"),
    kpiAvgNote: document.getElementById("kpi-avg-note"),
    kpiBestScore: document.getElementById("kpi-best-score"),
    kpiBestNote: document.getElementById("kpi-best-note"),
    kpiAccuracy: document.getElementById("kpi-accuracy"),
    kpiAccNote: document.getElementById("kpi-acc-note"),
    kpiTrend: document.getElementById("kpi-trend"),
    kpiTrendNote: document.getElementById("kpi-trend-note"),
    chartWrap: document.getElementById("score-chart-wrap"),
    chart: document.getElementById("score-chart"),
    chartEmpty: document.getElementById("score-chart-empty"),
    tooltip: document.getElementById("score-tooltip"),
    errTotalPill: document.getElementById("error-total-pill"),
    barConcept: document.getElementById("bar-concept"),
    barSilly: document.getElementById("bar-silly"),
    barTime: document.getElementById("bar-time"),
    errConceptCount: document.getElementById("err-concept-count"),
    errConceptPct: document.getElementById("err-concept-pct"),
    errSillyCount: document.getElementById("err-silly-count"),
    errSillyPct: document.getElementById("err-silly-pct"),
    errTimeCount: document.getElementById("err-time-count"),
    errTimePct: document.getElementById("err-time-pct"),
    errCueText: document.getElementById("error-cue-text"),
    filterSource: document.getElementById("filter-source"),
    sortMocks: document.getElementById("sort-mocks"),
    tbody: document.getElementById("mocks-tbody"),
    footerEcho: document.getElementById("footer-mocks-echo"),
    btnUndo: document.getElementById("btn-undo"),
    btnExport: document.getElementById("btn-export"),
    inputImport: document.getElementById("input-import"),
    btnTarget: document.getElementById("btn-target"),
    btnAddMock: document.getElementById("btn-add-mock"),
    btnEmptyLog: document.getElementById("btn-empty-log"),
    modalMock: document.getElementById("modal-mock"),
    modalMockTitle: document.getElementById("modal-mock-title"),
    formMock: document.getElementById("form-mock"),
    mockEditId: document.getElementById("mock-edit-id"),
    mockName: document.getElementById("mock-name"),
    mockSource: document.getElementById("mock-source"),
    mockDate: document.getElementById("mock-date"),
    mockScore: document.getElementById("mock-score"),
    mockTime: document.getElementById("mock-time"),
    mockAttempted: document.getElementById("mock-attempted"),
    mockCorrect: document.getElementById("mock-correct"),
    mockIncorrect: document.getElementById("mock-incorrect"),
    mockUnattempted: document.getElementById("mock-unattempted"),
    mockErrConcept: document.getElementById("mock-err-concept"),
    mockErrSilly: document.getElementById("mock-err-silly"),
    mockErrTime: document.getElementById("mock-err-time"),
    mockNote: document.getElementById("mock-note"),
    mockFormError: document.getElementById("mock-form-error"),
    btnDeleteMockModal: document.getElementById("btn-delete-mock-modal"),
    modalTarget: document.getElementById("modal-target"),
    formTarget: document.getElementById("form-target"),
    inputTargetMocks: document.getElementById("input-target-mocks"),
    toast: document.getElementById("toast"),
  };

  function showToast(message) {
    if (!els.toast) return;
    clearTimeout(toastTimer);
    els.toast.classList.remove("has-action");
    els.toast.textContent = String(message ?? "");
    els.toast.hidden = false;
    toastTimer = setTimeout(() => { els.toast.hidden = true; }, 3200);
  }

  function saveState(skipSync = false) {
    try {
      const ser = JSON.stringify(state);
      localStorage.setItem(STORAGE_KEY, ser);
      localStorage.setItem(BACKUP_KEY, ser);
    } catch {
      showToast("Storage full — export a backup!");
    }
    if (!skipSync && window.GateSync && typeof window.GateSync.push === "function") {
      window.GateSync.push("mocks", state);
    }
  }

  let undoMgr = { push: () => {}, showUndoToast: showToast };

  function fmtDateShort(dateKey) {
    if (!SAFE_DATE_RE.test(String(dateKey || ""))) return dateKey || "—";
    const [y, m, d] = dateKey.split("-").map(Number);
    return new Date(y, m - 1, d).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "2-digit" });
  }

  function calcAccuracy(mock) {
    if (!mock || mock.attempted <= 0) return null;
    return Math.min(100, (mock.correct / mock.attempted) * 100);
  }

  function getChronologicalMocks() {
    return [...state.mocks].sort((a, b) => {
      if (a.date !== b.date) return a.date.localeCompare(b.date);
      return (a.createdAt || 0) - (b.createdAt || 0);
    });
  }

  function renderKPIs() {
    const chrono = getChronologicalMocks();
    const count = chrono.length;
    const target = state.targetMocks;
    const rem = Math.max(0, target - count);

    els.kpiTaken.textContent = String(count);
    els.kpiTargetUnit.textContent = `/ ${target}`;
    els.meterMocks.style.transform = `scaleX(${Math.min(1, target > 0 ? count / target : 0)})`;
    els.kpiTakenNote.textContent = rem === 0 ? "Target reached!" : `${rem} FLT${rem === 1 ? "" : "s"} remaining`;
    els.footerEcho.textContent = `${count} / ${target} FLTs logged`;

    if (count === 0) {
      els.kpiAvgScore.textContent = "—";
      els.meterAvgScore.style.transform = "scaleX(0)";
      els.kpiAvgNote.textContent = "GATE CS: 65 Qs · 180 min";
      els.kpiBestScore.textContent = "—";
      els.kpiBestNote.textContent = "Log Mock #1 to track peak";
      els.kpiAccuracy.textContent = "—";
      els.kpiAccNote.textContent = "Correct ÷ Attempted";
      els.kpiTrend.textContent = "—";
      els.kpiTrend.classList.remove("is-pos", "is-neg");
      els.kpiTrendNote.textContent = "Need 2+ mocks for delta";
      return;
    }

    const avg = chrono.reduce((acc, m) => acc + m.score, 0) / count;
    els.kpiAvgScore.textContent = avg.toFixed(1);
    els.meterAvgScore.style.transform = `scaleX(${Math.min(1, avg / 100)})`;
    els.kpiAvgNote.textContent = avg >= 75 ? "IIT CS zone — stay sharp" : avg >= 65 ? "Strong trajectory" : "Review error leaks weekly";

    const best = chrono.reduce((b, m) => (m.score > b.score ? m : b), chrono[0]);
    els.kpiBestScore.textContent = best.score.toFixed(1);
    els.kpiBestNote.textContent = `${best.name} (${fmtDateShort(best.date)})`;

    const totalAttempted = chrono.reduce((acc, m) => acc + m.attempted, 0);
    const totalCorrect = chrono.reduce((acc, m) => acc + m.correct, 0);
    if (totalAttempted > 0) {
      const accPct = (totalCorrect / totalAttempted) * 100;
      els.kpiAccuracy.textContent = accPct.toFixed(1);
      els.kpiAccNote.textContent = `${totalCorrect} / ${totalAttempted} correct`;
    } else {
      els.kpiAccuracy.textContent = "—";
      els.kpiAccNote.textContent = "Enter attempted & correct";
    }

    els.kpiTrend.classList.remove("is-pos", "is-neg");
    if (count >= 2) {
      const last = chrono[count - 1];
      const prev = chrono[count - 2];
      const delta = last.score - prev.score;
      const sign = delta > 0 ? "+" : "";
      els.kpiTrend.textContent = `${sign}${delta.toFixed(1)}`;
      if (delta > 0) els.kpiTrend.classList.add("is-pos");
      else if (delta < 0) els.kpiTrend.classList.add("is-neg");
      els.kpiTrendNote.textContent = `${last.score.toFixed(1)} vs ${prev.score.toFixed(1)} prev`;
    } else {
      els.kpiTrend.textContent = "—";
      els.kpiTrendNote.textContent = "Need 2+ mocks for delta";
    }
  }

  function renderChart() {
    const chrono = getChronologicalMocks();
    els.tooltip.hidden = true;
    if (chrono.length === 0) {
      els.chart.innerHTML = "";
      els.chartEmpty.hidden = false;
      return;
    }
    els.chartEmpty.hidden = true;

    const W = 760;
    const H = 250;
    const padL = 42;
    const padR = 44;
    const padT = 18;
    const padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const yFor = (score) => padT + plotH * (1 - Math.max(0, Math.min(100, score)) / 100);
    const xFor = (i) => (chrono.length === 1 ? padL + plotW / 2 : padL + (i / (chrono.length - 1)) * plotW);

    const parts = [];
    // Horizontal grid
    [0, 25, 50, 75, 100].forEach((v) => {
      const y = yFor(v);
      parts.push(`<line class="score-grid-line" x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" />`);
      parts.push(`<text class="score-axis-label" x="${padL - 8}" y="${y + 4}" text-anchor="end">${v}</text>`);
    });

    // Reference benchmark lines: 65, 75, 85
    [
      { val: 65, label: "65", cls: "" },
      { val: 75, label: "75", cls: "" },
      { val: 85, label: "85", cls: " is-high" },
    ].forEach((ref) => {
      const y = yFor(ref.val);
      parts.push(`<line class="score-ref-line${ref.cls}" x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" />`);
      parts.push(`<text class="score-ref-label" x="${W - padR + 6}" y="${y + 3.5}">${ref.label}</text>`);
    });

    const coords = chrono.map((m, i) => ({ x: xFor(i), y: yFor(m.score), m, i }));
    const linePath = coords.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    const baseY = yFor(0).toFixed(1);

    if (coords.length > 1) {
      const areaPath = `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${baseY} L${coords[0].x.toFixed(1)},${baseY} Z`;
      parts.push(`<path class="score-area" d="${areaPath}" />`);
      parts.push(`<path class="score-line" d="${linePath}" />`);
    }

    // X-axis tick labels (avoid crowding)
    const step = coords.length <= 10 ? 1 : Math.ceil(coords.length / 8);
    coords.forEach((p, i) => {
      if (i === 0 || i === coords.length - 1 || i % step === 0) {
        parts.push(`<text class="score-axis-label" x="${p.x.toFixed(1)}" y="${H - 10}" text-anchor="middle">#${i + 1}</text>`);
      }
    });

    // Interactive points
    coords.forEach((p, i) => {
      const label = `${p.m.name} (${fmtDateShort(p.m.date)}): ${p.m.score.toFixed(2)}/100`;
      parts.push(`<circle class="score-point" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5" tabindex="0" role="button" data-idx="${i}" aria-label="${esc(label)}" />`);
    });

    els.chart.innerHTML = parts.join("");

    const showTipFor = (el) => {
      const idx = Number(el.dataset.idx);
      const item = coords[idx];
      if (!item) return;
      const acc = calcAccuracy(item.m);
      const accStr = acc !== null ? ` · ${acc.toFixed(0)}% acc` : "";
      els.tooltip.innerHTML = `<strong>${esc(item.m.name)}</strong><br>${item.m.score.toFixed(2)}/100${esc(accStr)} · ${esc(fmtDateShort(item.m.date))}`;
      const wrapRect = els.chartWrap.getBoundingClientRect();
      const ptRect = el.getBoundingClientRect();
      els.tooltip.style.left = `${Math.max(70, Math.min(wrapRect.width - 70, ptRect.left - wrapRect.left + ptRect.width / 2))}px`;
      els.tooltip.style.top = `${Math.max(44, ptRect.top - wrapRect.top)}px`;
      els.tooltip.hidden = false;
    };

    els.chart.querySelectorAll(".score-point").forEach((pt) => {
      pt.addEventListener("pointerenter", () => showTipFor(pt));
      pt.addEventListener("focus", () => showTipFor(pt));
      pt.addEventListener("pointerleave", () => { els.tooltip.hidden = true; });
      pt.addEventListener("blur", () => { els.tooltip.hidden = true; });
      pt.addEventListener("click", () => {
        const idx = Number(pt.dataset.idx);
        if (coords[idx]) openMockModal(coords[idx].m);
      });
    });
  }

  function renderErrorBreakdown() {
    const c = state.mocks.reduce((a, m) => a + m.conceptErrors, 0);
    const s = state.mocks.reduce((a, m) => a + m.sillyErrors, 0);
    const t = state.mocks.reduce((a, m) => a + m.timeErrors, 0);
    const total = c + s + t;

    const cPct = total > 0 ? Math.round((c / total) * 100) : 0;
    const sPct = total > 0 ? Math.round((s / total) * 100) : 0;
    const tPct = total > 0 ? Math.max(0, 100 - cPct - sPct) : 0;

    els.errTotalPill.textContent = `${total} logged`;
    els.barConcept.style.width = total > 0 ? `${(c / total) * 100}%` : "0%";
    els.barSilly.style.width = total > 0 ? `${(s / total) * 100}%` : "0%";
    els.barTime.style.width = total > 0 ? `${(t / total) * 100}%` : "0%";

    els.errConceptCount.textContent = String(c);
    els.errConceptPct.textContent = `(${cPct}%)`;
    els.errSillyCount.textContent = String(s);
    els.errSillyPct.textContent = `(${sPct}%)`;
    els.errTimeCount.textContent = String(t);
    els.errTimePct.textContent = `(${tPct}%)`;

    if (total === 0) {
      els.errCueText.textContent = "Log error tags after every mock so you fix the highest-ROI leak first.";
      return;
    }
    if (c >= s && c >= t) {
      els.errCueText.textContent = `Biggest leak: Concept gaps (${cPct}%). Revisit those chapters in Syllabus and log the tricky patterns in your mistake notes.`;
    } else if (s >= c && s >= t) {
      els.errCueText.textContent = `Biggest leak: Silly mistakes (${sPct}%). Slow down on unit checks, sign flips, and NAT precision — easiest marks to win back!`;
    } else {
      els.errCueText.textContent = `Biggest leak: Time pressure (${tPct}%). Practice 2-pass paper strategy: lock easy 1-mark Qs first and cap stuck Qs at 3 minutes.`;
    }
  }

  function renderTable() {
    let rows = [...state.mocks];
    if (filterSource !== "all") {
      rows = rows.filter((m) => m.source === filterSource);
    }

    rows.sort((a, b) => {
      switch (sortMode) {
        case "date-asc":
          return a.date.localeCompare(b.date) || (a.createdAt || 0) - (b.createdAt || 0);
        case "score-desc":
          return b.score - a.score;
        case "score-asc":
          return a.score - b.score;
        case "acc-desc": {
          const aa = calcAccuracy(a) ?? -1;
          const bb = calcAccuracy(b) ?? -1;
          return bb - aa;
        }
        case "date-desc":
        default:
          return b.date.localeCompare(a.date) || (b.createdAt || 0) - (a.createdAt || 0);
      }
    });

    if (rows.length === 0) {
      const msg = state.mocks.length === 0
        ? "No mocks logged yet. Click Log mock to record your first GATE CS Full-Length Test."
        : `No mocks found for source "${filterSource}".`;
      els.tbody.innerHTML = `<tr><td colspan="9" class="empty-table-cell">${esc(msg)}</td></tr>`;
      return;
    }

    els.tbody.innerHTML = rows.map((m) => {
      const acc = calcAccuracy(m);
      const accText = acc !== null ? `${acc.toFixed(1)}%` : "—";
      const scoreCls = m.score >= 75 ? "score-pill is-high" : "score-pill";
      const noteHtml = m.note ? esc(m.note) : `<span class="stat-note">—</span>`;
      return `
        <tr data-mock-id="${esc(m.id)}">
          <td class="mock-name-cell">${esc(m.name)}</td>
          <td><span class="source-badge">${esc(m.source)}</span></td>
          <td style="white-space:nowrap;">${esc(fmtDateShort(m.date))}</td>
          <td class="num-col"><span class="${scoreCls}">${m.score.toFixed(2)}</span></td>
          <td class="num-col">${esc(accText)}</td>
          <td class="num-col">${m.timeUsed}m</td>
          <td>
            <span class="err-tags" title="Concept / Silly / Time">
              <span class="err-chip err-chip-c">${m.conceptErrors}C</span>
              <span class="err-chip err-chip-s">${m.sillyErrors}S</span>
              <span class="err-chip err-chip-t">${m.timeErrors}T</span>
            </span>
          </td>
          <td class="note-cell">${noteHtml}</td>
          <td class="actions-col">
            <button class="icon-btn" type="button" data-action="edit" data-id="${esc(m.id)}" aria-label="Edit ${esc(m.name)}" title="Edit">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>
            </button>
            <button class="icon-btn" type="button" data-action="delete" data-id="${esc(m.id)}" aria-label="Delete ${esc(m.name)}" title="Delete">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path></svg>
            </button>
          </td>
        </tr>
      `;
    }).join("");
  }

  function render() {
    renderKPIs();
    renderChart();
    renderErrorBreakdown();
    renderTable();
  }

  function showFormError(msg) {
    els.mockFormError.textContent = msg;
    els.mockFormError.hidden = !msg;
  }

  function openMockModal(mock = null) {
    showFormError("");
    if (mock) {
      els.modalMockTitle.textContent = "Edit Mock FLT";
      els.mockEditId.value = mock.id;
      els.mockName.value = mock.name;
      els.mockSource.value = mock.source;
      els.mockDate.value = mock.date;
      els.mockScore.value = String(mock.score);
      els.mockTime.value = String(mock.timeUsed);
      els.mockAttempted.value = String(mock.attempted);
      els.mockCorrect.value = String(mock.correct);
      els.mockIncorrect.value = String(mock.incorrect);
      els.mockUnattempted.value = String(mock.unattempted);
      els.mockErrConcept.value = String(mock.conceptErrors);
      els.mockErrSilly.value = String(mock.sillyErrors);
      els.mockErrTime.value = String(mock.timeErrors);
      els.mockNote.value = mock.note;
      els.btnDeleteMockModal.hidden = false;
    } else {
      els.modalMockTitle.textContent = "Log Mock FLT";
      els.mockEditId.value = "";
      els.mockName.value = `Mock FLT #${state.mocks.length + 1}`;
      els.mockSource.value = "GO Classes";
      els.mockDate.value = todayKey();
      els.mockScore.value = "";
      els.mockTime.value = "180";
      els.mockAttempted.value = "0";
      els.mockCorrect.value = "0";
      els.mockIncorrect.value = "0";
      els.mockUnattempted.value = "65";
      els.mockErrConcept.value = "0";
      els.mockErrSilly.value = "0";
      els.mockErrTime.value = "0";
      els.mockNote.value = "";
      els.btnDeleteMockModal.hidden = true;
    }
    els.modalMock.showModal();
    setTimeout(() => els.mockName.focus(), 0);
  }

  function deleteMockById(id) {
    const idx = state.mocks.findIndex((m) => m.id === id);
    if (idx === -1) return;
    const removed = state.mocks[idx];
    undoMgr.push(`Delete ${removed.name}`);
    state.mocks.splice(idx, 1);
    saveState();
    render();
    undoMgr.showUndoToast(`Deleted ${removed.name}.`);
  }

  // Events
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const dlg = document.getElementById(btn.dataset.closeModal);
      if (dlg) dlg.close();
    });
  });

  els.btnAddMock.addEventListener("click", () => openMockModal(null));
  els.btnEmptyLog.addEventListener("click", () => openMockModal(null));

  els.mockAttempted.addEventListener("input", () => {
    const att = clampInt(els.mockAttempted.value, 0, 65, 0);
    els.mockUnattempted.value = String(Math.max(0, 65 - att));
  });

  els.mockCorrect.addEventListener("input", () => {
    const att = clampInt(els.mockAttempted.value, 0, 65, 0);
    const cor = clampInt(els.mockCorrect.value, 0, 65, 0);
    if (att >= cor) els.mockIncorrect.value = String(att - cor);
  });

  els.formMock.addEventListener("submit", (e) => {
    e.preventDefault();
    const editId = els.mockEditId.value.trim();
    const name = els.mockName.value.trim().slice(0, 80);
    const source = VALID_SOURCES.includes(els.mockSource.value) ? els.mockSource.value : "Other";
    const date = SAFE_DATE_RE.test(els.mockDate.value) ? els.mockDate.value : todayKey();
    const scoreRaw = Number(els.mockScore.value);
    if (!name) {
      showFormError("Please enter a test name.");
      return;
    }
    if (!Number.isFinite(scoreRaw) || scoreRaw < 0 || scoreRaw > 100) {
      showFormError("Score must be between 0 and 100.");
      return;
    }
    const attempted = clampInt(els.mockAttempted.value, 0, 65, 0);
    const correct = clampInt(els.mockCorrect.value, 0, 65, 0);
    const incorrect = clampInt(els.mockIncorrect.value, 0, 65, 0);
    const unattempted = clampInt(els.mockUnattempted.value, 0, 65, Math.max(0, 65 - attempted));
    if (correct + incorrect > attempted) {
      showFormError("Correct + Incorrect cannot exceed Attempted questions.");
      return;
    }

    const entry = sanitizeMockEntry({
      id: editId || `flt-${Date.now()}`,
      name,
      source,
      date,
      score: scoreRaw,
      attempted,
      correct,
      incorrect,
      unattempted,
      timeUsed: clampInt(els.mockTime.value, 1, 180, 180),
      conceptErrors: clampInt(els.mockErrConcept.value, 0, 65, 0),
      sillyErrors: clampInt(els.mockErrSilly.value, 0, 65, 0),
      timeErrors: clampInt(els.mockErrTime.value, 0, 65, 0),
      note: els.mockNote.value.trim().slice(0, 400),
      createdAt: editId ? (state.mocks.find((m) => m.id === editId)?.createdAt || Date.now()) : Date.now(),
    });

    if (!entry) {
      showFormError("Invalid mock test data.");
      return;
    }

    if (editId) {
      const idx = state.mocks.findIndex((m) => m.id === editId);
      if (idx !== -1) {
        undoMgr.push(`Edit ${state.mocks[idx].name}`);
        state.mocks[idx] = entry;
      }
    } else {
      if (state.mocks.length >= MAX_MOCKS) {
        showFormError(`Maximum ${MAX_MOCKS} mocks reached.`);
        return;
      }
      undoMgr.push(`Add ${entry.name}`);
      state.mocks.push(entry);
    }

    saveState();
    els.modalMock.close();
    render();
    showToast(editId ? `Updated ${entry.name}.` : `Logged ${entry.name} (${entry.score.toFixed(2)}/100).`);
  });

  els.btnDeleteMockModal.addEventListener("click", () => {
    const id = els.mockEditId.value.trim();
    els.modalMock.close();
    if (id) deleteMockById(id);
  });

  els.tbody.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const id = btn.dataset.id;
    if (btn.dataset.action === "edit") {
      const mock = state.mocks.find((m) => m.id === id);
      if (mock) openMockModal(mock);
    } else if (btn.dataset.action === "delete") {
      deleteMockById(id);
    }
  });

  els.filterSource.addEventListener("change", () => {
    filterSource = els.filterSource.value;
    renderTable();
  });

  els.sortMocks.addEventListener("change", () => {
    sortMode = els.sortMocks.value;
    renderTable();
  });

  els.btnTarget.addEventListener("click", () => {
    els.inputTargetMocks.value = String(state.targetMocks);
    els.modalTarget.showModal();
  });

  els.formTarget.addEventListener("submit", (e) => {
    e.preventDefault();
    undoMgr.push("Update FLT target");
    state.targetMocks = clampInt(els.inputTargetMocks.value, 1, 100, 25);
    saveState();
    els.modalTarget.close();
    renderKPIs();
    showToast(`FLT target updated to ${state.targetMocks}.`);
  });

  els.btnExport.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "gate-2028-mock-flts.json";
    a.click();
    URL.revokeObjectURL(url);
    showToast("Exported gate-2028-mock-flts.json");
  });

  els.inputImport.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        const clean = sanitizeMocksState(parsed);
        if (!clean) throw new Error("Invalid");
        undoMgr.push("Import mocks JSON");
        state = clean;
        saveState();
        render();
        showToast(`Imported ${clean.mocks.length} mock FLT(s).`);
      } catch {
        showToast("Invalid mock FLT JSON file.");
      }
      els.inputImport.value = "";
    };
    reader.readAsText(file);
  });

  window.addEventListener("storage", (e) => {
    if (e.key === STORAGE_KEY && e.newValue) {
      try {
        const clean = sanitizeMocksState(JSON.parse(e.newValue));
        if (clean) {
          state = clean;
          render();
        }
      } catch {
        // ignore invalid cross-tab data
      }
    }
  });

  window.addEventListener("pagehide", () => {
    saveState(true);
    if (window.GateSync && typeof window.GateSync.flush === "function") window.GateSync.flush();
  });

  if (window.GateSync) {
    window.GateSync.register("mocks", (remote) => {
      const clean = sanitizeMocksState(remote);
      if (clean) {
        state = clean;
        render();
      }
    });
  }

  undoMgr = window.GateShared
    ? window.GateShared.createUndoManager({
        getSnapshot: () => JSON.stringify(state),
        applySnapshot: (snap) => {
          const clean = sanitizeMocksState(JSON.parse(snap));
          if (clean) {
            state = clean;
            saveState();
            render();
          }
        },
        buttonEl: els.btnUndo,
        toastEl: els.toast,
        showToastFn: showToast,
      })
    : { push: () => {}, showUndoToast: showToast };

  render();
})();
