/* GATE 2028 Hub — PYQ Machine Library, Smart Re-Drills & Full-Bleed CBT Runner (Zero unsafe innerHTML!) */
(() => {
  "use strict";

  const Store = window.GatePyqStore;
  const Parser = window.GatePyqParser;
  const Calc = window.GatePyqCalc;

  if (!Store || !Parser) return;

  let initialized = false;
  let rootEl = null;
  let state = Store.createDefaultState();
  let lastDeletedSheet = null;
  let undoDeleteTimer = null;

  // Active CBT Runner session state
  let session = null;
  let tickInterval = null;
  let tickCount = 0;
  let saveDraftTimer = null;

  // Reusable modal/overlay refs
  let cbtOverlay = null;
  let padPanel = null;
  let padTextarea = null;
  let previewDialog = null;
  let pasteDialog = null;
  let bookmarkletDialog = null;
  let resultsDialog = null;
  let mobilePaletteOpen = false;
  let bookmarkPickerOpenFor = null;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearNode(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function notify(msg) {
    if (window.GateShared && typeof window.GateShared.showToast === "function") {
      window.GateShared.showToast(msg);
      return;
    }
    const toast = document.getElementById("toast");
    if (!toast) return;
    toast.classList.remove("has-action");
    toast.textContent = String(msg || "");
    toast.hidden = false;
    setTimeout(() => { toast.hidden = true; }, 3200);
  }

  function isDriveAutoLive(ds) {
    return Boolean(ds && ds.liveToken && ds.autoSync && ds.state !== "disconnected" && ds.state !== "conflict");
  }

  function showUndoDeleteToast(sheetTitle, saveRes) {
    const toast = document.getElementById("toast");
    const ds = getDriveStatus();
    const localSuffix = isDriveAutoLive(ds) ? "" : " (saved locally — reconnect Google Drive to auto-backup)";
    if (!toast) {
      notify(`Deleted "${sheetTitle}"${localSuffix}`);
      return;
    }
    clearTimeout(undoDeleteTimer);
    clearNode(toast);
    toast.classList.add("has-action");
    toast.appendChild(el("span", "", `Deleted "${sheetTitle}"${localSuffix}`));
    if (saveRes && saveRes.driveSyncPromise && typeof saveRes.driveSyncPromise.then === "function") {
      saveRes.driveSyncPromise.then((upRes) => {
        if (upRes && upRes.authExpired && toast.classList.contains("has-action") && !toast.hidden) {
          const sp = toast.querySelector("span");
          if (sp) sp.textContent = `Deleted "${sheetTitle}" (saved locally — reconnect Google Drive to auto-backup)`;
        }
      }).catch(() => {});
    }
    const undoBtn = el("button", "toast-action-btn", "Undo");
    undoBtn.type = "button";
    undoBtn.addEventListener("click", () => {
      if (!lastDeletedSheet) return;
      const target = state.sheets.find((s) => s.id === lastDeletedSheet.id);
      if (target) {
        target.deleted = false;
        target.updatedAtMs = Date.now();
        const saveRes = persistState({ immediate: true });
        renderLibrary();
        notifyDriveBackup(`Restored "${target.title}"`, saveRes, `Backed up restored "${target.title}" to Google Drive.`);
      }
      lastDeletedSheet = null;
      toast.hidden = true;
      toast.classList.remove("has-action");
    });
    toast.appendChild(undoBtn);
    toast.hidden = false;
    undoDeleteTimer = setTimeout(() => {
      lastDeletedSheet = null;
      toast.hidden = true;
      toast.classList.remove("has-action");
    }, 6500);
  }

  function fmtMmSs(totalSec) {
    const s = Math.max(0, Math.floor(totalSec));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
    return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  }

  function getDriveStatus() {
    if (window.GateSync && typeof window.GateSync.getDriveStatus === "function") {
      return window.GateSync.getDriveStatus();
    }
    return null;
  }

  function persistState(opts) {
    const res = Store.saveState(state, false, opts);
    if (!res.ok) notify(res.error || "Storage error.");
    return res;
  }

  function notifyDriveBackup(label, saveRes, doneMsg) {
    if (!saveRes || !saveRes.ok) return;
    const ds = getDriveStatus();
    if (isDriveAutoLive(ds)) {
      notify(`${label} — backing up to Google Drive...`);
      if (saveRes.driveSyncPromise && typeof saveRes.driveSyncPromise.then === "function") {
        saveRes.driveSyncPromise.then((upRes) => {
          if (upRes && upRes.ok) {
            notify(doneMsg || `${label} — backed up to Google Drive.`);
          } else if (upRes && upRes.authExpired) {
            notify(`${label} — saved locally — reconnect Google Drive to auto-backup`);
          } else if (upRes && upRes.error) {
            notify(`${label} — saved locally — Drive backup failed (${upRes.error})`);
          }
        }).catch(() => {});
      }
    } else if (ds && ds.liveToken && !ds.autoSync) {
      notify(`${label} — saved locally — turn on Drive Auto-sync to auto-backup`);
    } else if (ds && ds.state === "conflict") {
      notify(`${label} — saved locally — resolve Google Drive conflict to auto-backup`);
    } else {
      notify(`${label} — saved locally — reconnect Google Drive to auto-backup`);
    }
  }

  function countDraftAnswered(draft) {
    const ans = (draft && (draft.answers || draft.responses)) || {};
    let n = 0;
    for (const k of Object.keys(ans)) {
      const v = ans[k];
      if (Array.isArray(v) ? v.length > 0 : String(v || "").trim().length > 0) n++;
    }
    return n;
  }

  function getActiveSheetOrRedrill(sheetId) {
    let sheet = getActiveSheets().find((s) => s.id === sheetId);
    if (!sheet && sheetId && sheetId.startsWith("redrill-")) {
      const built = Store.buildRedrillSheet(state, sheetId.replace("redrill-", ""));
      if (built && built.questions.length > 0) sheet = built;
    }
    return sheet || null;
  }

  function resolveResumeIndex(sheet, draft) {
    if (!sheet || !Array.isArray(sheet.questions) || sheet.questions.length === 0) return 0;
    const rawIdx = draft.currentIndex !== undefined ? draft.currentIndex : draft.currentIdx;
    const clamped = Math.max(0, Math.min(sheet.questions.length - 1, Number(rawIdx) || 0));
    if (draft.currentQuestionId) {
      const curAtClamped = sheet.questions[clamped];
      if (curAtClamped && curAtClamped.id === draft.currentQuestionId) return clamped;
      const byId = sheet.questions.findIndex((q) => q.id === draft.currentQuestionId);
      if (byId !== -1) return byId;
    }
    return clamped;
  }

  function getActiveSheets() {
    return (state.sheets || []).filter((s) => s && !s.deleted);
  }

  // ---- Modals: Import Preview, Paste Sheet, Bookmarklet, Results ----
  function ensureModals() {
    if (!previewDialog) {
      previewDialog = el("dialog", "modal pyq-modal");
      previewDialog.id = "modal-pyq-preview";
      previewDialog.setAttribute("aria-label", "Preview PYQ Sheet Import");
      document.body.appendChild(previewDialog);
    }
    if (!pasteDialog) {
      pasteDialog = el("dialog", "modal pyq-modal");
      pasteDialog.id = "modal-pyq-paste";
      pasteDialog.setAttribute("aria-label", "Paste PYQ Sheet Text");
      document.body.appendChild(pasteDialog);
    }
    if (!bookmarkletDialog) {
      bookmarkletDialog = el("dialog", "modal pyq-modal");
      bookmarkletDialog.id = "modal-pyq-bookmarklet";
      bookmarkletDialog.setAttribute("aria-label", "GateOverflow Bookmarklet");
      document.body.appendChild(bookmarkletDialog);
    }
    if (!resultsDialog) {
      resultsDialog = el("dialog", "modal pyq-modal");
      resultsDialog.id = "modal-pyq-results";
      resultsDialog.setAttribute("aria-label", "PYQ Attempt Results");
      document.body.appendChild(resultsDialog);
    }
  }

  function openPreviewModal(parseResult, sourceHint) {
    ensureModals();
    clearNode(previewDialog);
    const inner = el("div", "modal-inner");

    const head = el("div", "modal-head");
    head.appendChild(el("h3", "modal-title", "Preview & Confirm Import"));
    const closeBtn = el("button", "icon-btn", "×");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Close preview");
    closeBtn.addEventListener("click", () => previewDialog.close());
    head.appendChild(closeBtn);
    inner.appendChild(head);

    if (!parseResult.ok || !parseResult.sheet) {
      const errBox = el("div", "form-error-msg", (parseResult.errors || ["Could not parse sheet."]).join(" "));
      inner.appendChild(errBox);
      const foot = el("div", "modal-foot");
      const okBtn = el("button", "btn btn-secondary", "Close");
      okBtn.type = "button";
      okBtn.addEventListener("click", () => previewDialog.close());
      foot.appendChild(okBtn);
      inner.appendChild(foot);
      previewDialog.appendChild(inner);
      if (!previewDialog.open) previewDialog.showModal();
      return;
    }

    const sheet = parseResult.sheet;
    const sum = parseResult.summary;
    if (sourceHint === "sample") sheet.source = "curated";

    // Editable title & subject row
    const metaRow = el("div", "field-row");
    const titleField = el("label", "field");
    titleField.appendChild(el("span", "field-label", "Sheet title"));
    const titleInput = el("input", "input");
    titleInput.type = "text";
    titleInput.maxLength = 160;
    titleInput.value = sheet.title;
    titleField.appendChild(titleInput);

    const subField = el("label", "field");
    subField.appendChild(el("span", "field-label", "Subject"));
    const subSel = el("select", "input");
    for (const [sid, sname] of Object.entries(Store.SUBJECT_LABELS)) {
      const opt = el("option", "", sname);
      opt.value = sid;
      if (sid === sheet.subjectId) opt.selected = true;
      subSel.appendChild(opt);
    }
    subField.appendChild(subSel);
    metaRow.appendChild(titleField);
    metaRow.appendChild(subField);
    inner.appendChild(metaRow);

    // Summary badges
    const badges = el("div", "pyq-preview-stats");
    badges.appendChild(el("span", "pyq-badge pyq-badge-subject", `${sum.total} Qs · ${sum.totalMarks} Marks`));
    badges.appendChild(el("span", "pyq-badge", `${sum.mcq} MCQ · ${sum.msq} MSQ · ${sum.nat} NAT`));
    badges.appendChild(el("span", `pyq-badge ${sum.answered === sum.total ? "pyq-badge-ok" : "pyq-badge-warn"}`, `${sum.answered}/${sum.total} Answers`));
    badges.appendChild(el("span", "pyq-badge", `${sum.withSolutions} Solutions`));
    badges.appendChild(el("span", "pyq-badge", `${sum.withUrls} Source URLs`));
    if (sum.duplicateCount > 0) {
      badges.appendChild(el("span", "pyq-badge pyq-badge-lucky", `${sum.duplicateCount} linked to existing history`));
    }
    inner.appendChild(badges);

    if (sum.warnings && sum.warnings.length > 0) {
      const wb = el("div", "pyq-warn-box", sum.warnings.slice(0, 6).join(" · "));
      inner.appendChild(wb);
    }

    // Question preview table
    const tw = el("div", "pyq-preview-table-wrap");
    const tbl = el("table", "pyq-md-table");
    const thead = el("thead");
    const hrow = el("tr");
    ["Q#", "Type", "Marks", "Answer", "ID", "Exam Tag"].forEach((h) => hrow.appendChild(el("th", "", h)));
    thead.appendChild(hrow);
    tbl.appendChild(thead);
    const tbody = el("tbody");
    for (const q of sheet.questions) {
      const tr = el("tr");
      tr.appendChild(el("td", "", `Q${q.qNum}`));
      tr.appendChild(el("td", "", q.type));
      tr.appendChild(el("td", "", String(q.marks)));
      let ansTxt = "—";
      if (q.type === "NAT") {
        ansTxt = q.natAnswer !== null
          ? `${q.natAnswer}${q.natMin !== null && q.natMax !== null ? ` [${q.natMin}–${q.natMax}]` : ""}`
          : "Missing";
      } else {
        ansTxt = q.answer.length ? q.answer.join(",") : "Missing";
      }
      tr.appendChild(el("td", "", ansTxt));
      tr.appendChild(el("td", "", q.id));
      tr.appendChild(el("td", "", q.examTag || q.section));
      tbody.appendChild(tr);
    }
    tbl.appendChild(tbody);
    tw.appendChild(tbl);
    inner.appendChild(tw);

    const foot = el("div", "modal-foot");
    const cancelBtn = el("button", "btn btn-ghost", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => previewDialog.close());
    const saveBtn = el("button", "btn btn-primary", `Save Sheet (${sum.total} Qs)`);
    saveBtn.type = "button";
    saveBtn.addEventListener("click", () => {
      const cleanTitle = titleInput.value.trim().slice(0, 160) || sheet.title;
      const chosenSub = subSel.value || sheet.subjectId;
      const now = Date.now();
      const finalSheet = Store.sanitizeSheet({
        ...sheet,
        title: cleanTitle,
        subjectId: chosenSub,
        questions: sheet.questions.map((q) => ({ ...q, subjectId: chosenSub })),
        updatedAtMs: now,
        createdAtMs: sheet.createdAtMs || now,
        deleted: false,
      }, 0);
      if (!finalSheet) {
        notify("Could not save sheet.");
        return;
      }
      const existIdx = state.sheets.findIndex((s) => s.id === finalSheet.id);
      if (existIdx !== -1) {
        state.sheets[existIdx] = finalSheet;
      } else {
        if (getActiveSheets().length >= Store.MAX_SHEETS) {
          notify(`Maximum ${Store.MAX_SHEETS} sheets reached.`);
          return;
        }
        state.sheets.unshift(finalSheet);
      }
      const saveRes = persistState({ immediate: true });
      previewDialog.close();
      renderLibrary();
      notifyDriveBackup(
        `Saved "${finalSheet.title}" (${finalSheet.questions.length} Qs)`,
        saveRes,
        `Backed up "${finalSheet.title}" to Google Drive.`
      );
    });
    foot.appendChild(cancelBtn);
    foot.appendChild(saveBtn);
    inner.appendChild(foot);

    previewDialog.appendChild(inner);
    if (!previewDialog.open) previewDialog.showModal();
  }

  function openPasteModal() {
    ensureModals();
    clearNode(pasteDialog);
    const inner = el("div", "modal-inner");
    const head = el("div", "modal-head");
    head.appendChild(el("h3", "modal-title", "Paste PYQ Sheet (.md / .json / .txt)"));
    const closeBtn = el("button", "icon-btn", "×");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", () => pasteDialog.close());
    head.appendChild(closeBtn);
    inner.appendChild(head);

    inner.appendChild(el("p", "modal-desc", "Paste a formatted Markdown sheet, canonical JSON sheet, or a single GateOverflow bookmarklet JSON clip."));
    const ta = el("textarea", "input textarea");
    ta.rows = 12;
    ta.placeholder = "# Subject — PYQ Sheet\n\n### Q1. `[GATE CSE 2025]` *(1-Mark MCQ)*\nQuestion text...\n- (A) ...\n- (B) ...";
    inner.appendChild(ta);

    const foot = el("div", "modal-foot");
    const cancelBtn = el("button", "btn btn-ghost", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => pasteDialog.close());
    const parseBtn = el("button", "btn btn-primary", "Parse & Preview");
    parseBtn.type = "button";
    parseBtn.addEventListener("click", () => {
      const res = Parser.parseSheetInput(ta.value, "paste.md", state.questionStats);
      pasteDialog.close();
      openPreviewModal(res, "paste");
    });
    foot.appendChild(cancelBtn);
    foot.appendChild(parseBtn);
    inner.appendChild(foot);
    pasteDialog.appendChild(inner);
    if (!pasteDialog.open) pasteDialog.showModal();
  }

  function openBookmarkletModal() {
    ensureModals();
    clearNode(bookmarkletDialog);
    const inner = el("div", "modal-inner");
    const head = el("div", "modal-head");
    head.appendChild(el("h3", "modal-title", "GateOverflow 1-Click Bookmarklet"));
    const closeBtn = el("button", "icon-btn", "×");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", () => bookmarkletDialog.close());
    head.appendChild(closeBtn);
    inner.appendChild(head);

    inner.appendChild(el("p", "modal-desc", "Read-only personal study clipper: while viewing a single GateOverflow question page in your browser, click the bookmarklet to copy it as clean JSON, then paste it into PYQ Machine. Zero auto-fetching, zero Cloudflare bypass."));

    const codeBox = el("textarea", "input textarea");
    codeBox.readOnly = true;
    codeBox.rows = 5;
    codeBox.value = Parser.GATEOVERFLOW_BOOKMARKLET;
    inner.appendChild(codeBox);

    const foot = el("div", "modal-foot");
    const copyBtn = el("button", "btn btn-primary", "Copy Bookmarklet");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", () => {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(Parser.GATEOVERFLOW_BOOKMARKLET)
          .then(() => notify("Copied GateOverflow bookmarklet! Save it as a browser bookmark URL."))
          .catch(() => { codeBox.select(); notify("Select & copy the snippet manually."); });
      } else {
        codeBox.select();
        notify("Select & copy the snippet manually.");
      }
    });
    const closeFoot = el("button", "btn btn-ghost", "Close");
    closeFoot.type = "button";
    closeFoot.addEventListener("click", () => bookmarkletDialog.close());
    foot.appendChild(closeFoot);
    foot.appendChild(copyBtn);
    inner.appendChild(foot);
    bookmarkletDialog.appendChild(inner);
    if (!bookmarkletDialog.open) bookmarkletDialog.showModal();
  }

  // ---- Library View ----
  function renderLibrary() {
    if (!rootEl) return;
    clearNode(rootEl);

    const allDrafts = typeof Store.loadAllDrafts === "function" ? Store.loadAllDrafts() : { lastSheetId: "", draftsBySheet: {} };
    const draftsBySheet = allDrafts.draftsBySheet || {};
    let draft = null;
    if (!session) {
      const candidateOrder = [];
      if (allDrafts.lastSheetId && draftsBySheet[allDrafts.lastSheetId]) candidateOrder.push(draftsBySheet[allDrafts.lastSheetId]);
      Object.values(draftsBySheet)
        .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
        .forEach((d) => {
          if (!candidateOrder.some((x) => x.sheetId === d.sheetId)) candidateOrder.push(d);
        });
      draft = candidateOrder.find((d) => Boolean(getActiveSheetOrRedrill(d.sheetId))) || null;
    }
    if (draft && !session) {
      const draftSheet = getActiveSheetOrRedrill(draft.sheetId);
      const qTotal = draftSheet ? draftSheet.questions.length : draft.questionIds.length;
      const qPos = (draftSheet ? resolveResumeIndex(draftSheet, draft) : (draft.currentIndex || 0)) + 1;
      const banner = el("div", "pyq-resume-banner");
      const info = el("div", "pyq-resume-info");
      info.appendChild(el("strong", "", `Resume active session: ${draft.sheetTitle || "PYQ Session"}`));
      const remSec = draft.remainingSec !== null && draft.remainingSec !== undefined
        ? Number(draft.remainingSec)
        : (draft.mode === "exam" && draft.endAtMs ? Math.max(0, (draft.endAtMs - Date.now()) / 1000) : 0);
      const remTxt = draft.mode === "exam" && remSec > 0
        ? ` · ${fmtMmSs(remSec)} left`
        : "";
      const ansCount = countDraftAnswered(draft);
      info.appendChild(el("span", "", `Q${qPos} / ${qTotal} · ${ansCount} answered · ${draft.mode.toUpperCase()}${remTxt}`));
      const actions = el("div", "pyq-resume-actions");
      const resumeBtn = el("button", "btn btn-primary pyq-cbt-btn-sm", `Resume (Q${qPos} / ${qTotal})`);
      resumeBtn.type = "button";
      resumeBtn.addEventListener("click", () => resumeFromDraft(draft));
      const discBtn = el("button", "btn btn-ghost pyq-cbt-btn-sm", "Discard");
      discBtn.type = "button";
      discBtn.addEventListener("click", () => {
        Store.clearActiveDraft(draft.sheetId);
        renderLibrary();
        notify("Discarded saved session draft.");
      });
      actions.appendChild(resumeBtn);
      actions.appendChild(discBtn);
      banner.appendChild(info);
      banner.appendChild(actions);
      rootEl.appendChild(banner);
    }

    // Bank KPIs
    const kpi = Store.computeBankKpis(state);
    const kpiStrip = el("section", "pyq-kpi-strip");
    kpiStrip.setAttribute("aria-label", "PYQ bank metrics");
    const makeKpi = (label, val, unit, note) => {
      const b = el("div", "stat-block");
      b.appendChild(el("span", "stat-label", label));
      const vr = el("div", "stat-value-row");
      vr.appendChild(el("span", "stat-value", val));
      if (unit) vr.appendChild(el("span", "stat-unit", unit));
      b.appendChild(vr);
      b.appendChild(el("span", "stat-note", note));
      return b;
    };
    kpiStrip.appendChild(makeKpi("Attempted", String(kpi.attemptedQ), "Qs", `${getActiveSheets().length} active sheet(s)`));
    kpiStrip.appendChild(makeKpi("Accuracy", kpi.attemptedQ > 0 ? kpi.accuracyPct.toFixed(1) : "—", "%", `${kpi.correctQ} right · ${kpi.wrongQ} wrong`));
    kpiStrip.appendChild(makeKpi("Real score", kpi.attemptCount > 0 ? kpi.totalRealScore.toFixed(2) : "—", kpi.totalMaxScore > 0 ? `/ ${kpi.totalMaxScore}` : "", `${kpi.totalLucky} lucky guess(es) excluded`));
    kpiStrip.appendChild(makeKpi("Avg time", kpi.avgSec > 0 ? String(kpi.avgSec) : "—", "sec/Q", kpi.avgSec > Store.SLOW_THRESHOLD_SEC ? "Watch >180s time sinks" : "Target <180s / Q"));
    rootEl.appendChild(kpiStrip);

    // Toolbar
    const toolbar = el("div", "pyq-toolbar");
    const leftGroup = el("div", "pyq-toolbar-group");

    const fileLabel = el("label", "btn btn-primary");
    fileLabel.tabIndex = 0;
    fileLabel.appendChild(el("span", "", "Upload Sheet (.md/.json/.txt)"));
    const fileInput = el("input");
    fileInput.type = "file";
    fileInput.accept = ".md,.json,.txt,text/markdown,application/json,text/plain";
    fileInput.hidden = true;
    fileInput.id = "pyq-upload-input";
    fileInput.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      if (file.size > Store.MAX_SHEET_BYTES) {
        notify("File too large (>512 KB).");
        fileInput.value = "";
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const res = Parser.parseSheetInput(String(reader.result || ""), file.name, state.questionStats);
        openPreviewModal(res, "file");
        fileInput.value = "";
      };
      reader.readAsText(file);
    });
    fileLabel.appendChild(fileInput);
    leftGroup.appendChild(fileLabel);

    const pasteBtn = el("button", "btn btn-secondary", "Paste Sheet Text");
    pasteBtn.type = "button";
    pasteBtn.addEventListener("click", openPasteModal);
    leftGroup.appendChild(pasteBtn);

    const sampleBtn = el("button", "btn btn-secondary", "Load Sample Sheet (CN 15Q No-OSI)");
    sampleBtn.type = "button";
    sampleBtn.id = "btn-pyq-load-sample";
    sampleBtn.addEventListener("click", () => {
      const res = Parser.parseSheetInput(Parser.SAMPLE_CN_SHEET_MD, "CN_PYQ_Practice_Sheet_Dec25.md", state.questionStats);
      openPreviewModal(res, "sample");
    });
    leftGroup.appendChild(sampleBtn);

    const rightGroup = el("div", "pyq-toolbar-group");
    const bmBtn = el("button", "btn btn-ghost", "Copy GateOverflow Bookmarklet");
    bmBtn.type = "button";
    bmBtn.addEventListener("click", openBookmarkletModal);
    rightGroup.appendChild(bmBtn);

    const expBtn = el("button", "btn btn-ghost", "Export PYQ JSON");
    expBtn.type = "button";
    expBtn.addEventListener("click", () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "gate-2028-pyq-bank.json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      notify("Exported gate-2028-pyq-bank.json");
    });
    rightGroup.appendChild(expBtn);

    toolbar.appendChild(leftGroup);
    toolbar.appendChild(rightGroup);
    rootEl.appendChild(toolbar);

    // Smart Re-Drills
    const redrillPanel = el("section", "pyq-redrills-panel");
    const rdHead = el("div", "pyq-redrills-head");
    rdHead.appendChild(el("h3", "", "Smart Re-Drills"));
    rdHead.appendChild(el("span", "stat-note", "Auto-built from your saved question history"));
    redrillPanel.appendChild(rdHead);

    const rdRow = el("div", "pyq-redrills-row");
    const drillDefs = [
      ["wrong", "Retry Wrong", true],
      ["skipped", "Skipped Only", false],
      ["lucky", "Lucky Guesses", true],
      ["slow", "Slow >180s", false],
      ["weak10", "Weak-Spot 10Q Sprint", true],
    ];
    for (const [kind, label, isHot] of drillDefs) {
      const ds = Store.buildRedrillSheet(state, kind);
      const btn = el("button", `pyq-drill-btn${isHot && ds.questions.length > 0 ? " is-hot" : ""}`);
      btn.type = "button";
      btn.dataset.drill = kind;
      btn.disabled = ds.questions.length === 0;
      btn.appendChild(el("span", "", label));
      btn.appendChild(el("span", "pyq-drill-count", String(ds.questions.length)));
      btn.addEventListener("click", () => startSession(ds, "practice"));
      rdRow.appendChild(btn);
    }
    redrillPanel.appendChild(rdRow);
    rootEl.appendChild(redrillPanel);

    // Sheets Grid
    const activeSheets = getActiveSheets();
    if (activeSheets.length === 0) {
      const empty = el("div", "pyq-empty-bank");
      empty.appendChild(el("h3", "", "Your PYQ Machine is ready"));
      empty.appendChild(el("p", "", "Import any verified .md / .json / .txt PYQ sheet, paste questions from GateOverflow, or launch the pre-bundled CN 15Q No-OSI sample sheet right now."));
      const cta = el("button", "btn btn-primary", "Load Sample Sheet (CN 15Q No-OSI)");
      cta.type = "button";
      cta.addEventListener("click", () => {
        const res = Parser.parseSheetInput(Parser.SAMPLE_CN_SHEET_MD, "CN_PYQ_Practice_Sheet_Dec25.md", state.questionStats);
        openPreviewModal(res, "sample");
      });
      empty.appendChild(cta);
      rootEl.appendChild(empty);
      return;
    }

    const grid = el("div", "pyq-sheets-grid");
    for (const sheet of activeSheets) {
      const card = el("article", "pyq-sheet-card");
      card.dataset.sheetId = sheet.id;

      const sheetDraft = draftsBySheet[sheet.id] || null;
      const top = el("div", "pyq-sheet-top");
      const titleWrap = el("div");
      titleWrap.appendChild(el("h3", "pyq-sheet-title", sheet.title));
      const badges = el("div", "pyq-sheet-badges");
      badges.appendChild(el("span", "pyq-badge pyq-badge-subject", Store.SUBJECT_LABELS[sheet.subjectId] || sheet.subjectId));
      badges.appendChild(el("span", "pyq-badge", `${sheet.questions.length} Qs · ${sheet.totalMarks} marks`));
      badges.appendChild(el("span", "pyq-badge", `${sheet.targetMin} min`));
      if (sheetDraft) {
        const dPos = resolveResumeIndex(sheet, sheetDraft) + 1;
        const dAns = countDraftAnswered(sheetDraft);
        badges.appendChild(el("span", "pyq-badge pyq-badge-lucky", `Paused · Q${dPos}/${sheet.questions.length} · ${dAns} ans`));
      }
      titleWrap.appendChild(badges);
      top.appendChild(titleWrap);
      card.appendChild(top);

      // Stats for this sheet
      let doneQ = 0;
      let corrQ = 0;
      let wrongQ = 0;
      for (const q of sheet.questions) {
        const st = state.questionStats[q.id];
        if (st && !st.deleted && st.attempts > 0) {
          doneQ++;
          if (st.lastStatus === "correct") corrQ++;
          else if (st.lastStatus === "wrong") wrongQ++;
        }
      }
      const completionPct = sheet.questions.length > 0 ? Math.round((doneQ / sheet.questions.length) * 100) : 0;
      const sheetAcc = corrQ + wrongQ > 0 ? `${Math.round((corrQ / (corrQ + wrongQ)) * 100)}%` : "—";
      const sheetAttempts = (state.attempts || []).filter((a) => !a.deleted && a.sheetId === sheet.id);
      const bestScore = sheetAttempts.length > 0
        ? Math.max(...sheetAttempts.map((a) => Number(a.rawScore) || 0)).toFixed(2)
        : "—";

      const metrics = el("div", "pyq-sheet-metrics");
      const mm = (lbl, val) => {
        const m = el("div", "pyq-mini-metric");
        m.appendChild(el("span", "pyq-mini-label", lbl));
        m.appendChild(el("span", "pyq-mini-val", val));
        return m;
      };
      metrics.appendChild(mm("Completed", `${completionPct}% (${doneQ}/${sheet.questions.length})`));
      metrics.appendChild(mm("Best score", bestScore === "—" ? "—" : `${bestScore}/${sheet.totalMarks}`));
      metrics.appendChild(mm("Accuracy", sheetAcc));
      card.appendChild(metrics);

      const actions = el("div", "pyq-sheet-actions");
      if (sheetDraft) {
        const dPos = resolveResumeIndex(sheet, sheetDraft) + 1;
        const resumeCardBtn = el("button", "btn btn-primary pyq-cbt-btn-sm", `Resume (Q${dPos} / ${sheet.questions.length})`);
        resumeCardBtn.type = "button";
        resumeCardBtn.dataset.action = "resume-sheet";
        resumeCardBtn.addEventListener("click", () => resumeFromDraft(sheetDraft));
        actions.appendChild(resumeCardBtn);

        const restartBtn = el("button", "btn btn-secondary pyq-cbt-btn-sm", "Restart");
        restartBtn.type = "button";
        restartBtn.dataset.action = "restart-sheet";
        restartBtn.addEventListener("click", () => {
          Store.clearActiveDraft(sheet.id);
          startSession(sheet, sheetDraft.mode === "exam" ? "exam" : "practice");
        });
        actions.appendChild(restartBtn);

        if (sheetDraft.mode === "exam") {
          const pracAltBtn = el("button", "btn btn-ghost pyq-cbt-btn-sm", "Practice Mode");
          pracAltBtn.type = "button";
          pracAltBtn.addEventListener("click", () => startSession(sheet, "practice"));
          actions.appendChild(pracAltBtn);
        } else {
          const examAltBtn = el("button", "btn btn-ghost pyq-cbt-btn-sm", "Exam Mode (CBT)");
          examAltBtn.type = "button";
          examAltBtn.addEventListener("click", () => startSession(sheet, "exam"));
          actions.appendChild(examAltBtn);
        }
      } else {
        const pracBtn = el("button", "btn btn-primary pyq-cbt-btn-sm", doneQ > 0 ? "Practice Again" : "Practice Mode");
        pracBtn.type = "button";
        pracBtn.addEventListener("click", () => startSession(sheet, "practice"));
        const examBtn = el("button", "btn btn-secondary pyq-cbt-btn-sm", "Exam Mode (CBT)");
        examBtn.type = "button";
        examBtn.addEventListener("click", () => startSession(sheet, "exam"));
        actions.appendChild(pracBtn);
        actions.appendChild(examBtn);
      }

      if (doneQ > 0) {
        const revBtn = el("button", "btn btn-ghost pyq-cbt-btn-sm", "Review");
        revBtn.type = "button";
        revBtn.addEventListener("click", () => startSession(sheet, "review"));
        actions.appendChild(revBtn);
      }

      const delBtn = el("button", "btn btn-ghost pyq-cbt-btn-sm", "Delete");
      delBtn.type = "button";
      delBtn.style.marginLeft = "auto";
      delBtn.addEventListener("click", () => {
        sheet.deleted = true;
        sheet.updatedAtMs = Date.now();
        lastDeletedSheet = sheet;
        const delRes = persistState({ immediate: true });
        renderLibrary();
        showUndoDeleteToast(sheet.title, delRes);
      });
      actions.appendChild(delBtn);

      card.appendChild(actions);
      grid.appendChild(card);
    }
    rootEl.appendChild(grid);
  }

  // ---- CBT Focus Runner & Refresh Recovery ----
  function startSession(sheet, mode) {
    if (!sheet || !Array.isArray(sheet.questions) || sheet.questions.length === 0) {
      notify("This sheet has no questions.");
      return;
    }
    const now = Date.now();
    const responses = {};
    const confidence = {};
    const checked = {};
    const marked = {};
    const visited = { [sheet.questions[0].id]: true };
    const qTimers = {};

    if (mode === "review") {
      for (const q of sheet.questions) {
        checked[q.id] = true;
        visited[q.id] = true;
        const st = state.questionStats[q.id];
        if (st && st.lastConfidence) confidence[q.id] = st.lastConfidence;
        if (st && st.lastSec) qTimers[q.id] = st.lastSec;
      }
    }

    session = {
      attemptId: `att-${now}-${Math.random().toString(36).slice(2, 6)}`,
      sheet,
      sheetId: sheet.id,
      sheetTitle: sheet.title,
      mode: mode === "review" ? "review" : (mode === "exam" ? "exam" : "practice"),
      sectionFilter: "ALL",
      currentIdx: 0,
      startedAtMs: now,
      endAtMs: mode === "exam" ? now + (sheet.targetMin || 40) * 60 * 1000 : 0,
      responses,
      confidence,
      checked,
      statRecorded: {},
      marked,
      visited,
      qTimers,
      lastTickMs: now,
      scratchpad: "",
      submitted: mode === "review",
      mistakeTags: {},
      trapNotes: {},
      flagged: {},
    };

    // Pre-fill existing personal trapNotes / mistakeTags / flagged
    for (const q of sheet.questions) {
      const st = state.questionStats[q.id];
      if (st && !st.deleted) {
        if (st.trapNote) session.trapNotes[q.id] = st.trapNote;
        if (st.mistakeTag) session.mistakeTags[q.id] = st.mistakeTag;
        if (st.flagged) session.flagged[q.id] = true;
      }
    }

    mobilePaletteOpen = false;
    bookmarkPickerOpenFor = null;
    mountCbtOverlay();
    flushDraftNow();
    startTickLoop();
    renderCbt();
  }

  function resumeFromDraft(draft) {
    if (!draft || !draft.sheetId) return;
    const sheet = getActiveSheetOrRedrill(draft.sheetId);
    if (!sheet) {
      Store.clearActiveDraft(draft.sheetId);
      notify("Original sheet was deleted — draft cleared.");
      renderLibrary();
      return;
    }
    const now = Date.now();
    const resumeIdx = resolveResumeIndex(sheet, draft);
    const mode = draft.mode === "exam" ? "exam" : (draft.mode === "redrill" ? "redrill" : "practice");
    const savedRemSec = draft.remainingSec !== null && draft.remainingSec !== undefined && Number.isFinite(Number(draft.remainingSec))
      ? Math.max(0, Number(draft.remainingSec))
      : null;
    const endAtMs = mode === "exam"
      ? (savedRemSec !== null ? now + savedRemSec * 1000 : (Number(draft.endAtMs) || (now + (sheet.targetMin || 40) * 60 * 1000)))
      : 0;
    const restoredResponses = draft.answers && typeof draft.answers === "object"
      ? draft.answers
      : (draft.responses && typeof draft.responses === "object" ? draft.responses : {});
    const restoredTimers = draft.perQSec && typeof draft.perQSec === "object"
      ? draft.perQSec
      : (draft.qTimers && typeof draft.qTimers === "object" ? draft.qTimers : {});
    const restoredVisited = draft.visited && typeof draft.visited === "object" ? { ...draft.visited } : {};
    if (sheet.questions[resumeIdx]) restoredVisited[sheet.questions[resumeIdx].id] = true;

    const restoredChecked = draft.checked && typeof draft.checked === "object" ? { ...draft.checked } : {};
    const restoredStatRecorded = draft.statRecorded && typeof draft.statRecorded === "object"
      ? { ...draft.statRecorded }
      : (mode === "practice" ? { ...restoredChecked } : {});
    session = {
      attemptId: draft.attemptId || `att-${now}`,
      sheet,
      sheetId: sheet.id,
      sheetTitle: sheet.title,
      mode,
      sectionFilter: "ALL",
      currentIdx: resumeIdx,
      startedAtMs: Number(draft.sheetStartedAt || draft.startedAtMs) || now,
      endAtMs,
      responses: { ...restoredResponses },
      confidence: draft.confidence && typeof draft.confidence === "object" ? { ...draft.confidence } : {},
      checked: restoredChecked,
      statRecorded: restoredStatRecorded,
      marked: draft.marked && typeof draft.marked === "object" ? { ...draft.marked } : {},
      visited: restoredVisited,
      qTimers: { ...restoredTimers },
      lastTickMs: now,
      scratchpad: typeof (draft.roughPad !== undefined ? draft.roughPad : draft.scratchpad) === "string"
        ? (draft.roughPad !== undefined ? draft.roughPad : draft.scratchpad)
        : "",
      submitted: false,
      mistakeTags: draft.mistakeTags && typeof draft.mistakeTags === "object" ? { ...draft.mistakeTags } : {},
      trapNotes: draft.trapNotes && typeof draft.trapNotes === "object" ? { ...draft.trapNotes } : {},
      flagged: draft.flagged && typeof draft.flagged === "object" ? { ...draft.flagged } : {},
    };
    mobilePaletteOpen = false;
    bookmarkPickerOpenFor = null;
    mountCbtOverlay();
    if (padTextarea) padTextarea.value = session.scratchpad || "";
    flushDraftNow();
    startTickLoop();
    renderCbt();
  }

  function flushElapsedIntoTimers() {
    if (!session || session.submitted || session.mode === "review") return;
    const now = Date.now();
    const deltaSec = Math.min(30, Math.max(0, (now - session.lastTickMs) / 1000));
    session.lastTickMs = now;
    const curQ = session.sheet.questions[session.currentIdx];
    if (curQ && deltaSec > 0) {
      session.qTimers[curQ.id] = (Number(session.qTimers[curQ.id]) || 0) + deltaSec;
    }
  }

  function buildDraftPayload() {
    const now = Date.now();
    const maxIdx = Math.max(0, session.sheet.questions.length - 1);
    const currentIndex = Math.max(0, Math.min(maxIdx, Number(session.currentIdx) || 0));
    const curQ = session.sheet.questions[currentIndex];
    const remainingSec = session.mode === "exam" && session.endAtMs > 0
      ? Math.max(0, Math.round((session.endAtMs - now) / 1000))
      : null;
    return {
      attemptId: session.attemptId,
      sheetId: session.sheetId,
      sheetTitle: session.sheetTitle,
      questionIds: session.sheet.questions.map((q) => q.id),
      currentQuestionId: curQ ? curQ.id : "",
      mode: session.mode,
      currentIndex,
      currentIdx: currentIndex,
      sheetStartedAt: session.startedAtMs,
      startedAtMs: session.startedAtMs,
      endAtMs: session.endAtMs,
      remainingSec,
      answers: session.responses,
      responses: session.responses,
      confidence: session.confidence,
      checked: session.checked,
      statRecorded: session.statRecorded,
      marked: session.marked,
      visited: session.visited,
      perQSec: session.qTimers,
      qTimers: session.qTimers,
      roughPad: session.scratchpad,
      scratchpad: session.scratchpad,
      mistakeTags: session.mistakeTags,
      trapNotes: session.trapNotes,
      flagged: session.flagged,
      updatedAtMs: now,
    };
  }

  function scheduleDraftSave() {
    if (!session || session.submitted || session.mode === "review") return;
    clearTimeout(saveDraftTimer);
    saveDraftTimer = setTimeout(() => {
      if (!session || session.submitted || session.mode === "review") return;
      flushElapsedIntoTimers();
      Store.saveActiveDraft(buildDraftPayload());
    }, 150);
  }

  function flushDraftNow() {
    if (!session || session.submitted || session.mode === "review") return;
    clearTimeout(saveDraftTimer);
    saveDraftTimer = null;
    flushElapsedIntoTimers();
    Store.saveActiveDraft(buildDraftPayload());
  }

  function startTickLoop() {
    stopTickLoop();
    tickCount = 0;
    tickInterval = setInterval(() => {
      if (!session || session.submitted || session.mode === "review") return;
      const now = Date.now();
      const deltaSec = Math.min(5, Math.max(0, (now - session.lastTickMs) / 1000));
      session.lastTickMs = now;
      const curQ = session.sheet.questions[session.currentIdx];
      if (curQ) {
        session.qTimers[curQ.id] = (Number(session.qTimers[curQ.id]) || 0) + deltaSec;
      }
      tickCount += 1;
      if (tickCount % 5 === 0) {
        Store.saveActiveDraft(buildDraftPayload());
      }
      // Update timer pills lightweight (without re-rendering whole question DOM!)
      const topTimer = document.getElementById("pyq-top-timer");
      if (topTimer) {
        if (session.mode === "exam" && session.endAtMs > 0) {
          const remSec = Math.max(0, (session.endAtMs - now) / 1000);
          topTimer.textContent = fmtMmSs(remSec);
          topTimer.classList.toggle("is-warn", remSec <= 600 && remSec > 120);
          topTimer.classList.toggle("is-urgent", remSec <= 120);
          if (remSec <= 0) {
            submitCurrentSession(true);
            return;
          }
        } else {
          topTimer.textContent = fmtMmSs((now - session.startedAtMs) / 1000);
        }
      }
      const qTimerEl = document.getElementById("pyq-q-timer");
      if (qTimerEl && curQ) {
        const qSec = Math.floor(session.qTimers[curQ.id] || 0);
        qTimerEl.textContent = `Q time ${fmtMmSs(qSec)}`;
        qTimerEl.classList.toggle("is-slow", qSec > Store.SLOW_THRESHOLD_SEC);
      }
    }, 1000);
  }

  function stopTickLoop() {
    if (tickInterval) {
      clearInterval(tickInterval);
      tickInterval = null;
    }
  }

  function mountCbtOverlay() {
    if (!cbtOverlay) {
      cbtOverlay = el("div", "pyq-cbt-overlay");
      cbtOverlay.id = "pyq-cbt-overlay";
      cbtOverlay.setAttribute("role", "dialog");
      cbtOverlay.setAttribute("aria-modal", "true");
      document.body.appendChild(cbtOverlay);
    }
    if (!padPanel) {
      padPanel = el("aside", "pyq-pad-panel");
      padPanel.id = "pyq-pad-panel";
      padPanel.hidden = true;
      const head = el("div", "pyq-pad-head");
      head.appendChild(el("strong", "", "Rough-Pad / Scratchpad"));
      const closeBtn = el("button", "btn btn-ghost pyq-cbt-btn-sm", "×");
      closeBtn.type = "button";
      closeBtn.addEventListener("click", () => { padPanel.hidden = true; });
      head.appendChild(closeBtn);
      padPanel.appendChild(head);
      padPanel.appendChild(el("div", "pyq-pad-units", "1 B = 8 bits · 1 Kbps = 1000 bps · 1 ms = 1000 µs · Stop&Wait η = Tt/(Tt+2Pt)"));
      padTextarea = el("textarea", "pyq-pad-textarea");
      padTextarea.placeholder = "Scratch calculations here (auto-saved with session)...";
      padTextarea.addEventListener("input", () => {
        if (session) {
          session.scratchpad = padTextarea.value;
          scheduleDraftSave();
        }
      });
      padPanel.appendChild(padTextarea);
      document.body.appendChild(padPanel);
    }
    cbtOverlay.hidden = false;
    document.body.classList.add("pyq-cbt-open");
  }

  function closeCbtOverlay(keepDraft) {
    stopTickLoop();
    if (Calc) Calc.close();
    if (padPanel) padPanel.hidden = true;
    if (keepDraft) flushDraftNow();
    if (cbtOverlay) cbtOverlay.hidden = true;
    document.body.classList.remove("pyq-cbt-open");
    session = null;
    renderLibrary();
  }

  function hasResponse(qId) {
    if (!session) return false;
    const v = session.responses[qId];
    if (Array.isArray(v)) return v.length > 0;
    return v !== undefined && v !== null && String(v).trim() !== "";
  }

  function getPaletteStateClass(q) {
    if (!session) return "";
    if (session.submitted || session.mode === "review" || (session.mode === "practice" && session.checked[q.id])) {
      const res = Store.scoreQuestion(q, session.responses[q.id]);
      if (hasResponse(q.id)) {
        return res.status === "correct" ? "state-answered" : "review-wrong";
      }
      if (session.mode === "review") {
        const st = state.questionStats[q.id];
        if (st && st.lastStatus === "correct") return "state-answered";
        if (st && st.lastStatus === "wrong") return "review-wrong";
      }
    }
    const ans = hasResponse(q.id);
    const mark = Boolean(session.marked[q.id]);
    const vis = Boolean(session.visited[q.id]);
    if (ans && mark) return "state-answered-marked";
    if (mark) return "state-marked";
    if (ans) return "state-answered";
    if (vis) return "state-not-answered";
    return "";
  }

  function goToQuestion(idx) {
    if (!session) return;
    flushElapsedIntoTimers();
    const max = session.sheet.questions.length - 1;
    session.currentIdx = Math.max(0, Math.min(max, idx));
    const q = session.sheet.questions[session.currentIdx];
    if (q) session.visited[q.id] = true;
    bookmarkPickerOpenFor = null;
    mobilePaletteOpen = false;
    flushDraftNow();
    renderCbt();
  }

  function setQuestionOption(q, optKey) {
    if (!session || session.submitted || session.mode === "review") return;
    if (session.mode === "practice" && session.checked[q.id]) return;
    if (q.type === "MSQ") {
      const cur = Array.isArray(session.responses[q.id]) ? session.responses[q.id].slice() : [];
      const i = cur.indexOf(optKey);
      if (i === -1) cur.push(optKey);
      else cur.splice(i, 1);
      session.responses[q.id] = cur.sort();
    } else {
      session.responses[q.id] = [optKey];
    }
    flushDraftNow();
    renderCbt();
  }

  function saveQuestionStatImmediate(q, res, sec, conf) {
    const now = Date.now();
    const prev = state.questionStats[q.id] || {
      qId: q.id,
      attempts: 0,
      correctCount: 0,
      wrongCount: 0,
      skippedCount: 0,
      bestSec: null,
      avgSec: 0,
      lastSec: 0,
      lastStatus: "skipped",
      lastConfidence: null,
      luckyGuess: false,
      mistakeTag: null,
      trapNote: "",
      flagged: false,
      subjectId: q.subjectId || session.sheet.subjectId || "general",
      chapterId: q.chapterId || "",
      updatedAtMs: now,
      deleted: false,
    };
    const rSec = Math.round(sec || 0);
    const nextAttempts = prev.attempts + 1;
    const nextAvg = prev.attempts === 0 ? rSec : Math.round((prev.avgSec * prev.attempts + rSec) / nextAttempts);
    const nextBest = res.status === "correct"
      ? (prev.bestSec === null ? rSec : Math.min(prev.bestSec, rSec))
      : prev.bestSec;
    const userTrap = session && typeof session.trapNotes[q.id] === "string" ? session.trapNotes[q.id] : prev.trapNote;
    const userTag = session && session.mistakeTags[q.id] ? session.mistakeTags[q.id] : prev.mistakeTag;
    const userFlag = session ? Boolean(session.flagged[q.id]) : prev.flagged;

    state.questionStats[q.id] = {
      ...prev,
      attempts: nextAttempts,
      correctCount: prev.correctCount + (res.status === "correct" ? 1 : 0),
      wrongCount: prev.wrongCount + (res.status === "wrong" ? 1 : 0),
      skippedCount: prev.skippedCount + (res.status === "skipped" ? 1 : 0),
      bestSec: nextBest,
      avgSec: nextAvg,
      lastSec: rSec,
      lastStatus: res.status,
      lastConfidence: conf || prev.lastConfidence || null,
      luckyGuess: res.status === "correct" && (conf === "guess"),
      mistakeTag: userTag || null,
      trapNote: userTrap || "",
      flagged: userFlag,
      updatedAtMs: now,
      deleted: false,
    };
  }

  function syncQuestionStatMeta(q, res, conf) {
    const prev = state.questionStats[q.id];
    if (!prev) {
      saveQuestionStatImmediate(q, res, (session && session.qTimers[q.id]) || 0, conf);
      return;
    }
    const now = Date.now();
    const userTrap = session && typeof session.trapNotes[q.id] === "string" ? session.trapNotes[q.id] : prev.trapNote;
    const userTag = session && session.mistakeTags[q.id] ? session.mistakeTags[q.id] : prev.mistakeTag;
    const userFlag = session ? Boolean(session.flagged[q.id]) : prev.flagged;
    const nextConf = conf || prev.lastConfidence || null;
    const nextLucky = prev.lastStatus === "correct" && nextConf === "guess";
    state.questionStats[q.id] = {
      ...prev,
      lastConfidence: nextConf,
      luckyGuess: nextLucky,
      mistakeTag: userTag || null,
      trapNote: userTrap || "",
      flagged: userFlag,
      updatedAtMs: now,
      deleted: false,
    };
  }

  function submitCurrentSession(autoSubmitted) {
    if (!session || session.submitted) return;
    flushElapsedIntoTimers();
    stopTickLoop();
    session.submitted = true;
    const now = Date.now();
    let timerTotalSec = 0;
    if (session.qTimers && typeof session.qTimers === "object") {
      for (const val of Object.values(session.qTimers)) {
        const n = Number(val);
        if (Number.isFinite(n) && n > 0) timerTotalSec += n;
      }
    }
    const wallSec = Math.max(1, Math.round((now - session.startedAtMs) / 1000));
    const durationSec = Math.min(86400, Math.max(1, timerTotalSec > 0 ? Math.round(timerTotalSec) : wallSec));
    const score = Store.scoreAttempt(
      session.sheet.questions,
      session.responses,
      session.confidence,
      session.qTimers
    );

    const syllabusMistakes = [];
    const recordedMap = session.statRecorded && typeof session.statRecorded === "object"
      ? session.statRecorded
      : (session.statRecorded = {});
    for (const item of score.perQuestion) {
      const alreadyRecorded = Boolean(
        recordedMap[item.q.id] || (session.mode === "practice" && session.checked[item.q.id])
      );
      session.checked[item.q.id] = true;
      if (alreadyRecorded) {
        syncQuestionStatMeta(item.q, item, item.conf);
      } else {
        saveQuestionStatImmediate(item.q, item, item.sec, item.conf);
        recordedMap[item.q.id] = true;
      }
      if (item.status === "wrong" || item.isLucky || item.isSlow) {
        syllabusMistakes.push({
          subjectId: item.q.subjectId || session.sheet.subjectId || "general",
          chapterId: item.q.chapterId || "",
          reason: item.isLucky ? "guess" : (item.isSlow && item.status === "correct" ? "time" : (session.mistakeTags[item.q.id] || "concept")),
          note: session.trapNotes[item.q.id] || item.q.examTag || "",
        });
      }
    }

    const attemptSummary = {
      id: session.attemptId,
      sheetId: session.sheetId,
      sheetTitle: session.sheetTitle,
      mode: session.mode,
      startedAtMs: session.startedAtMs,
      submittedAtMs: now,
      durationSec,
      rawScore: score.rawScore,
      realScore: score.realScore,
      maxScore: score.maxScore,
      correct: score.correct,
      wrong: score.wrong,
      skipped: score.skipped,
      luckyGuesses: score.luckyGuesses,
      slowCount: score.slowCount,
      negLoss: score.negLoss,
      loggedToTracker: false,
      updatedAtMs: now,
      deleted: false,
    };
    state.attempts.unshift(attemptSummary);
    Store.clearActiveDraft(session.sheetId);

    const sylRes = Store.syncMistakesToSyllabus(syllabusMistakes, session.sheetTitle, session.attemptId);
    const subRes = persistState({ immediate: true });
    renderCbt();
    notifyDriveBackup("Attempt saved", subRes, "Attempt backed up to Google Drive.");
    openResultsModal(attemptSummary, score, sylRes.linked, autoSubmitted);
  }

  function openResultsModal(attemptSummary, score, syllabusLinkedCount, autoSubmitted) {
    ensureModals();
    clearNode(resultsDialog);
    const inner = el("div", "modal-inner");
    const head = el("div", "modal-head");
    head.appendChild(el("h3", "modal-title", autoSubmitted ? "Time Up — Sheet Submitted" : "Attempt Summary"));
    const closeBtn = el("button", "icon-btn", "×");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", () => resultsDialog.close());
    head.appendChild(closeBtn);
    inner.appendChild(head);

    inner.appendChild(el("p", "modal-desc", `${attemptSummary.sheetTitle} · ${attemptSummary.mode.toUpperCase()} · ${fmtMmSs(attemptSummary.durationSec)}`));

    const grid = el("div", "pyq-results-grid");
    const mk = (lbl, val, sub) => {
      const c = el("div", "pyq-res-card");
      c.appendChild(el("span", "", lbl));
      c.appendChild(el("strong", "", val));
      c.appendChild(el("span", "", sub));
      return c;
    };
    grid.appendChild(mk("Raw Score", `${score.rawScore.toFixed(2)}`, `out of ${score.maxScore.toFixed(2)}`));
    grid.appendChild(mk("Real Score", `${score.realScore.toFixed(2)}`, "excl. lucky guesses"));
    grid.appendChild(mk("Accuracy", `${score.accuracyPct.toFixed(1)}%`, `${score.correct}C · ${score.wrong}W · ${score.skipped}S`));
    grid.appendChild(mk("Neg Leak", score.negLoss > 0 ? `-${score.negLoss.toFixed(2)}` : "0.00", `${score.luckyGuesses} lucky · ${score.slowCount} slow`));
    inner.appendChild(grid);

    // Section breakdown
    const tw = el("div", "pyq-preview-table-wrap");
    const tbl = el("table", "pyq-md-table");
    const th = el("thead");
    const hr = el("tr");
    ["Section", "Score", "C / W / S", "Avg sec"].forEach((t) => hr.appendChild(el("th", "", t)));
    th.appendChild(hr);
    tbl.appendChild(th);
    const tb = el("tbody");
    for (const s of score.sections) {
      const tr = el("tr");
      tr.appendChild(el("td", "", s.section));
      tr.appendChild(el("td", "", `${s.score.toFixed(2)} / ${s.maxScore.toFixed(2)}`));
      tr.appendChild(el("td", "", `${s.correct} / ${s.wrong} / ${s.skipped}`));
      tr.appendChild(el("td", "", `${s.avgSec}s`));
      tb.appendChild(tr);
    }
    tbl.appendChild(tb);
    tw.appendChild(tbl);
    inner.appendChild(tw);

    if (syllabusLinkedCount > 0) {
      inner.appendChild(el("div", "pyq-badge pyq-badge-subject", `Queued ${syllabusLinkedCount} weak chapter(s) into Syllabus Due Today (checked boxes preserved!)`));
    }

    // Tracker auto-log option (avoids double-counting if Tracker timer is actively running!)
    const timerRunning = Store.isTrackerTimerRunning();
    const logLabel = el("label", "autolink-toggle");
    const logChk = el("input");
    logChk.type = "checkbox";
    logChk.checked = !timerRunning && attemptSummary.durationSec >= 30;
    logLabel.appendChild(logChk);
    logLabel.appendChild(el("span", "", timerRunning
      ? "Log session to Daily Tracker (OFF — live Tracker timer detected to avoid double-counting)"
      : `Log ${Math.max(1, Math.round(attemptSummary.durationSec / 60))} min session to Daily Tracker (idempotent)`));
    inner.appendChild(logLabel);

    const foot = el("div", "modal-foot");
    const revBtn = el("button", "btn btn-secondary", "Review Solutions");
    revBtn.type = "button";
    revBtn.addEventListener("click", () => resultsDialog.close());

    const retryBtn = el("button", "btn btn-secondary", "Retry Wrong");
    retryBtn.type = "button";
    retryBtn.disabled = score.wrong === 0;
    retryBtn.addEventListener("click", () => {
      if (logChk.checked && !attemptSummary.loggedToTracker) {
        const res = Store.logAttemptToTracker(attemptSummary.sheetTitle, session ? session.sheet.subjectId : "general", attemptSummary.durationSec, attemptSummary.id, attemptSummary.mode);
        if (res.ok) attemptSummary.loggedToTracker = true;
        persistState();
      }
      resultsDialog.close();
      const rd = Store.buildRedrillSheet(state, "wrong");
      startSession(rd, "practice");
    });

    const libBtn = el("button", "btn btn-primary", "Done & Back to Library");
    libBtn.type = "button";
    libBtn.addEventListener("click", () => {
      if (logChk.checked && !attemptSummary.loggedToTracker) {
        const res = Store.logAttemptToTracker(attemptSummary.sheetTitle, session ? session.sheet.subjectId : "general", attemptSummary.durationSec, attemptSummary.id, attemptSummary.mode);
        if (res.ok) {
          attemptSummary.loggedToTracker = true;
          notify("Logged PYQ session to Daily Tracker.");
        }
        persistState();
      }
      resultsDialog.close();
      closeCbtOverlay(false);
    });
    foot.appendChild(revBtn);
    foot.appendChild(retryBtn);
    foot.appendChild(libBtn);
    inner.appendChild(foot);
    resultsDialog.appendChild(inner);
    if (!resultsDialog.open) resultsDialog.showModal();
  }

  function renderCbt() {
    if (!session || !cbtOverlay) return;
    clearNode(cbtOverlay);

    const qs = session.sheet.questions;
    const curQ = qs[session.currentIdx];
    const isRevealed = session.submitted || session.mode === "review" || (session.mode === "practice" && session.checked[curQ.id]);

    // Topbar
    const topbar = el("header", "pyq-cbt-topbar");
    const titleGrp = el("div", "pyq-cbt-title-group");
    titleGrp.appendChild(el("span", "pyq-cbt-title", session.sheetTitle));

    const sections = ["ALL"];
    for (const q of qs) {
      const sn = (q.section || "General").split("—")[0].trim();
      if (!sections.includes(sn)) sections.push(sn);
    }
    if (sections.length > 2) {
      const secBar = el("div", "pyq-cbt-sections");
      for (const secLabel of sections) {
        const stBtn = el("button", `pyq-sec-tab${session.sectionFilter === secLabel ? " is-active" : ""}`, secLabel === "ALL" ? "All" : secLabel);
        stBtn.type = "button";
        stBtn.addEventListener("click", () => {
          session.sectionFilter = secLabel;
          if (secLabel !== "ALL") {
            const firstIdx = qs.findIndex((q) => (q.section || "General").split("—")[0].trim() === secLabel);
            if (firstIdx !== -1) goToQuestion(firstIdx);
            return;
          }
          renderCbt();
        });
        secBar.appendChild(stBtn);
      }
      titleGrp.appendChild(secBar);
    }
    topbar.appendChild(titleGrp);

    const controls = el("div", "pyq-cbt-controls");
    const timerPill = el("span", "pyq-timer-pill");
    timerPill.id = "pyq-top-timer";
    if (session.mode === "exam" && session.endAtMs > 0) {
      const rem = Math.max(0, (session.endAtMs - Date.now()) / 1000);
      timerPill.textContent = fmtMmSs(rem);
      timerPill.classList.toggle("is-warn", rem <= 600 && rem > 120);
      timerPill.classList.toggle("is-urgent", rem <= 120);
    } else {
      timerPill.textContent = fmtMmSs((Date.now() - session.startedAtMs) / 1000);
    }
    controls.appendChild(timerPill);

    const calcBtn = el("button", "btn btn-secondary pyq-cbt-btn-sm", "Calc");
    calcBtn.type = "button";
    calcBtn.id = "btn-pyq-calc";
    calcBtn.title = "Virtual Calculator (Alt+C)";
    calcBtn.addEventListener("click", () => { if (Calc) Calc.toggle(); });
    controls.appendChild(calcBtn);

    const padBtn = el("button", "btn btn-secondary pyq-cbt-btn-sm", "Pad");
    padBtn.type = "button";
    padBtn.id = "btn-pyq-pad";
    padBtn.title = "Rough-Pad (Alt+P)";
    padBtn.addEventListener("click", () => {
      if (!padPanel) return;
      padPanel.hidden = !padPanel.hidden;
      if (!padPanel.hidden && padTextarea) {
        padTextarea.value = session.scratchpad || "";
        padTextarea.focus();
      }
    });
    controls.appendChild(padBtn);

    if (!session.submitted && session.mode !== "review") {
      const subBtn = el("button", "btn btn-primary pyq-cbt-btn-sm", session.mode === "exam" ? "Submit" : "Finish");
      subBtn.type = "button";
      subBtn.id = "btn-pyq-submit";
      subBtn.addEventListener("click", () => submitCurrentSession(false));
      controls.appendChild(subBtn);
    }

    const exitBtn = el("button", "btn btn-ghost pyq-cbt-btn-sm", "Exit");
    exitBtn.type = "button";
    exitBtn.addEventListener("click", () => closeCbtOverlay(!session.submitted && session.mode !== "review"));
    controls.appendChild(exitBtn);

    topbar.appendChild(controls);
    cbtOverlay.appendChild(topbar);

    // Body split: Question Pane + Palette Pane
    const body = el("div", "pyq-cbt-body");
    const qPane = el("main", "pyq-q-pane");
    const qInner = el("div", "pyq-q-inner");

    // Question header
    const qHead = el("div", "pyq-q-head");
    const metaL = el("div", "pyq-q-meta-left");
    metaL.appendChild(el("span", "pyq-q-num", `Q${curQ.qNum}`));
    if (curQ.examTag) metaL.appendChild(el("span", "pyq-exam-tag", curQ.examTag));
    const negTxt = curQ.type === "MCQ" ? (curQ.marks === 2 ? "−0.67" : "−0.33") : "0";
    metaL.appendChild(el("span", "pyq-marks-pill", `+${curQ.marks} / ${negTxt} · ${curQ.type}`));
    qHead.appendChild(metaL);

    const qSecNow = Math.floor(session.qTimers[curQ.id] || 0);
    const qTimerEl = el("span", `pyq-q-timer${qSecNow > Store.SLOW_THRESHOLD_SEC ? " is-slow" : ""}`, `Q time ${fmtMmSs(qSecNow)}`);
    qTimerEl.id = "pyq-q-timer";
    qHead.appendChild(qTimerEl);
    qInner.appendChild(qHead);

    // Confidence chips
    const confRow = el("div", "pyq-conf-row");
    confRow.appendChild(el("span", "pyq-conf-label", "Confidence:"));
    for (const [ck, clbl] of [["sure", "Sure"], ["50-50", "50-50"], ["guess", "Guess"]]) {
      const cb = el("button", `pyq-conf-btn${session.confidence[curQ.id] === ck ? " is-active" : ""}`, clbl);
      cb.type = "button";
      cb.dataset.conf = ck;
      cb.addEventListener("click", () => {
        session.confidence[curQ.id] = session.confidence[curQ.id] === ck ? null : ck;
        flushDraftNow();
        renderCbt();
      });
      confRow.appendChild(cb);
    }
    qInner.appendChild(confRow);

    // Question stem (Safe DOM Markdown renderer!)
    const stemCard = el("div", "pyq-stem-card");
    Parser.renderSafeMarkdown(stemCard, curQ.stemMd);
    qInner.appendChild(stemCard);

    // Options or NAT input
    const evalRes = isRevealed ? Store.scoreQuestion(curQ, session.responses[curQ.id]) : null;
    if (curQ.type === "NAT") {
      const natBox = el("div", "pyq-nat-box");
      natBox.appendChild(el("span", "field-label", "Enter Numerical Answer (decimals & negative allowed)"));
      const row = el("div", "pyq-nat-input-row");
      const natInput = el("input", "input pyq-nat-input");
      natInput.type = "text";
      natInput.inputMode = "decimal";
      natInput.id = "pyq-nat-input";
      natInput.placeholder = "e.g. 88.34";
      natInput.value = session.responses[curQ.id] !== undefined ? String(session.responses[curQ.id]) : "";
      natInput.disabled = isRevealed;
      natInput.addEventListener("input", () => {
        session.responses[curQ.id] = natInput.value;
        scheduleDraftSave();
      });
      natInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          if (session.mode === "practice" && !isRevealed) checkPracticeQuestion(curQ);
          else if (session.currentIdx < qs.length - 1) goToQuestion(session.currentIdx + 1);
        }
      });
      row.appendChild(natInput);
      natBox.appendChild(row);
      qInner.appendChild(natBox);
    } else {
      const optsWrap = el("div", "pyq-options-list");
      if (curQ.type === "MSQ") {
        optsWrap.appendChild(el("span", "stat-note", "MSQ: Select ALL correct options (exact match, no negative marking)"));
      }
      const userArr = Array.isArray(session.responses[curQ.id]) ? session.responses[curQ.id] : [];
      for (const opt of curQ.options) {
        const isSel = userArr.includes(opt.key);
        const isAns = curQ.answer.includes(opt.key);
        let cls = "pyq-option-btn";
        if (isRevealed) {
          if (isAns) cls += " is-correct";
          else if (isSel && !isAns) cls += " is-wrong";
        } else if (isSel) {
          cls += " is-selected";
        }
        const ob = el("button", cls);
        ob.type = "button";
        ob.dataset.optKey = opt.key;
        ob.disabled = isRevealed;
        ob.appendChild(el("span", "pyq-opt-key", opt.key));
        const txtSpan = el("span");
        Parser.renderSafeMarkdown(txtSpan, opt.textMd);
        ob.appendChild(txtSpan);
        ob.addEventListener("click", () => setQuestionOption(curQ, opt.key));
        optsWrap.appendChild(ob);
      }
      qInner.appendChild(optsWrap);
    }

    // Question Action Bar
    const qAct = el("div", "pyq-q-actions");
    const leftAct = el("div", "pyq-q-actions-group");
    if (!session.submitted && session.mode !== "review") {
      const clearBtn = el("button", "btn btn-ghost pyq-cbt-btn-sm", "Clear");
      clearBtn.type = "button";
      clearBtn.addEventListener("click", () => {
        delete session.responses[curQ.id];
        delete session.checked[curQ.id];
        flushDraftNow();
        renderCbt();
      });
      leftAct.appendChild(clearBtn);

      const markBtn = el("button", `btn pyq-cbt-btn-sm ${session.marked[curQ.id] ? "btn-primary" : "btn-secondary"}`, session.marked[curQ.id] ? "Marked" : "Mark for Review");
      markBtn.type = "button";
      markBtn.addEventListener("click", () => {
        session.marked[curQ.id] = !session.marked[curQ.id];
        flushDraftNow();
        renderCbt();
      });
      leftAct.appendChild(markBtn);
    }
    const flagBtn = el("button", `btn pyq-cbt-btn-sm ${session.flagged[curQ.id] ? "btn-primary" : "btn-ghost"}`, session.flagged[curQ.id] ? "Trap Flagged" : "Flag Trap");
    flagBtn.type = "button";
    flagBtn.addEventListener("click", () => {
      session.flagged[curQ.id] = !session.flagged[curQ.id];
      if (state.questionStats[curQ.id]) {
        state.questionStats[curQ.id].flagged = session.flagged[curQ.id];
        state.questionStats[curQ.id].updatedAtMs = Date.now();
        persistState();
      }
      flushDraftNow();
      renderCbt();
    });
    leftAct.appendChild(flagBtn);
    qAct.appendChild(leftAct);

    const rightAct = el("div", "pyq-q-actions-group");
    const prevBtn = el("button", "btn btn-secondary pyq-cbt-btn-sm", "← Prev");
    prevBtn.type = "button";
    prevBtn.disabled = session.currentIdx === 0;
    prevBtn.addEventListener("click", () => goToQuestion(session.currentIdx - 1));
    rightAct.appendChild(prevBtn);

    if (session.mode === "practice" && !isRevealed) {
      const checkBtn = el("button", "btn btn-primary pyq-cbt-btn-sm", "Check Answer");
      checkBtn.type = "button";
      checkBtn.id = "btn-pyq-check";
      checkBtn.addEventListener("click", () => checkPracticeQuestion(curQ));
      rightAct.appendChild(checkBtn);
    }

    const nextBtn = el("button", `btn pyq-cbt-btn-sm ${isRevealed || session.mode === "exam" ? "btn-primary" : "btn-secondary"}`, session.currentIdx === qs.length - 1 ? "Finish" : "Next →");
    nextBtn.type = "button";
    nextBtn.addEventListener("click", () => {
      if (session.currentIdx === qs.length - 1) {
        if (!session.submitted && session.mode !== "review") submitCurrentSession(false);
      } else {
        goToQuestion(session.currentIdx + 1);
      }
    });
    rightAct.appendChild(nextBtn);
    qAct.appendChild(rightAct);
    qInner.appendChild(qAct);

    // Revealed Solution Drawer
    if (isRevealed) {
      const solBox = el("section", "pyq-sol-box");
      const solHead = el("div", "pyq-sol-head");
      const isLucky = evalRes && evalRes.status === "correct" && session.confidence[curQ.id] === "guess";
      let verdictTxt = "Official Solution";
      let vCls = "is-skipped";
      if (session.mode !== "review" || hasResponse(curQ.id)) {
        if (evalRes.status === "correct") {
          verdictTxt = `Correct (+${curQ.marks})`;
          vCls = "is-correct";
        } else if (evalRes.status === "wrong") {
          const pen = curQ.type === "MCQ" ? (curQ.marks === 2 ? "−0.67" : "−0.33") : "0";
          verdictTxt = `Wrong (${pen})`;
          vCls = "is-wrong";
        } else {
          verdictTxt = "Skipped (0)";
          vCls = "is-skipped";
        }
      }
      const vWrap = el("div", "pyq-q-meta-left");
      vWrap.appendChild(el("span", `pyq-sol-verdict ${vCls}`, verdictTxt));
      if (isLucky) {
        vWrap.appendChild(el("span", "pyq-badge pyq-badge-lucky", "Lucky Guess!"));
      }
      let ansLabel = "";
      if (curQ.type === "NAT") {
        ansLabel = curQ.natAnswer !== null
          ? `Answer: ${curQ.natAnswer}${curQ.natMin !== null && curQ.natMax !== null ? ` (range ${curQ.natMin}–${curQ.natMax})` : ""}`
          : "Answer key missing";
      } else {
        ansLabel = curQ.answer.length ? `Answer: (${curQ.answer.join(", ")})` : "Answer key missing";
      }
      vWrap.appendChild(el("span", "pyq-badge", ansLabel));
      solHead.appendChild(vWrap);

      if (curQ.sourceUrl && Store.isSafeHttpsUrl(curQ.sourceUrl)) {
        const srcA = el("a", "pyq-inline-link", `${curQ.sourceLabel || "GateOverflow"} ↗`);
        srcA.href = curQ.sourceUrl;
        srcA.target = "_blank";
        srcA.rel = "noopener noreferrer";
        solHead.appendChild(srcA);
      }
      solBox.appendChild(solHead);

      if (curQ.solutionStepsMd && curQ.solutionStepsMd.length > 0) {
        const stepsDiv = el("div");
        Parser.renderSafeMarkdown(stepsDiv, curQ.solutionStepsMd.map((s) => `- ${s}`).join("\n"));
        solBox.appendChild(stepsDiv);
      }

      if (curQ.trapNote) {
        const tc = el("div", "pyq-trap-card");
        tc.appendChild(el("strong", "", "GATE Trap: "));
        const sp = el("span");
        Parser.renderSafeMarkdown(sp, curQ.trapNote);
        tc.appendChild(sp);
        solBox.appendChild(tc);
      }

      // Mistake tag chips
      const mRow = el("div", "pyq-mistake-row");
      mRow.appendChild(el("span", "pyq-conf-label", "Mistake tag:"));
      for (const mk of ["concept", "silly", "time", "guess"]) {
        const mb = el("button", `pyq-mistake-chip${session.mistakeTags[curQ.id] === mk ? " is-active" : ""}`, mk);
        mb.type = "button";
        mb.addEventListener("click", () => {
          session.mistakeTags[curQ.id] = session.mistakeTags[curQ.id] === mk ? null : mk;
          if (state.questionStats[curQ.id]) {
            state.questionStats[curQ.id].mistakeTag = session.mistakeTags[curQ.id];
            state.questionStats[curQ.id].updatedAtMs = Date.now();
            persistState();
          }
          flushDraftNow();
          renderCbt();
        });
        mRow.appendChild(mb);
      }
      solBox.appendChild(mRow);

      // Personal trapNote + Bookmark Formula button
      const noteRow = el("div", "pyq-trap-note-row");
      const noteInput = el("input", "input");
      noteInput.type = "text";
      noteInput.maxLength = 400;
      noteInput.placeholder = "Your personal trap note (saved forever)...";
      noteInput.value = session.trapNotes[curQ.id] || "";
      noteInput.addEventListener("input", () => {
        session.trapNotes[curQ.id] = noteInput.value;
        scheduleDraftSave();
      });
      noteInput.addEventListener("change", () => {
        session.trapNotes[curQ.id] = noteInput.value.trim();
        if (state.questionStats[curQ.id]) {
          state.questionStats[curQ.id].trapNote = session.trapNotes[curQ.id];
          state.questionStats[curQ.id].updatedAtMs = Date.now();
          persistState();
        }
        flushDraftNow();
        notify("Trap note saved.");
      });
      noteRow.appendChild(noteInput);

      const bmBtn = el("button", "btn btn-secondary pyq-cbt-btn-sm", "+ Bookmark Formula");
      bmBtn.type = "button";
      bmBtn.id = "btn-pyq-bookmark-formula";
      bmBtn.addEventListener("click", () => {
        bookmarkPickerOpenFor = bookmarkPickerOpenFor === curQ.id ? null : curQ.id;
        renderCbt();
      });
      noteRow.appendChild(bmBtn);
      solBox.appendChild(noteRow);

      if (bookmarkPickerOpenFor === curQ.id) {
        solBox.appendChild(buildBookmarkPicker(curQ));
      }

      qInner.appendChild(solBox);
    }

    qPane.appendChild(qInner);
    body.appendChild(qPane);

    // Right TCS iON Question Palette
    const pal = el("aside", `pyq-palette-pane${mobilePaletteOpen ? " is-mobile-open" : ""}`);
    pal.id = "pyq-palette-pane";
    const palHead = el("div", "pyq-palette-head");
    palHead.appendChild(el("h3", "", "Question Palette"));
    const closePalBtn = el("button", "btn btn-ghost pyq-cbt-btn-sm pyq-mobile-pal-close", "Hide");
    closePalBtn.type = "button";
    closePalBtn.style.display = mobilePaletteOpen ? "inline-flex" : "none";
    closePalBtn.addEventListener("click", () => {
      mobilePaletteOpen = false;
      renderCbt();
    });
    palHead.appendChild(closePalBtn);
    pal.appendChild(palHead);

    let cAns = 0;
    let cNoAns = 0;
    let cMark = 0;
    let cAnsMark = 0;
    const pGrid = el("div", "pyq-palette-grid");
    qs.forEach((q, idx) => {
      const stCls = getPaletteStateClass(q);
      if (stCls === "state-answered-marked") cAnsMark++;
      else if (stCls === "state-answered") cAns++;
      else if (stCls === "state-marked") cMark++;
      else if (stCls === "state-not-answered") cNoAns++;

      const pb = el("button", `pyq-pal-btn ${stCls}${idx === session.currentIdx ? " is-current" : ""}`, String(q.qNum));
      pb.type = "button";
      pb.addEventListener("click", () => goToQuestion(idx));
      pGrid.appendChild(pb);
    });
    pal.appendChild(pGrid);

    const legend = el("div", "pyq-pal-legend");
    const mkLeg = (sw, txt) => {
      const it = el("div", "pyq-leg-item");
      it.appendChild(el("span", `pyq-leg-swatch ${sw}`));
      it.appendChild(el("span", "", txt));
      return it;
    };
    legend.appendChild(mkLeg("sw-ans", `Answered (${cAns})`));
    legend.appendChild(mkLeg("sw-noans", `Not Ans (${cNoAns})`));
    legend.appendChild(mkLeg("sw-mark", `Marked (${cMark})`));
    legend.appendChild(mkLeg("sw-ansmark", `Ans+Mark (${cAnsMark})`));
    pal.appendChild(legend);

    pal.appendChild(el("p", "pyq-kbd-hint", "Keys: A–D / 1–4 pick · ←/→ move · Enter check/next · M mark · C clear · Alt+C calc · Alt+P pad"));
    body.appendChild(pal);
    cbtOverlay.appendChild(body);

    // Mobile sticky palette toggle pill
    const totalAns = qs.filter((q) => hasResponse(q.id)).length;
    const mobToggle = el("button", "btn btn-primary pyq-cbt-btn-sm pyq-mobile-pal-toggle", `Palette · ${totalAns}/${qs.length}`);
    mobToggle.type = "button";
    mobToggle.addEventListener("click", () => {
      mobilePaletteOpen = !mobilePaletteOpen;
      renderCbt();
    });
    cbtOverlay.appendChild(mobToggle);
  }

  function buildBookmarkPicker(curQ) {
    const row = el("div", "pyq-bookmark-row");
    const subs = Store.getSyllabusSubjects();
    if (subs.length === 0) {
      row.appendChild(el("span", "stat-note", "Open Syllabus once to initialize chapters for Formula Vault bookmarking."));
      return row;
    }
    const subSel = el("select", "input compact-select");
    subs.forEach((s) => {
      const o = el("option", "", s.name);
      o.value = s.id;
      if (s.id === (curQ.subjectId || session.sheet.subjectId)) o.selected = true;
      subSel.appendChild(o);
    });
    const chSel = el("select", "input compact-select");
    const fillCh = () => {
      clearNode(chSel);
      const sub = subs.find((s) => s.id === subSel.value) || subs[0];
      (sub.chapters || []).forEach((c) => {
        const o = el("option", "", c.title);
        o.value = c.id;
        chSel.appendChild(o);
      });
    };
    subSel.addEventListener("change", fillCh);
    fillCh();

    const textIn = el("input", "input");
    textIn.type = "text";
    textIn.style.flex = "1";
    textIn.style.minWidth = "180px";
    textIn.maxLength = 400;
    textIn.value = curQ.trapNote || (curQ.solutionStepsMd && curQ.solutionStepsMd[0]) || "";
    textIn.placeholder = "Formula / key rule to save...";

    const saveBtn = el("button", "btn btn-primary pyq-cbt-btn-sm", "Save to Vault");
    saveBtn.type = "button";
    saveBtn.addEventListener("click", () => {
      const res = Store.bookmarkFormulaToSyllabus(
        subSel.value,
        chSel.value,
        curQ.examTag || `PYQ Q${curQ.qNum}`,
        textIn.value,
        curQ.examTag || ""
      );
      if (res.ok) {
        notify(res.duplicate ? `Already in ${res.chapterTitle}.` : `Bookmarked to ${res.chapterTitle} Formula Vault!`);
        bookmarkPickerOpenFor = null;
        renderCbt();
      } else {
        notify(res.error || "Could not bookmark formula.");
      }
    });

    row.appendChild(subSel);
    row.appendChild(chSel);
    row.appendChild(textIn);
    row.appendChild(saveBtn);
    return row;
  }

  function checkPracticeQuestion(q) {
    if (!session || session.mode !== "practice") return;
    session.checked[q.id] = true;
    const res = Store.scoreQuestion(q, session.responses[q.id]);
    const recordedMap = session.statRecorded && typeof session.statRecorded === "object"
      ? session.statRecorded
      : (session.statRecorded = {});
    if (recordedMap[q.id]) {
      syncQuestionStatMeta(q, res, session.confidence[q.id] || null);
    } else {
      saveQuestionStatImmediate(q, res, session.qTimers[q.id] || 0, session.confidence[q.id] || null);
      recordedMap[q.id] = true;
    }
    persistState();
    flushDraftNow();
    renderCbt();
  }

  function handleKeydown(e) {
    if (!session || !cbtOverlay || cbtOverlay.hidden) return;
    // Alt+C / Alt+P work globally inside CBT
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      const k = e.key.toLowerCase();
      if (k === "c") { e.preventDefault(); if (Calc) Calc.toggle(); return; }
      if (k === "p") {
        e.preventDefault();
        if (padPanel) {
          padPanel.hidden = !padPanel.hidden;
          if (!padPanel.hidden && padTextarea) { padTextarea.value = session.scratchpad || ""; padTextarea.focus(); }
        }
        return;
      }
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = e.target && e.target.tagName ? e.target.tagName.toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (e.target && e.target.isContentEditable)) return;
    if (Calc && Calc.isOpen() && e.target && e.target.closest && e.target.closest("#pyq-calc-panel")) return;

    const curQ = session.sheet.questions[session.currentIdx];
    if (!curQ) return;
    const low = e.key.toLowerCase();

    if (e.key === "ArrowLeft") { e.preventDefault(); goToQuestion(session.currentIdx - 1); return; }
    if (e.key === "ArrowRight") { e.preventDefault(); goToQuestion(session.currentIdx + 1); return; }
    if (low === "m" && !session.submitted && session.mode !== "review") {
      e.preventDefault();
      session.marked[curQ.id] = !session.marked[curQ.id];
      flushDraftNow();
      renderCbt();
      return;
    }
    if (low === "c" && !session.submitted && session.mode !== "review") {
      e.preventDefault();
      delete session.responses[curQ.id];
      delete session.checked[curQ.id];
      flushDraftNow();
      renderCbt();
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (session.mode === "practice" && !session.checked[curQ.id]) checkPracticeQuestion(curQ);
      else if (session.currentIdx < session.sheet.questions.length - 1) goToQuestion(session.currentIdx + 1);
      return;
    }
    if (curQ.type !== "NAT" && !session.submitted && session.mode !== "review") {
      const keyMap = { "1": "A", "2": "B", "3": "C", "4": "D", a: "A", b: "B", c: "C", d: "D" };
      const chosen = keyMap[low];
      if (chosen && curQ.options.some((o) => o.key === chosen)) {
        e.preventDefault();
        setQuestionOption(curQ, chosen);
      }
    }
  }

  function init(mountEl) {
    rootEl = mountEl || document.getElementById("pyq-view");
    if (!rootEl) return;
    state = Store.loadState();
    if (!initialized) {
      initialized = true;
      document.addEventListener("keydown", handleKeydown);
      window.addEventListener("pagehide", flushDraftNow);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") flushDraftNow();
      });
      window.addEventListener("storage", (e) => {
        if (e.key === Store.STORAGE_KEY && e.newValue) {
          try {
            state = Store.sanitizePyqState(JSON.parse(e.newValue));
            if (!session) renderLibrary();
          } catch {
            // ignore
          }
        }
      });
      if (window.GateSync && typeof window.GateSync.register === "function") {
        window.GateSync.register("pyq", (remote) => {
          if (remote) {
            state = Store.sanitizePyqState(remote);
            if (!session) renderLibrary();
          }
        });
      }
    }
    renderLibrary();
  }

  window.GatePyqCbt = {
    init,
    renderLibrary,
    openSampleSheet: () => {
      const res = Parser.parseSheetInput(Parser.SAMPLE_CN_SHEET_MD, "CN_PYQ_Practice_Sheet_Dec25.md", state.questionStats);
      openPreviewModal(res, "sample");
    },
    isSessionOpen: () => Boolean(session),
  };

  // Auto-init directly when mocks.html renders PYQ Machine as its sole view
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      const mount = document.getElementById("pyq-view");
      if (mount && !mount.hidden) init(mount);
    });
  } else {
    const mount = document.getElementById("pyq-view");
    if (mount && !mount.hidden) init(mount);
  }
})();
