// Cifratura PDF standard AES-256 (ISO 32000-2, gestore di sicurezza Standard, V=5 R=6) con WebCrypto.
// Si applica a un PDFDocument di pdf-lib subito prima del salvataggio.
import { PDFLib } from "./lib.js";

const { PDFDict, PDFArray, PDFString, PDFHexString, PDFStream, PDFRawStream, PDFName } = PDFLib;
const subtle = crypto.subtle;
const enc = new TextEncoder();

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

async function aesCbc(keyBytes, iv, data, { pad = true } = {}) {
  const key = await subtle.importKey("raw", keyBytes, "AES-CBC", false, ["encrypt"]);
  const out = new Uint8Array(await subtle.encrypt({ name: "AES-CBC", iv }, key, data));
  // Per i dati multipli di 16 senza padding basta scartare l'ultimo blocco (proprietà di CBC).
  return pad ? out : out.slice(0, data.length);
}

/** Algoritmo 2.B (hash per R6). */
async function hash2B(password, salt, udata = new Uint8Array(0)) {
  let K = new Uint8Array(await subtle.digest("SHA-256", concat(password, salt, udata)));
  for (let i = 0; ; ) {
    const unit = concat(password, K, udata);
    const K1 = new Uint8Array(unit.length * 64);
    for (let j = 0; j < 64; j++) K1.set(unit, j * unit.length);
    const E = await aesCbc(K.slice(0, 16), K.slice(16, 32), K1, { pad: false });
    let mod = 0;
    for (let j = 0; j < 16; j++) mod += E[j];
    const alg = ["SHA-256", "SHA-384", "SHA-512"][mod % 3];
    K = new Uint8Array(await subtle.digest(alg, E));
    i++;
    if (i >= 64 && E[E.length - 1] <= i - 32) break;
  }
  return K.slice(0, 32);
}

/** Bit di permesso (numerazione della specifica, 1-based). */
export const PERM = { print: 3, modify: 4, copy: 5, annotate: 6, fillForms: 9, accessibility: 10, assemble: 11, printHigh: 12 };

/**
 * Cifra il documento. Dopo la chiamata il documento va salvato con
 * doc.save({ useObjectStreams: false, updateFieldAppearances: false }).
 */
