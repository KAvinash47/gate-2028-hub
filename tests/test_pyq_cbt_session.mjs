// Isolated regression test for BUG-05 (PYQ Practice Mode double-counting & paused duration inflation).
// Runs entirely in-memory with a mocked localStorage & minimal DOM — zero side effects.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");
const storeSrc = fs.readFileSync(path.join(ROOT, "pyq-store.js"), "utf8");
const cbtSrc = fs.readFileSync(path.join(ROOT, "pyq-cbt.js"), "utf8");

function makeMemoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
  };
}

// 1. Load REAL pyq-store.js in isolated vm context
const storage = makeMemoryStorage();
const storeCtx = {
  window: {},
  localStorage: storage,
  document: { getElementById: () => null },
  console,
  Date,
  Math,
  JSON,
  Set,
  Map,
  Array,
  Object,
  Number,
  String,
  Boolean,
  RegExp,
  Error,
  encodeURIComponent,
  decodeURIComponent,
};
storeCtx.window = storeCtx;
vm.runInNewContext(storeSrc, storeCtx, { filename: "pyq-store.js" });
const Store = storeCtx.window.GatePyqStore;
assert.ok(Store, "GatePyqStore must initialize");

// Verify sanitizeDraft / saveActiveDraft / loadAllDrafts preserves statRecorded across reload
Store.saveActiveDraft({
  attemptId: "att-test-1",
  sheetId: "sheet-1",
  sheetTitle: "CN Practice",
  questionIds: ["q1", "q2"],
  currentQuestionId: "q1",
  mode: "practice",
  currentIndex: 0,
  sheetStartedAt: Date.now() - 12 * 3600 * 1000,
  answers: { q1: "A" },
  confidence: { q1: "sure" },
  checked: { q1: true },
  statRecorded: { q1: true },
  perQSec: { q1: 120, q2: 60 },
  qTimers: { q1: 120, q2: 60 },
  updatedAtMs: Date.now(),
});
const drafts = Store.loadAllDrafts();
assert.equal(drafts.draftsBySheet["sheet-1"].statRecorded.q1, true, "statRecorded must persist in draft");

// Verify logAttemptToTracker clamps absurd durationSec to 57600s max
storage.setItem(
  "gate_2028_daily_tracker_v1",
  JSON.stringify({ settings: {}, logs: {}, freezes: { usedDates: [] }, timer: {} })
);
const trRes = Store.logAttemptToTracker("Huge Test", "cn", 999999, "att-clamp", "practice");
assert.equal(trRes.ok, true);
const trObj = JSON.parse(storage.getItem("gate_2028_daily_tracker_v1"));
const dayKey = Object.keys(trObj.logs)[0];
assert.equal(trObj.logs[dayKey].sessions[0].report.phaseTotalsSec.pyq, 57600, "tracker pyq sec clamped to 16h");
assert.equal(trObj.logs[dayKey].sessions[0].hours, 16, "tracker hours clamped to 16h");

// 2. Extract and execute REAL checkPracticeQuestion, saveQuestionStatImmediate, syncQuestionStatMeta, submitCurrentSession
const fnNames = [
  "saveQuestionStatImmediate",
  "syncQuestionStatMeta",
  "submitCurrentSession",
  "checkPracticeQuestion",
];
const extracted = fnNames
  .map((name) => {
    const start = cbtSrc.indexOf(`  function ${name}(`);
    assert.ok(start >= 0, `Could not find ${name} in pyq-cbt.js`);
    let depth = 0;
    let i = cbtSrc.indexOf("{", start);
    for (; i < cbtSrc.length; i++) {
      if (cbtSrc[i] === "{") depth++;
      else if (cbtSrc[i] === "}") {
        depth--;
        if (depth === 0) return cbtSrc.slice(start, i + 1);
      }
    }
    throw new Error(`Unclosed brace for ${name}`);
  })
  .join("\n\n");

const nowMs = Date.now();
const q1 = { id: "q1", qNum: 1, type: "MCQ", marks: 2, neg: 0.66, answer: ["A"], subjectId: "cn", chapterId: "cn-1", examTag: "GATE 2024" };
const q2 = { id: "q2", qNum: 2, type: "MCQ", marks: 1, neg: 0.33, answer: ["B"], subjectId: "cn", chapterId: "cn-1", examTag: "GATE 2023" };

