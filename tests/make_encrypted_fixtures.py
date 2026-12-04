#!/usr/bin/env python3
"""Genera PDF di prova cifrati con RC4 (R2 40 bit e R3 128 bit) senza dipendenze esterne.

Servono a verificare "Rimuovi password" su file prodotti da altri programmi.
Uso: python tests/make_encrypted_fixtures.py  → app/test-fixtures/rc4-r2.pdf, rc4-r3.pdf (password utente "user", proprietario "owner")
"""
import hashlib
import pathlib
import struct

OUT = pathlib.Path(__file__).resolve().parent.parent / "app" / "test-fixtures"
PAD = bytes.fromhex("28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A")


def rc4(key, data):
    s = list(range(256)); j = 0
    for i in range(256):
        j = (j + s[i] + key[i % len(key)]) & 255; s[i], s[j] = s[j], s[i]
    out = bytearray(); i = j = 0
    for b in data:
        i = (i + 1) & 255; j = (j + s[i]) & 255; s[i], s[j] = s[j], s[i]
        out.append(b ^ s[(s[i] + s[j]) & 255])
    return bytes(out)


def pad(pw):
    return (pw + PAD)[:32]


def make(path, R, n):
    upw, opw, P = b"user", b"owner", -44
    ID0 = hashlib.md5(path.name.encode()).digest()
    # Algoritmo 3: /O
    k = hashlib.md5(pad(opw)).digest()
    if R >= 3:
        for _ in range(50): k = hashlib.md5(k).digest()
    k = k[:n]
    O = rc4(k, pad(upw))
    if R >= 3:
        for i in range(1, 20): O = rc4(bytes(b ^ i for b in k), O)
    # Algoritmo 2: chiave
    key = hashlib.md5(pad(upw) + O + struct.pack("<i", P) + ID0).digest()
    if R >= 3:
        for _ in range(50): key = hashlib.md5(key[:n]).digest()
    key = key[:n]
    # Algoritmi 4/5: /U
    if R == 2:
        U = rc4(key, PAD)
    else:
        U = rc4(key, hashlib.md5(PAD + ID0).digest())
        for i in range(1, 20): U = rc4(bytes(b ^ i for b in key), U)
        U += b"\0" * 16

    def enc(num, data):
        return rc4(hashlib.md5(key + struct.pack("<I", num)[:3] + b"\0\0").digest()[:min(n + 5, 16)], data)

    text = f"BT /F1 24 Tf 72 760 Td (Segreto RC4 R{R}) Tj ET".encode()
    info_title = enc(5, b"Documento cifrato")
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 6 0 R >> >> /Contents 4 0 R >>",
        b"<< /Length %d >>\nstream\n" % len(text) + enc(4, text) + b"\nendstream",
        b"<< /Title <" + info_title.hex().encode() + b"> >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Filter /Standard /V %d /R %d /Length %d /P %d /O <%s> /U <%s> >>" % (1 if R == 2 else 2, R, n * 8, P, O.hex().encode(), U.hex().encode()),
    ]
    out = bytearray(b"%PDF-1.4\n"); offs = []
    for i, o in enumerate(objs, 1):
        offs.append(len(out)); out += b"%d 0 obj\n" % i + o + b"\nendobj\n"
    x = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1) + b"".join(b"%010d 00000 n \n" % o for o in offs)
    out += b"trailer\n<< /Size %d /Root 1 0 R /Info 5 0 R /Encrypt 7 0 R /ID [<%s> <%s>] >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, ID0.hex().encode(), ID0.hex().encode(), x)
    path.write_bytes(out)


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    make(OUT / "rc4-r2.pdf", 2, 5)
    make(OUT / "rc4-r3.pdf", 3, 16)
    print("ok")
