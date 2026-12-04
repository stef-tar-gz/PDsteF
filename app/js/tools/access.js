// Controllo di accessibilità (ispirato a PDF/UA e al controllo di Acrobat) con correzioni automatiche
// per ciò che si può sistemare senza intervento umano.
import { t, el, modal, toast, progress } from "../ui.js";

const LANGS = [["it-IT", "Italiano"], ["en-US", "English (US)"], ["en-GB", "English (UK)"], ["fr-FR", "Français"], ["de-DE", "Deutsch"], ["es-ES", "Español"], ["pt-PT", "Português"], ["nl-NL", "Nederlands"]];

/** Esegue tutti i controlli. Restituisce [{id, status: pass|fail|warn|manual, title, detail, fix?}] */
async function runChecks(app, L) {
  const { PDFName, PDFDict, PDFArray, PDFRef } = L;
  const bytes = await app.getCurrentBytes();
  const doc = await L.PDFDocument.load(bytes, { updateMetadata: false });
  const cat = doc.catalog;
  const N = (s) => PDFName.of(s);
  const look = (o) => (o instanceof PDFRef ? doc.context.lookup(o) : o);
  const res = [];
  const add = (id, status, title, detail = "", fix = null) => res.push({ id, status, title: t(title), detail, fix });

  // 1. documento con tag (struttura logica)
  const markInfo = look(cat.get(N("MarkInfo")));
  const marked = markInfo instanceof PDFDict && String(markInfo.get(N("Marked"))) === "true";
  const tree = look(cat.get(N("StructTreeRoot")));
  if (tree instanceof PDFDict && marked) add("tagged", "pass", "Tagged PDF", t("The document has a logical structure (tags)."));
  else
    add("tagged", "fail", "Tagged PDF", t("The document has no tags: screen readers cannot follow headings, lists, tables and reading order. Re-create the PDF from the source (Word, LibreOffice…) with “tagged PDF” enabled."));

  // 2. titolo e sua visualizzazione
  const title = doc.getTitle();
  add("title", title ? "pass" : "fail", "Document title", title ? `“${title}”` : t("Missing: the file name is shown instead of a meaningful title."), title ? null : "title");
  const vp = look(cat.get(N("ViewerPreferences")));
  const shows = vp instanceof PDFDict && String(vp.get(N("DisplayDocTitle"))) === "true";
  add("displayTitle", shows ? "pass" : "fail", "Show title in window", shows ? "" : t("Viewers should show the title, not the file name (DisplayDocTitle)."), shows ? null : "displayTitle");

  // 3. lingua
  const lang = cat.get(N("Lang"));
  const langStr = lang?.decodeText?.() || "";
  add("lang", langStr ? "pass" : "fail", "Document language", langStr || t("Missing: screen readers do not know how to pronounce the text."), langStr ? null : "lang");

  // 4. testo reale (non solo immagini)
  const pr = progress("Checking accessibility");
  const noText = [];
  const badText = [];
  try {
    for (let n = 1; n <= app.numPages; n++) {
      pr.set(n / app.numPages);
      const page = await app.pdfDoc.getPage(n);
      const tc = await page.getTextContent();
      const s = tc.items.map((i) => i.str || "").join("");
      if (s.trim().length < 3) noText.push(n);
      else if ((s.match(/�/g) || []).length > s.length * 0.05) badText.push(n);
    }
  } finally {
    pr.close();
  }
  if (noText.length)
    add("text", noText.length === app.numPages ? "fail" : "warn", "Readable text", t("Pages without text (scanned images?): {p}. Run “Recognize text (OCR)”.", { p: compact(noText) }), "ocr");
  else add("text", "pass", "Readable text", t("All pages contain text."));
  add("encoding", badText.length ? "fail" : "pass", "Reliable character encoding", badText.length ? t("Pages whose text cannot be extracted correctly: {p}.", { p: compact(badText) }) : "");

  // 5. segnalibri per documenti lunghi
  const outline = await app.pdfDoc.getOutline();
  if (app.numPages > 20) add("bookmarks", outline?.length ? "pass" : "fail", "Bookmarks", outline?.length ? "" : t("Documents longer than 20 pages should have bookmarks for navigation."));
  else add("bookmarks", "pass", "Bookmarks", t("Not required for short documents."));

  // 6. annotazioni: ordine di tabulazione, campi senza descrizione, link e commenti senza testo alternativo
  let pagesNoTabs = 0, fieldsNoTip = 0, linksNoAlt = 0, annotsNoAlt = 0;
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots || !annots.size()) continue;
    if (String(page.node.get(N("Tabs")) || "") !== "/S") pagesNoTabs++;
    for (let i = 0; i < annots.size(); i++) {
      const a = look(annots.get(i));
      if (!(a instanceof PDFDict)) continue;
      const sub = String(a.get(N("Subtype")) || "");
      if (sub === "/Widget") {
        const parent = look(a.get(N("Parent")));
        const owner = a.get(N("T")) ? a : parent instanceof PDFDict ? parent : a;
        if (!owner.get(N("TU"))) fieldsNoTip++;
      } else if (sub === "/Link") {
        if (!a.get(N("Contents"))) linksNoAlt++;
      } else if (sub !== "/Popup" && !a.get(N("Contents"))) annotsNoAlt++;
    }
  }
  add("tabs", pagesNoTabs ? "fail" : "pass", "Tab order", pagesNoTabs ? t("{n} pages with links or fields do not follow the document structure when tabbing.", { n: pagesNoTabs }) : "", pagesNoTabs ? "tabs" : null);
  add("fieldTips", fieldsNoTip ? "fail" : "pass", "Form field descriptions", fieldsNoTip ? t("{n} fields without a description (tooltip).", { n: fieldsNoTip }) : "", fieldsNoTip ? "fieldTips" : null);
  add("links", linksNoAlt ? "fail" : "pass", "Link descriptions", linksNoAlt ? t("{n} links without alternate text.", { n: linksNoAlt }) : "", linksNoAlt ? "links" : null);
  add("annots", annotsNoAlt ? "warn" : "pass", "Comment descriptions", annotsNoAlt ? t("{n} comments or drawings without text.", { n: annotsNoAlt }) : "");

  // 7. immagini (Figure) senza testo alternativo nella struttura
  if (tree instanceof PDFDict) {
    let figures = 0, noAlt = 0, seen = 0;
    const walk = (node, depth) => {
      if (depth > 60 || seen++ > 20000) return;
      node = look(node);
      if (node instanceof PDFArray) return node.asArray().forEach((k) => walk(k, depth + 1));
      if (!(node instanceof PDFDict)) return;
      if (String(node.get(N("S")) || "") === "/Figure") {
        figures++;
        if (!node.get(N("Alt")) && !node.get(N("ActualText"))) noAlt++;
      }
      const k = node.get(N("K"));
      if (k) walk(k, depth + 1);
    };
    walk(tree.get(N("K")), 0);
    add("alt", noAlt ? "fail" : "pass", "Alternate text for images", figures ? (noAlt ? t("{n} of {m} images have no alternate text.", { n: noAlt, m: figures }) : t("{n} images, all described.", { n: figures })) : t("No tagged images."));
  } else add("alt", "manual", "Alternate text for images", t("Cannot be checked without tags."));

  // 8. controlli da fare a occhio
  add("contrast", "manual", "Color contrast", t("Check that text stands out from the background (at least 4.5:1) and that color is not the only way information is conveyed."));
  add("order", "manual", "Logical reading order", t("Check with a screen reader that content is read in the right order."));
  return { res, title, langStr };
}

