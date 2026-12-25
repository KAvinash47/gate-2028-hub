(() => {
  "use strict";

  const STORAGE_KEY = "gate_2028_daily_tracker_v1";
  const BACKUP_KEY = "gate_2028_daily_tracker_v1_bak";
  const PLANNER_STORAGE_KEY = "gate_2028_planner_state_v1";
  const SYLLABUS_STORAGE_KEY = "gate_2028_syllabus_v1";
  const SYLLABUS_BACKUP_KEY = "gate_2028_syllabus_v1_bak";
  const PROCTOR_ENABLED_KEY = "gate_2028_proctor_enabled_v1";
  const PROCTOR_NOTEBOOK_KEY = "gate_2028_proctor_notebook_v1";
  const PROCTOR_DRAFT_KEY = "gate_2028_proctor_draft_v1";
  const PROCTOR_LAST_LOG_KEY = "gate_2028_proctor_last_log_v1";
  const PROCTOR_LOG_TOMBSTONE_KEY = "gate_2028_proctor_log_tombstone_v1";
  const PROCTOR_DRAFT_TTL_MS = 86400000;
  const PROCTOR_MAX_DRAFT_BYTES = 8192;
  const PROCTOR_MAX_FALLBACK_BYTES = 6144;
  const PROCTOR_MAX_LAST_LOG_BYTES = 65536;
  const PROCTOR_BASE_URL = "http://127.0.0.1:8789";
  const PROCTOR_PROTOCOL_URL = "gateproctor://start";
  const PROCTOR_LAUNCH_COOLDOWN_MS = 20000;
  const PROCTOR_LAUNCH_POLL_DELAYS_MS = [1000, 1500, 2000, 3000];
  const PROCTOR_LNA_HINT_TEXT = "Allow local network access in Chrome address bar so this tab can reach AI Proctor.";
  const PROCTOR_POLL_MS = 3000;
  const PROCTOR_LOG_POLL_MS = 2500;
  const PROCTOR_LOG_MAX_ENTRIES = 250;
  const PROCTOR_OFFLINE_BACKOFF_MS = 10000;
  const DEFAULT_PAGE_TITLE = document.title || "Daily Consistency Tracker — GATE 2028";
  const TIMER_RING_CIRC = 2 * Math.PI * 98;
  const ZEN_RING_CIRC = 2 * Math.PI * 134;
  const MAX_SPLIT_MS = 16 * 3600 * 1000;
  const LONG_RUN_MS = 3 * 3600 * 1000;
  const LONG_RUN_SNOOZE_MS = 60 * 60 * 1000;
  const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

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

  function fmtClockShort(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  function getShortSubjectLabel(subject) {
    if (window.GateShared && typeof window.GateShared.getShortSubjectLabel === "function") {
      return window.GateShared.getShortSubjectLabel(subject);
    }
    const clean = String(subject || "Study").replace(/\s*\(.*\)\s*$/, "").trim();
    return (clean.split(/\s+/)[0] || "Study").slice(0, 12);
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
        maintenanceMode: false,
        savedGoalBackup: null,
        implementationIntention: "",
        amnestyNote: "",
        amnestyHours: 0,
      },
      // Map of YYYY-MM-DD -> { manualHours, sessions: [{ id, hours, subject, chapter, note, brainDump, distractions, mode, source, ts }], exempt, exemptReason, note }
      logs: {},
      freezes: {
        usedDates: [],
      },
      timer: {
        running: false,
        startedAt: null,
        runStartedAt: null,
        proctorSessionId: "",
        accumulatedMs: 0,
        segments: [],
        subject: DEFAULT_SUBJECTS[0],
        chapter: "",
        chapterId: "",
        intent: "",
        mode: "flow",
        distractions: 0,
        breakUntilMs: null,
        breakDurationMs: 0,
        longRunSnoozeUntilMs: null,
      },
    };
  }

  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  function hasSafeKey(k) {
    return typeof k === "string" && !FORBIDDEN_KEYS.has(k);
  }

  const VALID_TIMER_MODES = new Set(["flow", "pomo25", "pomo50"]);
  const MODE_DURATION_MS = { flow: 0, pomo25: 25 * 60 * 1000, pomo50: 50 * 60 * 1000 };

  // Wave 6: Session Analyst & Report Card schema constants
  const VALID_STUDY_PHASES = ["revision", "lecture", "notes", "pyq", "practice", "other"];
  const VALID_STUDY_PHASE_SET = new Set(VALID_STUDY_PHASES);
  const PHASE_SHORT_LABELS = {
    revision: "Rev",
    lecture: "Lec",
    notes: "Notes",
    pyq: "PYQ",
    practice: "Code",
    other: "Study",
  };
  const VALID_REPORT_SOURCES = new Set(["ollama", "rules", "local_fallback"]);
  const VALID_HABIT_TAGS = new Set([
    "revision_first",
    "pyq_applied",
    "active_recall",
    "lecture_heavy",
    "zero_distraction",
    "deep_block",
    "subject_drift",
    "short_session",
  ]);
  const HABIT_LABELS = {
    revision_first: "Started with revision",
    pyq_applied: "PYQ applied",
    active_recall: "Active recall",
    lecture_heavy: "Lecture heavy",
    zero_distraction: "Zero distraction",
    deep_block: "Deep block",
    subject_drift: "Subject drift",
    short_session: "Short session",
  };
  const MAX_FULL_REPORTS = 60;
  const MAX_REPORT_BYTES = 4096;
  const COMPACT_TRACKER_BYTES = 170000;
  const HARD_TRACKER_BYTES = 195000;
  const MAX_PHASE_SEC = 57600;
  const PROCTOR_FINALIZE_TIMEOUT_MS = 15000;
  const CONCEPT_VALID_RE = /^[a-z0-9][a-z0-9 _/-]{0,39}$/;

  function utf8ByteLength(str) {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
        } else {
          bytes += 3;
        }
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }

  const SUBJECT_KEYWORDS = {
    "Computer Networks": ["subnet", "cidr", "ipv4", "ipv6", "tcp", "udp", "osi", "arp", "bgp", "ospf", "routing", "ethernet", "csma", "vlan", "nat", "dhcp", "dns", "http", "sliding window", "stop and wait", "go back n", "selective repeat", "crc", "hamming", "network"],
    "Operating Systems": ["paging", "segmentation", "deadlock", "semaphore", "mutex", "process", "thread", "scheduling", "round robin", "sjf", "banker", "virtual memory", "thrashing", "tlb", "inode", "disk scheduling", "fork", "cpu scheduling", "operating system"],
    "Databases (DBMS)": ["sql", "b+ tree", "b tree", "b-tree", "normalization", "bcnf", "3nf", "2nf", "serializability", "conflict serial", "transaction", "acid", "er diagram", "relational algebra", "functional dependency", "indexing", "dbms", "database"],
    "Data Structures": ["linked list", "binary tree", "bst", "avl", "heap", "stack", "queue", "hashing", "trie", "segment tree", "fenwick", "data structure"],
    "Algorithms": ["dijkstra", "bellman", "kruskal", "prim", "floyd", "dynamic programming", "greedy", "divide and conquer", "quicksort", "mergesort", "heapsort", "knapsack", "np complete", "asymptotic", "recurrence", "master theorem", "algorithm", "clrs"],
    "Theory of Computation": ["dfa", "nfa", "regular expression", "pumping lemma", "cfg", "pda", "turing", "decidability", "undecidable", "rice theorem", "chomsky", "automata", "toc", "myhill"],
    "Compiler Design": ["lexical", "parser", "ll(1)", "lr(0)", "slr", "lalr", "clr", "sdt", "three address", "tac", "dag", "basic block", "liveness", "first follow", "compiler"],
    "COA": ["pipeline", "hazard", "cache", "alu", "ieee 754", "addressing mode", "microprogram", "control unit", "dma", "interrupt", "coa", "instruction set", "risc", "cisc"],
    "Digital Logic": ["karnaugh", "k-map", "boolean", "flip flop", "jk flip", "d flip", "latch", "mux", "multiplexer", "decoder", "encoder", "counter", "register", "adder", "twos complement", "digital logic"],
    "Discrete Mathematics": ["graph theory", "graph coloring", "poset", "hasse", "lattice", "group theory", "monoid", "combinatorics", "pigeonhole", "generating function", "proposition", "predicate", "discrete math", "discrete", "trees & graph"],
    "Engineering Mathematics": ["eigenvalue", "eigenvector", "matrix", "determinant", "rank", "bayes", "poisson", "normal distribution", "probability", "calculus", "taylor", "derivative", "integral", "linear algebra"],
    "C Programming": ["pointer", "malloc", "calloc", "recursion", "struct", "union", "typedef", "static variable", "c programming", "c language"],
    "General Aptitude": ["aptitude", "verbal", "syllogism", "ratio", "permutation", "percentage", "data interpretation", "reasoning"],
  };

  function hasForbiddenKeyDeep(val, depth = 0) {
    if (depth > 12) return true;
    if (!val || typeof val !== "object") return false;
    if (Array.isArray(val)) {
      for (const item of val) {
        if (hasForbiddenKeyDeep(item, depth + 1)) return true;
      }
      return false;
    }
    for (const k of Object.keys(val)) {
      if (FORBIDDEN_KEYS.has(k)) return true;
      if (hasForbiddenKeyDeep(val[k], depth + 1)) return true;
    }
    return false;
  }

  function sanitizeReportPlainText(raw, maxLen) {
    if (typeof raw !== "string") return "";
    return raw
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]*>/g, "")
      .replace(/[<>]/g, "")
      .replace(/javascript\s*:/gi, "")
      .replace(/\bon[a-z]+\s*=/gi, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, maxLen);
  }

  function normalizeConceptSlug(raw) {
    if (typeof raw !== "string") return "";
    const clean = sanitizeReportPlainText(raw, 48)
      .toLowerCase()
      .replace(/[^a-z0-9 _/-]+/g, " ")
      .trim()
      .replace(/\s+/g, "-")
      .replace(/^[-_/]+|[-_/]+$/g, "")
      .replace(/-{2,}/g, "-")
      .slice(0, 40);
    return CONCEPT_VALID_RE.test(clean) ? clean : "";
  }

  function clampPhaseSec(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(MAX_PHASE_SEC, Math.round(n)));
  }

  function compactSessionReport(rep) {
    const phaseTotalsSec = {};
    for (const p of VALID_STUDY_PHASES) {
      phaseTotalsSec[p] = clampPhaseSec(rep.phaseTotalsSec ? rep.phaseTotalsSec[p] : 0);
    }
    const out = {
      v: 1,
      source: VALID_REPORT_SOURCES.has(rep.source) ? rep.source : "rules",
      compact: true,
      activeSec: clampPhaseSec(rep.activeSec),
      pausedSec: clampPhaseSec(rep.pausedSec),
      phaseTotalsSec,
      topics: Array.isArray(rep.topics)
        ? rep.topics.map((t) => sanitizeReportPlainText(t, 48)).filter(Boolean).slice(0, 3)
        : [],
      habitTags: Array.isArray(rep.habitTags)
        ? rep.habitTags.filter((h) => VALID_HABIT_TAGS.has(h)).slice(0, 6)
        : [],
    };
    const detSub = sanitizeReportPlainText(rep.detectedSubject || "", 64);
    if (detSub) {
      out.detectedSubject = detSub;
      const conf = Number(rep.subjectConfidence);
      if (Number.isFinite(conf)) out.subjectConfidence = Math.round(Math.max(0, Math.min(1, conf)) * 100) / 100;
    }
    const splitNote = sanitizeReportPlainText(rep.splitNote || "", 32);
    if (splitNote) out.splitNote = splitNote;
    return out;
  }

  function sanitizeSessionReport(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    if (hasForbiddenKeyDeep(raw)) return undefined;

    const source = VALID_REPORT_SOURCES.has(raw.source) ? raw.source : "rules";
    const isCompact = raw.compact === true;
    const rawTotals = raw.phaseTotalsSec && typeof raw.phaseTotalsSec === "object" && !Array.isArray(raw.phaseTotalsSec)
      ? raw.phaseTotalsSec
      : {};
    const phaseTotalsSec = {};
    let sumTotals = 0;
    for (const p of VALID_STUDY_PHASES) {
      const v = clampPhaseSec(rawTotals[p]);
      phaseTotalsSec[p] = v;
      sumTotals += v;
    }
    let activeSec = (raw.activeSec !== undefined && raw.activeSec !== null)
      ? clampPhaseSec(raw.activeSec)
      : clampPhaseSec(sumTotals);
    if (activeSec > 0 && sumTotals > activeSec) {
      const scale = activeSec / sumTotals;
      for (const p of VALID_STUDY_PHASES) {
        phaseTotalsSec[p] = Math.floor(phaseTotalsSec[p] * scale);
      }
    } else if (activeSec === 0 && sumTotals > 0) {
      activeSec = clampPhaseSec(sumTotals);
      if (sumTotals > activeSec) {
        const scale = activeSec / sumTotals;
        for (const p of VALID_STUDY_PHASES) {
          phaseTotalsSec[p] = Math.floor(phaseTotalsSec[p] * scale);
        }
      }
    }
    const report = {
      v: 1,
      source,
      activeSec,
      pausedSec: clampPhaseSec(raw.pausedSec),
      phaseTotalsSec,
      topics: [],
      habitTags: [],
    };
    if (isCompact) report.compact = true;

    if (!isCompact && Array.isArray(raw.timeline)) {
      const tl = [];
      for (const blk of raw.timeline.slice(0, 12)) {
        if (!blk || typeof blk !== "object" || Array.isArray(blk) || hasForbiddenKeyDeep(blk)) continue;
        const p = VALID_STUDY_PHASE_SET.has(blk.p) ? blk.p : "other";
        const s = clampPhaseSec(blk.s);
        if (s <= 0) continue;
        const item = { p, s };
        const t = sanitizeReportPlainText(blk.t, 40);
        if (t) item.t = t;
        tl.push(item);
      }
      if (tl.length > 0) report.timeline = tl;
    }

    const topicCap = isCompact ? 3 : 8;
    const seenTopics = new Set();
    if (Array.isArray(raw.topics)) {
      for (const t of raw.topics) {
        const clean = sanitizeReportPlainText(t, 48);
        if (!clean || seenTopics.has(clean.toLowerCase())) continue;
        seenTopics.add(clean.toLowerCase());
        report.topics.push(clean);
        if (report.topics.length >= topicCap) break;
      }
    }

    if (!isCompact) {
      const concepts = [];
      const seenC = new Set();
      if (Array.isArray(raw.concepts)) {
        for (const c of raw.concepts) {
          const slug = normalizeConceptSlug(c);
          if (!slug || seenC.has(slug)) continue;
          seenC.add(slug);
          concepts.push(slug);
          if (concepts.length >= 10) break;
        }
      }
      report.concepts = concepts;
    }

    const seenH = new Set();
    if (Array.isArray(raw.habitTags)) {
      for (const h of raw.habitTags) {
        if (typeof h === "string" && VALID_HABIT_TAGS.has(h) && !seenH.has(h)) {
          seenH.add(h);
          report.habitTags.push(h);
          if (report.habitTags.length >= 6) break;
        }
      }
    }

    const detSub = sanitizeReportPlainText(raw.detectedSubject || "", 64);
    if (detSub) {
      report.detectedSubject = detSub;
      const conf = Number(raw.subjectConfidence);
      if (Number.isFinite(conf)) report.subjectConfidence = Math.round(Math.max(0, Math.min(1, conf)) * 100) / 100;
    }

    if (!isCompact) {
      const summary = sanitizeReportPlainText(raw.summary || "", 240);
      if (summary) report.summary = summary;
    }

    const splitNote = sanitizeReportPlainText(raw.splitNote || "", 32);
    if (splitNote) report.splitNote = splitNote;

    const encodedLen = utf8ByteLength(JSON.stringify(report));
    if (encodedLen > MAX_REPORT_BYTES) {
      const comp = compactSessionReport(report);
      return utf8ByteLength(JSON.stringify(comp)) <= MAX_REPORT_BYTES ? comp : undefined;
    }
    return report;
  }

  function compactOldSessionReports(targetState) {
    if (!targetState || !targetState.logs || typeof targetState.logs !== "object") return false;
    const refs = [];
    let fullCount = 0;
    for (const key of Object.keys(targetState.logs)) {
      if (!hasSafeKey(key) || !SAFE_DATE_RE.test(key)) continue;
      const entry = targetState.logs[key];
      if (!entry || !Array.isArray(entry.sessions)) continue;
      for (const s of entry.sessions) {
        if (s && s.report && typeof s.report === "object") {
          if (!s.report.compact) fullCount += 1;
          refs.push({ key, ts: Number(s.ts) || 0, session: s });
        }
      }
    }
    if (refs.length === 0) return false;
    let estBytes = utf8ByteLength(JSON.stringify(targetState));
    if (fullCount <= MAX_FULL_REPORTS && estBytes <= COMPACT_TRACKER_BYTES) return false;

    refs.sort((a, b) => (b.ts - a.ts) || b.key.localeCompare(a.key));
    let changed = false;
    const sizes = new Float64Array(refs.length);
    const sizeOf = (i, rep) => {
      let sz = sizes[i];
      if (sz === 0) {
        sz = utf8ByteLength(JSON.stringify(rep));
        sizes[i] = sz;
      }
      return sz;
    };

    // Tier 1: Oldest -> newest down to MAX_FULL_REPORTS (prune directly if far above HARD_TRACKER_BYTES)
    for (let i = refs.length - 1; i >= MAX_FULL_REPORTS; i--) {
      const rep = refs[i].session.report;
      if (rep && !rep.compact) {
        const oldBytes = sizeOf(i, rep);
        if (estBytes > HARD_TRACKER_BYTES + 16384) {
          delete refs[i].session.report;
          estBytes -= (oldBytes + 10);
          sizes[i] = -1;
          changed = true;
          continue;
        }
        const comp = compactSessionReport(rep);
        const newBytes = utf8ByteLength(JSON.stringify(comp));
        refs[i].session.report = comp;
        estBytes -= (oldBytes - newBytes);
        sizes[i] = newBytes;
        changed = true;
      }
    }

    // Tier 2: Compact remaining full reports from oldest -> newest while > COMPACT_TRACKER_BYTES
    let idx = Math.min(refs.length, MAX_FULL_REPORTS) - 1;
    while (estBytes > COMPACT_TRACKER_BYTES && idx >= 0) {
      const rep = refs[idx].session.report;
      if (rep && !rep.compact) {
        const oldBytes = sizeOf(idx, rep);
        const comp = compactSessionReport(rep);
        const newBytes = utf8ByteLength(JSON.stringify(comp));
        refs[idx].session.report = comp;
        estBytes -= (oldBytes - newBytes);
        sizes[idx] = newBytes;
        changed = true;
      }
      idx -= 1;
    }

    // Tier 3: Prune oldest report blobs (keeping raw hours/subject/chapter intact) when > HARD_TRACKER_BYTES
    let pruneIdx = refs.length - 1;
    while (estBytes > HARD_TRACKER_BYTES && pruneIdx >= 0) {
      const rep = refs[pruneIdx].session.report;
      if (rep) {
        const repBytes = sizeOf(pruneIdx, rep);
        delete refs[pruneIdx].session.report;
        estBytes -= (repBytes + 10); // ,"report":
        sizes[pruneIdx] = -1;
        changed = true;
      }
      pruneIdx -= 1;
    }

    return changed;
  }

  function fmtReportDur(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s < 60) return `${s}s`;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0 && m > 0) return `${h}h ${m}m`;
    if (h > 0) return `${h}h`;
    return `${m}m`;
  }

  function sanitizeTimerSegments(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const seg of raw.slice(-200)) {
      if (!seg || typeof seg !== "object" || Array.isArray(seg)) continue;
      const startMs = Number(seg.startMs);
      const endMs = Number(seg.endMs);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
      if (startMs <= 0 || endMs <= startMs) continue;
      const clampedStart = (endMs - startMs > MAX_SPLIT_MS) ? (endMs - MAX_SPLIT_MS) : startMs;
      out.push({ startMs: Math.round(clampedStart), endMs: Math.round(endMs) });
    }
    return out;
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
          const dist = Number(s.distractions);
          const clean = {
            id: typeof s.id === "string" ? s.id.slice(0, 64) : `s-${Date.now()}`,
            hours: Number.isFinite(hrs) ? Math.max(0, Math.min(24, hrs)) : 0,
            subject: typeof s.subject === "string" ? s.subject.slice(0, 64) : "General / Revision",
            chapter: typeof s.chapter === "string" ? s.chapter.slice(0, 120) : "",
            chapterId: typeof s.chapterId === "string" && !FORBIDDEN_KEYS.has(s.chapterId) && SAFE_ID_RE.test(s.chapterId) ? s.chapterId : "",
            intent: typeof s.intent === "string" ? s.intent.slice(0, 90) : "",
            note: typeof s.note === "string" ? s.note.slice(0, 120) : "",
            brainDump: typeof s.brainDump === "string" ? s.brainDump.slice(0, 400) : "",
            distractions: Number.isFinite(dist) ? Math.max(0, Math.min(999, Math.round(dist))) : 0,
            mode: VALID_TIMER_MODES.has(s.mode) ? s.mode : "flow",
            source: s.source === "timer" ? "timer" : "manual",
            ts: Number.isFinite(Number(s.ts)) ? Number(s.ts) : 0,
          };
          const rep = sanitizeSessionReport(s.report);
          if (rep) clean.report = rep;
          return clean;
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

    const rawBackup = parsed.settings?.savedGoalBackup;
    const savedGoalBackup = rawBackup && typeof rawBackup === "object" && !Array.isArray(rawBackup)
      && Number.isFinite(Number(rawBackup.weekdayGoal)) && Number.isFinite(Number(rawBackup.weekendGoal))
      ? {
          weekdayGoal: Math.max(0.5, Math.min(16, Number(rawBackup.weekdayGoal))),
          weekendGoal: Math.max(0.5, Math.min(16, Number(rawBackup.weekendGoal))),
        }
      : null;

    const rawUsedFreezes = Array.isArray(parsed.freezes?.usedDates) ? parsed.freezes.usedDates : [];
    const usedDates = [...new Set(rawUsedFreezes.filter((d) => typeof d === "string" && SAFE_DATE_RE.test(d)))].slice(-365);

    const rawAmnesty = Number(parsed.settings?.amnestyHours);
    const rawDist = Number(parsed.timer?.distractions);
    const sanitized = {
      settings: {
        weekdayGoal: Number.isFinite(wg) && wg > 0 ? Math.max(0.5, Math.min(16, wg)) : 3.0,
        weekendGoal: Number.isFinite(weg) && weg > 0 ? Math.max(0.5, Math.min(16, weg)) : 4.5,
        startDate: typeof parsed.settings?.startDate === "string" && SAFE_DATE_RE.test(parsed.settings.startDate)
          ? parsed.settings.startDate
          : getTodayKey(),
        maintenanceMode: Boolean(parsed.settings?.maintenanceMode),
        savedGoalBackup,
        implementationIntention: typeof parsed.settings?.implementationIntention === "string"
          ? parsed.settings.implementationIntention.slice(0, 200)
          : "",
        amnestyNote: typeof parsed.settings?.amnestyNote === "string"
          ? parsed.settings.amnestyNote.slice(0, 200)
          : "",
        amnestyHours: Number.isFinite(rawAmnesty) ? Math.max(0, Math.min(5000, rawAmnesty)) : 0,
      },
      logs: cleanLogs,
      freezes: {
        usedDates,
      },
      timer: {
        running: Boolean(parsed.timer?.running),
        startedAt: Number.isFinite(Number(parsed.timer?.startedAt)) && Number(parsed.timer.startedAt) > 0 ? Number(parsed.timer.startedAt) : null,
        runStartedAt: Number.isFinite(Number(parsed.timer?.runStartedAt)) && Number(parsed.timer.runStartedAt) > 0 ? Number(parsed.timer.runStartedAt) : null,
        proctorSessionId: typeof parsed.timer?.proctorSessionId === "string" && !FORBIDDEN_KEYS.has(parsed.timer.proctorSessionId) && SAFE_ID_RE.test(parsed.timer.proctorSessionId) ? parsed.timer.proctorSessionId : "",
        accumulatedMs: Number.isFinite(Number(parsed.timer?.accumulatedMs)) ? Math.max(0, Number(parsed.timer.accumulatedMs)) : 0,
        segments: sanitizeTimerSegments(parsed.timer?.segments),
        subject: typeof parsed.timer?.subject === "string" ? parsed.timer.subject.slice(0, 64) : DEFAULT_SUBJECTS[0],
        chapter: typeof parsed.timer?.chapter === "string" ? parsed.timer.chapter.slice(0, 120) : "",
        chapterId: typeof parsed.timer?.chapterId === "string" && !FORBIDDEN_KEYS.has(parsed.timer.chapterId) && SAFE_ID_RE.test(parsed.timer.chapterId) ? parsed.timer.chapterId : "",
        intent: typeof parsed.timer?.intent === "string" ? parsed.timer.intent.slice(0, 90) : "",
        mode: VALID_TIMER_MODES.has(parsed.timer?.mode) ? parsed.timer.mode : "flow",
        distractions: Number.isFinite(rawDist) ? Math.max(0, Math.min(999, Math.round(rawDist))) : 0,
        breakUntilMs: Number.isFinite(Number(parsed.timer?.breakUntilMs)) && Number(parsed.timer.breakUntilMs) > 0 ? Number(parsed.timer.breakUntilMs) : null,
        breakDurationMs: Number.isFinite(Number(parsed.timer?.breakDurationMs)) ? Math.max(0, Math.min(3600000, Number(parsed.timer.breakDurationMs))) : 0,
        longRunSnoozeUntilMs: Number.isFinite(Number(parsed.timer?.longRunSnoozeUntilMs)) && Number(parsed.timer.longRunSnoozeUntilMs) > 0 ? Number(parsed.timer.longRunSnoozeUntilMs) : null,
      },
    };
    compactOldSessionReports(sanitized);
    return sanitized;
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
  let lastSavedSessionRef = null;
  let isSavingSession = false;
  let sessionPinnedNotes = Object.create(null);
  let pomoCompletedForRun = false;
  let breakDoneBannerVisible = false;
  let focusAudioCtx = null;
  let focusAudioNodes = null;
  let wakeLockSentinel = null;
  let wakeLockActive = false;
  let pipWindow = null;
  let pipEls = null;
  let matchedChaptersCache = [];
  let undoMgr = null;

  // Opt-in Local AI Study Proctor state (OFF by default -> zero network calls!)
  let proctorEnabled = false;
  let proctorNotebookMode = false;
  let proctorOnline = false;
  let proctorLaunching = false;
  let proctorLastLaunchAttemptAt = 0;
  let proctorLnaHint = "";
  let proctorSeq = 0;
  let proctorPollTimer = null;
  let proctorLogSeq = 0;
  let proctorLogBootId = "";
  let proctorLogTimer = null;
  let proctorLogEntries = [];
  let proctorLogSavedAtMs = 0;
  let proctorLastDraftSyncActiveSec = -1;
  let proctorLastDraftSyncState = "";
  let proctorPausedForAbsence = false;
  let proctorLastAllowHint = "";
  let proctorModelLabel = "";
  let proctorStrikes = 0;
  let proctorMaxStrikes = 3;
  let proctorDetectedSubject = null;
  let proctorDismissedSubjects = new Set();
  let lastTimelineSummary = null;
  const pendingReportIds = new Set();
  try {
    proctorEnabled = localStorage.getItem(PROCTOR_ENABLED_KEY) === "1";
    proctorNotebookMode = localStorage.getItem(PROCTOR_NOTEBOOK_KEY) === "1";
  } catch {
    proctorEnabled = false;
    proctorNotebookMode = false;
  }

  const els = {
    nbaHeroCard: document.getElementById("nba-hero-card"),
    trackerBanners: document.getElementById("tracker-banners"),
    btnUndo: document.getElementById("btn-undo"),
    todayHeading: document.getElementById("today-heading"),
    todayGoalLabel: document.getElementById("today-goal-label"),
    focusQualityBadge: document.getElementById("focus-quality-badge"),
    btnPipTimer: document.getElementById("btn-pip-timer"),
    btnZenMode: document.getElementById("btn-zen-mode"),
    btnSkipToday: document.getElementById("btn-skip-today"),
    skipTodayLabel: document.getElementById("skip-today-label"),
    wakelockIndicator: document.getElementById("wakelock-indicator"),
    focusAudioSelect: document.getElementById("focus-audio-select"),
    btnDistraction: document.getElementById("btn-distraction"),
    longRunBanner: document.getElementById("long-run-banner"),
    btnLongrunKeep: document.getElementById("btn-longrun-keep"),
    btnLongrunTrim2: document.getElementById("btn-longrun-trim2"),
    btnLongrunTrim3: document.getElementById("btn-longrun-trim3"),
    breakDoneBanner: document.getElementById("break-done-banner"),
    btnBreakDoneResume: document.getElementById("btn-break-done-resume"),
    btnBreakDoneDismiss: document.getElementById("btn-break-done-dismiss"),
    proctorAlertBanner: document.getElementById("proctor-alert-banner"),
    proctorAlertTitle: document.getElementById("proctor-alert-title"),
    proctorAlertDetail: document.getElementById("proctor-alert-detail"),
    btnProctorAllow: document.getElementById("btn-proctor-allow"),
    btnProctorPause: document.getElementById("btn-proctor-pause"),
    btnProctorDismiss: document.getElementById("btn-proctor-dismiss"),
    proctorSubjectChip: document.getElementById("proctor-subject-chip"),
    proctorSubjectChipText: document.getElementById("proctor-subject-chip-text"),
    btnProctorSubjectApply: document.getElementById("btn-proctor-subject-apply"),
    btnProctorSubjectDismiss: document.getElementById("btn-proctor-subject-dismiss"),
    btnProctorToggle: document.getElementById("btn-proctor-toggle"),
    proctorStatusDot: document.getElementById("proctor-status-dot"),
    proctorStatusLabel: document.getElementById("proctor-status-label"),
    btnProctorNotebook: document.getElementById("btn-proctor-notebook"),
    proctorMeta: document.getElementById("proctor-meta"),
    proctorLogDrawer: document.getElementById("proctor-log-drawer"),
    proctorLogCount: document.getElementById("proctor-log-count"),
    proctorLogHint: document.getElementById("proctor-log-hint"),
    proctorLogBody: document.getElementById("proctor-log-body"),
    btnProctorLogClear: document.getElementById("btn-proctor-log-clear"),
    timerRingWrap: document.getElementById("timer-ring-wrap"),
    timerRingProgress: document.getElementById("timer-ring-progress"),
    timerDisplay: document.getElementById("timer-display"),
    timerStateText: document.getElementById("timer-state-text"),
    timerIntentDisplay: document.getElementById("timer-intent-display"),
    btnTakeBreak: document.getElementById("btn-take-break"),
    btnSkipBreak: document.getElementById("btn-skip-break"),
    earnedBreakNote: document.getElementById("earned-break-note"),
    timerSubject: document.getElementById("timer-subject"),
    timerChapter: document.getElementById("timer-chapter"),
    timerChapterList: document.getElementById("timer-chapter-list"),
    timerIntent: document.getElementById("timer-intent"),
    btnTimerToggle: document.getElementById("btn-timer-toggle"),
    timerToggleText: document.getElementById("timer-toggle-text"),
    timerToggleIcon: document.getElementById("timer-toggle-icon"),
    btnTimerSave: document.getElementById("btn-timer-save"),
    btnTimerDiscard: document.getElementById("btn-timer-discard"),
    brainDumpDrawer: document.getElementById("brain-dump-drawer"),
    brainDumpTitle: document.getElementById("brain-dump-title"),
    brainDumpText: document.getElementById("brain-dump-text"),
    brainDumpPinWrap: document.getElementById("brain-dump-pin-wrap"),
    brainDumpPinSyllabus: document.getElementById("brain-dump-pin-syllabus"),
    brainDumpPinLabel: document.getElementById("brain-dump-pin-label"),
    btnDumpSave: document.getElementById("btn-dump-save"),
    btnDumpSkip: document.getElementById("btn-dump-skip"),
    modalZenTimer: document.getElementById("modal-zen-timer"),
    zenSubjectBadge: document.getElementById("zen-subject-badge"),
    zenWakelockDot: document.getElementById("zen-wakelock-dot"),
    btnZenClose: document.getElementById("btn-zen-close"),
    zenRingWrap: document.getElementById("zen-ring-wrap"),
    zenRingProgress: document.getElementById("zen-ring-progress"),
    zenModeLabel: document.getElementById("zen-mode-label"),
    zenDisplay: document.getElementById("zen-display"),
    zenStateText: document.getElementById("zen-state-text"),
    zenChapterText: document.getElementById("zen-chapter-text"),
    zenIntentText: document.getElementById("zen-intent-text"),
    btnZenToggle: document.getElementById("btn-zen-toggle"),
    btnZenSkipBreak: document.getElementById("btn-zen-skip-break"),
    btnZenTakeBreak: document.getElementById("btn-zen-take-break"),
    btnZenDistraction: document.getElementById("btn-zen-distraction"),
    btnZenSave: document.getElementById("btn-zen-save"),
    zenAudioSelect: document.getElementById("zen-audio-select"),
    implementationIntentionEcho: document.getElementById("implementation-intention-echo"),
    btnWeeklyReview: document.getElementById("btn-weekly-review"),
    btnSnapshotCard: document.getElementById("btn-snapshot-card"),
    freezeBadge: document.getElementById("freeze-badge"),
    btnUseFreeze: document.getElementById("btn-use-freeze"),
    backlogActionsRow: document.getElementById("backlog-actions-row"),
    backlogPayoffNote: document.getElementById("backlog-payoff-note"),
    btnAmnesty: document.getElementById("btn-amnesty"),
    modalWeeklyReview: document.getElementById("modal-weekly-review"),
    reviewKpis: document.getElementById("review-kpis"),
    reviewSubjectBars: document.getElementById("review-subject-bars"),
    reviewIntention: document.getElementById("review-intention"),
    reviewPeakNote: document.getElementById("review-peak-note"),
    btnSaveIntention: document.getElementById("btn-save-intention"),
    modalSnapshot: document.getElementById("modal-snapshot"),
    snapshotCanvas: document.getElementById("snapshot-canvas"),
    btnDownloadSnapshot: document.getElementById("btn-download-snapshot"),
    modalAmnesty: document.getElementById("modal-amnesty"),
    formAmnesty: document.getElementById("form-amnesty"),
    amnestyDesc: document.getElementById("amnesty-desc"),
    amnestyNote: document.getElementById("amnesty-note"),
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
      compactOldSessionReports(state);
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
    els.toast.classList.remove("has-action");
    els.toast.textContent = msg;
    els.toast.hidden = false;
    toastTimer = setTimeout(() => {
      els.toast.hidden = true;
    }, 2800);
  }

  function pushUndo(label) {
    if (undoMgr) undoMgr.push(label);
  }

  function playChime() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      [523.25, 659.25, 783.99].forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.001, ctx.currentTime + i * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + i * 0.14 + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + i * 0.14 + 0.35);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(ctx.currentTime + i * 0.14);
        osc.stop(ctx.currentTime + i * 0.14 + 0.38);
      });
    } catch {
      // Ignore audio errors
    }
  }

  function setFocusAudio(kind) {
    if (focusAudioNodes) {
      try { focusAudioNodes.source.stop(); } catch { /* ignore */ }
      try { focusAudioNodes.gain.disconnect(); } catch { /* ignore */ }
      focusAudioNodes = null;
    }
    if (kind === "off") return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!focusAudioCtx) focusAudioCtx = new AC();
      if (focusAudioCtx.state === "suspended") focusAudioCtx.resume();
      const bufSize = focusAudioCtx.sampleRate * 2;
      const buffer = focusAudioCtx.createBuffer(1, bufSize, focusAudioCtx.sampleRate);
      const data = buffer.getChannelData(0);
      let lastOut = 0;
      for (let i = 0; i < bufSize; i++) {
        const white = Math.random() * 2 - 1;
        if (kind === "brown") {
          data[i] = (lastOut + 0.02 * white) / 1.02;
          lastOut = data[i];
          data[i] *= 2.4;
        } else {
          // Soft rain: gentle pink-ish filtered noise
          data[i] = (lastOut * 0.72 + white * 0.28) * 0.45;
          lastOut = data[i];
        }
      }
      const source = focusAudioCtx.createBufferSource();
      source.buffer = buffer;
      source.loop = true;
      const filter = focusAudioCtx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.value = kind === "brown" ? 320 : 1200;
      const gain = focusAudioCtx.createGain();
      gain.gain.value = kind === "brown" ? 0.24 : 0.16;
      source.connect(filter);
      filter.connect(gain);
      gain.connect(focusAudioCtx.destination);
      source.start();
      focusAudioNodes = { source, gain };
    } catch {
      showToast("Focus audio unavailable in this browser.");
    }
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
    populateChapterDatalist();
  }

  function readSyllabusSafe() {
    if (window.GateShared && typeof window.GateShared.readSyllabusState === "function") {
      return window.GateShared.readSyllabusState();
    }
    try {
      const raw = localStorage.getItem(SYLLABUS_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && Array.isArray(parsed.subjects) ? parsed : null;
    } catch {
      return null;
    }
  }

  function normalizeText(str) {
    if (window.GateShared && typeof window.GateShared.normalizeTitle === "function") {
      return window.GateShared.normalizeTitle(str);
    }
    return String(str || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  }

  function getMatchedSyllabusIds(subjectName) {
    const syl = readSyllabusSafe();
    if (!syl) return [];
    const planner = window.GateShared ? window.GateShared.readPlannerState() : null;
    const norm = normalizeText(subjectName);
    const ids = [];
    if (planner && Array.isArray(planner.subjects) && window.GateShared?.PLANNER_ID_MAP) {
      for (const ps of planner.subjects) {
        if (!ps || typeof ps.name !== "string") continue;
        if (normalizeText(ps.name) === norm) {
          for (const [sylId, pIds] of Object.entries(window.GateShared.PLANNER_ID_MAP)) {
            if (pIds.includes(ps.id) && !ids.includes(sylId)) ids.push(sylId);
          }
        }
      }
    }
    if (ids.length === 0 && window.GateShared?.matchTrackerSubjectToSyllabusId) {
      const sid = window.GateShared.matchTrackerSubjectToSyllabusId(subjectName, syl, planner);
      if (sid) ids.push(sid);
    }
    return ids;
  }

  function populateChapterDatalist() {
    if (!els.timerChapterList) return;
    els.timerChapterList.innerHTML = "";
    matchedChaptersCache = [];
    const syl = readSyllabusSafe();
    if (!syl || !Array.isArray(syl.subjects)) return;
    const subjectName = els.timerSubject?.value || state.timer.subject || "";
    const matchedIds = getMatchedSyllabusIds(subjectName);
    const candidateSubs = matchedIds.length > 0
      ? syl.subjects.filter((s) => s && matchedIds.includes(s.id))
      : syl.subjects;

    const seenTitles = new Set();
    for (const sub of candidateSubs) {
      if (!sub || !Array.isArray(sub.chapters)) continue;
      for (const ch of sub.chapters) {
        if (!ch || typeof ch.title !== "string" || !ch.title.trim()) continue;
        if (FORBIDDEN_KEYS.has(ch.id) || !SAFE_ID_RE.test(ch.id)) continue;
        const cleanTitle = ch.title.trim().slice(0, 120);
        matchedChaptersCache.push({
          subjectId: sub.id,
          subjectName: sub.name || "",
          chapterId: ch.id,
          title: cleanTitle,
        });
        const normT = normalizeText(cleanTitle);
        if (!seenTitles.has(normT)) {
          seenTitles.add(normT);
          const opt = document.createElement("option");
          opt.value = cleanTitle;
          els.timerChapterList.appendChild(opt);
        }
      }
    }
  }

  function resolveMatchedChapter(subjectName, chapterTitle) {
    const clean = String(chapterTitle || "").trim();
    if (!clean) return null;
    const norm = normalizeText(clean);
    if (!norm) return null;
    const exactInCache = matchedChaptersCache.find((c) => normalizeText(c.title) === norm);
    if (exactInCache) return exactInCache;
    // Fallback: search across all syllabus chapters
    const syl = readSyllabusSafe();
    if (!syl || !Array.isArray(syl.subjects)) return null;
    for (const sub of syl.subjects) {
      if (!sub || !Array.isArray(sub.chapters)) continue;
      for (const ch of sub.chapters) {
        if (!ch || typeof ch.title !== "string") continue;
        if (FORBIDDEN_KEYS.has(ch.id) || !SAFE_ID_RE.test(ch.id)) continue;
        if (normalizeText(ch.title) === norm) {
          return {
            subjectId: sub.id,
            subjectName: sub.name || "",
            chapterId: ch.id,
            title: ch.title.trim().slice(0, 120),
          };
        }
      }
    }
    return null;
  }

  function isBreakActive() {
    const until = Number(state.timer.breakUntilMs) || 0;
    return until > Date.now();
  }

  function getBreakRemainingMs() {
    const until = Number(state.timer.breakUntilMs) || 0;
    return Math.max(0, until - Date.now());
  }

  function getSuggestedBreakMins(mode, elapsedMs) {
    if (mode === "pomo25") return 5;
    if (mode === "pomo50") return 10;
    if (elapsedMs >= 60000) return Math.max(1, Math.min(30, Math.round(elapsedMs / 60000 / 5)));
    return 0;
  }

  function updateWakeLockUI() {
    if (els.wakelockIndicator) els.wakelockIndicator.hidden = !wakeLockActive;
    if (els.zenWakelockDot) els.zenWakelockDot.hidden = !wakeLockActive;
  }

  async function acquireWakeLock() {
    if (!state.timer.running || isBreakActive()) return;
    if (document.visibilityState !== "visible") return;
    if (!("wakeLock" in navigator) || !navigator.wakeLock || typeof navigator.wakeLock.request !== "function") return;
    if (wakeLockSentinel) return;
    try {
      const sentinel = await navigator.wakeLock.request("screen");
      if (!state.timer.running || isBreakActive()) {
        sentinel.release().catch(() => {});
        return;
      }
      wakeLockSentinel = sentinel;
      wakeLockActive = true;
      updateWakeLockUI();
      sentinel.addEventListener("release", () => {
        if (wakeLockSentinel === sentinel) {
          wakeLockSentinel = null;
          wakeLockActive = false;
          updateWakeLockUI();
        }
      });
    } catch {
      wakeLockActive = false;
      updateWakeLockUI();
    }
  }

  function releaseWakeLock() {
    if (wakeLockSentinel) {
      const s = wakeLockSentinel;
      wakeLockSentinel = null;
      s.release().catch(() => {});
    }
    wakeLockActive = false;
    updateWakeLockUI();
  }

  function computeFocusQuality() {
    const today = parseDateKey(getTodayKey());
    let hrs7 = 0;
    let dist7 = 0;
    let hrsAll = 0;
    let distAll = 0;
    const minKey7 = toDateKey(addDays(today, -6));

    for (const key of Object.keys(state.logs)) {
      if (!hasSafeKey(key) || !SAFE_DATE_RE.test(key)) continue;
      const entry = state.logs[key];
      if (!entry || !Array.isArray(entry.sessions)) continue;
      for (const s of entry.sessions) {
        if (s.source !== "timer") continue;
        const hrs = Math.max(0, Number(s.hours) || 0);
        const dist = Math.max(0, Number(s.distractions) || 0);
        if (hrs <= 0) continue;
        hrsAll += hrs;
        distAll += dist;
        if (key >= minKey7) {
          hrs7 += hrs;
          dist7 += dist;
        }
      }
    }

    const useHrs = hrs7 >= 0.05 ? hrs7 : hrsAll;
    const useDist = hrs7 >= 0.05 ? dist7 : distAll;
    if (useHrs < 0.05) return null;
    const rate = useDist / useHrs;
    const scope = hrs7 >= 0.05 ? "7d" : "all-time";
    if (rate < 1.0) return { tier: "deep", label: "Deep Focus", rate, scope };
    if (rate < 2.5) return { tier: "steady", label: "Steady", rate, scope };
    return { tier: "scattered", label: "Scattered", rate, scope };
  }

  function closeActiveTimerSegment(endMs = Date.now()) {
    if (!Array.isArray(state.timer.segments)) state.timer.segments = [];
    const sAt = Number(state.timer.startedAt);
    if (!Number.isFinite(sAt) || sAt <= 0) return;
    const safeEnd = Math.max(sAt, Number(endMs) || Date.now());
    if (safeEnd > sAt) {
      const clampedStart = (safeEnd - sAt > MAX_SPLIT_MS) ? (safeEnd - MAX_SPLIT_MS) : sAt;
      state.timer.segments.push({ startMs: Math.round(clampedStart), endMs: Math.round(safeEnd) });
      if (state.timer.segments.length > 200) {
        state.timer.segments = state.timer.segments.slice(-200);
      }
    }
  }

  function trimSegmentsFromTail(segments, subtractMs) {
    let remaining = Math.max(0, Number(subtractMs) || 0);
    const out = segments.map((s) => ({ startMs: s.startMs, endMs: s.endMs }));
    while (remaining > 0 && out.length > 0) {
      const last = out[out.length - 1];
      const dur = last.endMs - last.startMs;
      if (dur <= remaining) {
        remaining -= dur;
        out.pop();
      } else {
        last.endMs -= remaining;
        remaining = 0;
      }
    }
    return out;
  }

  function buildSplitSessionPartsFromSegments(rawSegments, totalMs, baseSession) {
    const clampedTotal = Math.min(Math.max(0, totalMs), MAX_SPLIT_MS);
    const dayMap = new Map();

    for (const seg of rawSegments) {
      let cursor = seg.startMs;
      const segLimitEnd = seg.endMs;
      if (!Number.isFinite(cursor) || !Number.isFinite(segLimitEnd) || segLimitEnd <= cursor) continue;
      let safety = 0;
      while (cursor < segLimitEnd && safety < 7) {
        const curDate = new Date(cursor);
        const dayKey = toDateKey(curDate);
        const nextMidnight = new Date(curDate.getFullYear(), curDate.getMonth(), curDate.getDate() + 1, 0, 0, 0, 0).getTime();
        const pieceEnd = Math.min(segLimitEnd, nextMidnight);
        const overlapMs = Math.max(0, pieceEnd - cursor);
        if (overlapMs > 0) {
          const prev = dayMap.get(dayKey) || { key: dayKey, overlapMs: 0, segEnd: 0 };
          prev.overlapMs += overlapMs;
          prev.segEnd = Math.max(prev.segEnd, Math.min(segLimitEnd, nextMidnight - 1));
          dayMap.set(dayKey, prev);
        }
        cursor = nextMidnight;
        safety++;
      }
    }

    const buckets = [...dayMap.values()].sort((a, b) => a.key.localeCompare(b.key));
    if (buckets.length === 0) {
      const endKey = toDateKey(new Date(baseSession.ts || Date.now()));
      const hrs = Math.max(0.02, Math.round((clampedTotal / 3600000) * 100) / 100);
      return [{ key: endKey, session: { ...baseSession, hours: hrs } }];
    }
    if (buckets.length === 1) {
      const b = buckets[0];
      const hrs = Math.max(0.02, Math.round((clampedTotal / 3600000) * 100) / 100);
      return [{ key: b.key, session: { ...baseSession, hours: hrs, ts: b.segEnd || baseSession.ts } }];
    }

    const sumOverlap = buckets.reduce((a, b) => a + b.overlapMs, 0);
    const totalDist = Math.max(0, Number(baseSession.distractions) || 0);
    let distAssigned = 0;

    return buckets.map((b, i) => {
      const rawMs = sumOverlap > 0 ? Math.min(MAX_SPLIT_MS, (clampedTotal * b.overlapMs) / sumOverlap) : clampedTotal / buckets.length;
      const hrs = Math.max(0.01, Math.round((rawMs / 3600000) * 100) / 100);
      const distShare = i === buckets.length - 1
        ? Math.max(0, totalDist - distAssigned)
        : Math.round((totalDist * b.overlapMs) / Math.max(1, sumOverlap));
      distAssigned += distShare;
      return {
        key: b.key,
        session: {
          ...baseSession,
          id: `${baseSession.id}-${i}`,
          hours: hrs,
          distractions: distShare,
          ts: b.segEnd,
        },
      };
    });
  }

  function startGuidedBreak(mins) {
    const cleanMins = Math.max(1, Math.min(60, Math.round(Number(mins) || 5)));
    if (state.timer.running) {
      const nowMs = Date.now();
      closeActiveTimerSegment(nowMs);
      state.timer.accumulatedMs = getElapsedTimerMs();
      state.timer.startedAt = null;
      state.timer.running = false;
    }
    releaseWakeLock();
    breakDoneBannerVisible = false;
    state.timer.breakDurationMs = cleanMins * 60 * 1000;
    state.timer.breakUntilMs = Date.now() + cleanMins * 60 * 1000;
    saveState();
    renderTimerUI();
    proctorSyncStop("pause");
    showToast(`Break started (${cleanMins}m) — your study time is safely paused.`);
  }

  function skipGuidedBreak(autoResume = false) {
    state.timer.breakUntilMs = null;
    state.timer.breakDurationMs = 0;
    breakDoneBannerVisible = false;
    if (autoResume && !state.timer.running) {
      state.timer.running = true;
      state.timer.startedAt = Date.now();
      if (!state.timer.runStartedAt) state.timer.runStartedAt = Date.now();
      ensureProctorSessionId(false);
      acquireWakeLock();
      proctorSyncStart(true);
    }
    saveState();
    renderTimerUI();
  }

  function toggleStudyTimer(fromProctor = false) {
    if (isBreakActive()) {
      skipGuidedBreak(true);
      return;
    }
    breakDoneBannerVisible = false;
    if (state.timer.running) {
      const nowMs = Date.now();
      closeActiveTimerSegment(nowMs);
      state.timer.accumulatedMs = getElapsedTimerMs();
      state.timer.startedAt = null;
      state.timer.running = false;
      releaseWakeLock();
      if (!fromProctor) {
        proctorPausedForAbsence = false;
        proctorSyncStop("pause");
      }
    } else {
      const isFreshRun = Number(state.timer.accumulatedMs) < 1000;
      state.timer.running = true;
      state.timer.startedAt = Date.now();
      if (!state.timer.runStartedAt || isFreshRun) {
        state.timer.runStartedAt = state.timer.startedAt;
      }
      ensureProctorSessionId(isFreshRun);
      state.timer.subject = els.timerSubject.value;
      acquireWakeLock();
      if (!fromProctor) {
        proctorPausedForAbsence = false;
        proctorSyncStart(true);
      }
    }
    saveState();
    renderTimerUI();
  }

  function saveCurrentSession(opts = {}) {
    if (isSavingSession) return false;
    isSavingSession = true;
    try {
      const rawMs = getElapsedTimerMs();
      const rawSub = Math.max(0, Number(opts.subtractMs) || 0);
      const subtractMs = Math.max(0, Math.min(rawMs, rawSub));
      const ms = Math.max(0, rawMs - subtractMs);
      if (ms < 1000) {
        if (rawSub > 0 && rawMs >= 1000) {
          pushUndo("Auto-pause distracted session");
          state.timer.running = false;
          state.timer.startedAt = null;
          state.timer.runStartedAt = null;
          state.timer.proctorSessionId = "";
          state.timer.accumulatedMs = 0;
          state.timer.segments = [];
          state.timer.distractions = 0;
          state.timer.breakUntilMs = null;
          state.timer.breakDurationMs = 0;
          state.timer.longRunSnoozeUntilMs = null;
          clearProctorDraft();
          pomoCompletedForRun = false;
          breakDoneBannerVisible = false;
          releaseWakeLock();
          if (els.modalZenTimer && els.modalZenTimer.open) els.modalZenTimer.close();
          saveState();
          render();
          const clampedSec = Math.round(subtractMs / 1000);
          undoMgr.showUndoToast(`Auto-paused (3/3) — clamped ${clampedSec}s distracted time (session reset).`);
          return true;
        }
        return false;
      }
      pushUndo(opts.fromProctor ? "Proctor auto-save session" : "Save timer session");
      const nowMs = Date.now();
      const totalMs = Math.min(ms, MAX_SPLIT_MS);
      const chapterText = (els.timerChapter?.value || state.timer.chapter || "").trim().slice(0, 120);
      const intentText = (els.timerIntent?.value || state.timer.intent || "").trim().slice(0, 90);
      const matchedCh = resolveMatchedChapter(state.timer.subject || els.timerSubject.value, chapterText);

      // Build strictly from actual active study segments (ZERO smearing across overnight pauses!)
      let activeSegments = sanitizeTimerSegments(state.timer.segments);
      if (state.timer.running && Number.isFinite(state.timer.startedAt) && state.timer.startedAt > 0 && state.timer.startedAt < nowMs) {
        const openStart = (nowMs - state.timer.startedAt > MAX_SPLIT_MS) ? (nowMs - MAX_SPLIT_MS) : state.timer.startedAt;
        activeSegments.push({ startMs: Math.round(openStart), endMs: Math.round(nowMs) });
      }
      if (activeSegments.length === 0) {
        // Legacy fallback: single contiguous window anchored at nowMs (never stale runStartedAt)
        const fallbackDur = Math.min(Math.max(1000, rawMs), MAX_SPLIT_MS);
        activeSegments = [{ startMs: Math.round(nowMs - fallbackDur), endMs: Math.round(nowMs) }];
      }
      if (subtractMs > 0) {
        activeSegments = trimSegmentsFromTail(activeSegments, subtractMs);
      }
      // Enforce total cap of MAX_SPLIT_MS from the tail if sum exceeds 16h
      const segSum = activeSegments.reduce((acc, s) => acc + Math.max(0, s.endMs - s.startMs), 0);
      if (segSum > MAX_SPLIT_MS) {
        activeSegments = trimSegmentsFromTail(activeSegments.map((s) => s), 0);
        // Keep the most recent MAX_SPLIT_MS across segments
        let keep = MAX_SPLIT_MS;
        const kept = [];
        for (let i = activeSegments.length - 1; i >= 0 && keep > 0; i--) {
          const s = activeSegments[i];
          const dur = Math.max(0, s.endMs - s.startMs);
          if (dur <= keep) {
            kept.push({ startMs: s.startMs, endMs: s.endMs });
            keep -= dur;
          } else {
            kept.push({ startMs: s.endMs - keep, endMs: s.endMs });
            keep = 0;
          }
        }
        activeSegments = kept.reverse();
      }

      const baseSession = {
        id: `s-${nowMs}`,
        hours: 0,
        subject: state.timer.subject || els.timerSubject.value,
        chapter: chapterText,
        chapterId: matchedCh ? matchedCh.chapterId : "",
        intent: intentText,
        note: state.timer.mode === "flow" ? "Flowtime" : state.timer.mode === "pomo50" ? "Pomodoro 50/10" : "Pomodoro 25/5",
        brainDump: "",
        distractions: state.timer.distractions || 0,
        mode: state.timer.mode || "flow",
        source: "timer",
        ts: nowMs,
      };

      const parts = buildSplitSessionPartsFromSegments(activeSegments, totalMs, baseSession);
      parts.forEach((p) => {
        ensureDay(p.key).sessions.push(p.session);
      });
      const lastPart = parts[parts.length - 1];
      lastSavedSessionRef = {
        key: lastPart.key,
        id: lastPart.session.id,
        allIds: parts.map((p) => p.session.id),
        subjectId: matchedCh ? matchedCh.subjectId : "",
        chapterId: matchedCh ? matchedCh.chapterId : "",
        chapterTitle: matchedCh ? matchedCh.title : "",
      };

      const capturedProctorSessionId = getCurrentProctorSessionId();
      state.timer.running = false;
      state.timer.startedAt = null;
      state.timer.runStartedAt = null;
      state.timer.proctorSessionId = "";
      state.timer.accumulatedMs = 0;
      state.timer.segments = [];
      state.timer.distractions = 0;
      state.timer.breakUntilMs = null;
      state.timer.breakDurationMs = 0;
      state.timer.longRunSnoozeUntilMs = null;
      pomoCompletedForRun = false;
      breakDoneBannerVisible = false;
      releaseWakeLock();
      if (els.modalZenTimer && els.modalZenTimer.open) {
        els.modalZenTimer.close();
      }
      saveState();
      render();

      if (els.brainDumpDrawer && els.brainDumpText) {
        els.brainDumpTitle.textContent = `30s Brain Dump — ${baseSession.chapter || baseSession.subject}`;
        els.brainDumpText.value = "";
        if (els.brainDumpPinWrap && els.brainDumpPinSyllabus && els.brainDumpPinLabel) {
          if (matchedCh) {
            els.brainDumpPinWrap.hidden = false;
            els.brainDumpPinSyllabus.checked = true;
            els.brainDumpPinLabel.textContent = `Also pin takeaway to Syllabus Formula/Notes (${matchedCh.title})`;
          } else {
            els.brainDumpPinWrap.hidden = true;
            els.brainDumpPinSyllabus.checked = false;
          }
        }
        els.brainDumpDrawer.hidden = false;
        els.brainDumpText.focus();
      }

      if (parts.length > 1) {
        const summary = parts.map((p) => `${fmtShortDate(p.key)} (${fmtHrs(p.session.hours)})`).join(" & ");
        undoMgr.showUndoToast(`Split across ${summary}`);
      } else if (opts.fromProctor && subtractMs > 0) {
        undoMgr.showUndoToast(`Auto-saved ${fmtHrs(lastPart.session.hours)} (−${Math.round(subtractMs / 1000)}s distracted)`);
      } else {
        undoMgr.showUndoToast(`Saved ${fmtHrs(lastPart.session.hours)} to today!`);
      }
      // Capture & clear subject chip state after save
      const savedTimelineSnap = lastTimelineSummary ? { ...lastTimelineSummary } : null;
      const offlineDraftSnap = loadProctorDraft(capturedProctorSessionId);
      const shouldFinalize = proctorEnabled && proctorOnline;
      proctorDetectedSubject = null;
      proctorDismissedSubjects = new Set();
      lastTimelineSummary = null;
      proctorLastDraftSyncActiveSec = -1;
      proctorLastDraftSyncState = "";
      renderProctorSubjectChip();

      const savedRefObj = {
        key: lastPart.key,
        id: lastPart.session.id,
        parts: parts.map((p) => ({ key: p.key, id: p.session.id })),
        timelineSummary: savedTimelineSnap,
        offlineDraft: offlineDraftSnap,
      };
      const reportPayload = {
        sessionId: lastPart.session.id,
        proctorSessionId: capturedProctorSessionId,
        loggedSubject: baseSession.subject,
        chapter: baseSession.chapter,
        chapterId: baseSession.chapterId,
        elapsedSec: Math.round(rawMs / 1000),
        subtractSec: Math.round(subtractMs / 1000),
        distractions: baseSession.distractions || 0,
        stopEngine: true,
        unloadModel: true,
      };

      if (shouldFinalize) {
        proctorFinalizeAndStop(savedRefObj, reportPayload);
      } else {
        // 0ms deterministic offline Report Card when daemon exited during pause (keeps last_log!)
        const offlineReport = buildReportFromDraft(offlineDraftSnap, reportPayload, savedTimelineSnap);
        if (offlineReport) {
          patchReportOntoSavedParts(savedRefObj, offlineReport);
        }
        clearProctorDraft();
        if (!opts.fromProctor) {
          proctorPausedForAbsence = false;
          if (proctorOnline) proctorSyncStop("final");
        }
        updateProctorLogHint();
      }
      return true;
    } finally {
      isSavingSession = false;
    }
  }

  function removePinnedNotesForIds(removedIds) {
    if (!removedIds || removedIds.length === 0) return;
    const toRemove = [];
    for (const sid of removedIds) {
      if (sessionPinnedNotes[sid]) {
        toRemove.push(sessionPinnedNotes[sid]);
        delete sessionPinnedNotes[sid];
      }
    }
    if (toRemove.length === 0) return;
    try {
      const raw = localStorage.getItem(SYLLABUS_STORAGE_KEY);
      if (!raw) return;
      const syl = JSON.parse(raw);
      if (!syl || !Array.isArray(syl.subjects)) return;
      let changed = false;
      for (const item of toRemove) {
        const sub = syl.subjects.find((s) => s && s.id === item.subjectId);
        const ch = sub && Array.isArray(sub.chapters) ? sub.chapters.find((c) => c && c.id === item.chapterId) : null;
        if (!ch || !Array.isArray(ch.formulaNotes)) continue;
        const before = ch.formulaNotes.length;
        ch.formulaNotes = ch.formulaNotes.filter((n) => n && n.id !== item.noteId);
        if (ch.formulaNotes.length !== before) changed = true;
      }
      if (changed) {
        const serialized = JSON.stringify(syl);
        localStorage.setItem(SYLLABUS_STORAGE_KEY, serialized);
        localStorage.setItem(SYLLABUS_BACKUP_KEY, serialized);
        if (window.GateSync && typeof window.GateSync.push === "function") {
          window.GateSync.push("syllabus", syl);
        }
      }
    } catch {
      // ignore storage errors
    }
  }

  function pinTakeawayToSyllabus(ref, text) {
    if (!ref || !ref.subjectId || !ref.chapterId || !text) return false;
    if (FORBIDDEN_KEYS.has(ref.subjectId) || FORBIDDEN_KEYS.has(ref.chapterId)) return false;
    try {
      const raw = localStorage.getItem(SYLLABUS_STORAGE_KEY);
      if (!raw) return false;
      const syl = JSON.parse(raw);
      if (!syl || !Array.isArray(syl.subjects)) return false;
      const sub = syl.subjects.find((s) => s && s.id === ref.subjectId);
      if (!sub || !Array.isArray(sub.chapters)) return false;
      const ch = sub.chapters.find((c) => c && c.id === ref.chapterId);
      if (!ch) return false;
      if (!Array.isArray(ch.formulaNotes)) ch.formulaNotes = [];
      if (ch.formulaNotes.length >= 30) return false;
      const noteId = `fn-bd-${Date.now().toString(36)}`;
      const cleanNote = {
        id: noteId,
        label: `Recall · ${fmtShortDate(ref.key)}`.slice(0, 80),
        content: String(text).trim().slice(0, 400),
        pyqRef: "",
        pinned: true,
      };
      if (!cleanNote.content) return false;
      ch.formulaNotes.push(cleanNote);
      const serialized = JSON.stringify(syl);
      localStorage.setItem(SYLLABUS_STORAGE_KEY, serialized);
      localStorage.setItem(SYLLABUS_BACKUP_KEY, serialized);
      if (ref.id) {
        sessionPinnedNotes[ref.id] = { subjectId: ref.subjectId, chapterId: ref.chapterId, noteId };
      }
      if (window.GateSync && typeof window.GateSync.push === "function") {
        window.GateSync.push("syllabus", syl);
      }
      return true;
    } catch {
      return false;
    }
  }

  function logDistraction() {
    if (!state.timer.running || isBreakActive()) return;
    state.timer.distractions = Math.min(999, (state.timer.distractions || 0) + 1);
    saveState();
    renderTimerUI();
    showToast(`Distraction logged (+1 · ${state.timer.distractions})`);
  }

  function syncPipWindow() {
    if (!pipWindow || pipWindow.closed || !pipEls) return;
    const onBreak = isBreakActive();
    const elapsed = getElapsedTimerMs();
    const mode = state.timer.mode || "flow";
    const targetMs = MODE_DURATION_MS[mode] || 0;
    const displayMs = onBreak ? getBreakRemainingMs() : (targetMs > 0 ? Math.max(0, targetMs - elapsed) : elapsed);
    const shortSub = getShortSubjectLabel(state.timer.subject);

    pipEls.root.classList.toggle("is-running", state.timer.running && !onBreak);
    pipEls.root.classList.toggle("is-break", onBreak);
    pipEls.clock.textContent = fmtClockShort(displayMs);
    pipEls.subject.textContent = onBreak ? `Break · ${shortSub}` : shortSub;
    const intent = (state.timer.intent || "").trim();
    pipEls.intent.textContent = intent || (state.timer.chapter || (state.timer.running ? "Deep focus" : "Paused"));
    pipEls.toggleBtn.textContent = onBreak ? "Study" : (state.timer.running ? "Pause" : "Resume");
    pipEls.distBtn.disabled = !state.timer.running || onBreak;
    pipEls.distBtn.textContent = `+1 (${state.timer.distractions || 0})`;
    pipEls.saveBtn.disabled = elapsed < 1000;
  }

  async function openOrTogglePip() {
    if (pipWindow && !pipWindow.closed) {
      pipWindow.close();
      pipWindow = null;
      pipEls = null;
      return;
    }
    if (!("documentPictureInPicture" in window) || !window.documentPictureInPicture?.requestWindow) return;
    try {
      const win = await window.documentPictureInPicture.requestWindow({ width: 280, height: 150 });
      pipWindow = win;
      const isDark = document.documentElement.dataset.theme === "dark";
      const style = win.document.createElement("style");
      style.textContent = `
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
          font-family: Inter, system-ui, -apple-system, sans-serif;
          background: ${isDark ? "#121210" : "#f6f4ef"};
          color: ${isDark ? "#f2efe9" : "#161614"};
          height: 100vh;
          display: flex;
          align-items: stretch;
          padding: 10px;
        }
        .pip-card {
          flex: 1;
          background: ${isDark ? "#1b1a17" : "#ffffff"};
          border: 1px solid ${isDark ? "#2d2b26" : "#e2ddd2"};
          border-radius: 10px;
          padding: 10px 12px;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          gap: 6px;
        }
        .pip-top { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
        .pip-clock {
          font-size: 1.75rem;
          font-weight: 800;
          letter-spacing: -0.03em;
          font-variant-numeric: tabular-nums;
        }
        .pip-card.is-running .pip-clock { color: ${isDark ? "#6dd097" : "#1a663d"}; }
        .pip-card.is-break .pip-clock { color: ${isDark ? "#66c9bc" : "#0d6257"}; }
        .pip-sub {
          font-size: 0.72rem;
          font-weight: 700;
          color: ${isDark ? "#bbb6ac" : "#53504a"};
          white-space: nowrap;
        }
        .pip-intent {
          font-size: 0.73rem;
          color: ${isDark ? "#9d978c" : "#66625a"};
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .pip-actions { display: grid; grid-template-columns: 1.2fr 0.9fr 0.9fr; gap: 6px; }
        button {
          height: 28px;
          border-radius: 6px;
          border: 1px solid ${isDark ? "#46423a" : "#c8c1b4"};
          background: ${isDark ? "#25231f" : "#efece4"};
          color: ${isDark ? "#f2efe9" : "#161614"};
          font-size: 0.72rem;
          font-weight: 700;
          cursor: pointer;
          font-variant-numeric: tabular-nums;
        }
        button.primary {
          background: ${isDark ? "#d95a3d" : "#c84b31"};
          border-color: transparent;
          color: ${isDark ? "#121210" : "#ffffff"};
        }
        button:disabled { opacity: 0.4; cursor: not-allowed; }
      `;
      win.document.head.appendChild(style);
      win.document.title = "GATE 2028 Mini Timer";

      const root = win.document.createElement("div");
      root.className = "pip-card";
      const top = win.document.createElement("div");
      top.className = "pip-top";
      const clock = win.document.createElement("span");
      clock.className = "pip-clock";
      const subject = win.document.createElement("span");
      subject.className = "pip-sub";
      top.append(clock, subject);

      const intent = win.document.createElement("div");
      intent.className = "pip-intent";

      const actions = win.document.createElement("div");
      actions.className = "pip-actions";
      const toggleBtn = win.document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "primary";
      toggleBtn.addEventListener("click", () => toggleStudyTimer());

      const distBtn = win.document.createElement("button");
      distBtn.type = "button";
      distBtn.addEventListener("click", () => logDistraction());

      const saveBtn = win.document.createElement("button");
      saveBtn.type = "button";
      saveBtn.textContent = "Save";
      saveBtn.addEventListener("click", () => saveCurrentSession());

      actions.append(toggleBtn, distBtn, saveBtn);
      root.append(top, intent, actions);
      win.document.body.innerHTML = "";
      win.document.body.appendChild(root);

      pipEls = { root, clock, subject, intent, toggleBtn, distBtn, saveBtn };
      win.addEventListener("pagehide", () => {
        pipWindow = null;
        pipEls = null;
      });
      syncPipWindow();
    } catch {
      pipWindow = null;
      pipEls = null;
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
    let totalGoalHitDays = 0;
    const freezeSet = new Set(state.freezes?.usedDates || []);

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
      const isFrozen = freezeSet.has(key);
      const isToday = key === todayKey;

      if (isExempt || isFrozen) {
        if (isExempt) exemptDays++;
        // Exempt/tour or freeze-protected days protect streak without adding backlog
        dayStatusList.push({ key, goal, studied, isExempt, isFrozen, isToday, met: true });
        continue;
      }

      const met = studied >= goal - 1e-6;
      if (met) {
        runningStreak++;
        totalGoalHitDays++;
        bestStreak = Math.max(bestStreak, runningStreak);
        surplusPaid += studied - goal;
      } else if (!isToday) {
        runningStreak = 0;
        grossMissed += goal - studied;
      }
      dayStatusList.push({ key, goal, studied, isExempt, isFrozen, isToday, met });
    }

    // Current streak: walk backwards from today (if today isn't done yet, don't break yesterday's live streak)
    for (let i = dayStatusList.length - 1; i >= 0; i--) {
      const row = dayStatusList[i];
      if (row.isExempt || row.isFrozen) continue;
      if (row.met) currentStreak++;
      else if (row.isToday) continue;
      else break;
    }

    const earnedFreezes = Math.floor(totalGoalHitDays / 7);
    const usedFreezeCount = (state.freezes?.usedDates || []).length;
    const availableFreezes = Math.max(0, Math.min(3, earnedFreezes - usedFreezeCount));

    const yesterdayKey = toDateKey(addDays(today, -1));
    const yesterdayRow = dayStatusList.find((r) => r.key === yesterdayKey);
    const missedYesterday = Boolean(yesterdayRow && !yesterdayRow.met && !yesterdayRow.isExempt && !yesterdayRow.isFrozen);

    const amnestyHours = Math.max(0, Number(state.settings?.amnestyHours) || 0);
    const adjustedMissed = Math.max(0, grossMissed - amnestyHours);
    const netBacklog = Math.max(0, adjustedMissed - surplusPaid);
    const excessBank = Math.max(0, surplusPaid - adjustedMissed);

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
      yesterdayKey,
      missedYesterday,
      availableFreezes,
      earnedFreezes,
      totalGoalHitDays,
      netBacklog,
      grossMissed,
      adjustedMissed,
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

  function renderNextBestActionAndBanners(m) {
    if (els.nbaHeroCard && window.GateShared) {
      const nba = window.GateShared.computeNextBestAction();
      const readiness = window.GateShared.computeReadinessScore();
      if (!nba) {
        els.nbaHeroCard.hidden = true;
      } else {
        els.nbaHeroCard.hidden = false;
        els.nbaHeroCard.innerHTML = `
          <div class="nba-main">
            <span class="nba-kicker">Today's Next Best Action${nba.monthLabel ? ` · ${escapeHtml(nba.monthLabel)}` : ""}</span>
            <div class="nba-title">${escapeHtml(nba.trackerSubject)}: ${escapeHtml(nba.chapterTitle)}</div>
            <div class="nba-meta">Next step: <strong>${escapeHtml(nba.step)}</strong> (~${nba.estMin}m) · Readiness ${readiness.score}% weighted</div>
          </div>
          <div class="nba-actions">
            <span class="readiness-pill" title="Weighted by marks × completion × freshness">Readiness <strong>${readiness.score}%</strong></span>
            <button id="btn-nba-load" type="button" class="btn btn-primary">Start Session</button>
          </div>
        `;
        const loadBtn = document.getElementById("btn-nba-load");
        if (loadBtn) {
          loadBtn.addEventListener("click", () => {
            applySessionPreset(nba.trackerSubject, nba.chapterTitle, "pomo50", true);
          });
        }
      }
    }

    if (els.trackerBanners) {
      els.trackerBanners.innerHTML = "";
      const examPhase = window.GateShared ? window.GateShared.detectExamPhase() : null;
      if (examPhase || state.settings.maintenanceMode) {
        const b = document.createElement("div");
        b.className = "soft-banner is-exam";
        if (state.settings.maintenanceMode) {
          b.innerHTML = `<span><strong>Maintenance Mode active (1.0h/day)</strong>${examPhase ? ` for ${escapeHtml(examPhase.label)} ${escapeHtml(examPhase.tag)}` : ""}. Protect your streak during exams!</span>
            <div class="soft-banner-actions"><button type="button" id="btn-exit-maint" class="btn btn-secondary btn-sm">Restore normal goal</button></div>`;
          b.querySelector("#btn-exit-maint").addEventListener("click", () => {
            pushUndo("Exit Maintenance Mode");
            const bak = state.settings.savedGoalBackup || { weekdayGoal: 3.0, weekendGoal: 4.5 };
            state.settings.weekdayGoal = bak.weekdayGoal;
            state.settings.weekendGoal = bak.weekendGoal;
            state.settings.maintenanceMode = false;
            state.settings.savedGoalBackup = null;
            saveState();
            render();
            showToast("Restored normal daily goals.");
          });
        } else {
          b.innerHTML = `<span><strong>Exam phase detected (${escapeHtml(examPhase.label)} · ${escapeHtml(examPhase.tag)}).</strong> Switch to low-friction Maintenance Mode (1.0h/day)?</span>
            <div class="soft-banner-actions"><button type="button" id="btn-enter-maint" class="btn btn-primary btn-sm">Switch to 1.0h/day</button></div>`;
          b.querySelector("#btn-enter-maint").addEventListener("click", () => {
            pushUndo("Enable Maintenance Mode");
            state.settings.savedGoalBackup = {
              weekdayGoal: state.settings.weekdayGoal,
              weekendGoal: state.settings.weekendGoal,
            };
            state.settings.weekdayGoal = 1.0;
            state.settings.weekendGoal = 1.0;
            state.settings.maintenanceMode = true;
            saveState();
            render();
            showToast("Maintenance Mode enabled (1.0h/day).");
          });
        }
        els.trackerBanners.appendChild(b);
      }

      if (m.missedYesterday && !state.logs[m.todayKey]?.exempt) {
        const b = document.createElement("div");
        b.className = "soft-banner is-calm";
        b.innerHTML = `<span><strong>Never Miss Twice:</strong> Missed once — normal. Hit just 30m today to keep the habit alive.</span>
          <div class="soft-banner-actions">
            ${m.availableFreezes > 0 ? `<button type="button" id="btn-banner-freeze" class="btn btn-secondary btn-sm">Use Freeze (${m.availableFreezes})</button>` : ""}
          </div>`;
        const bf = b.querySelector("#btn-banner-freeze");
        if (bf) bf.addEventListener("click", () => useFreezeOnYesterday(m));
        els.trackerBanners.appendChild(b);
      }
    }

    if (els.implementationIntentionEcho) {
      els.implementationIntentionEcho.textContent = state.settings.implementationIntention
        ? `Plan: "${state.settings.implementationIntention}"`
        : "Set a weekly trigger plan inside Weekly review.";
    }
  }

  function applySessionPreset(subjectName, chapterTitle, mode, autoStart = false) {
    if (subjectName) {
      if (![...els.timerSubject.options].some((o) => o.value === subjectName)) {
        const opt = document.createElement("option");
        opt.value = subjectName;
        opt.textContent = subjectName;
        els.timerSubject.appendChild(opt);
      }
      els.timerSubject.value = subjectName;
      state.timer.subject = subjectName;
    }
    if (chapterTitle && els.timerChapter) {
      els.timerChapter.value = chapterTitle;
      state.timer.chapter = chapterTitle;
    }
    populateChapterDatalist();
    const matched = resolveMatchedChapter(subjectName || state.timer.subject, chapterTitle || state.timer.chapter);
    state.timer.chapterId = matched ? matched.chapterId : "";
    if (VALID_TIMER_MODES.has(mode) && !state.timer.running) {
      state.timer.mode = mode;
      pomoCompletedForRun = false;
    }
    if (autoStart && !state.timer.running) {
      state.timer.breakUntilMs = null;
      state.timer.breakDurationMs = 0;
      state.timer.running = true;
      state.timer.startedAt = Date.now();
      state.timer.runStartedAt = state.timer.startedAt;
      ensureProctorSessionId(Number(state.timer.accumulatedMs) < 1000);
      acquireWakeLock();
      els.timerSubject.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    saveState();
    renderTimerUI();
    if (autoStart) showToast(`Started ${state.timer.mode === "pomo50" ? "50/10" : state.timer.mode === "pomo25" ? "25/5" : "Flowtime"}: ${subjectName}`);
  }

  function useFreezeOnYesterday(m) {
    if (!m.missedYesterday || m.availableFreezes <= 0) return;
    pushUndo("Use Freeze token");
    if (!state.freezes) state.freezes = { usedDates: [] };
    if (!state.freezes.usedDates.includes(m.yesterdayKey)) {
      state.freezes.usedDates.push(m.yesterdayKey);
    }
    saveState();
    render();
    undoMgr.showUndoToast(`Streak freeze applied to ${fmtShortDate(m.yesterdayKey)}.`);
  }

  function updateDocumentTitle(onBreak, displayMs, elapsed) {
    const shortSub = getShortSubjectLabel(state.timer.subject);
    if (onBreak) {
      document.title = `Break ${fmtClockShort(displayMs)} · GATE 2028`;
    } else if (state.timer.running) {
      document.title = `${fmtClockShort(displayMs)} · ${shortSub} — Tracker`;
    } else if (elapsed >= 1000) {
      document.title = `Paused ${fmtClockShort(displayMs)} · ${shortSub} — Tracker`;
    } else {
      document.title = DEFAULT_PAGE_TITLE;
    }
  }

  function updateClockDisplay() {
    const now = Date.now();
    const hadBreak = Number(state.timer.breakUntilMs) > 0;
    const onBreak = hadBreak && Number(state.timer.breakUntilMs) > now;

    // Detect break completion
    if (hadBreak && !onBreak) {
      state.timer.breakUntilMs = null;
      state.timer.breakDurationMs = 0;
      breakDoneBannerVisible = true;
      saveState();
      playChime();
      showToast("Break done — ready for the next block!");
      if ("Notification" in window && Notification.permission === "granted") {
        try {
          new Notification("GATE 2028 Break Complete", { body: "Break done — ready for the next study block!" });
        } catch { /* ignore */ }
      }
      renderTimerUI();
      return;
    }

    const elapsed = getElapsedTimerMs();
    const mode = state.timer.mode || "flow";
    const targetMs = MODE_DURATION_MS[mode] || 0;
    let displayMs = elapsed;
    let progress = 0;
    let isShortFormat = false;

    if (onBreak) {
      const rem = getBreakRemainingMs();
      const dur = Math.max(1000, Number(state.timer.breakDurationMs) || 300000);
      displayMs = rem;
      isShortFormat = rem < 3600000;
      progress = Math.max(0, Math.min(1, rem / dur));
      els.timerDisplay.textContent = isShortFormat ? fmtClockShort(rem) : fmtClock(rem);
    } else if (targetMs > 0) {
      const rem = Math.max(0, targetMs - elapsed);
      displayMs = rem;
      isShortFormat = rem < 3600000;
      progress = Math.max(0, Math.min(1, elapsed / targetMs));
      els.timerDisplay.textContent = isShortFormat ? fmtClockShort(rem) : fmtClock(rem);
      if (state.timer.running && elapsed >= targetMs && !pomoCompletedForRun) {
        pomoCompletedForRun = true;
        playChime();
        showToast(`${mode === "pomo25" ? "25m" : "50m"} block complete! Take a ${mode === "pomo25" ? "5m" : "10m"} break.`);
        if ("Notification" in window && Notification.permission === "granted") {
          try {
            new Notification("GATE 2028 Focus Block Complete", { body: `${state.timer.subject}: time for your break!` });
          } catch { /* ignore */ }
        }
      }
    } else {
      const todayKey = getTodayKey();
      const todayGoalMs = Math.max(0.5, getGoalForDate(todayKey)) * 3600000;
      const todayStudiedMs = getStudiedForDate(todayKey) * 3600000;
      progress = Math.max(0, Math.min(1, (todayStudiedMs + elapsed) / todayGoalMs));
      els.timerDisplay.textContent = fmtClock(elapsed);
    }

    els.timerDisplay.classList.toggle("is-short", isShortFormat);
    if (els.timerRingProgress) {
      els.timerRingProgress.style.strokeDashoffset = String((TIMER_RING_CIRC * (1 - progress)).toFixed(2));
    }
    if (els.zenDisplay) {
      els.zenDisplay.textContent = els.timerDisplay.textContent;
      els.zenDisplay.classList.toggle("is-short", isShortFormat);
    }
    if (els.zenRingProgress) {
      els.zenRingProgress.style.strokeDashoffset = String((ZEN_RING_CIRC * (1 - progress)).toFixed(2));
    }

    // Long-run "Forgot to pause?" guard
    if (els.longRunBanner) {
      const snoozeUntil = Number(state.timer.longRunSnoozeUntilMs) || 0;
      const shouldWarn = state.timer.running && !onBreak && elapsed >= LONG_RUN_MS && now >= snoozeUntil;
      els.longRunBanner.hidden = !shouldWarn;
    }

    // Break done banner
    if (els.breakDoneBanner) {
      els.breakDoneBanner.hidden = onBreak || !breakDoneBannerVisible;
    }

    // Earned / guided break button
    const breakMins = getSuggestedBreakMins(mode, elapsed);
    if (els.btnTakeBreak && els.btnSkipBreak) {
      if (onBreak) {
        els.btnTakeBreak.hidden = true;
        els.btnSkipBreak.hidden = false;
      } else {
        els.btnSkipBreak.hidden = true;
        const showBreakBtn = mode === "flow" ? elapsed >= 60000 : (elapsed >= 1000 || pomoCompletedForRun);
        els.btnTakeBreak.hidden = !showBreakBtn || breakMins <= 0;
        if (breakMins > 0) {
          els.btnTakeBreak.textContent = `Take ${breakMins}m break`;
          els.btnTakeBreak.dataset.mins = String(breakMins);
        }
      }
    }
    if (els.earnedBreakNote) {
      els.earnedBreakNote.hidden = true;
    }

    // Zen break button sync
    if (els.btnZenTakeBreak && els.btnZenSkipBreak) {
      if (onBreak) {
        els.btnZenSkipBreak.hidden = false;
        els.btnZenTakeBreak.hidden = true;
      } else {
        els.btnZenSkipBreak.hidden = true;
        const showZenBreak = breakMins > 0 && (mode === "flow" ? elapsed >= 60000 : (elapsed >= 1000 || pomoCompletedForRun));
        els.btnZenTakeBreak.hidden = !showZenBreak;
        if (breakMins > 0) {
          els.btnZenTakeBreak.textContent = `Take ${breakMins}m break`;
          els.btnZenTakeBreak.dataset.mins = String(breakMins);
        }
      }
    }

    updateDocumentTitle(onBreak, displayMs, elapsed);
    syncPipWindow();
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
      : `Daily goal: ${fmtHrs(todayGoal)} (${parseDateKey(todayKey).getDay() === 0 || parseDateKey(todayKey).getDay() === 6 ? "weekend" : "weekday"})${state.settings.maintenanceMode ? " · Maintenance" : ""}`;

    // Focus Quality Badge
    if (els.focusQualityBadge) {
      const fq = computeFocusQuality();
      if (!fq) {
        els.focusQualityBadge.hidden = true;
      } else {
        els.focusQualityBadge.hidden = false;
        els.focusQualityBadge.className = `focus-quality-badge is-${fq.tier}`;
        els.focusQualityBadge.textContent = `${fq.label} · ${fq.rate.toFixed(1)}/hr`;
        els.focusQualityBadge.title = `Focus quality (${fq.scope}): ${fq.rate.toFixed(1)} distractions per study hour`;
      }
    }

    els.btnSkipToday.classList.toggle("is-active", isExempt);
    els.skipTodayLabel.textContent = isExempt ? "Undo Off / Tour today" : "Can't study today (Off / Tour)";

    const mode = state.timer.mode || "flow";
    document.querySelectorAll(".mode-tab").forEach((t) => {
      const active = t.dataset.mode === mode;
      t.classList.toggle("is-active", active);
      t.setAttribute("aria-selected", active ? "true" : "false");
    });

    if (els.timerChapter && els.timerChapter !== document.activeElement) {
      els.timerChapter.value = state.timer.chapter || "";
    }
    if (els.timerIntent && els.timerIntent !== document.activeElement) {
      els.timerIntent.value = state.timer.intent || "";
    }

    const onBreak = isBreakActive();
    if (els.btnDistraction) {
      els.btnDistraction.hidden = !state.timer.running || onBreak;
      els.btnDistraction.textContent = `Distraction (+1) · ${state.timer.distractions || 0}`;
    }

    const elapsed = getElapsedTimerMs();
    const intentText = (state.timer.intent || "").trim();
    if (els.timerIntentDisplay) {
      const showIntent = Boolean(intentText) && (state.timer.running || elapsed > 0 || onBreak);
      els.timerIntentDisplay.hidden = !showIntent;
      els.timerIntentDisplay.textContent = showIntent ? intentText : "";
    }

    els.timerDisplay.classList.toggle("is-running", state.timer.running && !onBreak);
    els.timerDisplay.classList.toggle("is-break", onBreak);
    if (els.timerRingWrap) {
      els.timerRingWrap.classList.toggle("is-running", state.timer.running && !onBreak);
      els.timerRingWrap.classList.toggle("is-break", onBreak);
    }

    els.btnTimerToggle.classList.toggle("is-running", state.timer.running && !onBreak);
    els.timerToggleText.textContent = onBreak
      ? "Resume study"
      : state.timer.running
        ? "Pause timer"
        : elapsed > 0
          ? "Resume timer"
          : "Start timer";
    els.timerToggleIcon.innerHTML = (state.timer.running && !onBreak)
      ? '<rect x="6" y="5" width="4" height="14" rx="1"></rect><rect x="14" y="5" width="4" height="14" rx="1"></rect>'
      : '<polygon points="6 4 20 12 6 20 6 4"></polygon>';
    els.timerStateText.textContent = onBreak
      ? "Break time"
      : state.timer.running
        ? `Recording ${getShortSubjectLabel(state.timer.subject)}`
        : elapsed > 0
          ? "Paused"
          : mode === "pomo50" ? "50/10 ready" : mode === "pomo25" ? "25/5 ready" : "Flowtime ready";

    els.btnTimerSave.disabled = elapsed < 1000;
    els.btnTimerDiscard.disabled = elapsed < 1000 && !onBreak;

    // Zen modal sync
    if (els.zenSubjectBadge) els.zenSubjectBadge.textContent = state.timer.subject || els.timerSubject.value || "Study";
    if (els.zenModeLabel) els.zenModeLabel.textContent = onBreak ? "Guided Break" : (mode === "pomo50" ? "50/10 Pomodoro" : mode === "pomo25" ? "25/5 Pomodoro" : "Flowtime");
    if (els.zenDisplay) {
      els.zenDisplay.classList.toggle("is-running", state.timer.running && !onBreak);
      els.zenDisplay.classList.toggle("is-break", onBreak);
    }
    if (els.zenRingWrap) {
      els.zenRingWrap.classList.toggle("is-running", state.timer.running && !onBreak);
      els.zenRingWrap.classList.toggle("is-break", onBreak);
    }
    if (els.zenStateText) {
      els.zenStateText.textContent = onBreak
        ? "Step away, hydrate & rest your eyes"
        : state.timer.running
          ? "In deep focus"
          : elapsed > 0
            ? "Paused"
            : "Ready to focus";
    }
    if (els.zenChapterText) {
      const ch = (state.timer.chapter || "").trim();
      els.zenChapterText.hidden = !ch;
      els.zenChapterText.textContent = ch;
    }
    if (els.zenIntentText) {
      els.zenIntentText.hidden = !intentText;
      els.zenIntentText.textContent = intentText;
    }
    if (els.btnZenToggle) {
      els.btnZenToggle.hidden = onBreak;
      els.btnZenToggle.classList.toggle("is-running", state.timer.running);
      els.btnZenToggle.textContent = state.timer.running ? "Pause timer" : elapsed > 0 ? "Resume timer" : "Start timer";
    }
    if (els.btnZenDistraction) {
      els.btnZenDistraction.hidden = !state.timer.running || onBreak;
      els.btnZenDistraction.textContent = `Distraction (+1) · ${state.timer.distractions || 0}`;
    }
    if (els.btnZenSave) {
      els.btnZenSave.disabled = elapsed < 1000;
    }
    if (els.zenAudioSelect && els.focusAudioSelect && els.zenAudioSelect.value !== els.focusAudioSelect.value) {
      els.zenAudioSelect.value = els.focusAudioSelect.value;
    }

    updateClockDisplay();
    updateWakeLockUI();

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
    if (els.freezeBadge) {
      els.freezeBadge.textContent = `${m.availableFreezes}/3 freezes`;
    }
    if (els.btnUseFreeze) {
      els.btnUseFreeze.hidden = !(m.missedYesterday && m.availableFreezes > 0);
      els.btnUseFreeze.dataset.yesterday = m.yesterdayKey;
    }

    els.kpiBacklog.textContent = fmtHrsShort(m.netBacklog);
    els.kpiBacklog.classList.toggle("is-warn", m.netBacklog > 0.05);
    els.kpiBacklog.classList.toggle("is-good", m.netBacklog <= 0.05);
    if (m.netBacklog > 0.05) {
      els.kpiBacklogNote.textContent = `${fmtHrs(m.surplusPaid)} repaid by extra study`;
      if (els.backlogActionsRow && els.backlogPayoffNote) {
        const payoffDays = Math.ceil(m.netBacklog / 0.5);
        els.backlogPayoffNote.textContent = `Pay off with +30 min/day for ${payoffDays}d`;
        els.backlogActionsRow.hidden = false;
      }
    } else if (m.excessBank > 0.05) {
      els.kpiBacklogNote.textContent = `Clear! +${fmtHrs(m.excessBank)} surplus buffer`;
      if (els.backlogActionsRow) els.backlogActionsRow.hidden = true;
    } else {
      els.kpiBacklogNote.textContent = state.settings.amnestyNote
        ? `Reset: ${state.settings.amnestyNote}`
        : "All caught up — zero backlog";
      if (els.backlogActionsRow) els.backlogActionsRow.hidden = true;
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
        btn.setAttribute("role", "gridcell");
        btn.className = `heat-cell ${getHeatLevel(studied, goal, isExempt)}${isFuture ? " is-out" : ""}${key === m.todayKey ? " is-today" : ""}${inWindow && !isFuture ? " is-in-window" : ""}`;
        if (!inWindow && !isFuture && activeRange !== "6m") {
          btn.style.opacity = "0.55";
        }
        btn.setAttribute("aria-label", `${fmtLongDate(key)}: ${isExempt ? "Off / Tour" : `${fmtHrs(studied)} of ${fmtHrs(goal)}`}`);

        if (!isFuture) {
          const showTip = (target) => {
            const rect = target.getBoundingClientRect();
            const isFrozen = (state.freezes?.usedDates || []).includes(key);
            const statusText = isFrozen
              ? "Streak Freeze used"
              : isExempt
                ? `Off / Tour (${escapeHtml(entry.exemptReason || "Exempt")})`
                : studied >= goal
                  ? `Goal met (+${fmtHrs(studied - goal)})`
                  : `${fmtHrs(goal - studied)} below goal`;
            els.heatTooltip.innerHTML = `<strong>${escapeHtml(fmtLongDate(key))}</strong><br>${isExempt || isFrozen ? statusText : `${fmtHrs(studied)} / ${fmtHrs(goal)} · ${statusText}`}`;
            els.heatTooltip.style.left = `${rect.left + rect.width / 2}px`;
            els.heatTooltip.style.top = `${rect.top}px`;
            els.heatTooltip.hidden = false;
          };
          const hideTip = () => { els.heatTooltip.hidden = true; };
          btn.addEventListener("mouseenter", (e) => showTip(e.target));
          btn.addEventListener("focus", (e) => showTip(e.target));
          btn.addEventListener("mouseleave", hideTip);
          btn.addEventListener("blur", hideTip);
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

  function buildSessionReportCard(sess, isPending) {
    if (isPending && !sess.report) {
      const wrap = document.createElement("div");
      wrap.className = "session-report-card";
      const note = document.createElement("div");
      note.className = "report-pending";
      note.textContent = "Analyzing session...";
      wrap.appendChild(note);
      return wrap;
    }
    const rep = sess.report;
    if (!rep || typeof rep !== "object") return null;

    const card = document.createElement("div");
    card.className = "session-report-card";

    // Header badges row (strictly createElement + textContent)
    const badges = document.createElement("div");
    badges.className = "report-badges";

    const habits = Array.isArray(rep.habitTags) ? rep.habitTags : [];
    for (const tag of habits) {
      if (!VALID_HABIT_TAGS.has(tag)) continue;
      const pill = document.createElement("span");
      pill.className = "report-badge";
      if (tag === "revision_first" || tag === "zero_distraction" || tag === "deep_block") {
        pill.classList.add("is-habit-good");
      } else if (tag === "pyq_applied" || tag === "active_recall") {
        pill.classList.add("is-habit-pyq");
      } else if (tag === "subject_drift" || tag === "lecture_heavy") {
        pill.classList.add("is-habit-warn");
      }
      pill.textContent = HABIT_LABELS[tag] || tag;
      badges.appendChild(pill);
    }

    if (rep.detectedSubject) {
      const det = document.createElement("span");
      det.className = "report-badge is-habit-warn";
      det.textContent = `Looks like ${sanitizeReportPlainText(rep.detectedSubject, 36)}`;
      badges.appendChild(det);
    }

    if (rep.splitNote) {
      const sn = document.createElement("span");
      sn.className = "report-badge";
      sn.textContent = sanitizeReportPlainText(rep.splitNote, 32);
      badges.appendChild(sn);
    }

    const srcPill = document.createElement("span");
    srcPill.className = "report-badge is-source";
    srcPill.textContent = rep.source === "ollama"
      ? "AI Summary"
      : rep.source === "local_fallback"
        ? "Quick Summary"
        : "Rule Summary";
    badges.appendChild(srcPill);
    card.appendChild(badges);

    // Stacked phase bar + legend
    const totals = rep.phaseTotalsSec && typeof rep.phaseTotalsSec === "object" ? rep.phaseTotalsSec : {};
    const phaseSum = VALID_STUDY_PHASES.reduce((acc, p) => acc + Math.max(0, Number(totals[p]) || 0), 0);
    if (phaseSum > 0) {
      const bar = document.createElement("div");
      bar.className = "report-bar";
      bar.setAttribute("role", "img");
      const legendParts = [];
      const legend = document.createElement("div");
      legend.className = "report-legend";

      for (const p of VALID_STUDY_PHASES) {
        const sec = Math.max(0, Number(totals[p]) || 0);
        if (sec <= 0) continue;
        const pct = Math.max(1, Math.round((sec / phaseSum) * 100));
        const label = PHASE_SHORT_LABELS[p] || p;
        legendParts.push(`${label} ${fmtReportDur(sec)} (${pct}%)`);

        const seg = document.createElement("div");
        seg.className = `report-bar-seg is-${p}`;
        seg.style.flexGrow = String(sec);
        seg.title = `${label}: ${fmtReportDur(sec)} (${pct}%)`;
        bar.appendChild(seg);

        const item = document.createElement("span");
        item.className = "report-legend-item";
        const dot = document.createElement("span");
        dot.className = `report-legend-dot is-${p}`;
        const txt = document.createElement("span");
        txt.textContent = `${label} ${fmtReportDur(sec)} (${pct}%)`;
        item.append(dot, txt);
        legend.appendChild(item);
      }
      bar.setAttribute("aria-label", legendParts.join(", "));
      card.append(bar, legend);
    }

    // Cleaned topics chips
    if (Array.isArray(rep.topics) && rep.topics.length > 0) {
      const topicsRow = document.createElement("div");
      topicsRow.className = "report-topics";
      for (const t of rep.topics.slice(0, 8)) {
        const clean = sanitizeReportPlainText(t, 48);
        if (!clean) continue;
        const chip = document.createElement("span");
        chip.className = "report-topic-chip";
        chip.textContent = clean;
        topicsRow.appendChild(chip);
      }
      if (topicsRow.childNodes.length > 0) card.appendChild(topicsRow);
    }

    // 2-line factual summary (omitted when compacted)
    if (rep.summary && !rep.compact) {
      const sum = document.createElement("p");
      sum.className = "report-summary";
      sum.textContent = sanitizeReportPlainText(rep.summary, 240);
      card.appendChild(sum);
    }

    // Partial-coverage hint if Proctor started mid-session
    const sessSec = Math.round((Number(sess.hours) || 0) * 3600);
    const activeSec = Math.max(0, Number(rep.activeSec) || 0);
    const pausedSec = Math.max(0, Number(rep.pausedSec) || 0);
    const metaNotes = [];
    if (sessSec >= 300 && activeSec > 0 && activeSec < sessSec * 0.85) {
      metaNotes.push(`Analyzed ${fmtReportDur(activeSec)} of ${fmtReportDur(sessSec)}`);
    }
    if (pausedSec >= 60) {
      metaNotes.push(`${fmtReportDur(pausedSec)} paused excluded`);
    }
    if (metaNotes.length > 0) {
      const meta = document.createElement("span");
      meta.className = "report-meta-note";
      meta.textContent = metaNotes.join(" · ");
      card.appendChild(meta);
    }

    return card;
  }

  function renderDayModalSessions(key) {
    const entry = state.logs[key] || { sessions: [] };
    const sessions = entry.sessions || [];
    els.daySessionsWrap.hidden = sessions.length === 0;
    els.daySessionsList.textContent = "";
    sessions.forEach((sess, idx) => {
      const div = document.createElement("div");
      div.className = "session-item";

      const top = document.createElement("div");
      top.className = "session-item-top";

      const main = document.createElement("div");
      main.className = "session-item-main";

      const head = document.createElement("span");
      const subStrong = document.createElement("strong");
      subStrong.textContent = String(sess.subject || "General");
      head.appendChild(subStrong);

      const extras = [
        sess.chapter ? String(sess.chapter) : "",
        sess.note ? String(sess.note) : "",
        sess.distractions ? `${sess.distractions} dist` : "",
      ].filter(Boolean).join(" · ");
      head.appendChild(document.createTextNode(` — ${fmtHrs(sess.hours)}${extras ? ` · ${extras}` : ""}`));
      main.appendChild(head);

      if (sess.brainDump) {
        const dump = document.createElement("div");
        dump.className = "session-item-dump";
        dump.textContent = `Recall: ${String(sess.brainDump)}`;
        main.appendChild(dump);
      }

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "icon-btn";
      rmBtn.setAttribute("aria-label", "Remove session");
      const NS = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(NS, "svg");
      svg.setAttribute("width", "14");
      svg.setAttribute("height", "14");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", "2");
      svg.setAttribute("stroke-linecap", "round");
      const l1 = document.createElementNS(NS, "line");
      l1.setAttribute("x1", "18"); l1.setAttribute("y1", "6"); l1.setAttribute("x2", "6"); l1.setAttribute("y2", "18");
      const l2 = document.createElementNS(NS, "line");
      l2.setAttribute("x1", "6"); l2.setAttribute("y1", "6"); l2.setAttribute("x2", "18"); l2.setAttribute("y2", "18");
      svg.append(l1, l2);
      rmBtn.appendChild(svg);
      rmBtn.addEventListener("click", () => {
        pushUndo("Delete session");
        ensureDay(key).sessions.splice(idx, 1);
        saveState();
        openDayModal(key);
        render();
        undoMgr.showUndoToast("Session removed.");
      });

      top.append(main, rmBtn);
      div.appendChild(top);

      const reportCard = buildSessionReportCard(sess, pendingReportIds.has(sess.id));
      if (reportCard) div.appendChild(reportCard);

      els.daySessionsList.appendChild(div);
    });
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

    renderDayModalSessions(key);

    els.modalDay.showModal();
  }

  function openWeeklyReview() {
    const today = parseDateKey(getTodayKey());
    let totalHrs = 0;
    let totalGoal = 0;
    let distractions = 0;
    const subMap = {};
    const hourBuckets = new Array(24).fill(0);

    for (let i = 6; i >= 0; i--) {
      const k = toDateKey(addDays(today, -i));
      const e = state.logs[k];
      if (!e?.exempt && k >= state.settings.startDate) totalGoal += getGoalForDate(k);
      if (e) {
        totalHrs += getStudiedForDate(k);
        (e.sessions || []).forEach((s) => {
          const hrs = Number(s.hours) || 0;
          const name = s.subject || "General / Revision";
          subMap[name] = (subMap[name] || 0) + hrs;
          distractions += Number(s.distractions) || 0;
          if (Number(s.ts) > 0) {
            const h = new Date(Number(s.ts)).getHours();
            hourBuckets[h] += hrs;
          }
        });
      }
    }

    const peakVal = Math.max(...hourBuckets);
    const peakHourIdx = peakVal > 0 ? hourBuckets.indexOf(peakVal) : -1;
    const peakLabel = peakHourIdx >= 0
      ? new Date(2026, 0, 1, peakHourIdx).toLocaleTimeString("en-IN", { hour: "numeric", hour12: true })
      : "—";

    const pct = totalGoal > 0 ? Math.round((totalHrs / totalGoal) * 100) : 0;
    els.reviewKpis.innerHTML = `
      <div class="review-kpi"><div class="review-kpi-label">7-day focus</div><div class="review-kpi-val">${fmtHrs(totalHrs)} <span style="font-size:0.76rem;color:var(--ink-secondary);font-weight:600;">/ ${fmtHrs(totalGoal)} (${pct}%)</span></div></div>
      <div class="review-kpi"><div class="review-kpi-label">Peak hour</div><div class="review-kpi-val">${escapeHtml(peakLabel)}</div></div>
      <div class="review-kpi"><div class="review-kpi-label">Distractions</div><div class="review-kpi-val">${distractions}</div></div>
    `;

    const entries = Object.entries(subMap).sort((a, b) => b[1] - a[1]);
    const maxSub = entries.length > 0 ? Math.max(...entries.map((x) => x[1])) : 1;
    els.reviewSubjectBars.innerHTML = entries.length === 0
      ? `<p class="panel-subtitle">No sessions logged in the last 7 days yet.</p>`
      : entries.map(([name, hrs]) => `
          <div class="review-bar-row">
            <span class="review-bar-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
            <div class="review-bar-track"><div class="review-bar-fill" style="width:${Math.max(4, Math.round((hrs / maxSub) * 100))}%"></div></div>
            <span class="review-bar-hrs">${fmtHrs(hrs)}</span>
          </div>
        `).join("");

    els.reviewIntention.value = state.settings.implementationIntention || "";
    els.reviewPeakNote.textContent = peakHourIdx >= 0 ? `Most productive around ${peakLabel}` : "Log timed sessions to discover your peak hour.";
    els.modalWeeklyReview.showModal();
  }

  function renderSnapshotCard() {
    const m = computeMetrics();
    const isDark = document.documentElement.dataset.theme === "dark";
    const readiness = window.GateShared ? window.GateShared.computeReadinessScore() : { score: 0, completedPct: 0 };
    const monthPrefix = getTodayKey().slice(0, 7);
    const monthRow = m.monthsList.find((x) => x.key === monthPrefix);
    const monthHrs = monthRow ? monthRow.studied : 0;
    const examDate = new Date("2028-02-06T09:30:00+05:30");
    const daysLeft = Math.max(0, Math.ceil((examDate.getTime() - Date.now()) / 86400000));

    const canvas = els.snapshotCanvas;
    const ctx = canvas.getContext("2d");
    const W = canvas.width;
    const H = canvas.height;

    const bg = isDark ? "#121210" : "#f6f4ef";
    const card = isDark ? "#1b1a17" : "#ffffff";
    const ink = isDark ? "#f2efe9" : "#161614";
    const muted = isDark ? "#9d978c" : "#66625a";
    const line = isDark ? "#2d2b26" : "#e2ddd2";
    const accent = isDark ? "#d95a3d" : "#c84b31";

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    ctx.fillStyle = card;
    ctx.strokeStyle = line;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(42, 42, W - 84, H - 84, 24);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = accent;
    ctx.font = "700 20px Inter, system-ui, sans-serif";
    ctx.fillText("GATE 2028 HUB · PROGRESS SNAPSHOT", 88, 108);

    ctx.fillStyle = ink;
    ctx.font = "800 44px 'Plus Jakarta Sans', Inter, system-ui, sans-serif";
    ctx.fillText(`${daysLeft} days to GATE 2028`, 88, 168);

    const stats = [
      { label: "CURRENT STREAK", val: `${m.currentStreak}d`, sub: `Best ${m.bestStreak}d` },
      { label: "THIS MONTH", val: `${fmtHrs(monthHrs)}`, sub: `${fmtHrs(m.lifetimeHours)} total` },
      { label: "SYLLABUS", val: `${readiness.completedPct}%`, sub: `Readiness ${readiness.score}%` },
    ];
    stats.forEach((st, i) => {
      const x = 88 + i * 270;
      ctx.fillStyle = bg;
      ctx.beginPath();
      ctx.roundRect(x, 224, 242, 168, 16);
      ctx.fill();
      ctx.fillStyle = muted;
      ctx.font = "700 15px Inter, system-ui, sans-serif";
      ctx.fillText(st.label, x + 22, 266);
      ctx.fillStyle = ink;
      ctx.font = "800 52px 'Plus Jakarta Sans', Inter, system-ui, sans-serif";
      ctx.fillText(st.val, x + 22, 332);
      ctx.fillStyle = muted;
      ctx.font = "500 16px Inter, system-ui, sans-serif";
      ctx.fillText(st.sub, x + 22, 366);
    });

    ctx.fillStyle = muted;
    ctx.font = "500 16px Inter, system-ui, sans-serif";
    ctx.fillText(`Snapshot date: ${fmtLongDate(m.todayKey)}`, 88, 456);
    ctx.fillStyle = accent;
    ctx.font = "600 16px Inter, system-ui, sans-serif";
    ctx.fillText("gate-2028-hub.vercel.app", W - 295, 456);
    els.modalSnapshot.showModal();
  }

  function renderRoiCard() {
    const barsEl = document.getElementById("roi-bars-list");
    const statusPill = document.getElementById("roi-status-pill");
    const starterHint = document.getElementById("roi-starter-hint");
    const footNote = document.getElementById("roi-foot-note");
    const projDateVal = document.getElementById("proj-date-value");
    const projStatusBadge = document.getElementById("proj-status-badge");
    const projTargetLine = document.getElementById("proj-target-line");
    const projV7 = document.getElementById("proj-v7");
    const projV30 = document.getElementById("proj-v30");
    const projRem = document.getElementById("proj-rem");
    const projWk = document.getElementById("proj-wk");
    const projBasis = document.getElementById("proj-basis-note");
    const gapBox = document.getElementById("roi-top-gap-box");
    if (!barsEl || !window.GateShared || typeof window.GateShared.computeSubjectRoi !== "function") return;

    const roi = window.GateShared.computeSubjectRoi(null, state, null);
    const proj = window.GateShared.computeProjectedFinish(null, state, null);

    if (starterHint) starterHint.hidden = roi.totalSessionHours > 0;
    const maxShare = Math.max(15, ...roi.rows.map((r) => Math.max(r.marksShare, r.timeShare)));
    const barWidth = (pct) => (pct <= 0 ? 0 : Math.max(2, Math.round((pct / maxShare) * 100)));

    if (roi.rows.length === 0) {
      barsEl.innerHTML = `<p class="stat-note">Open the Syllabus or Roadmap page to load subject weightages.</p>`;
    } else {
      barsEl.innerHTML = roi.rows.map((r) => `
        <div class="roi-row">
          <div class="roi-row-label">
            <span class="roi-sub-name" title="${escapeHtml(r.fullName)}">${escapeHtml(r.name)}</span>
            <span class="roi-sub-meta">${Math.round(r.marks)}m · ${fmtHrs(r.hours)}${r.totalCh > 0 ? ` · ${r.doneCh}/${r.totalCh} ch` : ""}</span>
          </div>
          <div class="roi-dual-tracks" aria-label="${escapeHtml(r.name)}: ${r.marksShare.toFixed(1)}% marks vs ${r.timeShare.toFixed(1)}% study time">
            <div class="roi-track-line">
              <div class="roi-track"><div class="roi-fill roi-fill-marks" style="width:${barWidth(r.marksShare)}%"></div></div>
              <span class="roi-track-pct">${r.marksShare.toFixed(0)}%</span>
            </div>
            <div class="roi-track-line">
              <div class="roi-track"><div class="roi-fill roi-fill-time" style="width:${barWidth(r.timeShare)}%"></div></div>
              <span class="roi-track-pct">${r.timeShare.toFixed(0)}%</span>
            </div>
          </div>
          <span class="roi-state-badge roi-state-${escapeHtml(r.status)}">${escapeHtml(r.statusLabel)}</span>
        </div>
      `).join("");
    }

    if (footNote) {
      const parts = [`${fmtHrs(roi.totalSessionHours)} subject-tagged`, `${Math.round(roi.totalMarks)} total marks`];
      if (roi.unattributedHours >= 0.1) parts.push(`${fmtHrs(roi.unattributedHours)} untagged/manual`);
      footNote.textContent = parts.join(" · ");
    }

    const paceCls = `pace-pill is-${proj.status}`;
    if (statusPill) {
      statusPill.className = paceCls;
      statusPill.textContent = proj.projectedLabel && proj.projectedLabel !== "—" && proj.status !== "done"
        ? `${proj.statusLabel} · ${proj.projectedLabel}`
        : proj.statusLabel;
    }
    if (projDateVal) projDateVal.textContent = proj.projectedShort || proj.projectedLabel || "—";
    if (projStatusBadge) {
      projStatusBadge.className = paceCls;
      projStatusBadge.textContent = proj.statusLabel;
    }
    if (projTargetLine) projTargetLine.textContent = `Target: ${proj.targetLabel} (before ESE exams)`;
    if (projV7) projV7.textContent = proj.done7 > 0 ? `${proj.done7} ch` : fmtHrs(proj.hours7);
    if (projV30) projV30.textContent = proj.done30 > 0 ? `${proj.done30} ch` : fmtHrs(proj.hours30);
    if (projRem) projRem.textContent = `${proj.remainingCh} / ${proj.totalCh} ch`;
    if (projWk) projWk.textContent = proj.velocityPerWeek > 0 ? `${proj.velocityPerWeek} ch/wk` : "—";
    if (projBasis) projBasis.textContent = proj.basis;

    if (gapBox) {
      if (roi.topGap) {
        gapBox.hidden = false;
        gapBox.innerHTML = `<strong>Top High-ROI gap:</strong> ${escapeHtml(roi.topGap.name)} carries <strong>${roi.topGap.marksShare.toFixed(1)}%</strong> of GATE marks (${Math.round(roi.topGap.marks)}m) vs <strong>${roi.topGap.timeShare.toFixed(1)}%</strong> of your logged study time. Consider shifting your next focus block here.`;
      } else {
        gapBox.hidden = true;
      }
    }
  }

  function render() {
    const metrics = computeMetrics();
    renderNextBestActionAndBanners(metrics);
    renderTimerUI();
    renderKPIs(metrics);
    renderHeatmap(metrics);
    renderChart(metrics);
    renderBreakdown(metrics);
    renderRoiCard();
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
    populateChapterDatalist();
    const matched = resolveMatchedChapter(state.timer.subject, state.timer.chapter);
    state.timer.chapterId = matched ? matched.chapterId : "";
    saveState();
    renderTimerUI();
  });

  els.btnTimerToggle.addEventListener("click", () => {
    toggleStudyTimer();
  });

  els.btnTimerSave.addEventListener("click", () => {
    saveCurrentSession();
  });

  els.btnTimerDiscard.addEventListener("click", () => {
    state.timer.running = false;
    state.timer.startedAt = null;
    state.timer.runStartedAt = null;
    state.timer.proctorSessionId = "";
    state.timer.accumulatedMs = 0;
    state.timer.segments = [];
    state.timer.distractions = 0;
    state.timer.breakUntilMs = null;
    state.timer.breakDurationMs = 0;
    state.timer.longRunSnoozeUntilMs = null;
    pomoCompletedForRun = false;
    breakDoneBannerVisible = false;
    releaseWakeLock();
    proctorPausedForAbsence = false;
    proctorDetectedSubject = null;
    proctorDismissedSubjects = new Set();
    lastTimelineSummary = null;
    proctorLastDraftSyncActiveSec = -1;
    proctorLastDraftSyncState = "";
    clearProctorDraft();
    renderProctorSubjectChip();
    proctorSyncStop("discard");
    saveState();
    renderTimerUI();
    showToast("Timer reset.");
  });

  if (els.btnTakeBreak) {
    els.btnTakeBreak.addEventListener("click", () => {
      startGuidedBreak(Number(els.btnTakeBreak.dataset.mins) || 5);
    });
  }

  if (els.btnSkipBreak) {
    els.btnSkipBreak.addEventListener("click", () => {
      skipGuidedBreak(false);
      showToast("Back to study — your elapsed time is preserved.");
    });
  }

  if (els.btnBreakDoneResume) {
    els.btnBreakDoneResume.addEventListener("click", () => {
      skipGuidedBreak(true);
    });
  }

  if (els.btnBreakDoneDismiss) {
    els.btnBreakDoneDismiss.addEventListener("click", () => {
      breakDoneBannerVisible = false;
      renderTimerUI();
    });
  }

  if (els.btnLongrunKeep) {
    els.btnLongrunKeep.addEventListener("click", () => {
      state.timer.longRunSnoozeUntilMs = Date.now() + LONG_RUN_SNOOZE_MS;
      saveState();
      renderTimerUI();
      showToast("Got it — nudging again in 60m.");
    });
  }

  function trimAndPauseTimer(hours) {
    const ms = Math.max(1, hours) * 3600 * 1000;
    const nowMs = Date.now();
    state.timer.accumulatedMs = ms;
    state.timer.running = false;
    state.timer.startedAt = null;
    state.timer.runStartedAt = nowMs - ms;
    state.timer.segments = [{ startMs: Math.round(nowMs - ms), endMs: Math.round(nowMs) }];
    state.timer.longRunSnoozeUntilMs = null;
    releaseWakeLock();
    saveState();
    renderTimerUI();
    showToast(`Trimmed to ${hours}h and paused.`);
  }

  if (els.btnLongrunTrim2) els.btnLongrunTrim2.addEventListener("click", () => trimAndPauseTimer(2));
  if (els.btnLongrunTrim3) els.btnLongrunTrim3.addEventListener("click", () => trimAndPauseTimer(3));

  if (els.btnPipTimer) {
    const supportsPip = "documentPictureInPicture" in window && Boolean(window.documentPictureInPicture?.requestWindow);
    els.btnPipTimer.hidden = !supportsPip;
    if (supportsPip) {
      els.btnPipTimer.addEventListener("click", () => openOrTogglePip());
    }
  }

  if (els.btnZenMode && els.modalZenTimer) {
    els.btnZenMode.addEventListener("click", () => {
      renderTimerUI();
      if (!els.modalZenTimer.open) els.modalZenTimer.showModal();
    });
  }
  if (els.btnZenClose && els.modalZenTimer) {
    els.btnZenClose.addEventListener("click", () => els.modalZenTimer.close());
  }
  if (els.btnZenToggle) els.btnZenToggle.addEventListener("click", () => toggleStudyTimer());
  if (els.btnZenSkipBreak) els.btnZenSkipBreak.addEventListener("click", () => {
    skipGuidedBreak(false);
    showToast("Back to study — your elapsed time is preserved.");
  });
  if (els.btnZenTakeBreak) els.btnZenTakeBreak.addEventListener("click", () => {
    startGuidedBreak(Number(els.btnZenTakeBreak.dataset.mins) || 5);
  });
  if (els.btnZenDistraction) els.btnZenDistraction.addEventListener("click", () => logDistraction());
  if (els.btnZenSave) els.btnZenSave.addEventListener("click", () => saveCurrentSession());
  if (els.zenAudioSelect) {
    els.zenAudioSelect.addEventListener("change", () => {
      if (els.focusAudioSelect) els.focusAudioSelect.value = els.zenAudioSelect.value;
      setFocusAudio(els.zenAudioSelect.value);
    });
  }

  document.querySelectorAll(".mode-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const m = tab.dataset.mode;
      if (!VALID_TIMER_MODES.has(m)) return;
      state.timer.mode = m;
      pomoCompletedForRun = false;
      if (m !== "flow" && "Notification" in window && Notification.permission === "default") {
        // Only ask gently when user picks Pomodoro
        Notification.requestPermission().catch(() => {});
      }
      saveState();
      renderTimerUI();
    });
  });

  if (els.timerChapter) {
    els.timerChapter.addEventListener("input", () => {
      state.timer.chapter = els.timerChapter.value.slice(0, 120);
      const matched = resolveMatchedChapter(state.timer.subject, state.timer.chapter);
      state.timer.chapterId = matched ? matched.chapterId : "";
    });
    els.timerChapter.addEventListener("change", () => {
      const matched = resolveMatchedChapter(state.timer.subject, els.timerChapter.value);
      state.timer.chapterId = matched ? matched.chapterId : "";
      saveState();
    });
  }

  if (els.timerIntent) {
    els.timerIntent.addEventListener("input", () => {
      state.timer.intent = els.timerIntent.value.slice(0, 90);
      syncPipWindow();
      if (els.timerIntentDisplay && (state.timer.running || getElapsedTimerMs() > 0 || isBreakActive())) {
        const txt = state.timer.intent.trim();
        els.timerIntentDisplay.hidden = !txt;
        els.timerIntentDisplay.textContent = txt;
      }
    });
    els.timerIntent.addEventListener("change", () => saveState());
  }

  if (els.btnDistraction) {
    els.btnDistraction.addEventListener("click", () => logDistraction());
  }

  if (els.focusAudioSelect) {
    els.focusAudioSelect.addEventListener("change", () => {
      if (els.zenAudioSelect) els.zenAudioSelect.value = els.focusAudioSelect.value;
      setFocusAudio(els.focusAudioSelect.value);
    });
  }

  if (els.btnDumpSave) {
    els.btnDumpSave.addEventListener("click", () => {
      const text = els.brainDumpText.value.trim().slice(0, 400);
      let pinned = false;
      if (lastSavedSessionRef && text) {
        const entry = state.logs[lastSavedSessionRef.key];
        const sess = entry?.sessions?.find((s) => s.id === lastSavedSessionRef.id);
        if (sess) {
          sess.brainDump = text;
          saveState();
        }
        if (els.brainDumpPinSyllabus && els.brainDumpPinSyllabus.checked && lastSavedSessionRef.chapterId) {
          pinned = pinTakeawayToSyllabus(lastSavedSessionRef, text);
        }
        showToast(pinned ? "Takeaway saved & pinned to Syllabus notes." : "Brain dump saved to session.");
      }
      lastSavedSessionRef = null;
      els.brainDumpDrawer.hidden = true;
    });
  }

  // Single-key shortcuts (strictly disabled inside inputs, textareas, selects, contenteditable, non-Zen dialogs, or with Ctrl/Meta/Alt)
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const openDialog = document.querySelector("dialog[open]");
    if (openDialog && openDialog.id !== "modal-zen-timer") return;
    const t = e.target;
    if (t && (t.isContentEditable || (t.closest && t.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']")))) {
      return;
    }
    const key = e.key ? e.key.toLowerCase() : "";
    if (e.code === "Space" || e.key === " ") {
      e.preventDefault();
      toggleStudyTimer();
    } else if (key === "d") {
      if (state.timer.running && !isBreakActive()) {
        e.preventDefault();
        logDistraction();
      }
    } else if (key === "s") {
      const elapsed = getElapsedTimerMs();
      if (elapsed >= 60000) {
        e.preventDefault();
        saveCurrentSession();
      } else if (elapsed >= 1000) {
        showToast("Study at least 1m to quick-save with S.");
      }
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.timer.running && !isBreakActive()) {
      acquireWakeLock();
    }
  });

  if (els.btnDumpSkip) {
    els.btnDumpSkip.addEventListener("click", () => {
      lastSavedSessionRef = null;
      els.brainDumpDrawer.hidden = true;
    });
  }

  if (els.btnUseFreeze) {
    els.btnUseFreeze.addEventListener("click", () => {
      useFreezeOnYesterday(computeMetrics());
    });
  }

  if (els.btnAmnesty) {
    els.btnAmnesty.addEventListener("click", () => {
      const m = computeMetrics();
      els.amnestyDesc.textContent = `Forgive ${fmtHrs(m.netBacklog)} of backlog to restart with calm momentum. Undo is available right after.`;
      els.amnestyNote.value = "";
      els.modalAmnesty.showModal();
    });
  }

  if (els.formAmnesty) {
    els.formAmnesty.addEventListener("submit", (e) => {
      e.preventDefault();
      const m = computeMetrics();
      if (m.netBacklog <= 0.05) {
        els.modalAmnesty.close();
        return;
      }
      pushUndo("Backlog Fresh Start");
      state.settings.amnestyHours = Math.max(0, (Number(state.settings.amnestyHours) || 0) + m.netBacklog);
      state.settings.amnestyNote = els.amnestyNote.value.trim().slice(0, 200);
      saveState();
      els.modalAmnesty.close();
      render();
      undoMgr.showUndoToast(`Backlog cleared (${fmtHrs(m.netBacklog)} forgiven).`);
    });
  }

  if (els.btnWeeklyReview) {
    els.btnWeeklyReview.addEventListener("click", openWeeklyReview);
  }

  if (els.btnSaveIntention) {
    els.btnSaveIntention.addEventListener("click", () => {
      state.settings.implementationIntention = els.reviewIntention.value.trim().slice(0, 200);
      saveState();
      els.modalWeeklyReview.close();
      render();
      showToast("Weekly implementation intention saved.");
    });
  }

  if (els.btnSnapshotCard) {
    els.btnSnapshotCard.addEventListener("click", renderSnapshotCard);
  }

  if (els.btnDownloadSnapshot) {
    els.btnDownloadSnapshot.addEventListener("click", () => {
      const url = els.snapshotCanvas.toDataURL("image/png");
      const a = document.createElement("a");
      a.href = url;
      a.download = `gate-2028-snapshot-${getTodayKey()}.png`;
      a.click();
      showToast("Snapshot PNG downloaded.");
    });
  }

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
    pushUndo(`Clear ${fmtShortDate(key)}`);
    delete state.logs[key];
    saveState();
    els.modalDay.close();
    render();
    undoMgr.showUndoToast(`Cleared ${fmtShortDate(key)}.`);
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
      renderRoiCard();
    } else if (e.key === SYLLABUS_STORAGE_KEY) {
      populateChapterDatalist();
      renderRoiCard();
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
    releaseWakeLock();
    if (pipWindow && !pipWindow.closed) pipWindow.close();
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

  // ---- Opt-in Local AI Study Proctor Bridge (127.0.0.1:8789, credentials: "omit", zero tokens sent) ----
  function renderProctorUI() {
    if (!els.btnProctorToggle || !els.proctorStatusDot || !els.proctorStatusLabel) return;
    els.btnProctorToggle.setAttribute("aria-pressed", proctorEnabled ? "true" : "false");
    els.btnProctorToggle.classList.toggle("is-offline", proctorEnabled && !proctorOnline);

    els.proctorStatusDot.classList.toggle("is-off", !proctorEnabled);
    els.proctorStatusDot.classList.toggle("is-connected", proctorEnabled && proctorOnline);
    els.proctorStatusDot.classList.toggle("is-offline", proctorEnabled && !proctorOnline);

    if (!proctorEnabled) {
      els.proctorStatusLabel.textContent = "Off";
    } else if (proctorLaunching) {
      els.proctorStatusLabel.textContent = "Launching...";
    } else if (!proctorOnline) {
      els.proctorStatusLabel.textContent = "Offline";
    } else {
      els.proctorStatusLabel.textContent = "Connected";
    }

    if (els.btnProctorNotebook) {
      els.btnProctorNotebook.hidden = !proctorEnabled;
      els.btnProctorNotebook.setAttribute("aria-pressed", proctorNotebookMode ? "true" : "false");
    }

    if (els.proctorMeta) {
      els.proctorMeta.classList.remove("is-hint");
      if (!proctorEnabled) {
        els.proctorMeta.hidden = true;
        els.proctorMeta.textContent = "";
      } else if (proctorLaunching) {
        els.proctorMeta.hidden = false;
        els.proctorMeta.textContent = "Launching AI Proctor...";
      } else if (!proctorOnline) {
        els.proctorMeta.hidden = false;
        if (proctorLnaHint) {
          els.proctorMeta.classList.add("is-hint");
          els.proctorMeta.textContent = proctorLnaHint;
        } else {
          els.proctorMeta.textContent = "Start study-proctor/start_proctor.cmd";
        }
      } else {
        const parts = [];
        if (proctorStrikes > 0) parts.push(`Strikes ${proctorStrikes}/${proctorMaxStrikes}`);
        if (proctorNotebookMode) parts.push("Camera off");
        else if (proctorModelLabel) parts.push(proctorModelLabel);
        els.proctorMeta.hidden = parts.length === 0;
        els.proctorMeta.textContent = parts.join(" · ");
      }
    }
  }

  function showProctorBanner(kind, titleText, detailText, options = {}) {
    if (!els.proctorAlertBanner || !els.proctorAlertTitle || !els.proctorAlertDetail) return;
    els.proctorAlertBanner.className = "timer-inline-banner is-proctor-banner";
    if (kind === "strike2") els.proctorAlertBanner.classList.add("is-strike-2");
    else if (kind === "strike3") els.proctorAlertBanner.classList.add("is-strike-3");
    else if (kind === "absent") els.proctorAlertBanner.classList.add("is-absent");
    else if (kind === "ok") els.proctorAlertBanner.classList.add("is-ok");

    // Strictly textContent — never innerHTML on daemon-supplied window titles/reasons!
    els.proctorAlertTitle.textContent = String(titleText || "AI Proctor");
    els.proctorAlertDetail.textContent = String(detailText || "");
    proctorLastAllowHint = typeof options.allowHint === "string" ? options.allowHint.slice(0, 80) : "";

    if (els.btnProctorAllow) els.btnProctorAllow.hidden = !options.showAllow;
    if (els.btnProctorPause) els.btnProctorPause.hidden = !options.showPause;
    els.proctorAlertBanner.hidden = false;
  }

  const VALID_LOG_LEVELS = new Set(["info", "warn", "ok", "ai", "cam"]);
  const VALID_LOG_TAGS = new Set(["SYS", "WIN", "SHOT", "LLM", "CAM", "STRIKE", "ALLOW", "PHASE", "REPORT", "VRAM"]);
  const PROCTOR_DATA_URI_RE = /data:image\//i;
  const PROCTOR_DRAFT_STATES = new Set(["idle", "monitoring", "paused", "paused_absent", "paused_strikes"]);

  function getCurrentProctorSessionId() {
    const existing = state.timer && typeof state.timer.proctorSessionId === "string"
      ? state.timer.proctorSessionId.trim()
      : "";
    if (existing && SAFE_ID_RE.test(existing) && !FORBIDDEN_KEYS.has(existing)) {
      return existing;
    }
    const rs = Number(state.timer && state.timer.runStartedAt);
    if (Number.isFinite(rs) && rs > 0) {
      return `run-${Math.floor(rs)}`;
    }
    return "";
  }

  function ensureProctorSessionId(forceNew = false) {
    if (!state.timer) return "";
    if (!forceNew) {
      const existing = state.timer.proctorSessionId;
      if (typeof existing === "string" && SAFE_ID_RE.test(existing) && !FORBIDDEN_KEYS.has(existing)) {
        return existing;
      }
    }
    const anchor = Number.isFinite(Number(state.timer.runStartedAt)) && Number(state.timer.runStartedAt) > 0
      ? Math.floor(Number(state.timer.runStartedAt))
      : Date.now();
    const sid = `run-${anchor}`;
    state.timer.proctorSessionId = sid;
    return sid;
  }

  function hasDataUriDeep(obj, depth = 0) {
    if (depth > 10 || obj === null || obj === undefined) return false;
    if (typeof obj === "string") return PROCTOR_DATA_URI_RE.test(obj);
    if (typeof obj !== "object") return false;
    if (Array.isArray(obj)) {
      for (const item of obj) {
        if (hasDataUriDeep(item, depth + 1)) return true;
      }
      return false;
    }
    for (const v of Object.values(obj)) {
      if (hasDataUriDeep(v, depth + 1)) return true;
    }
    return false;
  }

  function utf8ByteLength(str) {
    try {
      return new TextEncoder().encode(str).length;
    } catch {
      return str.length;
    }
  }

  function scrubProctorText(raw, maxLen) {
    if (typeof raw !== "string") return "";
    if (PROCTOR_DATA_URI_RE.test(raw)) return "";
    return sanitizeReportPlainText(raw, maxLen);
  }

  function sanitizeProctorDraft(raw, expectedSessionId = "") {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (hasForbiddenKeyDeep(raw) || hasDataUriDeep(raw)) return null;
    const sid = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
    if (!sid || !SAFE_ID_RE.test(sid) || FORBIDDEN_KEYS.has(sid)) return null;
    if (expectedSessionId && sid !== expectedSessionId) return null;
    const savedAtMs = Number(raw.savedAtMs);
    if (!Number.isFinite(savedAtMs) || savedAtMs <= 0 || (Date.now() - savedAtMs) > PROCTOR_DRAFT_TTL_MS) {
      return null;
    }
    const phaseTotalsSec = {};
    const rawTotals = raw.phaseTotalsSec && typeof raw.phaseTotalsSec === "object" && !Array.isArray(raw.phaseTotalsSec)
      ? raw.phaseTotalsSec
      : {};
    for (const p of VALID_STUDY_PHASES) {
      phaseTotalsSec[p] = clampPhaseSec(rawTotals[p]);
    }
    const timeline = [];
    if (Array.isArray(raw.timeline)) {
      for (const blk of raw.timeline.slice(0, 12)) {
        if (!blk || typeof blk !== "object" || Array.isArray(blk)) continue;
        const p = VALID_STUDY_PHASE_SET.has(blk.p) ? blk.p : "other";
        const s = clampPhaseSec(blk.s);
        if (s <= 0) continue;
        const item = { p, s };
        const t = scrubProctorText(blk.t, 40);
        if (t) item.t = t;
        timeline.push(item);
      }
    }
    const observedTopics = [];
    const seenTopics = new Set();
    if (Array.isArray(raw.observedTopics)) {
      for (const t of raw.observedTopics.slice(0, 32)) {
        const ct = scrubProctorText(t, 40);
        if (ct && !seenTopics.has(ct.toLowerCase())) {
          seenTopics.add(ct.toLowerCase());
          observedTopics.push(ct);
          if (observedTopics.length >= 16) break;
        }
      }
    }
    const observedTitles = [];
    if (Array.isArray(raw.observedTitles)) {
      for (const t of raw.observedTitles.slice(0, 14)) {
        const ct = scrubProctorText(t, 100);
        if (ct) observedTitles.push(ct);
      }
    }
    const sanitizeNumMap = (src, maxVal) => {
      const out = {};
      if (!src || typeof src !== "object" || Array.isArray(src)) return out;
      for (const [k, v] of Object.entries(src).slice(0, 20)) {
        const ck = scrubProctorText(k, 64);
        const n = Number(v);
        if (ck && Number.isFinite(n) && n > 0 && n <= maxVal) out[ck] = Math.round(n * 100) / 100;
      }
      return out;
    };
    const subjectLastReason = {};
    if (raw.subjectLastReason && typeof raw.subjectLastReason === "object" && !Array.isArray(raw.subjectLastReason)) {
      for (const [k, v] of Object.entries(raw.subjectLastReason).slice(0, 20)) {
        const ck = scrubProctorText(k, 64);
        const cv = scrubProctorText(v, 80);
        if (ck && cv) subjectLastReason[ck] = cv;
      }
    }
    let detectedSubject = null;
    if (raw.detectedSubject && typeof raw.detectedSubject === "object" && !Array.isArray(raw.detectedSubject)) {
      const dsName = scrubProctorText(raw.detectedSubject.subject, 64);
      const conf = Number(raw.detectedSubject.confidence);
      if (dsName) {
        detectedSubject = {
          subject: dsName,
          confidence: Number.isFinite(conf) ? Math.max(0, Math.min(1, Math.round(conf * 100) / 100)) : 0,
          switched: Boolean(raw.detectedSubject.switched),
          reason: scrubProctorText(raw.detectedSubject.reason || "", 120),
        };
      }
    }
    const rawState = typeof raw.state === "string" ? raw.state.trim().toLowerCase() : "paused";
    const draft = {
      v: 1,
      sessionId: sid,
      savedAtMs: Math.round(savedAtMs),
      state: PROCTOR_DRAFT_STATES.has(rawState) ? rawState : "paused",
      loggedSubject: scrubProctorText(raw.loggedSubject || "", 64),
      chapter: scrubProctorText(raw.chapter || "", 120),
      notebookMode: Boolean(raw.notebookMode),
      activeSec: clampPhaseSec(raw.activeSec),
      pausedSec: clampPhaseSec(raw.pausedSec),
      distractedSec: clampPhaseSec(raw.distractedSec),
      longestStreakSec: clampPhaseSec(raw.longestStreakSec),
      driftSustainedSec: clampPhaseSec(raw.driftSustainedSec),
      revisionFirst: Boolean(raw.revisionFirst),
      currentPhase: VALID_STUDY_PHASE_SET.has(raw.currentPhase) ? raw.currentPhase : "other",
      phaseTotalsSec,
      timeline,
      observedTopics,
      observedTitles,
      subjectScores: sanitizeNumMap(raw.subjectScores, 1000000),
      subjectRawSec: sanitizeNumMap(raw.subjectRawSec, 57600),
      subjectLastReason,
      detectedSubject,
    };
    return fitProctorDraftBytes(draft, PROCTOR_MAX_DRAFT_BYTES);
  }

  function fitProctorDraftBytes(draft, maxBytes) {
    if (!draft) return null;
    if (utf8ByteLength(JSON.stringify(draft)) <= maxBytes) return draft;
    const copy = { ...draft, observedTitles: [] };
    if (utf8ByteLength(JSON.stringify(copy)) <= maxBytes) return copy;
    copy.subjectLastReason = {};
    if (utf8ByteLength(JSON.stringify(copy)) <= maxBytes) return copy;
    copy.observedTopics = (copy.observedTopics || []).slice(0, 8);
    if (utf8ByteLength(JSON.stringify(copy)) <= maxBytes) return copy;
    copy.timeline = (copy.timeline || []).slice(0, 8);
    if (utf8ByteLength(JSON.stringify(copy)) <= maxBytes) return copy;
    return null;
  }

  function saveProctorDraft(rawDraft) {
    const clean = sanitizeProctorDraft(rawDraft);
    if (!clean) return false;
    try {
      localStorage.setItem(PROCTOR_DRAFT_KEY, JSON.stringify(clean));
      return true;
    } catch {
      return false;
    }
  }

  function loadProctorDraft(expectedSessionId = "") {
    try {
      const raw = localStorage.getItem(PROCTOR_DRAFT_KEY);
      if (!raw) return null;
      if (utf8ByteLength(raw) > PROCTOR_MAX_DRAFT_BYTES + 2048) {
        localStorage.removeItem(PROCTOR_DRAFT_KEY);
        return null;
      }
      const parsed = JSON.parse(raw);
      const clean = sanitizeProctorDraft(parsed, "");
      if (!clean) {
        localStorage.removeItem(PROCTOR_DRAFT_KEY);
        return null;
      }
      if (expectedSessionId && clean.sessionId !== expectedSessionId) return null;
      return clean;
    } catch {
      try { localStorage.removeItem(PROCTOR_DRAFT_KEY); } catch {}
      return null;
    }
  }

  function clearProctorDraft() {
    try { localStorage.removeItem(PROCTOR_DRAFT_KEY); } catch {}
  }

  function buildCompactDraftFallback(draft) {
    if (!draft) return null;
    return fitProctorDraftBytes({ ...draft, observedTitles: [] }, PROCTOR_MAX_FALLBACK_BYTES);
  }

  function trimTimelineBlocksFromTail(blocks, subtractSec) {
    let rem = Math.max(0, Number(subtractSec) || 0);
    const out = blocks.map((b) => ({ ...b }));
    while (rem > 0 && out.length > 0) {
      const last = out[out.length - 1];
      const s = Number(last.s) || 0;
      if (s <= rem) {
        rem -= s;
        out.pop();
      } else {
        last.s = Math.round(s - rem);
        rem = 0;
      }
    }
    return out.filter((b) => Number(b.s) > 0);
  }

  function buildReportFromDraft(draft, payload = {}, fallbackSummary = null) {
    const src = draft || (fallbackSummary && Number(fallbackSummary.activeSec) > 0 ? {
      activeSec: fallbackSummary.activeSec,
      pausedSec: fallbackSummary.pausedSec || 0,
      phaseTotalsSec: fallbackSummary.phaseTotalsSec || {},
      timeline: [],
      observedTopics: [],
      revisionFirst: Boolean(fallbackSummary.revisionFirst),
      longestStreakSec: 0,
      driftSustainedSec: 0,
      detectedSubject: null,
    } : null);
    if (!src) return undefined;

    const subtractSec = Math.max(0, Number(payload.subtractSec) || 0);
    let timeline = Array.isArray(src.timeline) ? src.timeline.map((b) => ({ ...b })) : [];
    const phaseTotalsSec = {};
    for (const p of VALID_STUDY_PHASES) {
      phaseTotalsSec[p] = clampPhaseSec((src.phaseTotalsSec || {})[p]);
    }
    let activeSec = 0;
    if (timeline.length > 0) {
      if (subtractSec > 0) timeline = trimTimelineBlocksFromTail(timeline, subtractSec);
      for (const p of VALID_STUDY_PHASES) phaseTotalsSec[p] = 0;
      for (const b of timeline) {
        const p = VALID_STUDY_PHASE_SET.has(b.p) ? b.p : "other";
        phaseTotalsSec[p] += clampPhaseSec(b.s);
      }
      activeSec = VALID_STUDY_PHASES.reduce((acc, p) => acc + phaseTotalsSec[p], 0);
    } else {
      activeSec = Math.max(0, clampPhaseSec(src.activeSec) - Math.round(subtractSec));
    }
    if (activeSec <= 0) return undefined;

    const pausedSec = clampPhaseSec(src.pausedSec);
    const distractions = Math.max(0, Number(payload.distractions) || 0);
    const habitTags = [];
    if (src.revisionFirst) habitTags.push("revision_first");
    if ((phaseTotalsSec.pyq || 0) >= 300 || (activeSec >= 300 && (phaseTotalsSec.pyq || 0) / activeSec >= 0.25)) {
      habitTags.push("pyq_applied");
    }
    if (((phaseTotalsSec.pyq || 0) + (phaseTotalsSec.practice || 0) + (phaseTotalsSec.revision || 0)) / Math.max(1, activeSec) >= 0.5) {
      habitTags.push("active_recall");
    }
    if (activeSec >= 600 && (phaseTotalsSec.lecture || 0) / activeSec >= 0.65 && (phaseTotalsSec.pyq || 0) < 120) {
      habitTags.push("lecture_heavy");
    }
    if (distractions === 0 && activeSec >= 900) habitTags.push("zero_distraction");
    if ((Number(src.longestStreakSec) || 0) >= 1800) habitTags.push("deep_block");
    if ((Number(src.driftSustainedSec) || 0) >= 600) habitTags.push("subject_drift");
    if (activeSec < 600) habitTags.push("short_session");

    const topics = [];
    const seenTopics = new Set();
    const addTopic = (t) => {
      const ct = scrubProctorText(t, 40);
      if (ct && !seenTopics.has(ct.toLowerCase()) && topics.length < 8) {
        seenTopics.add(ct.toLowerCase());
        topics.push(ct);
      }
    };
    if (payload.chapter) addTopic(payload.chapter);
    if (Array.isArray(src.observedTopics)) src.observedTopics.forEach(addTopic);
    timeline.forEach((b) => { if (b && b.t) addTopic(b.t); });

    const parts = [];
    for (const p of VALID_STUDY_PHASES) {
      const s = phaseTotalsSec[p];
      if (s > 0) parts.push(`${PHASE_SHORT_LABELS[p]} ${fmtReportDur(s)}`);
    }
    const summary = parts.length > 0
      ? `Tracked ${fmtReportDur(activeSec)} (saved offline): ${parts.join(", ")}.`
      : `Tracked ${fmtReportDur(activeSec)} study session (saved offline).`;

    const repObj = {
      v: 1,
      source: "local_fallback",
      activeSec,
      pausedSec,
      phaseTotalsSec,
      timeline: timeline.length > 0 ? timeline.slice(0, 12) : undefined,
      topics,
      concepts: [],
      habitTags: habitTags.slice(0, 6),
      summary: summary.slice(0, 240),
    };
    const loggedLow = String(payload.loggedSubject || "").trim().toLowerCase();
    if (src.detectedSubject && src.detectedSubject.switched && src.detectedSubject.subject
      && src.detectedSubject.subject.trim().toLowerCase() !== loggedLow) {
      repObj.detectedSubject = src.detectedSubject;
    }
    return sanitizeSessionReport(repObj);
  }

  function patchReportOntoSavedParts(savedRef, cleanReport) {
    if (!cleanReport || !savedRef) return false;
    const refParts = Array.isArray(savedRef.parts) && savedRef.parts.length > 0
      ? savedRef.parts
      : [{ key: savedRef.key, id: savedRef.id }];
    const multi = refParts.length > 1;
    let patched = false;
    for (let i = 0; i < refParts.length; i++) {
      const p = refParts[i];
      const dayEntry = state.logs[p.key];
      const sess = dayEntry && Array.isArray(dayEntry.sessions)
        ? dayEntry.sessions.find((s) => s && s.id === p.id)
        : null;
      if (!sess) continue;
      if (!multi) {
        sess.report = cleanReport;
      } else if (i === refParts.length - 1) {
        sess.report = sanitizeSessionReport({
          ...cleanReport,
          splitNote: `part ${i + 1}/${refParts.length} (full)`,
        }) || cleanReport;
      } else {
        sess.report = compactSessionReport({
          ...cleanReport,
          splitNote: `part ${i + 1}/${refParts.length}`,
        });
      }
      patched = true;
    }
    if (patched) saveState();
    if (els.modalDay && els.modalDay.open && els.dayEditDate && refParts.some((p) => p.key === els.dayEditDate.value)) {
      renderDayModalSessions(els.dayEditDate.value);
    }
    return patched;
  }

  function sanitizeLogSnapshot(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (hasForbiddenKeyDeep(raw) || hasDataUriDeep(raw)) return null;
    const savedAtMs = Number(raw.savedAtMs);
    if (!Number.isFinite(savedAtMs) || savedAtMs <= 0 || (Date.now() - savedAtMs) > PROCTOR_DRAFT_TTL_MS) {
      return null;
    }
    if (!Array.isArray(raw.entries)) return null;
    const entries = [];
    let maxSeq = Number.isFinite(Number(raw.maxSeq)) ? Math.max(0, Math.floor(Number(raw.maxSeq))) : 0;
    for (const e of raw.entries.slice(-PROCTOR_LOG_MAX_ENTRIES)) {
      if (!e || typeof e !== "object" || Array.isArray(e)) continue;
      const seqNum = Number.isFinite(Number(e.seq)) ? Math.max(0, Math.floor(Number(e.seq))) : 0;
      const msg = String(e.message || "").replace(/data:image\/\S+/gi, "[image redacted]").slice(0, 240);
      entries.push({
        seq: seqNum,
        ts: String(e.ts || "").replace(/[^0-9:]/g, "").slice(0, 12),
        level: VALID_LOG_LEVELS.has(e.level) ? e.level : "info",
        tag: VALID_LOG_TAGS.has(e.tag) ? e.tag : "SYS",
        message: msg,
      });
      if (seqNum > maxSeq) maxSeq = seqNum;
    }
    const sid = typeof raw.sessionId === "string" && SAFE_ID_RE.test(raw.sessionId) && !FORBIDDEN_KEYS.has(raw.sessionId)
      ? raw.sessionId
      : "";
    const bootId = typeof raw.bootId === "string" ? raw.bootId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) : "";
    const snap = {
      v: 1,
      sessionId: sid,
      bootId,
      savedAtMs: Math.round(savedAtMs),
      maxSeq,
      entries,
    };
    while (snap.entries.length > 0 && utf8ByteLength(JSON.stringify(snap)) > PROCTOR_MAX_LAST_LOG_BYTES) {
      const drop = Math.max(1, Math.floor(snap.entries.length / 8));
      snap.entries = snap.entries.slice(drop);
    }
    return utf8ByteLength(JSON.stringify(snap)) <= PROCTOR_MAX_LAST_LOG_BYTES ? snap : null;
  }

  function readProctorLogTombstone() {
    try {
      const raw = localStorage.getItem(PROCTOR_LOG_TOMBSTONE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || hasForbiddenKeyDeep(parsed)) return null;
      return {
        clearedAtMs: Number(parsed.clearedAtMs) || 0,
        bootId: typeof parsed.bootId === "string" ? parsed.bootId.slice(0, 32) : "",
        maxSeq: Number(parsed.maxSeq) || 0,
      };
    } catch {
      return null;
    }
  }

  function isBlockedByLogTombstone(snap) {
    const tomb = readProctorLogTombstone();
    if (!tomb || !snap) return false;
    if (tomb.bootId && snap.bootId && tomb.bootId === snap.bootId) {
      return (Number(snap.maxSeq) || 0) <= tomb.maxSeq;
    }
    return (Number(snap.savedAtMs) || 0) <= tomb.clearedAtMs;
  }

  function saveProctorLastLog(rawSnap) {
    const clean = sanitizeLogSnapshot(rawSnap);
    if (!clean) return null;
    if (clean.entries.length === 0) return null;
    // Clear obsolete tombstone when a genuinely newer boot/seq writes logs
    if (!isBlockedByLogTombstone(clean)) {
      try { localStorage.removeItem(PROCTOR_LOG_TOMBSTONE_KEY); } catch {}
    } else {
      return null;
    }
    try {
      localStorage.setItem(PROCTOR_LAST_LOG_KEY, JSON.stringify(clean));
      proctorLogSavedAtMs = clean.savedAtMs;
      return clean;
    } catch {
      return null;
    }
  }

  function loadProctorLastLog() {
    try {
      const raw = localStorage.getItem(PROCTOR_LAST_LOG_KEY);
      if (!raw) return null;
      if (utf8ByteLength(raw) > PROCTOR_MAX_LAST_LOG_BYTES + 4096) {
        localStorage.removeItem(PROCTOR_LAST_LOG_KEY);
        return null;
      }
      const parsed = JSON.parse(raw);
      const clean = sanitizeLogSnapshot(parsed);
      if (!clean) {
        localStorage.removeItem(PROCTOR_LAST_LOG_KEY);
        return null;
      }
      if (isBlockedByLogTombstone(clean)) {
        return null;
      }
      return clean;
    } catch {
      try { localStorage.removeItem(PROCTOR_LAST_LOG_KEY); } catch {}
      return null;
    }
  }

  function clearProctorLastLogStorage(writeTombstone = false) {
    try {
      localStorage.removeItem(PROCTOR_LAST_LOG_KEY);
      if (writeTombstone) {
        localStorage.setItem(PROCTOR_LOG_TOMBSTONE_KEY, JSON.stringify({
          clearedAtMs: Date.now(),
          bootId: proctorLogBootId || "",
          maxSeq: proctorLogSeq || 0,
        }));
      } else {
        localStorage.removeItem(PROCTOR_LOG_TOMBSTONE_KEY);
      }
    } catch {}
    proctorLogSavedAtMs = 0;
  }

  function updateProctorLogHint() {
    if (!els.proctorLogHint) return;
    if (proctorEnabled && proctorOnline) {
      if (state.timer.running && !isBreakActive()) {
        els.proctorLogHint.textContent = "Live · 127.0.0.1:8789";
      } else {
        els.proctorLogHint.textContent = "Paused · text-only backup · 127.0.0.1:8789";
      }
      return;
    }
    if (proctorLogEntries.length > 0 && proctorLogSavedAtMs > 0) {
      const hhmm = new Date(proctorLogSavedAtMs).toTimeString().slice(0, 5);
      els.proctorLogHint.textContent = `Last session · saved ${hhmm} · offline`;
      return;
    }
    els.proctorLogHint.textContent = "Text-only · 127.0.0.1:8789";
  }

  function applyLogSnapshotFromResponse(rawSnap, forceReplace = false) {
    const clean = saveProctorLastLog(rawSnap);
    if (!clean) return false;
    if (forceReplace || proctorLogEntries.length === 0 || clean.bootId !== proctorLogBootId || clean.maxSeq > proctorLogSeq) {
      proctorLogEntries = clean.entries.slice(-PROCTOR_LOG_MAX_ENTRIES);
      proctorLogBootId = clean.bootId || proctorLogBootId;
      proctorLogSeq = Math.max(proctorLogSeq, clean.maxSeq || 0);
      proctorLogSavedAtMs = clean.savedAtMs;
    }
    if (els.proctorLogCount) {
      els.proctorLogCount.textContent = String(proctorLogEntries.length);
    }
    updateProctorLogHint();
    if (els.proctorLogDrawer && els.proctorLogDrawer.open) {
      renderProctorLog();
    }
    return true;
  }

  function hydrateProctorLogOnInit() {
    const snap = loadProctorLastLog();
    if (!snap || !snap.entries.length) {
      updateProctorLogHint();
      return;
    }
    proctorLogEntries = snap.entries.slice(-PROCTOR_LOG_MAX_ENTRIES);
    proctorLogBootId = snap.bootId || "";
    proctorLogSeq = snap.maxSeq || 0;
    proctorLogSavedAtMs = snap.savedAtMs || 0;
    renderProctorLog();
    updateProctorLogHint();
  }

  function persistLiveDraftSnapshot() {
    if (!lastTimelineSummary || Number(lastTimelineSummary.activeSec) <= 0) return;
    const sid = getCurrentProctorSessionId();
    if (!sid) return;
    const existing = loadProctorDraft(sid);
    // Keep richer server draft fields (timeline[], observedTopics[], scores[]) and refresh live counters
    const merged = {
      ...(existing || {
        v: 1,
        sessionId: sid,
        loggedSubject: String(state.timer.subject || els.timerSubject?.value || "").slice(0, 64),
        chapter: String(state.timer.chapter || els.timerChapter?.value || "").slice(0, 120),
        notebookMode: Boolean(proctorNotebookMode),
        timeline: [],
        observedTopics: [],
        observedTitles: [],
        subjectScores: {},
        subjectRawSec: {},
        subjectLastReason: {},
      }),
      sessionId: sid,
      savedAtMs: Date.now(),
      state: state.timer.running && !isBreakActive() ? "monitoring" : "paused",
      activeSec: Math.max(clampPhaseSec(existing?.activeSec), clampPhaseSec(lastTimelineSummary.activeSec)),
      pausedSec: Math.max(clampPhaseSec(existing?.pausedSec), clampPhaseSec(lastTimelineSummary.pausedSec)),
      revisionFirst: Boolean(lastTimelineSummary.revisionFirst || existing?.revisionFirst),
      phaseTotalsSec: lastTimelineSummary.phaseTotalsSec || existing?.phaseTotalsSec || {},
      detectedSubject: proctorDetectedSubject || existing?.detectedSubject || null,
    };
    saveProctorDraft(merged);
  }

  function renderProctorLog() {
    if (!els.proctorLogBody) return;
    if (els.proctorLogCount) {
      els.proctorLogCount.textContent = String(proctorLogEntries.length);
    }
    updateProctorLogHint();
    const wasNearBottom = (els.proctorLogBody.scrollHeight - els.proctorLogBody.scrollTop - els.proctorLogBody.clientHeight) < 36;
    els.proctorLogBody.textContent = "";
    if (proctorLogEntries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "proctor-log-empty";
      empty.textContent = "Waiting for proctor events...";
      els.proctorLogBody.appendChild(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    for (const entry of proctorLogEntries) {
      const row = document.createElement("div");
      const safeLevel = VALID_LOG_LEVELS.has(entry.level) ? entry.level : "info";
      const safeTag = VALID_LOG_TAGS.has(entry.tag) ? entry.tag : "SYS";
      row.className = `proctor-log-line is-${safeLevel}`;

      const tsSpan = document.createElement("span");
      tsSpan.className = "proctor-log-ts";
      tsSpan.textContent = `[${String(entry.ts || "").slice(0, 12)}]`;

      const tagSpan = document.createElement("span");
      tagSpan.className = `proctor-log-tag is-tag-${safeTag}`;
      tagSpan.textContent = `[${safeTag}]`;

      const msgSpan = document.createElement("span");
      msgSpan.className = "proctor-log-msg";
      msgSpan.textContent = String(entry.message || "").slice(0, 260);

      row.appendChild(tsSpan);
      row.appendChild(tagSpan);
      row.appendChild(msgSpan);
      frag.appendChild(row);
    }
    els.proctorLogBody.appendChild(frag);
    if (wasNearBottom) {
      els.proctorLogBody.scrollTop = els.proctorLogBody.scrollHeight;
    }
  }

  function stopProctorLogPolling() {
    if (proctorLogTimer) {
      clearTimeout(proctorLogTimer);
      proctorLogTimer = null;
    }
  }

  function scheduleProctorLogPoll(delayMs = PROCTOR_LOG_POLL_MS) {
    stopProctorLogPolling();
    if (!proctorEnabled || !proctorOnline || !els.proctorLogDrawer || !els.proctorLogDrawer.open) return;
    proctorLogTimer = setTimeout(pollProctorLogsOnce, delayMs);
  }

  async function pollProctorLogsOnce() {
    if (!proctorEnabled || !proctorOnline || !els.proctorLogDrawer || !els.proctorLogDrawer.open) {
      stopProctorLogPolling();
      return;
    }
    const data = await proctorFetchJson(`/api/proctor/logs?since=${encodeURIComponent(String(proctorLogSeq))}`, "GET", null, 2000);
    if (!proctorEnabled || !els.proctorLogDrawer || !els.proctorLogDrawer.open) {
      stopProctorLogPolling();
      return;
    }
    if (data && data.ok && Array.isArray(data.entries)) {
      const tomb = readProctorLogTombstone();
      const serverBootId = typeof data.bootId === "string" ? data.bootId.slice(0, 32) : "";
      if (tomb && tomb.bootId && serverBootId === tomb.bootId && (Number(data.seq) || 0) <= tomb.maxSeq && data.entries.length > 0 && proctorLogSeq === 0) {
        proctorLogSeq = tomb.maxSeq;
        scheduleProctorLogPoll(PROCTOR_LOG_POLL_MS);
        return;
      }
      if (serverBootId && proctorLogBootId && serverBootId !== proctorLogBootId) {
        // Daemon restarted with a fresh bootId -> reset seq & insert clear separator
        proctorLogBootId = serverBootId;
        proctorLogSeq = 0;
        const nowStr = new Date().toTimeString().slice(0, 8);
        proctorLogEntries.push({
          seq: 0,
          ts: nowStr,
          level: "warn",
          tag: "SYS",
          message: "── Proctor restarted ──",
        });
        renderProctorLog();
        scheduleProctorLogPoll(150);
        return;
      }
      if (serverBootId && !proctorLogBootId) {
        proctorLogBootId = serverBootId;
      }
      const serverSeq = Number(data.seq);
      if (Number.isFinite(serverSeq) && serverSeq < proctorLogSeq) {
        // Fallback daemon restart detection when bootId is unavailable
        proctorLogSeq = 0;
        scheduleProctorLogPoll(150);
        return;
      }
      let appended = false;
      for (const raw of data.entries) {
        if (!raw || typeof raw !== "object") continue;
        const seqNum = Number(raw.seq);
        if (Number.isFinite(seqNum) && seqNum <= proctorLogSeq) continue;
        if (Number.isFinite(seqNum) && seqNum > proctorLogSeq) proctorLogSeq = seqNum;
        proctorLogEntries.push({
          seq: Number.isFinite(seqNum) ? seqNum : 0,
          ts: String(raw.ts || "").slice(0, 12),
          level: VALID_LOG_LEVELS.has(raw.level) ? raw.level : "info",
          tag: VALID_LOG_TAGS.has(raw.tag) ? raw.tag : "SYS",
          message: String(raw.message || "").slice(0, 260),
        });
        appended = true;
      }
      if (Number.isFinite(Number(data.seq)) && Number(data.seq) > proctorLogSeq) {
        proctorLogSeq = Number(data.seq);
      }
      if (proctorLogEntries.length > PROCTOR_LOG_MAX_ENTRIES) {
        proctorLogEntries = proctorLogEntries.slice(-PROCTOR_LOG_MAX_ENTRIES);
      }
      if (appended) {
        saveProctorLastLog({
          v: 1,
          sessionId: getCurrentProctorSessionId(),
          bootId: proctorLogBootId,
          savedAtMs: Date.now(),
          maxSeq: proctorLogSeq,
          entries: proctorLogEntries,
        });
        renderProctorLog();
      }
    }
    scheduleProctorLogPoll(PROCTOR_LOG_POLL_MS);
  }

  function syncProctorLogPolling() {
    if (proctorEnabled && proctorOnline && els.proctorLogDrawer && els.proctorLogDrawer.open) {
      if (!proctorLogTimer) {
        pollProctorLogsOnce();
      }
    } else {
      stopProctorLogPolling();
    }
  }

  function hideProctorBanner() {
    if (els.proctorAlertBanner) els.proctorAlertBanner.hidden = true;
    proctorLastAllowHint = "";
  }

  function renderProctorSubjectChip() {
    if (!els.proctorSubjectChip || !els.proctorSubjectChipText) return;
    const det = proctorDetectedSubject;
    const currentSub = String(state.timer.subject || els.timerSubject?.value || "").trim().toLowerCase();
    const shouldShow = Boolean(
      proctorEnabled
      && proctorOnline
      && state.timer.running
      && !isBreakActive()
      && det
      && det.switched
      && Number(det.confidence) >= 0.72
      && det.subject
      && det.subject.trim().toLowerCase() !== currentSub
      && !proctorDismissedSubjects.has(det.subject.trim().toLowerCase())
    );
    els.proctorSubjectChip.hidden = !shouldShow;
    if (shouldShow) {
      const safeSub = sanitizeReportPlainText(det.subject, 48);
      const safeReason = sanitizeReportPlainText(det.reason || "", 60);
      els.proctorSubjectChipText.textContent = safeReason
        ? `Detected: ${safeSub} (${safeReason}) — switch session subject?`
        : `Detected: ${safeSub} — switch session subject?`;
    }
  }

  function buildProctorRecentTopics() {
    const out = [];
    const seen = new Set();
    const pushItem = (subject, topic, chapterId, daysAgo) => {
      const cleanTopic = sanitizeReportPlainText(topic, 80);
      if (!cleanTopic || cleanTopic.length < 2) return;
      const norm = cleanTopic.toLowerCase();
      if (seen.has(norm)) return;
      seen.add(norm);
      const item = {
        subject: sanitizeReportPlainText(subject || "", 64),
        topic: cleanTopic,
        daysAgo: Math.max(0, Math.min(365, Math.round(Number(daysAgo) || 0))),
      };
      if (chapterId && SAFE_ID_RE.test(chapterId) && !FORBIDDEN_KEYS.has(chapterId)) {
        item.chapterId = chapterId;
      }
      out.push(item);
    };

    // 1. Last 3 distinct sessions across latest 7 days
    const today = parseDateKey(getTodayKey());
    const recentSessions = [];
    for (let i = 0; i < 7; i++) {
      const k = toDateKey(addDays(today, -i));
      const e = state.logs[k];
      if (!e || !Array.isArray(e.sessions)) continue;
      for (const s of e.sessions) {
        if (!s || (!s.chapter && !(s.report && Array.isArray(s.report.topics) && s.report.topics.length))) continue;
        recentSessions.push({ daysAgo: i, ts: Number(s.ts) || 0, s });
      }
    }
    recentSessions.sort((a, b) => b.ts - a.ts);
    let sessUsed = 0;
    for (const r of recentSessions) {
      if (sessUsed >= 3 || out.length >= 25) break;
      if (r.s.chapter) pushItem(r.s.subject, r.s.chapter, r.s.chapterId, r.daysAgo);
      if (r.s.report && Array.isArray(r.s.report.topics)) {
        for (const t of r.s.report.topics.slice(0, 4)) {
          if (out.length >= 25) break;
          pushItem(r.s.subject, t, "", r.daysAgo);
        }
      }
      sessUsed++;
    }

    // 2. Syllabus chapters with srs.lastReviewed <= 14d (up to 15, newest first)
    const syl = readSyllabusSafe();
    if (syl && Array.isArray(syl.subjects)) {
      const srsCandidates = [];
      for (const sub of syl.subjects) {
        if (!sub || !Array.isArray(sub.chapters)) continue;
        for (const ch of sub.chapters) {
          const lr = ch && ch.srs && typeof ch.srs.lastReviewed === "string" ? ch.srs.lastReviewed : "";
          if (!SAFE_DATE_RE.test(lr)) continue;
          const diffDays = Math.round((today.getTime() - parseDateKey(lr).getTime()) / 86400000);
          if (diffDays >= 0 && diffDays <= 14) {
            srsCandidates.push({ daysAgo: diffDays, subject: sub.name || "", topic: ch.title || "", chapterId: ch.id || "" });
          }
        }
      }
      srsCandidates.sort((a, b) => a.daysAgo - b.daysAgo);
      for (const c of srsCandidates.slice(0, 15)) {
        if (out.length >= 25) break;
        pushItem(c.subject, c.topic, c.chapterId, c.daysAgo);
      }
    }
    return out.slice(0, 25);
  }

  function buildProctorSubjectCatalog() {
    const subjects = getSubjectsList();
    const out = [];
    const seen = new Set();
    for (const rawName of subjects) {
      const name = sanitizeReportPlainText(rawName, 64);
      if (!name || seen.has(name.toLowerCase())) continue;
      const kws = SUBJECT_KEYWORDS[name];
      if (!Array.isArray(kws) || kws.length === 0) continue;
      seen.add(name.toLowerCase());
      out.push({ name, keywords: kws.slice(0, 24) });
      if (out.length >= 20) break;
    }
    // Include any known default catalog entries not yet added
    for (const [name, kws] of Object.entries(SUBJECT_KEYWORDS)) {
      if (out.length >= 20) break;
      if (seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      out.push({ name, keywords: kws.slice(0, 24) });
    }
    return out;
  }

  async function proctorFinalizeAndStop(savedRef, payload) {
    const allIds = Array.isArray(savedRef.parts) && savedRef.parts.length > 0
      ? savedRef.parts.map((p) => p.id)
      : [savedRef.id];
    allIds.forEach((id) => pendingReportIds.add(id));
    if (els.modalDay && els.modalDay.open && els.dayEditDate && els.dayEditDate.value) {
      renderDayModalSessions(els.dayEditDate.value);
    }

    let cleanReport;
    try {
      const res = await proctorFetchJson("/api/proctor/finalize-report", "POST", payload, PROCTOR_FINALIZE_TIMEOUT_MS);
      if (res && res.ok) {
        proctorOnline = true;
        proctorStrikes = 0;
        cleanReport = sanitizeSessionReport(res.report);
        if (res.logs) {
          applyLogSnapshotFromResponse(res.logs, true);
        }
        clearProctorDraft();
      }
    } catch {
      cleanReport = undefined;
    }

    // Rich deterministic fallback from persisted draft (or live timelineSummary) if daemon failed
    if (!cleanReport) {
      const draftFallback = savedRef.offlineDraft || loadProctorDraft(payload.proctorSessionId || "");
      cleanReport = buildReportFromDraft(draftFallback, payload, savedRef.timelineSummary);
      if (cleanReport || !proctorOnline) {
        clearProctorDraft();
      }
    }

    allIds.forEach((id) => pendingReportIds.delete(id));

    // Undo-safety: check that each exact session ID STILL exists before patching!
    if (cleanReport) {
      const patched = patchReportOntoSavedParts(savedRef, cleanReport);
      if (patched) renderProctorUI();
    }

    if (els.modalDay && els.modalDay.open && els.dayEditDate && savedRef.parts && savedRef.parts.some((p) => p.key === els.dayEditDate.value)) {
      renderDayModalSessions(els.dayEditDate.value);
    }
    updateProctorLogHint();
    if (proctorEnabled) renderProctorUI();
  }

  async function proctorFetchJson(path, method = "GET", body = null, timeoutMs = 2500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const opts = {
        method,
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
      };
      if (body !== null) {
        opts.headers = { "Content-Type": "application/json" };
        opts.body = JSON.stringify(body);
      }
      const res = await fetch(`${PROCTOR_BASE_URL}${path}`, opts);
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function scheduleProctorPoll(delayMs) {
    clearTimeout(proctorPollTimer);
    proctorPollTimer = null;
    if (!proctorEnabled) return;
    proctorPollTimer = setTimeout(pollProctorOnce, delayMs);
  }

  function isDesktopProctorPlatform() {
    const ua = String((navigator && navigator.userAgent) || "");
    if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return false;
    const plat = String((navigator && navigator.platform) || "");
    if (/^(Win|Mac|Linux)/i.test(plat)) return true;
    return !("ontouchstart" in window && (navigator.maxTouchPoints || 0) > 1);
  }

  async function refreshProctorLnaHint() {
    if (location.protocol !== "https:") {
      proctorLnaHint = "";
      return "";
    }
    try {
      if (!navigator.permissions || typeof navigator.permissions.query !== "function") {
        proctorLnaHint = "";
        return "";
      }
      const status = await navigator.permissions.query({ name: "local-network-access" });
      if (status && (status.state === "denied" || status.state === "prompt")) {
        proctorLnaHint = PROCTOR_LNA_HINT_TEXT;
      } else {
        proctorLnaHint = "";
      }
    } catch {
      proctorLnaHint = "";
    }
    return proctorLnaHint;
  }

  function triggerProctorProtocolLaunch() {
    if (!isDesktopProctorPlatform()) return false;
    const now = Date.now();
    if (proctorLaunching || (now - proctorLastLaunchAttemptAt) < PROCTOR_LAUNCH_COOLDOWN_MS) {
      return false;
    }
    proctorLastLaunchAttemptAt = now;
    try {
      const a = document.createElement("a");
      a.href = PROCTOR_PROTOCOL_URL;
      a.rel = "noopener noreferrer";
      a.style.display = "none";
      a.setAttribute("aria-hidden", "true");
      document.body.appendChild(a);
      a.click();
      a.remove();
      return true;
    } catch {
      return false;
    }
  }

  function waitMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function launchProctorAndConnect(autoStartMonitoring) {
    if (!proctorEnabled || proctorLaunching) return false;
    const triggered = triggerProctorProtocolLaunch();
    if (!triggered) {
      await refreshProctorLnaHint();
      renderProctorUI();
      scheduleProctorPoll(PROCTOR_OFFLINE_BACKOFF_MS);
      return false;
    }

    clearTimeout(proctorPollTimer);
    proctorPollTimer = null;
    proctorLaunching = true;
    proctorOnline = false;
    proctorLnaHint = "";
    renderProctorUI();

    for (const delay of PROCTOR_LAUNCH_POLL_DELAYS_MS) {
      await waitMs(delay);
      if (!proctorEnabled) {
        proctorLaunching = false;
        renderProctorUI();
        return false;
      }
      const health = await proctorFetchJson("/api/proctor/health", "GET", null, 1800);
      if (!proctorEnabled) {
        proctorLaunching = false;
        renderProctorUI();
        return false;
      }
      if (health && health.ok) {
        proctorLaunching = false;
        proctorOnline = true;
        proctorLnaHint = "";
        proctorModelLabel = health.ollamaModel
          ? String(health.ollamaModel).slice(0, 22) + (health.visionEnabled ? " · vision" : "")
          : "Rules";
        if ((autoStartMonitoring || (state.timer.running && !isBreakActive() && !health.monitoring)) && proctorEnabled && state.timer.running && !isBreakActive()) {
          await proctorSyncStart(false);
          return true;
        }
        renderProctorUI();
        if (proctorEnabled) scheduleProctorPoll(PROCTOR_POLL_MS);
        return true;
      }
    }

    proctorLaunching = false;
    proctorOnline = false;
    await refreshProctorLnaHint();
    if (!proctorEnabled) {
      renderProctorUI();
      return false;
    }
    renderProctorUI();
    scheduleProctorPoll(PROCTOR_OFFLINE_BACKOFF_MS);
    return false;
  }

  async function proctorSyncStart(allowAutoLaunch = false) {
    if (!proctorEnabled || !state.timer.running || isBreakActive()) return;
    const isResume = Number(state.timer.accumulatedMs) >= 1000;
    const sessionId = ensureProctorSessionId(!isResume);
    let draftFallback = null;
    if (!isResume) {
      proctorDetectedSubject = null;
      proctorDismissedSubjects = new Set();
      lastTimelineSummary = null;
      proctorLastDraftSyncActiveSec = -1;
      proctorLastDraftSyncState = "";
      clearProctorDraft();
      clearProctorLastLogStorage(false);
      proctorLogEntries = [];
      proctorLogSeq = 0;
      proctorLogBootId = "";
      renderProctorLog();
      renderProctorSubjectChip();
    } else {
      draftFallback = buildCompactDraftFallback(loadProctorDraft(sessionId));
    }
    const startBody = {
      subject: String(state.timer.subject || els.timerSubject?.value || "").slice(0, 80),
      chapter: String(state.timer.chapter || els.timerChapter?.value || "").slice(0, 120),
      notebookMode: Boolean(proctorNotebookMode),
      resume: isResume,
      sessionId,
      recentTopics: buildProctorRecentTopics(),
      subjectCatalog: buildProctorSubjectCatalog(),
    };
    if (draftFallback) startBody.draftFallback = draftFallback;
    const data = await proctorFetchJson("/api/proctor/start", "POST", startBody);
    // Re-check after await: if user toggled OFF or paused mid-launch, cancel immediately!
    if (!proctorEnabled || !state.timer.running || isBreakActive()) {
      if (data && data.ok) {
        proctorFetchJson("/api/proctor/stop", "POST", { mode: "pause" });
      }
      proctorStrikes = 0;
      if (!proctorEnabled) {
        proctorOnline = false;
        clearTimeout(proctorPollTimer);
        proctorPollTimer = null;
      }
      renderProctorUI();
      updateProctorLogHint();
      return;
    }
    if (data && data.ok) {
      proctorLaunching = false;
      proctorOnline = true;
      proctorLnaHint = "";
      proctorStrikes = Number(data.strikes) || 0;
      proctorMaxStrikes = Number(data.maxStrikes) || 3;
      if (typeof data.seq === "number" && data.seq > proctorSeq) proctorSeq = data.seq;
      renderProctorUI();
      updateProctorLogHint();
      syncProctorLogPolling();
      scheduleProctorPoll(PROCTOR_POLL_MS);
    } else if (allowAutoLaunch) {
      await launchProctorAndConnect(true);
    } else {
      proctorOnline = false;
      await refreshProctorLnaHint();
      if (!proctorEnabled) {
        renderProctorUI();
        return;
      }
      renderProctorUI();
      updateProctorLogHint();
      scheduleProctorPoll(PROCTOR_OFFLINE_BACKOFF_MS);
    }
  }

  async function proctorSyncStop(mode = "pause") {
    const cleanMode = (mode === "discard" || mode === "final") ? mode : "pause";
    if (cleanMode === "discard") clearProctorDraft();
    if (!proctorEnabled) return;
    const data = await proctorFetchJson("/api/proctor/stop", "POST", {
      mode: cleanMode,
      sessionId: getCurrentProctorSessionId(),
    });
    if (data && data.ok) {
      proctorOnline = true;
      proctorStrikes = 0;
      if (cleanMode === "pause") {
        if (data.draft) saveProctorDraft(data.draft);
        if (data.logs) applyLogSnapshotFromResponse(data.logs, true);
      }
      renderProctorUI();
      updateProctorLogHint();
    } else {
      if (cleanMode === "pause") persistLiveDraftSnapshot();
      updateProctorLogHint();
    }
  }

  async function fetchAndPersistProctorDraft() {
    const data = await proctorFetchJson("/api/proctor/draft", "GET", null, 2000);
    if (data && data.ok && data.draft) {
      saveProctorDraft(data.draft);
    }
  }

  function handleProctorEvent(ev) {
    if (!ev || typeof ev !== "object") return;
    const type = String(ev.type || "");
    if (type === "warn") {
      const strike = Math.max(1, Number(ev.strike) || 1);
      const maxS = Math.max(strike, Number(ev.maxStrikes) || 3);
      proctorStrikes = strike;
      proctorMaxStrikes = maxS;
      const reason = String(ev.reason || "Distraction detected").slice(0, 140);
      const winTitle = String(ev.windowTitle || ev.app || "").slice(0, 140);
      const detail = winTitle ? `${reason} — ${winTitle}` : reason;
      if (strike >= 2) {
        playChime();
        showProctorBanner(
          "strike2",
          `Warning ${strike}/${maxS} — stay locked in!`,
          detail,
          { showAllow: true, showPause: true, allowHint: ev.allowHint || "" }
        );
      } else {
        showProctorBanner(
          "strike1",
          `Focus nudge (${strike}/${maxS})`,
          detail,
          { showAllow: true, showPause: true, allowHint: ev.allowHint || "" }
        );
      }
      renderProctorUI();
    } else if (type === "auto_pause_save") {
      const subtractSec = Math.max(0, Number(ev.subtractSec) || 0);
      const reason = String(ev.reason || "Distraction limit reached").slice(0, 140);
      const winTitle = String(ev.windowTitle || ev.app || "").slice(0, 140);
      proctorStrikes = Number(ev.maxStrikes) || 3;
      proctorPausedForAbsence = false;
      playChime();
      if (state.timer.running || getElapsedTimerMs() >= 1000) {
        saveCurrentSession({
          fromProctor: true,
          subtractMs: subtractSec * 1000,
          reasonNote: reason,
        });
      }
      const subTxt = subtractSec > 0 ? ` Subtracted ${subtractSec}s distracted time and saved session.` : " Session saved.";
      showProctorBanner(
        "strike3",
        `Paused & saved (Strike ${proctorStrikes}/${proctorMaxStrikes})`,
        `${reason}${winTitle ? ` — ${winTitle}` : ""}.${subTxt}`,
        { showAllow: true, showPause: false, allowHint: ev.allowHint || "" }
      );
      renderProctorUI();
    } else if (type === "auto_pause_absent") {
      const absentSec = Math.max(0, Number(ev.absentSec) || 0);
      fetchAndPersistProctorDraft();
      if (state.timer.running && !isBreakActive()) {
        proctorPausedForAbsence = true;
        toggleStudyTimer(true);
      }
      showProctorBanner(
        "absent",
        "Paused — stepped away",
        `No presence detected for ${absentSec}s. Come back to auto-resume (or turn on Notebook mode).`,
        { showAllow: false, showPause: false }
      );
      renderProctorUI();
      updateProctorLogHint();
    } else if (type === "auto_resume_present") {
      if (proctorPausedForAbsence && !state.timer.running && !isBreakActive()) {
        proctorPausedForAbsence = false;
        toggleStudyTimer(true);
        showProctorBanner("ok", "Welcome back — resumed", "Presence detected; your study timer is running again.", {
          showAllow: false,
          showPause: false,
        });
        showToast("Welcome back — timer resumed.");
      }
      renderProctorUI();
    } else if (type === "manual_pause") {
      proctorPausedForAbsence = false;
      proctorStrikes = 0;
      fetchAndPersistProctorDraft();
      if (state.timer.running && !isBreakActive()) {
        toggleStudyTimer(true);
      }
      showProctorBanner(
        "absent",
        "Paused from desktop alert",
        String(ev.reason || "Timer paused from the floating desktop warning.").slice(0, 140),
        { showAllow: false, showPause: false }
      );
      renderProctorUI();
      updateProctorLogHint();
    }
  }

  async function pollProctorOnce() {
    if (!proctorEnabled || proctorLaunching) return;
    if (!proctorOnline) {
      const health = await proctorFetchJson("/api/proctor/health", "GET");
      if (!proctorEnabled) return;
      if (!health || !health.ok) {
        proctorOnline = false;
        await refreshProctorLnaHint();
        if (!proctorEnabled) return;
        renderProctorUI();
        scheduleProctorPoll(PROCTOR_OFFLINE_BACKOFF_MS);
        return;
      }
      proctorOnline = true;
      proctorLnaHint = "";
      proctorModelLabel = health.ollamaModel
        ? String(health.ollamaModel).slice(0, 22) + (health.visionEnabled ? " · vision" : "")
        : "Rules";
      if (state.timer.running && !isBreakActive() && !health.monitoring) {
        await proctorSyncStart(false);
        return;
      }
    }

    const status = await proctorFetchJson(`/api/proctor/status?since=${encodeURIComponent(String(proctorSeq))}`, "GET");
    if (!proctorEnabled) return;
    if (!status || !status.ok) {
      proctorOnline = false;
      stopProctorLogPolling();
      renderProctorUI();
      updateProctorLogHint();
      scheduleProctorPoll(PROCTOR_OFFLINE_BACKOFF_MS);
      return;
    }

    proctorOnline = true;
    proctorStrikes = Number(status.strikes) || 0;
    proctorMaxStrikes = Number(status.maxStrikes) || 3;
    if (status.timelineSummary && typeof status.timelineSummary === "object") {
      lastTimelineSummary = status.timelineSummary;
      const curActive = Number(status.timelineSummary.activeSec) || 0;
      const curState = String(status.state || "");
      if (curActive > 0 && (curActive - proctorLastDraftSyncActiveSec >= 15 || curState !== proctorLastDraftSyncState)) {
        proctorLastDraftSyncActiveSec = curActive;
        proctorLastDraftSyncState = curState;
        persistLiveDraftSnapshot();
      }
    }
    if (status.detectedSubject && typeof status.detectedSubject === "object" && status.detectedSubject.subject) {
      proctorDetectedSubject = {
        subject: sanitizeReportPlainText(status.detectedSubject.subject, 64),
        confidence: Number(status.detectedSubject.confidence) || 0,
        switched: Boolean(status.detectedSubject.switched),
        reason: sanitizeReportPlainText(status.detectedSubject.reason || "", 120),
      };
    } else {
      proctorDetectedSubject = null;
    }
    renderProctorSubjectChip();
    if (typeof status.notebookMode === "boolean" && status.notebookMode !== proctorNotebookMode) {
      proctorNotebookMode = status.notebookMode;
    }
    const events = Array.isArray(status.events) ? status.events : [];
    for (const ev of events) {
      if (typeof ev.seq === "number" && ev.seq > proctorSeq) {
        proctorSeq = ev.seq;
      }
      handleProctorEvent(ev);
    }
    if (typeof status.seq === "number" && status.seq > proctorSeq) {
      proctorSeq = status.seq;
    }
    renderProctorUI();
    syncProctorLogPolling();
    scheduleProctorPoll(PROCTOR_POLL_MS);
  }

  if (els.btnProctorToggle) {
    els.btnProctorToggle.addEventListener("click", async () => {
      proctorEnabled = !proctorEnabled;
      try {
        localStorage.setItem(PROCTOR_ENABLED_KEY, proctorEnabled ? "1" : "0");
      } catch { /* ignore */ }
      if (proctorEnabled) {
        proctorSeq = 0;
        proctorLogSeq = 0;
        proctorLogBootId = "";
        proctorOnline = false;
        proctorLaunching = false;
        proctorLnaHint = "";
        renderProctorUI();
        await pollProctorOnce();
        if (!proctorOnline && proctorEnabled) {
          await launchProctorAndConnect(state.timer.running && !isBreakActive());
        } else if (proctorOnline && state.timer.running && !isBreakActive()) {
          await proctorSyncStart(false);
        }
      } else {
        clearTimeout(proctorPollTimer);
        proctorPollTimer = null;
        stopProctorLogPolling();
        proctorLaunching = false;
        proctorLnaHint = "";
        if (proctorOnline) proctorFetchJson("/api/proctor/stop", "POST", { mode: "pause" });
        proctorOnline = false;
        proctorStrikes = 0;
        proctorPausedForAbsence = false;
        proctorDetectedSubject = null;
        proctorDismissedSubjects = new Set();
        lastTimelineSummary = null;
        hideProctorBanner();
        renderProctorSubjectChip();
        renderProctorUI();
        updateProctorLogHint();
      }
    });
  }

  if (els.btnProctorNotebook) {
    els.btnProctorNotebook.addEventListener("click", async () => {
      proctorNotebookMode = !proctorNotebookMode;
      try {
        localStorage.setItem(PROCTOR_NOTEBOOK_KEY, proctorNotebookMode ? "1" : "0");
      } catch { /* ignore */ }
      renderProctorUI();
      if (proctorEnabled) {
        const res = await proctorFetchJson("/api/proctor/notebook-mode", "POST", { enabled: proctorNotebookMode });
        if (res && res.ok) {
          proctorOnline = true;
          showToast(proctorNotebookMode ? "Notebook mode ON — webcam released." : "Notebook mode OFF — presence check active.");
        }
      }
    });
  }

  if (els.btnProctorAllow) {
    els.btnProctorAllow.addEventListener("click", async () => {
      const kw = proctorLastAllowHint || "";
      const res = await proctorFetchJson("/api/proctor/allow", "POST", { keyword: kw, persistent: false });
      if (res && res.ok) {
        proctorStrikes = 0;
        hideProctorBanner();
        renderProctorUI();
        showToast(`Allowlisted "${res.keyword || kw || "window"}" as study.`);
      }
    });
  }

  if (els.btnProctorPause) {
    els.btnProctorPause.addEventListener("click", () => {
      if (state.timer.running) toggleStudyTimer(false);
      hideProctorBanner();
    });
  }

  if (els.btnProctorDismiss) {
    els.btnProctorDismiss.addEventListener("click", () => hideProctorBanner());
  }

  if (els.proctorLogDrawer) {
    els.proctorLogDrawer.addEventListener("toggle", () => {
      if (els.proctorLogDrawer.open) {
        renderProctorLog();
        syncProctorLogPolling();
      } else {
        stopProctorLogPolling();
      }
    });
  }

  if (els.btnProctorLogClear) {
    els.btnProctorLogClear.addEventListener("click", async () => {
      proctorLogEntries = [];
      clearProctorLastLogStorage(!proctorOnline);
      renderProctorLog();
      updateProctorLogHint();
      if (proctorOnline) {
        const res = await proctorFetchJson("/api/proctor/logs/clear", "POST", {});
        if (res && res.ok) {
          if (typeof res.seq === "number") proctorLogSeq = res.seq;
          if (typeof res.bootId === "string" && res.bootId) proctorLogBootId = res.bootId;
          clearProctorLastLogStorage(false);
        }
      }
    });
  }

  window.addEventListener("pagehide", () => {
    persistLiveDraftSnapshot();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") persistLiveDraftSnapshot();
  });

  if (els.btnProctorSubjectApply) {
    els.btnProctorSubjectApply.addEventListener("click", () => {
      const det = proctorDetectedSubject;
      if (!det || !det.subject) return;
      const nextSub = sanitizeReportPlainText(det.subject, 64);
      if (!nextSub) return;
      if (![...els.timerSubject.options].some((o) => o.value === nextSub)) {
        const opt = document.createElement("option");
        opt.value = nextSub;
        opt.textContent = nextSub;
        els.timerSubject.appendChild(opt);
      }
      els.timerSubject.value = nextSub;
      state.timer.subject = nextSub;
      populateChapterDatalist();
      const matched = resolveMatchedChapter(state.timer.subject, state.timer.chapter);
      state.timer.chapterId = matched ? matched.chapterId : "";
      proctorDetectedSubject = null;
      renderProctorSubjectChip();
      saveState();
      renderTimerUI();
      showToast(`Switched session subject to ${nextSub}.`);
    });
  }

  if (els.btnProctorSubjectDismiss) {
    els.btnProctorSubjectDismiss.addEventListener("click", () => {
      if (proctorDetectedSubject && proctorDetectedSubject.subject) {
        proctorDismissedSubjects.add(proctorDetectedSubject.subject.trim().toLowerCase());
      }
      renderProctorSubjectChip();
    });
  }

  // Init
  undoMgr = window.GateShared
    ? window.GateShared.createUndoManager({
        getSnapshot: () => JSON.stringify(state),
        applySnapshot: (snap) => {
          const clean = sanitizeTrackerState(JSON.parse(snap));
          if (clean) {
            // Find any session IDs removed by this Undo so linked Brain Dump syllabus notes revert atomically
            const afterIds = new Set();
            for (const dayEntry of Object.values(clean.logs || {})) {
              for (const s of (dayEntry.sessions || [])) {
                if (s && s.id) afterIds.add(s.id);
              }
            }
            const removedIds = [];
            for (const dayEntry of Object.values(state.logs || {})) {
              for (const s of (dayEntry.sessions || [])) {
                if (s && s.id && !afterIds.has(s.id)) removedIds.push(s.id);
              }
            }
            state = clean;
            saveState();
            removePinnedNotesForIds(removedIds);
            populateSubjectSelects();
            render();
          }
        },
        buttonEl: els.btnUndo,
        toastEl: els.toast,
        showToastFn: showToast,
      })
    : { push: () => {}, showUndoToast: showToast };

  els.manualDate.value = getTodayKey();
  populateSubjectSelects();

  // Handle cross-page deep link from "Start Session" (?start=1&subject=...&chapter=...&mode=pomo50)
  const qp = new URLSearchParams(location.search);
  if (qp.get("subject") || qp.get("chapter") || qp.get("mode")) {
    applySessionPreset(
      (qp.get("subject") || "").slice(0, 64),
      (qp.get("chapter") || "").slice(0, 120),
      qp.get("mode") || state.timer.mode,
      qp.get("start") === "1"
    );
    if (window.history && window.history.replaceState) {
      window.history.replaceState({}, document.title, location.pathname);
    }
  }

  render();
  hydrateProctorLogOnInit();
  renderProctorUI();
  if (proctorEnabled) {
    pollProctorOnce();
  }
  if (qp.get("open") === "review" && els.btnWeeklyReview) {
    els.btnWeeklyReview.click();
    if (window.history && window.history.replaceState) {
      window.history.replaceState({}, document.title, location.pathname + location.hash);
    }
  } else if (qp.get("action") === "focus" && els.btnTimerToggle) {
    const panel = els.btnTimerToggle.closest(".timer-panel") || els.btnTimerToggle;
    setTimeout(() => {
      panel.scrollIntoView({ behavior: "smooth", block: "center" });
      els.btnTimerToggle.focus({ preventScroll: true });
    }, 60);
    if (window.history && window.history.replaceState) {
      window.history.replaceState({}, document.title, location.pathname + location.hash);
    }
  }
  if (state.timer.running && !isBreakActive()) {
    acquireWakeLock();
  }
  setInterval(() => {
    if (state.timer.running || isBreakActive() || Number(state.timer.breakUntilMs) > 0) {
      updateClockDisplay();
      const elapsed = getElapsedTimerMs();
      if (elapsed >= 1000) {
        els.btnTimerSave.disabled = false;
        els.btnTimerDiscard.disabled = false;
        if (els.btnZenSave) els.btnZenSave.disabled = false;
      }
    }
  }, 1000);
})();
