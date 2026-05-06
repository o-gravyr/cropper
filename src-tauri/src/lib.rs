use std::fs;
use std::io::BufWriter;
use std::path::{Path, PathBuf};

use image::codecs::jpeg::JpegEncoder;
use image::{ImageEncoder, ImageFormat};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

const PROGRESS_EVENT: &str = "cropper://progress";
const OUTPUT_DIR_NAME: &str = "1x1";
const JPEG_QUALITY: u8 = 92;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Jpeg,
    Png,
}

impl Kind {
    fn from_path(path: &Path) -> Option<Self> {
        let ext = path.extension()?.to_str()?.to_ascii_lowercase();
        match ext.as_str() {
            "jpg" | "jpeg" => Some(Kind::Jpeg),
            "png" => Some(Kind::Png),
            _ => None,
        }
    }
}

#[derive(Serialize, Clone)]
struct Progress {
    current: usize,
    total: usize,
    file: String,
    ok: bool,
    error: Option<String>,
}

#[derive(Serialize)]
pub struct ProcessResult {
    total: usize,
    ok: usize,
    errors: Vec<ProcessError>,
    skipped_no_image: bool,
}

#[derive(Serialize)]
pub struct ProcessError {
    file: String,
    error: String,
}

fn gather_images(inputs: &[PathBuf]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for p in inputs {
        if p.is_file() {
            if Kind::from_path(p).is_some() {
                out.push(p.clone());
            }
        } else if p.is_dir() {
            // top-level uniquement, on saute le sous-dossier 1x1 et tout autre sous-dossier
            let Ok(entries) = fs::read_dir(p) else { continue };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_file() && Kind::from_path(&path).is_some() {
                    out.push(path);
                }
            }
        }
    }
    out
}

fn crop_one(path: &Path) -> Result<(), String> {
    let kind = Kind::from_path(path).ok_or_else(|| "format non supporté".to_string())?;

    let img = image::open(path).map_err(|e| format!("décodage: {e}"))?;
    let (w, h) = (img.width(), img.height());
    let s = w.min(h);
    let x = (w - s) / 2;
    let y = (h - s) / 2;
    let cropped = img.crop_imm(x, y, s, s);

    let parent = path
        .parent()
        .ok_or_else(|| "chemin sans dossier parent".to_string())?;
    let out_dir = parent.join(OUTPUT_DIR_NAME);
    fs::create_dir_all(&out_dir).map_err(|e| format!("création dossier: {e}"))?;

    let file_name = path
        .file_name()
        .ok_or_else(|| "nom de fichier invalide".to_string())?;
    let out_path = out_dir.join(file_name);

    match kind {
        Kind::Jpeg => {
            let rgb = cropped.to_rgb8();
            let file = fs::File::create(&out_path).map_err(|e| format!("création fichier: {e}"))?;
            let mut writer = BufWriter::new(file);
            let encoder = JpegEncoder::new_with_quality(&mut writer, JPEG_QUALITY);
            encoder
                .write_image(rgb.as_raw(), rgb.width(), rgb.height(), image::ExtendedColorType::Rgb8)
                .map_err(|e| format!("encodage JPEG: {e}"))?;
        }
        Kind::Png => {
            cropped
                .save_with_format(&out_path, ImageFormat::Png)
                .map_err(|e| format!("encodage PNG: {e}"))?;
        }
    }

    Ok(())
}

#[tauri::command]
async fn process_paths(app: AppHandle, paths: Vec<String>) -> Result<ProcessResult, String> {
    let inputs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();

    tauri::async_runtime::spawn_blocking(move || {
        let images = gather_images(&inputs);
        let total = images.len();

        if total == 0 {
            return ProcessResult {
                total: 0,
                ok: 0,
                errors: Vec::new(),
                skipped_no_image: true,
            };
        }

        let mut ok_count = 0usize;
        let mut errors: Vec<ProcessError> = Vec::new();

        for (i, path) in images.iter().enumerate() {
            let current = i + 1;
            let file_label = path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();

            let result = crop_one(path);
            let (ok, err_msg) = match &result {
                Ok(()) => (true, None),
                Err(e) => (false, Some(e.clone())),
            };

            if ok {
                ok_count += 1;
            } else if let Some(e) = &err_msg {
                errors.push(ProcessError {
                    file: file_label.clone(),
                    error: e.clone(),
                });
            }

            let _ = app.emit(
                PROGRESS_EVENT,
                Progress {
                    current,
                    total,
                    file: file_label,
                    ok,
                    error: err_msg,
                },
            );
        }

        ProcessResult {
            total,
            ok: ok_count,
            errors,
            skipped_no_image: false,
        }
    })
    .await
    .map_err(|e| format!("tâche interrompue: {e}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            #[cfg(debug_assertions)]
            {
                if let Some(window) = app.get_webview_window("main") {
                    window.open_devtools();
                }
            }
            let _ = app;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![process_paths])
        .run(tauri::generate_context!())
        .expect("erreur lors du lancement de Tauri");
}
