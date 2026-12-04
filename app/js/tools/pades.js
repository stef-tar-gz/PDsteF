// Firma digitale con certificato (PAdES B-B, ETSI.CAdES.detached) e verifica delle firme.
// La firma è aggiunta come aggiornamento incrementale: i byte originali restano intatti,
// così le firme già presenti continuano a valere.
import { t, el, modal, toast, progress, confirmBox } from "../ui.js";
import { pickFiles, saveBytes } from "../platform.js";
import * as A from "../asn1.js";

// =================================================================== identità salvate sul dispositivo
// La chiave privata è conservata in IndexedDB come CryptoKey NON estraibile: si può usare per firmare
// ma nessuno script (nemmeno questa app) può leggerla o esportarla.
const DB = "pdstef-identities";
function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("ids", { keyPath: "id" });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function store(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction("ids", mode);
    const req = fn(tx.objectStore("ids"));
    tx.oncomplete = () => res(req?.result);
    tx.onerror = () => rej(tx.error);
  });
}
const listIdentities = () => store("readonly", (s) => s.getAll());
const saveIdentity = (idn) => store("readwrite", (s) => s.put(idn));
const deleteIdentity = (id) => store("readwrite", (s) => s.delete(id));

const TRUST_KEY = "pdstef.trustedCerts";
const trusted = () => new Set(JSON.parse(localStorage.getItem(TRUST_KEY) || "[]"));
const fingerprint = async (der) => A.hex(await A.digest("SHA-256", der));

function describe(idn) {
  const c = A.parseCert(idn.certs[0]);
  return `${A.nameText(c.subject)}${c.selfIssued ? " · " + t("self-signed") : " · " + A.nameText(c.issuer)} · ${t("valid until {d}", { d: c.notAfter.toLocaleDateString() })}`;
}

// =================================================================== scelta dell'identità
async function chooseIdentity() {
  const ids = await listIdentities();
  const options = [...ids.map((i) => [i.id, describe(i)]), ["__p12", t("Certificate file (.p12 / .pfx)…")], ["__new", t("Create a new personal digital ID…")]];
  const v = await modal({
    title: "Sign with certificate",
    intro: "A digital signature proves who signed and that the document has not been changed since. The signature is added without rewriting the original content.",
    fields: [
      { name: "id", label: "Digital ID", type: "select", options, value: ids[0]?.id || "__p12" },
      { name: "reason", label: "Reason (optional)", value: "" },
      { name: "location", label: "Place (optional)", value: "" },
      { name: "visible", label: "Show the signature on the page", type: "checkbox", value: true },
    ],
    okText: "Continue",
  });
  if (!v) return null;
  let idn;
  if (v.id === "__p12") idn = await fromP12();
  else if (v.id === "__new") idn = await newIdentity();
  else idn = ids.find((i) => i.id === v.id);
  if (!idn) return null;
  return { idn, opts: v };
}

