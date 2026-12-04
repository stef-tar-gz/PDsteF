// Interfaccia di base: traduzioni, notifiche, finestre di dialogo, barra di avanzamento.
import { IT } from "./i18n/it.js";

const DICTS = { it: IT };
let lang = (localStorage.getItem("pdstef.lang") || navigator.language || "en").slice(0, 2).toLowerCase();
if (lang !== "en" && !DICTS[lang]) lang = "en";

export const getLang = () => lang;
export function setLang(l) {
  localStorage.setItem("pdstef.lang", l);
  location.reload();
}

/** Traduce una stringa inglese; {nome} viene sostituito con vars.nome. */
export function t(s, vars) {
  let out = (DICTS[lang] && DICTS[lang][s]) || s;
  if (vars) out = out.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? vars[k] : `{${k}}`));
  return out;
}

export function applyI18n(root = document) {
  document.documentElement.lang = lang;
  root.querySelectorAll("[data-i18n]").forEach((el) => (el.textContent = t(el.dataset.i18n)));
  root.querySelectorAll("[data-i18n-title]").forEach((el) => {
    el.title = t(el.dataset.i18nTitle);
    el.setAttribute("aria-label", el.title);
  });
  root.querySelectorAll(".rb").forEach((b) => {
    if (!b.title) b.title = b.querySelector("span")?.textContent || "";
  });
  root.querySelectorAll("[data-i18n-placeholder]").forEach((el) => (el.placeholder = t(el.dataset.i18nPlaceholder)));
}

export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k in e && typeof v !== "string") e[k] = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null) e.append(c instanceof Node ? c : String(c));
  return e;
}

export function toast(message, kind = "info", ms = 3500) {
  const box = document.getElementById("toasts");
  const icon = { success: "✓", error: "!", info: "i" }[kind] || "i";
  const n = el("div", { class: `toast ${kind}`, role: kind === "error" ? "alert" : "status" }, el("span", { class: "toast-ico", "aria-hidden": "true" }, icon), el("span", {}, message));
  box.append(n);
  setTimeout(() => n.classList.add("hide"), ms);
  setTimeout(() => n.remove(), ms + 400);
}

/**
 * Finestra modale con campi. Restituisce i valori o null se annullata.
 * field: {name, label, type: text|number|select|checkbox|color|range|textarea|file|password|radio, options, value, ...attrs}
 */
export function modal({ title, intro, fields = [], body, okText = "OK", cancelText = "Cancel", wide = false, onOpen }) {
  return new Promise((resolve) => {
    const dlg = el("dialog", { class: `modal${wide ? " wide" : ""}` });
    const form = el("form", { method: "dialog" });
    form.append(el("h2", {}, t(title)));
    if (intro) form.append(el("p", { class: "intro" }, t(intro)));
    if (body) form.append(body);
    const inputs = {};
    for (const f of fields) {
      const id = "f_" + f.name + "_" + Math.random().toString(36).slice(2, 7);
      let input;
      if (f.type === "select") {
        input = el("select", { id, name: f.name });
        for (const o of f.options) {
          const [v, lbl] = Array.isArray(o) ? o : [o, o];
          input.append(el("option", { value: v, selected: String(v) === String(f.value) }, t(String(lbl))));
        }
      } else if (f.type === "textarea") {
        input = el("textarea", { id, name: f.name, rows: f.rows || 4 }, f.value ?? "");
      } else {
        const { label, name, type, value, help, ...rest } = f;
        input = el("input", { id, name, type: type || "text", ...rest });
        if (type === "checkbox") input.checked = !!value;
        else if (value != null) input.value = value;
      }
      inputs[f.name] = input;
      const row = el("div", { class: `field ${f.type || "text"}` });
      if (f.type === "checkbox") row.append(el("label", { for: id }, input, " ", t(f.label)));
      else {
        row.append(el("label", { for: id }, t(f.label)), input);
        if (f.type === "range") {
          const out = el("output", {}, input.value);
          input.addEventListener("input", () => (out.textContent = input.value));
          row.append(out);
        }
      }
      if (f.help) row.append(el("small", {}, t(f.help)));
      form.append(row);
    }
    const okBtn = el("button", { value: "ok", class: "primary" }, t(okText));
    const actions = el("div", { class: "actions" });
    if (cancelText) actions.append(el("button", { value: "cancel", type: "submit", formnovalidate: true }, t(cancelText)));
    if (okText) actions.append(okBtn);
    form.append(actions);
    dlg.append(form);
    document.body.append(dlg);
    dlg.addEventListener("close", () => {
      const ok = dlg.returnValue === "ok";
      const values = {};
      for (const [k, inp] of Object.entries(inputs)) {
        values[k] = inp.type === "checkbox" ? inp.checked : inp.type === "file" ? inp.files : inp.type === "number" || inp.type === "range" ? Number(inp.value) : inp.value;
      }
      dlg.remove();
      resolve(ok ? values : null);
    });
    dlg.showModal();
    onOpen?.(dlg, inputs);
  });
}

export async function confirmBox(title, message, okText = "OK") {
  return (await modal({ title, intro: message, okText })) !== null;
}

export function alertBox(title, message) {
  return modal({ title, intro: message, cancelText: null });
}

/** Barra di avanzamento bloccante per operazioni lunghe. */
export function progress(title) {
  const bar = el("progress", { max: 100, value: 0 });
  const label = el("p", { class: "intro" }, "");
  const dlg = el("dialog", { class: "modal progress" }, el("h2", {}, t(title)), bar, label);
  document.body.append(dlg);
  dlg.addEventListener("cancel", (e) => e.preventDefault());
  dlg.showModal();
  return {
    set(fraction, text) {
      bar.value = Math.round(Math.max(0, Math.min(1, fraction)) * 100);
      if (text != null) label.textContent = text;
    },
    close() {
      dlg.close();
      dlg.remove();
    },
  };
}

/** Esegue fn mostrando gli errori all'utente invece di perderli in console. */
export async function guard(fn) {
  try {
    return await fn();
  } catch (err) {
    console.error(err);
    toast(t("Error: {msg}", { msg: err?.message || String(err) }), "error", 6000);
    return undefined;
  }
}

/** Interpreta intervalli di pagine tipo "1-3, 5, 8-" (1-based) e restituisce indici 0-based ordinati. */
export function parseRanges(text, total) {
  const out = new Set();
  const src = String(text || "").trim();
  if (!src || src.toLowerCase() === "all" || src.toLowerCase() === "tutte") {
    for (let i = 0; i < total; i++) out.add(i);
    return [...out];
  }
  for (const part of src.split(/[,;]+/)) {
    const m = part.trim().match(/^(\d*)\s*-\s*(\d*)$/);
    if (m) {
      const a = m[1] ? +m[1] : 1;
      const b = m[2] ? +m[2] : total;
      for (let i = Math.max(1, a); i <= Math.min(total, b); i++) out.add(i - 1);
    } else if (/^\d+$/.test(part.trim())) {
      const n = +part.trim();
      if (n >= 1 && n <= total) out.add(n - 1);
    } else if (part.trim()) {
      throw new Error(t("Invalid page range: {r}", { r: part.trim() }));
    }
  }
  return [...out].sort((a, b) => a - b);
}

export function hexToRgb01(hex) {
  const n = parseInt(hex.replace("#", ""), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export const baseName = (name) => (name || "document").replace(/\.pdf$/i, "");
