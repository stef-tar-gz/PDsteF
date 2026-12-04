// Conversioni con Office: PDF → Word / Excel / PowerPoint e Word / Excel → PDF.
// Tutto avviene nel browser: i file .docx/.xlsx/.pptx sono archivi ZIP di XML (Office Open XML).
import { pdfjsLib, renderPageToCanvas, canvasToBytes } from "../lib.js";
import { t, modal, toast, progress, parseRanges } from "../ui.js";
import { pickFiles, saveBytes } from "../platform.js";
import { unzip, makeZip, xmlEsc, parseXml, kids, kid, all, attr, rels, EMU_PER_PT } from "../ooxml.js";
import { winAnsiSafe } from "./common.js";

const MIME = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL = (type) => `http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}`;

// =================================================================== analisi del testo di una pagina
/**
 * Righe di testo di una pagina, in coordinate "a schermo" (origine in alto a sinistra, punti).
 * Ogni riga: {y, x, x2, size, items:[{str, x, x2, size, bold, italic, serif, mono}]}
 */
export async function pageLines(page) {
  const vp = page.getViewport({ scale: 1 });
  await page.getOperatorList(); // carica i font: servono nome e stile
  const tc = await page.getTextContent();
  const fontInfo = new Map();
  const info = (id) => {
    if (fontInfo.has(id)) return fontInfo.get(id);
    let f = null;
    try {
      if (page.commonObjs.has(id)) f = page.commonObjs.get(id);
    } catch {}
    const name = (f?.name || "").replace(/^[A-Z]{6}\+/, "");
    const fam = tc.styles[id]?.fontFamily || "";
    const r = {
      bold: !!(f?.bold || f?.black) || /bold|black|heavy|semibold|demi/i.test(name),
      italic: !!f?.italic || /italic|oblique/i.test(name),
      serif: fam === "serif" || /times|georgia|garamond|cambria|serif|roman|book/i.test(name),
      mono: fam === "monospace" || /courier|mono|consolas/i.test(name),
    };
    fontInfo.set(id, r);
    return r;
  };
  const items = [];
  for (const it of tc.items) {
    if (!it.str || !it.str.trim()) continue;
    const m = pdfjsLib.Util.transform(vp.transform, it.transform);
    const size = Math.hypot(m[2], m[3]) || Math.hypot(m[0], m[1]);
    if (size < 1) continue;
    const scaleX = Math.hypot(m[0], m[1]) / (Math.hypot(it.transform[0], it.transform[1]) || 1);
    const w = (it.width || 0) * (scaleX || 1);
    items.push({ str: it.str, x: m[4], x2: m[4] + w, y: m[5], size, ox: it.transform[4], oy: it.transform[5], ...info(it.fontName) });
  }
  items.sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const it of items) {
    const line = lines.find((l) => Math.abs(l.y - it.y) < Math.max(2, Math.min(l.size, it.size) * 0.45));
    if (line) {
      line.items.push(it);
      line.size = Math.max(line.size, it.size);
    } else lines.push({ y: it.y, size: it.size, items: [it] });
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    l.x = l.items[0].x;
    l.x2 = Math.max(...l.items.map((i) => i.x2));
  }
  lines.sort((a, b) => a.y - b.y);
  return { lines, width: vp.width, height: vp.height };
}

/** Testo di una riga, con gli spazi dove ci sono distanze tra i pezzi. */
export function joinItems(items) {
  let s = "";
  let prev = null;
  for (const it of items) {
    if (prev && !/\s$/.test(s) && !/^\s/.test(it.str) && it.x - prev.x2 > it.size * 0.2) s += " ";
    s += it.str;
    prev = it;
  }
  return s;
}

const median = (arr) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

