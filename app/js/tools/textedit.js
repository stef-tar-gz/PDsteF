// Modifica del testo esistente: clic su una riga, la si riscrive, il vecchio testo viene tolto davvero
// dal flusso di contenuto della pagina (non solo coperto) e il nuovo viene scritto con un font standard simile.
import { t, el, toast } from "../ui.js";
import { pageLines, joinItems } from "./office.js";
import { winAnsiSafe } from "./common.js";

let active = false;
let appRef = null;
let editing = null;
const cache = new Map(); // pagina → segmenti di testo (si svuota a ogni ricarica)

export function toggleTextEdit(app) {
  app.requireDoc();
  appRef = app;
  setActive(!active);
}

function setActive(on) {
  active = on;
  document.body.classList.toggle("text-editing", on);
  document.querySelectorAll('[data-tool="editText"]').forEach((b) => b.setAttribute("aria-pressed", String(on)));
  if (on) {
    if (!setActive.bound) {
      setActive.bound = true;
      document.getElementById("viewerContainer").addEventListener("click", onClick, true);
      window.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && active && !editing) setActive(false);
      });
      appRef.eventBus.on("pagesinit", () => cache.clear());
    }
    toast(t("Click a line of text to edit it. Esc to finish."), "info", 4000);
  } else closeEditor();
}

/** Segmenti di testo modificabili di una pagina: righe spezzate dove c'è uno spazio ampio (colonne). */
async function segments(pageNumber) {
  if (cache.has(pageNumber)) return cache.get(pageNumber);
  const page = await appRef.pdfDoc.getPage(pageNumber);
  const { lines } = await pageLines(page);
  const segs = [];
  for (const l of lines) {
    let cur = null;
    for (const it of l.items) {
      if (cur && it.x - cur.x2 < Math.max(it.size, cur.size) * 1.6) {
        cur.items.push(it);
        cur.x2 = Math.max(cur.x2, it.x2);
        cur.size = Math.max(cur.size, it.size);
      } else segs.push((cur = { x: it.x, x2: it.x2, y: it.y, size: it.size, items: [it] }));
    }
  }
  for (const s of segs) s.text = joinItems(s.items);
  cache.set(pageNumber, segs);
  return segs;
}

async function onClick(e) {
  if (!active || editing || e.button !== 0) return;
  const pageDiv = e.target.closest?.(".page");
  if (!pageDiv || e.target.closest(".te-box")) return;
  e.preventDefault();
  e.stopPropagation();
  const n = +pageDiv.dataset.pageNumber;
  const pv = appRef.viewer.getPageView(n - 1);
  if (pv.viewport.rotation % 360) return toast(t("Text editing is available only on pages that are not rotated."), "error");
  const r = pv.div.querySelector(".canvasWrapper").getBoundingClientRect();
  const sc = pv.viewport.scale;
  const cx = (e.clientX - r.left) / sc, cy = (e.clientY - r.top) / sc;
  const segs = await segments(n);
  const hit = segs.find((s) => cx >= s.x - 2 && cx <= s.x2 + 2 && cy >= s.y - s.size * 0.95 && cy <= s.y + s.size * 0.3);
  if (!hit) return toast(t("No text here. Click directly on a line of text."), "info", 2500);
  openEditor(pv, n, hit, r);
}

