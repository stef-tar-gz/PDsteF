// Aiuti per provare l'app dalla console (non pubblicato: test-fixtures è escluso dal deploy).
// Uso: const T = await import('/test-fixtures/devtest.js'); await T.open(bytes, 'nome.pdf');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const { app } = await import("/js/app.js");

/** Compila la prossima finestra di dialogo (campi per nome) e preme OK (o Annulla). */
export async function answer(vals = {}, ok = true) {
  for (let i = 0; i < 100 && !document.querySelector("dialog.modal[open]:not(.progress)"); i++) await sleep(50);
  const d = document.querySelector("dialog.modal[open]:not(.progress)");
  if (!d) throw new Error("nessuna finestra aperta");
  for (const [k, v] of Object.entries(vals)) {
    const f = d.querySelector(`[name="${k}"]`);
    if (!f) throw new Error("campo mancante: " + k);
    if (f.type === "checkbox") f.checked = v;
    else f.value = v;
    f.dispatchEvent(new Event("input", { bubbles: true }));
    f.dispatchEvent(new Event("change", { bubbles: true }));
  }
  const title = d.querySelector("h2").textContent;
  d.querySelector(ok ? ".actions button.primary" : ".actions button[value=cancel]").click();
  return title;
}

/** Clic (o trascinamento) su una pagina, in frazioni della pagina (0..1). */
export async function place(pageIndex, fx, fy, fx2 = null, fy2 = null) {
  for (let i = 0; i < 60 && !document.body.classList.contains("placing"); i++) await sleep(50);
  const pv = app.viewer.getPageView(pageIndex);
  pv.div.scrollIntoView({ block: "center" });
  await sleep(100);
  const w = pv.div.querySelector(".canvasWrapper").getBoundingClientRect();
  const at = (x, y) => ({ clientX: w.left + w.width * x, clientY: w.top + w.height * y, bubbles: true, button: 0, pointerId: 1 });
  const target = pv.div.querySelector(".canvasWrapper");
  target.dispatchEvent(new PointerEvent("pointerdown", at(fx, fy)));
  if (fx2 != null) target.dispatchEvent(new PointerEvent("pointermove", at(fx2, fy2)));
  target.dispatchEvent(new PointerEvent("pointerup", at(fx2 ?? fx, fy2 ?? fy)));
  await sleep(50);
}

/** Preme "Applica" nella barra di selezione aree. */
export async function applyPlacer() {
  await sleep(50);
  document.querySelector(".placer-bar button.primary")?.click();
}

export async function open(bytes, name = "test.pdf") {
  app.markDirty(false);
  await app.openDocument({ name, bytes });
  await sleep(900);
}

/** Avvia uno strumento [data-tool] senza attendere la fine (le finestre vanno gestite con answer/place). */
export function tool(name) {
  const b = document.querySelector(`[data-tool="${name}"]`);
  if (!b) throw new Error("strumento mancante: " + name);
  b.click();
}

/** Attende che un'operazione di modifica abbia ricaricato il documento. */
export async function settle(ms = 1200) {
  await sleep(ms);
}

export const bytes = () => app.getCurrentBytes();
export const pdfLib = () => app.PDFLib;