const compact = (nums) => {
  const out = [];
  for (let i = 0; i < nums.length; i++) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    out.push(j > i ? `${nums[i]}–${nums[j]}` : `${nums[i]}`);
    i = j;
  }
  return out.slice(0, 12).join(", ") + (out.length > 12 ? "…" : "");
};

const ICON = { pass: "✓", fail: "✕", warn: "!", manual: "?" };

export async function checkAccessibility(app) {
  app.requireDoc();
  const L = app.PDFLib;
  const { res, title, langStr } = await runChecks(app, L);
  const fails = res.filter((r) => r.status === "fail").length;
  const warns = res.filter((r) => r.status === "warn").length;
  const fixable = res.filter((r) => r.fix && r.fix !== "ocr");
  const summary = el("div", { class: `a11y-summary ${fails ? "bad" : warns ? "meh" : "good"}` },
    el("strong", {}, fails ? t("{n} problems found", { n: fails }) : warns ? t("No blocking problems") : t("No problems found")),
    el("span", {}, t("{p} passed · {w} warnings · {m} to check manually", { p: res.filter((r) => r.status === "pass").length, w: warns, m: res.filter((r) => r.status === "manual").length })));
  const list = el("ul", { class: "a11y-list" }, res.map((r) =>
    el("li", { class: r.status }, el("span", { class: "a11y-ico", "aria-label": t(r.status) }, ICON[r.status]), el("div", {}, el("strong", {}, r.title), r.detail ? el("p", {}, r.detail) : null))));
  const body = el("div", {}, summary, list, fixable.length ? el("p", { class: "intro" }, t("“Fix” sets title, language, tab order and the missing descriptions automatically. Tags and image descriptions need the original document.")) : null);
  const ok = await modal({ title: "Accessibility check", body, wide: true, okText: fixable.length ? t("Fix {n} problems", { n: fixable.length }) : "Close", cancelText: fixable.length ? "Close" : null });
  if (!ok || !fixable.length) return;

  const need = new Set(fixable.map((f) => f.fix));
  const fields = [];
  if (need.has("title")) fields.push({ name: "title", label: "Document title", value: title || app.baseName, required: true });
  if (need.has("lang")) fields.push({ name: "lang", label: "Document language", type: "select", options: LANGS, value: langStr || (navigator.language.startsWith("it") ? "it-IT" : "en-US") });
  let v = {};
  if (fields.length) {
    v = await modal({ title: "Fix accessibility", fields, okText: "Fix" });
    if (!v) return;
  }
  await app.applyEdit((doc) => {
    const { PDFName, PDFDict, PDFRef, PDFHexString, PDFString } = L;
    const N = (s) => PDFName.of(s);
    const look = (o) => (o instanceof PDFRef ? doc.context.lookup(o) : o);
    const cat = doc.catalog;
    if (need.has("title")) doc.setTitle(v.title, { showInWindowTitleBar: true });
    if (need.has("displayTitle") || need.has("title")) doc.catalog.getOrCreateViewerPreferences().setDisplayDocTitle(true);
    if (need.has("lang")) cat.set(N("Lang"), PDFString.of(v.lang));
    for (const page of doc.getPages()) {
      const annots = page.node.Annots();
      if (!annots || !annots.size()) continue;
      if (need.has("tabs")) page.node.set(N("Tabs"), N("S"));
      for (let i = 0; i < annots.size(); i++) {
        const a = look(annots.get(i));
        if (!(a instanceof PDFDict)) continue;
        const sub = String(a.get(N("Subtype")) || "");
        if (sub === "/Widget" && need.has("fieldTips")) {
          const parent = look(a.get(N("Parent")));
          const owner = a.get(N("T")) ? a : parent instanceof PDFDict ? parent : a;
          if (!owner.get(N("TU"))) {
            const name = owner.get(N("T"))?.decodeText?.() || t("Field");
            owner.set(N("TU"), PDFHexString.fromText(name.replace(/[_.]+/g, " ").trim()));
          }
        }
        if (sub === "/Link" && need.has("links") && !a.get(N("Contents"))) {
          const act = look(a.get(N("A")));
          const uri = act instanceof PDFDict ? act.get(N("URI"))?.decodeText?.() : null;
          a.set(N("Contents"), PDFHexString.fromText(uri ? t("Link: {u}", { u: uri }) : t("Link within the document")));
        }
      }
    }
  }, { label: "Fix accessibility" });
  toast(t("Accessibility problems fixed. Run the check again to verify."), "success", 5000);
}