function openEditor(pv, pageNumber, seg, wrapRect) {
  const sc = pv.viewport.scale;
  const first = seg.items[0];
  const family = first.mono ? "'Courier New', monospace" : first.serif ? "'Times New Roman', Times, serif" : "Helvetica, Arial, sans-serif";
  const wrap = pv.div.querySelector(".canvasWrapper");
  const box = el("div", {
    class: "te-box",
    contenteditable: "plaintext-only",
    spellcheck: "true",
    role: "textbox",
    "aria-label": t("Edit text"),
    style: `left:${seg.x * sc - 3}px;top:${(seg.y - seg.size * 0.95) * sc - 2}px;min-width:${(seg.x2 - seg.x) * sc + 6}px;font:${first.italic ? "italic " : ""}${first.bold ? "700 " : "400 "}${seg.size * sc}px/${seg.size * 1.2 * sc}px ${family};`,
  });
  box.textContent = seg.text;
  const bar = el("div", { class: "te-bar", style: `left:${seg.x * sc}px;top:${(seg.y + seg.size * 0.45) * sc + 4}px` },
    el("button", { class: "primary", onmousedown: (ev) => ev.preventDefault(), onclick: () => commit() }, t("Apply")),
    el("button", { onmousedown: (ev) => ev.preventDefault(), onclick: () => closeEditor() }, t("Cancel")));
  pv.div.style.position ||= "relative";
  wrap.parentElement.append(box, bar);
  // posizioni relative al riquadro della pagina (il canvasWrapper è dentro il bordo della pagina)
  const off = wrap.offsetLeft, offT = wrap.offsetTop;
  box.style.left = parseFloat(box.style.left) + off + "px";
  box.style.top = parseFloat(box.style.top) + offT + "px";
  bar.style.left = parseFloat(bar.style.left) + off + "px";
  bar.style.top = parseFloat(bar.style.top) + offT + "px";
  editing = { box, bar, seg, pageNumber };
  box.focus();
  const range = document.createRange();
  range.selectNodeContents(box);
  getSelection().removeAllRanges();
  getSelection().addRange(range);
  box.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      commit();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      closeEditor();
    }
  });
}

function closeEditor() {
  if (!editing) return;
  editing.box.remove();
  editing.bar.remove();
  editing = null;
}

async function commit() {
  if (!editing) return;
  const { seg, pageNumber } = editing;
  const text = editing.box.textContent.replace(/\s+/g, " ").trim();
  closeEditor();
  if (text === seg.text.trim()) return;
  const app = appRef;
  let report = null;
  await app.applyEdit(async (doc) => {
    report = await replaceText(doc, app.PDFLib, pageNumber - 1, seg, text);
  }, { label: "Edit text" });
  cache.clear();
  if (report.fallback) toast(t("Part of this text is inside a nested object: it was covered with white instead of removed."), "info", 6000);
  if (report.replaced) toast(t("Text changed. Fonts are replaced by a similar standard font."), "success", 3500);
}

// =================================================================== interprete del flusso di contenuto
/** Moltiplicazione di matrici PDF (convenzione a vettori riga): A × B. */
const mul = (A, B) => [A[0] * B[0] + A[1] * B[2], A[0] * B[1] + A[1] * B[3], A[2] * B[0] + A[3] * B[2], A[2] * B[1] + A[3] * B[3], A[4] * B[0] + A[5] * B[2] + B[4], A[4] * B[1] + A[5] * B[3] + B[5]];
const ID = [1, 0, 0, 1, 0, 0];
const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]);

/** Tokenizer: restituisce {type, value, start, end}. s è una stringa latin1 (un carattere = un byte). */
function* tokens(s) {
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s.charCodeAt(i);
    if (WS.has(c)) {
      i++;
      continue;
    }
    const start = i;
    if (c === 37) {
      // commento
      while (i < n && s[i] !== "\n" && s[i] !== "\r") i++;
      continue;
    }
    if (c === 40) {
      // stringa letterale con parentesi annidate e escape
      let depth = 1;
      let out = "";
      i++;
      while (i < n && depth) {
        const ch = s[i];
        if (ch === "\\") {
          const nx = s[i + 1];
          const map = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "(": "(", ")": ")", "\\": "\\" };
          if (nx in map) {
            out += map[nx];
            i += 2;
          } else if (/[0-7]/.test(nx)) {
            let oct = "";
            i++;
            while (oct.length < 3 && /[0-7]/.test(s[i])) oct += s[i++];
            out += String.fromCharCode(parseInt(oct, 8) & 255);
          } else if (nx === "\r" || nx === "\n") {
            i += 2;
            if (nx === "\r" && s[i] === "\n") i++;
          } else i++;
          continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")" && !--depth) {
          i++;
          break;
        }
        out += ch;
        i++;
      }
      yield { type: "str", value: out, start, end: i };
      continue;
    }
    if (c === 60 && s[i + 1] === "<") {
      yield { type: "dict<", start, end: (i += 2) };
      continue;
    }
    if (c === 62 && s[i + 1] === ">") {
      yield { type: "dict>", start, end: (i += 2) };
      continue;
    }
    if (c === 60) {
      const e = s.indexOf(">", i);
      const hex = s.slice(i + 1, e).replace(/\s/g, "");
      let out = "";
      for (let k = 0; k < hex.length; k += 2) out += String.fromCharCode(parseInt((hex[k] + (hex[k + 1] || "0")), 16));
      i = e + 1;
      yield { type: "str", value: out, start, end: i };
      continue;
    }
    if (c === 91 || c === 93) {
      yield { type: c === 91 ? "[" : "]", start, end: ++i };
      continue;
    }
    if (c === 123 || c === 125) {
      i++;
      continue;
    }
    // nome, numero o operatore
    i++;
    while (i < n && !WS.has(s.charCodeAt(i)) && !DELIM.has(s.charCodeAt(i))) i++;
    const word = s.slice(start, i);
    if (word[0] === "/") yield { type: "name", value: word.slice(1), start, end: i };
    else if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) yield { type: "num", value: parseFloat(word), start, end: i };
    else {
      yield { type: "op", value: word, start, end: i };
      if (word === "ID") {
        // dati binari di un'immagine in linea: salto fino a EI
        const m = /\sEI(?=[\s]|$)/g;
        m.lastIndex = i + 1;
        const r = m.exec(s);
        i = r ? r.index + 3 : n;
      }
    }
  }
}