// =================================================================== PDF → Word
async function pdfToDocx(app, idx, pr) {
  const pages = [];
  const sizes = [];
  for (const [k, i] of idx.entries()) {
    pr.set((k / idx.length) * 0.8, t("Page {n}", { n: i + 1 }));
    const page = await app.pdfDoc.getPage(i + 1);
    const pl = await pageLines(page);
    for (const l of pl.lines) for (const it of l.items) for (let c = 0; c < it.str.length; c++) sizes.push(it.size);
    pages.push({ ...pl, n: i + 1 });
  }
  const body = median(sizes) || 11;
  const media = [];
  const parts = [];
  for (const [k, pg] of pages.entries()) {
    if (k) parts.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
    if (!pg.lines.length) {
      // pagina senza testo (scansione): la inserisco come immagine
      pr.set(0.8 + (k / pages.length) * 0.15, t("Page {n}", { n: pg.n }));
      const { canvas } = await renderPageToCanvas(app.pdfDoc, pg.n, 150 / 72, { forPrint: true });
      media.push(await canvasToBytes(canvas, "image/jpeg", 0.85));
      const maxW = 595 - 2 * 56.7;
      const sc = Math.min(1, maxW / pg.width, (842 - 2 * 56.7) / pg.height);
      parts.push(`<w:p><w:r>${drawingXml(media.length, pg.width * sc, pg.height * sc)}</w:r></w:p>`);
      continue;
    }
    for (const para of paragraphs(pg, body)) parts.push(paraXml(para, body));
  }
  const w = Math.round((pages[0]?.width || 595) * 20);
  const h = Math.round((pages[0]?.height || 842) * 20);
  const sect = `<w:sectPr><w:pgSz w:w="${w}" w:h="${h}"${w > h ? ' w:orient="landscape"' : ""}/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr>`;
  const doc = `${XML_HEAD}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${NS_R}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${parts.join("")}${sect}</w:body></w:document>`;
  const files = {
    "[Content_Types].xml": `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
    "_rels/.rels": `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL("officeDocument")}" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    "word/_rels/document.xml.rels": `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL("styles")}" Target="styles.xml"/>${media.map((_, i) => `<Relationship Id="rId${i + 2}" Type="${REL("image")}" Target="media/image${i + 1}.jpeg"/>`).join("")}</Relationships>`,
    "word/document.xml": doc,
    "word/styles.xml": docxStyles(body),
    "docProps/core.xml": coreXml(app),
  };
  media.forEach((m, i) => (files[`word/media/image${i + 1}.jpeg`] = m));
  return makeZip(files);
}

/** Raggruppa le righe di una pagina in paragrafi. */
function paragraphs(pg, body) {
  const out = [];
  let cur = null;
  const isBullet = (s) => /^\s*([•●▪◦○■□\-–—*]|\d{1,3}[.)]|[a-z][.)])\s/.test(s);
  for (const line of pg.lines) {
    const text = joinItems(line.items);
    const level = line.size >= body * 1.6 ? 1 : line.size >= body * 1.22 ? 2 : 0;
    const center = Math.abs((line.x + line.x2) / 2 - pg.width / 2) < pg.width * 0.04 && line.x > pg.width * 0.18;
    const gap = cur ? line.y - cur.lastY : Infinity;
    const same =
      cur &&
      cur.level === level &&
      !isBullet(text) &&
      gap < Math.max(line.size, cur.size) * 1.75 &&
      Math.abs(line.size - cur.size) < 1 &&
      Math.abs(line.x - cur.x) < body * 3 &&
      cur.center === center;
    if (same) {
      const last = cur.runs[cur.runs.length - 1];
      if (/-$/.test(last.text) && /^\p{Ll}/u.test(text)) last.text = last.text.slice(0, -1);
      else last.text += " ";
      addRuns(cur, line.items);
      cur.lastY = line.y;
    } else {
      cur = { level, center, x: line.x, size: line.size, lastY: line.y, runs: [], spaceBefore: Number.isFinite(gap) && gap > line.size * 2.2 };
      addRuns(cur, line.items);
      out.push(cur);
    }
  }
  return out;
}

function addRuns(para, items) {
  let prev = null;
  for (const it of items) {
    let str = it.str;
    if (prev && !/\s$/.test(prev.str) && !/^\s/.test(str) && it.x - prev.x2 > it.size * 0.2) str = " " + str;
    const last = para.runs[para.runs.length - 1];
    const size = Math.round(it.size * 2) / 2;
    if (last && last.bold === it.bold && last.italic === it.italic && last.size === size && last.serif === it.serif && last.mono === it.mono) last.text += str;
    else para.runs.push({ text: str, bold: it.bold, italic: it.italic, size, serif: it.serif, mono: it.mono });
    prev = it;
  }
}

function paraXml(p, body) {
  const ppr = [];
  if (p.level) ppr.push(`<w:pStyle w:val="Heading${p.level}"/>`);
  if (p.spaceBefore && !p.level) ppr.push('<w:spacing w:before="160"/>');
  if (p.center) ppr.push('<w:jc w:val="center"/>');
  const runs = p.runs
    .map((r) => {
      const rpr = [];
      if (r.mono) rpr.push('<w:rFonts w:ascii="Courier New" w:hAnsi="Courier New" w:cs="Courier New"/>');
      else if (r.serif) rpr.push('<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:cs="Times New Roman"/>');
      if (r.bold && !p.level) rpr.push("<w:b/>");
      if (r.italic) rpr.push("<w:i/>");
      if (!p.level && Math.abs(r.size - body) >= 0.75) rpr.push(`<w:sz w:val="${Math.round(r.size * 2)}"/>`);
      return `<w:r>${rpr.length ? `<w:rPr>${rpr.join("")}</w:rPr>` : ""}<w:t xml:space="preserve">${xmlEsc(r.text)}</w:t></w:r>`;
    })
    .join("");
  return `<w:p>${ppr.length ? `<w:pPr>${ppr.join("")}</w:pPr>` : ""}${runs}</w:p>`;
}

function drawingXml(n, wPt, hPt) {
  const cx = Math.round(wPt * EMU_PER_PT);
  const cy = Math.round(hPt * EMU_PER_PT);
  return `<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${n}" name="${t("Page")} ${n}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${n}" name="image${n}.jpeg"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId${n + 1}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`;
}

function docxStyles(body) {
  const sz = Math.round(body * 2);
  return `${XML_HEAD}<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri" w:eastAsia="Calibri"/><w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/><w:lang w:val="${document.documentElement.lang || "it-IT"}"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="${Math.round(sz * 1.75)}"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="${Math.round(sz * 1.35)}"/></w:rPr></w:style></w:styles>`;
}

function coreXml(app) {
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const title = app.pdfDoc ? app.baseName : "";
  return `${XML_HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${xmlEsc(title)}</dc:title><dc:creator>PDsteF</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`;
}

