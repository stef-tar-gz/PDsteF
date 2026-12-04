// Estrazione di una firma da una foto o scansione e sua riproduzione digitale.
// Passi: rotazione/ritaglio → stima dello sfondo locale (gestisce ombre e luce non uniforme)
// → separazione dell'inchiostro → rimozione di macchie e bordi del foglio → ritaglio automatico
// → resa (fedele, inchiostro uniforme o tratto digitale pulito).
import { t, el } from "./ui.js";

const MAX_SIDE = 1400;

const smoothstep = (a, b, x) => {
  const u = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return u * u * (3 - 2 * u);
};

/** Disegna la sorgente ruotata (gradi) e ritagliata (rect in frazioni 0..1 dell'immagine ruotata). */
function prepare(source, { rotation = 0, crop = null }) {
  const rad = (rotation * Math.PI) / 180;
  const [sw, sh] = [source.width, source.height];
  const rw = Math.abs(sw * Math.cos(rad)) + Math.abs(sh * Math.sin(rad));
  const rh = Math.abs(sw * Math.sin(rad)) + Math.abs(sh * Math.cos(rad));
  const c = crop || { x: 0, y: 0, w: 1, h: 1 };
  const cw = rw * c.w;
  const ch = rh * c.h;
  const scale = Math.min(1, MAX_SIDE / Math.max(cw, ch));
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(cw * scale));
  out.height = Math.max(1, Math.round(ch * scale));
  const ctx = out.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.scale(scale, scale);
  ctx.translate(-rw * c.x, -rh * c.y);
  ctx.translate(rw / 2, rh / 2);
  ctx.rotate(rad);
  ctx.drawImage(source, -sw / 2, -sh / 2);
  return out;
}

/**
 * Estrae la firma. Restituisce un canvas trasparente ritagliato, oppure null se non trova inchiostro.
 * opts: rotation (gradi), crop {x,y,w,h} in frazioni, sensitivity 0..100, speck 0..100,
 *       thickness -50..50, style "original" | "uniform" | "clean", color "#rrggbb"
 */
