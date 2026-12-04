// Service worker: rende PDsteF utilizzabile offline (cache "prima la rete, poi la cache" per l'app,
// "prima la cache" per le librerie e i dati statici).
const VERSION = "pdstef-v0.2.0";
const CORE = [
  "./", "index.html", "manifest.webmanifest", "css/app.css", "icons/icon.svg", "icons/icon-192.png",
  "js/app.js", "js/lib.js", "js/ui.js", "js/platform.js", "js/placer.js", "js/zip.js", "js/pdfcrypt.js", "js/i18n/it.js",
  "js/tools/index.js", "js/tools/common.js", "js/tools/pages.js", "js/tools/edit.js", "js/tools/sign.js",
  "js/sigextract.js", "js/tools/security.js", "js/tools/ocr.js", "js/tools/convert.js", "js/tools/compare.js",
  "js/comments.js", "js/asn1.js", "js/ooxml.js", "js/tools/forms.js", "js/tools/access.js", "js/tools/pdfa.js",
  "js/tools/batch.js", "js/tools/office.js", "js/tools/textedit.js", "js/tools/pades.js", "vendor/icc/sRGB-v2-micro.icc",
  "vendor/pdfjs/build/pdf.min.mjs", "vendor/pdfjs/build/pdf.worker.min.mjs", "vendor/pdfjs/web/pdf_viewer.mjs",
  "vendor/pdfjs/web/pdf_viewer.css", "vendor/pdf-lib/dist/pdf-lib.esm.min.js",
  "vendor/inter/files/inter-latin-wght-normal.woff2", "vendor/inter/files/inter-latin-ext-wght-normal.woff2",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k.startsWith("pdstef-")).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  const sameOrigin = url.origin === location.origin;
  // Motore OCR e dati lingua (CDN): cache dopo il primo download, così l'OCR funziona poi anche offline.
  const ocrAsset = /cdn\.jsdelivr\.net\/npm\/(tesseract|@tesseract)|tessdata/.test(url.href);
  if (!sameOrigin && !ocrAsset) return;
  const isVendor = url.pathname.includes("/vendor/") || ocrAsset;
  e.respondWith(
    (async () => {
      const cache = await caches.open(VERSION);
      if (isVendor) {
        const hit = await cache.match(e.request);
        if (hit) return hit;
        const res = await fetch(e.request);
        if (res.ok) cache.put(e.request, res.clone());
        return res;
      }
      try {
        const res = await fetch(e.request);
        if (res.ok) cache.put(e.request, res.clone());
        return res;
      } catch {
        return (await cache.match(e.request)) || (await cache.match("index.html"));
      }
    })()
  );
});