// =================================================================== PDF → Excel
/** Converte un testo in numero se sembra un numero (accetta 1.234,56 e 1,234.56). */
function asNumber(s) {
  let v = s.trim().replace(/\s/g, "").replace(/^[€$£]|[€$£]$/g, "");
  if (!/^[-+(]?[\d.,']+%?\)?$/.test(v) || !/\d/.test(v)) return null;
  const neg = /^\(.*\)$/.test(v) || v.startsWith("-");
  const pct = v.endsWith("%");
  v = v.replace(/[-+()%']/g, "");
  const lc = v.lastIndexOf(","), ld = v.lastIndexOf(".");
  if (lc >= 0 && ld >= 0) v = lc > ld ? v.replace(/\./g, "").replace(",", ".") : v.replace(/,/g, "");
  else if (lc >= 0) v = /^\d{1,3}(,\d{3})+$/.test(v) && !/^0,/.test(v) ? v.replace(/,/g, "") : v.replace(/,/g, ".");
  else if ((v.match(/\./g) || []).length > 1) v = v.replace(/\./g, "");
  if (!/^\d*\.?\d+$/.test(v)) return null;
  let n = parseFloat(v);
  if (pct) n /= 100;
  return neg ? -n : n;
}

/** Celle di una pagina: righe di segmenti allineati su colonne comuni. */
function pageTable(pg) {
  const rows = pg.lines.map((l) => {
    const segs = [];
    for (const it of l.items) {
      const last = segs[segs.length - 1];
      if (last && it.x - last.x2 < it.size * 0.9) {
        last.items.push(it);
        last.x2 = Math.max(last.x2, it.x2);
      } else segs.push({ x: it.x, x2: it.x2, items: [it] });
    }
    return segs.map((s) => ({ x: s.x, x2: s.x2, text: joinItems(s.items).trim(), bold: s.items.every((i) => i.bold) }));
  });
  // colonne: inizi dei segmenti raggruppati (tolleranza 6 pt), poi ordinati
  const starts = rows.flat().map((s) => s.x).sort((a, b) => a - b);
  const cols = [];
  for (const x of starts) {
    const c = cols[cols.length - 1];
    if (c && x - c.max < 6) {
      c.max = x;
      c.n++;
    } else cols.push({ min: x, max: x, n: 1 });
  }
  const colOf = (x) => {
    let k = 0;
    for (let i = 0; i < cols.length; i++) if (x >= cols[i].min - 3) k = i;
    return k;
  };
  return rows.map((segs) => {
    const cells = [];
    for (const s of segs) {
      const k = colOf(s.x);
      if (cells[k]) cells[k].text += " " + s.text;
      else cells[k] = { ...s };
    }
    return cells;
  });
}

async function pdfToXlsx(app, idx, pr, oneSheet) {
  const sheets = [];
  let all1 = [];
  for (const [k, i] of idx.entries()) {
    pr.set((k / idx.length) * 0.9, t("Page {n}", { n: i + 1 }));
    const pg = await pageLines(await app.pdfDoc.getPage(i + 1));
    const rows = pageTable(pg);
    if (oneSheet) all1 = all1.concat(rows, k < idx.length - 1 ? [[]] : []);
    else sheets.push({ name: t("Page {n}", { n: i + 1 }), rows });
  }
  if (oneSheet) sheets.push({ name: app.baseName, rows: all1 });
  const colName = (n) => {
    let s = "";
    for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    return s;
  };
  const used = new Set();
  const safeName = (s) => {
    let n = s.replace(/[[\]:*?/\\]/g, " ").slice(0, 31).trim() || "Sheet";
    for (let k = 2; used.has(n.toLowerCase()); k++) n = `${n.slice(0, 27)} (${k})`;
    used.add(n.toLowerCase());
    return n;
  };
  const files = {};
  sheets.forEach((sh, si) => {
    const widths = [];
    const rowsXml = sh.rows
      .map((cells, r) => {
        const cx = [];
        (cells || []).forEach((c, ci) => {
          if (!c || !c.text) return;
          widths[ci] = Math.max(widths[ci] || 8, Math.min(60, c.text.length + 2));
          const ref = colName(ci) + (r + 1);
          const n = asNumber(c.text);
          const st = c.bold ? ' s="1"' : "";
          // stile numerico: 2 = percentuale, 3 = migliaia con decimali, 4 = migliaia interi
          const ns = /%\s*\)?$/.test(c.text) ? 2 : n % 1 ? 3 : Math.abs(n) >= 1000 ? 4 : 0;
          if (n != null) cx.push(`<c r="${ref}"${ns ? ` s="${ns}"` : st}><v>${n}</v></c>`);
          else cx.push(`<c r="${ref}" t="inlineStr"${st}><is><t xml:space="preserve">${xmlEsc(c.text)}</t></is></c>`);
        });
        return cx.length ? `<row r="${r + 1}">${cx.join("")}</row>` : "";
      })
      .join("");
    const colsXml = widths.length ? `<cols>${widths.map((w, i) => (w ? `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>` : "")).join("")}</cols>` : "";
    files[`xl/worksheets/sheet${si + 1}.xml`] = `${XML_HEAD}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${NS_R}">${colsXml}<sheetData>${rowsXml}</sheetData></worksheet>`;
    sh.safe = safeName(sh.name);
  });
  files["[Content_Types].xml"] = `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`;
  files["_rels/.rels"] = `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL("officeDocument")}" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`;
  files["xl/workbook.xml"] = `${XML_HEAD}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${NS_R}"><sheets>${sheets.map((s, i) => `<sheet name="${xmlEsc(s.safe)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`;
  files["xl/_rels/workbook.xml.rels"] = `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL("worksheet")}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="${REL("styles")}" Target="styles.xml"/></Relationships>`;
  files["xl/styles.xml"] = `${XML_HEAD}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  files["docProps/core.xml"] = coreXml(app);
  return makeZip(files);
}

// =================================================================== PDF → PowerPoint
async function pdfToPptx(app, idx, pr, dpi) {
  const first = (await app.pdfDoc.getPage(idx[0] + 1)).getViewport({ scale: 1 });
  const cx = Math.round(first.width * EMU_PER_PT);
  const cy = Math.round(first.height * EMU_PER_PT);
  const files = {};
  const slides = [];
  for (const [k, i] of idx.entries()) {
    pr.set((k / idx.length) * 0.9, t("Page {n}", { n: i + 1 }));
    const { canvas } = await renderPageToCanvas(app.pdfDoc, i + 1, dpi / 72, { forPrint: true });
    const n = k + 1;
    files[`ppt/media/image${n}.jpeg`] = await canvasToBytes(canvas, "image/jpeg", 0.9);
    // immagine centrata nella diapositiva, con le proporzioni della pagina
    const ar = canvas.width / canvas.height;
    let w = cx, h = Math.round(cx / ar);
    if (h > cy) (h = cy), (w = Math.round(cy * ar));
    const text = joinPageText(await pageLines(await app.pdfDoc.getPage(i + 1)));
    files[`ppt/slides/slide${n}.xml`] = `${XML_HEAD}<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${NS_R}" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/><p:pic><p:nvPicPr><p:cNvPr id="2" name="${xmlEsc(t("Page {n}", { n: i + 1 }))}" descr="${xmlEsc(text.slice(0, 1500))}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${Math.round((cx - w) / 2)}" y="${Math.round((cy - h) / 2)}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
    files[`ppt/slides/_rels/slide${n}.xml.rels`] = `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL("slideLayout")}" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="${REL("image")}" Target="../media/image${n}.jpeg"/></Relationships>`;
    slides.push(n);
  }
  const ns = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="' + NS_R + '" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
  const emptyTree = '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>';
  Object.assign(files, {
    "[Content_Types].xml": `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>${slides.map((n) => `<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join("")}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
    "_rels/.rels": `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL("officeDocument")}" Target="ppt/presentation.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    "ppt/presentation.xml": `${XML_HEAD}<p:presentation ${ns} saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slides.map((n) => `<p:sldId id="${255 + n}" r:id="rId${n + 2}"/>`).join("")}</p:sldIdLst><p:sldSz cx="${cx}" cy="${cy}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    "ppt/_rels/presentation.xml.rels": `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL("slideMaster")}" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="${REL("theme")}" Target="theme/theme1.xml"/>${slides.map((n) => `<Relationship Id="rId${n + 2}" Type="${REL("slide")}" Target="slides/slide${n}.xml"/>`).join("")}</Relationships>`,
    "ppt/slideMasters/slideMaster1.xml": `${XML_HEAD}<p:sldMaster ${ns}>${emptyTree.replace("<p:cSld>", '<p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>')}<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL("slideLayout")}" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="${REL("theme")}" Target="../theme/theme1.xml"/></Relationships>`,
    "ppt/slideLayouts/slideLayout1.xml": `${XML_HEAD}<p:sldLayout ${ns} type="blank" preserve="1">${emptyTree.replace("<p:cSld>", '<p:cSld name="Blank">')}<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels": `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL("slideMaster")}" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
    "ppt/theme/theme1.xml": themeXml(),
    "docProps/core.xml": coreXml(app),
  });
  return makeZip(files);
}

