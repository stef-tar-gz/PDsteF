#!/usr/bin/env python3
"""Scarica le librerie di terze parti in app/vendor (nessun Node/npm richiesto).

Uso:  python scripts/fetch_vendor.py
"""
import json
import pathlib
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
VENDOR = ROOT / "app" / "vendor"

PACKAGES = {
    # nome: (versione, filtro sui percorsi, cartella di destinazione)
    "pdfjs-dist": (
        "6.5.438",
        lambda p: (
            p in ("/build/pdf.min.mjs", "/build/pdf.worker.min.mjs", "/build/pdf.sandbox.min.mjs",
                  "/web/pdf_viewer.mjs", "/web/pdf_viewer.css", "/LICENSE")
            or p.startswith(("/web/images/", "/cmaps/", "/standard_fonts/", "/wasm/", "/iccs/"))
        ),
        "pdfjs",
    ),
    "pdf-lib": ("1.17.1", lambda p: p in ("/dist/pdf-lib.esm.min.js", "/LICENSE.md"), "pdf-lib"),
    # carattere dell'interfaccia (SIL Open Font License), solo alfabeti latini
    "@fontsource-variable/inter": (
        "5.3.0",
        lambda p: p in ("/files/inter-latin-wght-normal.woff2", "/files/inter-latin-ext-wght-normal.woff2", "/LICENSE"),
        "inter",
    ),
}

# singoli file da GitHub (via jsDelivr): destinazione → URL
FILES = {
    # profilo colore sRGB compatto (CC0) per l'OutputIntent dei PDF/A
    "icc/sRGB-v2-micro.icc": "https://cdn.jsdelivr.net/gh/saucecontrol/Compact-ICC-Profiles@master/profiles/sRGB-v2-micro.icc",
}


def get(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "pdstef-fetch-vendor"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.read()


def main() -> None:
    for name, (version, keep, dest) in PACKAGES.items():
        meta = json.loads(get(f"https://data.jsdelivr.com/v1/packages/npm/{name}@{version}?structure=flat"))
        files = [f["name"] for f in meta["files"] if keep(f["name"])]
        print(f"{name}@{version}: {len(files)} file")
        for path in files:
            out = VENDOR / dest / path.lstrip("/")
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(get(f"https://cdn.jsdelivr.net/npm/{name}@{version}{path}"))
    for dest, url in FILES.items():
        out = VENDOR / dest
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_bytes(get(url))
        print(f"{dest}: {out.stat().st_size} byte")
    print("OK ->", VENDOR)


if __name__ == "__main__":
    main()