/** Larghezza dei glifi e codici di un font (dalla risorsa della pagina). */
function fontMetrics(L, doc, fontDict) {
  const { PDFName, PDFArray, PDFNumber, PDFRef, PDFDict } = L;
  const look = (o) => (o instanceof PDFRef ? doc.context.lookup(o) : o);
  const N = (x) => PDFName.of(x);
  const num = (o) => (o = look(o), o instanceof PDFNumber ? o.asNumber() : 0);
  const sub = String(fontDict?.get(N("Subtype")) || "");
  if (sub === "/Type0") {
    const desc = look(look(fontDict.get(N("DescendantFonts")))?.get(0));
    const dw = desc?.get(N("DW")) ? num(desc.get(N("DW"))) : 1000;
    const widths = new Map();
    const W = look(desc?.get(N("W")));
    if (W instanceof PDFArray) {
      const a = W.asArray().map(look);
      for (let i = 0; i < a.length; ) {
        const first = num(a[i]);
        if (a[i + 1] instanceof PDFArray) {
          a[i + 1].asArray().forEach((w, k) => widths.set(first + k, num(w)));
          i += 2;
        } else {
          const last = num(a[i + 1]), w = num(a[i + 2]);
          for (let c = first; c <= last; c++) widths.set(c, w);
          i += 3;
        }
      }
    }
    return { two: true, width: (code) => widths.get(code) ?? dw };
  }
  const first = num(fontDict?.get(N("FirstChar")));
  const W = look(fontDict?.get(N("Widths")));
  const arr = W instanceof PDFArray ? W.asArray().map(num) : null;
  const fd = look(fontDict?.get(N("FontDescriptor")));
  const missing = fd instanceof PDFDict && fd.get(N("MissingWidth")) ? num(fd.get(N("MissingWidth"))) : 0;
  let scale = 1;
  if (sub === "/Type3") {
    const fm = look(fontDict.get(N("FontMatrix")));
    scale = fm instanceof PDFArray ? num(fm.get(0)) * 1000 : 1;
  }
  let std = null;
  if (!arr) {
    const base = String(fontDict?.get(N("BaseFont")) || "").slice(1).replace(/^[A-Z]{6}\+/, "");
    const alias = { Arial: "Helvetica", "Arial,Bold": "Helvetica-Bold", TimesNewRoman: "Times-Roman", "TimesNewRoman,Bold": "Times-Bold", CourierNew: "Courier" };
    const name = L.StandardFontValues.includes(base) ? base : alias[base] || "Helvetica";
    try {
      std = L.StandardFontEmbedder.for(name);
    } catch {}
  }
  return {
    two: false,
    width: (code) => {
      if (arr) {
        const w = arr[code - first];
        return (w ?? missing) * scale;
      }
      try {
        return std ? std.widthOfTextAtSize(String.fromCharCode(code), 1000) : 500;
      } catch {
        return 500;
      }
    },
  };
}