const joinPageText = (pg) => pg.lines.map((l) => joinItems(l.items)).join("\n");

function themeXml() {
  const clr = (n, v) => `<a:${n}><a:srgbClr val="${v}"/></a:${n}>`;
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const ln = (w) => `<a:ln w="${w}"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>`;
  return `${XML_HEAD}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="PDsteF"><a:themeElements><a:clrScheme name="PDsteF"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>${clr("dk2", "1F2937")}${clr("lt2", "F3F4F6")}${clr("accent1", "C8312B")}${clr("accent2", "2563EB")}${clr("accent3", "16A34A")}${clr("accent4", "D97706")}${clr("accent5", "7C3AED")}${clr("accent6", "0891B2")}${clr("hlink", "2563EB")}${clr("folHlink", "7C3AED")}</a:clrScheme><a:fontScheme name="PDsteF"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="PDsteF"><a:fillStyleLst>${fill}${fill}${fill}</a:fillStyleLst><a:lnStyleLst>${ln(6350)}${ln(12700)}${ln(19050)}</a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst>${fill}${fill}${fill}</a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`;
}

// =================================================================== finestra "Esporta in Office"
export async function exportOffice(app, format) {
  app.requireDoc();
  const LABEL = { docx: "Export to Word", xlsx: "Export to Excel", pptx: "Export to PowerPoint" };
  const INTRO = {
    docx: "Text, headings, bold and italics become an editable Word document. Scanned pages are inserted as images. Complex layouts (columns, text boxes) are simplified.",
    xlsx: "Text aligned in columns becomes spreadsheet cells; numbers are recognized as numbers.",
    pptx: "Every page becomes a slide with the page as an image (the text is kept as the image description).",
  };
  const fields = [{ name: "pages", label: "Pages", value: "all" }];
  if (format === "xlsx") fields.push({ name: "oneSheet", label: "All pages in a single sheet", type: "checkbox", value: false });
  if (format === "pptx") fields.push({ name: "dpi", label: "Image quality", type: "select", options: [["110", t("Normal")], ["160", t("High")], ["220", t("Very high")]], value: "160" });
  const v = await modal({ title: LABEL[format], intro: INTRO[format], fields, okText: "Export" });
  if (!v) return;
  await app.commitEditors();
  const idx = parseRanges(v.pages, app.numPages);
  if (!idx.length) throw new Error(t("No pages selected."));
  const pr = progress(LABEL[format]);
  let out;
  try {
    if (format === "docx") out = await pdfToDocx(app, idx, pr);
    else if (format === "xlsx") out = await pdfToXlsx(app, idx, pr, v.oneSheet);
    else out = await pdfToPptx(app, idx, pr, +v.dpi);
  } finally {
    pr.close();
  }
  await saveBytes(out, `${app.baseName}.${format}`, { mime: MIME[format] });
  toast(t("Exported."), "success");
}

// =================================================================== Word / Excel → PDF
export async function officeToPdf(app, entries = null) {
  const files = entries || (await pickFiles({ accept: ".docx,.xlsx," + MIME.docx + "," + MIME.xlsx }));
  if (!files.length) return;
  const f = files[0];
  const pr = progress("Converting to PDF");
  let bytes;
  try {
    const zip = await unzip(f.bytes);
    const L = app.PDFLib;
    if (zip.has("word/document.xml")) bytes = await docxToPdf(zip, L, (x) => pr.set(x));
    else if (zip.has("xl/workbook.xml")) bytes = await xlsxToPdf(zip, L, (x) => pr.set(x));
    else throw new Error(t("Only Word (.docx) and Excel (.xlsx) files can be converted."));
  } finally {
    pr.close();
  }
  await app.openDocument({ name: f.name.replace(/\.(docx|xlsx)$/i, "") + ".pdf", bytes });
  app.markDirty(true);
  toast(t("Converted. Fonts are replaced by standard fonts: check the layout before sharing."), "info", 6000);
}

/** Famiglie di font standard incorporabili senza file esterni. */
async function fontSet(doc, L) {
  const S = L.StandardFonts;
  const cache = new Map();
  const map = {
    sans: [S.Helvetica, S.HelveticaBold, S.HelveticaOblique, S.HelveticaBoldOblique],
    serif: [S.TimesRoman, S.TimesRomanBold, S.TimesRomanItalic, S.TimesRomanBoldItalic],
    mono: [S.Courier, S.CourierBold, S.CourierOblique, S.CourierBoldOblique],
  };
  return async (family = "sans", bold = false, italic = false) => {
    const key = map[family][(bold ? 1 : 0) + (italic ? 2 : 0)];
    if (!cache.has(key)) cache.set(key, await doc.embedFont(key));
    return cache.get(key);
  };
}

const familyOf = (name) => (!name ? null : /courier|consolas|mono|lucida console/i.test(name) ? "mono" : /times|georgia|cambria|garamond|book|serif|palatino|constantia/i.test(name) && !/sans/i.test(name) ? "serif" : "sans");
const hexColor = (L, hex) => (hex && /^[0-9a-f]{6}$/i.test(hex) ? L.rgb(parseInt(hex.slice(0, 2), 16) / 255, parseInt(hex.slice(2, 4), 16) / 255, parseInt(hex.slice(4, 6), 16) / 255) : L.rgb(0, 0, 0));

