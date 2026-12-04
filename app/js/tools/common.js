// Funzioni condivise dagli strumenti basati su pdf-lib.
import { PDFLib } from "../lib.js";

const { degrees, PDFRef, PDFDict, PDFArray, PDFStream } = PDFLib;

export const pageRotation = (page) => (((page.getRotation().angle % 360) + 360) % 360);

/**
 * Disegna un'immagine nel rettangolo [x1,y1,x2,y2] (coordinate PDF) in modo che appaia
 * diritta all'utente anche se la pagina ha /Rotate.
 */
export function drawImageInRect(page, image, [x1, y1, x2, y2], { opacity = 1, keepAspect = true } = {}) {
  const R = pageRotation(page);
  const swap = R === 90 || R === 270;
  // larghezza/altezza "visive" del rettangolo
  let vw = swap ? y2 - y1 : x2 - x1;
  let vh = swap ? x2 - x1 : y2 - y1;
  if (keepAspect) {
    const ar = image.width / image.height;
    const [cw, ch] = vw / vh > ar ? [vh * ar, vh] : [vw, vw / ar];
    // centra nell'area scelta
    const dx = (vw - cw) / 2;
    const dy = (vh - ch) / 2;
    ({ x1, y1, x2, y2 } = shrink(R, { x1, y1, x2, y2 }, dx, dy));
    [vw, vh] = [cw, ch];
  }
  const anchor = { 0: [x1, y1], 90: [x2, y1], 180: [x2, y2], 270: [x1, y2] }[R];
  page.drawImage(image, { x: anchor[0], y: anchor[1], width: vw, height: vh, rotate: degrees(R), opacity });
}

function shrink(R, r, dx, dy) {
  // dx/dy sono margini nello spazio visivo; li riportiamo nello spazio utente
  if (R === 90 || R === 270) return { x1: r.x1 + dy, x2: r.x2 - dy, y1: r.y1 + dx, y2: r.y2 - dx };
  return { x1: r.x1 + dx, x2: r.x2 - dx, y1: r.y1 + dy, y2: r.y2 - dy };
}

/**
 * Restituisce una funzione che converte coordinate "visive" (origine in basso a sinistra della pagina
 * così come la vede l'utente) in coordinate utente PDF, più la dimensione visiva e la rotazione da applicare.
 */
export function visualFrame(page) {
  const { x, y, width, height } = page.getCropBox();
  const R = pageRotation(page);
  const swap = R === 90 || R === 270;
  const W = swap ? height : width;
  const H = swap ? width : height;
  const map = (vx, vy) => {
    switch (R) {
      case 90:
        return [x + width - vy, y + vx];
      case 180:
        return [x + width - vx, y + height - vy];
      case 270:
        return [x + vy, y + height - vx];
      default:
        return [x + vx, y + vy];
    }
  };
  return { W, H, R, map, rotate: degrees(R) };
}

/** Rende una stringa compatibile con i font standard (WinAnsi): i caratteri non supportati diventano "?". */
export function winAnsiSafe(font, text) {
  let out = "";
  for (const ch of text) {
    try {
      font.encodeText(ch);
      out += ch;
    } catch {
      out += ch === "’" || ch === "‘" ? "'" : ch === "“" || ch === "”" ? '"' : "?";
    }
  }
  return out;
}

export const FONTS = [
  ["Helvetica", "Helvetica"],
  ["HelveticaBold", "Helvetica Bold"],
  ["TimesRoman", "Times"],
  ["TimesRomanBold", "Times Bold"],
  ["Courier", "Courier"],
];

export async function embedStd(doc, key) {
  return doc.embedFont(PDFLib.StandardFonts[key] || PDFLib.StandardFonts.Helvetica);
}

/** Converte un File/byte immagine in un'immagine pdf-lib (PNG/JPEG; altri formati via canvas). */
export async function embedAnyImage(doc, bytes, mime = "") {
  const sig = bytes.slice(0, 4);
  if (sig[0] === 0x89 && sig[1] === 0x50) return doc.embedPng(bytes);
  if (sig[0] === 0xff && sig[1] === 0xd8) return doc.embedJpg(bytes);
  // WebP, GIF, BMP, SVG...: passa dal canvas
  const blob = new Blob([bytes], { type: mime || "image/*" });
  const bmp = await createImageBitmap(blob);
  const c = document.createElement("canvas");
  c.width = bmp.width;
  c.height = bmp.height;
  c.getContext("2d").drawImage(bmp, 0, 0);
  const png = await new Promise((r) => c.toBlob(r, "image/png"));
  return doc.embedPng(new Uint8Array(await png.arrayBuffer()));
}

/** Elimina gli oggetti non più raggiungibili dal trailer (spazio sprecato da modifiche precedenti). */
export function garbageCollect(doc) {
  const ctx = doc.context;
  const seen = new Set();
  const visit = (o) => {
    if (o instanceof PDFRef) {
      if (seen.has(o)) return;
      seen.add(o);
      visit(ctx.lookup(o));
    } else if (o instanceof PDFDict) for (const [, v] of o.entries()) visit(v);
    else if (o instanceof PDFArray) for (let i = 0; i < o.size(); i++) visit(o.get(i));
    else if (o instanceof PDFStream) visit(o.dict);
  };
  for (const k of ["Root", "Info", "Encrypt"]) if (ctx.trailerInfo[k]) visit(ctx.trailerInfo[k]);
  let removed = 0;
  for (const [ref] of ctx.enumerateIndirectObjects())
    if (!seen.has(ref)) {
      ctx.delete(ref);
      removed++;
    }
  return removed;
}

