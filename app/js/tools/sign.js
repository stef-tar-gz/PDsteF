// Compila e firma: firma disegnata, digitata o da immagine, salvata in locale per riutilizzarla.
import { t, el, modal, toast } from "../ui.js";
import { placeCanvas } from "./edit.js";
import { signatureImagePanel } from "../sigextract.js";

const KEY = "pdstef.signatures";
const loadSaved = () => JSON.parse(localStorage.getItem(KEY) || "[]");
const store = (list) => localStorage.setItem(KEY, JSON.stringify(list.slice(0, 6)));

/** Ritaglia i bordi trasparenti di un canvas. */
function trim(canvas) {
  const ctx = canvas.getContext("2d");
  const { width, height } = canvas;
  const data = ctx.getImageData(0, 0, width, height).data;
  let [x1, y1, x2, y2] = [width, height, -1, -1];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (data[(y * width + x) * 4 + 3] > 8) {
        if (x < x1) x1 = x;
        if (x > x2) x2 = x;
        if (y < y1) y1 = y;
        if (y > y2) y2 = y;
      }
  if (x2 < 0) return null;
  const pad = 6;
  const out = document.createElement("canvas");
  out.width = x2 - x1 + 1 + pad * 2;
  out.height = y2 - y1 + 1 + pad * 2;
  out.getContext("2d").drawImage(canvas, x1 - pad, y1 - pad, out.width, out.height, 0, 0, out.width, out.height);
  return out;
}

function drawPad(color) {
  const c = el("canvas", { class: "sig-pad", width: 900, height: 300 });
  const ctx = c.getContext("2d");
  ctx.lineCap = ctx.lineJoin = "round";
  let last = null;
  let mid = null;
  const pos = (e) => {
    const r = c.getBoundingClientRect();
    return [((e.clientX - r.left) * c.width) / r.width, ((e.clientY - r.top) * c.height) / r.height, e.pressure || 0.5];
  };
  c.addEventListener("pointerdown", (e) => {
    c.setPointerCapture(e.pointerId);
    last = pos(e);
    mid = last;
  });
  c.addEventListener("pointermove", (e) => {
    if (!last) return;
    const p = pos(e);
    const m = [(last[0] + p[0]) / 2, (last[1] + p[1]) / 2];
    ctx.strokeStyle = color();
    ctx.lineWidth = 3 + p[2] * 4;
    ctx.beginPath();
    ctx.moveTo(mid[0], mid[1]);
    ctx.quadraticCurveTo(last[0], last[1], m[0], m[1]);
    ctx.stroke();
    last = p;
    mid = m;
  });
  const end = () => (last = null);
  c.addEventListener("pointerup", end);
  c.addEventListener("pointercancel", end);
  return c;
}

function typedSignature(text, font, color) {
  const c = document.createElement("canvas");
  c.width = 1200;
  c.height = 300;
  const ctx = c.getContext("2d");
  ctx.fillStyle = color;
  ctx.font = `110px ${font}`;
  ctx.textBaseline = "middle";
  ctx.fillText(text, 20, 150);
  return trim(c);
}

const SIG_FONTS = ['"Segoe Script", "Brush Script MT", "Apple Chancery", "URW Chancery L", cursive', '"Lucida Handwriting", "Bradley Hand", cursive', 'Georgia, "Times New Roman", serif'];