async function fromP12() {
  const [f] = await pickFiles({ accept: ".p12,.pfx,application/x-pkcs12" });
  if (!f) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const v = await modal({
      title: "Certificate password",
      intro: attempt ? t("Wrong password, try again.") : f.name,
      fields: [
        { name: "pw", label: "Password", type: "password", autocomplete: "off" },
        { name: "remember", label: "Remember this digital ID on this device (the private key cannot be exported)", type: "checkbox", value: false },
      ],
      okText: "Open",
    });
    if (!v) return null;
    try {
      const { key, certs } = await A.openPkcs12(f.bytes, v.pw);
      const idn = { id: "p12-" + (await fingerprint(certs[0])).slice(0, 16), key, certs, created: Date.now() };
      if (v.remember) await saveIdentity(idn);
      return idn;
    } catch (e) {
      if (e.message !== "BAD_PASSWORD" && !/ASN\.1|PKCS#12/.test(e.message)) throw e;
      if (/PKCS#12/.test(e.message)) throw new Error(t("This file does not contain a usable certificate and private key."));
    }
  }
  throw new Error(t("Wrong password."));
}

async function newIdentity() {
  const v = await modal({
    title: "New personal digital ID",
    intro: "Creates a self-signed certificate kept on this device. It is fine for internal use: whoever receives the document must trust it explicitly. For legally qualified signatures (eIDAS) use the certificate of a qualified provider.",
    fields: [
      { name: "name", label: "Full name", required: true, value: localStorage.getItem("pdstef.author") || "" },
      { name: "org", label: "Organization (optional)" },
      { name: "email", label: "Email (optional)", type: "email" },
    ],
    okText: "Create",
  });
  if (!v) return null;
  const { key, certs } = await A.createSelfSigned(v);
  const idn = { id: "self-" + (await fingerprint(certs[0])).slice(0, 16), key, certs, created: Date.now() };
  await saveIdentity(idn);
  toast(t("Digital ID created and saved on this device."), "success");
  return idn;
}

// =================================================================== firma
export async function signDigitally(app) {
  app.requireDoc();
  const L = app.PDFLib;
  const bytes = await app.getCurrentBytes();
  const doc = await L.PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true });
  if (doc.isEncrypted) throw new Error(t("Encrypted documents cannot be signed here: remove the password first."));
  const empty = emptySignatureFields(doc, L);
  const pick = await chooseIdentity();
  if (!pick) return;
  const { idn, opts } = pick;
  const cert = A.parseCert(idn.certs[0]);
  if (cert.notAfter < new Date()) throw new Error(t("The certificate expired on {d}.", { d: cert.notAfter.toLocaleDateString() }));

  // dove: campo firma vuoto esistente, area scelta sulla pagina o firma invisibile
  let target = null;
  if (empty.length) {
    const v = await modal({
      title: "Signature field",
      fields: [{ name: "f", label: "Sign in", type: "select", options: [...empty.map((f, i) => [String(i), f.name]), ["new", t("A new area")]], value: "0" }],
      okText: "Continue",
    });
    if (!v) return;
    if (v.f !== "new") target = { field: empty[+v.f] };
  }
  if (!target && opts.visible) {
    const marks = await app.pickRects({ title: "Drag to choose where the signature goes", defaultSize: [190, 56] });
    if (!marks) return;
    target = { pageIndex: marks[0].pageIndex, rect: marks[0].rect };
  }
  const pr = progress("Signing");
  try {
    const out = await signPdf(bytes, L, idn, { ...opts, target, name: A.nameText(cert.subject) });
    await app.replaceBytes(out, { label: "Digital signature" });
  } finally {
    pr.close();
  }
  toast(t("Document signed. Save it to keep the signature: any later change made outside form filling will invalidate it."), "success", 7000);
}

function emptySignatureFields(doc, L) {
  const out = [];
  for (const f of doc.getForm().getFields()) {
    if (!(f instanceof L.PDFSignature)) continue;
    if (f.acroField.dict.get(L.PDFName.of("V"))) continue;
    const w = f.acroField.getWidgets()[0];
    out.push({ name: f.getName(), ref: f.ref, widget: w });
  }
  return out;
}

const pdfDate = (d) => {
  const p = (n) => String(Math.abs(n)).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  return `D:${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${off >= 0 ? "+" : "-"}${p(Math.floor(Math.abs(off) / 60))}'${p(Math.abs(off) % 60)}'`;
};

