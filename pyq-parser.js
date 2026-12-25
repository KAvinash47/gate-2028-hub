/* GATE 2028 Hub — PYQ Smart Parser (.md / .json / .txt), Safe DOM Markdown/Math Renderer & GateOverflow Bookmarklet */
(function (root, factory) {
  const storeDep = typeof module === "object" && module.exports
    ? require("./pyq-store.js")
    : root.GatePyqStore;
  const api = factory(storeDep);
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.GatePyqParser = api;
  }
})(typeof window !== "undefined" ? window : globalThis, function (Store) {
  "use strict";

  const SUBJECT_KEYWORDS = [
    ["cn", /computer\s+networks?|\bcn\b|ipv4|stop[\s-]and[\s-]wait|piggyback|tcp|osi|subnet|cidr|mac\s+address/i],
    ["os", /operating\s+systems?|\bos\b|paging|deadlock|semaphore|scheduling|virtual\s+memory|tlb/i],
    ["dbms", /databases?|\bdbms\b|rdbms|sql|normalization|b\+?\s*tree|serializab/i],
    ["ds", /data\s+structures?|\bds\b|linked\s+list|binary\s+tree|bst|avl|heap|hashing/i],
    ["cprog", /\bc\s+programming\b|\bc\s+language\b|pointer|malloc|recursion/i],
    ["algo", /algorithms?|\balgo\b|dijkstra|dynamic\s+programming|greedy|quicksort|asymptotic|master\s+theorem/i],
    ["toc", /theory\s+of\s+computation|\btoc\b|\bdfa\b|\bnfa\b|turing|decidab|chomsky/i],
    ["cd", /compiler\s+design|\bcd\b|ll\(1\)|lr\(0\)|parser|lexical|sdt|liveness/i],
    ["coa", /\bcoa\b|computer\s+organization|pipeline|cache|ieee\s*754|addressing\s+mode/i],
    ["dl", /digital\s+logic|\bdl\b|k[\s-]?map|boolean|flip[\s-]?flop|mux|adder/i],
    ["dm", /discrete\s+math|\bdm\b|graph\s+theory|poset|lattice|combinatorics|group\s+theory/i],
    ["em", /engineering\s+math|\bem\b|eigenvalue|matrix|probability|bayes|calculus/i],
    ["ga", /general\s+aptitude|\bga\b|verbal|syllogism|reasoning/i],
  ];

  function inferSubjectId(text) {
    const s = String(text || "");
    for (let i = 0; i < SUBJECT_KEYWORDS.length; i++) {
      if (SUBJECT_KEYWORDS[i][1].test(s)) return SUBJECT_KEYWORDS[i][0];
    }
    return "general";
  }

  function normalizeRawText(raw) {
    return String(raw || "")
      .replace(/^\uFEFF/, "")
      .replace(/\r\n?/g, "\n")
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  }

  function stripMdInline(s) {
    return String(s || "")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/\*([^*]+)\*/g, "$1")
      .trim();
  }

  function extractNatRange(text) {
    const s = String(text || "");
    const m = /range[:\s`]*([+-]?\d+(?:\.\d+)?)\s*%?\s*(?:–|—|-|to)\s*([+-]?\d+(?:\.\d+)?)/i.exec(s);
    if (!m) return null;
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }

  function parseAnswerValueCell(valRaw) {
    const clean = stripMdInline(valRaw);
    const range = extractNatRange(valRaw);

    // Check MCQ single option like (A), (D), A
    const mcqMatch = /^\(?([A-Da-d])\)?$/.exec(clean);
    if (mcqMatch) {
      return { kind: "choice", answer: [mcqMatch[1].toUpperCase()], natAnswer: null, natMin: null, natMax: null };
    }

    // Check MSQ like (A), (C) or A, C or A;C or A/B/D
    const msqStrip = clean.replace(/[()]/g, "").trim();
    if (/^[A-D](?:\s*[,;&/]\s*[A-D])+$/i.test(msqStrip)) {
      const letters = Array.from(new Set(msqStrip.toUpperCase().match(/[A-D]/g) || [])).sort();
      return { kind: "choice", answer: letters, natAnswer: null, natMin: null, natMax: null };
    }

    // Check NAT number (possibly with text after like "88.34 (range 86.5–89.5)")
    const natMatch = /^([+-]?(?:\d+\.?\d*|\.\d+))/.exec(clean.replace(/,/g, ""));
    if (natMatch) {
      const num = Number(natMatch[1]);
      if (Number.isFinite(num)) {
        return {
          kind: "nat",
          answer: [],
          natAnswer: num,
          natMin: range ? range.min : null,
          natMax: range ? range.max : null,
        };
      }
    }

    return null;
  }

  function parseQuickAnswerKey(answerHalf) {
    const map = {};
    const lines = String(answerHalf || "").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.startsWith("|")) continue;
      if (/^\|[\s:|-]+\|?$/.test(line)) continue;
      const cells = line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      for (let j = 0; j + 1 < cells.length; j += 2) {
        const keyTxt = stripMdInline(cells[j]);
        const qMatch = /^Q(\d+)$/i.exec(keyTxt);
        if (!qMatch) continue;
        const qNum = Number(qMatch[1]);
        const parsed = parseAnswerValueCell(cells[j + 1]);
        if (parsed) {
          map[qNum] = parsed;
        }
      }
    }
    return map;
  }

  function parseSolutions(answerHalf) {
    const map = {};
    const lines = String(answerHalf || "").split("\n");
    let currentQNum = null;
    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      const trimmed = rawLine.trim();
      if (!trimmed || /^###\s+/.test(trimmed) || trimmed === "---") {
        if (/^###\s+/.test(trimmed)) currentQNum = null;
        continue;
      }
      // Top-level solution bullet: - **Q4 — `(A)` `88.23`** | [GateOverflow 460809](https://gateoverflow.in/...)
      const topMatch = /^[-*]\s+\*\*Q(\d+)\s*[—–-]\s*(.+?)\*\*(?:\s*\|\s*\[([^\]]+)\]\(([^)\s]+)\))?\s*$/.exec(trimmed);
      if (topMatch) {
        const qNum = Number(topMatch[1]);
        currentQNum = qNum;
        const headerVal = topMatch[2];
        const sourceLabel = topMatch[3] ? topMatch[3].trim() : "";
        const sourceUrlRaw = topMatch[4] ? topMatch[4].trim() : "";
        const sourceUrl = Store.isSafeHttpsUrl(sourceUrlRaw) ? sourceUrlRaw : "";
        const range = extractNatRange(headerVal);
        map[qNum] = {
          headerVal,
          sourceLabel,
          sourceUrl,
          range,
          steps: [],
          trapNote: "",
        };
        continue;
      }

      if (currentQNum !== null && map[currentQNum]) {
        const trapMatch = /^[-*]\s+\*GATE\s*Trap:\*\s*(.+)$/i.exec(trimmed);
        if (trapMatch) {
          map[currentQNum].trapNote = trapMatch[1].trim();
          continue;
        }
        const subMatch = /^[-*]\s+(.+)$/.exec(trimmed);
        if (subMatch) {
          map[currentQNum].steps.push(subMatch[1].trim());
        }
      }
    }
    return map;
  }

  function parseQuestionBlock(blockLines) {
    // Protects fenced code blocks & markdown tables from the option extractor
    const lines = blockLines.slice();
    while (lines.length && (!lines[lines.length - 1].trim() || lines[lines.length - 1].trim() === "---")) {
      lines.pop();
    }

    // Track whether each line index is inside a fenced code block
    const inFence = new Array(lines.length).fill(false);
    let fencing = false;
    for (let i = 0; i < lines.length; i++) {
      if (/^```/.test(lines[i].trim())) {
        inFence[i] = true;
        fencing = !fencing;
        continue;
      }
      inFence[i] = fencing;
    }

    const optRe = /^(?:[-*]\s+)?(?:\(([A-Da-d])\)|([A-Da-d])[.)])\s+(.+)$/;
    const collectedOpts = [];
    let optCutoff = lines.length;

    // Scan upward from bottom for contiguous options block outside fences & tables
    for (let i = lines.length - 1; i >= 0; i--) {
      const t = lines[i].trim();
      if (!t) {
        if (collectedOpts.length > 0) {
          optCutoff = i;
          continue;
        }
        continue;
      }
      if (inFence[i] || t.startsWith("|")) break;
      const m = optRe.exec(t);
      if (m) {
        const key = (m[1] || m[2]).toUpperCase();
        collectedOpts.unshift({ key, textMd: m[3].trim() });
        optCutoff = i;
      } else {
        break;
      }
    }

    // Only treat as options if we found at least 2 distinct option keys
    const uniqKeys = new Set(collectedOpts.map((o) => o.key));
    let stemLines = lines;
    let options = [];
    if (uniqKeys.size >= 2) {
      stemLines = lines.slice(0, optCutoff);
      const seen = new Set();
      for (const o of collectedOpts) {
        if (!seen.has(o.key)) {
          seen.add(o.key);
          options.push(o);
        }
      }
      options.sort((a, b) => a.key.localeCompare(b.key));
    }
    while (stemLines.length && !stemLines[stemLines.length - 1].trim()) {
      stemLines.pop();
    }

    return { stemMd: stemLines.join("\n").trim(), options };
  }

  function parseMarkdownSheet(rawText, existingStats) {
    const text = normalizeRawText(rawText);
    const warnings = [];
    const errors = [];

    const titleMatch = /^#\s+(.+)$/m.exec(text);
    const title = titleMatch ? stripMdInline(titleMatch[1]) : "Imported PYQ Sheet";

    const timeMatch = /\*\*Target\s+Time:\*\*\s*(\d+)(?:\s*[–-]\s*(\d+))?\s*min/i.exec(text);
    const targetMin = timeMatch ? Number(timeMatch[2] || timeMatch[1]) : 40;
    const defaultSubjectId = inferSubjectId(title);

    // Split on Answer Key / Solutions boundary
    const boundaryRe = /^##\s+(?:Answer\s*Key|Solutions?|Quick\s+Answer\s*Key)/im;
    const bMatch = boundaryRe.exec(text);
    const bodyHalf = bMatch ? text.slice(0, bMatch.index) : text;
    const answerHalf = bMatch ? text.slice(bMatch.index) : "";

    const quickAnswers = parseQuickAnswerKey(answerHalf);
    const solutions = parseSolutions(answerHalf);

    const lines = bodyHalf.split("\n");
    const sectionRe = /^##\s+(.+)$/;
    const qHeadRe = /^###\s+Q(\d+)\.\s*(?:`?\[([^\]]+)\]`?)?\s*(?:\*\(([^)]+)\)\*)?\s*$/;

    let currentSection = "General";
    let currentQ = null;
    const rawQuestions = [];
    let inFence = false;

    const flushCurrent = () => {
      if (!currentQ) return;
      rawQuestions.push(currentQ);
      currentQ = null;
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (/^```/.test(trimmed)) {
        inFence = !inFence;
        if (currentQ) currentQ.lines.push(line);
        continue;
      }
      if (!inFence) {
        const qm = qHeadRe.exec(trimmed);
        if (qm) {
          flushCurrent();
          const qNum = Number(qm[1]);
          const examTag = (qm[2] || "").trim();
          const metaRaw = (qm[3] || "").trim();
          const marks = /2[\s-]*mark/i.test(metaRaw) ? 2 : 1;
          const type = /\bNAT\b/i.test(metaRaw)
            ? "NAT"
            : /\bMSQ\b/i.test(metaRaw)
              ? "MSQ"
              : "MCQ";
          currentQ = {
            qNum,
            section: currentSection,
            examTag,
            type,
            marks,
            lines: [],
          };
          continue;
        }
        const sm = sectionRe.exec(trimmed);
        if (sm) {
          flushCurrent();
          const rawSec = sm[1].replace(/\*\([^)]*\)\*/g, "").trim();
          if (/^scoring\s+rules|^quick\s+scratchpad|^self[\s-]?check/i.test(rawSec)) {
            currentSection = "__SKIP__";
          } else {
            currentSection = rawSec;
          }
          continue;
        }
      }
      if (currentQ) {
        if (currentSection !== "__SKIP__") currentQ.lines.push(line);
      }
    }
    flushCurrent();

    if (rawQuestions.length === 0) {
      errors.push("No questions found. Expected headers like: ### Q1. `[GATE CSE 2025]` *(1-Mark MCQ)*");
      return { ok: false, sheet: null, summary: null, errors, warnings };
    }

    const stats = existingStats || {};
    const questions = [];
    const seenIds = new Set();
    let mcq = 0;
    let msq = 0;
    let nat = 0;
    let answered = 0;
    let withSolutions = 0;
    let withUrls = 0;
    let duplicateCount = 0;
    const sectionCounts = {};

    for (let i = 0; i < rawQuestions.length && i < Store.MAX_QUESTIONS_PER_SHEET; i++) {
      const rq = rawQuestions[i];
      const { stemMd, options } = parseQuestionBlock(rq.lines);
      if (!stemMd) {
        warnings.push(`Q${rq.qNum}: Empty question stem — skipped.`);
        continue;
      }

      const qa = quickAnswers[rq.qNum] || null;
      const sol = solutions[rq.qNum] || null;
      let type = rq.type;
      if (qa && qa.kind === "nat" && options.length === 0) type = "NAT";
      if (qa && qa.kind === "choice" && qa.answer.length > 1) type = "MSQ";

      if ((type === "MCQ" || type === "MSQ") && options.length < 2) {
        warnings.push(`Q${rq.qNum}: Fewer than 2 options parsed.`);
      }

      const sourceUrl = sol && sol.sourceUrl ? sol.sourceUrl : "";
      const natMin = (qa && qa.natMin !== null) ? qa.natMin : (sol && sol.range ? sol.range.min : null);
      const natMax = (qa && qa.natMax !== null) ? qa.natMax : (sol && sol.range ? sol.range.max : null);
      const canonId = Store.makeCanonicalQuestionId(sourceUrl, stemMd);

      let finalId = canonId;
      if (seenIds.has(finalId)) finalId = `${canonId}-${rq.qNum}`;
      seenIds.add(finalId);

      const isDup = Boolean(stats[canonId] && !stats[canonId].deleted && stats[canonId].attempts > 0);
      if (isDup) duplicateCount++;

      const qObj = Store.sanitizeQuestion({
        id: finalId,
        qNum: rq.qNum,
        section: rq.section,
        examTag: rq.examTag,
        type,
        marks: rq.marks,
        stemMd,
        options: type === "NAT" ? [] : options,
        answer: type === "NAT" ? [] : (qa ? qa.answer : []),
        natAnswer: type === "NAT" ? (qa ? qa.natAnswer : null) : null,
        natMin: type === "NAT" ? natMin : null,
        natMax: type === "NAT" ? natMax : null,
        solutionStepsMd: sol ? sol.steps : [],
        trapNote: sol ? sol.trapNote : "",
        sourceUrl,
        sourceLabel: sol ? sol.sourceLabel : "",
        subjectId: defaultSubjectId,
      }, i);

      if (!qObj) continue;
      if (qObj.type === "MCQ") mcq++;
      else if (qObj.type === "MSQ") msq++;
      else nat++;

      const hasAns = qObj.type === "NAT" ? qObj.natAnswer !== null : qObj.answer.length > 0;
      if (hasAns) answered++;
      else warnings.push(`Q${qObj.qNum}: Missing answer key.`);

      if (qObj.solutionStepsMd.length > 0 || qObj.trapNote) withSolutions++;
      if (qObj.sourceUrl) withUrls++;
      sectionCounts[qObj.section] = (sectionCounts[qObj.section] || 0) + 1;
      questions.push(qObj);
    }

    const totalMarks = questions.reduce((a, q) => a + q.marks, 0);
    const now = Date.now();
    const contentHash = Store.hashStringHex(questions.map((q) => `${q.id}:${q.marks}:${q.type}`).join("|"));
    const sheet = Store.sanitizeSheet({
      id: `pyq-${defaultSubjectId}-${contentHash.slice(0, 8)}`,
      contentHash,
      title,
      subjectId: defaultSubjectId,
      source: "md",
      targetMin,
      totalMarks,
      questions,
      createdAtMs: now,
      updatedAtMs: now,
      deleted: false,
    }, 0);

    if (!sheet) {
      errors.push("Failed to construct valid sheet from Markdown.");
      return { ok: false, sheet: null, summary: null, errors, warnings };
    }

    return {
      ok: true,
      sheet,
      summary: {
        total: questions.length,
        mcq,
        msq,
        nat,
        totalMarks,
        answered,
        withSolutions,
        withUrls,
        duplicateCount,
        sectionCounts,
        warnings,
        errors,
      },
      errors,
      warnings,
    };
  }

  function parseJsonSheet(rawText, existingStats) {
    const warnings = [];
    const errors = [];
    let parsed;
    try {
      parsed = JSON.parse(normalizeRawText(rawText));
    } catch {
      errors.push("Invalid JSON syntax.");
      return { ok: false, sheet: null, summary: null, errors, warnings };
    }
    if (!parsed || typeof parsed !== "object") {
      errors.push("JSON must be a sheet object or array of questions.");
      return { ok: false, sheet: null, summary: null, errors, warnings };
    }

    let rawSheet = parsed;
    // Support single-question JSON from GateOverflow Bookmarklet!
    if (!Array.isArray(parsed.questions) && parsed.stemMd) {
      rawSheet = {
        title: parsed.sheetTitle || parsed.examTag || "Clipped GateOverflow PYQ",
        subjectId: parsed.subjectId || inferSubjectId(`${parsed.examTag || ""} ${parsed.stemMd || ""}`),
        source: "bookmarklet",
        targetMin: 5,
        questions: [parsed],
      };
    } else if (Array.isArray(parsed)) {
      rawSheet = {
        title: "Imported JSON PYQ Sheet",
        subjectId: "general",
        source: "json",
        questions: parsed,
      };
    }

    const sheet = Store.sanitizeSheet(rawSheet, 0);
    if (!sheet || sheet.questions.length === 0) {
      errors.push("JSON does not contain any valid questions.");
      return { ok: false, sheet: null, summary: null, errors, warnings };
    }

    const stats = existingStats || {};
    let mcq = 0;
    let msq = 0;
    let nat = 0;
    let answered = 0;
    let withSolutions = 0;
    let withUrls = 0;
    let duplicateCount = 0;
    const sectionCounts = {};
    for (const q of sheet.questions) {
      if (q.type === "MCQ") mcq++;
      else if (q.type === "MSQ") msq++;
      else nat++;
      const hasAns = q.type === "NAT" ? q.natAnswer !== null : q.answer.length > 0;
      if (hasAns) answered++;
      else warnings.push(`Q${q.qNum}: Missing answer key.`);
      if (q.solutionStepsMd.length > 0 || q.trapNote) withSolutions++;
      if (q.sourceUrl) withUrls++;
      if (stats[q.id] && !stats[q.id].deleted && stats[q.id].attempts > 0) duplicateCount++;
      sectionCounts[q.section] = (sectionCounts[q.section] || 0) + 1;
    }

    return {
      ok: true,
      sheet,
      summary: {
        total: sheet.questions.length,
        mcq,
        msq,
        nat,
        totalMarks: sheet.totalMarks,
        answered,
        withSolutions,
        withUrls,
        duplicateCount,
        sectionCounts,
        warnings,
        errors,
      },
      errors,
      warnings,
    };
  }

  function parseSheetInput(rawText, fileNameHint, existingStats) {
    const raw = normalizeRawText(rawText);
    if (!raw.trim()) {
      return { ok: false, sheet: null, summary: null, errors: ["Input is empty."], warnings: [] };
    }
    if (raw.length > Store.MAX_SHEET_BYTES) {
      return { ok: false, sheet: null, summary: null, errors: ["Sheet exceeds 512 KB safety limit."], warnings: [] };
    }
    const hint = String(fileNameHint || "").toLowerCase();
    const looksJson = hint.endsWith(".json") || /^[\s]*[{[]/.test(raw);
    if (looksJson) {
      return parseJsonSheet(raw, existingStats);
    }
    return parseMarkdownSheet(raw, existingStats);
  }

  // ---- Safe Zero-CDN DOM Markdown + Unicode Math Renderer (Zero innerHTML!) ----
  const TEX_MAP = {
    eta: "η",
    mu: "μ",
    pi: "π",
    alpha: "α",
    beta: "β",
    gamma: "γ",
    delta: "δ",
    Delta: "Δ",
    theta: "θ",
    lambda: "λ",
    sigma: "σ",
    omega: "ω",
    Omega: "Ω",
    le: "≤",
    leq: "≤",
    ge: "≥",
    geq: "≥",
    ne: "≠",
    neq: "≠",
    approx: "≈",
    times: "×",
    div: "÷",
    pm: "±",
    to: "→",
    rightarrow: "→",
    leftarrow: "←",
    implies: "⇒",
    iff: "⇔",
    infty: "∞",
    sum: "∑",
    prod: "∏",
    cdot: "·",
    in: "∈",
    notin: "∉",
    subseteq: "⊆",
    cup: "∪",
    cap: "∩",
    emptyset: "∅",
  };

  function normalizeMathText(s) {
    let out = String(s || "");
    out = out.replace(/\\frac\{([^}]+)\}\{([^}]+)\}/g, "($1 / $2)");
    out = out.replace(/\\text\{([^}]+)\}/g, "$1");
    out = out.replace(/\\([a-zA-Z]+)/g, (_, cmd) => (Object.prototype.hasOwnProperty.call(TEX_MAP, cmd) ? TEX_MAP[cmd] : cmd));
    return out;
  }

  function appendInlineNodes(parent, rawText, doc) {
    const text = normalizeMathText(rawText);
    // Tokenize: image, link, code, bold, italic, sup, sub
    const re = /!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\(([^)\s]+)\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*\n]+)\*|\^\{([^}]+)\}|\^([A-Za-z0-9+\-]+)|_\{([^}]+)\}/g;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) {
        parent.appendChild(doc.createTextNode(text.slice(last, m.index)));
      }
      if (m[1] !== undefined && m[2] !== undefined) {
        // Image: render CSP-safe link card (never broken <img>!)
        const alt = m[1].trim() || "Figure";
        const url = m[2].trim();
        if (Store.isSafeHttpsUrl(url)) {
          const a = doc.createElement("a");
          a.href = url;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.className = "pyq-fig-link";
          a.textContent = `Open ${alt} on Source ↗`;
          parent.appendChild(a);
        } else {
          const sp = doc.createElement("span");
          sp.className = "pyq-blocked-link";
          sp.textContent = `[Figure: ${alt}]`;
          parent.appendChild(sp);
        }
      } else if (m[3] !== undefined && m[4] !== undefined) {
        // Link: strictly https:// only!
        const label = m[3];
        const url = m[4].trim();
        if (Store.isSafeHttpsUrl(url)) {
          const a = doc.createElement("a");
          a.href = url;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.className = "pyq-inline-link";
          a.textContent = label;
          parent.appendChild(a);
        } else {
          const sp = doc.createElement("span");
          sp.className = "pyq-blocked-link";
          sp.textContent = `${label} [unsafe link blocked]`;
          parent.appendChild(sp);
        }
      } else if (m[5] !== undefined) {
        const code = doc.createElement("code");
        code.className = "pyq-inline-code";
        appendInlineScriptsOnly(code, m[5], doc);
        parent.appendChild(code);
      } else if (m[6] !== undefined) {
        const strong = doc.createElement("strong");
        appendInlineNodes(strong, m[6], doc);
        parent.appendChild(strong);
      } else if (m[7] !== undefined) {
        const em = doc.createElement("em");
        appendInlineNodes(em, m[7], doc);
        parent.appendChild(em);
      } else if (m[8] !== undefined || m[9] !== undefined) {
        const sup = doc.createElement("sup");
        sup.textContent = m[8] !== undefined ? m[8] : m[9];
        parent.appendChild(sup);
      } else if (m[10] !== undefined) {
        const sub = doc.createElement("sub");
        sub.textContent = m[10];
        parent.appendChild(sub);
      }
      last = re.lastIndex;
    }
    if (last < text.length) {
      parent.appendChild(doc.createTextNode(text.slice(last)));
    }
  }

  function appendInlineScriptsOnly(parent, rawText, doc) {
    // Inside inline `10^6`, `2^21`, `T_t`, render crisp sup/sub while keeping text escaped!
    const text = String(rawText || "");
    const re = /\^\{([^}]+)\}|\^(\d+)|T_([a-zA-Z0-9]+)|P_([a-zA-Z0-9]+)/g;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) parent.appendChild(doc.createTextNode(text.slice(last, m.index)));
      if (m[1] !== undefined || m[2] !== undefined) {
        const sup = doc.createElement("sup");
        sup.textContent = m[1] !== undefined ? m[1] : m[2];
        parent.appendChild(sup);
      } else if (m[3] !== undefined) {
        parent.appendChild(doc.createTextNode("T"));
        const sub = doc.createElement("sub");
        sub.textContent = m[3];
        parent.appendChild(sub);
      } else if (m[4] !== undefined) {
        parent.appendChild(doc.createTextNode("P"));
        const sub = doc.createElement("sub");
        sub.textContent = m[4];
        parent.appendChild(sub);
      }
      last = re.lastIndex;
    }
    if (last < text.length) parent.appendChild(doc.createTextNode(text.slice(last)));
  }

  function renderSafeMarkdown(container, mdText) {
    if (!container) return;
    const doc = container.ownerDocument || document;
    while (container.firstChild) container.removeChild(container.firstChild);

    const lines = normalizeRawText(mdText).split("\n");
    let i = 0;
    while (i < lines.length) {
      const trimmed = lines[i].trim();
      if (!trimmed) {
        i++;
        continue;
      }

      // Fenced code block
      if (/^```/.test(trimmed)) {
        const codeLines = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i].trim())) {
          codeLines.push(lines[i]);
          i++;
        }
        i++; // skip closing fence
        const pre = doc.createElement("pre");
        pre.className = "pyq-code";
        const code = doc.createElement("code");
        code.textContent = codeLines.join("\n");
        pre.appendChild(code);
        container.appendChild(pre);
        continue;
      }

      // Markdown table
      if (trimmed.startsWith("|") && i + 1 < lines.length && /^\|[\s:|-]+\|?$/.test(lines[i + 1].trim())) {
        const headCells = trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
        const bodyRows = [];
        i += 2;
        while (i < lines.length && lines[i].trim().startsWith("|")) {
          bodyRows.push(lines[i].trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim()));
          i++;
        }
        const wrap = doc.createElement("div");
        wrap.className = "pyq-table-wrap";
        const table = doc.createElement("table");
        table.className = "pyq-md-table";
        const thead = doc.createElement("thead");
        const hr = doc.createElement("tr");
        for (const hc of headCells) {
          const th = doc.createElement("th");
          appendInlineNodes(th, hc, doc);
          hr.appendChild(th);
        }
        thead.appendChild(hr);
        table.appendChild(thead);
        const tbody = doc.createElement("tbody");
        for (const br of bodyRows) {
          const tr = doc.createElement("tr");
          for (const bc of br) {
            const td = doc.createElement("td");
            appendInlineNodes(td, bc, doc);
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        wrap.appendChild(table);
        container.appendChild(wrap);
        continue;
      }

      // Bullet list
      if (/^[-*]\s+/.test(trimmed)) {
        const ul = doc.createElement("ul");
        ul.className = "pyq-md-list";
        while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
          const li = doc.createElement("li");
          appendInlineNodes(li, lines[i].trim().replace(/^[-*]\s+/, ""), doc);
          ul.appendChild(li);
          i++;
        }
        container.appendChild(ul);
        continue;
      }

      // Paragraph
      const pLines = [];
      while (i < lines.length) {
        const t = lines[i].trim();
        if (!t || /^```/.test(t) || /^[-*]\s+/.test(t) || (t.startsWith("|") && i + 1 < lines.length && /^\|[\s:|-]+\|?$/.test(lines[i + 1].trim()))) {
          break;
        }
        pLines.push(t);
        i++;
      }
      if (pLines.length > 0) {
        const p = doc.createElement("p");
        p.className = "pyq-md-p";
        appendInlineNodes(p, pLines.join(" "), doc);
        container.appendChild(p);
      }
    }
  }

  // ---- Safe Read-Only GateOverflow Bookmarklet (Zero auto-fetch, zero Cloudflare bypass!) ----
  const GATEOVERFLOW_BOOKMARKLET = "javascript:(()=>{try{const u=location.href;if(!/^https:\\/\\/gateoverflow\\.in\\/\\d+/i.test(u)){alert('Open a single GateOverflow question page first.');return;}const t=(document.querySelector('h1,.qa-main-heading')?.innerText||'GateOverflow PYQ').trim();const q=(document.querySelector('.qa-q-view-content')?.innerText||'').trim();const opts=[];const lines=q.split('\\n').map(x=>x.trim()).filter(Boolean);const stem=[];for(const l of lines){const m=/^\\(?([A-D])\\)?[.)\\s]+(.+)$/.exec(l);if(m&&opts.length<4)opts.push({key:m[1],textMd:m[2].trim()});else stem.push(l);}const obj={examTag:t.slice(0,110),type:opts.length>=2?'MCQ':'NAT',marks:1,stemMd:stem.join('\\n').slice(0,4000),options:opts,answer:[],solutionStepsMd:[],trapNote:'',sourceUrl:u,sourceLabel:'GateOverflow'};const j=JSON.stringify(obj,null,2);navigator.clipboard.writeText(j).then(()=>alert('Copied PYQ JSON! Paste inside GATE 2028 Hub > PYQ Machine.')).catch(()=>prompt('Copy this JSON:',j));}catch(e){alert('Clip failed: '+e.message);}})();";

  // ---- Pre-bundled Verified CN 15Q No-OSI Sample Sheet (from CN_PYQ_Practice_Sheet_Dec25.md) ----
  const SAMPLE_CN_SHEET_MD = `# Computer Networks — Verified PYQ Practice Sheet (No-OSI Edition · Dec 25, 2026)

> **Target Time:** 30–40 minutes | **Total Questions:** 15 *(8 GATE CSE + 6 UGC NET CSE + 1 ISRO CSE)* | **Total Marks:** 21

## Part A — Addressing & Piggybacking *(Q1–Q2 | 1 Mark Each)*

### Q1. \`[UGC NET CSE | June 2026 | P2 | Q57]\` *(1-Mark MCQ)*
The problem(s) in piggybacking acknowledgement frames is:

- **I.** There is no need to send separate acknowledgement frames
- **II.** It requires more bandwidth
- **III.** To ascertain, how long the data link layer must wait for a packet onto which the acknowledgement is attached
- **IV.** Numbers of acknowledgement frames decrease

Choose the correct answer from the options given below:

- (A) I and IV only
- (B) II only
- (C) II and III only
- (D) III only

---

### Q2. \`[UGC NET CSE | Oct 2022 | P1 | Q33]\` *(1-Mark MCQ)*
Which of the following is correct for the destination MAC address \`4A:30:10:21:10:1A\`?

- (A) Unicast address
- (B) Multicast address
- (C) Broadcast address
- (D) Unicast and broadcast address

---

## Part B — Delays, Stop-and-Wait & Link Utilization Numericals *(Q3–Q9 | 13 Marks)*

### Q3. \`[GATE CSE 2023 | Q7]\` *(1-Mark MCQ)*
Suppose two hosts are connected by a point-to-point link and they are configured to use Stop-and-Wait protocol for reliable data transfer. Identify in which one of the following scenarios, the utilization of the link is the **lowest**.

- (A) Longer link length and lower transmission rate
- (B) Longer link length and higher transmission rate
- (C) Shorter link length and lower transmission rate
- (D) Shorter link length and higher transmission rate

---

### Q4. \`[GATE CSE 2025 | Set 2 | Q26]\` *(2-Mark MCQ)*
Suppose we are transmitting frames between two nodes using Stop-and-Wait protocol. The frame size is \`3000 bits\`. The transmission rate of the channel is \`2000 bps\` (bits/second) and the propagation delay between the two nodes is \`100 milliseconds\`. Assume that the processing times at the source and destination are negligible. Also, assume that the size of the acknowledgement packet is negligible. Which **ONE** of the following most accurately gives the channel utilization for the above scenario in percentage?

- (A) \`88.23\`
- (B) \`93.75\`
- (C) \`85.44\`
- (D) \`66.67\`

---

### Q5. \`[GATE CSE 2015 | Set 1 | Q53]\` *(2-Mark NAT)*
Suppose that the Stop-and-Wait protocol is used on a link with a bit rate of \`64 kilobits per second\` and \`20 milliseconds\` propagation delay. Assume that the transmission time for the acknowledgment and the processing time at nodes are negligible. Then the minimum frame size in **bytes** to achieve a link utilization of at least \`50%\` is __________.

---

### Q6. \`[GATE CSE 2016 | Set 1 | Q55]\` *(2-Mark NAT)*
A sender uses the Stop-and-Wait ARQ protocol for reliable transmission of frames. Frames are of size \`1000 bytes\` and the transmission rate at the sender is \`80 Kbps\` (\`1 Kbps = 1000 bits/second\`). Size of an acknowledgment is \`100 bytes\` and the transmission rate at the receiver is \`8 Kbps\`. The one-way propagation delay is \`100 milliseconds\`.

Assuming no frame is lost, the sender throughput is __________ bytes/second.

---

### Q7. \`[GATE CSE 2017 | Set 1 | Q45]\` *(2-Mark NAT)*
The values of parameters for the Stop-and-Wait ARQ protocol are as given below:

- Bit rate of the transmission channel = \`1 Mbps\`
- Propagation delay from sender to receiver = \`0.75 ms\`
- Time to process a frame = \`0.25 ms\`
- Number of bytes in the information frame = \`1980\`
- Number of bytes in the acknowledge frame = \`20\`
- Number of overhead bytes in the information frame = \`20\`

Assume there are no transmission errors. Then, the transmission efficiency (expressed in percentage) of the Stop-and-Wait ARQ protocol for the above parameters is __________ (correct to 2 decimal places).

---

### Q8. \`[GATE CSE 2012 | Q44]\` *(2-Mark MCQ)*
Consider a source computer (\`S\`) transmitting a file of size \`10^6 bits\` to a destination computer (\`D\`) over a network of two routers (\`R1\` and \`R2\`) and three links (\`L1\`, \`L2\`, and \`L3\`). \`L1\` connects \`S\` to \`R1\`; \`L2\` connects \`R1\` to \`R2\`; and \`L3\` connects \`R2\` to \`D\`. Let each link be of length \`100 km\`. Assume signals travel over each link at a speed of \`10^8 meters per second\`. Assume that the link bandwidth on each link is \`1 Mbps\`. Let the file be broken down into \`1000\` packets each of size \`1000\` bits. Find the total sum of transmission and propagation delays in transmitting the file from \`S\` to \`D\`?

- (A) \`1005 ms\`
- (B) \`1010 ms\`
- (C) \`3000 ms\`
- (D) \`3003 ms\`

---

### Q9. \`[GATE CSE 2015 | Set 3 | Q36]\` *(2-Mark NAT)*
Two hosts are connected via a packet switch with \`10^7 bits per second\` links. Each link has a propagation delay of \`20 microseconds\`. The switch begins forwarding a packet \`35 microseconds\` after it receives the same. If \`10000 bits\` of data are to be transmitted between the two hosts using a packet size of \`5000 bits\`, the time elapsed between the transmission of the first bit of data and the reception of the last bit of the data in **microseconds** is __________.

---

## Part C — IPv4 Classful Addressing *(Q10–Q15 | 1 Mark Each)*

### Q10. \`[GATE CSE 2012 | Q23]\` *(1-Mark MCQ)*
In the IPv4 addressing format, the number of networks allowed under Class \`C\` addresses is:

- (A) \`2^14\`
- (B) \`2^7\`
- (C) \`2^21\`
- (D) \`2^24\`

---

### Q11. \`[UGC NET CSE | Dec 2006 | P2 | Q28]\` *(1-Mark MCQ)*
The network \`198.78.41.0\` is a:

- (A) Class A Network
- (B) Class B Network
- (C) Class C Network
- (D) Class D Network

---

### Q12. \`[UGC NET CSE | Dec 2012 | P3 | Q15]\` *(1-Mark MCQ)*
In classful addressing, an IP address \`123.23.56.4\` belongs to _____ format.

- (A) A
- (B) B
- (C) C
- (D) D

---

### Q13. \`[UGC NET CSE | Dec 2019 | P2 | Q53]\` *(1-Mark MCQ)*
Which of the following class of IP address has the last address as \`223.255.255.255\`?

- (A) Class A
- (B) Class B
- (C) Class C
- (D) Class D

---

### Q14. \`[ISRO CSE 2007 | Q73]\` *(1-Mark MCQ)*
Range of IP Address from \`224.0.0.0\` to \`239.255.255.255\` are:

- (A) Reserved for loopback
- (B) Reserved for broadcast
- (C) Used for multicast packets
- (D) Reserved for future addressing

---

### Q15. \`[UGC NET CSE | June 2019 | P2 | Q85]\` *(1-Mark MCQ)*
Consider the following two statements with respect to IPv4 in computer networking:

- **P:** The loopback (IP) address is a member of class B network.
- **Q:** The loopback (IP) address is used to send a packet from host to itself.

What can you say about the statements P and Q?

- (A) \`P – True; Q – False\`
- (B) \`P – False; Q – True\`
- (C) \`P – True; Q – True\`
- (D) \`P – False; Q – False\`

---

## Answer Key & Step-by-Step Solutions

### Quick Answer Key

| Q# | Ans | Q# | Ans | Q# | Ans |
| :-: | :-: | :-: | :-: | :-: | :-: |
| **Q1** | **(D)** | **Q6** | **\`2500\`** | **Q11** | **(C)** |
| **Q2** | **(A)** | **Q7** | **\`88.34\`** *(range \`86.5–89.5\`)* | **Q12** | **(A)** |
| **Q3** | **(B)** | **Q8** | **(A)** | **Q13** | **(C)** |
| **Q4** | **(A)** | **Q9** | **\`1575\`** | **Q14** | **(C)** |
| **Q5** | **\`320\`** | **Q10** | **(C)** | **Q15** | **(B)** |

---

### Part A Solutions

- **Q1 — \`(D)\` III only** | [GateOverflow 544424](https://gateoverflow.in/544424/ugc-net-cse-june-2026-part-2-question-57)
  - \`I\` and \`IV\` are **advantages** of piggybacking (not problems). \`II\` is **false** (piggybacking saves bandwidth). The real design **problem** (\`III\`) is deciding how long to wait for an outgoing reverse data packet before sending a standalone ACK.
  - *GATE Trap:* Questions asking for the *problem* slip advantages into the list to lure skimmers.

- **Q2 — \`(A)\` Unicast address** | [GateOverflow 386124](https://gateoverflow.in/386124/ugc-net-cse-october-2022-part-1-question-33)
  - Check the **LSB of the first byte**: \`0\` = Unicast, \`1\` = Multicast, all \`FF\` = Broadcast.
  - First byte = \`0x4A\` = \`01001010\`. LSB = **\`0\`** → **Unicast address**.
  - *GATE Trap:* Hex \`A\` = \`10\` (even → LSB \`0\`), NOT odd!

---

### Part B Solutions

- **Q3 — \`(B)\` Longer link length and higher transmission rate** | [GateOverflow 399305](https://gateoverflow.in/399305/gate-cse-2023-question-7)
  - Stop-and-Wait efficiency: \`η = T_t / (T_t + 2·P_t) = 1 / (1 + (2·d·B) / (v·L))\`.
  - To **minimize** \`η\`, make \`(2·d·B) / (v·L)\` as **large** as possible → **longer link length (\`d\`)** and **higher transmission rate (\`B\`)**.
  - *GATE Trap:* Intuition whispers "higher bandwidth = better utilization", which is *backwards* for Stop-and-Wait!

- **Q4 — \`(A)\` \`88.23\`** | [GateOverflow 460809](https://gateoverflow.in/460809/gate-cse-2025-set-2-question-26)
  - \`T_t = 3000 bits / 2000 bps = 1.5 s\`
  - \`P_t = 100 ms = 0.1 s\` → \`2·P_t = 0.2 s\`
  - \`η = 1.5 / (1.5 + 0.2) = 1.5 / 1.7 ≈ 0.88235\` → **\`88.23%\`**
  - *GATE Trap:* Forgetting to multiply \`P_t\` by \`2\` gives \`1.5 / 1.6 = 93.75%\` — bait option **\`(B)\`**!

- **Q5 — \`320\` bytes** | [GateOverflow 8363](https://gateoverflow.in/8363/gate-cse-2015-set-1-question-53)
  - For \`η ≥ 50%\`: \`T_t ≥ 2·P_t\` → \`2·P_t = 40 ms = 0.04 s\`.
  - \`L_min = 64000 bps × 0.04 s = 2560 bits = 320 bytes\`.
  - *GATE Trap:* Typing \`2560\` (bits) instead of \`320\` (bytes)!

- **Q6 — \`2500\` bytes/second** | [GateOverflow 39696](https://gateoverflow.in/39696/gate-cse-2016-set-1-question-55)
  - \`T_t(data) = 0.1 s\`, \`2·P_t = 0.2 s\`, \`T_t(ack) = 0.1 s\` → \`T_total = 0.4 s\`.
  - Throughput = \`1000 bytes / 0.4 s = 2500 bytes/sec\`.
  - *GATE Trap:* Receiver sends ACK at \`8 Kbps\` (10× slower than sender!), so ACK \`T_t\` is NOT negligible!

- **Q7 — \`88.34%\` *(Official GATE Range: \`86.5% – 89.5%\`)*** | [GateOverflow 118328](https://gateoverflow.in/118328/gate-cse-2017-set-1-question-45)
  - Payload = \`1980 − 20 = 1960 bytes\` → \`T_payload = 15.68 ms\`.
  - \`T_t(info) = 15.84 ms\`, \`T_t(ack) = 0.16 ms\`, \`2·P_t = 1.50 ms\`, \`T_proc = 0.25 ms\`.
  - \`η = 15.68 / 17.75 ≈ 88.34%\`.
  - *GATE Trap:* Subtract \`20 B\` overhead in the numerator (useful payload), keep full \`1980 B\` frame in the denominator!

- **Q8 — \`(A)\` \`1005 ms\`** | [GateOverflow 2153](https://gateoverflow.in/2153/gate-cse-2012-question-44)
  - Per packet per link: \`T_t = 1 ms\`, \`P_t = 1 ms\`.
  - Packet 1 traverses 3 links: arrives at \`3 × (1 + 1) = 6 ms\`. Remaining 999 packets arrive 1 every \`1 ms\`.
  - Total = \`6 + 999 × 1 = 1005 ms\`.
  - *GATE Trap:* Multiplying \`1000 × 3 = 3000 ms\` forgets that packets pipeline across links!

- **Q9 — \`1575\` µs** | [GateOverflow 8495](https://gateoverflow.in/8495/gate-cse-2015-set-3-question-36)
  - Per packet per link: \`T_t = 500 µs\`, \`P_t = 20 µs\`, Switch processing = \`35 µs\`.
  - Packet 1 reaches D at \`1075 µs\`. Packet 2 leaves switch at \`1055 µs\` → reaches D at **\`1575 µs\`**.
  - *GATE Trap:* Always track \`max(prev_fwd_end, ready_time)\` at the switch!

---

### Part C Solutions

- **Q10 — \`(C)\` \`2^21\`** | [GateOverflow 1606](https://gateoverflow.in/1606/gate-cse-2012-question-23)
  - Class C prefix \`110\` (3 bits fixed) out of 24 Network ID bits → \`2^21 = 2,097,152\` networks.
  - *GATE Trap:* Do NOT subtract \`2\` for Class C network count (only Class A loses \`0.x.x.x\` and \`127.x.x.x\`).

- **Q11 — \`(C)\` Class C Network** | [GateOverflow 335643](https://gateoverflow.in/335643/ugc-net-cse-december-2006-part-2-question-28)
  - First octet \`198\` lies in \`192–223\` → **Class C**.

- **Q12 — \`(A)\` A** | [GateOverflow 57379](https://gateoverflow.in/57379/ugc-net-cse-december-2012-part-3-question-15)
  - First octet \`123\` lies in \`1–126\` → **Class A**.
  - *GATE Trap:* \`127\` is loopback, NOT \`123\`!

- **Q13 — \`(C)\` Class C** | [GateOverflow 360780](https://gateoverflow.in/360780/ugc-net-cse-december-2019-part-2-question-53)
  - Class C range is \`192.0.0.0 – 223.255.255.255\`.

- **Q14 — \`(C)\` Used for multicast packets** | [GateOverflow 49643](https://gateoverflow.in/49643/isro-cse-2007-question-73)
  - \`224.0.0.0 – 239.255.255.255\` is **Class D** (multicast).

- **Q15 — \`(B)\` \`P – False; Q – True\`** | [GateOverflow 316194](https://gateoverflow.in/316194/ugc-net-cse-june-2019-part-2-question-85)
  - Loopback \`127.x.y.z\` starts with binary \`0\` → **Class A**, NOT Class B! So **P is False**, **Q is True**.
  - *GATE Trap:* Because \`127\` sits right beside \`128\`, students frequently misplace it in Class B!
`;

  return {
    inferSubjectId,
    parseMarkdownSheet,
    parseJsonSheet,
    parseSheetInput,
    renderSafeMarkdown,
    GATEOVERFLOW_BOOKMARKLET,
    SAMPLE_CN_SHEET_MD,
  };
});
