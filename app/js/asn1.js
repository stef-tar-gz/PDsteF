// ASN.1 DER, certificati X.509, PKCS#12 (.p12/.pfx) e firme CMS: il minimo per firmare e verificare PDF.
// La crittografia vera (RSA, ECDSA, AES, SHA, PBKDF2) è quella del browser (WebCrypto);
// qui ci sono solo i formati e i cifrari "vecchi" dei .p12 che WebCrypto non ha (3DES, RC2).

const subtle = globalThis.crypto.subtle;

// =================================================================== DER: lettura
/** Nodo: {tag, cls, cons, num, hs, vs, ve, end, kids?, buf}. Supporta anche la lunghezza indefinita (BER). */
export function parse(buf, pos = 0) {
  const hs = pos;
  const tag = buf[pos++];
  let num = tag & 0x1f;
  if (num === 0x1f) {
    num = 0;
    let b;
    do {
      b = buf[pos++];
      num = num * 128 + (b & 0x7f);
    } while (b & 0x80);
  }
  let len = buf[pos++];
  let indefinite = false;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0) indefinite = true;
    else {
      len = 0;
      for (let i = 0; i < n; i++) len = len * 256 + buf[pos++];
    }
  }
  const node = { tag, cls: tag >> 6, cons: !!(tag & 0x20), num, hs, vs: pos, buf };
  if (indefinite) {
    node.kids = [];
    while (!(buf[pos] === 0 && buf[pos + 1] === 0)) {
      const k = parse(buf, pos);
      node.kids.push(k);
      pos = k.end;
    }
    node.ve = pos;
    node.end = pos + 2;
    return node;
  }
  node.ve = pos + len;
  node.end = node.ve;
  if (node.end > buf.length) throw new Error("ASN.1: truncated data");
  if (node.cons) {
    node.kids = [];
    for (let p = node.vs; p < node.ve; ) {
      const k = parse(buf, p);
      node.kids.push(k);
      p = k.end;
    }
  }
  return node;
}
export const value = (n) => n.buf.subarray(n.vs, n.ve);
export const raw = (n) => n.buf.subarray(n.hs, n.end);
/** Contenuto di OCTET/BIT STRING anche se spezzato in parti (BER costruito). */
export function octets(n) {
  if (!n.cons) return value(n);
  return concat(...n.kids.map(octets));
}
export function readOid(n) {
  const b = value(n);
  const out = [Math.floor(b[0] / 40), b[0] % 40];
  let v = 0;
  for (let i = 1; i < b.length; i++) {
    v = v * 128 + (b[i] & 0x7f);
    if (!(b[i] & 0x80)) out.push(v), (v = 0);
  }
  return out.join(".");
}
export function readInt(n) {
  const b = value(n);
  let v = 0;
  for (const x of b) v = v * 256 + x;
  return v;
}
export function readTime(n) {
  const s = new TextDecoder().decode(value(n));
  const m = (n.tag === 0x17 ? /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?/ : /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?/).exec(s);
  if (!m) return null;
  let y = +m[1];
  if (m[1].length === 2) y += y < 50 ? 2000 : 1900;
  return new Date(Date.UTC(y, +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)));
}
const readStr = (n) => (n.tag === 0x1e ? String.fromCharCode(...[...value(n)].reduce((a, _, i, b) => (i % 2 ? a : a.concat((b[i] << 8) | b[i + 1])), [])) : new TextDecoder().decode(value(n)));

