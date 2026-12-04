"""Elenca le stringhe dell'interfaccia e quelle senza traduzione italiana.

Uso: python scripts/i18n_strings.py
"""
import html
import pathlib
import re

APP = pathlib.Path(__file__).resolve().parent.parent / "app"
Q = r'"((?:[^"\\]|\\.)*)"'


def collect():
    strs = set()
    for f in APP.glob("js/**/*.js"):
        if "i18n" in f.parts:
            continue
        s = f.read_text(encoding="utf8")
        for pat in [r"\bt\(\s*" + Q, r"\b(?:title|label|intro|okText|cancelText|help):\s*" + Q,
                    r'\[\s*"[^"]*"\s*,\s*' + Q + r"\s*\]", r"\b(?:progress|alertBox|btn)\(\s*" + Q,
                    r"alertBox\(\s*\"[^\"]*\"\s*,\s*" + Q]:
            strs.update(m.group(1) for m in re.finditer(pat, s))
    h = (APP / "index.html").read_text(encoding="utf8")
    strs.update(html.unescape(m.group(1)) for m in re.finditer(r'data-i18n(?:-title|-placeholder)?="([^"]+)"', h))
    return {x for x in strs if re.search("[A-Za-z]", x)}


if __name__ == "__main__":
    src = (APP / "js/i18n/it.js").read_text(encoding="utf8")
    have = set(re.findall(Q + r"\s*:", src)) | set(re.findall(r"^\s*([A-Za-z_]\w*):", src, re.M))
    # nomi propri, formati e valori tecnici che restano uguali in ogni lingua
    keep = {"A3", "A4", "A5", "JPEG", "PNG", "WebP", "Courier", "Helvetica", "Helvetica Bold", "Times", "Times Bold",
            "Markdown (.md)", "English", "Italiano", "Italiano + English", "Deutsch", "Español", "Français",
            "Nederlands", "Polski", "Português", "Română", "150 DPI", "200 DPI", "300 DPI", "EmbeddedFiles", "PDF/A"}
    have |= keep | {x for x in collect() if x.startswith("#") or "px " in x}
    missing = sorted(collect() - have)
    print(f"{len(missing)} stringhe senza traduzione:")
    print("\n".join(missing))
