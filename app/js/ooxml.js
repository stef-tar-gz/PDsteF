// Lettura/scrittura dei file Office Open XML (.docx, .xlsx, .pptx = archivi ZIP di XML).
import { zipFiles } from "./zip.js";

/** Legge un archivio ZIP: Map(nome → Uint8Array). Usa DecompressionStream per i dati compressi. */
export async function unzip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // fine della directory centrale (cerca dalla fine, tollera un commento)
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a valid Office file (ZIP).");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = new Map();
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    const lNameLen = dv.getUint16(local + 26, true);
    const lExtraLen = dv.getUint16(local + 28, true);
    const start = local + 30 + lNameLen + lExtraLen;
    const raw = bytes.subarray(start, start + csize);
    if (method === 0) out.set(name, raw.slice());
    else if (method === 8) out.set(name, await inflate(raw));
  }
  return out;
}

async function inflate(data) {
  const ds = new DecompressionStream("deflate-raw");
  const stream = new Blob([data]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Crea un archivio Office: entries {nome: stringa|Uint8Array}. [Content_Types].xml deve essere il primo. */
export function makeZip(entries) {
  const enc = new TextEncoder();
  const names = Object.keys(entries).sort((a, b) => (a === "[Content_Types].xml" ? -1 : b === "[Content_Types].xml" ? 1 : 0));
  return zipFiles(names.map((name) => ({ name, data: typeof entries[name] === "string" ? enc.encode(entries[name]) : entries[name] })));
}

export const xmlEsc = (s) =>
  String(s ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]);

export const parseXml = (bytes) => new DOMParser().parseFromString(typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes), "application/xml");

/** Figli diretti con un certo nome locale (ignora i prefissi di namespace). */
export const kids = (node, local) => (node ? [...node.children].filter((c) => !local || c.localName === local) : []);
export const kid = (node, local) => kids(node, local)[0] || null;
/** Discendenti con un certo nome locale. */
export const all = (node, local) => (node ? [...node.getElementsByTagNameNS("*", local)] : []);
/** Attributo per nome locale (w:val, r:embed…). */
export function attr(node, local) {
  if (!node) return null;
  for (const a of node.attributes) if (a.localName === local) return a.value;
  return null;
}

/** Relazioni di una parte: Map(rId → percorso completo). */
export function rels(files, partPath) {
  const dir = partPath.includes("/") ? partPath.slice(0, partPath.lastIndexOf("/") + 1) : "";
  const relPath = `${dir}_rels/${partPath.slice(dir.length)}.rels`;
  const m = new Map();
  const data = files.get(relPath);
  if (!data) return m;
  for (const r of all(parseXml(data), "Relationship")) {
    const target = r.getAttribute("Target");
    if (r.getAttribute("TargetMode") === "External") continue;
    m.set(r.getAttribute("Id"), resolvePath(dir, target));
  }
  return m;
}

function resolvePath(dir, target) {
  if (target.startsWith("/")) return target.slice(1);
  const parts = (dir + target).split("/");
  const out = [];
  for (const p of parts) {
    if (p === "..") out.pop();
    else if (p !== ".") out.push(p);
  }
  return out.join("/");
}

export const EMU_PER_PT = 12700;
export const TWIPS_PER_PT = 20;
