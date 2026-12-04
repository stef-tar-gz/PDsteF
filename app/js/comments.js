// Pannello commenti: elenca le annotazioni del documento, con risposte (discussioni), modifica,
// eliminazione, ricerca, nuove note ed esportazione. Le risposte sono vere annotazioni PDF
// (/IRT + /RT /R) quindi compaiono come discussioni anche in Acrobat e negli altri lettori.
import { t, el, modal, toast, guard, baseName } from "./ui.js";
import { saveBytes } from "./platform.js";

const MARKUP = new Set(["Text", "FreeText", "Highlight", "Underline", "StrikeOut", "Squiggly", "Ink", "Square", "Circle", "Line", "Polygon", "PolyLine", "Stamp", "Caret", "FileAttachment", "Sound", "Redact"]);
const TYPE_LABEL = {
  Text: "Note", FreeText: "Text box", Highlight: "Highlight", Underline: "Underline", StrikeOut: "Strikethrough", Squiggly: "Squiggly",
  Ink: "Drawing", Square: "Rectangle", Circle: "Ellipse", Line: "Line", Polygon: "Polygon", PolyLine: "Polyline", Stamp: "Stamp",
  Caret: "Insertion", FileAttachment: "Attachment", Sound: "Sound", Redact: "Redaction mark",
};

export const getAuthor = () => localStorage.getItem("pdstef.author") || "";
async function askAuthor() {
  let a = getAuthor();
  if (a) return a;
  const v = await modal({ title: "Your name", intro: "Shown as the author of your comments.", fields: [{ name: "a", label: "Name", required: true, autofocus: true }] });
  if (!v) return null;
  a = v.a.trim();
  localStorage.setItem("pdstef.author", a);
  return a;
}

const colorCss = (c) => (c && c.length >= 3 ? `rgb(${c[0]},${c[1]},${c[2]})` : "var(--accent)");
function parseDate(s) {
  if (!s) return null;
  try {
    return globalThis.pdfjsLib.PDFDateString.toDateObject(s);
  } catch {
    return null;
  }
}

/** Legge tutte le annotazioni di markup del documento aperto. */
async function collect(pdfDoc) {
  const out = [];
  for (let n = 1; n <= pdfDoc.numPages; n++) {
    const page = await pdfDoc.getPage(n);
    for (const a of await page.getAnnotations({ intent: "display" })) {
      if (!MARKUP.has(a.subtype)) continue;
      out.push({
        id: a.id,
        page: n,
        subtype: a.subtype,
        author: a.titleObj?.str || "",
        text: a.contentsObj?.str || a.textContent?.join?.(" ") || "",
        date: parseDate(a.modificationDate || a.creationDate),
        color: a.color ? [...a.color] : null,
        rect: a.rect,
        irt: a.inReplyTo || null,
        replyType: a.replyType || "R",
      });
    }
  }
  // discussioni: le risposte sotto il commento a cui rispondono (anche risposte di risposte)
  const byId = new Map(out.map((c) => [c.id, { ...c, replies: [] }]));
  const roots = [];
  for (const c of byId.values()) {
    const parent = c.irt && c.replyType !== "Group" ? byId.get(c.irt) : null;
    if (parent) parent.replies.push(c);
    else roots.push(c);
  }
  const sortByDate = (a, b) => (a.date?.getTime() || 0) - (b.date?.getTime() || 0);
  for (const c of byId.values()) c.replies.sort(sortByDate);
  roots.sort((a, b) => a.page - b.page || b.rect[3] - a.rect[3]);
  return roots;
}

const refOf = (PDFLib, id) => {
  const m = /^(\d+)R(\d*)$/.exec(id);
  return m ? PDFLib.PDFRef.of(+m[1], m[2] ? +m[2] : 0) : null;
};

/** Trova pagina e posizione di un'annotazione in pdf-lib. */
function locate(doc, ref, PDFLib) {
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    for (let i = 0; i < annots.size(); i++) {
      const r = annots.get(i);
      if (r instanceof PDFLib.PDFRef && r.objectNumber === ref.objectNumber && r.generationNumber === ref.generationNumber) return { page, annots, index: i };
    }
  }
  return null;
}

function noteDict(doc, PDFLib, { rect, text, author, color = [1, 0.82, 0.2], irt = null }) {
  const { PDFHexString, PDFString, PDFName } = PDFLib;
  const now = new Date();
  const dict = {
    Type: "Annot",
    Subtype: "Text",
    Rect: rect,
    Contents: PDFHexString.fromText(text),
    T: PDFHexString.fromText(author),
    M: PDFString.fromDate(now),
    CreationDate: PDFString.fromDate(now),
    NM: PDFString.of("pdstef-" + crypto.randomUUID()),
    Name: PDFName.of("Comment"),
    C: color,
    F: 4,
    Open: false,
  };
  if (irt) {
    dict.IRT = irt;
    dict.RT = PDFName.of("R");
    dict.Name = PDFName.of("Comment");
  }
  return doc.context.obj(dict);
}