// =================================================================== DER: scrittura
export function concat(...parts) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, o), (o += p.length);
  return out;
}
function lenBytes(n) {
  if (n < 128) return [n];
  const b = [];
  while (n) b.unshift(n & 255), (n = Math.floor(n / 256));
  return [0x80 | b.length, ...b];
}
export const tlv = (tag, ...content) => {
  const c = concat(...content);
  return concat(Uint8Array.from([tag, ...lenBytes(c.length)]), c);
};
export const SEQ = (...c) => tlv(0x30, ...c);
export const SET = (...c) => tlv(0x31, ...c);
/** SET OF in DER: elementi ordinati per codifica. */
export const SETOF = (...c) => {
  const s = [...c].sort((a, b) => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
    return a.length - b.length;
  });
  return tlv(0x31, ...s);
};
export const OCT = (b) => tlv(0x04, b);
export const NULL = () => Uint8Array.from([5, 0]);
export const UTF8 = (s) => tlv(0x0c, new TextEncoder().encode(s));
export const PRINTABLE = (s) => tlv(0x13, new TextEncoder().encode(s));
export const EXPLICIT = (n, ...c) => tlv(0xa0 + n, ...c);
export const BITSTR = (b) => tlv(0x03, Uint8Array.of(0), b);
export const BOOL = (v) => Uint8Array.from([1, 1, v ? 0xff : 0]);
export function INT(v) {
  let b;
  if (v instanceof Uint8Array) b = v;
  else {
    const a = [];
    do a.unshift(v & 255), (v = Math.floor(v / 256));
    while (v);
    b = Uint8Array.from(a);
  }
  let i = 0;
  while (i < b.length - 1 && b[i] === 0 && !(b[i + 1] & 0x80)) i++;
  b = b.subarray(i);
  if (b[0] & 0x80) b = concat(Uint8Array.of(0), b);
  return tlv(0x02, b);
}
export function OID(s) {
  const p = s.split(".").map(Number);
  const out = [p[0] * 40 + p[1]];
  for (const v of p.slice(2)) {
    const b = [];
    let x = v;
    do b.unshift(x & 0x7f), (x = Math.floor(x / 128));
    while (x);
    for (let i = 0; i < b.length - 1; i++) b[i] |= 0x80;
    out.push(...b);
  }
  return tlv(0x06, Uint8Array.from(out));
}
export function GENTIME(d) {
  const p = (n, l = 2) => String(n).padStart(l, "0");
  return tlv(0x18, new TextEncoder().encode(`${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`));
}
export function UTCTIME(d) {
  if (d.getUTCFullYear() >= 2050) return GENTIME(d);
  return tlv(0x17, GENTIME(d).subarray(4));
}

// =================================================================== identificatori
export const O = {
  data: "1.2.840.113549.1.7.1",
  signedData: "1.2.840.113549.1.7.2",
  encryptedData: "1.2.840.113549.1.7.6",
  contentType: "1.2.840.113549.1.9.3",
  messageDigest: "1.2.840.113549.1.9.4",
  signingTime: "1.2.840.113549.1.9.5",
  signingCertV2: "1.2.840.113549.1.9.16.2.47",
  signingCert: "1.2.840.113549.1.9.16.2.12",
  timeStampToken: "1.2.840.113549.1.9.16.2.14",
  tstInfo: "1.2.840.113549.1.9.16.1.4",
  localKeyId: "1.2.840.113549.1.9.21",
  friendlyName: "1.2.840.113549.1.9.20",
  rsa: "1.2.840.113549.1.1.1",
  rsaPss: "1.2.840.113549.1.1.10",
  ec: "1.2.840.10045.2.1",
  sha1: "1.3.14.3.2.26",
  sha256: "2.16.840.1.101.3.4.2.1",
  sha384: "2.16.840.1.101.3.4.2.2",
  sha512: "2.16.840.1.101.3.4.2.3",
  sha256Rsa: "1.2.840.113549.1.1.11",
  ecdsaSha256: "1.2.840.10045.4.3.2",
  x509Cert: "1.2.840.113549.1.9.22.1",
  keyBag: "1.2.840.113549.1.12.10.1.1",
  shroudedKeyBag: "1.2.840.113549.1.12.10.1.2",
  certBag: "1.2.840.113549.1.12.10.1.3",
  pbes2: "1.2.840.113549.1.5.13",
  pbkdf2: "1.2.840.113549.1.5.12",
};
const HASH_OF = {
  [O.sha1]: "SHA-1", [O.sha256]: "SHA-256", [O.sha384]: "SHA-384", [O.sha512]: "SHA-512",
  "1.2.840.113549.1.1.5": "SHA-1", "1.2.840.113549.1.1.11": "SHA-256", "1.2.840.113549.1.1.12": "SHA-384", "1.2.840.113549.1.1.13": "SHA-512",
  "1.2.840.10045.4.1": "SHA-1", "1.2.840.10045.4.3.2": "SHA-256", "1.2.840.10045.4.3.3": "SHA-384", "1.2.840.10045.4.3.4": "SHA-512",
};
const CURVES = { "1.2.840.10045.3.1.7": "P-256", "1.3.132.0.34": "P-384", "1.3.132.0.35": "P-521" };
const NAME_KEYS = { "2.5.4.3": "CN", "2.5.4.10": "O", "2.5.4.11": "OU", "2.5.4.6": "C", "2.5.4.7": "L", "2.5.4.8": "ST", "2.5.4.5": "serialNumber", "2.5.4.4": "SN", "2.5.4.42": "GN", "2.5.4.97": "orgId", "1.2.840.113549.1.9.1": "E", "2.5.4.12": "T" };

export const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
export const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
export const digest = async (alg, data) => new Uint8Array(await subtle.digest(alg, data));