export async function encryptDocument(doc, { userPassword = "", ownerPassword = "", permissions = {} }) {
  await doc.flush();
  const ctx = doc.context;
  const upw = enc.encode(userPassword.normalize("NFKC")).slice(0, 127);
  const opw = enc.encode((ownerPassword || userPassword || hex(rand(16))).normalize("NFKC")).slice(0, 127);
  const fileKey = rand(32);

  let P = 0xfffff0c0; // bit riservati a 1
  for (const [name, bit] of Object.entries(PERM)) if (permissions[name] !== false) P |= 1 << (bit - 1);
  P |= 0;

  const uvs = rand(8), uks = rand(8);
  const U = concat(await hash2B(upw, uvs), uvs, uks);
  const UE = await aesCbc(await hash2B(upw, uks), new Uint8Array(16), fileKey, { pad: false });
  const ovs = rand(8), oks = rand(8);
  const O = concat(await hash2B(opw, ovs, U), ovs, oks);
  const OE = await aesCbc(await hash2B(opw, oks, U), new Uint8Array(16), fileKey, { pad: false });
  const permsPlain = new Uint8Array(16);
  new DataView(permsPlain.buffer).setInt32(0, P, true);
  permsPlain.set([0xff, 0xff, 0xff, 0xff, 0x54 /* T */, 0x61, 0x64, 0x62], 4);
  permsPlain.set(rand(4), 12);
  const Perms = (await aesCbc(fileKey, new Uint8Array(16), permsPlain, { pad: false })).slice(0, 16); // ECB = CBC con IV nullo su un blocco

  const encryptBytes = async (data) => {
    const iv = rand(16);
    return concat(iv, await aesCbc(fileKey, iv, data));
  };

  // Cifra stringhe e stream di tutti gli oggetti indiretti.
  const encryptStringsIn = async (obj) => {
    if (obj instanceof PDFDict) {
      for (const [k, v] of obj.entries()) {
        const r = await encryptValue(v);
        if (r) obj.set(k, r);
      }
    } else if (obj instanceof PDFArray) {
      for (let i = 0; i < obj.size(); i++) {
        const r = await encryptValue(obj.get(i));
        if (r) obj.set(i, r);
      }
    }
  };
  const encryptValue = async (v) => {
    if (v instanceof PDFString || v instanceof PDFHexString) return PDFHexString.of(hex(await encryptBytes(v.asBytes())));
    if (v instanceof PDFDict || v instanceof PDFArray) await encryptStringsIn(v);
    return null;
  };

  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (obj instanceof PDFStream) {
      const type = obj.dict.get(PDFName.of("Type"));
      // Gli stream di xref e di oggetti del file originale sono già stati scompattati da pdf-lib:
      // lasciarli significherebbe scrivere dati in chiaro non referenziati.
      if (type === PDFName.of("XRef") || type === PDFName.of("ObjStm")) {
        ctx.delete(ref);
        continue;
      }
      await encryptStringsIn(obj.dict);
      const data = obj.getContents();
      ctx.assign(ref, PDFRawStream.of(obj.dict, await encryptBytes(data)));
    } else if (obj instanceof PDFString || obj instanceof PDFHexString) {
      ctx.assign(ref, PDFHexString.of(hex(await encryptBytes(obj.asBytes()))));
    } else {
      await encryptStringsIn(obj);
    }
  }

  const H = (b) => PDFHexString.of(hex(b));
  const encryptDict = ctx.obj({
    Filter: "Standard",
    V: 5,
    R: 6,
    Length: 256,
    CF: { StdCF: { AuthEvent: "DocOpen", CFM: "AESV3", Length: 32 } },
    StmF: "StdCF",
    StrF: "StdCF",
    P,
    O: H(O),
    U: H(U),
    OE: H(OE),
    UE: H(UE),
    Perms: H(Perms),
  });
  encryptDict.set(PDFName.of("EncryptMetadata"), ctx.obj(true));
  ctx.trailerInfo.Encrypt = ctx.register(encryptDict);
  if (!ctx.trailerInfo.ID) {
    const id = H(rand(16));
    ctx.trailerInfo.ID = ctx.obj([id, id]);
  }
}

// =====================================================================================
// Decifratura (gestore di sicurezza Standard: RC4 40/128 bit, AES-128, AES-256 — R2…R6).
// =====================================================================================

/** MD5 (RFC 1321): WebCrypto non lo offre, ma serve per le revisioni R2–R4. */
export function md5(bytes) {
  const K = new Uint32Array(64).map((_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));
  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const len = bytes.length;
  const padLen = ((len + 8) >> 6) * 64 + 64;
  const buf = new Uint8Array(padLen);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(padLen - 8, (len * 8) >>> 0, true);
  dv.setUint32(padLen - 4, Math.floor(len / 0x20000000), true);
  let [a0, b0, c0, d0] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  for (let off = 0; off < padLen; off += 64) {
    let [a, b, c, d] = [a0, b0, c0, d0];
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) (f = (b & c) | (~b & d)), (g = i);
      else if (i < 32) (f = (d & b) | (~d & c)), (g = (5 * i + 1) % 16);
      else if (i < 48) (f = b ^ c ^ d), (g = (3 * i + 5) % 16);
      else (f = c ^ (b | ~d)), (g = (7 * i) % 16);
      const tmp = d;
      d = c;
      c = b;
      const x = (a + f + K[i] + dv.getUint32(off + g * 4, true)) | 0;
      const s = S[(i >> 4) * 4 + (i % 4)];
      b = (b + ((x << s) | (x >>> (32 - s)))) | 0;
      a = tmp;
    }
    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }
  const out = new DataView(new ArrayBuffer(16));
  [a0, b0, c0, d0].forEach((v, i) => out.setUint32(i * 4, v, true));
  return new Uint8Array(out.buffer);
}