export function initComments(app) {
  const panel = document.getElementById("comments");
  const search = el("input", { type: "search", placeholder: t("Search comments"), "aria-label": t("Search comments") });
  const list = el("div", { class: "cm-list", role: "list" });
  const count = el("span", { class: "cm-count" });
  const bar = el(
    "div",
    { class: "cm-bar" },
    search,
    el("div", { class: "cm-actions" },
      el("button", { type: "button", class: "primary small", onclick: () => guard(addNote) }, "+ ", t("Note")),
      el("button", { type: "button", class: "ghost", title: t("Export comments"), onclick: () => guard(exportList) }, "⤓"),
      count)
  );
  panel.append(bar, list);
  let data = [];
  let loading = false;

  const visible = () => !panel.hidden && !document.body.classList.contains("show-home");
  async function refresh() {
    if (!app.pdfDoc || loading) return;
    loading = true;
    try {
      data = await collect(app.pdfDoc);
      render();
    } finally {
      loading = false;
    }
  }
  app.eventBus.on("pagesinit", () => visible() && refresh());
  // Come in Acrobat, le risposte non hanno un'icona propria sulla pagina: si leggono nella discussione.
  app.eventBus.on("annotationlayerrendered", async ({ pageNumber, source }) => {
    const page = await app.pdfDoc?.getPage(pageNumber);
    if (!page) return;
    for (const a of await page.getAnnotations()) {
      if (a.inReplyTo && a.replyType !== "Group") source.div.querySelector(`[data-annotation-id="${a.id}"]`)?.setAttribute("hidden", "");
    }
  });
  app.refreshComments = refresh;
  document.querySelector('[aria-controls="comments"]').addEventListener("click", () => guard(refresh));
  search.addEventListener("input", render);

  function render() {
    const q = search.value.trim().toLowerCase();
    const match = (c) => !q || [c.text, c.author, t(TYPE_LABEL[c.subtype] || c.subtype)].some((s) => s.toLowerCase().includes(q)) || c.replies.some(match);
    const shown = data.filter(match);
    const total = data.reduce((n, c) => n + 1 + countReplies(c), 0);
    count.textContent = total ? String(total) : "";
    list.replaceChildren();
    if (!shown.length) {
      list.append(el("p", { class: "empty" }, data.length ? t("No comments match the search.") : t("No comments yet. Add a note, highlight text or draw on the page.")));
      return;
    }
    let lastPage = 0;
    for (const c of shown) {
      if (c.page !== lastPage) {
        list.append(el("div", { class: "cm-page" }, t("Page {n}", { n: c.page })));
        lastPage = c.page;
      }
      list.append(card(c));
    }
  }
  const countReplies = (c) => c.replies.reduce((n, r) => n + 1 + countReplies(r), 0);

  function card(c, depth = 0) {
    const when = c.date ? c.date.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }) : "";
    const box = el(
      "div",
      { class: `cm-card${depth ? " reply" : ""}`, role: "listitem", tabindex: 0 },
      el("div", { class: "cm-head" },
        el("span", { class: "cm-dot", style: `background:${colorCss(c.color)}` }),
        el("strong", {}, c.author || t("Anonymous")),
        el("small", {}, depth ? when : `${t(TYPE_LABEL[c.subtype] || c.subtype)} · ${when}`)),
      c.text ? el("p", { class: "cm-text" }, c.text) : el("p", { class: "cm-text muted" }, t("(no text)")),
      el("div", { class: "cm-tools" },
        el("button", { type: "button", class: "link small", onclick: (e) => (e.stopPropagation(), guard(() => reply(c))) }, t("Reply")),
        el("button", { type: "button", class: "link small", onclick: (e) => (e.stopPropagation(), guard(() => editText(c))) }, t("Edit")),
        el("button", { type: "button", class: "link small danger", onclick: (e) => (e.stopPropagation(), guard(() => remove(c))) }, t("Delete")))
    );
    const go = () => {
      app.viewer.scrollPageIntoView({ pageNumber: c.page, destArray: [null, { name: "XYZ" }, c.rect[0] - 40, c.rect[3] + 60, null] });
      list.querySelectorAll(".cm-card.active").forEach((x) => x.classList.remove("active"));
      box.classList.add("active");
    };
    box.addEventListener("click", go);
    box.addEventListener("keydown", (e) => e.key === "Enter" && e.target === box && go());
    const wrap = el("div", { class: "cm-thread" }, box);
    for (const r of c.replies) wrap.append(card(r, depth + 1));
    return wrap;
  }

  async function reply(c) {
    const author = await askAuthor();
    if (!author) return;
    const v = await modal({ title: "Reply", intro: c.text ? `“${c.text.slice(0, 160)}”` : null, fields: [{ name: "text", label: "Reply", type: "textarea", required: true, autofocus: true }], okText: "Reply" });
    if (!v?.text.trim()) return;
    await app.applyEdit((doc, PDFLib) => {
      const parent = refOf(PDFLib, c.id);
      const loc = parent && locate(doc, parent, PDFLib);
      if (!loc) throw new Error(t("Comment not found in the document."));
      const r = c.rect;
      const ref = doc.context.register(noteDict(doc, PDFLib, { rect: [r[0], r[3] - 20, r[0] + 20, r[3]], text: v.text.trim(), author, irt: parent, color: c.color ? c.color.map((x) => x / 255) : undefined }));
      loc.page.node.addAnnot(ref);
    }, { label: "Reply" });
    toast(t("Reply added."), "success");
  }

  async function editText(c) {
    const v = await modal({ title: "Edit comment", fields: [{ name: "text", label: "Text", type: "textarea", value: c.text, autofocus: true }], okText: "Save" });
    if (!v) return;
    await app.applyEdit((doc, PDFLib) => {
      const ref = refOf(PDFLib, c.id);
      const dict = ref && doc.context.lookup(ref);
      if (!dict) throw new Error(t("Comment not found in the document."));
      dict.set(PDFLib.PDFName.of("Contents"), PDFLib.PDFHexString.fromText(v.text));
      dict.set(PDFLib.PDFName.of("M"), PDFLib.PDFString.fromDate(new Date()));
      // le caselle di testo mostrano il contenuto: l'aspetto vecchio va rigenerato dal lettore
      if (c.subtype === "FreeText") dict.delete(PDFLib.PDFName.of("AP"));
    }, { label: "Edit comment" });
  }

  async function remove(c) {
    const n = countReplies(c);
    const ok = await modal({ title: "Delete comment", intro: n ? t("Delete this comment and its {n} replies?", { n }) : "Delete this comment?", okText: "Delete" });
    if (!ok) return;
    const ids = [];
    const walk = (x) => (ids.push(x.id), x.replies.forEach(walk));
    walk(c);
    await app.applyEdit((doc, PDFLib) => {
      for (const id of ids) {
        const ref = refOf(PDFLib, id);
        const loc = ref && locate(doc, ref, PDFLib);
        if (!loc) continue;
        const popup = doc.context.lookup(ref)?.get(PDFLib.PDFName.of("Popup"));
        loc.annots.remove(loc.index);
        if (popup) {
          const p = locate(doc, popup, PDFLib);
          if (p) p.annots.remove(p.index);
        }
      }
    }, { label: "Delete comment" });
  }

  async function addNote() {
    app.requireDoc();
    const author = await askAuthor();
    if (!author) return;
    const [pick] = await app.pickRects({ title: "Click where to put the note", defaultSize: [22, 22], color: "#e0a800", fill: "rgba(255,200,0,.25)" });
    if (!pick) return;
    const v = await modal({ title: "New note", fields: [{ name: "text", label: "Text", type: "textarea", required: true, autofocus: true }], okText: "Add" });
    if (!v?.text.trim()) return;
    await app.applyEdit((doc, PDFLib) => {
      const page = doc.getPage(pick.pageIndex);
      const [x1, , , y2] = pick.rect;
      page.node.addAnnot(doc.context.register(noteDict(doc, PDFLib, { rect: [x1, y2 - 22, x1 + 22, y2], text: v.text.trim(), author })));
    }, { label: "Note" });
    toast(t("Note added."), "success");
  }

  async function exportList() {
    app.requireDoc();
    if (!data.length) await refresh();
    if (!data.length) return toast(t("No comments yet. Add a note, highlight text or draw on the page."));
    const lines = [`${t("Comments")} – ${app.state.name}`, ""];
    const out = (c, ind) => {
      const when = c.date ? c.date.toLocaleString() : "";
      lines.push(`${ind}[${t("Page {n}", { n: c.page })}] ${t(TYPE_LABEL[c.subtype] || c.subtype)} – ${c.author || t("Anonymous")} – ${when}`);
      if (c.text) lines.push(...c.text.split("\n").map((l) => ind + "    " + l));
      c.replies.forEach((r) => out(r, ind + "    ↳ "));
    };
    data.forEach((c) => (out(c, ""), lines.push("")));
    await saveBytes(new TextEncoder().encode(lines.join("\r\n")), `${baseName(app.state.name)}-${t("comments")}.txt`, { mime: "text/plain" });
  }

  return { refresh };
}