// =================================================================== certificati X.509
export function parseName(n) {
  const out = {};
  for (const rdn of n.kids || []) for (const atv of rdn.kids || []) {
    const k = NAME_KEYS[readOid(atv.kids[0])] || readOid(atv.kids[0]);
    out[k] = out[k] ? out[k] + ", " + readStr(atv.kids[1]) : readStr(atv.kids[1]);
  }
  return out;
}
export const nameText = (nm) => nm.CN || [nm.GN, nm.SN].filter(Boolean).join(" ") || nm.O || nm.E || "?";

export function parseCert(der) {
  const c = parse(der);
  const tbs = c.kids[0];
  let i = 0;
  if (tbs.kids[0].tag === 0xa0) i++;
  const serial = tbs.kids[i];
  const issuer = tbs.kids[i + 2];
  const validity = tbs.kids[i + 3];
  const subject = tbs.kids[i + 4];
  const spki = tbs.kids[i + 5];
  const ext = tbs.kids.find((k) => k.tag === 0xa3);
  const exts = {};
  if (ext) for (const e of ext.kids[0].kids) {
    const id = readOid(e.kids[0]);
    exts[id] = octets(e.kids[e.kids.length - 1]);
  }
  const keyAlg = readOid(spki.kids[0].kids[0]);
  const curve = spki.kids[0].kids[1]?.tag === 6 ? CURVES[readOid(spki.kids[0].kids[1])] : null;
  let keyUsage = null;
  if (exts["2.5.29.15"]) {
    const bs = value(parse(exts["2.5.29.15"]));
    keyUsage = { digitalSignature: !!(bs[1] & 0x80), nonRepudiation: !!(bs[1] & 0x40), keyCertSign: !!(bs[1] & 0x04) };
  }
  let isCA = false;
  if (exts["2.5.29.19"]) {
    const bc = parse(exts["2.5.29.19"]);
    isCA = !!bc.kids?.[0] && bc.kids[0].tag === 1 && value(bc.kids[0])[0] !== 0;
  }
  return {
    der,
    tbs: raw(tbs),
    serial: raw(serial),
    serialHex: hex(value(serial)),
    issuerRaw: raw(issuer),
    subjectRaw: raw(subject),
    issuer: parseName(issuer),
    subject: parseName(subject),
    notBefore: readTime(validity.kids[0]),
    notAfter: readTime(validity.kids[1]),
    spki: raw(spki),
    keyAlg,
    curve,
    sigAlg: readOid(c.kids[1].kids[0]),
    sigAlgNode: c.kids[1],
    signature: value(c.kids[2]).subarray(1),
    keyUsage,
    isCA,
    selfIssued: sameBytes(raw(issuer), raw(subject)),
    ski: exts["2.5.29.14"] ? value(parse(exts["2.5.29.14"])) : null,
  };
}

/** Importa la chiave pubblica di un certificato per verificare con un dato algoritmo di firma. */
async function publicKeyFor(cert, sigAlgOid, sigParams, hashFallback) {
  const hash = HASH_OF[sigAlgOid] || hashFallback || "SHA-256";
  if (cert.keyAlg === O.ec) {
    const alg = { name: "ECDSA", namedCurve: cert.curve || "P-256" };
    return { key: await subtle.importKey("spki", cert.spki, alg, false, ["verify"]), params: { name: "ECDSA", hash }, ecdsa: true };
  }
  if (sigAlgOid === O.rsaPss) {
    const p = pssParams(sigParams);
    return { key: await subtle.importKey("spki", rsaSpki(cert), { name: "RSA-PSS", hash: p.hash }, false, ["verify"]), params: { name: "RSA-PSS", saltLength: p.salt } };
  }
  return { key: await subtle.importKey("spki", rsaSpki(cert), { name: "RSASSA-PKCS1-v1_5", hash }, false, ["verify"]), params: { name: "RSASSA-PKCS1-v1_5" } };
}
/** WebCrypto vuole rsaEncryption nella SPKI anche per chiavi marcate RSA-PSS. */
function rsaSpki(cert) {
  if (cert.keyAlg !== O.rsaPss) return cert.spki;
  const s = parse(cert.spki);
  return SEQ(SEQ(OID(O.rsa), NULL()), raw(s.kids[1]));
}
function pssParams(node) {
  const out = { hash: "SHA-1", salt: 20 };
  for (const k of node?.kids || []) {
    if (k.tag === 0xa0) out.hash = HASH_OF[readOid(k.kids[0].kids[0])] || "SHA-1";
    if (k.tag === 0xa2) out.salt = readInt(k.kids[0]);
  }
  return out;
}