/** Firma i byte di un PDF con un aggiornamento incrementale. */
export async function signPdf(bytes, L, idn, { reason = "", location = "", target = null, name = "" } = {}) {
  const { PDFName, PDFRef, PDFDict, PDFArray, PDFHexString, PDFNumber } = L;
  const N = (s) => PDFName.of(s);
  const doc = await L.PDFDocument.load(bytes, { updateMetadata: false });
  const ctx = doc.context;
  const look = (o) => (o instanceof PDFRef ? ctx.lookup(o) : o);
  const latin = new TextDecoder("latin1");
  const tail = latin.decode(bytes.subarray(Math.max(0, bytes.length - 2048)));
  const sx = /startxref\s+(\d+)/g;
  let m, prev = null;
  while ((m = sx.exec(tail))) prev = +m[1];
  if (prev == null) throw new Error(t("The file structure is damaged: cannot add a signature."));
  const atPrev = latin.decode(bytes.subarray(prev, prev + 4096));
  const xrefStream = !atPrev.startsWith("xref");
  const sizeMatch = xrefStream ? /\/Size\s+(\d+)/.exec(atPrev) : /trailer\s*<<[\s\S]*?\/Size\s+(\d+)/.exec(latin.decode(bytes.subarray(prev, Math.min(bytes.length, prev + (1 << 23)))));
  let next = Math.max(ctx.largestObjectNumber + 1, sizeMatch ? +sizeMatch[1] : 0);
  const alloc = () => PDFRef.of(next++);
  const changed = new Map(); // "n g" → {ref, obj}
  const touch = (ref, obj) => changed.set(`${ref.objectNumber} ${ref.generationNumber}`, { ref, obj });

  const sigRef = alloc();
  const now = new Date();
  const catalogRef = ctx.trailerInfo.Root;
  const catalog = doc.catalog;

  // AcroForm
  let acro = catalog.get(N("AcroForm"));
  let acroRef = acro instanceof PDFRef ? acro : null;
  acro = look(acro);
  if (!(acro instanceof PDFDict)) {
    acro = ctx.obj({});
    acroRef = alloc();
    ctx.assign(acroRef, acro);
    catalog.set(N("AcroForm"), acroRef);
    touch(catalogRef, catalog);
  }
  const markAcro = () => (acroRef ? touch(acroRef, acro) : touch(catalogRef, catalog));
  acro.set(N("SigFlags"), PDFNumber.of(3));
  markAcro();
  let fieldsVal = acro.get(N("Fields"));
  let fields = look(fieldsVal);
  if (!(fields instanceof PDFArray)) {
    fields = ctx.obj([]);
    acro.set(N("Fields"), fields);
    fieldsVal = fields;
  }

  // aspetto visibile
  const appearance = (w, h) => {
    const font = ctx.obj({ Type: "Font", Subtype: "Type1", BaseFont: "Helvetica", Encoding: "WinAnsiEncoding" });
    const fontB = ctx.obj({ Type: "Font", Subtype: "Type1", BaseFont: "Helvetica-Bold", Encoding: "WinAnsiEncoding" });
    const fRef = alloc(), fbRef = alloc();
    ctx.assign(fRef, font);
    ctx.assign(fbRef, fontB);
    const esc = (s) => s.replace(/[^\x20-\x7e\xa0-\xff]/g, "?").replace(/[\\()]/g, (c) => "\\" + c);
    const lines = [
      [t("Digitally signed by"), false],
      [name, true],
      [t("Date: {d}", { d: now.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }) }), false],
      ...(reason ? [[t("Reason: {r}", { r: reason }), false]] : []),
      ...(location ? [[t("Place: {p}", { p: location }), false]] : []),
    ];
    const lh = Math.min(h / (lines.length + 0.3), 14);
    const fs = lh * 0.78;
    let ops = `q 0.17 0.36 0.67 RG 0.6 w 0.97 0.98 1 rg 0.5 0.5 ${w - 1} ${h - 1} re B Q\nq 1 0 0 1 0 0 cm\n0.17 0.36 0.67 rg 2.2 2.2 ${Math.max(2, w * 0.012)} ${h - 4.4} re f\nBT\n`;
    lines.forEach(([s, bold], i) => {
      const size = bold ? fs * 1.12 : fs * (i === 0 ? 0.85 : 1);
      ops += `/${bold ? "FB" : "F1"} ${size.toFixed(2)} Tf ${bold ? "0.1 0.1 0.12" : "0.25 0.27 0.3"} rg 1 0 0 1 ${(w * 0.012 + 7).toFixed(2)} ${(h - lh * (i + 1) + (lh - fs) / 2).toFixed(2)} Tm (${esc(s)}) Tj\n`;
    });
    ops += "ET Q";
    const ap = ctx.stream(ops, { Type: "XObject", Subtype: "Form", BBox: [0, 0, w, h], Resources: { Font: { F1: fRef, FB: fbRef } } });
    const apRef = alloc();
    ctx.assign(apRef, ap);
    return apRef;
  };

  let widgetRef;
  if (target?.field) {
    const fieldRef = target.field.ref;
    const field = look(fieldRef);
    field.set(N("V"), sigRef);
    touch(fieldRef, field);
    const w = target.field.widget;
    const rect = w.getRectangle();
    if (rect.width > 1 && rect.height > 1) {
      const wRef = w.dict === field ? fieldRef : ctx.getObjectRef(w.dict);
      w.dict.set(N("AP"), ctx.obj({ N: appearance(rect.width, rect.height) }));
      if (wRef) touch(wRef, w.dict);
    }
    widgetRef = fieldRef;
  } else {
    const pageIndex = target?.pageIndex ?? 0;
    const page = doc.getPage(pageIndex);
    const r = target?.rect ? [Math.min(target.rect[0], target.rect[2]), Math.min(target.rect[1], target.rect[3]), Math.max(target.rect[0], target.rect[2]), Math.max(target.rect[1], target.rect[3])] : [0, 0, 0, 0];
    const existing = new Set(doc.getForm().getFields().map((f) => f.getName()));
    let k = 1;
    while (existing.has(`Signature${k}`)) k++;
    const widget = ctx.obj({ Type: "Annot", Subtype: "Widget", FT: "Sig", F: 132, Rect: r, P: page.ref });
    widget.set(N("T"), PDFHexString.fromText(`Signature${k}`));
    widget.set(N("V"), sigRef);
    const w = r[2] - r[0], h = r[3] - r[1];
    widget.set(N("AP"), ctx.obj({ N: appearance(Math.max(w, 1), Math.max(h, 1)) }));
    widgetRef = alloc();
    ctx.assign(widgetRef, widget);
    const annotsVal = page.node.get(N("Annots"));
    if (annotsVal instanceof PDFRef) {
      look(annotsVal).push(widgetRef);
      touch(annotsVal, look(annotsVal));
    } else {
      if (annotsVal instanceof PDFArray) annotsVal.push(widgetRef);
      else page.node.set(N("Annots"), ctx.obj([widgetRef]));
      touch(page.ref, page.node);
    }
    fields.push(widgetRef);
    if (fieldsVal instanceof PDFRef) touch(fieldsVal, fields);
    else markAcro();
  }

  // dizionario della firma, scritto a mano per conoscere la posizione di /Contents e /ByteRange
  const certLen = idn.certs.reduce((s, c) => s + c.length, 0);
  const sigBytes = Math.ceil((certLen + 3000) / 1024) * 1024;
  const placeholder = "0".repeat(sigBytes * 2);
  const BR = "/ByteRange [0 0000000000 0000000000 0000000000]";
  const str = (s) => PDFHexString.fromText(s).toString();
  const sigObj =
    `${sigRef.objectNumber} 0 obj\n<</Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.CAdES.detached ${BR} /Contents <${placeholder}> /M ${str(pdfDate(now))}` +
    `${name ? " /Name " + str(name) : ""}${reason ? " /Reason " + str(reason) : ""}${location ? " /Location " + str(location) : ""} /Prop_Build <</App <</Name /PDsteF>>>>>>\nendobj\n`;

  // aggiornamento incrementale
  const enc = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
  const parts = [];
  let pos = bytes.length;
  const offsets = [];
  const push = (b) => {
    parts.push(b);
    pos += b.length;
  };
  if (bytes[bytes.length - 1] !== 10 && bytes[bytes.length - 1] !== 13) push(enc("\n"));
  const sigOffset = pos;
  offsets.push([sigRef.objectNumber, 0, pos]);
  push(enc(sigObj));
  for (const { ref, obj } of changed.values()) writeObj(ref, obj);
  for (const [r, o] of ctx.enumerateIndirectObjects()) if (r.objectNumber >= sigRef.objectNumber + 1 && !changed.has(`${r.objectNumber} ${r.generationNumber}`)) writeObj(r, o);
  function writeObj(ref, obj) {
    offsets.push([ref.objectNumber, ref.generationNumber, pos]);
    const body = new Uint8Array(obj.sizeInBytes());
    obj.copyBytesInto(body, 0);
    push(enc(`${ref.objectNumber} ${ref.generationNumber} obj\n`));
    push(body);
    push(enc("\nendobj\n"));
  }
  const info = ctx.trailerInfo.Info;
  const idArr = look(ctx.trailerInfo.ID);
  const id0 = idArr instanceof PDFArray ? idArr.get(0).toString() : `<${A.hex(crypto.getRandomValues(new Uint8Array(16)))}>`;
  const ids = `[${id0} <${A.hex(crypto.getRandomValues(new Uint8Array(16)))}>]`;
  const size = () => Math.max(next, ...offsets.map((o) => o[0] + 1));
  const xrefPos = pos;
  if (!xrefStream) {
    offsets.sort((a, b) => a[0] - b[0]);
    let s = "xref\n";
    for (let i = 0; i < offsets.length; ) {
      let j = i;
      while (j + 1 < offsets.length && offsets[j + 1][0] === offsets[j][0] + 1) j++;
      s += `${offsets[i][0]} ${j - i + 1}\n`;
      for (let k = i; k <= j; k++) s += `${String(offsets[k][2]).padStart(10, "0")} ${String(offsets[k][1]).padStart(5, "0")} n \n`;
      i = j + 1;
    }
    s += `trailer\n<</Size ${size()} /Root ${catalogRef.toString()}${info ? " /Info " + info.toString() : ""} /ID ${ids} /Prev ${prev}>>\nstartxref\n${xrefPos}\n%%EOF\n`;
    push(enc(s));
  } else {
    const xNum = next++;
    offsets.push([xNum, 0, xrefPos]);
    offsets.sort((a, b) => a[0] - b[0]);
    const index = [];
    const rows = [];
    for (let i = 0; i < offsets.length; ) {
      let j = i;
      while (j + 1 < offsets.length && offsets[j + 1][0] === offsets[j][0] + 1) j++;
      index.push(offsets[i][0], j - i + 1);
      for (let k = i; k <= j; k++) {
        const [, g, o] = offsets[k];
        rows.push(1, (o >>> 24) & 255, (o >>> 16) & 255, (o >>> 8) & 255, o & 255, (g >> 8) & 255, g & 255);
      }
      i = j + 1;
    }
    const data = Uint8Array.from(rows);
    push(enc(`${xNum} 0 obj\n<</Type /XRef /Size ${size()} /W [1 4 2] /Index [${index.join(" ")}] /Root ${catalogRef.toString()}${info ? " /Info " + info.toString() : ""} /ID ${ids} /Prev ${prev} /Length ${data.length}>>\nstream\n`));
    push(data);
    push(enc(`\nendstream\nendobj\nstartxref\n${xrefPos}\n%%EOF\n`));
  }
  const out = A.concat(bytes, ...parts);

  // ByteRange e firma
  const cStart = sigOffset + sigObj.indexOf("/Contents <") + 10; // posizione di "<"
  const cEnd = cStart + placeholder.length + 2;
  const br = `/ByteRange [0 ${cStart} ${cEnd} ${out.length - cEnd}`.padEnd(BR.length - 1, " ") + "]";
  if (br.length !== BR.length) throw new Error("ByteRange overflow");
  out.set(enc(br), sigOffset + sigObj.indexOf(BR));
  const hash = await A.digest("SHA-256", A.concat(out.subarray(0, cStart), out.subarray(cEnd)));
  const cms = await A.signCms(idn, hash);
  if (cms.length > sigBytes) throw new Error("signature too large");
  out.set(enc(A.hex(cms)), cStart + 1);
  return out;
}