/** Finestra per creare/scegliere una firma. Restituisce un canvas o null. */
async function chooseSignature(kind = "signature") {
  const saved = loadSaved().filter((s) => (s.kind || "signature") === kind);
  let chosen = null;
  let mode = saved.length ? "saved" : "draw";
  const color = el("input", { type: "color", value: localStorage.getItem("pdstef.inkColor") || "#0b2a8a", "aria-label": t("Color") });
  const pad = drawPad(() => color.value);
  const typed = el("input", { type: "text", placeholder: t("Type your name"), value: localStorage.getItem("pdstef.author") || "" });
  const fontSel = el("select", {}, SIG_FONTS.map((f, i) => el("option", { value: f }, `${t("Style")} ${i + 1}`)));
  const preview = el("div", { class: "sig-preview" });
  const refreshTyped = () => {
    const c = typed.value ? typedSignature(typed.value, fontSel.value, color.value) : null;
    preview.replaceChildren(c || "");
  };
  typed.addEventListener("input", refreshTyped);
  fontSel.addEventListener("change", refreshTyped);
  color.addEventListener("input", refreshTyped);
  const imgPanel = signatureImagePanel(() => color.value);
  color.addEventListener("input", () => imgPanel.refresh());
  const savedList = el(
    "div",
    { class: "sig-saved" },
    saved.map((s, i) =>
      el(
        "div",
        { class: "sig-item" },
        el("button", { class: "sig-choose", type: "button", onclick: () => ((chosen = s.data), dlgOk()) }, el("img", { src: s.data, alt: t("Saved signature {n}", { n: i + 1 }) })),
        el("button", {
          class: "icon",
          type: "button",
          title: t("Delete"),
          onclick: (e) => {
            store(loadSaved().filter((x) => x.data !== s.data));
            e.target.closest(".sig-item").remove();
          },
        }, "✕")
      )
    )
  );
  const panels = {
    saved: el("div", {}, saved.length ? savedList : el("p", { class: "empty" }, t("No saved signatures yet."))),
    draw: el("div", {}, pad, el("div", { class: "row" }, el("button", { type: "button", onclick: () => pad.getContext("2d").clearRect(0, 0, pad.width, pad.height) }, t("Clear")))),
    type: el("div", {}, typed, fontSel, preview),
    image: el("div", {}, imgPanel.el),
  };
  const tabs = el(
    "div",
    { class: "tabs", role: "tablist" },
    Object.keys(panels).map((k) =>
      el("button", { type: "button", role: "tab", "aria-selected": String(k === mode), onclick: (e) => select(k, e.target) }, t({ saved: "Saved", draw: "Draw", type: "Typed", image: "Image" }[k]))
    )
  );
  function select(k, btn) {
    mode = k;
    tabs.querySelectorAll("button").forEach((b) => b.setAttribute("aria-selected", String(b === btn)));
    Object.entries(panels).forEach(([n, p]) => (p.hidden = n !== k));
    if (k === "type") refreshTyped();
  }
  Object.entries(panels).forEach(([n, p]) => (p.hidden = n !== mode));
  const remember = el("label", {}, el("input", { type: "checkbox", checked: true }), " ", t("Remember on this device"));
  const body = el("div", { class: "sig-dialog" }, tabs, ...Object.values(panels), el("div", { class: "row" }, el("label", {}, t("Color") + " ", color), remember));
  let dlgOk;
  const res = modal({
    title: kind === "initials" ? "Initials" : "Signature",
    body,
    wide: true,
    okText: "Place on the page",
    onOpen: (dlg) => {
      dlgOk = () => {
        dlg.returnValue = "ok";
        dlg.close("ok");
      };
    },
  });
  const ok = await res;
  imgPanel.destroy();
  if (!ok) return null;
  localStorage.setItem("pdstef.inkColor", color.value);
  let canvas = null;
  if (chosen || mode === "saved") {
    if (!chosen) return null;
    const img = new Image();
    img.src = chosen;
    await img.decode();
    canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    canvas.getContext("2d").drawImage(img, 0, 0);
    return canvas;
  }
  if (mode === "draw") canvas = trim(pad);
  else if (mode === "type") canvas = typed.value ? typedSignature(typed.value, fontSel.value, color.value) : null;
  else if (mode === "image") canvas = imgPanel.result();
  if (!canvas) {
    toast(t("Signature is empty."), "error");
    return null;
  }
  if (remember.querySelector("input").checked) store([{ kind, data: canvas.toDataURL("image/png") }, ...loadSaved()]);
  return canvas;
}

export async function sign(app, kind = "signature") {
  app.requireDoc();
  const canvas = await chooseSignature(kind);
  if (!canvas) return;
  await placeCanvas(app, canvas, { title: "Click or drag where to place the signature", width: kind === "initials" ? 60 : 160, label: "Signature" });
}