/** Firma ECDSA: DER (r,s) → r||s grezzo per WebCrypto (e viceversa). */
function ecdsaDerToRaw(der, size) {
  const n = parse(der);
  const fix = (b) => {
    while (b.length > size && b[0] === 0) b = b.subarray(1);
    const out = new Uint8Array(size);
    out.set(b, size - b.length);
    return out;
  };
  return concat(fix(value(n.kids[0])), fix(value(n.kids[1])));
}
function ecdsaRawToDer(rawSig) {
  const h = rawSig.length / 2;
  return SEQ(INT(rawSig.subarray(0, h)), INT(rawSig.subarray(h)));
}
const curveSize = (c) => ({ "P-256": 32, "P-384": 48, "P-521": 66 })[c] || 32;

/** Verifica una firma (dati, firma DER/BIT, certificato del firmatario). */
export async function verifyWith(cert, sigAlgOid, sigParams, data, signature, hashFallback) {
  try {
    const { key, params, ecdsa } = await publicKeyFor(cert, sigAlgOid, sigParams, hashFallback);
    const sig = ecdsa ? ecdsaDerToRaw(signature, curveSize(cert.curve)) : signature;
    return await subtle.verify(params, key, sig, data);
  } catch (e) {
    console.warn("verify", e);
    return false;
  }
}
/** Il certificato `cert` è firmato da `issuer`? */
export const certSignedBy = (cert, issuer) => verifyWith(issuer, cert.sigAlg, cert.sigAlgNode.kids[1], cert.tbs, cert.signature);

// =================================================================== certificato auto-firmato
export async function createSelfSigned({ name, org = "", email = "", years = 5 }) {
  const keys = await subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256" }, true, ["sign", "verify"]);
  const spki = new Uint8Array(await subtle.exportKey("spki", keys.publicKey));
  const rdn = (oid, v, printable = false) => SET(SEQ(OID(oid), printable ? PRINTABLE(v) : UTF8(v)));
  const subject = SEQ(rdn("2.5.4.3", name), ...(org ? [rdn("2.5.4.10", org)] : []), ...(email ? [SET(SEQ(OID("1.2.840.113549.1.9.1"), tlv(0x16, new TextEncoder().encode(email))))] : []));
  const serial = crypto.getRandomValues(new Uint8Array(16));
  serial[0] &= 0x7f;
  serial[0] |= 0x10;
  const now = new Date(Date.now() - 60000);
  const end = new Date(now);
  end.setUTCFullYear(end.getUTCFullYear() + years);
  const keyBits = value(parse(spki).kids[1]).subarray(1);
  const ski = (await digest("SHA-1", keyBits)).subarray(0, 20);
  const ext = (oid, critical, v) => SEQ(OID(oid), ...(critical ? [BOOL(true)] : []), OCT(v));
  const sigAlg = SEQ(OID(O.sha256Rsa), NULL());
  const tbs = SEQ(
    EXPLICIT(0, INT(2)),
    INT(serial),
    sigAlg,
    subject,
    SEQ(UTCTIME(now), UTCTIME(end)),
    subject,
    spki,
    tlv(0xa3, SEQ(
      ext("2.5.29.19", true, SEQ()),
      ext("2.5.29.15", true, tlv(0x03, Uint8Array.of(6, 0xc0))), // digitalSignature + nonRepudiation
      ext("2.5.29.37", false, SEQ(OID("1.3.6.1.5.5.7.3.4"), OID("1.2.840.113583.1.1.5"))), // protezione email, documenti Adobe
      ext("2.5.29.14", false, OCT(ski))
    ))
  );
  const sig = new Uint8Array(await subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, tbs));
  const der = SEQ(tbs, sigAlg, BITSTR(sig));
  // chiave privata: la ri-importo non estraibile per conservarla sul dispositivo
  const pkcs8 = await subtle.exportKey("pkcs8", keys.privateKey);
  const key = await subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  return { key, certs: [der], pkcs8: new Uint8Array(pkcs8) };
}

