/* GATE 2028 Hub — PYQ Machine Storage, Sanitizer, Exact Scoring, LWW Merge & Closed-Loop Integrations */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.GatePyqStore = api;
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const STORAGE_KEY = "gate_2028_pyq_v1";
  const BACKUP_KEY = "gate_2028_pyq_v1_bak";
  const ACTIVE_DRAFT_KEY = "gate_2028_pyq_active_v1";
  const SYLLABUS_KEY = "gate_2028_syllabus_v1";
  const SYLLABUS_BACKUP_KEY = "gate_2028_syllabus_v1_bak";
  const TRACKER_KEY = "gate_2028_daily_tracker_v1";
  const TRACKER_BACKUP_KEY = "gate_2028_daily_tracker_v1_bak";

  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const SAFE_ID_RE = /^[a-zA-Z0-9_:.-]{1,96}$/;
  const VALID_TYPES = new Set(["MCQ", "MSQ", "NAT"]);
  const VALID_SOURCES = new Set(["md", "json", "bookmarklet", "ollama", "curated"]);
  const VALID_OPTS = new Set(["A", "B", "C", "D"]);
  const VALID_STATUS = new Set(["correct", "wrong", "skipped"]);
  const VALID_CONF = new Set(["sure", "50-50", "guess"]);
  const VALID_MISTAKE = new Set(["silly", "concept", "time", "guess"]);
  const VALID_MODES = new Set(["practice", "exam", "redrill"]);

  const MAX_SHEETS = 150;
  const MAX_QUESTIONS_PER_SHEET = 200;
  const MAX_ATTEMPTS = 300;
  const MAX_STATS = 5000;
  const MAX_SHEET_BYTES = 512 * 1024;
  const MAX_FORMULAS_PER_CH = 30;
  const SLOW_THRESHOLD_SEC = 180;

  const SUBJECT_LABELS = {
    cn: "Computer Networks",
    os: "Operating Systems",
    dbms: "Databases (DBMS)",
    ds: "Data Structures",
    cprog: "C Programming",
    algo: "Algorithms",
    toc: "Theory of Computation",
    cd: "Compiler Design",
    coa: "COA",
    dl: "Digital Logic",
    dm: "Discrete Mathematics",
    em: "Engineering Mathematics",
    ga: "General Aptitude",
    general: "General / Mixed",
  };

  function hasOwnForbiddenKey(obj) {
    if (!obj || typeof obj !== "object") return false;
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      if (FORBIDDEN_KEYS.has(keys[i])) return true;
    }
    return false;
  }

  function cleanText(raw, maxLen) {
    if (typeof raw !== "string") return "";
    return raw
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
      .trim()
      .slice(0, maxLen);
  }

  function cleanId(raw, fallback) {
    if (typeof raw !== "string") return fallback;
    const s = raw.trim().slice(0, 96);
    if (!s || FORBIDDEN_KEYS.has(s) || !SAFE_ID_RE.test(s)) return fallback;
    return s;
  }

  function isSafeHttpsUrl(raw) {
    if (typeof raw !== "string") return false;
    const s = raw.trim();
    if (!s || s.length > 400) return false;
    try {
      const u = new URL(s);
      return u.protocol === "https:";
    } catch {
      return false;
    }
  }

  function sanitizeSourceUrl(raw) {
    if (!isSafeHttpsUrl(raw)) return "";
    return String(raw).trim().slice(0, 400);
  }

  function extractGoPostId(url) {
    if (!isSafeHttpsUrl(url)) return "";
    const m = /^https:\/\/(?:www\.)?gateoverflow\.in\/(\d{1,12})\b/i.exec(String(url).trim());
    return m ? m[1] : "";
  }

  function hashStringHex(str) {
    // Deterministic 48-bit-ish hash (dual FNV-1a) for canonical IDs & content hashes without async SubtleCrypto
    const input = String(str || "");
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    for (let i = 0; i < input.length; i++) {
      const c = input.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= (c + i) & 0xff;
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).slice(0, 12);
  }

  function makeCanonicalQuestionId(sourceUrl, stemMd) {
    const goId = extractGoPostId(sourceUrl);
    if (goId) return `go:${goId}`;
    const normStem = String(stemMd || "").toLowerCase().replace(/\s+/g, "").slice(0, 1000);
    return `h:${hashStringHex(normStem)}`;
  }

  function sanitizeNum(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
  }

  function sanitizeOptArray(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (let i = 0; i < raw.length && i < 4; i++) {
      const k = String(raw[i] || "").trim().toUpperCase();
      if (VALID_OPTS.has(k) && !seen.has(k)) {
        seen.add(k);
        out.push(k);
      }
    }
    return out.sort();
  }

  function sanitizeQuestion(raw, idx) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || hasOwnForbiddenKey(raw)) return null;
    const stemMd = cleanText(raw.stemMd, 6000);
    if (!stemMd) return null;
    const sourceUrl = sanitizeSourceUrl(raw.sourceUrl);
    const id = cleanId(raw.id, makeCanonicalQuestionId(sourceUrl, stemMd) || `q-${idx + 1}`);
    const type = VALID_TYPES.has(String(raw.type || "").toUpperCase())
      ? String(raw.type).toUpperCase()
      : "MCQ";
    const marks = Number(raw.marks) === 2 ? 2 : 1;
    const negMarks = type === "MCQ" ? (marks === 2 ? 2 / 3 : 1 / 3) : 0;

    const options = [];
    if (Array.isArray(raw.options)) {
      const seenKeys = new Set();
      for (let i = 0; i < raw.options.length && i < 6; i++) {
        const opt = raw.options[i];
        if (!opt || typeof opt !== "object" || Array.isArray(opt) || hasOwnForbiddenKey(opt)) continue;
        const key = String(opt.key || "").trim().toUpperCase();
        const textMd = cleanText(opt.textMd, 1000);
        if (VALID_OPTS.has(key) && textMd && !seenKeys.has(key)) {
          seenKeys.add(key);
          options.push({ key, textMd });
        }
      }
    }

    const answer = type === "NAT" ? [] : sanitizeOptArray(raw.answer);
    const natAnswer = type === "NAT" && raw.natAnswer !== null && raw.natAnswer !== undefined && raw.natAnswer !== "" && Number.isFinite(Number(raw.natAnswer))
      ? Number(raw.natAnswer)
      : null;
    const natMin = type === "NAT" && raw.natMin !== null && raw.natMin !== undefined && raw.natMin !== "" && Number.isFinite(Number(raw.natMin))
      ? Number(raw.natMin)
      : null;
    const natMax = type === "NAT" && raw.natMax !== null && raw.natMax !== undefined && raw.natMax !== "" && Number.isFinite(Number(raw.natMax))
      ? Number(raw.natMax)
      : null;

    const solutionStepsMd = [];
    if (Array.isArray(raw.solutionStepsMd)) {
      for (let i = 0; i < raw.solutionStepsMd.length && i < 20; i++) {
        const s = cleanText(raw.solutionStepsMd[i], 1500);
        if (s) solutionStepsMd.push(s);
      }
    }

    const qNumRaw = Math.round(sanitizeNum(raw.qNum, 1, 500, idx + 1));
    return {
      id,
      qNum: qNumRaw,
      section: cleanText(raw.section, 100) || "General",
      examTag: cleanText(raw.examTag, 120),
      type,
      marks,
      negMarks: Math.round(negMarks * 10000) / 10000,
      stemMd,
      options: type === "NAT" ? [] : options,
      answer,
      natAnswer,
      natMin: natMin !== null && natMax !== null ? Math.min(natMin, natMax) : null,
      natMax: natMin !== null && natMax !== null ? Math.max(natMin, natMax) : null,
      solutionStepsMd,
      trapNote: cleanText(raw.trapNote, 600),
      sourceUrl,
      sourceLabel: cleanText(raw.sourceLabel, 80),
      subjectId: cleanId(raw.subjectId, "general"),
      chapterId: raw.chapterId ? cleanId(raw.chapterId, "") : "",
    };
  }

  function sanitizeSheet(raw, idx) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || hasOwnForbiddenKey(raw)) return null;
    const title = cleanText(raw.title, 160);
    if (!title) return null;
    const rawQs = Array.isArray(raw.questions) ? raw.questions.slice(0, MAX_QUESTIONS_PER_SHEET) : [];
    const questions = [];
    const seenQIds = new Set();
    let totalMarks = 0;
    for (let i = 0; i < rawQs.length; i++) {
      const q = sanitizeQuestion(rawQs[i], i);
      if (!q) continue;
      if (seenQIds.has(q.id)) {
        q.id = `${q.id}-${i + 1}`;
      }
      seenQIds.add(q.id);
      totalMarks += q.marks;
      questions.push(q);
    }
    if (questions.length === 0 && !raw.deleted) return null;
    const now = Date.now();
    const id = cleanId(raw.id, `pyq-${hashStringHex(`${title}-${now}-${idx}`)}`);
    const contentHash = cleanId(
      raw.contentHash,
      hashStringHex(questions.map((q) => `${q.id}:${q.marks}:${q.type}`).join("|"))
    );
    const createdAtMs = Math.floor(sanitizeNum(raw.createdAtMs, 0, 9e15, now));
    const updatedAtMs = Math.floor(sanitizeNum(raw.updatedAtMs, 0, 9e15, createdAtMs || now));
    return {
      id,
      contentHash,
      title,
      subjectId: cleanId(raw.subjectId, "general"),
      chapterId: raw.chapterId ? cleanId(raw.chapterId, "") : "",
      source: VALID_SOURCES.has(raw.source) ? raw.source : "md",
      targetMin: Math.round(sanitizeNum(raw.targetMin, 5, 360, Math.max(10, questions.length * 2))),
      totalMarks: totalMarks || Math.round(sanitizeNum(raw.totalMarks, 0, 500, 0)),
      questions,
      createdAtMs,
      updatedAtMs,
      deleted: Boolean(raw.deleted),
    };
  }

  function sanitizeQuestionStat(raw, fallbackQId) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || hasOwnForbiddenKey(raw)) return null;
    const qId = cleanId(raw.qId || fallbackQId, "");
    if (!qId) return null;
    const attempts = Math.round(sanitizeNum(raw.attempts, 0, 10000, 0));
    const correctCount = Math.round(sanitizeNum(raw.correctCount, 0, 10000, 0));
    const wrongCount = Math.round(sanitizeNum(raw.wrongCount, 0, 10000, 0));
    const skippedCount = Math.round(sanitizeNum(raw.skippedCount, 0, 10000, 0));
    const bestSec = raw.bestSec !== null && raw.bestSec !== undefined && Number.isFinite(Number(raw.bestSec))
      ? Math.round(sanitizeNum(raw.bestSec, 0, 86400, 0))
      : null;
    const avgSec = Math.round(sanitizeNum(raw.avgSec, 0, 86400, 0));
    const lastStatus = VALID_STATUS.has(raw.lastStatus) ? raw.lastStatus : "skipped";
    const lastConfidence = VALID_CONF.has(raw.lastConfidence) ? raw.lastConfidence : null;
    const luckyGuess = Boolean(raw.luckyGuess || (lastStatus === "correct" && lastConfidence === "guess"));
    const mistakeTag = VALID_MISTAKE.has(raw.mistakeTag) ? raw.mistakeTag : null;
    const lastSec = Math.round(sanitizeNum(raw.lastSec, 0, 86400, avgSec));
    const updatedAtMs = Math.floor(sanitizeNum(raw.updatedAtMs, 0, 9e15, 0));
    return {
      qId,
      attempts,
      correctCount,
      wrongCount,
      skippedCount,
      bestSec,
      avgSec,
      lastSec,
      lastStatus,
      lastConfidence,
      luckyGuess,
      mistakeTag,
      trapNote: cleanText(raw.trapNote, 500),
      flagged: Boolean(raw.flagged),
      subjectId: cleanId(raw.subjectId, "general"),
      chapterId: raw.chapterId ? cleanId(raw.chapterId, "") : "",
      updatedAtMs,
      deleted: Boolean(raw.deleted),
    };
  }

  function sanitizeAttemptSummary(raw, idx) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || hasOwnForbiddenKey(raw)) return null;
    const id = cleanId(raw.id, `att-${Date.now()}-${idx}`);
    const sheetId = cleanId(raw.sheetId, "redrill");
    const mode = VALID_MODES.has(raw.mode) ? raw.mode : "practice";
    const startedAtMs = Math.floor(sanitizeNum(raw.startedAtMs, 0, 9e15, 0));
    const submittedAtMs = Math.floor(sanitizeNum(raw.submittedAtMs, 0, 9e15, startedAtMs));
    const updatedAtMs = Math.floor(sanitizeNum(raw.updatedAtMs, 0, 9e15, submittedAtMs));
    return {
      id,
      sheetId,
      sheetTitle: cleanText(raw.sheetTitle, 160),
      mode,
      startedAtMs,
      submittedAtMs,
      durationSec: Math.round(sanitizeNum(raw.durationSec, 0, 86400, 0)),
      rawScore: Math.round(sanitizeNum(raw.rawScore, -500, 500, 0) * 100) / 100,
      realScore: Math.round(sanitizeNum(raw.realScore, -500, 500, 0) * 100) / 100,
      maxScore: Math.round(sanitizeNum(raw.maxScore, 0, 500, 0) * 100) / 100,
      correct: Math.round(sanitizeNum(raw.correct, 0, 500, 0)),
      wrong: Math.round(sanitizeNum(raw.wrong, 0, 500, 0)),
      skipped: Math.round(sanitizeNum(raw.skipped, 0, 500, 0)),
      luckyGuesses: Math.round(sanitizeNum(raw.luckyGuesses, 0, 500, 0)),
      slowCount: Math.round(sanitizeNum(raw.slowCount, 0, 500, 0)),
      negLoss: Math.round(sanitizeNum(raw.negLoss, 0, 500, 0) * 100) / 100,
      loggedToTracker: Boolean(raw.loggedToTracker),
      updatedAtMs,
      deleted: Boolean(raw.deleted),
    };
  }

  function createDefaultState() {
    return {
      version: 1,
      updatedAtMs: 0,
      sheets: [],
      questionStats: {},
      attempts: [],
    };
  }

  function sanitizePyqState(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return createDefaultState();
    const bySheetId = new Map();
    let maxTs = Math.floor(sanitizeNum(raw.updatedAtMs, 0, 9e15, 0));

    if (Array.isArray(raw.sheets)) {
      for (let i = 0; i < raw.sheets.length && i < MAX_SHEETS * 2; i++) {
        const s = sanitizeSheet(raw.sheets[i], i);
        if (!s) continue;
        if (s.updatedAtMs > maxTs) maxTs = s.updatedAtMs;
        const prev = bySheetId.get(s.id);
        if (!prev || s.updatedAtMs > prev.updatedAtMs || (s.updatedAtMs === prev.updatedAtMs && s.deleted && !prev.deleted)) {
          bySheetId.set(s.id, s);
        }
      }
    }
    const sheets = Array.from(bySheetId.values())
      .sort((a, b) => {
        if (a.deleted !== b.deleted) return a.deleted ? 1 : -1;
        return (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
      })
      .slice(0, MAX_SHEETS);

    const questionStats = {};
    if (raw.questionStats && typeof raw.questionStats === "object" && !Array.isArray(raw.questionStats)) {
      const statKeys = Object.keys(raw.questionStats);
      let count = 0;
      for (let i = 0; i < statKeys.length && count < MAX_STATS; i++) {
        const k = statKeys[i];
        if (FORBIDDEN_KEYS.has(k)) continue;
        const st = sanitizeQuestionStat(raw.questionStats[k], k);
        if (!st) continue;
        if (st.updatedAtMs > maxTs) maxTs = st.updatedAtMs;
        questionStats[st.qId] = st;
        count++;
      }
    }

    const byAttId = new Map();
    if (Array.isArray(raw.attempts)) {
      for (let i = 0; i < raw.attempts.length && i < MAX_ATTEMPTS * 2; i++) {
        const att = sanitizeAttemptSummary(raw.attempts[i], i);
        if (!att) continue;
        if (att.updatedAtMs > maxTs) maxTs = att.updatedAtMs;
        const prev = byAttId.get(att.id);
        if (!prev || att.updatedAtMs > prev.updatedAtMs || (att.updatedAtMs === prev.updatedAtMs && att.deleted && !prev.deleted)) {
          byAttId.set(att.id, att);
        }
      }
    }
    const attempts = Array.from(byAttId.values())
      .sort((a, b) => (b.submittedAtMs || b.updatedAtMs || 0) - (a.submittedAtMs || a.updatedAtMs || 0))
      .slice(0, MAX_ATTEMPTS);

    return { version: 1, updatedAtMs: maxTs, sheets, questionStats, attempts };
  }

  function mergePyqStates(localRaw, remoteRaw) {
    const local = sanitizePyqState(localRaw);
    const remote = sanitizePyqState(remoteRaw);

    const sheetMap = new Map();
    for (const s of local.sheets) sheetMap.set(s.id, s);
    for (const s of remote.sheets) {
      const prev = sheetMap.get(s.id);
      if (!prev || s.updatedAtMs > prev.updatedAtMs || (s.updatedAtMs === prev.updatedAtMs && s.deleted && !prev.deleted)) {
        sheetMap.set(s.id, s);
      }
    }
    const sheets = Array.from(sheetMap.values())
      .sort((a, b) => {
        if (a.deleted !== b.deleted) return a.deleted ? 1 : -1;
        return (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
      })
      .slice(0, MAX_SHEETS);

    const statKeys = new Set([...Object.keys(local.questionStats), ...Object.keys(remote.questionStats)]);
    const questionStats = {};
    for (const k of statKeys) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      const ls = local.questionStats[k];
      const rs = remote.questionStats[k];
      if (!ls) questionStats[k] = rs;
      else if (!rs) questionStats[k] = ls;
      else if (rs.updatedAtMs > ls.updatedAtMs) questionStats[k] = rs;
      else if (ls.updatedAtMs > rs.updatedAtMs) questionStats[k] = ls;
      else {
        const winner = rs.deleted && !ls.deleted ? rs : ls;
        questionStats[k] = {
          ...winner,
          attempts: Math.max(ls.attempts, rs.attempts),
        };
      }
    }

    const attMap = new Map();
    for (const a of local.attempts) attMap.set(a.id, a);
    for (const a of remote.attempts) {
      const prev = attMap.get(a.id);
      if (!prev || a.updatedAtMs > prev.updatedAtMs || (a.updatedAtMs === prev.updatedAtMs && a.deleted && !prev.deleted)) {
        attMap.set(a.id, a);
      }
    }
    const attempts = Array.from(attMap.values())
      .sort((a, b) => (b.submittedAtMs || b.updatedAtMs || 0) - (a.submittedAtMs || a.updatedAtMs || 0))
      .slice(0, MAX_ATTEMPTS);

    let maxTs = Math.max(local.updatedAtMs, remote.updatedAtMs);
    for (const s of sheets) if (s.updatedAtMs > maxTs) maxTs = s.updatedAtMs;
    for (const st of Object.values(questionStats)) if (st.updatedAtMs > maxTs) maxTs = st.updatedAtMs;
    for (const a of attempts) if (a.updatedAtMs > maxTs) maxTs = a.updatedAtMs;

    return { version: 1, updatedAtMs: maxTs, sheets, questionStats, attempts };
  }

  // ---- Exact Rational Scoring (denominator 3: +1=3/3, +2=6/3, -1/3, -2/3) ----
  const STRICT_NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

  function parseNatNumber(raw) {
    if (raw === null || raw === undefined) return null;
    const s = String(raw).trim();
    if (!s || !STRICT_NUM_RE.test(s)) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }

  function scoreQuestion(question, userResponse) {
    const marks = Number(question.marks) === 2 ? 2 : 1;
    const type = question.type || "MCQ";

    if (type === "NAT") {
      const parsed = parseNatNumber(userResponse);
      if (parsed === null) {
        return { status: "skipped", num3: 0, pos3: 0, neg3: 0, marks, max3: marks * 3 };
      }
      const hasRange = Number.isFinite(question.natMin) && Number.isFinite(question.natMax);
      const hasTarget = Number.isFinite(question.natAnswer);
      if (!hasRange && !hasTarget) {
        return { status: "skipped", num3: 0, pos3: 0, neg3: 0, marks, max3: marks * 3, ungraded: true };
      }
      let ok = false;
      if (hasRange) {
        ok = parsed >= question.natMin - 1e-9 && parsed <= question.natMax + 1e-9;
      } else {
        const tol = Math.max(0.01, Math.abs(question.natAnswer) * 0.001);
        ok = Math.abs(parsed - question.natAnswer) <= tol + 1e-9;
      }
      return ok
        ? { status: "correct", num3: marks * 3, pos3: marks * 3, neg3: 0, marks, max3: marks * 3 }
        : { status: "wrong", num3: 0, pos3: 0, neg3: 0, marks, max3: marks * 3 };
    }

    const userArr = sanitizeOptArray(Array.isArray(userResponse) ? userResponse : (userResponse ? [userResponse] : []));
    const ansArr = sanitizeOptArray(question.answer);
    if (userArr.length === 0) {
      return { status: "skipped", num3: 0, pos3: 0, neg3: 0, marks, max3: marks * 3 };
    }
    if (ansArr.length === 0) {
      return { status: "skipped", num3: 0, pos3: 0, neg3: 0, marks, max3: marks * 3, ungraded: true };
    }
    const isMatch = userArr.length === ansArr.length && userArr.every((v, i) => v === ansArr[i]);
    if (isMatch) {
      return { status: "correct", num3: marks * 3, pos3: marks * 3, neg3: 0, marks, max3: marks * 3 };
    }
    if (type === "MSQ") {
      return { status: "wrong", num3: 0, pos3: 0, neg3: 0, marks, max3: marks * 3 };
    }
    // MCQ exact rational penalty: -1/3 for 1-mark, -2/3 for 2-mark
    const neg3 = marks === 2 ? 2 : 1;
    return { status: "wrong", num3: -neg3, pos3: 0, neg3, marks, max3: marks * 3 };
  }

  function round2(n) {
    return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  }

  function scoreAttempt(questions, responsesMap, confidenceMap, qTimersMap) {
    let totalNum3 = 0;
    let realNum3 = 0;
    let posNum3 = 0;
    let negNum3 = 0;
    let maxNum3 = 0;
    let correct = 0;
    let wrong = 0;
    let skipped = 0;
    let luckyGuesses = 0;
    let slowCount = 0;
    const perQuestion = [];
    const bySection = {};

    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const resp = responsesMap ? responsesMap[q.id] : undefined;
      const conf = confidenceMap ? confidenceMap[q.id] : null;
      const sec = qTimersMap && Number.isFinite(Number(qTimersMap[q.id])) ? Math.round(Number(qTimersMap[q.id])) : 0;
      const res = scoreQuestion(q, resp);
      const isLucky = res.status === "correct" && conf === "guess";
      const isSlow = sec > SLOW_THRESHOLD_SEC;

      totalNum3 += res.num3;
      posNum3 += res.pos3;
      negNum3 += res.neg3;
      maxNum3 += res.max3;
      if (!isLucky) realNum3 += res.num3;
      if (res.status === "correct") correct++;
      else if (res.status === "wrong") wrong++;
      else skipped++;
      if (isLucky) luckyGuesses++;
      if (isSlow) slowCount++;

      const secName = q.section || "General";
      if (!bySection[secName]) {
        bySection[secName] = { section: secName, total: 0, correct: 0, wrong: 0, skipped: 0, num3: 0, max3: 0, secSum: 0 };
      }
      bySection[secName].total++;
      bySection[secName][res.status]++;
      bySection[secName].num3 += res.num3;
      bySection[secName].max3 += res.max3;
      bySection[secName].secSum += sec;

      perQuestion.push({ q, ...res, conf, sec, isLucky, isSlow });
    }

    const attempted = correct + wrong;
    const accuracyPct = attempted > 0 ? round2((correct / attempted) * 100) : 0;
    const sections = Object.values(bySection).map((s) => ({
      ...s,
      score: round2(s.num3 / 3),
      maxScore: round2(s.max3 / 3),
      avgSec: s.total > 0 ? Math.round(s.secSum / s.total) : 0,
    }));

    return {
      rawScore: round2(totalNum3 / 3),
      realScore: round2(realNum3 / 3),
      posScore: round2(posNum3 / 3),
      negLoss: round2(negNum3 / 3),
      maxScore: round2(maxNum3 / 3),
      totalNum3,
      realNum3,
      negNum3,
      correct,
      wrong,
      skipped,
      attempted,
      luckyGuesses,
      slowCount,
      accuracyPct,
      perQuestion,
      sections,
    };
  }

  // ---- LocalStorage helpers ----
  function hasStorage() {
    return typeof localStorage !== "undefined" && localStorage !== null;
  }

  function loadState() {
    if (!hasStorage()) return createDefaultState();
    for (const key of [STORAGE_KEY, BACKUP_KEY]) {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        return sanitizePyqState(JSON.parse(raw));
      } catch {
        // try backup
      }
    }
    return createDefaultState();
  }

  function saveState(state, skipSync, opts) {
    const clean = sanitizePyqState(state);
    clean.updatedAtMs = Math.max(clean.updatedAtMs || 0, Date.now());
    if (hasStorage()) {
      try {
        const ser = JSON.stringify(clean);
        localStorage.setItem(STORAGE_KEY, ser);
        localStorage.setItem(BACKUP_KEY, ser);
      } catch (err) {
        return { ok: false, error: err && err.name === "QuotaExceededError" ? "Storage full — export PYQ backup or delete old sheets." : "Could not save PYQ state." };
      }
    }
    let driveSyncPromise = null;
    if (!skipSync && typeof window !== "undefined" && window.GateSync && typeof window.GateSync.push === "function") {
      driveSyncPromise = window.GateSync.push("pyq", clean, opts) || null;
    }
    return { ok: true, state: clean, driveSyncPromise };
  }

  const MAX_ACTIVE_DRAFTS = 20;

  function cloneCleanMap(obj) {
    const out = {};
    if (!obj || typeof obj !== "object" || Array.isArray(obj) || hasOwnForbiddenKey(obj)) return out;
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length && i < MAX_QUESTIONS_PER_SHEET + 10; i++) {
      const k = keys[i];
      if (!FORBIDDEN_KEYS.has(k)) out[k] = obj[k];
    }
    return out;
  }

  function normalizeDraft(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || hasOwnForbiddenKey(raw)) return null;
    const sheetId = cleanId(raw.sheetId, "");
    if (!sheetId || !Array.isArray(raw.questionIds) || raw.questionIds.length === 0) return null;
    const questionIds = raw.questionIds
      .slice(0, MAX_QUESTIONS_PER_SHEET)
      .map((id) => cleanId(String(id || ""), ""))
      .filter(Boolean);
    if (questionIds.length === 0) return null;

    const rawIdx = raw.currentIndex !== undefined ? raw.currentIndex : raw.currentIdx;
    const currentIndex = Math.max(0, Math.min(questionIds.length - 1, Math.floor(sanitizeNum(rawIdx, 0, questionIds.length - 1, 0))));
    const currentQuestionId = cleanId(raw.currentQuestionId, questionIds[currentIndex] || "");
    const modeRaw = String(raw.mode || "practice").toLowerCase();
    const mode = VALID_MODES.has(modeRaw) ? modeRaw : "practice";

    const answers = cloneCleanMap(raw.answers !== undefined ? raw.answers : raw.responses);
    const perQSec = cloneCleanMap(raw.perQSec !== undefined ? raw.perQSec : raw.qTimers);
    const sheetStartedAt = Math.floor(sanitizeNum(raw.sheetStartedAt !== undefined ? raw.sheetStartedAt : raw.startedAtMs, 0, 9e15, Date.now()));
    const endAtMs = Math.floor(sanitizeNum(raw.endAtMs, 0, 9e15, 0));
    const remainingSec = raw.remainingSec !== null && raw.remainingSec !== undefined && Number.isFinite(Number(raw.remainingSec))
      ? Math.max(0, Math.round(Number(raw.remainingSec)))
      : (mode === "exam" && endAtMs > 0 ? Math.max(0, Math.round((endAtMs - Date.now()) / 1000)) : null);
    const roughPad = typeof (raw.roughPad !== undefined ? raw.roughPad : raw.scratchpad) === "string"
      ? String(raw.roughPad !== undefined ? raw.roughPad : raw.scratchpad).slice(0, 20000)
      : "";
    const updatedAtMs = Math.floor(sanitizeNum(raw.updatedAtMs, 0, 9e15, Date.now()));

    return {
      attemptId: cleanId(raw.attemptId, `att-${sheetStartedAt || updatedAtMs}`),
      sheetId,
      sheetTitle: cleanText(raw.sheetTitle, 160),
      questionIds,
      currentQuestionId,
      mode,
      currentIndex,
      currentIdx: currentIndex,
      sheetStartedAt,
      startedAtMs: sheetStartedAt,
      endAtMs,
      remainingSec,
      answers,
      responses: answers,
      confidence: cloneCleanMap(raw.confidence),
      checked: cloneCleanMap(raw.checked),
      statRecorded: cloneCleanMap(raw.statRecorded),
      marked: cloneCleanMap(raw.marked),
      visited: cloneCleanMap(raw.visited),
      perQSec,
      qTimers: perQSec,
      roughPad,
      scratchpad: roughPad,
      mistakeTags: cloneCleanMap(raw.mistakeTags),
      trapNotes: cloneCleanMap(raw.trapNotes),
      flagged: cloneCleanMap(raw.flagged),
      updatedAtMs,
    };
  }

  function loadAllDrafts() {
    const empty = { version: 2, lastSheetId: "", draftsBySheet: {} };
    if (!hasStorage()) return empty;
    try {
      const raw = localStorage.getItem(ACTIVE_DRAFT_KEY);
      if (!raw) return empty;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || hasOwnForbiddenKey(parsed)) return empty;

      const draftsBySheet = {};
      if (parsed.draftsBySheet && typeof parsed.draftsBySheet === "object" && !Array.isArray(parsed.draftsBySheet) && !hasOwnForbiddenKey(parsed.draftsBySheet)) {
        const keys = Object.keys(parsed.draftsBySheet);
        for (let i = 0; i < keys.length && i < MAX_ACTIVE_DRAFTS + 5; i++) {
          const k = keys[i];
          if (FORBIDDEN_KEYS.has(k)) continue;
          const norm = normalizeDraft(parsed.draftsBySheet[k]);
          if (norm) draftsBySheet[norm.sheetId] = norm;
        }
      } else {
        // Legacy single-draft migration
        const legacy = normalizeDraft(parsed);
        if (legacy) draftsBySheet[legacy.sheetId] = legacy;
      }

      const ids = Object.keys(draftsBySheet);
      let lastSheetId = cleanId(parsed.lastSheetId || parsed.sheetId, "");
      if (!lastSheetId || !draftsBySheet[lastSheetId]) {
        ids.sort((a, b) => (draftsBySheet[b].updatedAtMs || 0) - (draftsBySheet[a].updatedAtMs || 0));
        lastSheetId = ids[0] || "";
      }
      return { version: 2, lastSheetId, draftsBySheet };
    } catch {
      return empty;
    }
  }

  function writeAllDrafts(storeObj) {
    if (!hasStorage()) return;
    const entries = Object.values(storeObj.draftsBySheet || {})
      .filter(Boolean)
      .sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
      .slice(0, MAX_ACTIVE_DRAFTS);

    if (entries.length === 0) {
      try { localStorage.removeItem(ACTIVE_DRAFT_KEY); } catch { /* ignore */ }
      return;
    }

    const bounded = {};
    for (const d of entries) bounded[d.sheetId] = d;
    const lastSheetId = bounded[storeObj.lastSheetId] ? storeObj.lastSheetId : entries[0].sheetId;
    const active = bounded[lastSheetId];

    // Mirror active draft fields at top level alongside draftsBySheet for easy inspection & backward compatibility
    const payload = {
      ...active,
      version: 2,
      lastSheetId,
      draftsBySheet: bounded,
    };
    try {
      localStorage.setItem(ACTIVE_DRAFT_KEY, JSON.stringify(payload));
    } catch {
      // ignore draft quota errors
    }
  }

  function loadActiveDraft(sheetId) {
    const all = loadAllDrafts();
    if (sheetId) {
      return all.draftsBySheet[sheetId] || null;
    }
    return all.lastSheetId ? (all.draftsBySheet[all.lastSheetId] || null) : null;
  }

  function saveActiveDraft(draft) {
    if (!hasStorage() || !draft) return null;
    const norm = normalizeDraft({ ...draft, updatedAtMs: Date.now() });
    if (!norm) return null;
    const all = loadAllDrafts();
    all.draftsBySheet[norm.sheetId] = norm;
    all.lastSheetId = norm.sheetId;
    writeAllDrafts(all);
    return norm;
  }

  function clearActiveDraft(sheetId) {
    if (!hasStorage()) return;
    if (!sheetId) {
      try { localStorage.removeItem(ACTIVE_DRAFT_KEY); } catch { /* ignore */ }
      return;
    }
    const all = loadAllDrafts();
    if (!all.draftsBySheet[sheetId]) return;
    delete all.draftsBySheet[sheetId];
    if (all.lastSheetId === sheetId) {
      all.lastSheetId = "";
    }
    writeAllDrafts(all);
  }

  function todayKey() {
    if (typeof window !== "undefined" && window.GateShared && typeof window.GateShared.toDateKey === "function") {
      return window.GateShared.toDateKey();
    }
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function readJsonSafe(primaryKey, backupKey) {
    if (!hasStorage()) return null;
    for (const k of [primaryKey, backupKey]) {
      try {
        const raw = localStorage.getItem(k);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      } catch {
        // try next
      }
    }
    return null;
  }

  function getSyllabusSubjects() {
    const syl = readJsonSafe(SYLLABUS_KEY, SYLLABUS_BACKUP_KEY);
    if (!syl || !Array.isArray(syl.subjects)) return [];
    return syl.subjects.filter((s) => s && typeof s.id === "string" && !FORBIDDEN_KEYS.has(s.id) && Array.isArray(s.chapters));
  }

  function isTrackerTimerRunning() {
    const tr = readJsonSafe(TRACKER_KEY, TRACKER_BACKUP_KEY);
    return Boolean(tr && tr.timer && tr.timer.running);
  }

  function syncMistakesToSyllabus(items, label, attemptId) {
    // items: [{ subjectId, chapterId, reason, note }]
    if (!hasStorage() || !Array.isArray(items) || items.length === 0) return { linked: 0 };
    const syl = readJsonSafe(SYLLABUS_KEY, SYLLABUS_BACKUP_KEY);
    if (!syl || !Array.isArray(syl.subjects)) return { linked: 0 };
    const linkTag = `pyq:${cleanId(attemptId, "att")}`;
    const tk = todayKey();
    let linked = 0;
    const seenCh = new Set();

    for (const it of items) {
      if (!it || !it.subjectId) continue;
      const sub = syl.subjects.find((s) => s && s.id === it.subjectId);
      if (!sub || !Array.isArray(sub.chapters) || sub.chapters.length === 0) continue;
      let ch = it.chapterId ? sub.chapters.find((c) => c && c.id === it.chapterId) : null;
      if (!ch) ch = sub.chapters[0];
      if (!ch || seenCh.has(ch.id)) continue;
      seenCh.add(ch.id);

      if (!Array.isArray(ch.linkedMockIds)) ch.linkedMockIds = [];
      if (ch.linkedMockIds.includes(linkTag)) continue;

      ch.linkedMockIds.push(linkTag);
      if (ch.linkedMockIds.length > 50) ch.linkedMockIds = ch.linkedMockIds.slice(-50);
      ch.needsReview = true;
      ch.mockMistakeCount = Math.min(99, (Number(ch.mockMistakeCount) || 0) + 1);
      if (!ch.srs || typeof ch.srs !== "object" || Array.isArray(ch.srs)) {
        ch.srs = { box: 0, nextReview: tk, lastReviewed: "", lapses: 1, hardCount: 0 };
      } else {
        ch.srs.box = 0;
        ch.srs.nextReview = tk;
        ch.srs.lapses = Math.min(99, (Number(ch.srs.lapses) || 0) + 1);
      }
      // NEVER uncheck ch.lec, ch.notes, or ch.pyq!
      if (it.note) {
        const prefix = `[PYQ · ${cleanText(label, 40)}]`;
        const cur = typeof ch.note === "string" ? ch.note : "";
        if (!cur.includes(prefix)) {
          ch.note = (cur ? `${cur}\n${prefix} ${cleanText(it.note, 140)}` : `${prefix} ${cleanText(it.note, 140)}`).slice(0, 500);
        }
      }
      linked++;
    }

    if (linked > 0) {
      try {
        const ser = JSON.stringify(syl);
        localStorage.setItem(SYLLABUS_KEY, ser);
        localStorage.setItem(SYLLABUS_BACKUP_KEY, ser);
      } catch {
        return { linked: 0 };
      }
      if (typeof window !== "undefined" && window.GateSync && typeof window.GateSync.push === "function") {
        window.GateSync.push("syllabus", syl);
      }
    }
    return { linked };
  }

  function bookmarkFormulaToSyllabus(subjectId, chapterId, label, content, pyqRef) {
    if (!hasStorage()) return { ok: false, error: "Storage unavailable." };
    const syl = readJsonSafe(SYLLABUS_KEY, SYLLABUS_BACKUP_KEY);
    if (!syl || !Array.isArray(syl.subjects)) return { ok: false, error: "Open Syllabus once to initialize chapters." };
    const sub = syl.subjects.find((s) => s && s.id === subjectId);
    if (!sub || !Array.isArray(sub.chapters) || sub.chapters.length === 0) {
      return { ok: false, error: "Select a valid subject and chapter." };
    }
    const ch = (chapterId && sub.chapters.find((c) => c && c.id === chapterId)) || sub.chapters[0];
    if (!ch) return { ok: false, error: "Chapter not found." };
    if (!Array.isArray(ch.formulaNotes)) ch.formulaNotes = [];
    if (ch.formulaNotes.length >= MAX_FORMULAS_PER_CH) {
      return { ok: false, error: `Chapter already has ${MAX_FORMULAS_PER_CH} formula notes.` };
    }
    const cleanLabel = cleanText(label, 80) || "PYQ Formula";
    const cleanContent = cleanText(content, 400);
    if (!cleanContent) return { ok: false, error: "Formula text cannot be empty." };
    const exists = ch.formulaNotes.some((fn) => fn && fn.label === cleanLabel && fn.content === cleanContent);
    if (exists) return { ok: true, duplicate: true, chapterTitle: ch.title };
    ch.formulaNotes.push({
      id: `fn-pyq-${Date.now()}`,
      label: cleanLabel,
      content: cleanContent,
      pyqRef: cleanText(pyqRef, 40),
      pinned: false,
    });
    try {
      const ser = JSON.stringify(syl);
      localStorage.setItem(SYLLABUS_KEY, ser);
      localStorage.setItem(SYLLABUS_BACKUP_KEY, ser);
    } catch {
      return { ok: false, error: "Storage full." };
    }
    if (typeof window !== "undefined" && window.GateSync && typeof window.GateSync.push === "function") {
      window.GateSync.push("syllabus", syl);
    }
    return { ok: true, duplicate: false, chapterTitle: ch.title };
  }

  function logAttemptToTracker(sheetTitle, subjectId, durationSec, attemptId, mode) {
    const safeDur = Math.min(57600, Math.max(0, Math.round(Number(durationSec) || 0)));
    if (!hasStorage() || safeDur < 30) return { ok: false, reason: "short" };
    const tr = readJsonSafe(TRACKER_KEY, TRACKER_BACKUP_KEY);
    if (!tr || !tr.logs || typeof tr.logs !== "object") return { ok: false, reason: "no_tracker" };
    const tk = todayKey();
    if (!tr.logs[tk] || typeof tr.logs[tk] !== "object") {
      tr.logs[tk] = { manualHours: 0, sessions: [], exempt: false, exemptReason: "", note: "" };
    }
    if (!Array.isArray(tr.logs[tk].sessions)) tr.logs[tk].sessions = [];
    const sessionId = `pyq-${cleanId(attemptId, String(Date.now()))}`;
    if (tr.logs[tk].sessions.some((s) => s && s.id === sessionId)) {
      return { ok: true, duplicate: true };
    }
    const hrs = Math.max(0.01, Math.round((safeDur / 3600) * 100) / 100);
    const subLabel = SUBJECT_LABELS[subjectId] || "Revision & Mock";
    tr.logs[tk].sessions.push({
      id: sessionId,
      hours: hrs,
      subject: subLabel,
      chapter: "",
      intent: cleanText(`PYQ: ${sheetTitle}`, 80),
      note: cleanText(`PYQ Machine (${mode}) — ${Math.round(safeDur / 60)} min`, 180),
      brainDump: "",
      distractions: 0,
      mode: "flow",
      source: mode === "exam" ? "timer" : "manual",
      ts: Date.now(),
      report: {
        phaseTotalsSec: { pyq: safeDur },
      },
    });
    try {
      const ser = JSON.stringify(tr);
      localStorage.setItem(TRACKER_KEY, ser);
      localStorage.setItem(TRACKER_BACKUP_KEY, ser);
    } catch {
      return { ok: false, reason: "quota" };
    }
    if (typeof window !== "undefined" && window.GateSync && typeof window.GateSync.push === "function") {
      window.GateSync.push("tracker", tr);
    }
    return { ok: true, duplicate: false };
  }

  // ---- Dynamic Smart Re-Drill Queue Generators ----
  function getAllActiveQuestions(state) {
    const out = [];
    const seen = new Set();
    for (const sheet of state.sheets || []) {
      if (!sheet || sheet.deleted) continue;
      for (const q of sheet.questions || []) {
        if (!q || seen.has(q.id)) continue;
        seen.add(q.id);
        out.push(q);
      }
    }
    return out;
  }

  function buildRedrillSheet(state, kind) {
    const allQ = getAllActiveQuestions(state);
    const stats = state.questionStats || {};
    let picked = [];
    let title = "Smart Re-Drill";

    if (kind === "wrong") {
      title = "Retry Wrong PYQs";
      picked = allQ.filter((q) => stats[q.id] && !stats[q.id].deleted && stats[q.id].lastStatus === "wrong");
    } else if (kind === "skipped") {
      title = "Skipped Only PYQs";
      picked = allQ.filter((q) => stats[q.id] && !stats[q.id].deleted && stats[q.id].lastStatus === "skipped");
    } else if (kind === "lucky") {
      title = "Lucky Guesses Audit";
      picked = allQ.filter((q) => stats[q.id] && !stats[q.id].deleted && stats[q.id].luckyGuess);
    } else if (kind === "slow") {
      title = "Slow PYQs (>180s)";
      picked = allQ.filter((q) => stats[q.id] && !stats[q.id].deleted && (stats[q.id].lastSec > SLOW_THRESHOLD_SEC || stats[q.id].avgSec > SLOW_THRESHOLD_SEC));
    } else if (kind === "weak10") {
      title = "Weak-Spot 10Q Sprint";
      const scored = allQ
        .map((q) => {
          const st = stats[q.id];
          if (!st || st.deleted) return null;
          let weight = 0;
          if (st.lastStatus === "wrong") weight += st.mistakeTag === "concept" ? 10 : 7;
          if (st.luckyGuess) weight += 6;
          if (st.lastStatus === "skipped") weight += 3;
          if (st.avgSec > SLOW_THRESHOLD_SEC || st.lastSec > SLOW_THRESHOLD_SEC) weight += 2;
          if (st.flagged) weight += 4;
          return weight > 0 ? { q, weight, ts: st.updatedAtMs || 0 } : null;
        })
        .filter(Boolean)
        .sort((a, b) => b.weight - a.weight || a.ts - b.ts);
      picked = scored.slice(0, 10).map((x) => x.q);
    }

    const questions = picked.map((q, i) => ({ ...q, qNum: i + 1, section: q.section || title }));
    const totalMarks = questions.reduce((acc, q) => acc + (Number(q.marks) === 2 ? 2 : 1), 0);
    return {
      id: `redrill-${kind}`,
      contentHash: `redrill-${kind}`,
      title,
      subjectId: questions[0] ? questions[0].subjectId : "general",
      source: "curated",
      targetMin: Math.max(10, Math.round(questions.length * 2.5)),
      totalMarks,
      questions,
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
      deleted: false,
      isVirtual: true,
      redrillKind: kind,
    };
  }

  function computeBankKpis(state) {
    const activeStats = Object.values(state.questionStats || {}).filter((st) => st && !st.deleted && st.attempts > 0);
    const attemptedQ = activeStats.length;
    const correctQ = activeStats.filter((st) => st.lastStatus === "correct").length;
    const wrongQ = activeStats.filter((st) => st.lastStatus === "wrong").length;
    const answeredQ = correctQ + wrongQ;
    const accuracyPct = answeredQ > 0 ? round2((correctQ / answeredQ) * 100) : 0;
    const avgSec = attemptedQ > 0
      ? Math.round(activeStats.reduce((a, st) => a + (st.avgSec || 0), 0) / attemptedQ)
      : 0;
    const activeAttempts = (state.attempts || []).filter((a) => a && !a.deleted);
    const totalRealScore = round2(activeAttempts.reduce((a, x) => a + (Number(x.realScore) || 0), 0));
    const totalMaxScore = round2(activeAttempts.reduce((a, x) => a + (Number(x.maxScore) || 0), 0));
    const totalLucky = activeAttempts.reduce((a, x) => a + (Number(x.luckyGuesses) || 0), 0);

    return {
      attemptedQ,
      correctQ,
      wrongQ,
      accuracyPct,
      avgSec,
      attemptCount: activeAttempts.length,
      totalRealScore,
      totalMaxScore,
      totalLucky,
    };
  }

  function summarizePyqState(raw) {
    const st = sanitizePyqState(raw);
    const activeSheets = st.sheets.filter((s) => !s.deleted);
    const totalQs = activeSheets.reduce((a, s) => a + (s.questions ? s.questions.length : 0), 0);
    const activeStats = Object.values(st.questionStats).filter((x) => x && !x.deleted && x.attempts > 0).length;
    return `${activeSheets.length} sheet${activeSheets.length === 1 ? "" : "s"} · ${totalQs} Qs · ${activeStats} attempted`;
  }

  return {
    STORAGE_KEY,
    BACKUP_KEY,
    ACTIVE_DRAFT_KEY,
    MAX_SHEETS,
    MAX_QUESTIONS_PER_SHEET,
    MAX_SHEET_BYTES,
    SLOW_THRESHOLD_SEC,
    SUBJECT_LABELS,
    isSafeHttpsUrl,
    extractGoPostId,
    makeCanonicalQuestionId,
    hashStringHex,
    sanitizeQuestion,
    sanitizeSheet,
    sanitizePyqState,
    mergePyqStates,
    createDefaultState,
    loadState,
    saveState,
    normalizeDraft,
    loadAllDrafts,
    loadActiveDraft,
    saveActiveDraft,
    clearActiveDraft,
    parseNatNumber,
    scoreQuestion,
    scoreAttempt,
    round2,
    getSyllabusSubjects,
    isTrackerTimerRunning,
    syncMistakesToSyllabus,
    bookmarkFormulaToSyllabus,
    logAttemptToTracker,
    buildRedrillSheet,
    getAllActiveQuestions,
    computeBankKpis,
    summarizePyqState,
    todayKey,
  };
});