export function extractSignature(source, opts = {}) {
  const { sensitivity = 50, speck = 30, thickness = 0, style = "clean", color = "#0b2a8a" } = opts;
  const work = prepare(source, opts);
  const w = work.width;
  const h = work.height;
  const ctx = work.getContext("2d", { willReadFrequently: true });
  const px = ctx.getImageData(0, 0, w, h).data;
  const n = w * h;

  // 1. luminanza
  const L = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) L[i] = 0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2];

  // 2. sfondo locale: media su una finestra ampia (immagine integrale), poi "massimo" con il valore
  //    locale per non scurire lo sfondo vicino ai tratti.
  const integ = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += L[y * w + x];
      integ[(y + 1) * (w + 1) + x + 1] = integ[y * (w + 1) + x + 1] + row;
    }
  }
  const R = Math.max(8, Math.round(Math.max(w, h) / 14));
  const mean = (x, y) => {
    const x0 = Math.max(0, x - R), y0 = Math.max(0, y - R), x1 = Math.min(w, x + R + 1), y1 = Math.min(h, y + R + 1);
    const s = integ[y1 * (w + 1) + x1] - integ[y0 * (w + 1) + x1] - integ[y1 * (w + 1) + x0] + integ[y0 * (w + 1) + x0];
    return s / ((x1 - x0) * (y1 - y0));
  };

  // 3. inchiostro = quanto il pixel è più scuro del suo sfondo (relativo, quindi robusto alle ombre)
  const T = 0.34 - sensitivity * 0.0028; // 0.34 (poco sensibile) … 0.06 (molto sensibile)
  const A = new Float32Array(n);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const bg = Math.max(mean(x, y) * 1.04, 40);
      const d = (bg - L[i]) / bg;
      A[i] = smoothstep(T * 0.55, T * 1.45, d);
    }

  // 4. componenti connesse: via le macchie piccole e le grandi zone scure che toccano il bordo
  //    (tavolo, ombra o bordo del foglio nelle foto).
  const label = new Int32Array(n).fill(-1);
  const minArea = Math.max(4, Math.round((speck / 100) ** 2 * n * 0.002));
  const keep = new Uint8Array(n);
  const stack = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    if (A[s] < 0.5 || label[s] !== -1) continue;
    let top = 0, area = 0, minX = w, minY = h, maxX = 0, maxY = 0;
    stack[top++] = s;
    label[s] = s;
    const members = [];
    while (top) {
      const p = stack[--top];
      members.push(p);
      area++;
      const x = p % w, y = (p / w) | 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const q = ny * w + nx;
          if (A[q] >= 0.5 && label[q] === -1) {
            label[q] = s;
            stack[top++] = q;
          }
        }
    }
    const touchesBorder = minX === 0 || minY === 0 || maxX === w - 1 || maxY === h - 1;
    const huge = maxX - minX > w * 0.55 || maxY - minY > h * 0.55;
    const blob = area > (maxX - minX + 1) * (maxY - minY + 1) * 0.6 && area > n * 0.01; // macchia piena (ombra, dito)
    if (area >= minArea && !(touchesBorder && huge) && !blob) for (const p of members) keep[p] = 1;
  }
  // mantiene anche l'alone antialias attorno ai tratti tenuti (dilatazione di 2 px)
  const near = new Uint8Array(n);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      if (!keep[y * w + x]) continue;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < w && ny < h) near[ny * w + nx] = 1;
        }
    }
  let [bx0, by0, bx1, by1] = [w, h, -1, -1];
  for (let i = 0; i < n; i++) {
    if (!near[i]) A[i] = 0;
    if (A[i] > 0.05) {
      const x = i % w, y = (i / w) | 0;
      if (x < bx0) bx0 = x;
      if (x > bx1) bx1 = x;
      if (y < by0) by0 = y;
      if (y > by1) by1 = y;
    }
  }
  if (bx1 < 0) return null;

  // 5. ritaglio automatico + resa
  const pad = 6;
  bx0 = Math.max(0, bx0 - pad);
  by0 = Math.max(0, by0 - pad);
  bx1 = Math.min(w - 1, bx1 + pad);
  by1 = Math.min(h - 1, by1 + pad);
  const cw = bx1 - bx0 + 1;
  const ch = by1 - by0 + 1;
  const [cr, cg, cb] = [1, 3, 5].map((k) => parseInt(color.slice(k, k + 2), 16));

  const base = document.createElement("canvas");
  base.width = cw;
  base.height = ch;
  const bctx = base.getContext("2d");
  const img = bctx.createImageData(cw, ch);
  for (let y = 0; y < ch; y++)
    for (let x = 0; x < cw; x++) {
      const i = (y + by0) * w + (x + bx0);
      const o = (y * cw + x) * 4;
      const a = A[i];
      if (style === "original") {
        // colore originale "ripulito": l'inchiostro viene scurito verso il suo colore pieno
        const j = i * 4;
        img.data[o] = px[j] * 0.6;
        img.data[o + 1] = px[j + 1] * 0.6;
        img.data[o + 2] = px[j + 2] * 0.6;
      } else {
        img.data[o] = cr;
        img.data[o + 1] = cg;
        img.data[o + 2] = cb;
      }
      img.data[o + 3] = Math.round(a * 255);
    }
  bctx.putImageData(img, 0, 0);
  if (style !== "clean") return base;

  // Tratto digitale: ingrandisce 2× con interpolazione e riapplica una soglia morbida →
  // bordi lisci e regolari, spessore regolabile, nitido anche ingrandito nel PDF.
  const S = 2;
  const big = document.createElement("canvas");
  big.width = cw * S;
  big.height = ch * S;
  const g = big.getContext("2d", { willReadFrequently: true });
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  g.filter = "blur(0.6px)";
  g.drawImage(base, 0, 0, big.width, big.height);
  g.filter = "none";
  const bi = g.getImageData(0, 0, big.width, big.height);
  const center = 0.5 - thickness / 120; // spessore: soglia più bassa = tratto più grosso
  for (let o = 0; o < bi.data.length; o += 4) {
    const a = smoothstep(center - 0.12, center + 0.12, bi.data[o + 3] / 255);
    bi.data[o] = cr;
    bi.data[o + 1] = cg;
    bi.data[o + 2] = cb;
    bi.data[o + 3] = Math.round(a * 255);
  }
  g.putImageData(bi, 0, 0);
  return big;
}