// =================================================================== verifica
/** Firme presenti nel documento (dall'ultima revisione). */
async function readSignatures(bytes, L) {
  const doc = await L.PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true });
  const { PDFName, PDFRef, PDFDict, PDFArray, PDFNumber } = L;
  const N = (s) => PDFName.of(s);
  const look = (o) => (o instanceof PDFRef ? doc.context.lookup(o) : o);
  const acro = look(doc.catalog.get(N("AcroForm")));
  const out = [];
  const seen = new Set();
  const walk = (arr, parentName, inheritedFT, depth = 0) => {
    if (!(arr instanceof PDFArray) || depth > 20) return;
    for (const r of arr.asArray()) {
      const f = look(r);
      if (!(f instanceof PDFDict) || seen.has(f)) continue;
      seen.add(f);
      const part = f.get(N("T"))?.decodeText?.();
      const name = [parentName, part].filter(Boolean).join(".");
      const ft = String(f.get(N("FT")) || inheritedFT || "");
      const v = look(f.get(N("V")));
      if (ft === "/Sig" && v instanceof PDFDict) {
        const brA = look(v.get(N("ByteRange")));
        const contents = v.get(N("Contents"));
        const s = (k) => v.get(N(k))?.decodeText?.() || "";
        out.push({
          name: name || t("Signature"),
          byteRange: brA instanceof PDFArray ? brA.asArray().map((x) => (look(x) instanceof PDFNumber ? look(x).asNumber() : 0)) : null,
          contents: contents?.asBytes?.() || null,
          subFilter: String(v.get(N("SubFilter")) || "").slice(1),
          signerName: s("Name"),
          reason: s("Reason"),
          location: s("Location"),
          when: v.get(N("M"))?.decodeDate?.() || null,
        });
      }
      walk(look(f.get(N("Kids"))), name, ft, depth + 1);
    }
  };
  if (acro instanceof PDFDict) walk(look(acro.get(N("Fields"))), "", "");
  return out;
}

