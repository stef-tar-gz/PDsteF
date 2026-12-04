# Componenti di terze parti / Third-party components

PDsteF include o scarica i seguenti progetti open source. Le rispettive licenze restano valide.

| Componente | Versione | Licenza | Uso | Percorso |
|---|---|---|---|---|
| [PDF.js](https://github.com/mozilla/pdf.js) (pdfjs-dist) | 6.5.438 | Apache-2.0 | Visualizzazione, testo, moduli, annotazioni | `app/vendor/pdfjs/` (licenza in `LICENSE`, codec in `wasm/LICENSE_*`) |
| [pdf-lib](https://github.com/Hopding/pdf-lib) | 1.17.1 | MIT | Modifica della struttura dei PDF | `app/vendor/pdf-lib/` (`LICENSE.md`) |
| [Inter](https://rsms.me/inter/) (Rasmus Andersson) | 4 (fontsource 5.3.0) | SIL OFL 1.1 | Carattere dell'interfaccia | `app/vendor/inter/` (`LICENSE`) |
| [Compact ICC Profiles](https://github.com/saucecontrol/Compact-ICC-Profiles) (sRGB-v2-micro) | master | CC0 1.0 | Profilo colore per i PDF/A | `app/vendor/icc/` (`LICENSE`) |
| [tesseract.js](https://github.com/naptha/tesseract.js) | 7.0.0 | Apache-2.0 | OCR (scaricato al primo uso da jsDelivr) | non incluso |
| [Tauri](https://tauri.app) | 2.x | MIT / Apache-2.0 | Guscio desktop | `src-tauri/` (dipendenza Cargo) |

Per aggiornare le librerie incluse: `python scripts/fetch_vendor.py` (modifica le versioni nello script).
