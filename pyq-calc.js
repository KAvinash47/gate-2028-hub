/* GATE 2028 Hub — Zero-eval GATE Scientific Virtual Calculator (TCS iON Layout) */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.GatePyqCalc = api;
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  const OPS = {
    "+": { prec: 1, assoc: "L", arity: 2 },
    "-": { prec: 1, assoc: "L", arity: 2 },
    "*": { prec: 2, assoc: "L", arity: 2 },
    "/": { prec: 2, assoc: "L", arity: 2 },
    "%": { prec: 2, assoc: "L", arity: 2 },
    "^": { prec: 3, assoc: "R", arity: 2 },
    "u-": { prec: 4, assoc: "R", arity: 1 },
    "!": { prec: 5, assoc: "L", arity: 1 },
  };

  const FUNCS = new Set([
    "sin", "cos", "tan",
    "asin", "acos", "atan",
    "sinh", "cosh", "tanh",
    "sqrt", "cbrt", "log", "ln", "log2",
    "exp", "pow10", "abs", "inv",
  ]);

  function factorial(n) {
    if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n) return NaN;
    if (n > 170) return Infinity;
    let r = 1;
    for (let i = 2; i <= n; i++) r *= i;
    return r;
  }

  function tokenize(exprRaw) {
    const expr = String(exprRaw || "")
      .replace(/×/g, "*")
      .replace(/÷/g, "/")
      .replace(/−/g, "-")
      .replace(/π/g, "pi")
      .replace(/√/g, "sqrt")
      .replace(/\bMod\b/gi, "%")
      .trim();
    const tokens = [];
    let i = 0;
    while (i < expr.length) {
      const ch = expr[i];
      if (/\s/.test(ch)) { i++; continue; }
      if (/\d|\./.test(ch)) {
        let numStr = "";
        while (i < expr.length && /[\d.]/.test(expr[i])) {
          numStr += expr[i++];
        }
        // Scientific notation like 1e-3 or 2E+5
        if (i < expr.length && (expr[i] === "e" || expr[i] === "E") && (/\d/.test(expr[i + 1] || "") || ((expr[i + 1] === "+" || expr[i + 1] === "-") && /\d/.test(expr[i + 2] || "")))) {
          numStr += expr[i++];
          if (expr[i] === "+" || expr[i] === "-") numStr += expr[i++];
          while (i < expr.length && /\d/.test(expr[i])) numStr += expr[i++];
        }
        const n = Number(numStr);
        if (!Number.isFinite(n)) throw new Error("Invalid number");
        tokens.push({ type: "num", value: n });
        continue;
      }
      if (/[a-zA-Z]/.test(ch)) {
        let id = "";
        while (i < expr.length && /[a-zA-Z0-9]/.test(expr[i])) id += expr[i++];
        const low = id.toLowerCase();
        if (low === "pi") tokens.push({ type: "num", value: Math.PI });
        else if (low === "e") tokens.push({ type: "num", value: Math.E });
        else if (FUNCS.has(low)) tokens.push({ type: "fn", value: low });
        else if (low === "mod") tokens.push({ type: "op", value: "%" });
        else throw new Error(`Unknown token: ${id}`);
        continue;
      }
      if (ch === "(") { tokens.push({ type: "lparen" }); i++; continue; }
      if (ch === ")") { tokens.push({ type: "rparen" }); i++; continue; }
      if ("+-*/%^!".includes(ch)) {
        tokens.push({ type: "op", value: ch });
        i++;
        continue;
      }
      throw new Error(`Invalid character: ${ch}`);
    }
    return tokens;
  }

  function toRpn(tokens) {
    const output = [];
    const stack = [];
    let prevType = "start";

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.type === "num") {
        output.push(tok);
        prevType = "num";
      } else if (tok.type === "fn") {
        stack.push(tok);
        prevType = "fn";
      } else if (tok.type === "lparen") {
        stack.push(tok);
        prevType = "lparen";
      } else if (tok.type === "rparen") {
        while (stack.length && stack[stack.length - 1].type !== "lparen") {
          output.push(stack.pop());
        }
        if (!stack.length) throw new Error("Mismatched parentheses");
        stack.pop(); // pop '('
        if (stack.length && stack[stack.length - 1].type === "fn") {
          output.push(stack.pop());
        }
        prevType = "rparen";
      } else if (tok.type === "op") {
        let opVal = tok.value;
        if (opVal === "-" && (prevType === "start" || prevType === "op" || prevType === "lparen" || prevType === "fn")) {
          opVal = "u-";
        } else if (opVal === "+" && (prevType === "start" || prevType === "op" || prevType === "lparen" || prevType === "fn")) {
          continue; // unary plus no-op
        }
        const opInfo = OPS[opVal];
        if (!opInfo) throw new Error("Invalid operator");
        while (stack.length) {
          const top = stack[stack.length - 1];
          if (top.type !== "op") break;
          const topInfo = OPS[top.value];
          if ((opInfo.assoc === "L" && opInfo.prec <= topInfo.prec) || (opInfo.assoc === "R" && opInfo.prec < topInfo.prec)) {
            output.push(stack.pop());
          } else {
            break;
          }
        }
        stack.push({ type: "op", value: opVal });
        prevType = opVal === "!" ? "num" : "op";
      }
    }

    while (stack.length) {
      const top = stack.pop();
      if (top.type === "lparen" || top.type === "rparen") throw new Error("Mismatched parentheses");
      output.push(top);
    }
    return output;
  }

  function evalFn(name, x, degMode) {
    const toRad = degMode ? (Math.PI / 180) : 1;
    const fromRad = degMode ? (180 / Math.PI) : 1;
    switch (name) {
      case "sin": return Math.abs(Math.sin(x * toRad)) < 1e-15 ? 0 : Math.sin(x * toRad);
      case "cos": return Math.abs(Math.cos(x * toRad)) < 1e-15 ? 0 : Math.cos(x * toRad);
      case "tan": {
        const c = Math.cos(x * toRad);
        if (Math.abs(c) < 1e-15) throw new Error("Undefined");
        return Math.sin(x * toRad) / c;
      }
      case "asin": if (x < -1 || x > 1) throw new Error("Invalid input"); return Math.asin(x) * fromRad;
      case "acos": if (x < -1 || x > 1) throw new Error("Invalid input"); return Math.acos(x) * fromRad;
      case "atan": return Math.atan(x) * fromRad;
      case "sinh": return Math.sinh(x);
      case "cosh": return Math.cosh(x);
      case "tanh": return Math.tanh(x);
      case "sqrt": if (x < 0) throw new Error("Invalid input"); return Math.sqrt(x);
      case "cbrt": return Math.cbrt(x);
      case "log": if (x <= 0) throw new Error("Invalid input"); return Math.log10(x);
      case "ln": if (x <= 0) throw new Error("Invalid input"); return Math.log(x);
      case "log2": if (x <= 0) throw new Error("Invalid input"); return Math.log2(x);
      case "exp": return Math.exp(x);
      case "pow10": return Math.pow(10, x);
      case "abs": return Math.abs(x);
      case "inv": if (x === 0) throw new Error("Cannot divide by 0"); return 1 / x;
      default: throw new Error("Unknown function");
    }
  }

  function evaluate(expr, degMode = true) {
    if (!String(expr || "").trim()) return { ok: true, value: 0, text: "0" };
    try {
      const tokens = tokenize(expr);
      const rpn = toRpn(tokens);
      const st = [];
      for (let i = 0; i < rpn.length; i++) {
        const tok = rpn[i];
        if (tok.type === "num") {
          st.push(tok.value);
        } else if (tok.type === "fn") {
          if (st.length < 1) throw new Error("Syntax error");
          const x = st.pop();
          st.push(evalFn(tok.value, x, degMode));
        } else if (tok.type === "op") {
          if (tok.value === "u-") {
            if (st.length < 1) throw new Error("Syntax error");
            st.push(-st.pop());
          } else if (tok.value === "!") {
            if (st.length < 1) throw new Error("Syntax error");
            const r = factorial(st.pop());
            if (!Number.isFinite(r)) throw new Error(r === Infinity ? "Overflow" : "Invalid input");
            st.push(r);
          } else {
            if (st.length < 2) throw new Error("Syntax error");
            const b = st.pop();
            const a = st.pop();
            if (tok.value === "+") st.push(a + b);
            else if (tok.value === "-") st.push(a - b);
            else if (tok.value === "*") st.push(a * b);
            else if (tok.value === "/") {
              if (b === 0) throw new Error("Cannot divide by 0");
              st.push(a / b);
            } else if (tok.value === "%") {
              if (b === 0) throw new Error("Cannot divide by 0");
              st.push(a % b);
            } else if (tok.value === "^") {
              st.push(Math.pow(a, b));
            }
          }
        }
      }
      if (st.length !== 1) throw new Error("Syntax error");
      const val = st[0];
      if (!Number.isFinite(val)) throw new Error(Number.isNaN(val) ? "Invalid input" : "Overflow");
      const cleaned = Math.abs(val) < 1e-14 ? 0 : val;
      const text = Number(cleaned.toPrecision(12)).toString();
      return { ok: true, value: cleaned, text };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : "Error", text: err && err.message ? err.message : "Error" };
    }
  }

  // ---- Floating Calculator Widget ----
  let panelEl = null;
  let exprInput = null;
  let resDisplay = null;
  let memBadge = null;
  let degMode = true;
  let memory = 0;

  function buildButton(label, cls, onClick, ariaLabel) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `pyq-calc-btn ${cls || ""}`.trim();
    btn.textContent = label;
    if (ariaLabel) btn.setAttribute("aria-label", ariaLabel);
    btn.addEventListener("click", onClick);
    return btn;
  }

  function updateResult(txt, isErr) {
    if (!resDisplay) return;
    resDisplay.textContent = txt;
    resDisplay.classList.toggle("is-err", Boolean(isErr));
  }

  function updateMemBadge() {
    if (!memBadge) return;
    memBadge.hidden = memory === 0;
    memBadge.textContent = memory !== 0 ? `M = ${Number(memory.toPrecision(6))}` : "";
  }

  function insertText(snippet) {
    if (!exprInput) return;
    const start = exprInput.selectionStart ?? exprInput.value.length;
    const end = exprInput.selectionEnd ?? exprInput.value.length;
    const val = exprInput.value;
    exprInput.value = val.slice(0, start) + snippet + val.slice(end);
    const nextPos = start + snippet.length;
    try { exprInput.setSelectionRange(nextPos, nextPos); } catch {}
    exprInput.focus();
  }

  function runEval() {
    if (!exprInput) return null;
    const res = evaluate(exprInput.value, degMode);
    if (res.ok) {
      updateResult(res.text, false);
    } else {
      updateResult(res.error, true);
    }
    return res;
  }

  function mountCalculator() {
    if (panelEl || typeof document === "undefined") return panelEl;

    const wrap = document.createElement("aside");
    wrap.id = "pyq-calc-panel";
    wrap.className = "pyq-calc-panel";
    wrap.setAttribute("role", "dialog");
    wrap.setAttribute("aria-label", "GATE Scientific Virtual Calculator");
    wrap.hidden = true;

    const head = document.createElement("div");
    head.className = "pyq-calc-head";
    const title = document.createElement("strong");
    title.textContent = "Virtual Calculator";
    const headRight = document.createElement("div");
    headRight.className = "pyq-calc-head-right";
    memBadge = document.createElement("span");
    memBadge.className = "pyq-calc-mem-badge";
    memBadge.hidden = true;

    const modeBtn = buildButton("Deg", "pyq-calc-mode-btn", () => {
      degMode = !degMode;
      modeBtn.textContent = degMode ? "Deg" : "Rad";
      modeBtn.setAttribute("aria-pressed", degMode ? "false" : "true");
      if (exprInput.value.trim()) runEval();
    }, "Toggle degrees or radians");
    modeBtn.setAttribute("aria-pressed", "false");

    const closeBtn = buildButton("×", "pyq-calc-close", () => close(), "Close calculator");
    headRight.appendChild(memBadge);
    headRight.appendChild(modeBtn);
    headRight.appendChild(closeBtn);
    head.appendChild(title);
    head.appendChild(headRight);

    const screen = document.createElement("div");
    screen.className = "pyq-calc-screen";
    exprInput = document.createElement("input");
    exprInput.type = "text";
    exprInput.id = "pyq-calc-expr";
    exprInput.className = "pyq-calc-expr";
    exprInput.setAttribute("aria-label", "Calculator expression");
    exprInput.placeholder = "0";
    exprInput.autocomplete = "off";
    exprInput.spellcheck = false;
    exprInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        runEval();
      } else if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    });
    resDisplay = document.createElement("div");
    resDisplay.id = "pyq-calc-result";
    resDisplay.className = "pyq-calc-result";
    resDisplay.setAttribute("aria-live", "polite");
    resDisplay.textContent = "0";
    screen.appendChild(exprInput);
    screen.appendChild(resDisplay);

    const memRow = document.createElement("div");
    memRow.className = "pyq-calc-grid pyq-calc-mem-row";
    memRow.appendChild(buildButton("MC", "is-fn", () => { memory = 0; updateMemBadge(); }));
    memRow.appendChild(buildButton("MR", "is-fn", () => insertText(String(Number(memory.toPrecision(10))))));
    memRow.appendChild(buildButton("MS", "is-fn", () => {
      const r = runEval();
      if (r && r.ok) { memory = r.value; updateMemBadge(); }
    }));
    memRow.appendChild(buildButton("M+", "is-fn", () => {
      const r = runEval();
      if (r && r.ok) { memory += r.value; updateMemBadge(); }
    }));
    memRow.appendChild(buildButton("M−", "is-fn", () => {
      const r = runEval();
      if (r && r.ok) { memory -= r.value; updateMemBadge(); }
    }));

    const grid = document.createElement("div");
    grid.className = "pyq-calc-grid";
    const keys = [
      ["sin", "is-fn", () => insertText("sin(")],
      ["cos", "is-fn", () => insertText("cos(")],
      ["tan", "is-fn", () => insertText("tan(")],
      ["π", "is-fn", () => insertText("pi")],
      ["e", "is-fn", () => insertText("e")],

      ["ln", "is-fn", () => insertText("ln(")],
      ["log", "is-fn", () => insertText("log(")],
      ["eˣ", "is-fn", () => insertText("exp(")],
      ["10ˣ", "is-fn", () => insertText("pow10(")],
      ["n!", "is-fn", () => insertText("!")],

      ["x²", "is-fn", () => insertText("^2")],
      ["xʸ", "is-fn", () => insertText("^")],
      ["√", "is-fn", () => insertText("sqrt(")],
      ["1/x", "is-fn", () => {
        const cur = exprInput.value.trim();
        if (cur) { exprInput.value = `1/(${cur})`; runEval(); }
        else insertText("1/(");
      }],
      ["Mod", "is-fn", () => insertText(" % ")],

      ["(", "is-fn", () => insertText("(")],
      [")", "is-fn", () => insertText(")")],
      ["←", "is-warn", () => {
        exprInput.value = exprInput.value.slice(0, -1);
        exprInput.focus();
      }, "Backspace"],
      ["C", "is-warn", () => {
        exprInput.value = "";
        updateResult("0", false);
        exprInput.focus();
      }, "Clear"],
      ["÷", "is-op", () => insertText(" / ")],

      ["7", "is-num", () => insertText("7")],
      ["8", "is-num", () => insertText("8")],
      ["9", "is-num", () => insertText("9")],
      ["×", "is-op", () => insertText(" * ")],
      ["−", "is-op", () => insertText(" - ")],

      ["4", "is-num", () => insertText("4")],
      ["5", "is-num", () => insertText("5")],
      ["6", "is-num", () => insertText("6")],
      ["+", "is-op", () => insertText(" + ")],
      ["=", "is-eq", () => runEval()],

      ["1", "is-num", () => insertText("1")],
      ["2", "is-num", () => insertText("2")],
      ["3", "is-num", () => insertText("3")],
      ["0", "is-num", () => insertText("0")],
      [".", "is-num", () => insertText(".")],
    ];

    for (let i = 0; i < keys.length; i++) {
      grid.appendChild(buildButton(keys[i][0], keys[i][1], keys[i][2], keys[i][3]));
    }

    wrap.appendChild(head);
    wrap.appendChild(screen);
    wrap.appendChild(memRow);
    wrap.appendChild(grid);
    document.body.appendChild(wrap);
    panelEl = wrap;
    return panelEl;
  }

  function open() {
    mountCalculator();
    panelEl.hidden = false;
    setTimeout(() => exprInput && exprInput.focus(), 0);
  }

  function close() {
    if (panelEl) panelEl.hidden = true;
  }

  function toggle() {
    mountCalculator();
    if (panelEl.hidden) open();
    else close();
  }

  function isOpen() {
    return Boolean(panelEl && !panelEl.hidden);
  }

  return {
    evaluate,
    mountCalculator,
    open,
    close,
    toggle,
    isOpen,
  };
});