async function verifyOne(sig, bytes) {
  const r = { ...sig, problems: [], notes: [] };
  const br = sig.byteRange;
  if (!br || br.length !== 4 || !sig.contents) {
    r.status = "invalid";
    r.problems.push(t("The signature data is incomplete."));
    return r;
  }
  const [a, b, c, d] = br;
  const end = c + d;
  if (a !== 0 || c > bytes.length || end > bytes.length || b > c) {
    r.status = "invalid";
    r.problems.push(t("The signed byte range does not match the file."));
    return r;
  }
  // il "buco" deve contenere esattamente /Contents
  if (bytes[b] !== 0x3c || bytes[c - 1] !== 0x3e) r.problems.push(t("The signed byte range is unusual (possible manipulation)."));
  // revisioni successive alla firma
  const after = new TextDecoder("latin1").decode(bytes.subarray(end));
  r.laterRevisions = (after.match(/%%EOF/g) || []).length;
  r.coversAll = !after.trim();
  r.signedLength = end;
  if (sig.subFilter === "adbe.x509.rsa_sha1") {
    r.status = "unknown";
    r.problems.push(t("Old signature format (adbe.x509.rsa_sha1): verification not supported."));
    return r;
  }
  let cms;
  try {
    let der = sig.contents;
    // tolgo gli zeri di riempimento
    const len = A.parse(der).end;
    der = der.subarray(0, len);
    cms = A.readCms(der);
  } catch (e) {
    r.status = "invalid";
    r.problems.push(t("The signature cannot be read."));
    return r;
  }
  r.cms = cms;
  const signer = cms.signer;
  r.signer = signer;
  if (!signer) {
    r.status = "invalid";
    r.problems.push(t("The signer's certificate is missing."));
    return r;
  }
  const signed = A.concat(bytes.subarray(a, a + b), bytes.subarray(c, end));
  const dig = await A.digest(cms.digestAlg, signed);
  let integrity;
  if (cms.signedAttrs) integrity = !!cms.messageDigest && A.sameBytes(cms.messageDigest, dig) && (await A.verifyWith(signer, cms.sigAlg, cms.sigParams, cms.signedAttrs, cms.signature, cms.digestAlg));
  else integrity = await A.verifyWith(signer, cms.sigAlg, cms.sigParams, signed, cms.signature, cms.digestAlg);
  r.integrity = integrity;
  r.time = cms.timestamp || sig.when || cms.signingTime || null;
  r.timestamped = !!cms.timestamp;
  // catena dei certificati
  const chain = [signer];
  let cur = signer;
  r.chainOk = true;
  for (let i = 0; i < 8 && !cur.selfIssued; i++) {
    const iss = cms.certs.find((x) => A.sameBytes(x.subjectRaw, cur.issuerRaw) && x !== cur);
    if (!iss) break;
    if (!(await A.certSignedBy(cur, iss))) r.chainOk = false;
    chain.push(iss);
    cur = iss;
  }
  if (cur.selfIssued && !(await A.certSignedBy(cur, cur))) r.chainOk = false;
  r.chain = chain;
  r.complete = cur.selfIssued;
  const trust = trusted();
  r.fingerprints = await Promise.all(chain.map((x) => fingerprint(x.der)));
  r.trusted = r.fingerprints.some((f) => trust.has(f));
  const at = r.time || new Date();
  if (at < signer.notBefore || at > signer.notAfter) r.problems.push(t("The certificate was not valid at the time of signing."));
  else if (new Date() > signer.notAfter) r.notes.push(t("The certificate has expired since signing (the signature remains valid if made before)."));
  if (!r.chainOk) r.problems.push(t("The certificate chain is not valid."));
  if (!integrity) r.status = "invalid";
  else if (r.problems.length) r.status = "warn";
  else r.status = r.trusted ? "valid" : "unknown";
  if (integrity && !r.trusted) r.notes.push(signer.selfIssued ? t("Self-signed certificate: the identity is declared by the signer, not confirmed by an authority.") : t("The certificate authority is not in your trusted list."));
  if (!r.coversAll) r.notes.push(t("The document was changed after this signature ({n} later revisions): form filling and comments are usually allowed, other changes are not.", { n: r.laterRevisions }));
  return r;
}

