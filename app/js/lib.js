// Punto unico di accesso alle librerie di terze parti (tutte locali, nessuna CDN).
import * as pdfjsLib from "../vendor/pdfjs/build/pdf.min.mjs";
import * as PDFLib from "../vendor/pdf-lib/dist/pdf-lib.esm.min.js";

// pdf_viewer.mjs legge la libreria da globalThis.pdfjsLib: va impostata prima dell'import dinamico.
globalThis.pdfjsLib = pdfjsLib;
const viewerLib = await import("../vendor/pdfjs/web/pdf_viewer.mjs");

const base = new URL("../vendor/pdfjs/", import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = base + "build/pdf.worker.min.mjs";

export const PDFJS_OPTIONS = {
  cMapUrl: base + "cmaps/",
  cMapPacked: true,
  standardFontDataUrl: base + "standard_fonts/",
  wasmUrl: base + "wasm/",
  iccUrl: base + "iccs/",
  isEvalSupported: false,
  enableXfa: true,
};

export { pdfjsLib, PDFLib, viewerLib };

/** Carica un documento con pdf.js. I byte vengono copiati: pdf.js li trasferisce al worker. */
export function loadPdf(bytes, { onPassword } = {}) {
  const task = pdfjsLib.getDocument({ ...PDFJS_OPTIONS, data: bytes.slice() });
  let cancelled = false;
  if (onPassword)
    task.onPassword = (update, reason) =>
      onPassword(update, reason, () => {
        cancelled = true;
        task.destroy();
      });
  return task.promise.catch((e) => {
    throw cancelled ? Object.assign(new Error("cancelled"), { name: "PasswordException" }) : e;
  });
}

/** Rettangolo PDF [x1,y1,x2,y2] → rettangolo normalizzato in pixel del viewport (pdf.js 6 non ha più convertToViewportRectangle). */
export function viewportRect(viewport, [x1, y1, x2, y2]) {
  const [ax, ay] = viewport.convertToViewportPoint(x1, y1);
  const [bx, by] = viewport.convertToViewportPoint(x2, y2);
  return [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
}

/** Chiude un documento pdf.js e libera il worker (in pdf.js 6 si chiude tramite il loadingTask). */
export function closePdf(doc) {
  if (!doc) return;
  return (doc.loadingTask?.destroy ?? doc.destroy)?.call(doc.loadingTask ?? doc);
}

/** Disegna una pagina su un canvas alla scala richiesta (annotazioni e moduli inclusi). */
export async function renderPageToCanvas(pdfDoc, pageNumber, scale, { forPrint = false } = {}) {
  const page = await pdfDoc.getPage(pageNumber);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({
    canvasContext: ctx,
    canvas,
    viewport,
    intent: forPrint ? "print" : "display",
    annotationMode: forPrint ? pdfjsLib.AnnotationMode.ENABLE_STORAGE : pdfjsLib.AnnotationMode.ENABLE,
    printAnnotationStorage: forPrint ? pdfDoc.annotationStorage.print : null,
  }).promise;
  return { canvas, page, viewport };
}

/** Testo di una pagina come stringa unica. */
export async function pageText(pdfDoc, pageNumber) {
  const page = await pdfDoc.getPage(pageNumber);
  const tc = await page.getTextContent();
  return tc.items.map((it) => it.str + (it.hasEOL ? "\n" : "")).join("");
}

export function canvasToBytes(canvas, type = "image/png", quality = 0.9) {
  return new Promise((res, rej) =>
    canvas.toBlob(async (b) => (b ? res(new Uint8Array(await b.arrayBuffer())) : rej(new Error("toBlob"))), type, quality)
  );
}