// =================================================================== PKCS#12
/** Apre un file .p12/.pfx. Restituisce {key: CryptoKey, certs: [DER] (firmatario per primo)}. */
export async function openPkcs12(bytes, password) {
  const pfx = parse(bytes);
  const auth = pfx.kids[1];
  if (readOid(auth.kids[0]) !== O.data) throw new Error("PKCS#12: unsupported (public-key protected)");
  const safe = parse(octets(auth.kids[1].kids[0]));
  const keys = [];
  const certs = [];
  const handleBags = async (sc) => {
    for (const bag of sc.kids) {
      const id = readOid(bag.kids[0]);
      const val = bag.kids[1].kids[0];
      const attrs = bag.kids[2];
      let localId = null;
      for (const a of attrs?.kids || []) if (readOid(a.kids[0]) === O.localKeyId) localId = hex(octets(a.kids[1].kids[0]));
      if (id === O.certBag) {
        if (readOid(val.kids[0]) === O.x509Cert) certs.push({ der: octets(val.kids[1].kids[0]).slice(), localId });
      } else if (id === O.keyBag) keys.push({ pkcs8: raw(val).slice(), localId });
      else if (id === O.shroudedKeyBag) keys.push({ pkcs8: await decryptPbe(val.kids[0], octets(val.kids[1]), password), localId });
    }
  };
  for (const ci of safe.kids) {
    const type = readOid(ci.kids[0]);
    if (type === O.data) await handleBags(parse(octets(ci.kids[1].kids[0])));
    else if (type === O.encryptedData) {
      const eci = ci.kids[1].kids[0].kids[1];
      const content = eci.kids[2];
      const enc = content.cons ? octets(content) : value(content);
      await handleBags(parse(await decryptPbe(eci.kids[1], enc, password)));
    }
  }
  if (!keys.length) throw new Error("PKCS#12: no private key");
  if (!certs.length) throw new Error("PKCS#12: no certificate");
  const k = keys[0];
  // certificato del firmatario: stesso localKeyId, altrimenti quello che non è una CA
  const parsed = certs.map((c) => ({ ...c, info: parseCert(c.der) }));
  let leaf = parsed.find((c) => k.localId && c.localId === k.localId) || parsed.find((c) => !c.info.isCA) || parsed[0];
  const rest = parsed.filter((c) => c !== leaf);
  const key = await importPrivate(k.pkcs8, leaf.info);
  return { key, certs: [leaf.der, ...rest.map((c) => c.der)], pkcs8: k.pkcs8 };
}

