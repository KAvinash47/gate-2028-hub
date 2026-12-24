(() => {
  "use strict";

  const STORAGE_KEY = "gate_2028_syllabus_v1";
  const BACKUP_KEY = "gate_2028_syllabus_v1_bak";
  const PLANNER_STORAGE_KEY = "gate_2028_planner_state_v1";

  // Maps Syllabus subject ID -> matching Planner subject ID(s) for live calendar order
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

  // Fallback order matching the locked Dec '26 -> Oct '27 roadmap
  const FALLBACK_ORDER = [
    "cn", "cds", "dm", "em", "dl", "algo", "dbms", "coa", "toc", "os", "cd", "ga", "eng",
  ];

  function getPlannerOrderMap() {
    const orderMap = {};
    try {
      const raw = localStorage.getItem(PLANNER_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.months)) {
          const idToInfo = {};
          parsed.months.forEach((m, mi) => {
            (m.slots || []).forEach((sid, si) => {
              if (sid && !idToInfo[sid]) {
                idToInfo[sid] = { idx: mi * 2 + si, label: m.label.replace(" 20", " '") };
              }
            });
          });
          Object.entries(PLANNER_ID_MAP).forEach(([sylId, plannerIds]) => {
            const matches = plannerIds.map((pid) => idToInfo[pid]).filter(Boolean).sort((a, b) => a.idx - b.idx);
            if (matches.length > 0) {
              const labels = [...new Set(matches.map((x) => x.label))];
              orderMap[sylId] = {
                idx: matches[0].idx,
                label: labels.length === 1 ? labels[0] : `${labels[0]} & ${labels[1]}`,
              };
            }
          });
        }
      }
    } catch {
      // Fallback safely
    }
    return orderMap;
  }

  // Priority levels (user-editable per chapter!)
  const LEVELS = {
    red: { label: "Official", short: "Official", desc: "In GATE '27 PDF", dot: "dot-red" },
    amber: { label: "Medium", short: "Medium", desc: "Support / implied", dot: "dot-amber" },
    blue: { label: "Low", short: "Low", desc: "Foundation / PYQ", dot: "dot-blue" },
    green: { label: "Easy", short: "Easy", desc: "Quick scoring", dot: "dot-green" },
    grey: { label: "Extra '27", short: "Extra '27", desc: "Dropped / skip", dot: "dot-grey" },
  };
  const LEVEL_ORDER = ["red", "amber", "blue", "green", "grey"];

  const SR_INTERVALS = [1, 3, 7, 16, 35];
  const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
  const MAX_FORMULAS_PER_CH = 30;
  const MAX_LINKED_MOCKS = 50;

  function ch(id, title, level = "red") {
    return {
      id,
      title,
      level,
      tag: level === "grey" ? "dropped" : "core",
      lec: false,
      notes: false,
      pyq: false,
      note: "",
      formulaNotes: [],
      linkedMockIds: [],
      needsReview: false,
      mockMistakeCount: 0,
      completedAt: "",
      srs: null,
    };
  }

  function sanitizeFormulaNote(raw, idx = 0) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    for (const k of Object.keys(raw)) {
      if (FORBIDDEN_KEYS.has(k)) return null;
    }
    const label = typeof raw.label === "string" ? raw.label.trim().slice(0, 80) : "";
    const content = typeof raw.content === "string" ? raw.content.trim().slice(0, 400) : "";
    if (!label && !content) return null;
    const rawId = typeof raw.id === "string" ? raw.id.trim().slice(0, 64) : "";
    const id = rawId && !FORBIDDEN_KEYS.has(rawId) && SAFE_ID_RE.test(rawId)
      ? rawId
      : `fn-${Date.now()}-${idx}`;
    const pyqRef = typeof raw.pyqRef === "string" ? raw.pyqRef.trim().slice(0, 40) : "";
    return {
      id,
      label,
      content,
      pyqRef,
      pinned: Boolean(raw.pinned),
    };
  }

  function todayKey() {
    if (window.GateShared) return window.GateShared.toDateKey();
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function addDaysKey(baseKey, days) {
    if (window.GateShared) return window.GateShared.addDaysToKey(baseKey, days);
    const [y, m, d] = baseKey.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() + days);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  }

  function daysAgo(dateKey) {
    if (!SAFE_DATE_RE.test(String(dateKey || ""))) return null;
    if (window.GateShared) return Math.max(0, window.GateShared.daysBetween(dateKey, todayKey()));
    return 0;
  }

  function sanitizeSrs(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const box = Number(raw.box);
    const lapses = Number(raw.lapses);
    const hardCount = Number(raw.hardCount);
    return {
      box: Number.isFinite(box) ? Math.max(0, Math.min(SR_INTERVALS.length - 1, Math.round(box))) : 0,
      nextReview: typeof raw.nextReview === "string" && SAFE_DATE_RE.test(raw.nextReview) ? raw.nextReview : "",
      lastReviewed: typeof raw.lastReviewed === "string" && SAFE_DATE_RE.test(raw.lastReviewed) ? raw.lastReviewed : "",
      lapses: Number.isFinite(lapses) ? Math.max(0, Math.min(99, Math.round(lapses))) : 0,
      hardCount: Number.isFinite(hardCount) ? Math.max(0, Math.min(99, Math.round(hardCount))) : 0,
    };
  }

  function isChapterDue(c, tk) {
    return Boolean(c.needsReview || (c.srs && c.srs.nextReview && c.srs.nextReview <= tk));
  }

  function isChapterWeak(c) {
    return Boolean(
      c.needsReview
      || (Array.isArray(c.linkedMockIds) && c.linkedMockIds.length > 0)
      || (c.srs && ((c.srs.lapses || 0) + (c.srs.hardCount || 0) >= 2))
    );
  }

  function countVaultItems() {
    let total = 0;
    for (const sub of state.subjects) {
      for (const c of sub.chapters || []) {
        if (Array.isArray(c.formulaNotes)) total += c.formulaNotes.length;
        if (typeof c.note === "string" && c.note.trim()) total += 1;
      }
    }
    return total;
  }

  function createDefaultState() {
    return {
      subjects: [
        {
          id: "cds",
          name: "C Programming & Data Structures",
          marks: 12,
          tier: "tier1",
          open: false,
          chapters: [
            ch("cds-1", "Basics of C Programming & Storage Classes", "red"),
            ch("cds-2", "Pointers", "red"),
            ch("cds-3", "Pointers, 3D Arrays & Strings", "red"),
            ch("cds-4", "Structures, Unions & Arrays", "red"),
            ch("cds-5", "Recursion", "red"),
            ch("cds-6", "Linked Lists", "red"),
            ch("cds-7", "Stacks", "red"),
            ch("cds-8", "Queues", "red"),
            ch("cds-9", "Trees & Binary Search Trees (BST)", "red"),
            ch("cds-10", "Binary Heaps & Graphs (GATE 2027 Core)", "red"),
          ],
        },
        {
          id: "coa",
          name: "COA",
          marks: 10,
          tier: "tier2",
          open: false,
          chapters: [
            ch("coa-1", "Data Representation & Unsigned Arithmetic", "amber"),
            ch("coa-2", "Floating Point Data (IEEE 754)", "amber"),
            ch("coa-3", "Computer Architecture Basics", "blue"),
            ch("coa-4", "Memory Chip Design", "amber"),
            ch("coa-5", "Memory Interfacing & Bus Structure", "red"),
            ch("coa-6", "Instruction Formats & Execution Sequence", "red"),
            ch("coa-7", "Addressing Modes & Instruction Set", "red"),
            ch("coa-8", "Interrupt Cycle & DMA", "red"),
            ch("coa-9", "RISC vs CISC & Register Set", "amber"),
            ch("coa-10", "Control Unit Design (Hardwired & Microprogrammed)", "red"),
            ch("coa-11", "ALU Design & CPU Performance Analysis", "red"),
            ch("coa-12", "Instruction Pipelining & Hazards", "red"),
            ch("coa-13", "Memory Organization & Hierarchy", "red"),
            ch("coa-14", "Cache Memory & Mapping", "red"),
          ],
        },
        {
          id: "ga",
          name: "General Aptitude (Quant & Reasoning)",
          marks: 10,
          tier: "tier2",
          open: false,
          chapters: [
            ch("ga-1", "Number System", "red"),
            ch("ga-2", "Set Theory & Analytic Ability", "red"),
            ch("ga-3", "Calendar & Remainders", "amber"),
            ch("ga-4", "Percentages, Profit, Loss & Discount", "red"),
            ch("ga-5", "Time & Work", "amber"),
            ch("ga-6", "Logical Reasoning & Deductions", "red"),
            ch("ga-7", "Algebra & Directions", "amber"),
            ch("ga-8", "Seating Arrangement & Blood Relations", "amber"),
            ch("ga-9", "Time, Speed & Distance", "amber"),
            ch("ga-10", "Data Interpretation (Charts, Tables & Maps)", "red"),
            ch("ga-11", "Mixtures, Ratio & Proportion", "red"),
            ch("ga-12", "Clocks & Simple / Compound Interest", "amber"),
            ch("ga-13", "Number Series & Spatial Geometry", "red"),
            ch("ga-14", "Geometry & Mensuration", "red"),
            ch("ga-15", "Permutations & Combinations", "red"),
          ],
        },
        {
          id: "cn",
          name: "Computer Networks (CN)",
          marks: 8,
          tier: "tier1",
          open: true,
          chapters: [
            ch("cn-1", "Basics of Networking & Principles of Layering", "red"),
            ch("cn-2", "Transmission Fundamentals & Delay", "red"),
            ch("cn-3", "Classful Addressing", "amber"),
            ch("cn-4", "Subnetting", "red"),
            ch("cn-5", "Classless Addressing (CIDR)", "red"),
            ch("cn-6", "Practical Cases of Networking", "blue"),
            ch("cn-7", "Flow Control — Stop-and-Wait ARQ", "red"),
            ch("cn-8", "Flow Control — Go-Back-N ARQ", "red"),
            ch("cn-9", "Flow Control — Selective Repeat ARQ", "red"),
            ch("cn-10", "Special Cases of Flow Control", "red"),
            ch("cn-11", "Error Control — Hamming Code", "amber"),
            ch("cn-12", "Error Detection — Parity, Checksum & CRC", "red"),
            ch("cn-13", "Framing Techniques", "grey"),
            ch("cn-14", "Pure & Slotted ALOHA", "red"),
            ch("cn-15", "MAC Protocols, CSMA/CA & IEEE 802.3 Ethernet", "red"),
            ch("cn-16", "IPv4 Protocol & Fragmentation", "red"),
            ch("cn-17", "ICMP Protocol", "grey"),
            ch("cn-18", "Basic & Distance Vector Routing", "red"),
            ch("cn-19", "Link State & Path Vector Routing", "red"),
            ch("cn-20", "TCP Protocol Header & Connection Management", "red"),
            ch("cn-21", "TCP Congestion Control Policies", "red"),
            ch("cn-22", "Traffic Shaping & Queueing", "amber"),
            ch("cn-23", "Circuit, Packet & Virtual Circuit Switching + Performance", "red"),
            ch("cn-24", "Networking Devices & NAT", "red"),
            ch("cn-25", "FTP Protocol", "grey"),
            ch("cn-26", "DNS", "red"),
            ch("cn-27", "HTTP Protocol & Socket API", "red"),
            ch("cn-28", "CN Practice Questions (CPQ 1–6)", "blue"),
          ],
        },
        {
          id: "dm",
          name: "Discrete Mathematics (DM)",
          marks: 8,
          tier: "tier2",
          open: false,
          chapters: [
            ch("dm-1", "Propositional Logic", "red"),
            ch("dm-2", "Tautology & Arguments", "red"),
            ch("dm-3", "Predicate & First-Order Logic", "red"),
            ch("dm-4", "Set Theory, Relations & Partial Orders", "red"),
            ch("dm-5", "Lattices & Functions", "red"),
            ch("dm-6", "Groups & Monoids", "red"),
            ch("dm-7", "Graph Theory (Connectivity, Matching, Colouring)", "red"),
            ch("dm-8", "Generating Functions", "red"),
            ch("dm-9", "PIE & Combinations with Repetition", "red"),
            ch("dm-10", "Derangements & Pigeonhole Principle", "red"),
            ch("dm-11", "Recurrence Relations", "red"),
            ch("dm-12", "DM Practice Questions (CPQ)", "blue"),
          ],
        },
        {
          id: "algo",
          name: "Algorithms",
          marks: 8,
          tier: "tier1",
          open: false,
          chapters: [
            ch("al-1", "Asymptotic Worst-Case Time & Space Complexity", "red"),
            ch("al-2", "Searching, Hashing & Recurrence Solving", "red"),
            ch("al-3", "Sorting Algorithms", "red"),
            ch("al-4", "Divide-and-Conquer & Strassen's Matrix Multiplication", "red"),
            ch("al-5", "Greedy Algorithms & Knapsack Problem", "red"),
            ch("al-6", "Dynamic Programming", "red"),
            ch("al-7", "Graph Traversals (BFS/DFS) & Connected Components", "red"),
            ch("al-8", "Minimum Spanning Trees (Kruskal / Prim)", "red"),
            ch("al-9", "Shortest Paths (Dijkstra / Bellman-Ford / Floyd-Warshall)", "red"),
          ],
        },
        {
          id: "dbms",
          name: "Databases (DBMS)",
          marks: 7,
          tier: "tier1",
          open: false,
          chapters: [
            ch("db-1", "Introduction to DBMS & Keys (Foreign Key)", "red"),
            ch("db-2", "Candidate Key Finding & FD Set Equality", "red"),
            ch("db-3", "Canonical Cover", "red"),
            ch("db-4", "Lossless Join & Dependency Preserving Decomposition", "red"),
            ch("db-5", "Normalization & Normal Forms (1NF–BCNF)", "red"),
            ch("db-6", "Relational Algebra & Tuple Calculus", "red"),
            ch("db-7", "SQL Queries", "red"),
            ch("db-8", "ER Model & Integrity Constraints", "red"),
            ch("db-9", "File Organization & Indexing Types", "red"),
            ch("db-10", "B Tree & B+ Tree Indexing", "red"),
            ch("db-11", "Transactions & ACID Properties", "red"),
            ch("db-12", "Serializability & Schedules", "red"),
            ch("db-13", "Locking Protocols (2PL)", "red"),
            ch("db-14", "Timestamp Ordering Protocol", "red"),
          ],
        },
        {
          id: "em",
          name: "Engineering Mathematics",
          marks: 7,
          tier: "tier2",
          open: false,
          chapters: [
            ch("em-1", "Linear Algebra — Matrices, Determinants & Systems", "red"),
            ch("em-2", "Linear Algebra — Rank, Eigenvalues & LU Decomposition", "red"),
            ch("em-3", "Linear Algebra PYQs", "blue"),
            ch("em-4", "Calculus — Limits, Continuity & Differentiability", "red"),
            ch("em-5", "Mean Value Theorems", "red"),
            ch("em-6", "Maxima & Minima", "red"),
            ch("em-7", "Integration", "red"),
            ch("em-8", "Probability & Random Variables", "red"),
            ch("em-9", "Distributions (Uniform, Normal, Exp, Poisson, Binomial)", "red"),
            ch("em-10", "Differential Equations", "grey"),
            ch("em-11", "Vector Calculus", "grey"),
            ch("em-12", "Numerical Methods & Complex Variables", "grey"),
          ],
        },
        {
          id: "os",
          name: "Operating Systems (OS)",
          marks: 7,
          tier: "tier1",
          open: false,
          chapters: [
            ch("os-1", "OS Basics, System Calls, Processes & Threads", "red"),
            ch("os-2", "CPU & I/O Scheduling", "red"),
            ch("os-3", "IPC, Concurrency & Synchronization", "red"),
            ch("os-4", "Deadlocks", "red"),
            ch("os-5", "Paging & Multi-Level Page Tables", "red"),
            ch("os-6", "Memory Management", "red"),
            ch("os-7", "Virtual Memory & Page Replacement", "red"),
            ch("os-8", "File Systems & Disk Scheduling", "red"),
            ch("os-9", "OS Practice Questions (CPQ)", "blue"),
          ],
        },
        {
          id: "toc",
          name: "Theory of Computation (TOC)",
          marks: 7,
          tier: "tier3",
          open: false,
          chapters: [
            ch("tc-1", "Finite Automata (DFA / NFA / Mealy / Moore)", "red"),
            ch("tc-2", "Regular Expressions & Equivalence", "red"),
            ch("tc-3", "Regular Languages, Closure & Pumping Lemma", "red"),
            ch("tc-4", "Myhill-Nerode Theorem & State Minimization", "red"),
            ch("tc-5", "Context-Free Grammars (CFG) & Normal Forms", "red"),
            ch("tc-6", "Push-Down Automata (PDA)", "red"),
            ch("tc-7", "Context-Free Languages & Pumping Lemma", "red"),
            ch("tc-8", "Turing Machines & Chomsky Hierarchy", "red"),
            ch("tc-9", "Decidability, Undecidability & Rice's Theorem", "red"),
          ],
        },
        {
          id: "dl",
          name: "Digital Logic (DL)",
          marks: 6,
          tier: "tier3",
          open: false,
          chapters: [
            ch("dl-1", "Boolean Algebra Basics & Algebraic Minimization", "red"),
            ch("dl-2", "Karnaugh Map (K-Map) & Tabular Method", "red"),
            ch("dl-3", "Logic Gates & Canonical Forms", "red"),
            ch("dl-4", "Combinational Circuits (MUX, Adder, Decoder)", "red"),
            ch("dl-5", "Sequential Circuits (Flip-Flops & Latches)", "red"),
            ch("dl-6", "Counters & Shift Registers", "red"),
            ch("dl-7", "Number Representation & Fixed/Floating Arithmetic", "red"),
          ],
        },
        {
          id: "cd",
          name: "Compiler Design",
          marks: 5,
          tier: "tier3",
          open: false,
          chapters: [
            ch("cd-1", "Basics & Phases of Compiler", "red"),
            ch("cd-2", "Lexical Analysis", "red"),
            ch("cd-3", "Syntax Analysis & Ambiguity", "red"),
            ch("cd-4", "Parsing — Brute Force, FIRST & FOLLOW, LL(1)", "red"),
            ch("cd-5", "Shift-Reduce & Operator Precedence Parsing", "red"),
            ch("cd-6", "LR(0) & SLR(1) Parsing", "red"),
            ch("cd-7", "CLR(1) & LALR(1) Parsing", "red"),
            ch("cd-8", "Syntax-Directed Translation (SDT)", "red"),
            ch("cd-9", "Intermediate Code Generation (ICG)", "red"),
            ch("cd-10", "Runtime Environments & Code Optimization (Data Flow)", "red"),
          ],
        },
        {
          id: "eng",
          name: "English (Verbal Aptitude)",
          marks: 5,
          tier: "tier2",
          open: false,
          chapters: [
            ch("en-1", "Grammar — Tenses & Verb-Noun Agreement", "red"),
            ch("en-2", "Articles, Prepositions, Adjectives & Conjunctions", "red"),
            ch("en-3", "Vocabulary, Idioms & Phrases in Context", "red"),
            ch("en-4", "Sentence Correction & Completion", "amber"),
            ch("en-5", "Reading & Comprehension", "red"),
            ch("en-6", "Narrative Sequencing (Para Jumbles)", "red"),
          ],
        },
      ],
    };
  }

  function buildDefaultLevelMap() {
    const map = {};
    createDefaultState().subjects.forEach((s) => {
      s.chapters.forEach((c) => {
        map[c.id] = c.level;
      });
    });
    return map;
  }

  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

  function sanitizeSyllabusState(parsed, defaultLevels) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (!Array.isArray(parsed.subjects) || parsed.subjects.length === 0) return null;
    const subjects = parsed.subjects
      .slice(0, 60)
      .filter((sub) => sub && typeof sub === "object" && !Array.isArray(sub)
        && typeof sub.id === "string" && !FORBIDDEN_KEYS.has(sub.id) && sub.id.length <= 64
        && typeof sub.name === "string" && sub.name.trim().length > 0)
      .map((sub) => ({
        id: sub.id,
        name: sub.name.slice(0, 64),
        marks: Number.isFinite(Number(sub.marks)) ? Math.max(0, Math.min(100, Number(sub.marks))) : 0,
        tier: ["tier1", "tier2", "tier3"].includes(sub.tier) ? sub.tier : "tier1",
        open: Boolean(sub.open),
        chapters: Array.isArray(sub.chapters)
          ? sub.chapters
              .slice(0, 200)
              .filter((item) => item && typeof item === "object" && !Array.isArray(item)
                && typeof item.id === "string" && !FORBIDDEN_KEYS.has(item.id) && item.id.length <= 64
                && typeof item.title === "string" && item.title.trim().length > 0)
              .map((item) => {
                const lvl = LEVELS[item.level]
                  ? item.level
                  : (defaultLevels[item.id] || (item.tag === "dropped" ? "grey" : "red"));
                const rawFormulas = Array.isArray(item.formulaNotes) ? item.formulaNotes.slice(0, MAX_FORMULAS_PER_CH) : [];
                const formulaNotes = [];
                for (let fi = 0; fi < rawFormulas.length; fi++) {
                  const cleanFn = sanitizeFormulaNote(rawFormulas[fi], fi);
                  if (cleanFn) formulaNotes.push(cleanFn);
                }
                const rawLinked = Array.isArray(item.linkedMockIds) ? item.linkedMockIds : [];
                const linkedMockIds = [...new Set(
                  rawLinked.filter((mid) => typeof mid === "string" && !FORBIDDEN_KEYS.has(mid) && SAFE_ID_RE.test(mid))
                )].slice(-MAX_LINKED_MOCKS);
                const mmc = Number(item.mockMistakeCount);
                return {
                  id: item.id,
                  title: item.title.slice(0, 140),
                  level: lvl,
                  tag: lvl === "grey" ? "dropped" : "core",
                  lec: Boolean(item.lec),
                  notes: Boolean(item.notes),
                  pyq: Boolean(item.pyq),
                  note: typeof item.note === "string" ? item.note.slice(0, 500) : "",
                  formulaNotes,
                  linkedMockIds,
                  needsReview: Boolean(item.needsReview),
                  mockMistakeCount: Number.isFinite(mmc) ? Math.max(0, Math.min(99, Math.round(mmc))) : linkedMockIds.length,
                  completedAt: typeof item.completedAt === "string" && SAFE_DATE_RE.test(item.completedAt) ? item.completedAt : "",
                  srs: sanitizeSrs(item.srs),
                };
              })
          : [],
      }));
    return subjects.length > 0 ? { subjects } : null;
  }

  function loadState() {
    const defaultLevels = buildDefaultLevelMap();
    for (const key of [STORAGE_KEY, BACKUP_KEY]) {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const clean = sanitizeSyllabusState(JSON.parse(raw), defaultLevels);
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
  let activeFilter = "all";
  let activeLevelFilter = "all";
  let activeSort = "roadmap";
  let searchQuery = "";
  let vaultSubjectFilter = "all";
  let vaultPinnedOnly = false;
  let toastTimer = null;
  let popoverTargetChapter = null;
  let openNoteIds = new Set();
  let undoMgr = null;

  const els = {
    btnUndo: document.getElementById("btn-undo"),
    kpiOverallPct: document.getElementById("kpi-overall-pct"),
    kpiChaptersDone: document.getElementById("kpi-chapters-done"),
    meterOverall: document.getElementById("meter-overall"),
    kpiMarksCovered: document.getElementById("kpi-marks-covered"),
    kpiMarksTotal: document.getElementById("kpi-marks-total"),
    meterMarks: document.getElementById("meter-marks"),
    kpiMarksNote: document.getElementById("kpi-marks-note"),
    kpiLecPct: document.getElementById("kpi-lec-pct"),
    kpiNotesPct: document.getElementById("kpi-notes-pct"),
    meterLec: document.getElementById("meter-lec"),
    kpiPyqNote: document.getElementById("kpi-pyq-note"),
    kpiSubsDone: document.getElementById("kpi-subs-done"),
    kpiSubsTotal: document.getElementById("kpi-subs-total"),
    meterSubs: document.getElementById("meter-subs"),
    kpiRemainingNote: document.getElementById("kpi-remaining-note"),
    searchInput: document.getElementById("search-input"),
    sortSelect: document.getElementById("sort-select"),
    priorityFilters: document.getElementById("priority-filters"),
    levelPopover: document.getElementById("level-popover"),
    btnExpandAll: document.getElementById("btn-expand-all"),
    btnCollapseAll: document.getElementById("btn-collapse-all"),
    btnPrintBooklet: document.getElementById("btn-print-booklet"),
    printBookletHeader: document.getElementById("print-booklet-header"),
    formulaVaultSection: document.getElementById("formula-vault-section"),
    subjectsList: document.getElementById("subjects-list"),
    saveIndicator: document.getElementById("save-indicator"),
    footerEcho: document.getElementById("footer-echo"),
    btnExport: document.getElementById("btn-export"),
    inputImport: document.getElementById("input-import"),
    btnReset: document.getElementById("btn-reset"),
    btnConfirmReset: document.getElementById("btn-confirm-reset"),
    btnAddSubject: document.getElementById("btn-add-subject"),
    modalSubject: document.getElementById("modal-subject"),
    modalSubjectTitle: document.getElementById("modal-subject-title"),
    formSubject: document.getElementById("form-subject"),
    subEditId: document.getElementById("sub-edit-id"),
    subName: document.getElementById("sub-name"),
    subMarks: document.getElementById("sub-marks"),
    subTier: document.getElementById("sub-tier"),
    btnDelSubject: document.getElementById("btn-del-subject"),
    modalReset: document.getElementById("modal-reset"),
    toast: document.getElementById("toast"),
  };

  function saveState(skipCloud = false) {
    try {
      const serialized = JSON.stringify(state);
      localStorage.setItem(STORAGE_KEY, serialized);
      localStorage.setItem(BACKUP_KEY, serialized);
      els.saveIndicator.textContent = "Saved locally";
      if (!skipCloud && window.GateSync) window.GateSync.push("syllabus", state);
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
    }, 2600);
  }

  function pushUndo(label) {
    if (undoMgr) undoMgr.push(label);
  }

  function findChapterById(subId, chId) {
    const sub = state.subjects.find((s) => s.id === subId);
    if (!sub) return { sub: null, chapter: null };
    const chapter = sub.chapters.find((c) => c.id === chId) || null;
    return { sub, chapter };
  }

  function applySrsRating(chapter, rating) {
    const tk = todayKey();
    if (!chapter.srs) {
      chapter.srs = { box: 0, nextReview: tk, lastReviewed: "", lapses: 0, hardCount: 0 };
    }
    const srs = chapter.srs;
    let nextBox = srs.box || 0;
    if (rating === "again") {
      nextBox = 0;
      srs.lapses = Math.min(99, (srs.lapses || 0) + 1);
    } else if (rating === "hard") {
      nextBox = Math.max(0, nextBox);
      srs.hardCount = Math.min(99, (srs.hardCount || 0) + 1);
    } else if (rating === "good") {
      nextBox = Math.min(SR_INTERVALS.length - 1, nextBox + 1);
    } else if (rating === "easy") {
      nextBox = Math.min(SR_INTERVALS.length - 1, nextBox + 2);
    }
    srs.box = nextBox;
    srs.lastReviewed = tk;
    chapter.needsReview = false;
    const waitDays = rating === "again" ? 1 : rating === "hard" ? Math.max(1, Math.round(SR_INTERVALS[nextBox] * 0.7)) : SR_INTERVALS[nextBox];
    srs.nextReview = addDaysKey(tk, waitDays);
    saveState();
    render();
    showToast(`Next review for "${chapter.title}" in ${waitDays}d.`);
  }

  function fmtNum(val, dec = 1) {
    const n = Number(val) || 0;
    return n.toFixed(dec).replace(/\.0$/, "");
  }

  function isChapterDone(c) {
    return c.lec && c.notes && c.pyq;
  }

  function getSubjectStats(sub) {
    const total = sub.chapters.length;
    if (total === 0) {
      return { total: 0, doneCh: 0, checksDone: 0, checksTotal: 0, lecDone: 0, notesDone: 0, pyqDone: 0, pct: 0, earnedMarks: 0, redCount: 0 };
    }
    let doneCh = 0;
    let lecDone = 0;
    let notesDone = 0;
    let pyqDone = 0;
    let redCount = 0;
    sub.chapters.forEach((c) => {
      if (c.lec) lecDone++;
      if (c.notes) notesDone++;
      if (c.pyq) pyqDone++;
      if (isChapterDone(c)) doneCh++;
      if (c.level === "red") redCount++;
    });
    const checksTotal = total * 3;
    const checksDone = lecDone + notesDone + pyqDone;
    const pct = Math.round((checksDone / checksTotal) * 100);
    const earnedMarks = (Number(sub.marks) || 0) * (checksDone / checksTotal);
    return { total, doneCh, checksDone, checksTotal, lecDone, notesDone, pyqDone, pct, earnedMarks, redCount };
  }

  function renderPriorityBar() {
    const counts = { red: 0, amber: 0, blue: 0, green: 0, grey: 0 };
    state.subjects.forEach((sub) => {
      sub.chapters.forEach((c) => {
        const lvl = LEVELS[c.level] ? c.level : "red";
        counts[lvl]++;
      });
    });

    els.priorityFilters.innerHTML = "";

    const allBtn = document.createElement("button");
    allBtn.type = "button";
    allBtn.className = `prio-chip${activeLevelFilter === "all" ? " is-active" : ""}`;
    allBtn.textContent = "All levels";
    allBtn.addEventListener("click", () => {
      activeLevelFilter = "all";
      renderPriorityBar();
      renderSubjects();
    });
    els.priorityFilters.appendChild(allBtn);

    LEVEL_ORDER.forEach((key) => {
      const meta = LEVELS[key];
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `prio-chip${activeLevelFilter === key ? " is-active" : ""}`;
      chip.innerHTML = `<span class="prio-dot ${meta.dot}" aria-hidden="true"></span><span>${meta.label}</span><span>(${counts[key]})</span>`;
      chip.addEventListener("click", () => {
        activeLevelFilter = activeLevelFilter === key ? "all" : key;
        renderPriorityBar();
        renderSubjects();
      });
      els.priorityFilters.appendChild(chip);
    });
  }

  function openLevelPopover(anchorBtn, chapterObj) {
    popoverTargetChapter = chapterObj;
    els.levelPopover.innerHTML = "";

    LEVEL_ORDER.forEach((key) => {
      const meta = LEVELS[key];
      const opt = document.createElement("button");
      opt.type = "button";
      opt.className = "level-option";
      opt.innerHTML = `
        <span class="level-option-left">
          <span class="prio-dot ${meta.dot}"></span>
          <span>${meta.label}</span>
        </span>
        <span class="level-option-sub">${chapterObj.level === key ? "Active" : meta.desc}</span>
      `;
      opt.addEventListener("click", (e) => {
        e.stopPropagation();
        chapterObj.level = key;
        chapterObj.tag = key === "grey" ? "dropped" : "core";
        els.levelPopover.hidden = true;
        saveState();
        render();
        showToast(`Set "${chapterObj.title}" to ${meta.label}.`);
      });
      els.levelPopover.appendChild(opt);
    });

    const rect = anchorBtn.getBoundingClientRect();
    els.levelPopover.hidden = false;
    const popW = 204;
    const left = Math.min(window.innerWidth - popW - 12, Math.max(12, rect.left));
    const spaceBelow = window.innerHeight - rect.bottom;
    const top = spaceBelow < 210 ? Math.max(12, rect.top - 196) : rect.bottom + 6;
    els.levelPopover.style.left = `${left}px`;
    els.levelPopover.style.top = `${top}px`;
  }

  document.addEventListener("click", (e) => {
    if (!els.levelPopover.hidden && !e.target.closest("#level-popover, .level-btn")) {
      els.levelPopover.hidden = true;
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !els.levelPopover.hidden) {
      els.levelPopover.hidden = true;
    }
  });

  function renderKPIs() {
    let totalChapters = 0;
    let doneChapters = 0;
    let totalChecks = 0;
    let doneChecks = 0;
    let lecDone = 0;
    let notesDone = 0;
    let pyqDone = 0;
    let totalMarks = 0;
    let coveredMarks = 0;
    let subsDone = 0;
    let dueCount = 0;
    let weakCount = 0;
    const tk = todayKey();

    state.subjects.forEach((sub) => {
      const st = getSubjectStats(sub);
      totalChapters += st.total;
      doneChapters += st.doneCh;
      totalChecks += st.checksTotal;
      doneChecks += st.checksDone;
      lecDone += st.lecDone;
      notesDone += st.notesDone;
      pyqDone += st.pyqDone;
      totalMarks += Number(sub.marks) || 0;
      coveredMarks += st.earnedMarks;
      if (st.total > 0 && st.checksDone === st.checksTotal) subsDone++;
      sub.chapters.forEach((c) => {
        if (isChapterDue(c, tk)) dueCount++;
        if (isChapterWeak(c)) weakCount++;
      });
    });

    const dueTab = document.querySelector('.filter-tab[data-filter="due"]');
    if (dueTab) dueTab.textContent = `Due Today (${dueCount})`;
    const weakTab = document.querySelector('.filter-tab[data-filter="weak"]');
    if (weakTab) weakTab.textContent = `Weak Spots (${weakCount})`;
    const vaultTab = document.querySelector('.filter-tab[data-filter="vault"]');
    if (vaultTab) vaultTab.textContent = `Formula Vault (${countVaultItems()})`;

    const overallPct = totalChecks > 0 ? Math.round((doneChecks / totalChecks) * 100) : 0;
    const lecPct = totalChapters > 0 ? Math.round((lecDone / totalChapters) * 100) : 0;
    const notesPct = totalChapters > 0 ? Math.round((notesDone / totalChapters) * 100) : 0;
    const pyqPct = totalChapters > 0 ? Math.round((pyqDone / totalChapters) * 100) : 0;

    els.kpiOverallPct.textContent = `${overallPct}%`;
    els.kpiChaptersDone.textContent = `${doneChapters} / ${totalChapters} ch`;
    els.meterOverall.style.transform = `scaleX(${overallPct / 100})`;

    els.kpiMarksCovered.textContent = coveredMarks.toFixed(1);
    els.kpiMarksTotal.textContent = `/ ${fmtNum(totalMarks)}m`;
    els.meterMarks.style.transform = `scaleX(${totalMarks > 0 ? Math.min(1, coveredMarks / totalMarks) : 0})`;
    els.kpiMarksNote.textContent = `${fmtNum(Math.max(0, totalMarks - coveredMarks))} marks remaining`;

    els.kpiLecPct.textContent = `${lecPct}%`;
    els.kpiNotesPct.textContent = `${notesPct}%`;
    els.meterLec.style.transform = `scaleX(${lecPct / 100})`;
    els.kpiPyqNote.textContent = `PYQs solved: ${pyqPct}% (${pyqDone}/${totalChapters})`;

    els.kpiSubsDone.textContent = String(subsDone);
    els.kpiSubsTotal.textContent = `/ ${state.subjects.length}`;
    els.meterSubs.style.transform = `scaleX(${state.subjects.length > 0 ? subsDone / state.subjects.length : 0})`;
    els.kpiRemainingNote.textContent = `${totalChapters - doneChapters} chapters left`;

    els.footerEcho.textContent = `${doneChecks} / ${totalChecks} checks completed`;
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

  function checkIconSvg() {
    return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
  }

  function renderSubjects() {
    els.subjectsList.innerHTML = "";
    const q = searchQuery.trim().toLowerCase();
    const plannerOrder = getPlannerOrderMap();
    const tk = todayKey();
    const activity = window.GateShared ? window.GateShared.computeChapterActivityMap() : { byChapter: {}, bySubject: {} };
    const normTitle = window.GateShared ? window.GateShared.normalizeTitle : (x) => String(x || "").toLowerCase();

    const sorted = [...state.subjects].sort((a, b) => {
      if (activeSort === "roadmap") {
        const oa = plannerOrder[a.id]?.idx ?? (1000 + Math.max(0, FALLBACK_ORDER.indexOf(a.id)));
        const ob = plannerOrder[b.id]?.idx ?? (1000 + Math.max(0, FALLBACK_ORDER.indexOf(b.id)));
        if (oa !== ob) return oa - ob;
        return FALLBACK_ORDER.indexOf(a.id) - FALLBACK_ORDER.indexOf(b.id);
      }
      if (activeSort === "marks-desc") return (Number(b.marks) || 0) - (Number(a.marks) || 0);
      if (activeSort === "marks-asc") return (Number(a.marks) || 0) - (Number(b.marks) || 0);
      if (activeSort === "pct-asc") return getSubjectStats(a).pct - getSubjectStats(b).pct;
      if (activeSort === "pct-desc") return getSubjectStats(b).pct - getSubjectStats(a).pct;
      return a.name.localeCompare(b.name);
    });

    let renderedCount = 0;

    sorted.forEach((sub) => {
      const st = getSubjectStats(sub);
      const subMatches = !q || sub.name.toLowerCase().includes(q);

      const visibleChapters = sub.chapters.filter((c) => {
        if (activeFilter === "due" && !isChapterDue(c, tk)) return false;
        if (activeFilter === "weak" && !isChapterWeak(c)) return false;
        if (activeFilter === "pending" && isChapterDone(c)) return false;
        if (activeFilter === "done" && !isChapterDone(c)) return false;
        if (activeFilter === "core" && c.level === "grey") return false;
        if (activeLevelFilter !== "all" && c.level !== activeLevelFilter) return false;
        if (q && !subMatches && !c.title.toLowerCase().includes(q)) return false;
        return true;
      });

      if (visibleChapters.length === 0 && (q || activeFilter !== "all" || activeLevelFilter !== "all")) return;
      renderedCount++;

      const card = document.createElement("article");
      const forceOpen = Boolean(q) || activeLevelFilter !== "all" || activeFilter === "due" || activeFilter === "weak";
      card.className = `subject-card${sub.open || forceOpen ? " is-open" : ""}`;
      card.dataset.subjectId = sub.id;

      const allDone = st.total > 0 && st.checksDone === st.checksTotal;
      const partial = st.checksDone > 0 && !allDone;

      const monthInfo = plannerOrder[sub.id];
      const monthBadgeHtml = monthInfo
        ? `<span class="month-plan-badge" title="Synced from your Roadmap planner">${escapeHtml(monthInfo.label)}</span>`
        : "";
      const head = document.createElement("div");
      head.className = "subject-head";
      head.innerHTML = `
        <div class="subject-head-left">
          <button type="button" class="master-check${allDone ? " is-checked" : partial ? " is-partial" : ""}" data-action="master" aria-label="Toggle all chapters in ${escapeHtml(sub.name)}">
            ${allDone ? checkIconSvg() : partial ? '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.5"><line x1="5" y1="12" x2="19" y2="12"></line></svg>' : ""}
          </button>
          <div class="subject-title-block">
            <div class="subject-name-line">
              ${monthBadgeHtml}
              <h2 class="subject-name">${escapeHtml(sub.name)}</h2>
              <span class="marks-badge marks-${escapeHtml(sub.tier)}">${fmtNum(sub.marks)} marks</span>
            </div>
            <span class="subject-sub-meta">${st.redCount} official · ${st.doneCh}/${st.total} done · Lec ${st.lecDone}/${st.total} · Notes ${st.notesDone}/${st.total} · PYQ ${st.pyqDone}/${st.total}</span>
          </div>
        </div>
        <div class="subject-progress-col">
          <div class="subject-pct-row">
            <span class="subject-pct-val">${st.pct}%</span>
            <span class="subject-earned">${st.earnedMarks.toFixed(1)} / ${fmtNum(sub.marks)}m</span>
          </div>
          <div class="meter-track" aria-hidden="true">
            <div class="meter-fill ${allDone ? "meter-fill-done" : "meter-fill-signal"}" style="transform: scaleX(${st.pct / 100})"></div>
          </div>
        </div>
        <div class="subject-head-actions">
          <button type="button" class="icon-btn btn-edit-sub" data-action="edit-sub" title="Edit subject name & marks" aria-label="Edit ${escapeHtml(sub.name)}">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 20h9"></path>
              <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
            </svg>
          </button>
          <button type="button" class="icon-btn btn-toggle-open" data-action="toggle-open" aria-label="Expand or collapse ${escapeHtml(sub.name)}">
            <svg class="chevron-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="6 9 12 15 18 9"></polyline>
            </svg>
          </button>
        </div>
      `;

      const body = document.createElement("div");
      body.className = "subject-body";
      body.hidden = !(sub.open || forceOpen);

      const colHead = document.createElement("div");
      colHead.className = "chapter-col-head";
      colHead.innerHTML = `<span>Chapter / Lecture topic &amp; priority</span><span class="col-center">Lec</span><span class="col-center">Notes</span><span class="col-center">PYQ</span><span></span>`;
      body.appendChild(colHead);

      visibleChapters.forEach((c, idx) => {
        const done = isChapterDone(c);
        const lvl = LEVELS[c.level] ? c.level : "red";
        const meta = LEVELS[lvl];
        const due = isChapterDue(c, tk);
        const weak = isChapterWeak(c);
        const drawerOpen = openNoteIds.has(c.id) || due;
        const chAct = activity.byChapter[normTitle(c.title)];
        const lastDate = (c.srs && SAFE_DATE_RE.test(c.srs.lastReviewed) ? c.srs.lastReviewed : "")
          || (chAct ? chAct.lastKey : "");
        const age = lastDate ? daysAgo(lastDate) : null;
        const ageClass = age === null ? "" : age <= 7 ? "age-fresh" : age <= 18 ? "age-warn" : "age-stale";
        const ageHtml = age !== null ? `<span class="age-badge ${ageClass}">${age === 0 ? "today" : `${age}d ago`}</span>` : "";
        const hrsHtml = chAct && chAct.hours > 0 ? `<span class="age-badge age-fresh">${fmtNum(chAct.hours)}h</span>` : "";
        const dueHtml = due ? `<span class="srs-badge">Due</span>` : "";
        const weakHtml = weak ? `<span class="weak-badge">Weak</span>` : "";
        const mockLinkCount = Array.isArray(c.linkedMockIds) ? c.linkedMockIds.length : 0;
        const mockBadgeHtml = mockLinkCount > 0 ? `<span class="mock-link-badge" title="Linked from Mock FLTs">Mock &times;${mockLinkCount}</span>` : "";
        const fNotes = Array.isArray(c.formulaNotes) ? c.formulaNotes : [];
        const formulaBadgeHtml = fNotes.length > 0 ? `<span class="formula-count-pill" title="${fNotes.length} formula(s) saved">${fNotes.length}f</span>` : "";

        const row = document.createElement("div");
        row.className = `chapter-row lvl-row-${lvl}${done ? " is-done" : ""}`;
        row.dataset.chapterId = c.id;
        row.dataset.subjectId = sub.id;

        const srsBarHtml = c.srs
          ? `<div class="srs-rate-bar">
              <span>${due ? "Review due:" : `Next review: ${escapeHtml(c.srs.nextReview || "—")}`} (Box ${c.srs.box + 1}/${SR_INTERVALS.length})</span>
              <button type="button" class="srs-btn srs-btn-again" data-action="srs-rate" data-rating="again">Again</button>
              <button type="button" class="srs-btn srs-btn-hard" data-action="srs-rate" data-rating="hard">Hard</button>
              <button type="button" class="srs-btn srs-btn-good" data-action="srs-rate" data-rating="good">Good</button>
              <button type="button" class="srs-btn srs-btn-easy" data-action="srs-rate" data-rating="easy">Easy</button>
            </div>`
          : "";

        const formulasListHtml = fNotes.length > 0
          ? `<div class="formula-list">${fNotes.map((fn) => `
              <div class="formula-item${fn.pinned ? " is-pinned" : ""}" data-formula-id="${escapeHtml(fn.id)}">
                <div class="formula-item-body">
                  <div class="formula-item-label-row">
                    ${fn.pinned ? `<span class="formula-pin-tag">Pinned</span>` : ""}
                    <span class="formula-item-label">${escapeHtml(fn.label || "Formula / Rule")}</span>
                    ${fn.pyqRef ? `<span class="formula-pyq-ref">${escapeHtml(fn.pyqRef)}</span>` : ""}
                  </div>
                  ${fn.content ? `<div class="formula-item-content">${escapeHtml(fn.content)}</div>` : ""}
                </div>
                <div class="formula-item-actions">
                  <button type="button" class="icon-btn" data-action="toggle-formula-pin" data-formula-id="${escapeHtml(fn.id)}" title="${fn.pinned ? "Unpin" : "Pin to top"}" aria-label="${fn.pinned ? "Unpin" : "Pin"} ${escapeHtml(fn.label || "formula")}">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="${fn.pinned ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 17v5"></path><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"></path></svg>
                  </button>
                  <button type="button" class="icon-btn" data-action="del-formula" data-formula-id="${escapeHtml(fn.id)}" title="Delete formula" aria-label="Delete ${escapeHtml(fn.label || "formula")}">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                  </button>
                </div>
              </div>
            `).join("")}</div>`
          : "";

        const drawerHtml = drawerOpen
          ? `<div class="chapter-sub-drawer">
              ${srsBarHtml}
              <div class="mistake-note-wrap">
                <label class="field-label" style="font-size:0.72rem;">PYQ Mistake Log &amp; Short Notes (${(c.note || "").length}/500)</label>
                <textarea class="mistake-note-input" data-action="mistake-note" maxlength="500" placeholder="Trap formulas, GATE year refs, common mistakes...">${escapeHtml(c.note || "")}</textarea>
              </div>
              <div class="formula-drawer-block">
                <div class="formula-drawer-head">
                  <span class="field-label" style="font-size:0.72rem;">Formula Vault &amp; Trap Rules (${fNotes.length}/${MAX_FORMULAS_PER_CH})</span>
                </div>
                ${formulasListHtml}
                <form class="formula-add-form" data-action="add-formula-form" data-subject-id="${escapeHtml(sub.id)}" data-chapter-id="${escapeHtml(c.id)}">
                  <input type="text" class="input" name="fLabel" maxlength="80" placeholder="Label (e.g. GBN Eff)">
                  <input type="text" class="input" name="fContent" maxlength="400" placeholder="Formula / trap rule...">
                  <input type="text" class="input" name="fPyq" maxlength="40" placeholder="PYQ ref">
                  <label class="formula-pin-check"><input type="checkbox" name="fPinned" checked> Pin</label>
                  <button type="submit" class="btn btn-secondary">Add</button>
                </form>
              </div>
            </div>`
          : "";

        row.innerHTML = `
          <div class="chapter-left">
            <span class="chapter-idx">${idx + 1}.</span>
            <div style="display:flex;flex-direction:column;gap:3px;min-width:0;flex:1;">
              <div class="chapter-meta-inline">
                <span class="chapter-title">${escapeHtml(c.title)}</span>
                <button type="button" class="level-btn lvl-btn-${lvl}" data-action="level-pop" title="Click to change GATE priority color">
                  <span class="prio-dot ${meta.dot}" aria-hidden="true"></span>
                  <span>${meta.short}</span>
                </button>
                ${dueHtml}${weakHtml}${mockBadgeHtml}${formulaBadgeHtml}${hrsHtml}${ageHtml}
              </div>
            </div>
          </div>
          <div class="check-cell">
            <button type="button" class="mini-check${c.lec ? " is-checked" : ""}" data-action="toggle-check" data-field="lec" aria-label="Lecture done: ${escapeHtml(c.title)}" aria-pressed="${c.lec}">${c.lec ? checkIconSvg() : ""}</button>
          </div>
          <div class="check-cell">
            <button type="button" class="mini-check${c.notes ? " is-checked" : ""}" data-action="toggle-check" data-field="notes" aria-label="Notes done: ${escapeHtml(c.title)}" aria-pressed="${c.notes}">${c.notes ? checkIconSvg() : ""}</button>
          </div>
          <div class="check-cell">
            <button type="button" class="mini-check${c.pyq ? " is-checked" : ""}" data-action="toggle-check" data-field="pyq" aria-label="PYQs done: ${escapeHtml(c.title)}" aria-pressed="${c.pyq}">${c.pyq ? checkIconSvg() : ""}</button>
          </div>
          <div class="check-cell" style="gap:2px;">
            <button type="button" class="icon-btn btn-note-toggle${(c.note || fNotes.length > 0) ? " has-note" : ""}" data-action="toggle-note" title="Mistake log & formula vault" aria-label="Notes & formulas for ${escapeHtml(c.title)}" aria-expanded="${drawerOpen}">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="8" y1="13" x2="16" y2="13"></line><line x1="8" y1="17" x2="13" y2="17"></line></svg>
            </button>
            <button type="button" class="icon-btn btn-del-ch" data-action="del-ch" title="Remove chapter" aria-label="Remove ${escapeHtml(c.title)}">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
            </button>
          </div>
          ${drawerHtml}
        `;

        body.appendChild(row);
      });

      // Add chapter inline form (with priority picker!)
      const addForm = document.createElement("form");
      addForm.className = "add-chapter-form";
      addForm.dataset.subjectId = sub.id;
      addForm.innerHTML = `
        <input type="text" class="input add-chapter-input" placeholder="+ Add custom chapter to ${escapeHtml(sub.name)}..." maxlength="90" required>
        <select class="input add-level-select" aria-label="Priority level for new chapter">
          <option value="red">Red: Official</option>
          <option value="amber">Amber: Medium</option>
          <option value="blue">Blue: Low</option>
          <option value="green">Green: Easy</option>
          <option value="grey">Grey: Extra</option>
        </select>
        <button type="submit" class="btn btn-secondary">Add chapter</button>
      `;
      body.appendChild(addForm);

      card.appendChild(head);
      card.appendChild(body);
      els.subjectsList.appendChild(card);
    });

    if (renderedCount === 0) {
      els.subjectsList.innerHTML = `<div class="panel empty-state">No subjects or chapters match your search/filter.</div>`;
    }
  }

  function openSubjectModal(subId = null) {
    const sub = subId ? state.subjects.find((s) => s.id === subId) : null;
    els.modalSubjectTitle.textContent = sub ? `Edit ${sub.name}` : "Add subject";
    els.subEditId.value = sub ? sub.id : "";
    els.subName.value = sub ? sub.name : "";
    els.subMarks.value = sub ? String(sub.marks) : "5";
    els.subTier.value = sub ? sub.tier : "tier1";
    els.btnDelSubject.hidden = !sub;
    els.modalSubject.showModal();
  }

  function renderFormulaVault() {
    if (!els.formulaVaultSection) return;
    const q = searchQuery.trim().toLowerCase();
    const groups = [];
    const subjectsWithItems = [];
    let totalItems = 0;

    state.subjects.forEach((sub) => {
      const items = [];
      (sub.chapters || []).forEach((c) => {
        const fNotes = Array.isArray(c.formulaNotes) ? c.formulaNotes : [];
        fNotes.forEach((fn) => {
          items.push({
            kind: "formula",
            subId: sub.id,
            subName: sub.name,
            chId: c.id,
            chTitle: c.title,
            id: fn.id,
            label: fn.label || "Formula / Rule",
            content: fn.content || "",
            pyqRef: fn.pyqRef || "",
            pinned: Boolean(fn.pinned),
          });
        });
        if (typeof c.note === "string" && c.note.trim()) {
          items.push({
            kind: "mistake-log",
            subId: sub.id,
            subName: sub.name,
            chId: c.id,
            chTitle: c.title,
            id: `note-${c.id}`,
            label: "PYQ Mistake Log",
            content: c.note.trim(),
            pyqRef: "",
            pinned: false,
          });
        }
      });

      if (items.length > 0) {
        subjectsWithItems.push({ id: sub.id, name: sub.name, count: items.length });
      }
      if (vaultSubjectFilter !== "all" && sub.id !== vaultSubjectFilter) return;

      const filtered = items.filter((it) => {
        if (vaultPinnedOnly && !it.pinned) return false;
        if (!q) return true;
        const hay = `${it.subName} ${it.chTitle} ${it.label} ${it.content} ${it.pyqRef}`.toLowerCase();
        return hay.includes(q);
      });
      filtered.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
      if (filtered.length > 0) {
        groups.push({ sub, items: filtered });
        totalItems += filtered.length;
      }
    });

    if (els.printBookletHeader) {
      const todayFormatted = new Date().toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });
      els.printBookletHeader.innerHTML = `
        <h1 class="print-booklet-title">GATE 2028 CS — Formula &amp; Mistake Revision Booklet</h1>
        <p class="print-booklet-meta">Generated ${escapeHtml(todayFormatted)} &middot; ${totalItems} entr${totalItems === 1 ? "y" : "ies"} across ${groups.length} subject${groups.length === 1 ? "" : "s"}${vaultPinnedOnly ? " (Pinned only)" : ""}</p>
      `;
    }

    const chipButtons = [
      `<button type="button" class="prio-chip${vaultSubjectFilter === "all" ? " is-active" : ""}" data-vault-sub="all">All subjects (${subjectsWithItems.reduce((a, x) => a + x.count, 0)})</button>`,
      ...subjectsWithItems.map((s) => `<button type="button" class="prio-chip${vaultSubjectFilter === s.id ? " is-active" : ""}" data-vault-sub="${escapeHtml(s.id)}">${escapeHtml(s.name.replace(/\s*\(.*\)\s*$/, ""))} (${s.count})</button>`),
    ].join("");

    const toolbarHtml = `
      <div class="vault-toolbar">
        <div class="vault-filters">${chipButtons}</div>
        <div class="vault-actions">
          <button type="button" class="prio-chip${vaultPinnedOnly ? " is-active" : ""}" id="btn-vault-pinned">${vaultPinnedOnly ? "Pinned only: ON" : "Pinned only"}</button>
          <button type="button" class="btn btn-primary" id="btn-vault-print">Print / Save PDF Cheatsheet</button>
        </div>
      </div>
    `;

    if (groups.length === 0) {
      els.formulaVaultSection.innerHTML = `${toolbarHtml}
        <div class="panel empty-state">
          <p style="font-weight:700;color:var(--ink-primary);margin-bottom:6px;">Your Formula Vault is ready</p>
          <p>Open any chapter's note icon in the Syllabus view to save formulas, trap rules, and GATE PYQ references. Saved notes also appear in global <strong>Ctrl+K</strong> search and print cleanly as a PDF revision booklet.</p>
        </div>`;
    } else {
      const groupsHtml = groups.map((g) => `
        <article class="vault-subject-group">
          <div class="vault-subject-head">
            <h2 class="vault-subject-title">${escapeHtml(g.sub.name)}</h2>
            <span class="marks-badge marks-${escapeHtml(g.sub.tier)}">${fmtNum(g.sub.marks)}m &middot; ${g.items.length} note${g.items.length === 1 ? "" : "s"}</span>
          </div>
          <div class="vault-cards-grid">
            ${g.items.map((it) => `
              <div class="vault-card${it.pinned ? " is-pinned" : ""}">
                <div class="vault-card-top">
                  <div class="formula-item-label-row">
                    ${it.pinned ? `<span class="formula-pin-tag">Pinned</span>` : ""}
                    <span class="formula-item-label">${escapeHtml(it.label)}</span>
                    ${it.pyqRef ? `<span class="formula-pyq-ref">${escapeHtml(it.pyqRef)}</span>` : ""}
                    ${it.kind === "mistake-log" ? `<span class="formula-pyq-ref">Mistake log</span>` : ""}
                  </div>
                  ${it.kind === "formula" ? `
                    <div class="vault-card-actions">
                      <button type="button" class="icon-btn" data-vault-pin="${escapeHtml(it.id)}" data-sub-id="${escapeHtml(it.subId)}" data-ch-id="${escapeHtml(it.chId)}" title="${it.pinned ? "Unpin" : "Pin"}" aria-label="${it.pinned ? "Unpin" : "Pin"} ${escapeHtml(it.label)}">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="${it.pinned ? "currentColor" : "none"}" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 17v5"></path><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"></path></svg>
                      </button>
                      <button type="button" class="icon-btn" data-vault-del="${escapeHtml(it.id)}" data-sub-id="${escapeHtml(it.subId)}" data-ch-id="${escapeHtml(it.chId)}" title="Delete" aria-label="Delete ${escapeHtml(it.label)}">
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                      </button>
                    </div>
                  ` : ""}
                </div>
                <div class="formula-item-content">${escapeHtml(it.content)}</div>
                <div class="vault-card-meta">
                  <button type="button" class="vault-chapter-jump" data-jump-sub="${escapeHtml(it.subId)}" data-jump-ch="${escapeHtml(it.chId)}">${escapeHtml(it.chTitle)}</button>
                </div>
              </div>
            `).join("")}
          </div>
        </article>
      `).join("");
      els.formulaVaultSection.innerHTML = `${toolbarHtml}${groupsHtml}`;
    }
  }

  function switchFilterTab(filterKey) {
    activeFilter = filterKey;
    document.querySelectorAll(".filter-tab").forEach((t) => {
      const a = t.dataset.filter === filterKey;
      t.classList.toggle("is-active", a);
      t.setAttribute("aria-selected", a ? "true" : "false");
    });
  }

  function render() {
    renderKPIs();
    renderPriorityBar();
    const isVault = activeFilter === "vault";
    if (els.formulaVaultSection) els.formulaVaultSection.hidden = !isVault;
    if (els.subjectsList) els.subjectsList.hidden = isVault;
    const prioBar = document.querySelector(".priority-bar");
    if (prioBar) prioBar.hidden = isVault;
    if (els.sortSelect) els.sortSelect.hidden = isVault;
    if (els.btnExpandAll) els.btnExpandAll.hidden = isVault;
    if (els.btnCollapseAll) els.btnCollapseAll.hidden = isVault;
    if (els.btnPrintBooklet) els.btnPrintBooklet.hidden = isVault;
    if (isVault) {
      renderFormulaVault();
    } else {
      renderSubjects();
    }
  }

  // Events
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => document.getElementById(btn.dataset.closeModal).close());
  });

  els.searchInput.addEventListener("input", () => {
    searchQuery = els.searchInput.value;
    if (activeFilter === "vault") renderFormulaVault();
    else renderSubjects();
  });

  document.querySelectorAll(".filter-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      switchFilterTab(tab.dataset.filter);
      render();
    });
  });

  if (els.btnPrintBooklet) {
    els.btnPrintBooklet.addEventListener("click", () => {
      if (activeFilter !== "vault") {
        switchFilterTab("vault");
        render();
      }
      setTimeout(() => window.print(), 60);
    });
  }

  if (els.formulaVaultSection) {
    els.formulaVaultSection.addEventListener("click", (e) => {
      const subBtn = e.target.closest("[data-vault-sub]");
      if (subBtn) {
        vaultSubjectFilter = subBtn.dataset.vaultSub || "all";
        renderFormulaVault();
        return;
      }
      if (e.target.closest("#btn-vault-pinned")) {
        vaultPinnedOnly = !vaultPinnedOnly;
        renderFormulaVault();
        return;
      }
      if (e.target.closest("#btn-vault-print")) {
        window.print();
        return;
      }
      const pinBtn = e.target.closest("[data-vault-pin]");
      if (pinBtn) {
        const { chapter } = findChapterById(pinBtn.dataset.subId, pinBtn.dataset.chId);
        const fn = chapter?.formulaNotes?.find((x) => x.id === pinBtn.dataset.vaultPin);
        if (fn) {
          pushUndo(`Toggle pin ${fn.label || "formula"}`);
          fn.pinned = !fn.pinned;
          saveState();
          renderFormulaVault();
        }
        return;
      }
      const delBtn = e.target.closest("[data-vault-del]");
      if (delBtn) {
        const { chapter } = findChapterById(delBtn.dataset.subId, delBtn.dataset.chId);
        if (chapter && Array.isArray(chapter.formulaNotes)) {
          const idx = chapter.formulaNotes.findIndex((x) => x.id === delBtn.dataset.vaultDel);
          if (idx !== -1) {
            const removed = chapter.formulaNotes[idx];
            pushUndo(`Delete ${removed.label || "formula"}`);
            chapter.formulaNotes.splice(idx, 1);
            saveState();
            render();
            undoMgr.showUndoToast("Formula removed.");
          }
        }
        return;
      }
      const jumpBtn = e.target.closest("[data-jump-sub]");
      if (jumpBtn) {
        const subId = jumpBtn.dataset.jumpSub;
        const chId = jumpBtn.dataset.jumpCh;
        const sub = state.subjects.find((s) => s.id === subId);
        if (sub) sub.open = true;
        openNoteIds.add(chId);
        switchFilterTab("all");
        render();
        const targetRow = els.subjectsList.querySelector(`.chapter-row[data-chapter-id="${chId}"]`);
        if (targetRow) targetRow.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });
  }

  els.sortSelect.addEventListener("change", () => {
    activeSort = els.sortSelect.value;
    renderSubjects();
  });

  els.btnExpandAll.addEventListener("click", () => {
    state.subjects.forEach((s) => { s.open = true; });
    saveState();
    renderSubjects();
  });

  els.btnCollapseAll.addEventListener("click", () => {
    state.subjects.forEach((s) => { s.open = false; });
    saveState();
    renderSubjects();
  });

  els.btnAddSubject.addEventListener("click", () => openSubjectModal(null));

  els.formSubject.addEventListener("submit", (e) => {
    e.preventDefault();
    const id = els.subEditId.value.trim();
    const name = els.subName.value.trim();
    const marks = Math.max(0, Math.min(100, parseFloat(els.subMarks.value) || 0));
    const tier = els.subTier.value;
    if (!name) return;
    if (id) {
      const s = state.subjects.find((item) => item.id === id);
      if (s) {
        s.name = name;
        s.marks = marks;
        s.tier = tier;
      }
      showToast(`Updated ${name}.`);
    } else {
      state.subjects.push({ id: `sub-${Date.now()}`, name, marks, tier, open: true, chapters: [] });
      showToast(`Added subject ${name}.`);
    }
    saveState();
    els.modalSubject.close();
    render();
  });

  // Delegated events on #subjects-list (snappy, preserves clean structure)
  els.subjectsList.addEventListener("click", (e) => {
    const card = e.target.closest(".subject-card");
    if (!card) return;
    const subId = card.dataset.subjectId;
    const sub = state.subjects.find((s) => s.id === subId);
    if (!sub) return;

    const actionEl = e.target.closest("[data-action]");
    const action = actionEl?.dataset?.action;

    if (action === "master") {
      e.stopPropagation();
      const st = getSubjectStats(sub);
      const targetVal = !(st.total > 0 && st.checksDone === st.checksTotal);
      pushUndo(`Toggle all in ${sub.name}`);
      sub.chapters.forEach((c) => {
        c.lec = targetVal;
        c.notes = targetVal;
        c.pyq = targetVal;
        if (targetVal && !c.srs) {
          c.srs = { box: 0, nextReview: addDaysKey(todayKey(), SR_INTERVALS[0]), lastReviewed: "", lapses: 0, hardCount: 0 };
        }
      });
      saveState();
      render();
      undoMgr.showUndoToast(targetVal ? `Marked all complete in ${sub.name}.` : `Cleared checkmarks in ${sub.name}.`);
      return;
    }

    if (action === "edit-sub") {
      e.stopPropagation();
      openSubjectModal(sub.id);
      return;
    }

    const row = e.target.closest(".chapter-row");
    if (row) {
      const { chapter } = findChapterById(subId, row.dataset.chapterId);
      if (!chapter) return;

      if (action === "level-pop") {
        e.stopPropagation();
        openLevelPopover(actionEl, chapter);
        return;
      }

      if (action === "toggle-check") {
        const field = actionEl.dataset.field;
        pushUndo(`Toggle ${field}`);
        chapter[field] = !chapter[field];
        if (chapter.lec && chapter.notes && chapter.pyq) {
          if (!chapter.completedAt) chapter.completedAt = todayKey();
        } else {
          chapter.completedAt = "";
        }
        if (field === "pyq" && chapter.pyq && !chapter.srs) {
          chapter.srs = {
            box: 0,
            nextReview: addDaysKey(todayKey(), SR_INTERVALS[0]),
            lastReviewed: todayKey(),
            lapses: 0,
            hardCount: 0,
          };
          showToast(`Enrolled "${chapter.title}" in revision queue (+1d).`);
        }
        saveState();
        render();
        return;
      }

      if (action === "toggle-formula-pin") {
        const fId = actionEl.dataset.formulaId;
        const fn = (chapter.formulaNotes || []).find((x) => x.id === fId);
        if (fn) {
          pushUndo(`Toggle pin ${fn.label || "formula"}`);
          fn.pinned = !fn.pinned;
          saveState();
          render();
        }
        return;
      }

      if (action === "del-formula") {
        const fId = actionEl.dataset.formulaId;
        if (Array.isArray(chapter.formulaNotes)) {
          const idx = chapter.formulaNotes.findIndex((x) => x.id === fId);
          if (idx !== -1) {
            pushUndo(`Delete formula`);
            chapter.formulaNotes.splice(idx, 1);
            saveState();
            render();
            undoMgr.showUndoToast("Formula deleted.");
          }
        }
        return;
      }

      if (action === "toggle-note") {
        if (openNoteIds.has(chapter.id)) openNoteIds.delete(chapter.id);
        else openNoteIds.add(chapter.id);
        renderSubjects();
        return;
      }

      if (action === "srs-rate") {
        pushUndo(`Review ${chapter.title}`);
        applySrsRating(chapter, actionEl.dataset.rating);
        return;
      }

      if (action === "del-ch") {
        pushUndo(`Delete ${chapter.title}`);
        sub.chapters = sub.chapters.filter((item) => item.id !== chapter.id);
        saveState();
        render();
        undoMgr.showUndoToast(`Removed "${chapter.title}".`);
        return;
      }
      return;
    }

    const head = e.target.closest(".subject-head");
    if (head) {
      sub.open = !sub.open;
      saveState();
      card.classList.toggle("is-open", sub.open);
      const body = card.querySelector(".subject-body");
      if (body) body.hidden = !sub.open;
    }
  });

  els.subjectsList.addEventListener("change", (e) => {
    if (e.target.dataset?.action !== "mistake-note") return;
    const row = e.target.closest(".chapter-row");
    if (!row) return;
    const { chapter } = findChapterById(row.dataset.subjectId, row.dataset.chapterId);
    if (!chapter) return;
    chapter.note = e.target.value.slice(0, 500);
    saveState();
    showToast("Mistake note saved.");
  });

  els.subjectsList.addEventListener("submit", (e) => {
    const formulaForm = e.target.closest(".formula-add-form");
    if (formulaForm) {
      e.preventDefault();
      const { chapter } = findChapterById(formulaForm.dataset.subjectId, formulaForm.dataset.chapterId);
      if (!chapter) return;
      if (!Array.isArray(chapter.formulaNotes)) chapter.formulaNotes = [];
      if (chapter.formulaNotes.length >= MAX_FORMULAS_PER_CH) {
        showToast(`Max ${MAX_FORMULAS_PER_CH} formulas per chapter.`);
        return;
      }
      const cleanFn = sanitizeFormulaNote({
        id: `fn-${Date.now()}`,
        label: formulaForm.elements.fLabel?.value || "",
        content: formulaForm.elements.fContent?.value || "",
        pyqRef: formulaForm.elements.fPyq?.value || "",
        pinned: Boolean(formulaForm.elements.fPinned?.checked),
      });
      if (!cleanFn) {
        showToast("Enter a formula label or rule.");
        return;
      }
      pushUndo(`Add formula ${cleanFn.label || "note"}`);
      chapter.formulaNotes.push(cleanFn);
      openNoteIds.add(chapter.id);
      saveState();
      render();
      undoMgr.showUndoToast(`Saved to Formula Vault: ${cleanFn.label || "Rule"}.`);
      return;
    }

    const form = e.target.closest(".add-chapter-form");
    if (!form) return;
    e.preventDefault();
    const sub = state.subjects.find((s) => s.id === form.dataset.subjectId);
    if (!sub) return;
    const inp = form.querySelector("input");
    const sel = form.querySelector("select");
    const title = inp.value.trim();
    if (!title) return;
    pushUndo(`Add ${title}`);
    sub.chapters.push(ch(`${sub.id}-${Date.now()}`, title, sel.value));
    sub.open = true;
    saveState();
    render();
    showToast(`Added "${title}" (${LEVELS[sel.value].label}).`);
  });

  els.btnDelSubject.addEventListener("click", () => {
    const id = els.subEditId.value.trim();
    const s = state.subjects.find((item) => item.id === id);
    if (!s) return;
    pushUndo(`Delete ${s.name}`);
    state.subjects = state.subjects.filter((item) => item.id !== id);
    saveState();
    els.modalSubject.close();
    render();
    undoMgr.showUndoToast(`Deleted ${s.name}.`);
  });

  els.btnReset.addEventListener("click", () => els.modalReset.showModal());

  els.btnConfirmReset.addEventListener("click", () => {
    pushUndo("Reset syllabus");
    state = createDefaultState();
    saveState();
    els.modalReset.close();
    render();
    undoMgr.showUndoToast("Syllabus checklist reset.");
  });

  els.btnExport.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "gate-2027-syllabus-progress.json";
    a.click();
    URL.revokeObjectURL(url);
    showToast("Exported gate-2027-syllabus-progress.json");
  });

  els.inputImport.addEventListener("change", (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result));
        const clean = sanitizeSyllabusState(parsed, buildDefaultLevelMap());
        if (!clean) throw new Error("Invalid");
        state = clean;
        saveState();
        render();
        showToast("Imported syllabus progress.");
      } catch {
        showToast("Invalid syllabus JSON file.");
      }
      els.inputImport.value = "";
    };
    reader.readAsText(file);
  });

  window.addEventListener("storage", (e) => {
    if (e.key === PLANNER_STORAGE_KEY || e.key === "gate_2028_daily_tracker_v1") {
      renderSubjects();
    } else if (e.key === STORAGE_KEY && e.newValue) {
      try {
        const clean = sanitizeSyllabusState(JSON.parse(e.newValue), buildDefaultLevelMap());
        if (clean) {
          state = clean;
          render();
        }
      } catch {
        // Ignore corrupt cross-tab event
      }
    }
  });
  window.addEventListener("pagehide", () => {
    saveState(true);
    if (window.GateSync && typeof window.GateSync.flush === "function") window.GateSync.flush();
  });
  if (window.GateSync) {
    window.GateSync.register("syllabus", (remote) => {
      const clean = sanitizeSyllabusState(remote, buildDefaultLevelMap());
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
          const clean = sanitizeSyllabusState(JSON.parse(snap), buildDefaultLevelMap());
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

  const qp = new URLSearchParams(location.search);
  const initialQ = (qp.get("q") || "").trim().slice(0, 80);
  const initialVault = qp.get("vault") === "1";
  const initialPrint = qp.get("print") === "1";
  const initialFilter = (qp.get("filter") || "").trim();
  if (initialVault) {
    switchFilterTab("vault");
  } else if (["due", "weak", "pending", "done", "core"].includes(initialFilter)) {
    switchFilterTab(initialFilter);
  }
  if (initialQ) {
    searchQuery = initialQ;
    if (els.searchInput) els.searchInput.value = initialQ;
    const ql = initialQ.toLowerCase();
    for (const s of state.subjects) {
      const subMatch = s.name.toLowerCase().includes(ql);
      const chMatch = (s.chapters || []).some((c) => c.title.toLowerCase().includes(ql));
      if (subMatch || chMatch) s.open = true;
    }
  }
  if ((initialQ || initialVault || initialPrint || initialFilter) && window.history && window.history.replaceState) {
    window.history.replaceState({}, document.title, location.pathname);
  }

  render();
  if (initialPrint) {
    setTimeout(() => window.print(), 120);
  }
})();
