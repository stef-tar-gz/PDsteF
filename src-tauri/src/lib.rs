//! Guscio desktop di PDsteF: una finestra con la web app (cartella `app/`), più
//! - apertura dei PDF passati dal sistema ("Apri con", doppio clic, trascinamento sull'icona);
//! - un'unica istanza: aprire un altro PDF lo invia alla finestra già aperta.
use std::sync::Mutex;
use tauri::{Emitter, Manager};

/// PDF ricevuti prima che l'interfaccia fosse pronta.
#[derive(Default)]
struct Pending(Mutex<Vec<String>>);

fn pdf_args<I: IntoIterator<Item = String>>(args: I) -> Vec<String> {
    args.into_iter()
        .filter(|a| a.to_lowercase().ends_with(".pdf"))
        .collect()
}

/// Chiamato dall'interfaccia all'avvio: restituisce (una sola volta) i file da aprire.
#[tauri::command]
fn opened_files(pending: tauri::State<Pending>) -> Vec<String> {
    let mut files = pdf_args(std::env::args().skip(1));
    files.append(&mut pending.0.lock().unwrap());
    files.dedup();
    files
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default().manage(Pending::default());

    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
            for path in pdf_args(argv.into_iter().skip(1)) {
                let _ = app.emit("open-file", path);
            }
        }));
    }

    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![opened_files])
        .build(tauri::generate_context!())
        .expect("errore durante l'avvio di PDsteF");

    app.run(|_handle, _event| {
        // macOS consegna i file aperti dal Finder come evento, non come argomenti.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = &_event {
            for url in urls {
                if let Ok(path) = url.to_file_path() {
                    let path = path.to_string_lossy().to_string();
                    _handle.state::<Pending>().0.lock().unwrap().push(path.clone());
                    let _ = _handle.emit("open-file", path);
                }
            }
        }
    });
}
