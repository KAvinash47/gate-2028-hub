"""RAM-only phase breadcrumb timeline, 10s alt-tab debouncer & auto-subject scorer.

Strictly zero disk reads/writes and zero images/screenshots stored.
Attaches to ProctorEngine purely via register_hook() and status extender callback.
"""

from __future__ import annotations

import math
import re
import threading
import time
from typing import Any, Callable

from .activity_log import ACTIVITY_LOG, ActivityLog
from .config import FORBIDDEN_KEYS

VALID_PHASES: tuple[str, ...] = ("revision", "lecture", "notes", "pyq", "practice", "other")
VALID_PHASE_SET = frozenset(VALID_PHASES)

SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
_WHITESPACE_RE = re.compile(r"\s+")
_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_TAG_RE = re.compile(r"<[^>]*>")
_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
_BROWSER_SUFFIX_RE = re.compile(
    r"\s*[-|–—·]\s*(google chrome|microsoft edge|brave|mozilla firefox|opera|vivaldi|arc|zen browser|"
    r"visual studio code|microsoft onenote|onenote|vlc media player|adobe acrobat(?: reader)?|"
    r"sumatrapdf|foxit pdf reader|obsidian|notion|youtube)\s*$",
    re.IGNORECASE,
)
_UNREAD_PREFIX_RE = re.compile(r"^\(\d+\)\s*")

_STOPWORDS = frozenset({
    "the", "and", "for", "with", "from", "into", "that", "this", "are", "was", "were", "will",
    "have", "has", "not", "but", "you", "your", "our", "all", "can", "out", "new", "day", "part",
    "pdf", "mp4", "mkv", "avi", "mov", "webm", "doc", "docx", "ppt", "pptx", "txt", "md", "html",
    "chrome", "msedge", "edge", "brave", "firefox", "opera", "google", "microsoft", "window",
    "tab", "page", "file", "app", "home", "gate", "2024", "2025", "2026", "2027", "2028",
    "lec", "lecture", "class", "notes", "note", "chapter", "unit", "module", "topic", "ep",
    "video", "tutorial", "course", "playlist", "series", "full", "complete", "one", "shot",
    "revision", "revise", "recap", "summary", "pyq", "pyqs", "mock", "test", "quiz",
})
_GENERIC_SINGLE_TOKENS = frozenset({
    "address", "tree", "trees", "list", "lists", "code", "set", "sets", "time", "line", "lines",
    "form", "data", "type", "types", "mode", "modes", "base", "node", "nodes", "path", "file",
    "name", "page", "view", "text", "link", "links", "task", "work", "plan", "part", "read",
    "block", "order", "group", "table", "index", "stack", "queue", "graph", "field", "state",
    "model", "level", "layer", "space", "frame", "event", "query", "value", "basic", "basics",
    "intro", "point", "range", "shift", "count", "check", "split", "merge", "build", "learn",
    "study", "start", "guide", "sheet", "chart", "paper", "solve", "error", "input", "output",
})

_NEUTRAL_APP_KEYWORDS = (
    "explorer",
    "shellexperiencehost",
    "searchhost",
    "startmenuexperiencehost",
    "applicationframehost",
    "lockapp",
    "dwm",
    "taskmgr",
)
_NEUTRAL_TITLE_KEYWORDS = (
    "gate-2028-hub",
    "daily consistency tracker",
    "gate 2028 hub",
    "program manager",
    "task switching",
    "windows default lock screen",
)

# Deterministic regex rules (compiled once for <0.1ms hot-path classification)
_PYQ_RE = re.compile(
    r"(?:\bpyqs?\b|\bgate\s*overflow\b|\bgateoverflow\b|\bmock\s*(?:test|series|exam)?\b|"
    r"\btest\s*series\b|\bquiz\b|\bmcqs?\b|\bmsqs?\b|\bnats?\b|\bpractice\s*set\b|"
    r"\bquestions?\b|\bnumericals?\b|\bworkbook\b|\bdpp\b|\bgate\s*(?:199\d|20[0-2]\d)\b|"
    r"\bprevious\s*year\b|\bproblem\s*set\b|\bquestion\s*bank\b)",
    re.IGNORECASE,
)
_REVISION_RE = re.compile(
    r"(?:\brevision\b|\brevis(?:e|ing)\b|\bflashcards?\b|\bformula(?:e|s)?\b|\brecap\b|"
    r"\bsummary\b|\banki\b|\bcheat\s*sheet\b|\bshort\s*notes\b|\bquick\s*review\b|"
    r"\bspaced\s*rep\b|\bsrs\b)",
    re.IGNORECASE,
)
_NOTES_APPS = frozenset({
    "onenote", "obsidian", "notion", "logseq", "winword", "word", "goodnotes",
    "xournal", "xournalpp", "excalidraw", "typst", "notepad", "notepad++", "evernote",
    "joplin", "craft", "typora",
})
_NOTES_TITLE_RE = re.compile(
    r"(?:\bonenote\b|\bobsidian\b|\bnotion\b|\blogseq\b|\bexcalidraw\b|\boverleaf\b|"
    r"\bgoodnotes\b|\bxournal\b|\btypst\b|\bmy\s*notes\b|\bnotes\b)",
    re.IGNORECASE,
)
_LECTURE_APPS = frozenset({"vlc", "potplayer", "potplayermini64", "mpv", "kmplayer", "wmplayer"})
_LECTURE_TITLE_RE = re.compile(
    r"(?:\blec(?:ture)?\s*\d*\b|\bclass\s*\d+\b|\bpart\s*\d+\b|\bep(?:isode)?\s*\d+\b|"
    r"\bnptel\b|\bplaylist\b|\bgate\s*smashers\b|\bamit\s*khurana\b|\brbr\b|"
    r"\bapplied\s*gate\b|\bpw\s*gate\b|\bunacademy\b|\bgeeksforgeeks\b|\btutorial\b|"
    r"\bwalkthrough\b|\bcourse\b|\byoutube\b)",
    re.IGNORECASE,
)
_PRACTICE_APPS = frozenset({
    "code", "pycharm64", "pycharm", "idea64", "intellij", "clion64", "clion",
    "jupyter", "gcc", "g++", "gdb", "windowsterminal", "terminal", "powershell",
    "pwsh", "cmd", "wt", "wireshark", "packettracer", "mysqlworkbench", "dbeaver",
    "sublime_text", "nvim", "vim", "emacs", "devenv",
})
_PRACTICE_TITLE_RE = re.compile(
    r"(?:\bleetcode\b|\bcodechef\b|\bhackerrank\b|\bcodeforces\b|\bgfg\s*practice\b|"
    r"\bwireshark\b|\bpacket\s*tracer\b|\bjupyter\b|\bvisual\s*studio\s*code\b|"
    r"\bvs\s*code\b|\bsql\s*playground\b|\bcoding\s*lab\b)",
    re.IGNORECASE,
)