/**
 * Toglie dal contenuto della pagina il testo il cui punto di partenza cade nel segmento,
 * lasciando lo stesso avanzamento (così il resto della riga non si sposta), poi scrive il nuovo testo.
 */
async function replaceText(doc, L, pageIndex, seg, newText) {
  const { PDFName, PDFArray, PDFRef, PDFStream, PDFDict } = L;
  const N = (x) => PDFName.of(x);
  const look = (o) => (o instanceof PDFRef ? doc.context.lookup(o) : o);
  const page = doc.getPage(pageIndex);
  const node = page.node;
  const contents = look(node.get(N("Contents")));
  const streams = contents instanceof PDFArray ? contents.asArray().map(look) : contents ? [contents] : [];
  const latin = new TextDecoder("latin1");
  const src = streams.filter((x) => x instanceof PDFStream).map((x) => latin.decode(L.decodePDFRawStream(x).decode())).join("\n");

  const resources = node.Resources();
  const fonts = look(resources?.get(N("Font")));
  const metricsCache = new Map();
  const metrics = (name) => {
    if (!metricsCache.has(name)) metricsCache.set(name, fontMetrics(L, doc, fonts instanceof PDFDict ? look(fonts.get(N(name))) : null));
    return metricsCache.get(name);
  };

  // origini attese (spazio utente) dei pezzi di testo del segmento
  const targets = seg.items.map((i) => [i.ox, i.oy]);
  const tol = Math.max(0.8, seg.size * 0.08);
  const near = (x, y) => targets.some(([tx, ty]) => Math.abs(tx - x) < tol && Math.abs(ty - y) < tol);
  const xMin = Math.min(...seg.items.map((i) => i.ox)) - tol;
  const yRef = seg.items[0].oy;

  let ctm = ID;
  const gs = [];
  let Tm = ID, Tlm = ID, Tfs = 0, Tc = 0, Tw = 0, Th = 1, TL = 0, Ts = 0, font = null;
  let fill = [0, 0, 0];
  let operands = [];
  let arrStack = null;
  let opStart = -1;
  const edits = [];
  let firstColor = null;
  let matched = 0;
  let lineEndX = null;

  const advance = (str, mt) => {
    let tx = 0;
    const step = mt.two ? 2 : 1;
    for (let k = 0; k < str.length; k += step) {
      const code = mt.two ? (str.charCodeAt(k) << 8) | (str.charCodeAt(k + 1) || 0) : str.charCodeAt(k);
      tx += (mt.width(code) / 1000) * Tfs + Tc + (!mt.two && code === 32 ? Tw : 0);
    }
    return tx * Th;
  };
  const show = (items, op) => {
    const mt = metrics(font);
    const trm = mul([Tfs * Th, 0, 0, Tfs, 0, Ts], mul(Tm, ctm));
    const ox = trm[4], oy = trm[5];
    let total = 0;
    for (const it of items) {
      if (typeof it === "number") total -= (it / 1000) * Tfs * Th;
      else total += advance(it, mt);
    }
    // il pezzo appartiene al segmento? (origine esatta, oppure prosegue sulla stessa riga dentro il segmento)
    const inSeg = near(ox, oy) || (lineEndX != null && Math.abs(oy - yRef) < tol && ox >= xMin && Math.abs(ox - lineEndX) < Math.max(tol, Tfs * 0.3));
    if (inSeg) {
      matched++;
      if (!firstColor) firstColor = fill;
      const n = Tfs && Th ? (-total * 1000) / (Tfs * Th) : 0;
      edits.push({ start: opStart, end: op.end, text: `${op.value === "'" ? "T* " : op.value === '"' ? `${Tw} Tw ${Tc} Tc T* ` : ""}[${n.toFixed(3)}] TJ` });
    }
    Tm = mul([1, 0, 0, 1, total, 0], Tm);
    if (inSeg) lineEndX = mul(Tm, ctm)[4];
  };

  for (const tk of tokens(src)) {
    if (opStart < 0) opStart = tk.start;
    if (tk.type === "[") {
      arrStack = [];
      continue;
    }
    if (tk.type === "]") {
      operands.push(arrStack || []);
      arrStack = null;
      continue;
    }
    if (arrStack) {
      if (tk.type === "num" || tk.type === "str") arrStack.push(tk.value);
      continue;
    }
    if (tk.type !== "op") {
      operands.push(tk.value);
      continue;
    }
    const o = operands;
    const v = tk.value;
    switch (v) {
      case "q": gs.push({ ctm, fill }); break;
      case "Q": { const g = gs.pop(); if (g) ({ ctm, fill } = g); break; }
      case "cm": ctm = mul(o.slice(-6), ctm); break;
      case "BT": Tm = Tlm = ID; break;
      case "Tf": font = o[o.length - 2]; Tfs = o[o.length - 1]; break;
      case "Tc": Tc = o[0]; break;
      case "Tw": Tw = o[0]; break;
      case "Tz": Th = o[0] / 100; break;
      case "TL": TL = o[0]; break;
      case "Ts": Ts = o[0]; break;
      case "Td": Tm = Tlm = mul([1, 0, 0, 1, o[0], o[1]], Tlm); break;
      case "TD": TL = -o[1]; Tm = Tlm = mul([1, 0, 0, 1, o[0], o[1]], Tlm); break;
      case "Tm": Tm = Tlm = o.slice(-6); break;
      case "T*": Tm = Tlm = mul([1, 0, 0, 1, 0, -TL], Tlm); break;
      case "Tj": show([o[0] ?? ""], tk); break;
      case "TJ": show(o[0] || [], tk); break;
      case "'": Tm = Tlm = mul([1, 0, 0, 1, 0, -TL], Tlm); show([o[0] ?? ""], tk); break;
      case '"': Tw = o[0]; Tc = o[1]; Tm = Tlm = mul([1, 0, 0, 1, 0, -TL], Tlm); show([o[2] ?? ""], tk); break;
      case "g": fill = [o[0], o[0], o[0]]; break;
      case "rg": fill = o.slice(-3); break;
      case "k": { const [c, m, y, k] = o.slice(-4); fill = [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)]; break; }
      case "sc": case "scn": if (o.length === 3 && o.every((x) => typeof x === "number")) fill = o; else if (o.length === 1 && typeof o[0] === "number") fill = [o[0], o[0], o[0]]; break;
    }
    operands = [];
    opStart = -1;
  }

  const report = { replaced: false, fallback: false };
  if (matched) {
    let out = src;
    for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
    const bytes = Uint8Array.from(out, (ch) => ch.charCodeAt(0) & 255);
    const ref = doc.context.register(doc.context.flateStream(bytes));
    node.set(N("Contents"), ref);
  }
  // pezzi non trovati nel contenuto della pagina (es. dentro un oggetto annidato): li copro di bianco
  const found = matched >= 1;
  const size = seg.size;
  if (!found) {
    report.fallback = true;
    page.drawRectangle({ x: seg.items[0].ox - 1, y: yRef - size * 0.25, width: seg.x2 - seg.x + 2, height: size * 1.15, color: L.rgb(1, 1, 1) });
  }
  if (newText) {
    const it = seg.items[0];
    const S = L.StandardFonts;
    const fam = it.mono ? [S.Courier, S.CourierBold, S.CourierOblique, S.CourierBoldOblique] : it.serif ? [S.TimesRoman, S.TimesRomanBold, S.TimesRomanItalic, S.TimesRomanBoldItalic] : [S.Helvetica, S.HelveticaBold, S.HelveticaOblique, S.HelveticaBoldOblique];
    const f = await doc.embedFont(fam[(it.bold ? 1 : 0) + (it.italic ? 2 : 0)]);
    const c = (firstColor || [0, 0, 0]).map((x) => Math.min(1, Math.max(0, +x || 0)));
    page.drawText(winAnsiSafe(f, newText), { x: it.ox, y: it.oy, size, font: f, color: L.rgb(c[0], c[1], c[2]) });
  }
  report.replaced = true;
  return report;
}
