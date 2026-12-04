// Collega i pulsanti [data-tool="..."] dell'interfaccia alle funzioni degli strumenti.
import { guard } from "../ui.js";
import * as pages from "./pages.js";
import * as edit from "./edit.js";
import * as sign from "./sign.js";
import * as security from "./security.js";
import * as ocr from "./ocr.js";
import * as convert from "./convert.js";
import * as cmp from "./compare.js";

export function registerTools(app) {
  const tools = {
    // Pagine
    organize: () => pages.organize(app),
    merge: () => pages.mergeFiles(app),
    split: () => pages.splitDocument(app),
    extract: () => pages.extractPages(app),
    rotate: () => pages.rotatePages(app),
    delete: () => pages.deletePages(app),
    insertBlank: () => pages.insertBlank(app),
    crop: () => pages.cropPages(app),
    reverse: () => pages.reversePages(app),
    // Modifica
    watermark: () => edit.watermark(app),
    pageNumbers: () => edit.headerFooter(app, "numbers"),
    headerFooter: () => edit.headerFooter(app, "header"),
    bates: () => edit.headerFooter(app, "bates"),
    stamp: () => edit.stamp(app),
    image: () => edit.insertImage(app),
    rect: () => edit.shape(app, "rect"),
    ellipse: () => edit.shape(app, "ellipse"),
    line: () => edit.shape(app, "line"),
    arrow: () => edit.shape(app, "arrow"),
    whiteout: () => edit.whiteout(app),
    metadata: () => edit.editMetadata(app),
    flatten: () => edit.flatten(app),
    // Compila e firma
    sign: () => sign.sign(app, "signature"),
    initials: () => sign.sign(app, "initials"),
    markCheck: () => edit.quickMark(app, "check"),
    markCross: () => edit.quickMark(app, "cross"),
    markDot: () => edit.quickMark(app, "dot"),
    markDate: () => edit.quickMark(app, "date"),
    // Proteggi
    protect: () => security.protect(app),
    unprotect: () => security.removePassword(app),
    redact: () => security.redact(app),
    redactSearch: () => security.redact(app, { search: true }),
    sanitize: () => security.sanitize(app),
    // Strumenti
    ocr: () => ocr.ocr(app),
    compress: () => convert.compress(app),
    exportImages: () => convert.exportImages(app),
    exportText: () => convert.exportText(app),
    imagesToPdf: () => convert.imagesToPdf(app),
    compare: () => cmp.compare(app),
  };
  app.tools = { ...tools, imagesToPdf: (entries) => guard(() => convert.imagesToPdf(app, entries)) };
  document.querySelectorAll("[data-tool]").forEach((b) => {
    const fn = tools[b.dataset.tool];
    if (!fn) return console.warn("tool mancante:", b.dataset.tool);
    b.addEventListener("click", () => guard(fn));
  });
}