// ------------------------------------------------------------------- Word → PDF
async function docxToPdf(zip, L, onProgress) {
  const docXml = parseXml(zip.get("word/document.xml"));
  const rel = rels(zip, "word/document.xml");
  const body = all(docXml, "body")[0];
  // stili: proprietà di paragrafo e carattere, con ereditarietà (basedOn)
  const styles = new Map();
  let defRun = { size: 11, family: "sans" };
  let defPara = { after: 8, before: 0, line: 1.15 };
  if (zip.has("word/styles.xml")) {
    const sx = parseXml(zip.get("word/styles.xml"));
    const rd = all(all(sx, "rPrDefault")[0], "rPr")[0];
    if (rd) defRun = { ...defRun, ...runProps(rd) };
    const pd = all(all(sx, "pPrDefault")[0], "pPr")[0];
    if (pd) defPara = { ...defPara, ...paraProps(pd) };
    const raw = new Map();
    for (const s of all(sx, "style")) {
      const id = attr(s, "styleId");
      const nm = (attr(kid(s, "name"), "val") || "").toLowerCase();
      raw.set(id, { basedOn: attr(kid(s, "basedOn"), "val"), name: nm, run: kid(s, "rPr") ? runProps(kid(s, "rPr")) : {}, para: kid(s, "pPr") ? paraProps(kid(s, "pPr")) : {}, isDefault: attr(s, "default") === "1" && attr(s, "type") === "paragraph" });
    }
    const resolve = (id, depth = 0) => {
      const s = raw.get(id);
      if (!s || depth > 10) return { run: {}, para: {} };
      const base = s.basedOn ? resolve(s.basedOn, depth + 1) : { run: {}, para: {} };
      return { run: { ...base.run, ...s.run }, para: { ...base.para, ...s.para }, name: s.name };
    };
    for (const id of raw.keys()) styles.set(id, resolve(id));
    const def = [...raw.entries()].find(([, s]) => s.isDefault);
    if (def) styles.set("__default", styles.get(def[0]));
  }
  // elenchi puntati/numerati
  const numbering = new Map();
  if (zip.has("word/numbering.xml")) {
    const nx = parseXml(zip.get("word/numbering.xml"));
    const abs = new Map();
    for (const a of all(nx, "abstractNum")) abs.set(attr(a, "abstractNumId"), kids(a, "lvl").map((l) => ({ fmt: attr(kid(l, "numFmt"), "val") || "bullet", text: attr(kid(l, "lvlText"), "val") || "•", start: +(attr(kid(l, "start"), "val") || 1) })));
    for (const n of kids(nx.documentElement, "num")) numbering.set(attr(n, "numId"), abs.get(attr(kid(n, "abstractNumId"), "val")) || []);
  }
  const counters = new Map();

  // pagina
  const sect = kid(body, "sectPr");
  const pgSz = kid(sect, "pgSz");
  const pgMar = kid(sect, "pgMar");
  const PW = +(attr(pgSz, "w") || 11906) / 20, PH = +(attr(pgSz, "h") || 16838) / 20;
  const M = { top: +(attr(pgMar, "top") || 1440) / 20, bottom: +(attr(pgMar, "bottom") || 1440) / 20, left: +(attr(pgMar, "left") || 1440) / 20, right: +(attr(pgMar, "right") || 1440) / 20 };

  const doc = await L.PDFDocument.create();
  const font = await fontSet(doc, L);
  const images = new Map();
  let page = null, y = 0;
  const newPage = () => {
    page = doc.addPage([PW, PH]);
    y = PH - M.top;
  };
  newPage();

  /** Paragrafo → frammenti (parole) con stile. */
  const collectRuns = async (p, baseRun) => {
    const frags = [];
    const walk = async (node) => {
      for (const c of node.children) {
        const ln = c.localName;
        if (ln === "r") {
          const rs = kid(c, "rPr");
          const sid = rs ? attr(kid(rs, "rStyle"), "val") : null;
          const st = { ...baseRun, ...(sid && styles.get(sid)?.run), ...(rs ? runProps(rs) : {}) };
          for (const x of c.children) {
            if (x.localName === "t") frags.push({ text: x.textContent, st });
            else if (x.localName === "tab") frags.push({ text: "\t", st });
            else if (x.localName === "br") frags.push(attr(x, "type") === "page" ? { pageBreak: true } : { text: "\n", st });
            else if (x.localName === "drawing") {
              const blip = all(x, "blip")[0];
              const ext = all(x, "extent")[0];
              const target = rel.get(attr(blip, "embed"));
              if (target && zip.has(target) && /\.(png|jpe?g)$/i.test(target)) {
                if (!images.has(target)) images.set(target, /\.png$/i.test(target) ? await doc.embedPng(zip.get(target)) : await doc.embedJpg(zip.get(target)));
                frags.push({ image: images.get(target), w: +attr(ext, "cx") / EMU_PER_PT, h: +attr(ext, "cy") / EMU_PER_PT });
              }
            }
          }
        } else if (["hyperlink", "ins", "smartTag", "fldSimple", "sdt", "sdtContent", "customXml"].includes(ln)) await walk(c);
      }
    };
    await walk(p);
    return frags;
  };

  /** Divide i frammenti in righe di larghezza massima maxW. */
  const layout = async (frags, maxW, firstIndent) => {
    const lines = [];
    let line = { items: [], w: 0, h: 0, asc: 0 };
    const push = () => {
      lines.push(line);
      line = { items: [], w: 0, h: 0, asc: 0 };
    };
    const limit = () => maxW - (lines.length ? 0 : firstIndent);
    for (const fr of frags) {
      if (fr.pageBreak) {
        push();
        line.pageBreak = true;
        continue;
      }
      if (fr.image) {
        let { w, h } = fr;
        if (w > maxW) (h *= maxW / w), (w = maxW);
        if (line.w + w > limit() && line.items.length) push();
        line.items.push({ image: fr.image, w, h });
        line.w += w;
        line.h = Math.max(line.h, h);
        line.asc = Math.max(line.asc, h);
        continue;
      }
      const f = await font(fr.st.family || "sans", fr.st.bold, fr.st.italic);
      const size = fr.st.size || 11;
      const text = fr.st.caps ? fr.text.toUpperCase() : fr.text;
      for (const tok of text.split(/(\s+)/)) {
        if (!tok) continue;
        if (tok.includes("\n")) {
          push();
          continue;
        }
        const s = tok === "\t" || /\t/.test(tok) ? "    " : winAnsiSafe(f, tok);
        const w = f.widthOfTextAtSize(s, size);
        const space = /^\s+$/.test(s);
        if (!space && line.w + w > limit() && line.items.length) {
          // tolgo gli spazi finali e vado a capo
          while (line.items.length && line.items[line.items.length - 1].space) line.w -= line.items.pop().w;
          push();
        }
        if (space && !line.items.length && lines.length) continue;
        line.items.push({ text: s, font: f, size, color: fr.st.color, underline: fr.st.underline, strike: fr.st.strike, w, space });
        line.w += w;
        line.h = Math.max(line.h, size);
        line.asc = Math.max(line.asc, size * 0.8);
      }
    }
    if (line.items.length || !lines.length) push();
    for (const l of lines) if (!l.h) (l.h = frags.find((f) => f.st)?.st.size || 11), (l.asc = l.h * 0.8);
    return lines;
  };

  /** Disegna le righe di un paragrafo a partire da (x0, y) su una pagina; restituisce la nuova y. */
  const drawLines = (pg, lines, x0, yy, maxW, pp, firstIndent, prefix) => {
    lines.forEach((l, li) => {
      const lh = l.h * (pp.line || 1.15);
      const indent = li === 0 ? firstIndent : 0;
      const last = li === lines.length - 1;
      const free = maxW - indent - l.w;
      let x = x0 + indent;
      let extra = 0;
      if (pp.jc === "center") x += free / 2;
      else if (pp.jc === "right" || pp.jc === "end") x += free;
      else if (pp.jc === "both" && !last) {
        const gaps = l.items.filter((i) => i.space).length;
        extra = gaps ? free / gaps : 0;
      }
      const base = yy - l.asc - (lh - l.h) / 2;
      if (li === 0 && prefix) pg.drawText(prefix.text, { x: x0 + indent - prefix.w - 4, y: base, size: prefix.size, font: prefix.font, color: prefix.color });
      for (const it of l.items) {
        if (it.image) pg.drawImage(it.image, { x, y: base, width: it.w, height: it.h });
        else if (!it.space) {
          pg.drawText(it.text, { x, y: base, size: it.size, font: it.font, color: hexColor(L, it.color) });
          if (it.underline) pg.drawLine({ start: { x, y: base - it.size * 0.12 }, end: { x: x + it.w, y: base - it.size * 0.12 }, thickness: it.size / 18, color: hexColor(L, it.color) });
          if (it.strike) pg.drawLine({ start: { x, y: base + it.size * 0.28 }, end: { x: x + it.w, y: base + it.size * 0.28 }, thickness: it.size / 18, color: hexColor(L, it.color) });
        }
        x += it.w + (it.space ? extra : 0);
      }
      yy -= lh;
    });
    return yy;
  };

  /** Proprietà effettive di un paragrafo. */
  const effective = (p) => {
    const ppr = kid(p, "pPr");
    const sid = attr(kid(ppr, "pStyle"), "val");
    const st = (sid && styles.get(sid)) || styles.get("__default") || { run: {}, para: {} };
    const heading = /^heading (\d)|^title$/.exec(st.name || "");
    const run = { ...defRun, ...st.run };
    if (heading && !st.run.size) run.size = [26, 18, 15, 13, 12, 11][+heading[1] - 1 || 0] || 14;
    if (heading && st.run.bold == null) run.bold = true;
    const para = { ...defPara, ...st.para, ...(ppr ? paraProps(ppr) : {}) };
    return { run, para, ppr };
  };

  const listPrefix = async (pp, run) => {
    const numId = pp.numId, ilvl = pp.ilvl || 0;
    if (!numId || numId === "0") return null;
    const lvl = numbering.get(numId)?.[ilvl];
    if (!lvl || lvl.fmt === "none") return null;
    const key = numId;
    const arr = counters.get(key) || [];
    arr[ilvl] = (arr[ilvl] ?? (lvl.start - 1)) + 1;
    arr.length = ilvl + 1;
    counters.set(key, arr);
    let text;
    if (lvl.fmt === "bullet") text = /[\uF000-\uF0FF]/.test(lvl.text) || !lvl.text.trim() ? "•" : lvl.text;
    else
      text = lvl.text.replace(/%(\d)/g, (_, d) => {
        const v = arr[+d - 1] ?? 1;
        const f = numbering.get(numId)?.[+d - 1]?.fmt || "decimal";
        return f === "lowerLetter" ? String.fromCharCode(96 + ((v - 1) % 26) + 1) : f === "upperLetter" ? String.fromCharCode(64 + ((v - 1) % 26) + 1) : f === "lowerRoman" ? roman(v).toLowerCase() : f === "upperRoman" ? roman(v) : String(v);
      });
    const f = await font(lvl.fmt === "bullet" ? "sans" : run.family || "sans", false, false);
    text = winAnsiSafe(f, text);
    if (text === "?") text = "-";
    return { text, font: f, size: run.size, w: f.widthOfTextAtSize(text, run.size), color: hexColor(L, run.color), indent: (ilvl + 1) * 18 };
  };

  const contentW = PW - M.left - M.right;
  const blocks = kids(body).filter((b) => b.localName === "p" || b.localName === "tbl" || b.localName === "sdt");
  const flat = [];
  for (const b of blocks) if (b.localName === "sdt") flat.push(...kids(kid(b, "sdtContent")).filter((x) => x.localName === "p" || x.localName === "tbl"));
    else flat.push(b);

  for (const [bi, b] of flat.entries()) {
    onProgress(bi / flat.length);
    if (b.localName === "p") {
      const { run, para } = effective(b);
      if (para.pageBreakBefore && y < PH - M.top) newPage();
      const prefix = await listPrefix(para, run);
      const left = para.left ?? (prefix ? prefix.indent + 18 : 0);
      const firstIndent = para.firstLine || 0;
      const frags = await collectRuns(b, run);
      const lines = await layout(frags, contentW - left - (para.right || 0), firstIndent);
      y -= para.before || 0;
      // a capo pagina riga per riga
      let start = 0;
      for (let i = 0; i <= lines.length; i++) {
        const needBreak = i < lines.length && (lines[i].pageBreak || y - lines.slice(start, i + 1).reduce((s, l) => s + l.h * (para.line || 1.15), 0) < M.bottom);
        if (i === lines.length || needBreak) {
          y = drawLines(page, lines.slice(start, i), M.left + left, y, contentW - left - (para.right || 0), para, start === 0 ? firstIndent : 0, start === 0 ? prefix : null);
          if (needBreak) {
            newPage();
            start = i;
          }
        }
      }
      y -= para.after ?? 8;
    } else {
      y = await drawTable(b);
    }
  }

  async function drawTable(tbl) {
    const grid = kids(kid(tbl, "tblGrid"), "gridCol").map((g) => +attr(g, "w") / 20 || 0);
    const rows = kids(tbl, "tr");
    const ncol = Math.max(grid.length, ...rows.map((r) => kids(r, "tc").reduce((s, c) => s + +(attr(kid(kid(c, "tcPr"), "gridSpan"), "val") || 1), 0)));
    let widths = grid.length === ncol && grid.every((w) => w > 0) ? grid : Array(ncol).fill(contentW / ncol);
    const total = widths.reduce((a, b) => a + b, 0);
    if (total > contentW) widths = widths.map((w) => (w * contentW) / total);
    const borders = !!all(kid(tbl, "tblPr"), "tblBorders")[0] || !!all(tbl, "tcBorders")[0] || !!attr(kid(kid(tbl, "tblPr"), "tblStyle"), "val");
    const pad = 4;
    y -= 2;
    for (const tr of rows) {
      // impagino ogni cella
      const cells = [];
      let col = 0;
      for (const tc of kids(tr, "tc")) {
        const span = +(attr(kid(kid(tc, "tcPr"), "gridSpan"), "val") || 1);
        const w = widths.slice(col, col + span).reduce((a, b) => a + b, 0);
        const shd = attr(kid(kid(tc, "tcPr"), "shd"), "fill");
        const paras = [];
        let h = 0;
        for (const p of kids(tc, "p")) {
          const { run, para } = effective(p);
          const lines = await layout(await collectRuns(p, run), w - pad * 2, 0);
          const ph = lines.reduce((s, l) => s + l.h * (para.line || 1.15), 0);
          paras.push({ lines, para: { ...para, after: Math.min(para.after ?? 0, 4) }, h: ph });
          h += ph + Math.min(para.after ?? 0, 4);
        }
        cells.push({ x: widths.slice(0, col).reduce((a, b) => a + b, 0), w, paras, h, shd });
        col += span;
      }
      const rh = Math.max(14, ...cells.map((c) => c.h + pad * 2));
      if (y - rh < M.bottom && y < PH - M.top - 1) newPage();
      for (const c of cells) {
        const x = M.left + c.x;
        if (c.shd && /^[0-9a-f]{6}$/i.test(c.shd)) page.drawRectangle({ x, y: y - rh, width: c.w, height: rh, color: hexColor(L, c.shd) });
        if (borders) page.drawRectangle({ x, y: y - rh, width: c.w, height: rh, borderColor: L.rgb(0.55, 0.55, 0.55), borderWidth: 0.5 });
        let yy = y - pad;
        for (const p of c.paras) yy = drawLines(page, p.lines, x + pad, yy, c.w - pad * 2, p.para, 0, null) - p.para.after;
      }
      y -= rh;
    }
    return y - 6;
  }

  doc.setProducer("PDsteF");
  const core = zip.get("docProps/core.xml");
  if (core) {
    const cx = parseXml(core);
    const title = all(cx, "title")[0]?.textContent;
    const creator = all(cx, "creator")[0]?.textContent;
    if (title) doc.setTitle(title);
    if (creator) doc.setAuthor(creator);
  }
  return doc.save({ useObjectStreams: true });
}

