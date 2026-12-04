// Astrazione della piattaforma: browser/PWA (File System Access o download) e desktop (Tauri).
import { t } from "./ui.js";

const tauri = globalThis.__TAURI__ || null;
export const isTauri = !!tauri;

const PDF_TYPES = [{ description: "PDF", accept: { "application/pdf": [".pdf"] } }];

/** Apre uno o più file. Restituisce [{name, bytes, handle?, path?}] (vuoto se annullato). */
export async function pickFiles({ multiple = false, accept = ".pdf,application/pdf" } = {}) {
  const isPdfOnly = accept === ".pdf,application/pdf";
  if (isTauri) {
    const exts = accept.split(",").filter((a) => a.startsWith(".")).map((a) => a.slice(1));
    const sel = await tauri.dialog.open({ multiple, filters: exts.length ? [{ name: t("Files"), extensions: exts }] : [] });
    if (!sel) return [];
    const paths = Array.isArray(sel) ? sel : [sel];
    return Promise.all(paths.map(readPath));
  }
  if (isPdfOnly && window.showOpenFilePicker) {
    try {
      const handles = await window.showOpenFilePicker({ multiple, types: PDF_TYPES });
      return Promise.all(
        handles.map(async (h) => {
          const f = await h.getFile();
          return { name: f.name, bytes: new Uint8Array(await f.arrayBuffer()), handle: h };
        })
      );
    } catch (e) {
      if (e.name === "AbortError") return [];
      // Ricade sull'input classico (es. iframe senza permessi).
    }
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    input.addEventListener("change", async () => resolve(await filesToEntries(input.files)));
    input.addEventListener("cancel", () => resolve([]));
    input.click();
  });
}

export async function filesToEntries(fileList) {
  return Promise.all([...fileList].map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()), file: f })));
}

export async function readPath(path) {
  const bytes = await tauri.fs.readFile(path);
  return { name: path.split(/[\\/]/).pop(), bytes: new Uint8Array(bytes), path };
}

/**
 * Salva dei byte. Se target contiene handle/path sovrascrive quel file, altrimenti chiede dove salvare.
 * Restituisce il nuovo target {name, handle?, path?} oppure null se annullato.
 */
export async function saveBytes(bytes, suggestedName, { mime = "application/pdf", target = null } = {}) {
  const ext = (suggestedName.match(/\.(\w+)$/) || [, "pdf"])[1];
  if (isTauri) {
    let path = target?.path;
    if (!path) {
      path = await tauri.dialog.save({ defaultPath: suggestedName, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
      if (!path) return null;
    }
    await tauri.fs.writeFile(path, bytes);
    return { name: path.split(/[\\/]/).pop(), path };
  }
  if (target?.handle) {
    const w = await target.handle.createWritable();
    await w.write(bytes);
    await w.close();
    return target;
  }
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName,
        types: [{ description: ext.toUpperCase(), accept: { [mime]: ["." + ext] } }],
      });
      const w = await handle.createWritable();
      await w.write(bytes);
      await w.close();
      return { name: handle.name, handle };
    } catch (e) {
      if (e.name === "AbortError") return null;
    }
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = Object.assign(document.createElement("a"), { href: url, download: suggestedName });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  return { name: suggestedName };
}

/** File passati all'avvio: "Apri con" del sistema (PWA file_handlers o argomenti Tauri). */
export function onLaunchFiles(callback) {
  if ("launchQueue" in window) {
    window.launchQueue.setConsumer(async (params) => {
      for (const h of params.files || []) {
        const f = await h.getFile();
        callback({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()), handle: h });
      }
    });
  }
  if (isTauri) {
    tauri.core
      .invoke("opened_files")
      .then(async (paths) => {
        for (const p of paths || []) callback(await readPath(p));
      })
      .catch(() => {});
    tauri.event?.listen("open-file", async (ev) => callback(await readPath(ev.payload)));
  }
}

// ---- File recenti (IndexedDB, solo in locale) ----
const DB = "pdstef";
const STORE = "recent";
const MAX_RECENT = 8;
const MAX_RECENT_BYTES = 60 * 1024 * 1024;

function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: "name" });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const tx = async (mode, fn) => {
  const db = await idb();
  return new Promise((res, rej) => {
    const s = db.transaction(STORE, mode).objectStore(STORE);
    const r = fn(s);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
};

export async function addRecent(name, bytes) {
  if (localStorage.getItem("pdstef.recent") === "off" || bytes.length > MAX_RECENT_BYTES) return;
  try {
    await tx("readwrite", (s) => s.put({ name, bytes, date: Date.now(), size: bytes.length }));
    const all = await listRecent();
    for (const old of all.slice(MAX_RECENT)) await tx("readwrite", (s) => s.delete(old.name));
  } catch (e) {
    console.warn("recent", e);
  }
}
export async function listRecent() {
  try {
    const all = await tx("readonly", (s) => s.getAll());
    return all.sort((a, b) => b.date - a.date);
  } catch {
    return [];
  }
}
export const clearRecent = () => tx("readwrite", (s) => s.clear()).catch(() => {});