/** Carica un File/Blob immagine in un canvas (con orientamento EXIF applicato dal browser). */
async function fileToCanvas(file) {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  const scale = Math.min(1, 3000 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  return c;
}

/**
 * Pannello interattivo per la scheda "Immagine" della finestra Firma.
 * getColor() fornisce il colore scelto nella finestra. Restituisce {el, result(), destroy()}.
 */
export function signatureImagePanel(getColor) {
  let source = null;
  let crop = null;
  let rotation = 0;
  let stream = null;
  let lastResult = null;

  const fileIn = el("input", { type: "file", accept: "image/*", hidden: true });
  const camIn = el("input", { type: "file", accept: "image/*", capture: "environment", hidden: true });
  const srcCanvas = el("canvas", { class: "sigx-src", "aria-label": t("Original image: drag to select the signature area") });
  const selBox = el("div", { class: "sigx-sel", hidden: true });
  const srcWrap = el("div", { class: "sigx-srcwrap" }, srcCanvas, selBox);
  const out = el("div", { class: "sigx-out" });
  const video = el("video", { class: "sigx-video", playsinline: true, muted: true, autoplay: true });
  const camBox = el("div", { class: "sigx-cam", hidden: true }, video, el("div", { class: "row" },
    el("button", { type: "button", class: "primary", onclick: () => shoot() }, t("Take photo")),
    el("button", { type: "button", onclick: () => stopCamera() }, t("Cancel"))));

  const slider = (label, min, max, value) => {
    const input = el("input", { type: "range", min, max, value });
    input.addEventListener("input", schedule);
    return [el("label", { class: "sigx-ctl" }, el("span", {}, t(label)), input), input];
  };
  const [sensRow, sens] = slider("Sensitivity", 0, 100, 50);
  const [speckRow, speck] = slider("Remove specks", 0, 100, 30);
  const [thickRow, thick] = slider("Stroke thickness", -50, 50, 0);
  const [angleRow, angle] = slider("Straighten (°)", -20, 20, 0);
  const style = el("select", {},
    el("option", { value: "clean" }, t("Clean digital stroke")),
    el("option", { value: "uniform" }, t("Uniform ink")),
    el("option", { value: "original" }, t("Original colors")));
  style.addEventListener("change", () => {
    thickRow.hidden = style.value !== "clean";
    schedule();
  });

  const controls = el("div", { class: "sigx-controls" },
    el("div", { class: "row" },
      el("button", { type: "button", onclick: () => ((rotation = (rotation + 270) % 360), (crop = null), drawSource()) , title: t("Rotate left") }, "↺"),
      el("button", { type: "button", onclick: () => ((rotation = (rotation + 90) % 360), (crop = null), drawSource()), title: t("Rotate right") }, "↻"),
      el("button", { type: "button", onclick: () => ((crop = null), drawSource()) }, t("Reset selection")),
      el("label", { class: "sigx-ctl" }, el("span", {}, t("Style")), style)),
    angleRow, sensRow, speckRow, thickRow);

  const editor = el("div", { class: "sigx-editor", hidden: true },
    el("div", { class: "sigx-cols" },
      el("div", {}, el("small", {}, t("Original — drag to select the signature")), srcWrap),
      el("div", {}, el("small", {}, t("Result")), out)),
    controls);

  const camSupported = !!navigator.mediaDevices?.getUserMedia;
  const root = el("div", { class: "sigx" },
    el("div", { class: "row start" },
      el("button", { type: "button", onclick: () => fileIn.click() }, "🖼 ", t("Choose image…")),
      el("button", { type: "button", onclick: () => (camSupported ? startCamera() : camIn.click()) }, "📷 ", t("Use camera")),
      el("small", {}, t("…or paste an image (Ctrl+V)."))),
    el("p", { class: "sigx-tip" }, t("Tip: sign on white paper with a dark pen, photograph it from above in good light. Shadows and uneven lighting are corrected automatically.")),
    camBox, editor, fileIn, camIn);

  async function load(file) {
    if (!file) return;
    source = await fileToCanvas(file);
    rotation = 0;
    crop = null;
    angle.value = 0;
    editor.hidden = false;
    drawSource();
  }
  fileIn.addEventListener("change", () => load(fileIn.files[0]));
  camIn.addEventListener("change", () => load(camIn.files[0]));
  const onPaste = (e) => {
    const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith("image/"));
    if (item && !root.closest("[hidden]")) {
      e.preventDefault();
      load(item.getAsFile());
    }
  };
  document.addEventListener("paste", onPaste);

  async function startCamera() {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 } } });
      video.srcObject = stream;
      camBox.hidden = false;
      editor.hidden = true;
    } catch {
      camIn.click(); // nessuna fotocamera accessibile: ricade sul selettore di sistema
    }
  }
  function stopCamera() {
    stream?.getTracks().forEach((tr) => tr.stop());
    stream = null;
    camBox.hidden = true;
    if (source) editor.hidden = false;
  }
  async function shoot() {
    const c = document.createElement("canvas");
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    c.getContext("2d").drawImage(video, 0, 0);
    stopCamera();
    const blob = await new Promise((r) => c.toBlob(r, "image/png"));
    load(blob);
  }

  // anteprima della sorgente (ruotata di 90° in 90°) con selezione a trascinamento
  function drawSource() {
    if (!source) return;
    const view = prepare(source, { rotation });
    const maxW = 380, maxH = 260;
    const s = Math.min(maxW / view.width, maxH / view.height, 1);
    srcCanvas.width = Math.round(view.width * s);
    srcCanvas.height = Math.round(view.height * s);
    srcCanvas.getContext("2d").drawImage(view, 0, 0, srcCanvas.width, srcCanvas.height);
    showSel();
    schedule();
  }
  function showSel() {
    selBox.hidden = !crop;
    if (!crop) return;
    Object.assign(selBox.style, {
      left: crop.x * srcCanvas.width + "px",
      top: crop.y * srcCanvas.height + "px",
      width: crop.w * srcCanvas.width + "px",
      height: crop.h * srcCanvas.height + "px",
    });
  }
  let drag = null;
  srcCanvas.addEventListener("pointerdown", (e) => {
    const r = srcCanvas.getBoundingClientRect();
    drag = { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
    srcCanvas.setPointerCapture(e.pointerId);
  });
  srcCanvas.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const r = srcCanvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    const y = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
    crop = { x: Math.min(drag.x, x), y: Math.min(drag.y, y), w: Math.abs(x - drag.x), h: Math.abs(y - drag.y) };
    showSel();
  });
  srcCanvas.addEventListener("pointerup", () => {
    drag = null;
    if (crop && (crop.w < 0.03 || crop.h < 0.03)) crop = null;
    showSel();
    schedule();
  });

  let timer = 0;
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(render, 120);
  }
  function render() {
    if (!source) return;
    lastResult = extractSignature(source, {
      rotation: rotation + +angle.value,
      crop,
      sensitivity: +sens.value,
      speck: +speck.value,
      thickness: +thick.value,
      style: style.value,
      color: getColor(),
    });
    out.replaceChildren(lastResult || el("p", { class: "empty" }, t("No signature found: increase the sensitivity or select the area.")));
  }

  return {
    el: root,
    refresh: schedule,
    result() {
      if (!source) return null;
      render();
      return lastResult;
    },
    destroy() {
      stopCamera();
      document.removeEventListener("paste", onPaste);
    },
  };
}