function runProps(r) {
  const o = {};
  const on = (n) => {
    const e = kid(r, n);
    if (!e) return undefined;
    const v = attr(e, "val");
    return !(v === "0" || v === "false" || v === "none");
  };
  const b = on("b"), i = on("i"), caps = on("caps"), strike = on("strike");
  if (b !== undefined) o.bold = b;
  if (i !== undefined) o.italic = i;
  if (caps !== undefined) o.caps = caps;
  if (strike !== undefined) o.strike = strike;
  const u = kid(r, "u");
  if (u) o.underline = attr(u, "val") !== "none";
  const sz = attr(kid(r, "sz"), "val");
  if (sz) o.size = +sz / 2;
  const c = attr(kid(r, "color"), "val");
  if (c && c !== "auto") o.color = c;
  const fam = familyOf(attr(kid(r, "rFonts"), "ascii") || attr(kid(r, "rFonts"), "hAnsi"));
  if (fam) o.family = fam;
  return o;
}

function paraProps(p) {
  const o = {};
  const jc = attr(kid(p, "jc"), "val");
  if (jc) o.jc = jc === "start" ? "left" : jc === "distribute" ? "both" : jc;
  const sp = kid(p, "spacing");
  if (sp) {
    if (attr(sp, "before") != null) o.before = +attr(sp, "before") / 20;
    if (attr(sp, "after") != null) o.after = +attr(sp, "after") / 20;
    const line = attr(sp, "line");
    if (line && (attr(sp, "lineRule") || "auto") === "auto") o.line = Math.max(0.8, (+line / 240) * 1.15);
  }
  const ind = kid(p, "ind");
  if (ind) {
    const l = attr(ind, "left") ?? attr(ind, "start");
    if (l != null) o.left = +l / 20;
    const r = attr(ind, "right") ?? attr(ind, "end");
    if (r != null) o.right = +r / 20;
    if (attr(ind, "firstLine") != null) o.firstLine = +attr(ind, "firstLine") / 20;
    if (attr(ind, "hanging") != null) o.firstLine = -attr(ind, "hanging") / 20;
  }
  const num = kid(p, "numPr");
  if (num) {
    o.numId = attr(kid(num, "numId"), "val");
    o.ilvl = +(attr(kid(num, "ilvl"), "val") || 0);
  }
  if (kid(p, "pageBreakBefore") && attr(kid(p, "pageBreakBefore"), "val") !== "0") o.pageBreakBefore = true;
  return o;
}

