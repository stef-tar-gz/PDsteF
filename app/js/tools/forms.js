// Designer di moduli: crea campi compilabili (testo, caselle, scelta, elenchi, firma), li riconosce
// automaticamente dalle righe "______" del documento e permette di gestire quelli esistenti.
import { t, el, modal, toast } from "../ui.js";

const ctx2d = document.createElement("canvas").getContext("2d");
const measure = (s, family) => ((ctx2d.font = `100px ${family}`), ctx2d.measureText(s).width);

/** Nome di campo non ancora usato, a partire da una base leggibile. */
function uniqueName(form, base) {
  const clean = (base || "Field").replace(/[.\s]+/g, "_").replace(/[^\p{L}\p{N}_-]/gu, "").slice(0, 40) || "Field";
  const used = new Set(form.getFields().map((f) => f.getName()));
  if (!used.has(clean)) return clean;
  for (let i = 2; ; i++) if (!used.has(`${clean}_${i}`)) return `${clean}_${i}`;
}

const look = (PDFLib) => ({
  borderColor: PDFLib.rgb(0.55, 0.6, 0.7),
  backgroundColor: PDFLib.rgb(0.93, 0.95, 1),
  borderWidth: 0.8,
});

const setTooltip = (field, PDFLib, tip) => tip && field.acroField.dict.set(PDFLib.PDFName.of("TU"), PDFLib.PDFHexString.fromText(tip));

const KIND = {
  text: { title: "Text field", base: "Text", size: [180, 20] },
  multiline: { title: "Multi-line text", base: "Notes", size: [260, 70] },
  checkbox: { title: "Check box", base: "Check", size: [14, 14] },
  radio: { title: "Radio buttons", base: "Choice", size: [14, 14] },
  dropdown: { title: "Drop-down list", base: "List", size: [160, 20] },
  listbox: { title: "List box", base: "List", size: [160, 70] },
  date: { title: "Date field", base: "Date", size: [100, 20] },
  signature: { title: "Signature field", base: "Signature", size: [180, 50] },
};

export async function addField(app, kind) {
  app.requireDoc();
  const k = KIND[kind];
  const multi = kind === "radio";
  const marks = await app.pickRects({
    title: multi ? "Click or drag each option of the group, then press Apply" : "Click or drag where to place the field",
    multi,
    defaultSize: k.size,
    color: "#3b6ef5",
    fill: "rgba(59,110,245,.15)",
  });
  if (!marks || !marks.length) return;
  const fields = [
    { name: "name", label: "Field name", value: k.base, required: true, autofocus: true, help: "Unique identifier, used when the data is exported." },
    { name: "tip", label: "Description (tooltip)", value: "", help: "Read by screen readers and shown on hover." },
  ];
  if (kind === "text" || kind === "multiline" || kind === "date") fields.push({ name: "def", label: "Default value", value: "" });
  if (kind === "text" || kind === "multiline") fields.push({ name: "size", label: "Font size (0 = auto)", type: "number", min: 0, max: 72, value: 0 });
  if (kind === "text") fields.push({ name: "maxLen", label: "Maximum characters (0 = no limit)", type: "number", min: 0, max: 999, value: 0 });
  if (kind === "dropdown" || kind === "listbox") fields.push({ name: "options", label: "Options (one per line)", type: "textarea", value: "", required: true });
  if (kind === "dropdown") fields.push({ name: "editable", label: "Allow custom text", type: "checkbox", value: false });
  if (kind === "radio") fields.push({ name: "options", label: "Option values (one per line, in click order)", type: "textarea", value: marks.map((_, i) => `${t("Option")} ${i + 1}`).join("\n") });
  if (kind !== "signature") fields.push({ name: "required", label: "Required", type: "checkbox", value: false });
  const v = await modal({ title: k.title, fields, okText: "Create" });
  if (!v) return;

  await app.applyEdit((doc, PDFLib) => {
    const form = doc.getForm();
    const name = uniqueName(form, v.name.trim());
    const page = doc.getPage(marks[0].pageIndex);
    const box = (m) => {
      const [x1, y1, x2, y2] = m.rect;
      return { x: x1, y: y1, width: Math.max(8, x2 - x1), height: Math.max(8, y2 - y1), ...look(PDFLib) };
    };
    let field;
    switch (kind) {
      case "text":
      case "multiline":
      case "date": {
        field = form.createTextField(name);
        if (kind === "multiline") field.enableMultiline();
        if (v.maxLen > 0) field.setMaxLength(v.maxLen);
        if (v.def) field.setText(v.def);
        field.addToPage(page, box(marks[0]));
        if (kind === "date") {
          // formato e controllo data come in Acrobat (script AFDate_*)
          const fmt = t("dd/mm/yyyy");
          const js = (s) => doc.context.obj({ S: "JavaScript", JS: PDFLib.PDFHexString.fromText(s) });
          field.acroField.dict.set(PDFLib.PDFName.of("AA"), doc.context.obj({
            F: js(`AFDate_FormatEx("${fmt}");`),
            K: js(`AFDate_KeystrokeEx("${fmt}");`),
          }));
        }
        if (v.size > 0) field.setFontSize(v.size);
        break;
      }
      case "checkbox":
        field = form.createCheckBox(name);
        field.addToPage(page, box(marks[0]));
        break;
      case "radio": {
        field = form.createRadioGroup(name);
        const opts = v.options.split("\n").map((s) => s.trim()).filter(Boolean);
        marks.forEach((m, i) => field.addOptionToPage(opts[i] || `${t("Option")} ${i + 1}`, doc.getPage(m.pageIndex), box(m)));
        break;
      }
      case "dropdown":
      case "listbox": {
        const opts = v.options.split("\n").map((s) => s.trim()).filter(Boolean);
        field = kind === "dropdown" ? form.createDropdown(name) : form.createOptionList(name);
        field.addOptions(opts);
        if (kind === "dropdown" && v.editable) field.enableEditing();
        field.addToPage(page, box(marks[0]));
        break;
      }
      case "signature": {
        // pdf-lib non crea campi firma: dizionario /FT /Sig con widget unito, come Acrobat
        const [x1, y1, x2, y2] = marks[0].rect;
        const dict = doc.context.obj({
          FT: "Sig",
          T: PDFLib.PDFHexString.fromText(name),
          Type: "Annot",
          Subtype: "Widget",
          Rect: [x1, y1, x2, y2],
          F: 4,
          P: page.ref,
          MK: { BC: [0.55, 0.6, 0.7], BG: [0.97, 0.97, 0.9] },
        });
        if (v.tip) dict.set(PDFLib.PDFName.of("TU"), PDFLib.PDFHexString.fromText(v.tip));
        const ref = doc.context.register(dict);
        page.node.addAnnot(ref);
        form.acroForm.addField(ref);
        return;
      }
    }
    setTooltip(field, PDFLib, v.tip);
    if (v.required) field.enableRequired();
  }, { label: "Add field" });
  toast(t("Field created."), "success");
}

