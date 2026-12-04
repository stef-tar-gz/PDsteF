#!/usr/bin/env python3
"""Server di sviluppo locale per PDsteF (serve app/ con i tipi MIME giusti per i moduli .mjs).

Uso: python scripts/serve.py [porta]   →  http://127.0.0.1:8000
"""
import functools
import http.server
import pathlib
import sys

APP = pathlib.Path(__file__).resolve().parent.parent / "app"


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".mjs": "text/javascript",
        ".js": "text/javascript",
        ".wasm": "application/wasm",
        ".webmanifest": "application/manifest+json",
        ".woff2": "font/woff2",
        ".svg": "image/svg+xml",
        ".json": "application/json",
    }

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(Handler, directory=str(APP)))
    print(f"PDsteF: http://127.0.0.1:{port}")
    server.serve_forever()