const cbtCtx = {
  Store,
  state: { questionStats: {}, attempts: [] },
  session: {
    attemptId: "att-prac-1",
    sheetId: "sheet-1",
    sheetTitle: "CN 2Q",
    sheet: { id: "sheet-1", subjectId: "cn", questions: [q1, q2] },
    mode: "practice",
    startedAtMs: nowMs - 12 * 3600 * 1000, // 12h ago (overnight pause!)
    lastTickMs: nowMs - 5000, // 5s since last tick before Finish
    currentIdx: 1,
    responses: { q1: "A", q2: "C" },
    confidence: { q1: "sure", q2: "unsure" },
    checked: {},
    statRecorded: {},
    qTimers: { q1: 45, q2: 130 },
    mistakeTags: {},
    trapNotes: {},
    flagged: {},
    submitted: false,
  },
  resultsOpened: null,
  stopTickLoop() {},
  flushElapsedIntoTimers() {
    const now = Date.now();
    const d = Math.min(30, Math.max(0, (now - cbtCtx.session.lastTickMs) / 1000));
    cbtCtx.session.lastTickMs = now;
    const curQ = cbtCtx.session.sheet.questions[cbtCtx.session.currentIdx];
    if (curQ && d > 0) cbtCtx.session.qTimers[curQ.id] = (Number(cbtCtx.session.qTimers[curQ.id]) || 0) + d;
  },
  persistState() { return { ok: true }; },
  flushDraftNow() {},
  renderCbt() {},
  notifyDriveBackup() {},
  openResultsModal(summary) { cbtCtx.resultsOpened = summary; },
  Date,
  Math,
  Number,
  Boolean,
  Object,
  Array,
  String,
  JSON,
};
vm.runInNewContext(extracted, cbtCtx, { filename: "pyq-cbt-extracted.js" });

// Step A: User checks Q1 in Practice Mode (45s, correct)
cbtCtx.checkPracticeQuestion(q1);
assert.equal(cbtCtx.state.questionStats.q1.attempts, 1);
assert.equal(cbtCtx.state.questionStats.q1.correctCount, 1);
assert.equal(cbtCtx.session.statRecorded.q1, true);

// Step B: User clicks Clear on Q1 (deletes checked[q1]), adds trap note & flags it, checks Q1 again!
delete cbtCtx.session.checked.q1;
cbtCtx.session.trapNotes.q1 = "Watch subnet mask";
cbtCtx.session.flagged.q1 = true;
cbtCtx.checkPracticeQuestion(q1);
assert.equal(cbtCtx.state.questionStats.q1.attempts, 1, "Clear + re-check must NOT double-count attempts");
assert.equal(cbtCtx.state.questionStats.q1.correctCount, 1, "Clear + re-check must NOT double-count correctCount");
assert.equal(cbtCtx.state.questionStats.q1.trapNote, "Watch subnet mask", "trapNote edit must sync");
assert.equal(cbtCtx.state.questionStats.q1.flagged, true, "flagged edit must sync");

// Step C: User updates trapNote on Q1 and clicks Finish after 12h overnight pause (active qTimers = 45 + 130 + ~5 = ~180s)
cbtCtx.session.trapNotes.q1 = "Updated trap note";
cbtCtx.session.confidence.q1 = "guess";
cbtCtx.submitCurrentSession(false);

assert.equal(cbtCtx.state.questionStats.q1.attempts, 1, "Finish must NOT double-count already-checked Q1");
assert.equal(cbtCtx.state.questionStats.q1.correctCount, 1, "Finish must NOT double-count correctCount");
assert.equal(cbtCtx.state.questionStats.q1.avgSec, 45, "Finish must NOT distort avgSec");
assert.equal(cbtCtx.state.questionStats.q1.trapNote, "Updated trap note", "Finish must sync updated trapNote");
assert.equal(cbtCtx.state.questionStats.q1.luckyGuess, true, "Finish must sync luckyGuess when confidence changed to guess");

assert.equal(cbtCtx.state.questionStats.q2.attempts, 1, "Unchecked Q2 must be recorded once on Finish");
assert.equal(cbtCtx.state.questionStats.q2.wrongCount, 1, "Unchecked Q2 wrongCount must be 1");

// Step D: Check durationSec uses active qTimers (~180s), NOT 12h wall-clock (43200s)!
const dur = cbtCtx.resultsOpened.durationSec;
assert.ok(dur >= 179 && dur <= 190, `Expected active durationSec ~180s, got ${dur}s`);

console.log(`PASS: test_pyq_cbt_session (BUG-05 checks passed: q1.attempts=1, q2.attempts=1, durationSec=${dur}s instead of 43200s)`);