/** Riconosce le righe da compilare ("_____", "……") e le trasforma in campi di testo. */
export async function detectFields(app) {
  app.requireDoc();
  const found = [];
  for (let n = 1; n <= app.numPages; n++) {
    const page = await app.pdfDoc.getPage(n);
    const tc = await page.getTextContent();
    const items = tc.items.filter((it) => it.str);
    items.forEach((it) => {
      const [a, b, c, d, e, f] = it.transform;
      if (Math.abs(b) > 1e-3 || Math.abs(c) > 1e-3) return; // solo testo orizzontale
      const fontH = Math.hypot(c, d) || 10;
      const family = tc.styles?.[it.fontName]?.fontFamily || "sans-serif";
      const full = measure(it.str, family) || 1;
      const re = /_{4,}|\.{6,}|…{3,}/g;
      let m;
      while ((m = re.exec(it.str))) {
        const s = measure(it.str.slice(0, m.index), family) / full;
        const en = measure(it.str.slice(0, m.index + m[0].length), family) / full;
        const x1 = e + it.width * s, x2 = e + it.width * en;
        if (x2 - x1 < 25) continue;
        // etichetta: il testo prima delle righe nello stesso elemento, altrimenti l'elemento precedente sulla stessa riga
        let label = it.str.slice(0, m.index).replace(/[:._…\s]+$/g, "").split(/[_…]{3,}|\.{6,}/).pop().trim();
        if (!label) {
          // testo più vicino a sinistra sulla stessa riga (l'ordine nel file non è affidabile)
          let best = null;
          for (const o of items) {
            if (o === it || Math.abs(o.transform[5] - f) > fontH * 0.6) continue;
            const end = o.transform[4] + o.width;
            if (end <= x1 + 1 && (!best || end > best.end) && /\p{L}/u.test(o.str)) best = { o, end };
          }
          if (best && x1 - best.end < 150) label = best.o.str.replace(/[:._…\s]+$/g, "").split(/[_…]{3,}|\.{6,}/).pop().trim();
        }
        found.push({ pageIndex: n - 1, rect: [x1, f - fontH * 0.2, x2, f + fontH * 1.05], label: label.slice(-40) });
      }
    });
  }
  if (!found.length) return toast(t("No fill-in lines found. Add fields by hand from the Forms tab."));
  toast(t("{n} fill-in lines found. Review them, then press Apply.", { n: found.length }), "info", 6000);
  app.viewer.currentPageNumber = found[0].pageIndex + 1;
  const marks = await app.pickRects({ title: "Fields to create: add, remove or press Apply", multi: true, initial: found, color: "#e8590c", fill: "rgba(255,146,43,.28)", labeled: true });
  if (!marks?.length) return;
  await app.applyEdit((doc, PDFLib) => {
    const form = doc.getForm();
    for (const m of marks) {
      const f = form.createTextField(uniqueName(form, m.label || t("Field")));
      const [x1, y1, x2, y2] = m.rect;
      f.addToPage(doc.getPage(m.pageIndex), { x: x1, y: y1, width: x2 - x1, height: y2 - y1, borderWidth: 0, backgroundColor: PDFLib.rgb(0.93, 0.95, 1) });
      setTooltip(f, PDFLib, m.label);
    }
  }, { label: "Detect fields" });
  toast(t("{n} fields created.", { n: marks.length }), "success");
}