# Default fallback keyword catalog (used only if caller doesn't pass subjectCatalog)
DEFAULT_SUBJECT_KEYWORDS: dict[str, tuple[str, ...]] = {
    "Computer Networks": ("subnet", "cidr", "ipv4", "ipv6", "tcp", "udp", "osi", "arp", "bgp", "ospf", "routing", "ethernet", "csma", "vlan", "nat", "dhcp", "dns", "http", "sliding window", "stop and wait", "go back n", "selective repeat", "crc", "hamming", "network"),
    "Operating Systems": ("paging", "segmentation", "deadlock", "semaphore", "mutex", "process", "thread", "scheduling", "round robin", "sjf", "banker", "virtual memory", "thrashing", "tlb", "inode", "disk scheduling", "fork", "cpu scheduling", "operating system"),
    "Databases (DBMS)": ("sql", "b+ tree", "b tree", "b-tree", "normalization", "bcnf", "3nf", "2nf", "serializability", "conflict serial", "transaction", "acid", "er diagram", "relational algebra", "functional dependency", "indexing", "dbms", "database"),
    "Data Structures": ("linked list", "binary tree", "bst", "avl", "heap", "stack", "queue", "hashing", "trie", "segment tree", "fenwick", "data structure"),
    "Algorithms": ("dijkstra", "bellman", "kruskal", "prim", "floyd", "dynamic programming", "greedy", "divide and conquer", "quicksort", "mergesort", "heapsort", "knapsack", "np complete", "asymptotic", "recurrence", "master theorem", "algorithm", "clrs"),
    "Theory of Computation": ("dfa", "nfa", "regular expression", "pumping lemma", "cfg", "pda", "turing", "decidability", "undecidable", "rice theorem", "chomsky", "automata", "toc", "myhill"),
    "Compiler Design": ("lexical", "parser", "ll(1)", "lr(0)", "slr", "lalr", "clr", "sdt", "three address", "tac", "dag", "basic block", "liveness", "first follow", "compiler"),
    "COA": ("pipeline", "hazard", "cache", "alu", "ieee 754", "addressing mode", "microprogram", "control unit", "dma", "interrupt", "coa", "instruction set", "risc", "cisc"),
    "Digital Logic": ("karnaugh", "k-map", "boolean", "flip flop", "jk flip", "d flip", "latch", "mux", "multiplexer", "decoder", "encoder", "counter", "register", "adder", "twos complement", "digital logic"),
    "Discrete Mathematics": ("graph theory", "graph coloring", "poset", "hasse", "lattice", "group theory", "monoid", "combinatorics", "pigeonhole", "generating function", "proposition", "predicate", "discrete math", "discrete", "trees & graph"),
    "Engineering Mathematics": ("eigenvalue", "eigenvector", "matrix", "determinant", "rank", "bayes", "poisson", "normal distribution", "probability", "calculus", "taylor", "derivative", "integral", "linear algebra"),
    "C Programming": ("pointer", "malloc", "calloc", "recursion", "struct", "union", "typedef", "static variable", "c programming", "c language"),
    "General Aptitude": ("aptitude", "verbal", "syllogism", "ratio", "permutation", "percentage", "data interpretation", "reasoning"),
}

MIN_COMMIT_DWELL_SEC = 10.0
MAX_TIMELINE_BLOCKS = 12
MAX_RAW_BLOCKS = 64
MAX_RECENT_TOPICS = 25
MAX_SUBJECT_CATALOG = 20
MAX_KEYWORDS_PER_SUBJECT = 24
MAX_TITLE_SAMPLES = 30
SUBJECT_DECAY_HALF_LIFE_SEC = 900.0  # 15 min decaying window
SUBJECT_MIN_EVIDENCE_SEC = 180.0     # 3 min direct evidence
SUBJECT_MIN_ZERO_LOGGED_SEC = 90.0   # 90s when logged subject has 0s evidence
SUBJECT_MIN_SHARE = 0.70
SUBJECT_MIN_CONFIDENCE = 0.72
SUBJECT_DRIFT_HABIT_SEC = 600.0      # 10 min sustained drift for habit tag


def _clean_plain(raw: Any, max_len: int) -> str:
    if not isinstance(raw, str):
        return ""
    s = _CTRL_RE.sub("", raw)
    s = _TAG_RE.sub("", s)
    s = s.replace("<", "").replace(">", "")
    s = _WHITESPACE_RE.sub(" ", s).strip()
    return s[:max_len]


def _tokenize(text: str) -> list[str]:
    low = _NON_ALNUM_RE.sub(" ", text.lower()).strip()
    return [tok for tok in low.split() if len(tok) >= 2 and tok not in _STOPWORDS]


def _clean_topic_label(title: str, fallback: str = "") -> str:
    t = _clean_plain(title, 180)
    if not t:
        return _clean_plain(fallback, 40)
    t = _UNREAD_PREFIX_RE.sub("", t)
    # Strip trailing app/browser suffixes repeatedly (e.g. "Lec 05 - YouTube - Google Chrome")
    for _ in range(3):
        nt = _BROWSER_SUFFIX_RE.sub("", t).strip()
        if nt == t:
            break
        t = nt
    # Drop file extensions at end of filename
    t = re.sub(r"\.(?:mp4|mkv|avi|pdf|docx?|pptx?|txt|md|py|c|cpp|java|js)$", "", t, flags=re.IGNORECASE).strip()
    # If hyphen/pipe separated, pick the richest concise segment
    parts = [p.strip() for p in re.split(r"\s*[-|–—·]\s*", t) if p.strip()]
    if len(parts) >= 2:
        # Filter out pure generic prefixes like "GATE CN" or "Lec 05" only if another segment is more descriptive
        scored = []
        for p in parts:
            toks = _tokenize(p)
            scored.append((len(toks), len(p), p))
        scored.sort(key=lambda x: (x[0], -abs(x[1] - 24)), reverse=True)
        pick = scored[0][2]
        # Prefer combined label if short enough (<= 40) and clean
        combined = " - ".join(parts[-2:]) if len(parts[-2:]) == 2 else pick
        if len(pick) <= 40:
            t = pick
        elif len(combined) <= 40:
            t = combined
        else:
            t = pick[:40].rstrip(" ,;:-")
    return _clean_plain(t, 40) or _clean_plain(fallback, 40)