export function rc4(key, data) {
  const s = new Uint8Array(256).map((_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = new Uint8Array(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

async function aesCbcDecrypt(keyBytes, iv, data) {
  const key = await subtle.importKey("raw", keyBytes, "AES-CBC", false, ["decrypt"]);
  return new Uint8Array(await subtle.decrypt({ name: "AES-CBC", iv }, key, data));
}
/** AES-CBC senza padding: aggiunge un blocco di padding valido così WebCrypto accetta i dati. */
async function aesCbcDecryptNoPad(keyBytes, iv, data) {
  const padBlock = await aesCbc(keyBytes, data.slice(-16), new Uint8Array(16).fill(16), { pad: false });
  return aesCbcDecrypt(keyBytes, iv, concat(data, padBlock));
}

const PAD = new Uint8Array([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08, 0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c,
  0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);
const pad32 = (pw) => concat(pw.slice(0, 32), PAD.slice(0, 32 - Math.min(32, pw.length)));
const latin1 = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
const eq = (a, b, n = Math.min(a.length, b.length)) => {
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
};

async function hashR5(password, salt, udata = new Uint8Array(0)) {
  return new Uint8Array(await subtle.digest("SHA-256", concat(password, salt, udata)));
}

/** Calcola la chiave del file (algoritmi 2, 2.A) verificando la password. Restituisce null se errata. */
async function fileKeyFor(e, password) {
  const { R, O, U, P, ID0, n, encryptMetadata } = e;
  if (R >= 5) {
    const pw = enc.encode(password.normalize("NFKC")).slice(0, 127);
    const h = R === 6 ? hash2B : hashR5;
    if (eq(await h(pw, U.slice(32, 40)), U, 32)) return aesCbcDecryptNoPad(await h(pw, U.slice(40, 48)), new Uint8Array(16), e.UE);
    const U48 = U.slice(0, 48);
    if (eq(await h(pw, O.slice(32, 40), U48), O, 32)) return aesCbcDecryptNoPad(await h(pw, O.slice(40, 48), U48), new Uint8Array(16), e.OE);
    return null;
  }
  const keyFromUser = (upw) => {
    const pbytes = new Uint8Array(4);
    new DataView(pbytes.buffer).setInt32(0, P, true);
    let k = md5(concat(pad32(upw), O, pbytes, ID0, R >= 4 && !encryptMetadata ? new Uint8Array([255, 255, 255, 255]) : new Uint8Array(0)));
    if (R >= 3) for (let i = 0; i < 50; i++) k = md5(k.slice(0, n));
    return k.slice(0, n);
  };
  const checkUser = (key) => {
    if (R === 2) return eq(rc4(key, PAD), U, 32);
    let x = rc4(key, md5(concat(PAD, ID0)));
    for (let i = 1; i <= 19; i++) x = rc4(key.map((b) => b ^ i), x);
    return eq(x, U, 16);
  };
  const pw = latin1(password);
  let key = keyFromUser(pw);
  if (checkUser(key)) return key;
  // Password del proprietario (algoritmo 7): ricava la password utente da /O.
  let ok = md5(pad32(pw));
  if (R >= 3) for (let i = 0; i < 50; i++) ok = md5(ok);
  ok = ok.slice(0, n);
  let upw = O.slice(0, 32);
  if (R === 2) upw = rc4(ok, upw);
  else for (let i = 19; i >= 0; i--) upw = rc4(ok.map((b) => b ^ i), upw);
  key = keyFromUser(upw);
  return checkUser(key) ? key : null;
}

/**
 * Rimuove la cifratura da un PDFDocument caricato con { ignoreEncryption: true }.
 * Restituisce false se la password è errata. Lancia un errore se il gestore non è supportato.
 */
export async function decryptDocument(doc, password = "") {
  const ctx = doc.context;
  const encRef = ctx.trailerInfo.Encrypt;
  const E = ctx.lookup(encRef);
  if (!(E instanceof PDFDict)) return true;
  const num = (k, d = 0) => E.lookup(PDFName.of(k))?.asNumber?.() ?? d;
  const bytesOf = (k) => E.lookup(PDFName.of(k))?.asBytes?.() || new Uint8Array(0);
  const filter = E.lookup(PDFName.of("Filter"))?.toString();
  if (filter !== "/Standard") throw new Error("Unsupported security handler: " + filter);
  const V = num("V");
  const R = num("R");
  let cfm = V >= 4 ? "/V2" : "RC4";
  let strCfm = cfm;
  if (V >= 4) {
    const cf = E.lookup(PDFName.of("CF"));
    const method = (name) => {
      const n = E.lookup(PDFName.of(name))?.toString() || "/Identity";
      if (n === "/Identity") return "/None";
      return cf?.lookup(PDFName.of(n.slice(1)))?.lookup(PDFName.of("CFM"))?.toString() || "/None";
    };
    cfm = method("StmF");
    strCfm = method("StrF");
  }
  const idArr = ctx.trailerInfo.ID ? ctx.lookup(ctx.trailerInfo.ID) : null;
  const ID0 = idArr instanceof PDFArray ? idArr.lookup(0).asBytes() : new Uint8Array(0);
  const em = E.lookup(PDFName.of("EncryptMetadata"));
  const info = {
    R,
    O: bytesOf("O"),
    U: bytesOf("U"),
    OE: bytesOf("OE"),
    UE: bytesOf("UE"),
    P: num("P") | 0,
    ID0,
    n: R === 2 ? 5 : Math.max(5, Math.min(16, num("Length", 40) / 8)),
    encryptMetadata: !(em && em.toString() === "false"),
  };
  const fileKey = await fileKeyFor(info, password);
  if (!fileKey) return false;

  const objKey = (ref, aes) => {
    if (R >= 5) return fileKey;
    const extra = new Uint8Array([ref.objectNumber & 255, (ref.objectNumber >> 8) & 255, (ref.objectNumber >> 16) & 255, ref.generationNumber & 255, (ref.generationNumber >> 8) & 255]);
    return md5(concat(fileKey, extra, aes ? latin1("sAlT") : new Uint8Array(0))).slice(0, Math.min(fileKey.length + 5, 16));
  };
  const decryptWith = async (method, ref, data) => {
    if (method === "/None") return data;
    if (method === "/AESV2" || method === "/AESV3") {
      if (data.length < 32 || data.length % 16) return data.length <= 16 ? new Uint8Array(0) : data;
      const key = objKey(ref, true);
      try {
        return await aesCbcDecrypt(key, data.slice(0, 16), data.slice(16));
      } catch {
        return aesCbcDecryptNoPad(key, data.slice(0, 16), data.slice(16));
      }
    }
    return rc4(objKey(ref, false), data);
  };

  const walk = async (obj, ref) => {
    const fix = async (v) => (v instanceof PDFString || v instanceof PDFHexString ? PDFHexString.of(hex(await decryptWith(strCfm, ref, v.asBytes()))) : (await walk(v, ref), null));
    if (obj instanceof PDFDict) {
      for (const [k, v] of obj.entries()) {
        const r = await fix(v);
        if (r) obj.set(k, r);
      }
    } else if (obj instanceof PDFArray) {
      for (let i = 0; i < obj.size(); i++) {
        const r = await fix(obj.get(i));
        if (r) obj.set(i, r);
      }
    }
  };

  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (ref === encRef || obj === E) continue;
    if (obj instanceof PDFStream) {
      const type = obj.dict.get(PDFName.of("Type"));
      if (type === PDFName.of("XRef")) continue;
      await walk(obj.dict, ref);
      if (type === PDFName.of("Metadata") && !info.encryptMetadata) continue;
      ctx.assign(ref, PDFRawStream.of(obj.dict, await decryptWith(cfm, ref, obj.getContents())));
    } else if (obj instanceof PDFString || obj instanceof PDFHexString) {
      ctx.assign(ref, PDFHexString.of(hex(await decryptWith(strCfm, ref, obj.asBytes()))));
    } else await walk(obj, ref);
  }
  delete ctx.trailerInfo.Encrypt;
  ctx.delete(encRef);
  return true;
}