export async function importPrivate(pkcs8, certInfo) {
  const alg = readOid(parse(pkcs8).kids[1].kids[0]);
  if (alg === O.ec) return subtle.importKey("pkcs8", pkcs8, { name: "ECDSA", namedCurve: certInfo.curve || "P-256" }, false, ["sign"]);
  if (alg === O.rsa || alg === O.rsaPss) {
    const fixed = alg === O.rsaPss ? SEQ(INT(0), SEQ(OID(O.rsa), NULL()), raw(parse(pkcs8).kids[2])) : pkcs8;
    return subtle.importKey("pkcs8", fixed, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  }
  throw new Error("Unsupported key type " + alg);
}

async function decryptPbe(algNode, data, password) {
  const oid = readOid(algNode.kids[0]);
  const params = algNode.kids[1];
  try {
    if (oid === O.pbes2) {
      const kdf = params.kids[0], scheme = params.kids[1];
      if (readOid(kdf.kids[0]) !== O.pbkdf2) throw new Error("unsupported KDF");
      const kp = kdf.kids[1];
      const salt = value(kp.kids[0]);
      const iter = readInt(kp.kids[1]);
      let prf = "SHA-1";
      for (const k of kp.kids.slice(2)) if (k.tag === 0x30) prf = { "1.2.840.113549.2.7": "SHA-1", "1.2.840.113549.2.9": "SHA-256", "1.2.840.113549.2.10": "SHA-384", "1.2.840.113549.2.11": "SHA-512" }[readOid(k.kids[0])] || "SHA-1";
      const encOid = readOid(scheme.kids[0]);
      const iv = value(scheme.kids[1]);
      const keyLen = { "2.16.840.1.101.3.4.1.2": 16, "2.16.840.1.101.3.4.1.22": 24, "2.16.840.1.101.3.4.1.42": 32, "1.2.840.113549.3.7": 24 }[encOid];
      if (!keyLen) throw new Error("unsupported cipher " + encOid);
      const base = await subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
      const keyBytes = new Uint8Array(await subtle.deriveBits({ name: "PBKDF2", salt, iterations: iter, hash: prf }, base, keyLen * 8));
      if (encOid === "1.2.840.113549.3.7") return unpad(des3Decrypt(keyBytes, iv, data));
      const key = await subtle.importKey("raw", keyBytes, "AES-CBC", false, ["decrypt"]);
      return new Uint8Array(await subtle.decrypt({ name: "AES-CBC", iv }, key, data));
    }
    // PBE di PKCS#12 (SHA-1): 3DES o RC2
    const salt = value(params.kids[0]);
    const iter = readInt(params.kids[1]);
    const pw = bmpPassword(password);
    const spec = {
      "1.2.840.113549.1.12.1.3": [24, "3des"], "1.2.840.113549.1.12.1.4": [16, "3des"],
      "1.2.840.113549.1.12.1.5": [16, "rc2"], "1.2.840.113549.1.12.1.6": [5, "rc2"],
    }[oid];
    if (!spec) throw new Error("unsupported PBE " + oid);
    const key = await pkcs12Kdf(pw, salt, iter, 1, spec[0]);
    const iv = await pkcs12Kdf(pw, salt, iter, 2, 8);
    if (spec[1] === "rc2") return unpad(rc2Decrypt(key, spec[0] * 8, iv, data));
    const k3 = spec[0] === 16 ? concat(key, key.subarray(0, 8)) : key;
    return unpad(des3Decrypt(k3, iv, data));
  } catch (e) {
    if (/unsupported/.test(e.message)) throw e;
    throw new Error("BAD_PASSWORD");
  }
}

function unpad(b) {
  const n = b[b.length - 1];
  if (!n || n > 16 || n > b.length) throw new Error("BAD_PASSWORD");
  for (let i = b.length - n; i < b.length; i++) if (b[i] !== n) throw new Error("BAD_PASSWORD");
  return b.subarray(0, b.length - n);
}

function bmpPassword(pw) {
  const out = new Uint8Array((pw.length + 1) * 2);
  for (let i = 0; i < pw.length; i++) out[i * 2] = pw.charCodeAt(i) >> 8, (out[i * 2 + 1] = pw.charCodeAt(i) & 255);
  return out;
}

/** RFC 7292, appendice B (SHA-1: u = 20, v = 64). */
async function pkcs12Kdf(pw, salt, iter, id, n) {
  const v = 64, u = 20;
  const D = new Uint8Array(v).fill(id);
  const fill = (src) => {
    if (!src.length) return new Uint8Array(0);
    const out = new Uint8Array(v * Math.ceil(src.length / v));
    for (let i = 0; i < out.length; i++) out[i] = src[i % src.length];
    return out;
  };
  let I = concat(fill(salt), fill(pw));
  const out = new Uint8Array(n);
  for (let done = 0; done < n; ) {
    let A = await digest("SHA-1", concat(D, I));
    for (let r = 1; r < iter; r++) A = await digest("SHA-1", A);
    out.set(A.subarray(0, Math.min(u, n - done)), done);
    done += u;
    if (done >= n) break;
    const B = fill(A).subarray(0, v);
    const next = new Uint8Array(I.length);
    for (let j = 0; j < I.length; j += v) {
      let carry = 1;
      for (let k = v - 1; k >= 0; k--) {
        const s = I[j + k] + B[k] + carry;
        next[j + k] = s & 255;
        carry = s >> 8;
      }
    }
    I = next;
  }
  return out;
}

// ------------------------------------------------------------------- DES / 3DES (solo decifratura CBC)
const PC1 = [57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36, 63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4];
const PC2 = [14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52, 31, 37, 47, 55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32];
const SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const IP = [58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40, 32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5, 63, 55, 47, 39, 31, 23, 15, 7];
const FP = [40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13, 53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27, 34, 2, 42, 10, 50, 18, 58, 26, 33, 1, 41, 9, 49, 17, 57, 25];
const E = [32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18, 19, 20, 21, 20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1];
const P = [16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22, 11, 4, 25];
const SBOX = [
  [14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8, 4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13],
  [15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5, 0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9],
  [10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1, 13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12],
  [7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9, 10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14],
  [2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6, 4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3],
  [12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8, 9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13],
  [4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6, 1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12],
  [13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2, 7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11],
];
const toBits = (b) => { const o = []; for (const x of b) for (let i = 7; i >= 0; i--) o.push((x >> i) & 1); return o; };
const fromBits = (bits) => { const o = new Uint8Array(bits.length / 8); bits.forEach((v, i) => (o[i >> 3] |= v << (7 - (i & 7)))); return o; };
const perm = (bits, table) => table.map((p) => bits[p - 1]);
function desSubkeys(key) {
  const k = perm(toBits(key), PC1);
  let C = k.slice(0, 28), D = k.slice(28);
  return SHIFTS.map((s) => {
    C = C.slice(s).concat(C.slice(0, s));
    D = D.slice(s).concat(D.slice(0, s));
    return perm(C.concat(D), PC2);
  });
}
function desBlock(block, subkeys, decrypt) {
  const b = perm(toBits(block), IP);
  let L = b.slice(0, 32), R = b.slice(32);
  for (let r = 0; r < 16; r++) {
    const k = subkeys[decrypt ? 15 - r : r];
    const x = perm(R, E).map((v, i) => v ^ k[i]);
    const out = [];
    for (let s = 0; s < 8; s++) {
      const c = x.slice(s * 6, s * 6 + 6);
      const v = SBOX[s][(c[0] << 5) | (c[5] << 4) | (c[1] << 3) | (c[2] << 2) | (c[3] << 1) | c[4]];
      out.push((v >> 3) & 1, (v >> 2) & 1, (v >> 1) & 1, v & 1);
    }
    const f = perm(out, P);
    [L, R] = [R, L.map((v, i) => v ^ f[i])];
  }
  return fromBits(perm(R.concat(L), FP));
}
export function desEncryptBlock(key, block) {
  return desBlock(block, desSubkeys(key), false);
}
function des3Decrypt(key, iv, data) {
  const k1 = desSubkeys(key.subarray(0, 8)), k2 = desSubkeys(key.subarray(8, 16)), k3 = desSubkeys(key.subarray(16, 24));
  const out = new Uint8Array(data.length);
  let prev = iv;
  for (let i = 0; i < data.length; i += 8) {
    const c = data.subarray(i, i + 8);
    const p = desBlock(desBlock(desBlock(c, k3, true), k2, false), k1, true);
    for (let j = 0; j < 8; j++) out[i + j] = p[j] ^ prev[j];
    prev = c;
  }
  return out;
}

// ------------------------------------------------------------------- RC2 (RFC 2268, solo decifratura CBC)
const PITABLE = Uint8Array.from(
  ("d978f9c419ddb5ed28e9fd794aa0d89dc67e37832b76538e624c6488448bfba2179a59f587b34f1361456d8d09817d32bd8f40eb86b77b0bf09521225c6b4e8254d66593ce60b21c7356c014a78cf1dc1275ca1f3bbee4d1423dd430a33cb6266fbf0eda4669075727f21d9bbc944303f811c7f690ef3ee706c3d52fc8661ed708e8eade8052eef784aa72ac354d6a2a961ad2715a1549744b9fd05e0418a4ecc2e0416e0f51cbcc2491af50a1f47039997c3a8523b8b47afc02365b25559731" +
    "2d5dfa98e38a92ae05df2910676cbac9d300e6cfe19ea82c6316013f58e289a90d38341bab33ffb0bb480c5fb9b1cd2ec5f3db47e5a59c770aa62068fe7fc1ad").match(/../g).map((h) => parseInt(h, 16))
);
export function rc2Decrypt(key, effBits, iv, data) {
  const T = key.length;
  const Lk = new Uint8Array(128);
  Lk.set(key);
  for (let i = T; i < 128; i++) Lk[i] = PITABLE[(Lk[i - 1] + Lk[i - T]) & 255];
  const T8 = Math.ceil(effBits / 8);
  const TM = 255 % 2 ** (8 + effBits - 8 * T8);
  Lk[128 - T8] = PITABLE[Lk[128 - T8] & TM];
  for (let i = 127 - T8; i >= 0; i--) Lk[i] = PITABLE[Lk[i + 1] ^ Lk[i + T8]];
  const K = new Uint16Array(64);
  for (let i = 0; i < 64; i++) K[i] = Lk[2 * i] | (Lk[2 * i + 1] << 8);
  const out = new Uint8Array(data.length);
  let prev = iv;
  const S = [1, 2, 3, 5];
  for (let off = 0; off < data.length; off += 8) {
    const c = data.subarray(off, off + 8);
    const R = [c[0] | (c[1] << 8), c[2] | (c[3] << 8), c[4] | (c[5] << 8), c[6] | (c[7] << 8)];
    let j = 63;
    const rmix = () => {
      for (let i = 3; i >= 0; i--) {
        R[i] = ((R[i] >>> S[i]) | (R[i] << (16 - S[i]))) & 0xffff;
        R[i] = (R[i] - K[j--] - (R[(i + 3) & 3] & R[(i + 2) & 3]) - (~R[(i + 3) & 3] & R[(i + 1) & 3])) & 0xffff;
      }
    };
    const rmash = () => {
      for (let i = 3; i >= 0; i--) R[i] = (R[i] - K[R[(i + 3) & 3] & 63]) & 0xffff;
    };
    for (let i = 0; i < 5; i++) rmix();
    rmash();
    for (let i = 0; i < 6; i++) rmix();
    rmash();
    for (let i = 0; i < 5; i++) rmix();
    for (let i = 0; i < 4; i++) {
      out[off + 2 * i] = (R[i] & 255) ^ prev[2 * i];
      out[off + 2 * i + 1] = (R[i] >> 8) ^ prev[2 * i + 1];
    }
    prev = c;
  }
  return out;
}

// =================================================================== CMS: firma (PAdES B-B) e lettura
/** Costruisce la firma CMS staccata per il digest SHA-256 dei dati firmati. */
export async function signCms({ key, certs }, contentDigest) {
  const leaf = parseCert(certs[0]);
  const ec = key.algorithm.name === "ECDSA";
  const certHash = await digest("SHA-256", certs[0]);
  const attrs = [
    SEQ(OID(O.contentType), SET(OID(O.data))),
    SEQ(OID(O.messageDigest), SET(OCT(contentDigest))),
    SEQ(OID(O.signingCertV2), SET(SEQ(SEQ(SEQ(OCT(certHash), SEQ(leaf.issuerRaw, leaf.serial)))))),
  ];
  const signedSet = SETOF(...attrs);
  const sigRaw = new Uint8Array(await crypto.subtle.sign(ec ? { name: "ECDSA", hash: "SHA-256" } : "RSASSA-PKCS1-v1_5", key, signedSet));
  const signature = ec ? ecdsaRawToDer(sigRaw) : sigRaw;
  const signedAttrsImplicit = concat(Uint8Array.of(0xa0), signedSet.subarray(1));
  const sha256Alg = SEQ(OID(O.sha256), NULL());
  const signerInfo = SEQ(
    INT(1),
    SEQ(leaf.issuerRaw, leaf.serial),
    sha256Alg,
    signedAttrsImplicit,
    ec ? SEQ(OID(O.ecdsaSha256)) : SEQ(OID(O.sha256Rsa), NULL()),
    OCT(signature)
  );
  const signedData = SEQ(INT(1), SET(sha256Alg), SEQ(OID(O.data)), tlv(0xa0, ...certs), SET(signerInfo));
  return SEQ(OID(O.signedData), EXPLICIT(0, signedData));
}

/** Legge una firma CMS (SignedData). */
export function readCms(der) {
  const ci = parse(der);
  if (readOid(ci.kids[0]) !== O.signedData) throw new Error("not a CMS SignedData");
  const sd = ci.kids[1].kids[0];
  let i = 2;
  const encap = sd.kids[i++];
  const certs = [];
  if (sd.kids[i]?.tag === 0xa0) {
    for (const c of sd.kids[i].kids) if (c.tag === 0x30) certs.push(parseCert(raw(c).slice()));
    i++;
  }
  if (sd.kids[i]?.tag === 0xa1) i++;
  const si = sd.kids[i].kids[0];
  let j = 1;
  const sid = si.kids[j++];
  const digestAlg = HASH_OF[readOid(si.kids[j++].kids[0])] || "SHA-256";
  let signedAttrs = null;
  const attrs = {};
  if (si.kids[j].tag === 0xa0) {
    signedAttrs = concat(Uint8Array.of(0x31), raw(si.kids[j]).subarray(1));
    for (const a of si.kids[j].kids) attrs[readOid(a.kids[0])] = a.kids[1].kids[0];
    j++;
  }
  const sigAlgNode = si.kids[j++];
  const signature = value(si.kids[j++]);
  const unsigned = {};
  if (si.kids[j]?.tag === 0xa1) for (const a of si.kids[j].kids) unsigned[readOid(a.kids[0])] = a.kids[1].kids[0];
  // firmatario: emittente + numero di serie, oppure identificativo della chiave
  let signer = null;
  if (sid.tag === 0x30) {
    const iss = raw(sid.kids[0]), ser = hex(value(sid.kids[1]));
    signer = certs.find((c) => sameBytes(c.issuerRaw, iss) && c.serialHex === ser);
  } else signer = certs.find((c) => c.ski && sameBytes(c.ski, value(sid)));
  let timestamp = null;
  const tst = unsigned[O.timeStampToken];
  if (tst) {
    try {
      const tsd = tst.kids[1].kids[0];
      const ec = tsd.kids[2];
      const info = parse(octets(ec.kids[1].kids[0]));
      timestamp = readTime(info.kids.find((k) => k.tag === 0x18));
    } catch {}
  }
  return {
    certs,
    signer,
    digestAlg,
    signedAttrs,
    messageDigest: attrs[O.messageDigest] ? value(attrs[O.messageDigest]) : null,
    signingTime: attrs[O.signingTime] ? readTime(attrs[O.signingTime]) : null,
    hasSigningCertV2: !!attrs[O.signingCertV2] || !!attrs[O.signingCert],
    sigAlg: readOid(sigAlgNode.kids[0]),
    sigParams: sigAlgNode.kids[1],
    signature,
    timestamp,
    contentType: readOid(encap.kids[0]),
  };
}

export { HASH_OF };
