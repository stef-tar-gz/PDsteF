# PDsteF

**Lettore ed editor PDF gratuito, open source, leggero e multipiattaforma.**
Windows · macOS · Linux · ChromeOS · Android · iOS/iPadOS · qualsiasi browser moderno.
I tuoi file non lasciano mai il dispositivo: niente account, niente cloud, niente telemetria.

### ▶ [Provalo subito nel browser](https://stef-tar-gz.github.io/PDsteF/)
Nessuna installazione: si apre, funziona anche offline e si può installare come app dal browser.

*English summary [below](#english).*

---

## Funzioni

| Area | Funzioni | Stato |
|---|---|---|
| **Lettura** | Rendering fedele (motore di Firefox), miniature, segnalibri, ricerca con evidenziazione (maiuscole/parole intere), zoom e adattamento, rotazione vista, scorrimento verticale/orizzontale/a griglia/pagina singola, pagine affiancate (libro), modalità presentazione, lettura notturna, tema chiaro/scuro, lettura ad alta voce, proprietà documento, stampa, file recenti, apertura da "Apri con" del sistema | ✅ |
| **Commenti** | Evidenziazione del testo, caselle di testo, disegno a mano libera, immagini, rettangoli, ellissi, linee, frecce, timbri (Approvato, Bozza, Riservato… o personalizzati con nome e data). Le annotazioni pdf.js sono vere annotazioni PDF, modificabili in Acrobat | ✅ |
| **Compila e firma** | Compilazione moduli (AcroForm e XFA), firma disegnata, digitata o **estratta da foto/scansione/fotocamera** (correzione di ombre e luce, rimozione di puntini e bordi, raddrizzamento, tratto digitale pulito) salvata per il riuso, sigla, spunta, croce, punto, data | ✅ |
| **Modifica** | Aggiungi testo e immagini, bianchetto, filigrana (testo/immagine, angolo, opacità), numeri di pagina, intestazioni e piè di pagina, numerazione Bates, metadati, appiattimento di moduli e annotazioni | ✅ |
| **Pagine** | Organizzatore con trascinamento (riordina, ruota, elimina, duplica, inserisci pagine vuote o da altri PDF, estrai), unisci file, dividi (ogni N pagine, per intervalli, per dimensione), estrai, ruota, elimina, ritaglia, inverti ordine | ✅ |
| **Proteggi** | Password e permessi con **AES-256** (standard PDF 2.0), rimozione password (RC4 40/128, AES-128, AES-256), **redazione vera** (il contenuto viene eliminato, non coperto), cerca e redigi (e-mail, telefoni, IBAN, codice fiscale, carte, date…), rimozione informazioni nascoste (metadati, JavaScript, allegati, dati privati) | ✅ |
| **Strumenti** | OCR in 10 lingue (rende ricercabili le scansioni), compressione (senza perdita o ricompressione immagini), confronto tra documenti (testo parola per parola + differenze visive), esporta immagini PNG/JPEG/WebP, esporta testo/Markdown/HTML, immagini → PDF | ✅ |
| Firma digitale con certificato (PAdES / CAdES), verifica firme | | 🗺️ roadmap |
| Modifica del testo già presente nel PDF (riflusso dei paragrafi) | | 🗺️ roadmap |
| Conversione PDF → Word / Excel / PowerPoint e viceversa | | 🗺️ roadmap |
| Creazione di moduli compilabili (designer di campi), azioni batch, PDF/A, controllo accessibilità, pannello commenti con risposte | | 🗺️ roadmap |

Interfaccia in **italiano** e **inglese** (aggiungere una lingua = un file di traduzione).

## Perché queste tecnologie

| Scelta | Motivo |
|---|---|
| **Web app statica, senza build** (HTML + JavaScript moduli ES) | Gira identica su ogni sistema operativo e browser; nessun Node/npm necessario per svilupparla: si modifica un file e si ricarica. |
| **[PDF.js](https://github.com/mozilla/pdf.js)** (Mozilla, Apache-2.0) | Il motore PDF di Firefox: rendering, testo, moduli, annotazioni e il loro salvataggio. |
| **[pdf-lib](https://github.com/Hopding/pdf-lib)** (MIT) | Modifica strutturale: pagine, unione, filigrane, firme, metadati. |
| **WebCrypto** | Cifratura AES-256 / SHA-2 nativa del sistema; MD5 e RC4 implementati per leggere i vecchi PDF protetti. |
| **PWA** (manifest + service worker) | Installabile da browser su tutti i sistemi, anche telefoni e tablet; funziona offline; si associa ai file PDF. |
| **[Tauri 2](https://tauri.app)** | Installer desktop nativi tipicamente di pochi MB (un'app Electron ne pesa ~100+) usando la WebView del sistema; associazione file .pdf, istanza unica. |
| **[tesseract.js](https://github.com/naptha/tesseract.js)** (Apache-2.0) | OCR nel dispositivo; scaricato solo al primo utilizzo, poi in cache. |

Peso dell'app: **~300 KB di codice proprio + ~7 MB di librerie** (inclusi font standard e mappe dei caratteri asiatici).

## Avvio rapido

### Usarlo subito
Apri **https://stef-tar-gz.github.io/PDsteF/** — è la versione pubblicata da questo repository, sempre aggiornata all'ultimo commit su `main`.
Dal browser (Chrome, Edge, Safari) puoi **installarlo come app** (icona "Installa" nella barra degli indirizzi o "Aggiungi a Home"): da quel momento funziona anche senza connessione.

### Avviarlo in locale (sviluppo)
```bash
python scripts/serve.py          # poi apri http://127.0.0.1:8000
```
Qualsiasi server statico va bene, purché serva i file `.mjs` come `text/javascript`.

### Pubblicazione online
Il workflow `.github/workflows/pages.yml` pubblica l'app su **GitHub Pages** (https://stef-tar-gz.github.io/PDsteF/) a ogni push su `main`.
Per pubblicarla da un fork: repository pubblico, poi *Settings → Pages → Source: GitHub Actions*.

### App desktop (Windows, macOS, Linux)
Requisiti: [Rust](https://rustup.rs) e i [prerequisiti di Tauri](https://tauri.app/start/prerequisites/) per il tuo sistema.
```bash
cargo install tauri-cli --version "^2"   # oppure: npm install (usa @tauri-apps/cli)
cargo tauri dev                          # avvia in sviluppo
cargo tauri build                        # crea l'installer (.msi/.exe, .dmg/.app, .deb/.rpm/.AppImage)
```
Il workflow `.github/workflows/release.yml` crea automaticamente gli installer per tutti i sistemi quando pubblichi un tag `v*` (es. `git tag v0.1.0 && git push --tags`).

## Struttura

```
app/                    la web app (è tutto qui)
  index.html            interfaccia
  css/app.css           stile (tema chiaro/scuro, responsive)
  js/app.js             visualizzatore, stato del documento, salvataggio, annulla/ripeti
  js/lib.js             accesso a pdf.js e pdf-lib
  js/platform.js        apri/salva su browser, PWA e Tauri; file recenti
  js/placer.js          selezione di aree sulla pagina
  js/pdfcrypt.js        cifratura/decifratura PDF (AES-256, AES-128, RC4)
  js/tools/*.js         strumenti (pagine, modifica, firma, sicurezza, OCR, conversioni, confronto)
  js/i18n/it.js         traduzione italiana
  vendor/               librerie di terze parti (scaricate da scripts/fetch_vendor.py)
  sw.js, manifest.webmanifest   PWA e funzionamento offline
src-tauri/              guscio desktop (Rust)
scripts/                server di sviluppo, aggiornamento librerie, icone, controllo traduzioni
tests/                  generatore di PDF di prova cifrati
```

## Contribuire

- **Nuova lingua**: copia `app/js/i18n/it.js` (es. `fr.js`), traduci i valori, registrala in `app/js/ui.js` e aggiungi l'opzione in `index.html`. `python scripts/i18n_strings.py` elenca le stringhe mancanti.
- **Aggiornare le librerie**: modifica le versioni in `scripts/fetch_vendor.py` ed eseguilo.
- **Nuovo strumento**: una funzione in `app/js/tools/`, registrata in `tools/index.js` e collegata a un pulsante con `data-tool="..."`. Per modificare il PDF usa `app.applyEdit(async (doc) => { ... })` (pdf-lib): annulla/ripeti e ricarica sono automatici.

## Privacy

Tutto avviene sul dispositivo. L'unica connessione di rete è il download del motore OCR e dei dati della lingua (da jsDelivr) la prima volta che usi l'OCR. I file recenti sono salvati solo nel browser (IndexedDB) e si possono svuotare dalla schermata iniziale.

## Licenza

[MIT](LICENSE). Componenti di terze parti: vedi [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
PDsteF è un progetto indipendente, non affiliato ad Adobe. "Acrobat" è un marchio di Adobe Inc.

---

## English

**PDsteF** is a free, open-source, lightweight PDF reader and editor that runs on every operating system: as a web app/PWA in any modern browser (desktop, phone, tablet; works offline) and as a native desktop app built with Tauri (small native installers for Windows, macOS and Linux). Your files never leave your device.

Features: fast rendering (PDF.js), search, thumbnails, bookmarks, presentation and night modes, read aloud · highlight, text boxes, freehand drawing, shapes, stamps · form filling, reusable drawn/typed signatures or signatures extracted from a photo/scan/camera · add text/images, whiteout, watermarks, headers/footers, page numbers, Bates numbering, metadata, flattening · page organizer (drag & drop), merge, split, extract, rotate, crop · AES-256 password protection, password removal, **true redaction** (also search-based: e-mails, phones, IBANs…), hidden-data removal · OCR (10 languages), compression, document compare (text + visual), export to images/text/HTML, images to PDF. UI in English and Italian.

**Try it now: https://stef-tar-gz.github.io/PDsteF/** — no install needed; it works offline and can be installed as an app from the browser.

Run it locally: `python scripts/serve.py` and open http://127.0.0.1:8000 — or build the desktop app with `cargo tauri build`. Pushing a `v*` tag builds installers for all platforms via GitHub Actions; pushing to `main` deploys the web app to GitHub Pages.

Roadmap: certificate-based digital signatures (PAdES), editing existing text, Office conversions, form designer, batch actions, PDF/A, accessibility checker, comments panel.
