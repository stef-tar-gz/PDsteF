#!/usr/bin/env python3
"""Genera le icone PNG (PWA e Tauri) disegnando lo stesso motivo di app/icons/icon.svg, senza dipendenze."""
import pathlib
import struct
import zlib

OUT = pathlib.Path(__file__).resolve().parent.parent / "app" / "icons"
RED, WHITE, PINK, LIGHT = (185, 28, 28), (255, 255, 255), (254, 202, 202), (252, 165, 165)


def inside_round_rect(x, y, x0, y0, x1, y1, r):
    cx = min(max(x, x0 + r), x1 - r)
    cy = min(max(y, y0 + r), y1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r and x0 <= x <= x1 and y0 <= y <= y1


def pixel(x, y):
    """Colore (r,g,b,a) nel sistema di coordinate 512x512 dell'SVG."""
    if not inside_round_rect(x, y, 0, 0, 512, 512, 112):
        return (0, 0, 0, 0)
    c = RED
    if inside_round_rect(x, y, 126, 88, 392, 428, 24) and not (x > 300 and y < 180 and (x - 300) > (y - 88)):
        c = WHITE
        for (bx, by, bw, col) in ((170, 236, 172, RED), (170, 286, 172, LIGHT), (170, 336, 112, LIGHT)):
            if inside_round_rect(x, y, bx, by, bx + bw, by + 20, 10):
                c = col
    if 300 <= x <= 392 and 88 <= y <= 180 and (y - 88) >= (x - 300):
        c = PINK
    return (*c, 255)


def png(size):
    ss = 3  # sovracampionamento per bordi lisci
    rows = []
    for py in range(size):
        row = bytearray([0])
        for px in range(size):
            acc = [0, 0, 0, 0]
            for sy in range(ss):
                for sx in range(ss):
                    r, g, b, a = pixel((px + (sx + .5) / ss) * 512 / size, (py + (sy + .5) / ss) * 512 / size)
                    acc[0] += r * a; acc[1] += g * a; acc[2] += b * a; acc[3] += a
            a = acc[3]
            row += bytes([acc[0] // a if a else 0, acc[1] // a if a else 0, acc[2] // a if a else 0, a // (ss * ss)])
        rows.append(bytes(row))
    raw = zlib.compress(b"".join(rows), 9)
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)) + chunk(b"IDAT", raw) + chunk(b"IEND", b"")


def ico(pngs):
    """ICO con immagini PNG incorporate (supportato da Windows Vista in poi)."""
    head = struct.pack("<HHH", 0, 1, len(pngs))
    offset = 6 + 16 * len(pngs)
    entries, data = b"", b""
    for size, blob in pngs:
        entries += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(blob), offset + len(data))
        data += blob
    return head + entries + data


def icns(pngs):
    """ICNS con PNG incorporati (ic07=128, ic08=256, ic09=512, ic10=1024)."""
    types = {128: b"ic07", 256: b"ic08", 512: b"ic09", 1024: b"ic10"}
    body = b"".join(types[s] + struct.pack(">I", len(b) + 8) + b for s, b in pngs if s in types)
    return b"icns" + struct.pack(">I", len(body) + 8) + body


if __name__ == "__main__":
    cache = {s: png(s) for s in (16, 32, 48, 128, 192, 256, 512, 1024)}
    for s in (192, 512, 1024):
        (OUT / f"icon-{s}.png").write_bytes(cache[s])
    tauri = OUT.parent.parent / "src-tauri" / "icons"
    tauri.mkdir(parents=True, exist_ok=True)
    (tauri / "32x32.png").write_bytes(cache[32])
    (tauri / "128x128.png").write_bytes(cache[128])
    (tauri / "128x128@2x.png").write_bytes(cache[256])
    (tauri / "icon.png").write_bytes(cache[512])
    (tauri / "icon.ico").write_bytes(ico([(s, cache[s]) for s in (16, 32, 48, 256)]))
    (tauri / "icon.icns").write_bytes(icns([(s, cache[s]) for s in (128, 256, 512, 1024)]))
    print("icone generate in", OUT, "e", tauri)