function roman(n) {
  const m = [[1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"], [50, "L"], [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"]];
  let s = "";
  for (const [v, r] of m) while (n >= v) (s += r), (n -= v);
  return s;
}

// ------------------------------------------------------------------- Excel → PDF
async function xlsxToPdf(zip, L, onProgress) {
  const wb = parseXml(zip.get("xl/workbook.xml"));
  const wbRels = rels(zip, "xl/workbook.xml");
  const shared = zip.has("xl/sharedStrings.xml") ? all(parseXml(zip.get("xl/sharedStrings.xml")), "si").map((si) => all(si, "t").filter((tn) => tn.parentNode.localName !== "rPh").map((tn) => tn.textContent).join("")) : [];
  // stili: formato numerico e grassetto per indice di stile
  const xfs = [];
  const date1904 = attr(all(wb, "workbookPr")[0], "date1904") === "1";
  if (zip.has("xl/styles.xml")) {
    const sx = parseXml(zip.get("xl/styles.xml"));
    const fmts = new Map(all(sx, "numFmt").map((n) => [+attr(n, "numFmtId"), attr(n, "formatCode") || ""]));
    const fonts = kids(all(sx, "fonts")[0], "font").map((f) => !!kid(f, "b") && attr(kid(f, "b"), "val") !== "0");
    for (const xf of kids(all(sx, "cellXfs")[0], "xf")) {
      const id = +(attr(xf, "numFmtId") || 0);
      const code = fmts.get(id) || "";
      const isDate = (id >= 14 && id <= 22) || (id >= 45 && id <= 47) || /(^|[^"\\])[dmyhs]{1,4}/i.test(code.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, ""));
      const pct = id === 9 || id === 10 || /%/.test(code);
      const dec = (/0\.(0+)/.exec(code) || [])[1]?.length ?? (id === 2 || id === 4 || id === 10 ? 2 : null);
      const thousands = id === 3 || id === 4 || /#,##/.test(code);
      xfs.push({ isDate, pct, dec, thousands, timeOnly: id >= 18 && id <= 21, bold: fonts[+(attr(xf, "fontId") || 0)] || false, align: attr(kid(xf, "alignment"), "horizontal") });
    }
  }
  const fmtNum = (v, xf) => {
    if (!xf) return String(+v.toPrecision(12));
    if (xf.isDate) {
      const d = new Date(Date.UTC(date1904 ? 1904 : 1899, date1904 ? 0 : 11, date1904 ? 1 : 30) + Math.round(v * 86400000));
      const pad = (n) => String(n).padStart(2, "0");
      const date = `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
      const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
      return xf.timeOnly ? time : v % 1 ? `${date} ${time}` : date;
    }
    const n = xf.pct ? v * 100 : v;
    const s = n.toLocaleString(document.documentElement.lang || "it-IT", { minimumFractionDigits: xf.dec ?? 0, maximumFractionDigits: xf.dec ?? 10, useGrouping: xf.thousands });
    return xf.pct ? s + "%" : s;
  };

  const doc = await L.PDFDocument.create();
  const reg = await doc.embedFont(L.StandardFonts.Helvetica);
  const bold = await doc.embedFont(L.StandardFonts.HelveticaBold);
  const sheets = all(wb, "sheet").filter((s) => attr(s, "state") !== "hidden");
  const colIdx = (ref) => {
    const m = /^([A-Z]+)(\d+)$/.exec(ref);
    let c = 0;
    for (const ch of m[1]) c = c * 26 + ch.charCodeAt(0) - 64;
    return [c - 1, +m[2] - 1];
  };
  for (const [si, s] of sheets.entries()) {
    onProgress(si / sheets.length);
    const path = wbRels.get(attr(s, "id"));
    if (!path || !zip.has(path)) continue;
    const ws = parseXml(zip.get(path));
    const cells = new Map();
    let maxR = -1, maxC = -1, overflowC = -1;
    for (const c of all(ws, "c")) {
      const ref = c.getAttribute("r");
      if (!ref) continue;
      const [ci, ri] = colIdx(ref);
      const tp = c.getAttribute("t");
      const v = kid(c, "v")?.textContent;
      const xf = xfs[+(c.getAttribute("s") || 0)];
      let text = "";
      let num = false;
      if (tp === "s") text = shared[+v] ?? "";
      else if (tp === "inlineStr") text = all(c, "t").map((x) => x.textContent).join("");
      else if (tp === "str" || tp === "e") text = v ?? "";
      else if (tp === "b") text = v === "1" ? "TRUE" : "FALSE";
      else if (v != null && v !== "") {
        text = fmtNum(+v, xf);
        num = true;
      }
      if (text === "") continue;
      cells.set(`${ri},${ci}`, { text, num, bold: xf?.bold, align: xf?.align });
      maxR = Math.max(maxR, ri);
      maxC = Math.max(maxC, ci);
      if (!num) overflowC = Math.max(overflowC, ci + Math.min(10, Math.ceil(text.length / 9) - 1));
    }
    if (maxR < 0) continue;
    maxC = Math.max(maxC, overflowC); // spazio per il testo che continua a destra
    // larghezze colonne (caratteri → punti)
    const defW = +(attr(all(ws, "sheetFormatPr")[0], "defaultColWidth") || 8.43);
    const widths = Array(maxC + 1).fill(defW);
    const hidden = new Set();
    for (const col of all(ws, "col")) for (let k = +attr(col, "min") - 1; k < Math.min(+attr(col, "max"), maxC + 1); k++) {
      widths[k] = +(attr(col, "width") || defW);
      if (attr(col, "hidden") === "1") hidden.add(k);
    }
    const colsPt = widths.map((w, k) => (hidden.has(k) ? 0 : w * 5.6 + 4));
    const total = colsPt.reduce((a, b) => a + b, 0);
    const landscape = total > 595 - 72;
    const [PW, PH] = landscape ? [842, 595] : [595, 842];
    const avail = PW - 72;
    const scale = Math.max(0.55, Math.min(1, avail / total));
    // gruppi di colonne che stanno in una pagina
    const groups = [];
    let g = [];
    let gw = 0;
    colsPt.forEach((w, k) => {
      if (g.length && gw + w * scale > avail) groups.push(g), (g = []), (gw = 0);
      g.push(k);
      gw += w * scale;
    });
    if (g.length) groups.push(g);
    const rowH = 15 * scale;
    const fs = 9 * scale;
    for (const group of groups) {
      let page = null;
      let yy = 0;
      for (let r = 0; r <= maxR; r++) {
        if (!page || yy - rowH < 36) {
          page = doc.addPage([PW, PH]);
          yy = PH - 36;
          page.drawText(winAnsiSafe(reg, attr(s, "name") || ""), { x: 36, y: PH - 24, size: 8, font: reg, color: L.rgb(0.45, 0.45, 0.45) });
        }
        let x = 36;
        for (const c of group) {
          const w = colsPt[c] * scale;
          if (!w) continue;
          page.drawRectangle({ x, y: yy - rowH, width: w, height: rowH, borderColor: L.rgb(0.82, 0.82, 0.82), borderWidth: 0.4 });
          x += w;
        }
        x = 36;
        for (const [gi, c] of group.entries()) {
          const w = colsPt[c] * scale;
          if (!w) continue;
          const cell = cells.get(`${r},${c}`);
          if (cell) {
            const f = cell.bold ? bold : reg;
            let txt = winAnsiSafe(f, cell.text);
            // come in Excel: il testo a sinistra continua nelle celle vuote accanto
            let room = w;
            if (!cell.num && (!cell.align || cell.align === "left" || cell.align === "general"))
              for (let k = gi + 1; k < group.length && !cells.has(`${r},${group[k]}`) && f.widthOfTextAtSize(txt, fs) > room - 4; k++) room += colsPt[group[k]] * scale;
            while (txt.length > 1 && f.widthOfTextAtSize(txt, fs) > room - 4) txt = txt.slice(0, -1);
            const tw = f.widthOfTextAtSize(txt, fs);
            const al = cell.align && cell.align !== "general" ? cell.align : cell.num ? "right" : "left";
            const tx = al === "right" ? x + w - 2 - tw : al === "center" ? x + (w - tw) / 2 : x + 2;
            page.drawText(txt, { x: tx, y: yy - rowH + (rowH - fs) / 2 + fs * 0.2, size: fs, font: f });
          }
          x += w;
        }
        yy -= rowH;
      }
    }
  }
  if (!doc.getPageCount()) throw new Error(t("The workbook is empty."));
  doc.setProducer("PDsteF");
  return doc.save({ useObjectStreams: true });
}
