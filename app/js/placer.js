// Selezione di aree sulle pagine (firma, timbri, forme, redazione, ritaglio...).
// Restituisce rettangoli in coordinate PDF: [{pageIndex, rect: [x1, y1, x2, y2]}].
import { t, el } from "./ui.js";
import { viewportRect } from "./lib.js";

export function pickRects(app, { title = "Drag on the page to choose the area", multi = false, initial = [], defaultSize = null, color = "#2563eb", fill = "rgba(37,99,235,.15)", labeled = false } = {}) {
  app.requireDoc();
  return new Promise(async (resolve) => {
    await app.commitEditors();
    const container = document.getElementById("viewerContainer");
    const marks = [...initial];
    let drag = null;

    const bar = el(
      "div",
      { class: "placer-bar", role: "status" },
      el("span", {}, t(title)),
      multi ? el("span", { class: "count" }, "") : null,
      multi ? el("button", { class: "primary", onclick: () => finish(marks) }, t("Apply")) : null,
      multi ? el("button", { onclick: () => { marks.pop(); redrawAll(); } }, t("Remove last")) : null,
      el("button", { onclick: () => finish(null) }, t("Cancel"))
    );
    document.body.append(bar);
    document.body.classList.add("placing");

    const pageViewOf = (idx) => app.viewer.getPageView(idx);
    const wrapperOf = (pageDiv) => pageDiv.querySelector(".canvasWrapper") || pageDiv;

    function boxFor(pageDiv, pxRect, mark = null) {
      const wrap = wrapperOf(pageDiv);
      const [x1, y1, x2, y2] = pxRect;
      const box = el("div", {
        class: "placer-mark" + (labeled && mark ? " labeled" : ""),
        style: `left:${wrap.offsetLeft + Math.min(x1, x2)}px;top:${wrap.offsetTop + Math.min(y1, y2)}px;width:${Math.abs(x2 - x1)}px;height:${Math.abs(y2 - y1)}px;border-color:${color};background:${fill};--mark:${color}`,
      });
      if (labeled && mark) {
        // etichetta con numero e nome del campo, più pulsante per scartare solo questa area
        const n = marks.indexOf(mark) + 1;
        box.append(
          el("span", { class: "pm-tag" }, el("b", {}, String(n)), mark.label ? " " + mark.label : ""),
          el("button", { type: "button", class: "pm-del", title: t("Remove"), "aria-label": t("Remove"), onclick: (e) => { e.stopPropagation(); marks.splice(marks.indexOf(mark), 1); redrawAll(); } }, "×")
        );
      }
      return box;
    }
    function redraw(pageIndex) {
      const pv = pageViewOf(pageIndex);
      if (!pv?.div) return;
      pv.div.querySelectorAll(".placer-mark").forEach((m) => m.remove());
      for (const m of marks.filter((m) => m.pageIndex === pageIndex)) pv.div.append(boxFor(pv.div, viewportRect(pv.viewport, m.rect), m));
    }
    function redrawAll() {
      document.querySelectorAll(".placer-mark").forEach((m) => m.remove());
      new Set(marks.map((m) => m.pageIndex)).forEach(redraw);
      const c = bar.querySelector(".count");
      if (c) c.textContent = t("{n} areas", { n: marks.length });
    }
    const onRendered = ({ pageNumber }) => redraw(pageNumber - 1);
    app.eventBus.on("pagerendered", onRendered);

    function local(e, pageDiv) {
      const r = wrapperOf(pageDiv).getBoundingClientRect();
      return [Math.max(0, Math.min(r.width, e.clientX - r.left)), Math.max(0, Math.min(r.height, e.clientY - r.top))];
    }

    function onDown(e) {
      const pageDiv = e.target.closest?.(".page");
      if (!pageDiv || e.button !== 0 || e.target.closest(".pm-del")) return;
      e.preventDefault();
      e.stopPropagation();
      const [x, y] = local(e, pageDiv);
      drag = { pageDiv, pageIndex: +pageDiv.dataset.pageNumber - 1, x, y, box: boxFor(pageDiv, [x, y, x, y]) };
      pageDiv.append(drag.box);
      container.setPointerCapture?.(e.pointerId);
    }
    function onMove(e) {
      if (!drag) return;
      e.preventDefault();
      const [x, y] = local(e, drag.pageDiv);
      const nb = boxFor(drag.pageDiv, [drag.x, drag.y, x, y]);
      drag.box.replaceWith(nb);
      drag.box = nb;
      drag.x2 = x;
      drag.y2 = y;
    }
    function onUp(e) {
      if (!drag) return;
      e.preventDefault();
      const d = drag;
      drag = null;
      d.box.remove();
      const pv = pageViewOf(d.pageIndex);
      let [x1, y1, x2, y2] = [d.x, d.y, d.x2 ?? d.x, d.y2 ?? d.y];
      if (Math.abs(x2 - x1) < 5 && Math.abs(y2 - y1) < 5) {
        if (!defaultSize) return;
        const s = pv.viewport.scale;
        const [w, h] = [defaultSize[0] * s, defaultSize[1] * s];
        [x1, y1, x2, y2] = [x1 - w / 2, y1 - h / 2, x1 + w / 2, y1 + h / 2];
      }
      const [ax, ay] = pv.viewport.convertToPdfPoint(x1, y1);
      const [bx, by] = pv.viewport.convertToPdfPoint(x2, y2);
      const rect = [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)];
      marks.push({ pageIndex: d.pageIndex, rect, from: [ax, ay], to: [bx, by] });
      if (!multi) return finish(marks);
      redrawAll();
    }
    function onKey(e) {
      if (e.key === "Escape") finish(null);
      if (e.key === "Enter" && multi) finish(marks);
    }
    function finish(result) {
      container.removeEventListener("pointerdown", onDown, true);
      container.removeEventListener("pointermove", onMove, true);
      container.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("keydown", onKey, true);
      app.eventBus.off("pagerendered", onRendered);
      document.querySelectorAll(".placer-mark").forEach((m) => m.remove());
      document.body.classList.remove("placing");
      bar.remove();
      resolve(result && result.length ? result : null);
    }
    redrawAll();
    container.addEventListener("pointerdown", onDown, true);
    container.addEventListener("pointermove", onMove, true);
    container.addEventListener("pointerup", onUp, true);
    window.addEventListener("keydown", onKey, true);
  });
}

/** Area di pagina (MediaBox) in pdf-lib, utile per i calcoli. */
export function pageBox(page) {
  const { x, y, width, height } = page.getMediaBox();
  return { x, y, width, height };
}
