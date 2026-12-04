// OCR: rende ricercabili/selezionabili i PDF scansionati aggiungendo un livello di testo invisibile.
// Il motore (tesseract.js, Apache-2.0) e i dati della lingua vengono scaricati al primo utilizzo;
// le immagini delle pagine NON lasciano mai il dispositivo.
import { PDFLib, loadPdf, closePdf, renderPageToCanvas } from "../lib.js";
import { t, modal, toast, progress, parseRanges, getLang } from "../ui.js";
import { visualFrame, winAnsiSafe } from "./common.js";

const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.esm.min.js";
const { PDFDocument, StandardFonts, beginText, endText, setFontAndSize, setTextMatrix, setTextRenderingMode, setCharacterSqueeze, showText, pushGraphicsState, popGraphicsState } = PDFLib;

const LANGS = [
  ["ita", "Italiano"],
  ["eng", "English"],
  ["ita+eng", "Italiano + English"],
  ["deu", "Deutsch"],
  ["fra", "Français"],
  ["spa", "Español"],
  ["por", "Português"],
  ["nld", "Nederlands"],
  ["pol", "Polski"],
  ["ron", "Română"],
];

export async function ocr(app) {
  app.requireDoc();
  const v = await modal({
    title: "Recognize text (OCR)",
    intro: "Makes scanned pages searchable and selectable. The first time, the OCR engine and language data (a few MB) are downloaded; your document stays on this device.",
    fields: [
      { name: "lang", label: "Document language", type: "select", options: LANGS, value: getLang() === "it" ? "ita" : "eng" },
      { name: "pages", label: "Pages", value: "all" },
      { name: "dpi", label: "Resolution", type: "select", options: [["200", "200 DPI (fast)"], ["300", "300 DPI (accurate)"]], value: "300" },
      { name: "skip", label: "Skip pages that already contain text", type: "checkbox", value: true },
    ],
  });
  if (!v) return;
  const pr = progress("Recognizing text");
  let worker;
  try {
    pr.set(0, t("Loading OCR engine…"));
    const mod = await import(TESSERACT_URL);
    const Tesseract = mod.createWorker ? mod : mod.default;
    let current = { page: 0, total: 1 };
    worker = await Tesseract.createWorker(v.lang, 1, {
      logger: (m) => {
        if (m.status === "recognizing text") pr.set((current.page + m.progress) / current.total, t("Page {n} of {total}", { n: current.page + 1, total: current.total }));
      },
    });
    const bytes = await app.getCurrentBytes();
    const pdf = await loadPdf(bytes);
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const idx = parseRanges(v.pages, pdf.numPages);
    current.total = idx.length;
    let done = 0;
    for (const [k, i] of idx.entries()) {
      current.page = k;
      if (v.skip) {
        const tc = await (await pdf.getPage(i + 1)).getTextContent();
        if (tc.items.filter((it) => it.str.trim()).length > 5) continue;
      }
      const dpi = +v.dpi;
      const { canvas } = await renderPageToCanvas(pdf, i + 1, dpi / 72);
      const { data } = await worker.recognize(canvas, {}, { blocks: true });
      const page = doc.getPage(i);
      const f = visualFrame(page);
      const key = page.node.newFontDictionary(font.name, font.ref);
      const ops = [pushGraphicsState(), beginText(), setTextRenderingMode(3)];
      const px = 72 / dpi;
      for (const block of data.blocks || [])
        for (const par of block.paragraphs || [])
          for (const line of par.lines || [])
            for (const w of line.words || []) {
              const text = winAnsiSafe(font, w.text || "").trim();
              if (!text || w.confidence < 20) continue;
              const { x0, y0, x1, y1 } = w.bbox;
              const h = (y1 - y0) * px;
              const size = Math.max(1, h * 0.9);
              const natural = font.widthOfTextAtSize(text, size);
              const target = (x1 - x0) * px;
              const lineBottom = (line.baseline?.y0 ?? y1) * px;
              const [x, y] = f.map(x0 * px, f.H - lineBottom);
              const rad = (f.R * Math.PI) / 180;
              ops.push(
                setFontAndSize(key, size),
                setCharacterSqueeze(natural ? (100 * target) / natural : 100),
                setTextMatrix(Math.cos(rad), Math.sin(rad), -Math.sin(rad), Math.cos(rad), x, y),
                showText(font.encodeText(text + " "))
              );
            }
      ops.push(endText(), popGraphicsState());
      page.pushOperators(...ops);
      done++;
    }
    closePdf(pdf);
    if (!done) {
      toast(t("All pages already contain text: nothing to do."));
      return;
    }
    await app.replaceBytes(await doc.save({ useObjectStreams: true }), { label: "OCR" });
    toast(t("Text recognized on {n} pages.", { n: done }), "success");
  } catch (e) {
    if (/fetch|import|network|load/i.test(e.message)) throw new Error(t("Could not load the OCR engine. An internet connection is needed the first time."));
    throw e;
  } finally {
    await worker?.terminate();
    pr.close();
  }
}