const ICON = { valid: "✓", unknown: "?", warn: "!", invalid: "✕" };
const TITLE = { valid: "Valid signature", unknown: "Valid signature, unknown identity", warn: "Signature with problems", invalid: "Invalid signature" };

export async function verifySignatures(app, { quiet = false } = {}) {
  app.requireDoc();
  const bytes = await app.getCurrentBytes();
  const sigs = await readSignatures(bytes, app.PDFLib);
  if (!sigs.length) {
    if (!quiet) toast(t("This document has no digital signatures."), "info");
    return [];
  }
  const results = [];
  for (const s of sigs) results.push(await verifyOne(s, bytes));
  if (quiet) return results;
  showResults(app, results, bytes);
  return results;
}

function showResults(app, results, bytes) {
  const fmt = (d) => (d ? d.toLocaleString() : "—");
  const list = el("ul", { class: "a11y-list sig-list" }, results.map((r) => {
    const s = r.signer;
    const details = el("div", { class: "sig-details" },
      el("strong", {}, `${t(TITLE[r.status])} — ${s ? A.nameText(s.subject) : r.signerName || r.name}`),
      el("p", {}, [t("Signed on {d}", { d: fmt(r.time) }), r.timestamped ? t("(trusted timestamp)") : "", r.reason ? "· " + t("Reason: {r}", { r: r.reason }) : "", r.location ? "· " + t("Place: {p}", { p: r.location }) : ""].filter(Boolean).join(" ")),
      r.integrity != null ? el("p", {}, r.integrity ? t("The signed content has not been altered.") : t("The signed content was altered after signing, or the signature is damaged.")) : null,
      ...r.problems.map((p) => el("p", { class: "bad" }, p)),
      ...r.notes.map((p) => el("p", {}, p)),
      s ? el("p", { class: "muted" }, `${t("Issued by")}: ${A.nameText(s.issuer)} · ${t("Valid")}: ${s.notBefore.toLocaleDateString()} – ${s.notAfter.toLocaleDateString()} · ${t("Field")}: ${r.name}`) : null,
      el("div", { class: "sig-actions" },
        r.integrity && !r.trusted && r.chain ? el("button", { type: "button", onclick: async (e) => {
          const root = r.chain[r.chain.length - 1];
          const ok = await confirmBox(t("Trust this certificate?"), t("From now on, signatures made with certificates issued by “{n}” will be shown as valid on this device. Do it only if you have checked who the certificate belongs to (fingerprint SHA-256: {f}).", { n: A.nameText(root.subject), f: r.fingerprints[r.fingerprints.length - 1].slice(0, 32) + "…" }), t("Trust"));
          if (!ok) return;
          const set = trusted();
          set.add(r.fingerprints[r.fingerprints.length - 1]);
          localStorage.setItem(TRUST_KEY, JSON.stringify([...set]));
          e.target.closest("dialog")?.close();
          await verifySignatures(app);
        } }, t("Trust this certificate")) : null,
        s ? el("button", { type: "button", onclick: () => saveBytes(s.der, `${A.nameText(s.subject).replace(/[^\w.-]+/g, "_")}.cer`, { mime: "application/pkix-cert" }) }, t("Export certificate")) : null,
        !r.coversAll ? el("button", { type: "button", onclick: async (e) => {
          e.target.closest("dialog")?.close();
          await app.openDocument({ name: `${app.baseName}-${t("signed version")}.pdf`, bytes: bytes.slice(0, r.signedLength) });
        } }, t("Open the signed version")) : null));
    return el("li", { class: r.status === "valid" ? "pass" : r.status === "invalid" ? "fail" : r.status === "warn" ? "warn" : "manual" }, el("span", { class: "a11y-ico" }, ICON[r.status]), details);
  }));
  const bad = results.filter((r) => r.status === "invalid").length;
  const summary = el("div", { class: `a11y-summary ${bad ? "bad" : results.every((r) => r.status === "valid") ? "good" : "meh"}` },
    el("strong", {}, bad ? t("{n} invalid signatures", { n: bad }) : t("{n} signatures, content intact", { n: results.length })),
    el("span", {}, t("Checks: integrity of the signed bytes, signature, certificate chain and validity dates. Revocation (CRL/OCSP) is not checked.")));
  modal({ title: "Digital signatures", body: el("div", {}, summary, list), wide: true, okText: "Close", cancelText: null });
}