// (i nomi delle classi non sono affidabili nella versione minimizzata di pdf-lib: si usa instanceof)
const typeName = (f, L) =>
  f instanceof L.PDFTextField ? "Text" : f instanceof L.PDFCheckBox ? "Check box" : f instanceof L.PDFRadioGroup ? "Radio buttons"
    : f instanceof L.PDFDropdown ? "Drop-down list" : f instanceof L.PDFOptionList ? "List box" : f instanceof L.PDFButton ? "Button"
    : f instanceof L.PDFSignature ? "Signature" : "Field";

/** Elenco dei campi con rinomina, obbligatorio/sola lettura ed eliminazione. */
export async function manageFields(app) {
  app.requireDoc();
  const bytes = await app.getCurrentBytes();
  const doc = await app.PDFLib.PDFDocument.load(bytes, { updateMetadata: false });
  const form = doc.getForm();
  const fields = form.getFields();
  if (!fields.length) return toast(t("This document has no form fields. Create them from the Forms tab."));
  const pageOf = (f) => {
    const w = f.acroField.getWidgets()[0];
    const p = w?.P();
    const idx = p ? doc.getPages().findIndex((pg) => pg.ref === p) : -1;
    return idx >= 0 ? idx + 1 : "–";
  };
  const rows = fields.map((f) => {
    const name = el("input", { value: f.getName(), "aria-label": t("Field name") });
    const req = el("input", { type: "checkbox", checked: f.isRequired(), "aria-label": t("Required") });
    const ro = el("input", { type: "checkbox", checked: f.isReadOnly(), "aria-label": t("Read only") });
    const del = el("input", { type: "checkbox", "aria-label": t("Delete") });
    return { f, name, req, ro, del, tr: el("tr", {}, el("td", {}, name), el("td", {}, t(typeName(f, app.PDFLib))), el("td", {}, String(pageOf(f))), el("td", { class: "c" }, req), el("td", { class: "c" }, ro), el("td", { class: "c" }, del)) };
  });
  const body = el("div", { class: "fields-table" },
    el("table", {}, el("thead", {}, el("tr", {}, ...["Name", "Type", "Page", "Required", "Read only", "Delete"].map((h) => el("th", {}, t(h))))), el("tbody", {}, rows.map((r) => r.tr))));
  const ok = await modal({ title: "Form fields", intro: t("{n} fields in the document.", { n: fields.length }), body, wide: true, okText: "Apply changes" });
  if (!ok) return;
  const names = rows.filter((r) => !r.del.checked).map((r) => r.name.value.trim());
  if (names.some((n) => !n) || new Set(names).size !== names.length) throw new Error(t("Field names must be unique and not empty."));
  await app.applyEdit((d) => {
    const fm = d.getForm();
    for (const r of rows) {
      const f = fm.getField(r.f.getName());
      if (r.del.checked) {
        fm.removeField(f);
        continue;
      }
      r.req.checked ? f.enableRequired() : f.disableRequired();
      r.ro.checked ? f.enableReadOnly() : f.disableReadOnly();
      if (r.name.value.trim() !== f.getName()) f.acroField.setPartialName(r.name.value.trim().split(".").pop());
    }
  }, { label: "Form fields" });
  toast(t("Fields updated."), "success");
}
