// Confronto tra due versioni di un PDF: differenze di testo parola per parola e differenze visive.
import { loadPdf, closePdf, renderPageToCanvas, pageText } from "../lib.js";
import { t, el, modal, progress } from "../ui.js";
import { pickFiles } from "../platform.js";

const words = (s) => s.split(/\s+/).filter(Boolean);

/** Diff LCS su parole: [{op: '=', '+', '-', text}] */
function diffWords(a, b) {
  const n = a.length, m = b.length;
  if (n * m > 4_000_000) return [{ op: "-", text: a.join(" ") }, { op: "+", text: b.join(" ") }];
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  const push = (op, w) => (out.length && out[out.length - 1].op === op ? (out[out.length - 1].text += " " + w) : out.push({ op, text: w }));
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) push("=", a[i++]), j++;
    else if (dp[i + 1][j] >= dp[i][j + 1]) push("-", a[i++]);
    else push("+", b[j++]);
  }
  while (i < n) push("-", a[i++]);
  while (j < m) push("+", b[j++]);
  return out;
}

async function visualDiff(pdfA, pdfB, n) {
  const scale = 1.2;
  const a = n <= pdfA.numPages ? (await renderPageToCanvas(pdfA, n, scale)).canvas : null;
  const b = n <= pdfB.numPages ? (await renderPageToCanvas(pdfB, n, scale)).canvas : null;
  const w = Math.max(a?.width || 0, b?.width || 0);
  const h = Math.max(a?.height || 0, b?.height || 0);
  const c = el("canvas", { width: w, height: h, class: "diff-canvas" });
  const ctx = c.getContext("2d");
  const read = (src) => {
    const tmp = document.createElement("canvas");
    tmp.width = w;
    tmp.height = h;
    const tc = tmp.getContext("2d");
    tc.fillStyle = "#fff";
    tc.fillRect(0, 0, w, h);
    if (src) tc.drawImage(src, 0, 0);
    return tc.getImageData(0, 0, w, h);
  };
  const A = read(a), B = read(b);
  const out = ctx.createImageData(w, h);
  for (let i = 0; i < A.data.length; i += 4) {
    const diff = Math.abs(A.data[i] - B.data[i]) + Math.abs(A.data[i + 1] - B.data[i + 1]) + Math.abs(A.data[i + 2] - B.data[i + 2]);
    const g = 0.3 * B.data[i] + 0.59 * B.data[i + 1] + 0.11 * B.data[i + 2];
    const lite = 255 - (255 - g) * 0.35; // pagina nuova sbiadita come sfondo
    if (diff > 60) {
      const removed = A.data[i] + A.data[i + 1] + A.data[i + 2] < B.data[i] + B.data[i + 1] + B.data[i + 2];
      out.data.set(removed ? [220, 38, 38, 255] : [22, 163, 74, 255], i);
    } else out.data.set([lite, lite, lite, 255], i);
  }
  ctx.putImageData(out, 0, 0);
  return c;
}

export async function compare(app) {
  app.requireDoc();
  const [other] = await pickFiles();
  if (!other) return;
  const pdfA = app.pdfDoc;
  const pdfB = await loadPdf(other.bytes);
  const total = Math.max(pdfA.numPages, pdfB.numPages);
  const pr = progress("Comparing");
  const results = [];
  try {
    for (let n = 1; n <= total; n++) {
      pr.set(n / total, t("Page {n} of {total}", { n, total }));
      const ta = n <= pdfA.numPages ? await pageText(pdfA, n) : "";
      const tb = n <= pdfB.numPages ? await pageText(pdfB, n) : "";
      const d = diffWords(words(ta), words(tb));
      results.push({ n, d, changes: d.filter((x) => x.op !== "=").length });
    }
  } finally {
    pr.close();
  }
  const changed = results.filter((r) => r.changes);
  const report = el(
    "div",
    { class: "compare" },
    el(
      "p",
      { class: "summary" },
      t("Original: {a} ({pa} pages) · Compared: {b} ({pb} pages)", { a: app.state.name, pa: pdfA.numPages, b: other.name, pb: pdfB.numPages }),
      el("br"),
      changed.length ? t("{n} pages with text differences.", { n: changed.length }) : t("No text differences found.")
    ),
    el("p", { class: "legend" }, el("del", {}, t("removed")), " ", el("ins", {}, t("added"))),
    results.map((r) => {
      const vis = el("div", { class: "visual" });
      return el(
        "details",
        { open: r.changes > 0 && changed.length <= 5 },
        el("summary", {}, t("Page {n}", { n: r.n }), " – ", r.changes ? t("{n} changes", { n: r.changes }) : t("text identical")),
        el(
          "div",
          { class: "diff-text" },
          r.d.map((x) => (x.op === "=" ? (x.text.length > 400 ? x.text.slice(0, 180) + " … " + x.text.slice(-180) : x.text) + " " : el(x.op === "+" ? "ins" : "del", {}, x.text + " ")))
        ),
        el("button", { type: "button", onclick: async (e) => (e.target.disabled = true, vis.replaceChildren(await visualDiff(pdfA, pdfB, r.n))) }, t("Show visual differences")),
        vis
      );
    })
  );
  await modal({ title: "Compare documents", body: report, wide: true, cancelText: null, okText: "Close" });
  closePdf(pdfB);
}