/** Gestione delle identità digitali salvate. */
export async function manageIdentities() {
  const ids = await listIdentities();
  if (!ids.length) return toast(t("No digital IDs saved on this device."), "info");
  const v = await modal({
    title: "Digital IDs on this device",
    intro: "The private keys are stored in this browser and cannot be exported. Removing an ID does not affect documents already signed.",
    fields: [
      { name: "id", label: "Digital ID", type: "select", options: ids.map((i) => [i.id, describe(i)]) },
      { name: "action", label: "Action", type: "select", options: [["export", t("Export public certificate (.cer)")], ["delete", t("Remove from this device")]], value: "export" },
    ],
    okText: "OK",
  });
  if (!v) return;
  const idn = ids.find((i) => i.id === v.id);
  if (v.action === "delete") {
    if (!(await confirmBox(t("Remove digital ID?"), t("You will no longer be able to sign with it on this device."), t("Remove")))) return;
    await deleteIdentity(v.id);
    toast(t("Digital ID removed."), "success");
  } else await saveBytes(idn.certs[0], `${A.nameText(A.parseCert(idn.certs[0]).subject).replace(/[^\w.-]+/g, "_")}.cer`, { mime: "application/pkix-cert" });
}

/** Al primo caricamento di un documento firmato: verifica silenziosa e avviso. */
export async function signatureNotice(app) {
  try {
    const res = await verifySignatures(app, { quiet: true });
    if (!res.length) return;
    const bad = res.filter((r) => r.status === "invalid").length;
    const names = [...new Set(res.map((r) => (r.signer ? A.nameText(r.signer.subject) : r.signerName)).filter(Boolean))].join(", ");
    toast(bad ? t("Warning: {n} of the digital signatures are NOT valid. Fill & Sign → Verify signatures.", { n: bad }) : t("Digitally signed by {n}. Fill & Sign → Verify signatures for details.", { n: names }), bad ? "error" : "info", 7000);
  } catch (e) {
    console.warn(e);
  }
}
