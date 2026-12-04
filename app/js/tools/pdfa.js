// Conversione in PDF/A-2b (ISO 19005-2, livello B: aspetto visivo garantito nel tempo).
// Ciò che si può correggere viene corretto nella struttura; le pagine con problemi non correggibili
// senza riscrivere i font (font non incorporati, colori CMYK, compressione LZW) diventano immagini
// con un livello di testo invisibile, così restano ricercabili e copiabili.
import { t, el, modal, toast, progress } from "../ui.js";
import { pdfjsLib, loadPdf, closePdf, canvasToBytes } from "../lib.js";
import { winAnsiSafe, garbageCollect } from "./common.js";

const ICC_URL = "vendor/icc/sRGB-v2-micro.icc";

function helpers(L, doc) {
  const { PDFName, PDFDict, PDFArray, PDFRef, PDFStream } = L;
  const N = (s) => PDFName.of(s);
  const look = (o) => (o instanceof PDFRef ? doc.context.lookup(o) : o);
  const name = (o) => (o instanceof PDFName ? o.asString().slice(1) : String(o ?? "").replace(/^\//, ""));
  const decode = (s) => {
    try {
      return L.decodePDFRawStream(s).decode();
    } catch {
      return s.getContents?.() || new Uint8Array();
    }
  };
  return { N, look, name, decode, PDFDict, PDFArray, PDFStream, PDFRef };
}

/** Analizza il documento: cosa si corregge e quali pagine vanno convertite in immagine (con motivo). */
function analyze(doc, L) {
  const { N, look, name, decode, PDFDict, PDFArray, PDFStream } = helpers(L, doc);
  const raster = new Map(); // pageIndex -> Set(motivi)
  const notes = new Set();
  const why = (i, r) => raster.set(i, (raster.get(i) || new Set()).add(r));

  const fontEmbedded = (f) => {
    f = look(f);
    if (!(f instanceof PDFDict)) return true;
    const sub = name(f.get(N("Subtype")));
    if (sub === "Type3") return true;
    let desc = look(f.get(N("FontDescriptor")));
    if (sub === "Type0") {
      const kids = look(f.get(N("DescendantFonts")));
      const d0 = kids instanceof PDFArray ? look(kids.get(0)) : null;
      desc = d0 instanceof PDFDict ? look(d0.get(N("FontDescriptor"))) : null;
    }
    return desc instanceof PDFDict && ["FontFile", "FontFile2", "FontFile3"].some((k) => desc.get(N(k)));
  };
  const CMYK_OP = /(?:^|[\s\]>)])(?:[-+]?\d*\.?\d+\s+){4}[kK](?=[\s/\[<(]|$)/m;
  const CMYK_CS = /\/DeviceCMYK\s+(?:cs|CS)/;
  const csIsCmyk = (cs, depth = 0) => {
    cs = look(cs);
    if (depth > 4) return false;
    if (cs instanceof PDFArray) {
      const head = name(look(cs.get(0)));
      if (head === "Indexed") return csIsCmyk(cs.get(1), depth + 1);
      if (head === "Separation" || head === "DeviceN") return csIsCmyk(cs.get(cs.size() - 2), depth + 1);
      return head === "DeviceCMYK";
    }
    return name(cs) === "DeviceCMYK";
  };
  const isCmykContent = (bytes) => {
    const s = new TextDecoder("latin1").decode(bytes);
    return CMYK_OP.test(s) || CMYK_CS.test(s);
  };

  const seenRes = new Set();
  const scanResources = (res, i, depth = 0, mark = why) => {
    res = look(res);
    if (!(res instanceof PDFDict) || seenRes.has(res) || depth > 8) return;
    seenRes.add(res);
    const fonts = look(res.get(N("Font")));
    if (fonts instanceof PDFDict) for (const [, f] of fonts.entries()) if (!fontEmbedded(f)) mark(i, "fonts");
    const xo = look(res.get(N("XObject")));
    if (xo instanceof PDFDict)
      for (const [, r] of xo.entries()) {
        const x = look(r);
        if (!(x instanceof PDFStream)) continue;
        const st = name(x.dict.get(N("Subtype")));
        const filters = look(x.dict.get(N("Filter")));
        const fl = filters instanceof PDFArray ? filters.asArray().map(name) : [name(filters)];
        if (fl.includes("LZWDecode")) mark(i, "lzw");
        if (st === "Image" && csIsCmyk(x.dict.get(N("ColorSpace")))) mark(i, "cmyk");
        if (st === "Form") {
          if (isCmykContent(decode(x))) mark(i, "cmyk");
          scanResources(x.dict.get(N("Resources")), i, depth + 1, mark);
        }
      }
  };

  doc.getPages().forEach((page, i) => {
    seenRes.clear();
    scanResources(page.node.Resources(), i);
    const c = look(page.node.get(N("Contents")));
    const streams = c instanceof PDFArray ? c.asArray().map(look) : [c];
    for (const s of streams) if (s instanceof PDFStream && isCmykContent(decode(s))) why(i, "cmyk");
    // aspetto di campi e commenti: spesso usa Helvetica non incorporata (pdf-lib, pdf.js, molti programmi)
    const annots = page.node.Annots();
    for (let j = 0; annots && j < annots.size(); j++) {
      const an = look(annots.get(j));
      const ap = an instanceof PDFDict ? look(an.get(N("AP"))) : null;
      if (!(ap instanceof PDFDict)) continue;
      const streamsOf = (o) => (o = look(o), o instanceof PDFStream ? [o] : o instanceof PDFDict ? [...o.values()].map(look).filter((x) => x instanceof PDFStream) : []);
      for (const st of [...streamsOf(ap.get(N("N"))), ...streamsOf(ap.get(N("D"))), ...streamsOf(ap.get(N("R")))]) {
        seenRes.clear();
        scanResources(st.dict.get(N("Resources")), i, 1, (pi, r) => why(pi, r === "fonts" ? "annotfonts" : r));
      }
    }
  });

  const cat = doc.catalog;
  const names = look(cat.get(N("Names")));
  if (names instanceof PDFDict && names.get(N("EmbeddedFiles"))) notes.add("attachments");
  if ((names instanceof PDFDict && names.get(N("JavaScript"))) || cat.get(N("AA")) || cat.get(N("OpenAction"))) notes.add("javascript");
  const acro = look(cat.get(N("AcroForm")));
  if (acro instanceof PDFDict && acro.get(N("XFA"))) notes.add("xfa");
  const md = look(cat.get(N("Metadata")));
  const xmp = md instanceof PDFStream ? new TextDecoder().decode(decode(md)) : "";
  const claim = /pdfaid:part\s*=\s*["']?(\d)|<pdfaid:part>(\d)/.exec(xmp);
  return { raster, notes, claim: claim ? (claim[1] || claim[2]) : null };
}

const REASON = { fonts: "fonts not embedded", cmyk: "CMYK colors", lzw: "LZW compression", annotfonts: "form fields or comments with fonts not embedded" };

export async function convertToPdfA(app) {
  app.requireDoc();
  const L = app.PDFLib;
  const bytes = await app.getCurrentBytes();
  const doc = await L.PDFDocument.load(bytes, { updateMetadata: false });
  const a = analyze(doc, L);

  const items = [];
  if (a.claim) items.push(t("The document already declares PDF/A-{n} conformance: it will be re-checked and declared as PDF/A-2b.", { n: a.claim }));
  items.push(t("Adds the color profile (sRGB), the XMP metadata and the document identifier."));
  items.push(t("Removes JavaScript and actions, sets comments to printable and gives every annotation an appearance."));
  if (a.notes.has("attachments")) items.push(t("Removes attached files (not allowed in PDF/A-2)."));
  if (a.notes.has("xfa")) items.push(t("Removes the XFA form data (the regular form stays)."));
  if (a.raster.size) {
    const list = [...a.raster.entries()].sort((x, y) => x[0] - y[0]).map(([i, r]) => `${i + 1} (${[...r].map((k) => t(REASON[k])).join(", ")})`);
    items.push(t("{n} pages become images with invisible searchable text: {p}.", { n: a.raster.size, p: list.slice(0, 15).join("; ") + (list.length > 15 ? "…" : "") }));
  } else items.push(t("All fonts are embedded: no page needs to be converted to an image."));

  const body = el("div", {}, el("ul", { class: "pdfa-list" }, items.map((s) => el("li", {}, s))));
  const v = await modal({
    title: "Convert to PDF/A",
    intro: "PDF/A is the ISO standard for long-term archiving (required by many public administrations). The result is a copy that will look the same in the future.",
    body,
    fields: [
      { name: "title", label: "Title", value: doc.getTitle() || app.baseName, required: true },
      { name: "author", label: "Author", value: doc.getAuthor() || localStorage.getItem("pdstef.author") || "" },
      { name: "dpi", label: "Image quality for converted pages", type: "select", options: [["150", "150 DPI"], ["200", "200 DPI"], ["300", "300 DPI"]], value: "200" },
    ],
    wide: true,
    okText: "Convert",
  });
  if (!v) return;

  const pr = progress("Converting to PDF/A");
  try {
    const out = await pdfaCore(doc, a, bytes, L, v, (f, txt) => pr.set(f, txt));
    await app.replaceBytes(out, { label: "PDF/A" });
    app.state.name = app.baseName.replace(/[-_ ]?pdf-?a$/i, "") + "-PDFA.pdf";
    app.state.target = null;
    app.markDirty(true);
    toast(t("Converted to PDF/A-2b. Use “Save as” to keep the original too."), "success", 6000);
  } finally {
    pr.close();
  }
}

/** Converte un documento pdf-lib già analizzato; restituisce i byte PDF/A. */
async function pdfaCore(doc, a, bytes, L, v, setProgress = () => {}) {
  let pdf = null;
  try {
    const { N, look, name, PDFDict, PDFStream } = helpers(L, doc);
    const { PDFHexString, PDFString, PDFNumber } = L;

    const removedWidgets = new Set();
    // 1. pagine da convertire in immagine (contenuto sostituito sul posto: link, campi e commenti restano)
    if (a.raster.size) {
      pdf = await loadPdf(bytes);
      const font = await doc.embedFont(L.StandardFonts.Helvetica); // usato solo con testo invisibile (modo 3): ammesso
      let k = 0;
      for (const i of [...a.raster.keys()].sort((x, y) => x - y)) {
        setProgress((k++ / a.raster.size) * 0.85, t("Page {n}", { n: i + 1 }));
        const p = await pdf.getPage(i + 1);
        const scale = +v.dpi / 72;
        const vp = p.getViewport({ scale, rotation: 0 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(vp.width);
        canvas.height = Math.ceil(vp.height);
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        const bake = a.raster.get(i).has("annotfonts"); // campi e commenti diventano parte dell'immagine
        await p.render({ canvasContext: ctx, canvas, viewport: vp, intent: bake ? "print" : "display", annotationMode: bake ? pdfjsLib.AnnotationMode.ENABLE_STORAGE : pdfjsLib.AnnotationMode.DISABLE }).promise;
        const img = await doc.embedJpg(await canvasToBytes(canvas, "image/jpeg", 0.9));
        const tc = await p.getTextContent();
        const page = doc.getPage(i);
        const [vx, vy] = p.view; // origine del riquadro visibile
        const W = p.view[2] - p.view[0], H = p.view[3] - p.view[1];
        if (bake) {
          const annots = page.node.Annots();
          for (let j = annots ? annots.size() - 1 : -1; j >= 0; j--) {
            const an = look(annots.get(j));
            if (an instanceof PDFDict && ["Link", "Popup"].includes(name(an.get(N("Subtype"))))) continue;
            if (an instanceof PDFDict) removedWidgets.add(an);
            annots.remove(j);
          }
        }
        // pagina "pulita": nuove risorse e nuovo contenuto (immagine + testo invisibile)
        page.node.set(N("Resources"), doc.context.obj({}));
        page.node.delete(N("Contents"));
        page.node.delete(N("Group"));
        page.drawImage(img, { x: vx, y: vy, width: W, height: H });
        const fkey = page.node.newFontDictionary(font.name, font.ref);
        const ops = [L.pushGraphicsState(), L.beginText(), L.setTextRenderingMode(3)];
        for (const it of tc.items) {
          const text = winAnsiSafe(font, it.str || "").trim();
          if (!text) continue;
          const [ta, tb, tcc, td, te, tf] = it.transform;
          const size = Math.hypot(tcc, td) || Math.hypot(ta, tb) || 10;
          const natural = font.widthOfTextAtSize(text, size);
          ops.push(
            L.setFontAndSize(fkey, size),
            L.setCharacterSqueeze(natural && it.width ? Math.max(1, Math.min(1000, (100 * it.width) / natural)) : 100),
            L.setTextMatrix(ta / size, tb / size, tcc / size, td / size, te, tf),
            L.showText(font.encodeText(text))
          );
        }
        ops.push(L.endText(), L.popGraphicsState());
        page.pushOperators(...ops);
      }
    }
    // campi i cui widget sono finiti nell'immagine: via anche dal modulo
    const acroF = look(doc.catalog.get(N("AcroForm")));
    const fieldsArr = acroF instanceof PDFDict ? look(acroF.get(N("Fields"))) : null;
    if (removedWidgets.size && fieldsArr) {
      const prune = (arr) => {
        for (let j = arr.size() - 1; j >= 0; j--) {
          const f = look(arr.get(j));
          if (removedWidgets.has(f)) {
            arr.remove(j);
            continue;
          }
          const kids = f instanceof PDFDict ? look(f.get(N("Kids"))) : null;
          if (kids && kids.size) {
            prune(kids);
            if (!kids.size()) arr.remove(j);
          }
        }
      };
      prune(fieldsArr);
      if (!fieldsArr.size()) doc.catalog.delete(N("AcroForm"));
    }
    setProgress(0.9, t("Metadata and structure"));

    // 2. catalogo: niente JavaScript, azioni automatiche, allegati, XFA
    const cat = doc.catalog;
    cat.delete(N("AA"));
    const oa = look(cat.get(N("OpenAction")));
    if (oa instanceof PDFDict) cat.delete(N("OpenAction"));
    const names = look(cat.get(N("Names")));
    if (names instanceof PDFDict) {
      names.delete(N("JavaScript"));
      names.delete(N("EmbeddedFiles"));
    }
    const acro = look(cat.get(N("AcroForm")));
    if (acro instanceof PDFDict) {
      acro.delete(N("XFA"));
      acro.delete(N("NeedAppearances"));
    }
    cat.delete(N("NeedsRendering"));

    // 3. pagine e annotazioni
    const BAD_ANNOTS = new Set(["Sound", "Movie", "Screen", "3D", "RichMedia", "FileAttachment", "TrapNet"]);
    const BAD_ACTIONS = new Set(["JavaScript", "Launch", "Sound", "Movie", "ResetForm", "ImportData", "Hide", "SetOCGState", "Rendition", "Trans", "GoTo3DView"]);
    for (const page of doc.getPages()) {
      page.node.delete(N("AA"));
      const annots = page.node.Annots();
      if (!annots) continue;
      for (let j = annots.size() - 1; j >= 0; j--) {
        const an = look(annots.get(j));
        if (!(an instanceof PDFDict)) continue;
        const sub = name(an.get(N("Subtype")));
        if (BAD_ANNOTS.has(sub)) {
          annots.remove(j);
          continue;
        }
        an.delete(N("AA"));
        const act = look(an.get(N("A")));
        if (act instanceof PDFDict && BAD_ACTIONS.has(name(act.get(N("S"))))) an.delete(N("A"));
        // stampabile e visibile: imposta "Print", toglie Hidden/Invisible/NoView/ToggleNoView
        const f = Number(look(an.get(N("F")))?.asNumber?.() ?? 0);
        an.set(N("F"), PDFNumber.of((f | 4) & ~(1 | 2 | 32 | 256)));
        // ogni annotazione (tranne link e popup) deve avere un aspetto (/AP /N)
        if (sub !== "Link" && sub !== "Popup" && !(look(an.get(N("AP"))) instanceof PDFDict)) {
          const r = look(an.get(N("Rect")))?.asArray?.().map((x) => x.asNumber()) || [0, 0, 0, 0];
          const w = Math.max(1, r[2] - r[0]), h = Math.max(1, r[3] - r[1]);
          const col = look(an.get(N("C")))?.asArray?.().map((x) => x.asNumber()) || [1, 0.82, 0.2];
          const rgb = col.length === 3 ? col.join(" ") + " rg" : "1 0.82 0.2 rg";
          const ap = doc.context.stream(sub === "Text" ? `q ${rgb} 0 0 ${w} ${h} re f 0.3 G 0.5 w 0.25 0.25 ${w - 0.5} ${h - 0.5} re S Q` : "", { Type: "XObject", Subtype: "Form", BBox: [0, 0, w, h] });
          an.set(N("AP"), doc.context.obj({ N: doc.context.register(ap) }));
        }
      }
    }
    // immagini: nessuna interpolazione forzata
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (obj instanceof PDFStream && name(obj.dict.get(N("Subtype"))) === "Image") obj.dict.delete(N("Interpolate"));
    }

    // 4. profilo colore (OutputIntent)
    const icc = new Uint8Array(await (await fetch(ICC_URL)).arrayBuffer());
    const iccRef = doc.context.register(doc.context.flateStream(icc, { N: 3 }));
    cat.set(N("OutputIntents"), doc.context.obj([
      doc.context.obj({ Type: "OutputIntent", S: "GTS_PDFA1", OutputConditionIdentifier: PDFString.of("sRGB IEC61966-2.1"), Info: PDFString.of("sRGB IEC61966-2.1"), DestOutputProfile: iccRef }),
    ]));

    // 5. metadati coerenti tra Info e XMP
    const now = new Date();
    const created = doc.getCreationDate() || now;
    doc.setTitle(v.title, { showInWindowTitleBar: true });
    if (v.author) doc.setAuthor(v.author);
    doc.setProducer("PDsteF");
    doc.setCreator(doc.getCreator() || "PDsteF");
    doc.setCreationDate(created);
    doc.setModificationDate(now);
    const xmp = buildXmp({ title: v.title, author: v.author, subject: doc.getSubject(), keywords: doc.getKeywords(), producer: "PDsteF", creator: doc.getCreator() || "PDsteF", created, modified: now });
    const md = doc.context.stream(new TextEncoder().encode(xmp), { Type: "Metadata", Subtype: "XML" });
    cat.set(N("Metadata"), doc.context.register(md));
    cat.set(N("MarkInfo"), look(cat.get(N("MarkInfo"))) || doc.context.obj({ Marked: false }));

    // 6. identificatore del file e versione
    const id = PDFHexString.of([...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join(""));
    doc.context.trailerInfo.ID = doc.context.obj([id, id]);
    doc.context.header = L.PDFHeader.forVersion(1, 7);

    // via gli oggetti non più raggiungibili (vecchi contenuti, script, font): non devono restare nel file
    garbageCollect(doc);
    // niente flussi di oggetti compressi per i metadati: pdf-lib li salva come stream normali
    return await doc.save({ useObjectStreams: false, updateFieldAppearances: true });
  } finally {
    if (pdf) closePdf(pdf);
  }
}

/** Conversione senza interfaccia (azioni in serie). v: {title, author, dpi} */
export async function pdfaBytes(bytes, L, v, setProgress) {
  const doc = await L.PDFDocument.load(bytes, { updateMetadata: false });
  return pdfaCore(doc, analyze(doc, L), bytes, L, { dpi: 200, ...v, title: v.title || doc.getTitle() || "Document" }, setProgress);
}

const esc = (s) => String(s ?? "").replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
const iso = (d) => {
  const off = -d.getTimezoneOffset();
  const p = (n) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${off >= 0 ? "+" : "-"}${p(off / 60)}:${p(off % 60)}`;
};

function buildXmp({ title, author, subject, keywords, producer, creator, created, modified }) {
  return `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/">
   <pdfaid:part>2</pdfaid:part>
   <pdfaid:conformance>B</pdfaid:conformance>
  </rdf:Description>
  <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">
   <dc:format>application/pdf</dc:format>
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">${esc(title)}</rdf:li></rdf:Alt></dc:title>${author ? `
   <dc:creator><rdf:Seq><rdf:li>${esc(author)}</rdf:li></rdf:Seq></dc:creator>` : ""}${subject ? `
   <dc:description><rdf:Alt><rdf:li xml:lang="x-default">${esc(subject)}</rdf:li></rdf:Alt></dc:description>` : ""}
  </rdf:Description>
  <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/">
   <xmp:CreatorTool>${esc(creator)}</xmp:CreatorTool>
   <xmp:CreateDate>${iso(created)}</xmp:CreateDate>
   <xmp:ModifyDate>${iso(modified)}</xmp:ModifyDate>
   <xmp:MetadataDate>${iso(modified)}</xmp:MetadataDate>
  </rdf:Description>
  <rdf:Description rdf:about="" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
   <pdf:Producer>${esc(producer)}</pdf:Producer>${keywords ? `
   <pdf:Keywords>${esc(keywords)}</pdf:Keywords>` : ""}
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
${" ".repeat(2000)}
<?xpacket end="w"?>`;
}