def _is_neutral_window(app_low: str, title_low: str) -> bool:
    if not app_low and not title_low:
        return True
    if any(k in title_low for k in _NEUTRAL_TITLE_KEYWORDS):
        return True
    if app_low in _NEUTRAL_APP_KEYWORDS:
        return True
    # Bare browser new tab / empty title
    if app_low in {"chrome", "msedge", "brave", "firefox", "opera"} and title_low in {
        "", "new tab", "untitled", "about:blank",
    }:
        return True
    return False


def _sanitize_recent_topics(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw[:MAX_RECENT_TOPICS * 2]:
        if not isinstance(item, dict):
            continue
        if any(k in FORBIDDEN_KEYS for k in item.keys()):
            continue
        topic = _clean_plain(item.get("topic", ""), 80)
        if not topic:
            continue
        norm = topic.lower()
        if norm in seen:
            continue
        seen.add(norm)
        subject = _clean_plain(item.get("subject", ""), 64)
        ch_id = str(item.get("chapterId", "") or "").strip()
        if not SAFE_ID_RE.match(ch_id) or ch_id in FORBIDDEN_KEYS:
            ch_id = ""
        try:
            days_ago = max(0, min(365, int(item.get("daysAgo", 1))))
        except (TypeError, ValueError):
            days_ago = 1
        tokens = set(_tokenize(topic))
        out.append({
            "subject": subject,
            "topic": topic,
            "norm": norm,
            "tokens": tokens,
            "chapterId": ch_id,
            "daysAgo": days_ago,
        })
        if len(out) >= MAX_RECENT_TOPICS:
            break
    return out


def _sanitize_subject_catalog(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    seen_names: set[str] = set()
    for item in raw[:MAX_SUBJECT_CATALOG * 2]:
        if not isinstance(item, dict):
            continue
        if any(k in FORBIDDEN_KEYS for k in item.keys()):
            continue
        name = _clean_plain(item.get("name", ""), 64)
        if not name or name.lower() in seen_names:
            continue
        kws_raw = item.get("keywords", [])
        if not isinstance(kws_raw, list):
            continue
        kws: list[str] = []
        seen_kw: set[str] = set()
        for kw in kws_raw[:MAX_KEYWORDS_PER_SUBJECT * 2]:
            ck = _clean_plain(kw, 32).lower()
            if len(ck) < 2 or ck in seen_kw or ck in FORBIDDEN_KEYS:
                continue
            seen_kw.add(ck)
            kws.append(ck)
            if len(kws) >= MAX_KEYWORDS_PER_SUBJECT:
                break
        if kws:
            seen_names.add(name.lower())
            out.append({"name": name, "keywords": tuple(kws)})
            if len(out) >= MAX_SUBJECT_CATALOG:
                break
    return out


def _keyword_match(kw: str, haystack: str) -> bool:
    if not kw or not haystack:
        return False
    if len(kw) <= 4 and " " not in kw and "-" not in kw:
        return bool(re.search(rf"(?<![a-z0-9]){re.escape(kw)}(?![a-z0-9])", haystack))
    return kw in haystack


def _topic_matches_window(entry: dict[str, Any], title_low: str, title_tokens: set[str]) -> bool:
    norm = entry["norm"]
    toks: set[str] = entry["tokens"]
    if not toks:
        return False
    if len(toks) == 1:
        only = next(iter(toks))
        if len(only) < 5 or only in _GENERIC_SINGLE_TOKENS or only in _STOPWORDS:
            return False
        return bool(re.search(rf"(?<![a-z0-9]){re.escape(only)}(?![a-z0-9])", title_low))
    if len(norm) >= 6 and re.search(rf"(?<![a-z0-9]){re.escape(norm)}(?![a-z0-9])", title_low):
        return True
    overlap = len(toks & title_tokens)
    if overlap >= 2:
        return True
    if overlap >= 1 and (overlap / len(toks)) >= 0.6:
        return True
    return False


def classify_phase_deterministic(
    app: str,
    title: str,
    recent_topics: list[dict[str, Any]] | None = None,
) -> tuple[str, str, dict[str, Any] | None]:
    """
    Classify study window into (phase, topic_label, matched_recent_topic).
    Strict precedence:
      1. Explicit PYQ / mock / GATE Overflow -> "pyq" (even if matching recent topic!)
      2. Revision-first (recentTopics match OR explicit revision keywords) -> "revision"
      3. Notes apps/titles -> "notes"
      4. Lecture apps/titles -> "lecture"
      5. Practice IDEs/labs/coding -> "practice"
      6. Fallback -> "other"
    """
    app_low = (app or "").strip().lower()
    title_low = (title or "").strip().lower()
    combined = f"{app_low} {title_low}".strip()
    title_tokens = set(_tokenize(title_low))

    # 1. Explicit PYQ / mock check BEFORE notes/lecture/revision
    if _PYQ_RE.search(title_low):
        return ("pyq", _clean_topic_label(title, "PYQ Practice"), None)

    # 2. Revision-first check against recentTopics[]
    if recent_topics:
        for entry in recent_topics:
            if _topic_matches_window(entry, title_low, title_tokens):
                # Re-opening a recent topic in notes/obsidian/onenote OR revisiting a previous video/PDF
                return ("revision", _clean_plain(entry["topic"], 40), entry)

    # 2b. Explicit revision/formula/recap keywords
    if _REVISION_RE.search(title_low):
        return ("revision", _clean_topic_label(title, "Revision"), None)

    # 3. Explicit Notes
    if app_low in _NOTES_APPS or _NOTES_TITLE_RE.search(title_low):
        return ("notes", _clean_topic_label(title, "Notes"), None)

    # 4. Explicit Lecture
    if app_low in _LECTURE_APPS or _LECTURE_TITLE_RE.search(title_low):
        return ("lecture", _clean_topic_label(title, "Lecture"), None)

    # 5. Explicit Practice / Coding / Lab
    if app_low in _PRACTICE_APPS or _PRACTICE_TITLE_RE.search(combined):
        return ("practice", _clean_topic_label(title, "Practice"), None)

    return ("other", _clean_topic_label(title, ""), None)


def merge_and_cap_blocks(blocks: list[dict[str, Any]], max_blocks: int = MAX_TIMELINE_BLOCKS) -> list[dict[str, Any]]:
    """Merge consecutive identical phase blocks and cap list length to max_blocks."""
    merged: list[dict[str, Any]] = []
    for raw in blocks:
        p = raw.get("p", "other")
        if p not in VALID_PHASE_SET:
            p = "other"
        s = int(round(float(raw.get("s", 0))))
        if s <= 0:
            continue
        t = _clean_plain(raw.get("t", ""), 40)
        if merged and merged[-1]["p"] == p:
            merged[-1]["s"] += s
            if not merged[-1].get("t") and t:
                merged[-1]["t"] = t
        else:
            item: dict[str, Any] = {"p": p, "s": s}
            if t:
                item["t"] = t
            merged.append(item)

    while len(merged) > max_blocks:
        # Merge the smallest block into its shorter neighbor (or same-phase neighbor if adjacent)
        min_idx = min(range(len(merged)), key=lambda i: merged[i]["s"])
        if min_idx == 0:
            target = 1
        elif min_idx == len(merged) - 1:
            target = min_idx - 1
        else:
            target = min_idx - 1 if merged[min_idx - 1]["s"] <= merged[min_idx + 1]["s"] else min_idx + 1
        if target < min_idx:
            merged[target]["s"] += merged[min_idx]["s"]
            merged.pop(min_idx)
        else:
            merged[target]["s"] += merged[min_idx]["s"]
            if not merged[target].get("t") and merged[min_idx].get("t"):
                merged[target]["t"] = merged[min_idx]["t"]
            merged.pop(min_idx)
    return merged


def trim_blocks_from_tail(blocks: list[dict[str, Any]], subtract_sec: float) -> list[dict[str, Any]]:
    rem = max(0.0, float(subtract_sec))
    out = [dict(b) for b in blocks]
    while rem > 0 and out:
        last_s = float(out[-1].get("s", 0))
        if last_s <= rem:
            rem -= last_s
            out.pop()
        else:
            out[-1]["s"] = round(last_s - rem, 2)
            rem = 0.0
    return out


def compute_revision_first(blocks: list[dict[str, Any]], active_sec: float) -> bool:
    if not blocks or active_sec < 60.0:
        return False
    # Check 1: first substantive merged block is revision and lasts >= 3 min (180s)
    if blocks[0].get("p") == "revision" and float(blocks[0].get("s", 0)) >= 180.0:
        return True
    # Check 2: cumulative revision in first 25 min (or first 30% for shorter >= 10m sessions) >= 5 min
    if active_sec >= 600.0:
        window_limit = min(1500.0, active_sec * 0.30 if active_sec < 1500.0 else 1500.0)
        cursor = 0.0
        rev_early = 0.0
        for b in blocks:
            dur = float(b.get("s", 0))
            if cursor >= window_limit:
                break
            overlap = min(dur, window_limit - cursor)
            if b.get("p") == "revision":
                rev_early += overlap
            cursor += dur
        if rev_early >= 300.0:
            return True
    return False


class TimelineTracker:
    """
    RAM-only session analyst attached to ProctorEngine via hooks.
    Tracks:
      - Debounced (10s) merged phase breadcrumb timeline
      - Active study vs paused/distracted seconds
      - Longest uninterrupted study block (for deep_block habit tag)
      - Auto-subject detection with decaying 15-min scoring window
      - Capped sanitized window title samples (for grounded LLM summary)
    """

    def __init__(
        self,
        time_fn: Callable[[], float] | None = None,
        activity_log: ActivityLog | None = None,
    ) -> None:
        self._now = time_fn or time.monotonic
        self._log = activity_log if activity_log is not None else ACTIVITY_LOG
        self._lock = threading.Lock()
        self._reset_locked()

    def _reset_locked(self) -> None:
        self._active = False
        self._session_id = ""
        self._logged_subject = ""
        self._chapter = ""
        self._notebook_mode = False
        self._recent_topics: list[dict[str, Any]] = []
        self._subject_catalog: list[dict[str, Any]] = self._default_catalog()
        self._phase_totals: dict[str, float] = {p: 0.0 for p in VALID_PHASES}
        self._blocks: list[dict[str, Any]] = []
        self._pending: dict[str, Any] | None = None  # {p, t, s, app, title, neutral}
        self._micro_study_sec = 0.0
        self._micro_study_phase = "other"
        self._micro_study_topic = ""
        self._current_phase = "other"
        self._active_sec = 0.0
        self._paused_sec = 0.0
        self._distracted_sec = 0.0
        self._current_streak_sec = 0.0
        self._longest_streak_sec = 0.0
        self._subject_scores: dict[str, float] = {}
        self._subject_raw_sec: dict[str, float] = {}
        self._subject_last_reason: dict[str, str] = {}
        self._last_score_decay_sec = 0.0
        self._drift_sustained_sec = 0.0
        self._last_logged_phase = ""
        self._last_logged_detected_sub = ""
        self._observed_titles: list[str] = []
        self._observed_titles_seen: set[str] = set()
        self._observed_topics: list[str] = []
        self._observed_topics_seen: set[str] = set()
        self._dirty_ver = 0

    def _mark_dirty_locked(self) -> None:
        self._dirty_ver += 1

    def get_dirty_version(self) -> int:
        with self._lock:
            return self._dirty_ver

    def get_session_id(self) -> str:
        with self._lock:
            return self._session_id

    @staticmethod
    def _default_catalog() -> list[dict[str, Any]]:
        return [{"name": k, "keywords": v} for k, v in DEFAULT_SUBJECT_KEYWORDS.items()]

    def attach(self, engine: Any) -> None:
        """Attach via ProctorEngine's pluggable hook registry + status extender."""
        engine.register_hook("session_start", self._on_session_start)
        engine.register_hook("window_sample", self._on_window_sample)
        engine.register_hook("state_change", self._on_state_change)
        engine.register_hook("session_stop", self._on_session_stop)
        if hasattr(engine, "register_status_extender"):
            engine.register_status_extender(self.augment_status)

    def reset(self) -> None:
        with self._lock:
            self._reset_locked()

    def set_session_context(
        self,
        recent_topics: Any = None,
        subject_catalog: Any = None,
    ) -> None:
        clean_recent = _sanitize_recent_topics(recent_topics)
        clean_cat = _sanitize_subject_catalog(subject_catalog)
        with self._lock:
            self._recent_topics = clean_recent
            # Keep custom catalog if provided, otherwise merge defaults for unmatched subjects
            if clean_cat:
                seen_names = {c["name"].lower() for c in clean_cat}
                merged = list(clean_cat)
                for d in self._default_catalog():
                    if d["name"].lower() not in seen_names and len(merged) < MAX_SUBJECT_CATALOG:
                        merged.append(d)
                self._subject_catalog = merged
            else:
                self._subject_catalog = self._default_catalog()

    def _on_session_start(self, evt: dict[str, Any]) -> None:
        with self._lock:
            raw_sid = str(evt.get("sessionId", "") or "").strip()
            safe_sid = raw_sid if SAFE_ID_RE.match(raw_sid) else ""
            raw_resume = evt.get("resume")
            same_session_id = bool(safe_sid and self._session_id and safe_sid == self._session_id)
            should_resume = (raw_resume is True) or (raw_resume is None and same_session_id)

            if should_resume:
                self._active = True
                if safe_sid:
                    self._session_id = safe_sid
                new_sub = _clean_plain(evt.get("subject", ""), 64)
                if new_sub:
                    self._logged_subject = new_sub
                new_ch = _clean_plain(evt.get("chapter", ""), 120)
                if new_ch:
                    self._chapter = new_ch
                if "notebookMode" in evt and isinstance(evt.get("notebookMode"), bool):
                    self._notebook_mode = bool(evt["notebookMode"])
                if "recentTopics" in evt:
                    self._recent_topics = _sanitize_recent_topics(evt.get("recentTopics"))
                if "subjectCatalog" in evt:
                    c = _sanitize_subject_catalog(evt.get("subjectCatalog"))
                    if c:
                        self._subject_catalog = c
                self._mark_dirty_locked()
                return

            # Preserve any context set just before start() on the same start request
            saved_recent = list(self._recent_topics)
            saved_cat = list(self._subject_catalog)
            self._reset_locked()
            self._active = True
            self._session_id = safe_sid
            self._logged_subject = _clean_plain(evt.get("subject", ""), 64)
            self._chapter = _clean_plain(evt.get("chapter", ""), 120)
            self._notebook_mode = bool(evt.get("notebookMode", False))
            self._recent_topics = saved_recent
            if saved_cat:
                self._subject_catalog = saved_cat
            if "recentTopics" in evt:
                self._recent_topics = _sanitize_recent_topics(evt.get("recentTopics"))
            if "subjectCatalog" in evt:
                c = _sanitize_subject_catalog(evt.get("subjectCatalog"))
                if c:
                    self._subject_catalog = c
            self._mark_dirty_locked()

    def _on_state_change(self, evt: dict[str, Any]) -> None:
        to_state = str(evt.get("toState", ""))
        if to_state in ("paused_absent", "paused_strikes"):
            with self._lock:
                self._flush_pending_locked(force=True)
                self._current_streak_sec = 0.0

    def _on_session_stop(self, evt: dict[str, Any]) -> None:
        reason = str(evt.get("reason", ""))
        with self._lock:
            # manual_pause keeps accumulated timeline so resume continues seamlessly
            if reason == "manual_pause":
                self._flush_pending_locked(force=True)
                self._current_streak_sec = 0.0
                self._mark_dirty_locked()
                return
            self._flush_pending_locked(force=True)
            self._active = False
            self._current_streak_sec = 0.0
            self._mark_dirty_locked()

    def _commit_span_locked(self, phase: str, topic: str, dt: float) -> None:
        if dt <= 0:
            return
        if phase not in VALID_PHASE_SET:
            phase = "other"
        self._phase_totals[phase] = self._phase_totals.get(phase, 0.0) + dt
        self._active_sec += dt
        self._current_streak_sec += dt
        if self._current_streak_sec > self._longest_streak_sec:
            self._longest_streak_sec = self._current_streak_sec
        self._current_phase = phase

        if topic and topic.lower() not in self._observed_topics_seen and len(self._observed_topics) < 16:
            self._observed_topics_seen.add(topic.lower())
            self._observed_topics.append(topic[:40])

        if self._blocks and self._blocks[-1]["p"] == phase:
            self._blocks[-1]["s"] += dt
            if not self._blocks[-1].get("t") and topic:
                self._blocks[-1]["t"] = topic[:40]
        else:
            blk: dict[str, Any] = {"p": phase, "s": dt}
            if topic:
                blk["t"] = topic[:40]
            self._blocks.append(blk)
            if phase != self._last_logged_phase:
                self._last_logged_phase = phase
                t_part = f" ({topic[:40]})" if topic else ""
                self._log.emit("PHASE", f"Phase → {phase}{t_part}", level="info")
            if len(self._blocks) > MAX_RAW_BLOCKS:
                self._blocks = merge_and_cap_blocks(self._blocks, MAX_TIMELINE_BLOCKS)
        self._mark_dirty_locked()

    def _absorb_blip_locked(self, dt: float) -> None:
        """Fold a <10s alt-tab blip into the immediately preceding committed block."""
        if dt <= 0:
            return
        if self._blocks:
            prev_p = self._blocks[-1]["p"]
            self._blocks[-1]["s"] += dt
            self._phase_totals[prev_p] = self._phase_totals.get(prev_p, 0.0) + dt
            self._active_sec += dt
            self._current_streak_sec += dt
            if self._current_streak_sec > self._longest_streak_sec:
                self._longest_streak_sec = self._current_streak_sec
        else:
            # No committed study block yet -> fold into neutral "other" only if non-empty on final flush
            self._pending = None

    def _flush_pending_locked(self, force: bool = False) -> None:
        if self._pending:
            pend = self._pending
            self._pending = None
            dur = float(pend.get("s", 0.0))
            if dur > 0:
                if dur >= MIN_COMMIT_DWELL_SEC:
                    self._commit_span_locked(pend["p"], pend.get("t", ""), dur)
                elif self._blocks:
                    self._absorb_blip_locked(dur)
                elif force and not pend.get("neutral", False):
                    self._micro_study_sec += dur
                    if not self._micro_study_topic and pend.get("t"):
                        self._micro_study_topic = pend.get("t", "")
                    if self._micro_study_phase == "other":
                        self._micro_study_phase = pend["p"]
        if force and self._micro_study_sec > 0:
            dur = self._micro_study_sec
            ph = self._micro_study_phase
            tp = self._micro_study_topic
            self._micro_study_sec = 0.0
            self._micro_study_phase = "other"
            self._micro_study_topic = ""
            if self._blocks:
                self._absorb_blip_locked(dur)
            else:
                self._commit_span_locked(ph, tp, dur)

    def _decay_subject_scores_locked(self, dt: float) -> None:
        if dt <= 0 or not self._subject_scores:
            return
        factor = math.exp(-math.log(2.0) * (dt / SUBJECT_DECAY_HALF_LIFE_SEC))
        for k in list(self._subject_scores.keys()):
            val = self._subject_scores[k] * factor
            if val < 0.01:
                self._subject_scores.pop(k, None)
            else:
                self._subject_scores[k] = val

    def _score_subject_locked(
        self,
        app: str,
        title: str,
        matched_recent: dict[str, Any] | None,
        dt: float,
    ) -> None:
        if dt <= 0:
            return
        title_low = (title or "").strip().lower()
        app_low = (app or "").strip().lower()
        if _is_neutral_window(app_low, title_low):
            return

        self._decay_subject_scores_locked(dt)
        votes: dict[str, float] = {}
        reasons: dict[str, str] = {}

        if matched_recent and matched_recent.get("subject"):
            sub = matched_recent["subject"]
            votes[sub] = votes.get(sub, 0.0) + 1.2
            reasons[sub] = f"Recent topic: {matched_recent['topic'][:36]}"

        haystack = f"{app_low} {title_low}"
        for entry in self._subject_catalog:
            sub_name = entry["name"]
            hit_kw = ""
            hits = 0
            for kw in entry["keywords"]:
                if _keyword_match(kw, haystack):
                    hits += 1
                    if not hit_kw:
                        hit_kw = kw
            if hits > 0:
                weight = min(1.8, 0.8 + 0.35 * hits)
                if weight > votes.get(sub_name, 0.0):
                    votes[sub_name] = weight
                    reasons[sub_name] = _clean_topic_label(title, hit_kw)

        if not votes:
            return

        # Only award evidence to the winning subject(s) in this sample
        max_vote = max(votes.values())
        winners = [s for s, w in votes.items() if w >= max_vote - 1e-6]
        share_dt = dt / len(winners)
        for sub_name in winners:
            self._subject_scores[sub_name] = self._subject_scores.get(sub_name, 0.0) + (votes[sub_name] * share_dt)
            self._subject_raw_sec[sub_name] = self._subject_raw_sec.get(sub_name, 0.0) + share_dt
            if reasons.get(sub_name):
                self._subject_last_reason[sub_name] = reasons[sub_name]

        det = self._compute_detected_subject_locked()
        if det and det["switched"]:
            self._drift_sustained_sec += dt
            sub_key = det["subject"].strip().lower()
            if sub_key != self._last_logged_detected_sub:
                self._last_logged_detected_sub = sub_key
                self._log.emit(
                    "PHASE",
                    f"Detected subject shift → {det['subject']} ({det['confidence']:.2f}) | {det['reason']}",
                    level="ai",
                )

    def _on_window_sample(self, evt: dict[str, Any]) -> None:
        state = str(evt.get("state", "monitoring"))
        category = str(evt.get("category", "study"))
        try:
            dt = float(evt.get("dtSec", 0.0))
            if not math.isfinite(dt):
                dt = 0.0
            dt = max(0.0, min(60.0, dt))
        except (TypeError, ValueError):
            dt = 0.0
        if dt <= 0:
            return

        with self._lock:
            if not self._active and state == "monitoring":
                self._active = True
            if state == "paused_absent":
                self._paused_sec += dt
                self._current_streak_sec = 0.0
                self._mark_dirty_locked()
                return
            if state != "monitoring":
                return
            if category == "distraction":
                self._distracted_sec += dt
                self._current_streak_sec = 0.0
                self._mark_dirty_locked()
                return

            app = _clean_plain(evt.get("app", ""), 80)
            title = _clean_plain(evt.get("title", ""), 200)
            app_low = app.lower()
            title_low = title.lower()
            is_neutral = _is_neutral_window(app_low, title_low)

            if category != "study" and not is_neutral:
                return

            if is_neutral:
                # Neutral hubs (e.g. tracker.html, Explorer) should NOT shatter an active phase or vote on subject
                if self._blocks and self._pending is None:
                    self._absorb_blip_locked(dt)
                elif self._pending is not None:
                    # Keep short neutral gap waiting without discarding prior study pending if <10s
                    if self._pending.get("neutral", False):
                        self._pending["s"] += dt
                    else:
                        self._pending["neutral_gap"] = self._pending.get("neutral_gap", 0.0) + dt
                        if self._pending["neutral_gap"] >= MIN_COMMIT_DWELL_SEC:
                            self._flush_pending_locked(force=True)
                else:
                    self._pending = {"p": "other", "t": "", "s": dt, "neutral": True}
                return

            # Track sanitized unique title samples (capped for prompt grounding)
            clean_sample = f"{app}: {title}" if app and title else (title or app)
            norm_sample = clean_sample.lower()
            if clean_sample and norm_sample not in self._observed_titles_seen and len(self._observed_titles) < MAX_TITLE_SAMPLES:
                self._observed_titles_seen.add(norm_sample)
                self._observed_titles.append(clean_sample[:140])

            phase, topic, matched_recent = classify_phase_deterministic(
                app, title, recent_topics=self._recent_topics
            )
            self._score_subject_locked(app, title, matched_recent, dt)

            # Same phase as currently committed block (no pending transition)
            if self._pending is None and self._blocks and self._blocks[-1]["p"] == phase:
                self._commit_span_locked(phase, topic, dt)
                return

            # Transition back to previously committed block cancels short <10s pending blip!
            if self._pending is not None and self._blocks and self._blocks[-1]["p"] == phase:
                blip_dt = float(self._pending.get("s", 0.0)) + float(self._pending.get("neutral_gap", 0.0))
                self._pending = None
                self._absorb_blip_locked(blip_dt)
                self._commit_span_locked(phase, topic, dt)
                return

            # Continue accumulating pending candidate
            if self._pending is not None and self._pending["p"] == phase and not self._pending.get("neutral", False):
                self._pending["s"] += dt
                if not self._pending.get("t") and topic:
                    self._pending["t"] = topic
                if self._pending["s"] >= MIN_COMMIT_DWELL_SEC:
                    p_dur = self._pending["s"]
                    p_topic = self._pending.get("t", "")
                    self._pending = None
                    self._commit_span_locked(phase, p_topic, p_dur)
                return

            # Switching from one pending candidate to a different one: absorb short blip
            if self._pending is not None:
                old_dur = float(self._pending.get("s", 0.0))
                if not self._pending.get("neutral", False):
                    if old_dur >= MIN_COMMIT_DWELL_SEC:
                        self._commit_span_locked(self._pending["p"], self._pending.get("t", ""), old_dur)
                    elif self._blocks:
                        self._absorb_blip_locked(old_dur)
                    else:
                        # Accumulate rapid alternating study micro-spans (e.g. 9s Notes <-> PYQ) so active study isn't dropped
                        self._micro_study_sec += old_dur
                        self._micro_study_phase = self._pending["p"]
                        if self._pending.get("t"):
                            self._micro_study_topic = self._pending.get("t", "")
                        if self._micro_study_sec >= MIN_COMMIT_DWELL_SEC:
                            m_dur = self._micro_study_sec
                            m_ph = self._micro_study_phase
                            m_tp = self._micro_study_topic
                            self._micro_study_sec = 0.0
                            self._micro_study_phase = "other"
                            self._micro_study_topic = ""
                            self._commit_span_locked(m_ph, m_tp, m_dur)
                self._pending = None

            # Start fresh pending candidate (commit right away if single poll already >= 10s)
            if dt >= MIN_COMMIT_DWELL_SEC:
                self._commit_span_locked(phase, topic, dt)
            else:
                self._pending = {"p": phase, "t": topic, "s": dt, "neutral": False}

    def _compute_detected_subject_locked(self) -> dict[str, Any] | None:
        if not self._subject_scores:
            return None
        total = sum(self._subject_scores.values())
        if total <= 0:
            return None
        ranked = sorted(self._subject_scores.items(), key=lambda kv: kv[1], reverse=True)
        best_sub, best_score = ranked[0]
        share = best_score / total
        raw_sec = self._subject_raw_sec.get(best_sub, 0.0)
        logged_low = self._logged_subject.strip().lower()
        logged_sec = 0.0
        if logged_low:
            for k, v in self._subject_raw_sec.items():
                if k.strip().lower() == logged_low:
                    logged_sec += v

        switched = False
        is_different = bool(logged_low) and best_sub.strip().lower() != logged_low
        if is_different:
            min_needed = SUBJECT_MIN_ZERO_LOGGED_SEC if logged_sec <= 0.0 else SUBJECT_MIN_EVIDENCE_SEC
            confidence = round(min(0.99, share * min(1.0, raw_sec / max(min_needed, 1.0)) * 0.98 + 0.02), 2)
            # Keep confidence intuitive when raw_sec >= min_needed
            if raw_sec >= min_needed:
                confidence = round(min(0.99, share * 0.96 + (0.04 if raw_sec >= 300 else 0.0)), 2)
            if raw_sec >= min_needed and share >= SUBJECT_MIN_SHARE and confidence >= SUBJECT_MIN_CONFIDENCE:
                switched = True
        else:
            confidence = round(min(0.99, share), 2)

        if not switched and not is_different and raw_sec < 30.0:
            return None
        if is_different and not switched:
            return None

        reason_topic = self._subject_last_reason.get(best_sub, "")
        mins = max(1, int(round(raw_sec / 60.0)))
        reason = f"{reason_topic} ({mins}m)" if reason_topic else f"Matched keywords ({mins}m)"
        return {
            "subject": best_sub[:64],
            "confidence": confidence,
            "switched": switched,
            "reason": _clean_plain(reason, 120),
        }

    def get_live_summary(self) -> dict[str, Any]:
        with self._lock:
            totals = {p: int(round(self._phase_totals.get(p, 0.0))) for p in VALID_PHASES}
            preview_blocks = merge_and_cap_blocks(self._blocks, MAX_TIMELINE_BLOCKS)
            rev_first = compute_revision_first(preview_blocks, self._active_sec)
            return {
                "detectedSubject": self._compute_detected_subject_locked(),
                "currentPhase": self._current_phase,
                "timelineSummary": {
                    "activeSec": int(round(self._active_sec)),
                    "pausedSec": int(round(self._paused_sec)),
                    "phaseTotalsSec": totals,
                    "blockCount": len(preview_blocks),
                    "revisionFirst": rev_first,
                },
            }

    def augment_status(self, status: dict[str, Any]) -> None:
        """Additive status fields on GET /api/proctor/status."""
        if not isinstance(status, dict):
            return
        summary = self.get_live_summary()
        status["detectedSubject"] = summary["detectedSubject"]
        status["currentPhase"] = summary["currentPhase"]
        status["timelineSummary"] = summary["timelineSummary"]

    def snapshot_for_report(
        self,
        subtract_sec: float = 0.0,
        elapsed_sec: float = 0.0,
        logged_subject: str = "",
        chapter: str = "",
        notebook_mode: bool | None = None,
        distractions: int = 0,
    ) -> dict[str, Any]:
        """Freeze & build a compact report snapshot (does NOT reset until caller commits)."""
        with self._lock:
            self._flush_pending_locked(force=True)
            blocks = [dict(b) for b in self._blocks]
            paused_sec = max(0, int(round(self._paused_sec)))
            distracted_sec = max(0, int(round(self._distracted_sec)))
            sub_sec = float(subtract_sec) if math.isfinite(float(subtract_sec)) else 0.0
            sub_sec = max(0.0, sub_sec)
            if sub_sec > 0 and blocks:
                blocks = trim_blocks_from_tail(blocks, sub_sec)
            merged = merge_and_cap_blocks(blocks, MAX_TIMELINE_BLOCKS)
            totals = {p: 0 for p in VALID_PHASES}
            for b in merged:
                totals[b["p"]] = totals.get(b["p"], 0) + int(b["s"])
            active_sec = sum(totals.values())
            rev_first = compute_revision_first(merged, float(active_sec))
            det = self._compute_detected_subject_locked()
            # Re-evaluate switch against caller's logged_subject if provided
            eff_logged = _clean_plain(logged_subject, 64) or self._logged_subject
            if det and eff_logged and det["subject"].strip().lower() == eff_logged.strip().lower():
                det = None
            elif det and not det.get("switched"):
                det = None

            nb = self._notebook_mode if notebook_mode is None else bool(notebook_mode)
            safe_elapsed = float(elapsed_sec) if math.isfinite(float(elapsed_sec)) else 0.0
            return {
                "loggedSubject": eff_logged,
                "chapter": _clean_plain(chapter, 120) or self._chapter,
                "notebookMode": nb,
                "elapsedSec": max(0, min(57600, int(round(safe_elapsed)))),
                "activeSec": int(active_sec),
                "pausedSec": paused_sec,
                "distractedSec": distracted_sec,
                "distractions": max(0, int(distractions)),
                "phaseTotalsSec": totals,
                "timeline": merged,
                "revisionFirst": rev_first,
                "longestStreakSec": int(round(self._longest_streak_sec)),
                "driftSustainedSec": int(round(self._drift_sustained_sec)),
                "detectedSubject": det,
                "observedTitles": list(self._observed_titles),
                "observedTopics": list(self._observed_topics),
                "recentTopics": [t["topic"] for t in self._recent_topics[:10]],
            }

    def export_draft(
        self,
        state_label: str = "monitoring",
        force_flush: bool = False,
        now_ms: int | None = None,
    ) -> dict[str, Any] | None:
        """Export a compact text-only draft snapshot (zero images) for atomic persistence."""
        with self._lock:
            if not self._session_id:
                return None
            if force_flush:
                self._flush_pending_locked(force=True)
            blocks = [dict(b) for b in self._blocks]
            totals = {p: float(self._phase_totals.get(p, 0.0)) for p in VALID_PHASES}
            active_sec = float(self._active_sec)
            if not force_flush and self._pending and not self._pending.get("neutral", False):
                pdur = float(self._pending.get("s", 0.0))
                if pdur > 0:
                    pp = str(self._pending.get("p", "other"))
                    if pp not in VALID_PHASE_SET:
                        pp = "other"
                    pt = _clean_plain(self._pending.get("t", ""), 40)
                    item: dict[str, Any] = {"p": pp, "s": pdur}
                    if pt:
                        item["t"] = pt
                    blocks.append(item)
                    totals[pp] = totals.get(pp, 0.0) + pdur
                    active_sec += pdur
            merged = merge_and_cap_blocks(blocks, MAX_TIMELINE_BLOCKS)
            int_totals = {p: int(round(totals.get(p, 0.0))) for p in VALID_PHASES}
            active_int = int(round(active_sec))
            rev_first = compute_revision_first(merged, float(active_int))
            det = self._compute_detected_subject_locked()
            # Keep compact capped title samples in draft (RAM keeps up to 30 for live LLM)
            compact_titles = [t[:100] for t in self._observed_titles[-14:]]
            return {
                "v": 1,
                "sessionId": self._session_id,
                "savedAtMs": int(now_ms if now_ms is not None else time.time() * 1000),
                "state": str(state_label or "paused")[:24],
                "loggedSubject": self._logged_subject,
                "chapter": self._chapter,
                "notebookMode": bool(self._notebook_mode),
                "activeSec": active_int,
                "pausedSec": max(0, int(round(self._paused_sec))),
                "distractedSec": max(0, int(round(self._distracted_sec))),
                "longestStreakSec": max(0, int(round(self._longest_streak_sec))),
                "driftSustainedSec": max(0, int(round(self._drift_sustained_sec))),
                "revisionFirst": rev_first,
                "currentPhase": self._current_phase,
                "phaseTotalsSec": int_totals,
                "timeline": merged,
                "observedTopics": list(self._observed_topics[:16]),
                "observedTitles": compact_titles,
                "subjectScores": {k: round(float(v), 3) for k, v in list(self._subject_scores.items())[:20] if v > 0},
                "subjectRawSec": {k: round(float(v), 2) for k, v in list(self._subject_raw_sec.items())[:20] if v > 0},
                "subjectLastReason": {k: _clean_plain(v, 80) for k, v in list(self._subject_last_reason.items())[:20] if v},
                "detectedSubject": det,
            }

    def rehydrate_from_draft(self, draft: dict[str, Any]) -> bool:
        """Restore accumulated timeline state from a validated DraftStore snapshot."""
        if not isinstance(draft, dict):
            return False
        sid = str(draft.get("sessionId", "") or "").strip()
        if not sid or not SAFE_ID_RE.match(sid) or sid in FORBIDDEN_KEYS:
            return False
        with self._lock:
            saved_recent = list(self._recent_topics)
            saved_cat = list(self._subject_catalog)
            self._reset_locked()
            self._active = True
            self._session_id = sid
            self._recent_topics = saved_recent
            if saved_cat:
                self._subject_catalog = saved_cat
            self._logged_subject = _clean_plain(draft.get("loggedSubject", ""), 64)
            self._chapter = _clean_plain(draft.get("chapter", ""), 120)
            self._notebook_mode = bool(draft.get("notebookMode", False))
            raw_totals = draft.get("phaseTotalsSec")
            if isinstance(raw_totals, dict):
                for p in VALID_PHASES:
                    val = raw_totals.get(p, 0)
                    try:
                        fv = float(val)
                        self._phase_totals[p] = max(0.0, fv) if math.isfinite(fv) else 0.0
                    except (TypeError, ValueError):
                        self._phase_totals[p] = 0.0
            raw_tl = draft.get("timeline")
            if isinstance(raw_tl, list):
                restored_blocks: list[dict[str, Any]] = []
                for blk in raw_tl[:MAX_TIMELINE_BLOCKS]:
                    if not isinstance(blk, dict):
                        continue
                    p = str(blk.get("p", "other"))
                    if p not in VALID_PHASE_SET:
                        p = "other"
                    try:
                        s = float(blk.get("s", 0))
                    except (TypeError, ValueError):
                        s = 0.0
                    if not math.isfinite(s) or s <= 0:
                        continue
                    item: dict[str, Any] = {"p": p, "s": s}
                    t = _clean_plain(blk.get("t", ""), 40)
                    if t:
                        item["t"] = t
                    restored_blocks.append(item)
                self._blocks = merge_and_cap_blocks(restored_blocks, MAX_TIMELINE_BLOCKS)

            def _rf(k: str) -> float:
                try:
                    n = float(draft.get(k, 0.0))
                    return max(0.0, n) if math.isfinite(n) else 0.0
                except (TypeError, ValueError):
                    return 0.0

            totals_sum = sum(self._phase_totals.values())
            self._active_sec = max(_rf("activeSec"), totals_sum)
            self._paused_sec = _rf("pausedSec")
            self._distracted_sec = _rf("distractedSec")
            self._longest_streak_sec = _rf("longestStreakSec")
            self._drift_sustained_sec = _rf("driftSustainedSec")
            cp = str(draft.get("currentPhase", "other"))
            self._current_phase = cp if cp in VALID_PHASE_SET else "other"
            self._last_logged_phase = self._current_phase if self._blocks else ""

            raw_topics = draft.get("observedTopics")
            if isinstance(raw_topics, list):
                for t in raw_topics[:16]:
                    ct = _clean_plain(t, 40)
                    if ct and ct.lower() not in self._observed_topics_seen:
                        self._observed_topics_seen.add(ct.lower())
                        self._observed_topics.append(ct)
            raw_titles = draft.get("observedTitles")
            if isinstance(raw_titles, list):
                for t in raw_titles[:MAX_TITLE_SAMPLES]:
                    ct = _clean_plain(t, 140)
                    if ct and ct.lower() not in self._observed_titles_seen:
                        self._observed_titles_seen.add(ct.lower())
                        self._observed_titles.append(ct)
            raw_scores = draft.get("subjectScores")
            if isinstance(raw_scores, dict):
                for k, v in list(raw_scores.items())[:MAX_SUBJECT_CATALOG]:
                    ck = _clean_plain(k, 64)
                    try:
                        fv = float(v)
                    except (TypeError, ValueError):
                        continue
                    if ck and math.isfinite(fv) and fv > 0:
                        self._subject_scores[ck] = fv
            raw_sub_sec = draft.get("subjectRawSec")
            if isinstance(raw_sub_sec, dict):
                for k, v in list(raw_sub_sec.items())[:MAX_SUBJECT_CATALOG]:
                    ck = _clean_plain(k, 64)
                    try:
                        fv = float(v)
                    except (TypeError, ValueError):
                        continue
                    if ck and math.isfinite(fv) and fv > 0:
                        self._subject_raw_sec[ck] = fv
            raw_reason = draft.get("subjectLastReason")
            if isinstance(raw_reason, dict):
                for k, v in list(raw_reason.items())[:MAX_SUBJECT_CATALOG]:
                    ck = _clean_plain(k, 64)
                    cv = _clean_plain(v, 80)
                    if ck and cv:
                        self._subject_last_reason[ck] = cv
            self._mark_dirty_locked()
            return True
