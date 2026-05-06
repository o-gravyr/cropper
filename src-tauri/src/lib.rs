use std::fs;
use std::io::BufWriter;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::ImageEncoder;
use rayon::prelude::*;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use turbojpeg::{
    Compressor, Decompressor, Image as TjImage, PixelFormat, Subsamp, Transform, TransformCrop,
    Transformer,
};

const PROGRESS_EVENT: &str = "cropper://progress";
const OUTPUT_DIR_NAME: &str = "1x1";
const JPEG_QUALITY: i32 = 92;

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

#[derive(Serialize, Clone)]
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
            // top-level only — skip the 1x1 subfolder and any other subdirectory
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

fn ensure_output_path(input_path: &Path) -> Result<PathBuf, String> {
    let parent = input_path
        .parent()
        .ok_or_else(|| "path has no parent directory".to_string())?;
    let out_dir = parent.join(OUTPUT_DIR_NAME);
    fs::create_dir_all(&out_dir).map_err(|e| format!("create directory: {e}"))?;
    let file_name = input_path
        .file_name()
        .ok_or_else(|| "invalid file name".to_string())?;
    Ok(out_dir.join(file_name))
}

/// Lossless JPEG center-crop via libjpeg-turbo's transform API.
/// Operates on DCT coefficients — no decode/re-encode, no quality loss.
/// The crop offset is snapped to MCU boundaries; deviation from exact center
/// is at most 8 pixels (invisible at typical photo resolutions).
fn crop_jpeg_lossless(input_path: &Path, out_path: &Path) -> Result<(), String> {
    let input = fs::read(input_path).map_err(|e| format!("read: {e}"))?;

    let mut decompressor =
        Decompressor::new().map_err(|e| format!("decompressor init: {e}"))?;
    let header = decompressor
        .read_header(&input)
        .map_err(|e| format!("read header: {e}"))?;

    let w = header.width;
    let h = header.height;
    let mcu_w = header.subsamp.mcu_width();
    let mcu_h = header.subsamp.mcu_height();
    if mcu_w == 0 || mcu_h == 0 {
        return Err("invalid MCU size".to_string());
    }

    // Square size, aligned down to a multiple of both MCU dimensions
    let lcm_mcu = mcu_w.max(mcu_h);
    let raw_size = w.min(h);
    let s = (raw_size / lcm_mcu) * lcm_mcu;
    if s == 0 {
        return Err("image too small for lossless crop".to_string());
    }

    // Center then snap offsets down to MCU boundaries
    let raw_x = (w - s) / 2;
    let raw_y = (h - s) / 2;
    let x = (raw_x / mcu_w) * mcu_w;
    let y = (raw_y / mcu_h) * mcu_h;

    let mut transformer = Transformer::new().map_err(|e| format!("transformer init: {e}"))?;
    let mut transform = Transform::default();
    transform.crop = Some(TransformCrop {
        x,
        y,
        width: Some(s),
        height: Some(s),
    });

    let output = transformer
        .transform_to_owned(&transform, &input)
        .map_err(|e| format!("transform: {e}"))?;

    fs::write(out_path, &*output).map_err(|e| format!("write: {e}"))?;
    Ok(())
}

/// Fallback JPEG path: full decode + re-encode through libjpeg-turbo.
/// Used when lossless transform fails (corrupt source, unsupported color
/// space, etc.). Preserves exact pixel-level center but loses bit-identity.
fn crop_jpeg_reencode(input_path: &Path, out_path: &Path) -> Result<(), String> {
    let img = image::open(input_path).map_err(|e| format!("decode: {e}"))?;
    let (w, h) = (img.width(), img.height());
    let s = w.min(h);
    let x = (w - s) / 2;
    let y = (h - s) / 2;
    let cropped = img.crop_imm(x, y, s, s);
    let rgb = cropped.to_rgb8();
    let s_us = s as usize;

    let mut compressor = Compressor::new().map_err(|e| format!("compressor init: {e}"))?;
    compressor
        .set_quality(JPEG_QUALITY)
        .map_err(|e| format!("set quality: {e}"))?;
    compressor
        .set_subsamp(Subsamp::Sub2x2)
        .map_err(|e| format!("set subsamp: {e}"))?;

    let raw = rgb.as_raw();
    let img_in = TjImage {
        pixels: raw.as_slice(),
        width: s_us,
        pitch: s_us * 3,
        height: s_us,
        format: PixelFormat::RGB,
    };
    let jpeg = compressor
        .compress_to_vec(img_in)
        .map_err(|e| format!("JPEG encode: {e}"))?;

    fs::write(out_path, &jpeg).map_err(|e| format!("write: {e}"))?;
    Ok(())
}

/// PNG path with `Fast` zlib compression — trades ~10-20% file size for
/// ~30-50% faster encoding.
fn crop_png(input_path: &Path, out_path: &Path) -> Result<(), String> {
    let img = image::open(input_path).map_err(|e| format!("decode: {e}"))?;
    let (w, h) = (img.width(), img.height());
    let s = w.min(h);
    let x = (w - s) / 2;
    let y = (h - s) / 2;
    let cropped = img.crop_imm(x, y, s, s);

    let file = fs::File::create(out_path).map_err(|e| format!("create file: {e}"))?;
    let writer = BufWriter::new(file);
    let encoder =
        PngEncoder::new_with_quality(writer, CompressionType::Fast, FilterType::Adaptive);

    if cropped.color().has_alpha() {
        let rgba = cropped.to_rgba8();
        encoder
            .write_image(rgba.as_raw(), s, s, image::ExtendedColorType::Rgba8)
            .map_err(|e| format!("PNG encode: {e}"))?;
    } else {
        let rgb = cropped.to_rgb8();
        encoder
            .write_image(rgb.as_raw(), s, s, image::ExtendedColorType::Rgb8)
            .map_err(|e| format!("PNG encode: {e}"))?;
    }
    Ok(())
}

fn crop_one(path: &Path) -> Result<(), String> {
    let kind = Kind::from_path(path).ok_or_else(|| "unsupported format".to_string())?;
    let out_path = ensure_output_path(path)?;

    match kind {
        Kind::Jpeg => match crop_jpeg_lossless(path, &out_path) {
            Ok(()) => Ok(()),
            Err(_) => crop_jpeg_reencode(path, &out_path),
        },
        Kind::Png => crop_png(path, &out_path),
    }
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

        let counter = AtomicUsize::new(0);
        let ok_counter = AtomicUsize::new(0);
        let errors: Mutex<Vec<ProcessError>> = Mutex::new(Vec::new());

        images.par_iter().for_each(|path| {
            let file_label = path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();

            let result = crop_one(path);
            let (ok, err_msg) = match &result {
                Ok(()) => {
                    ok_counter.fetch_add(1, Ordering::Relaxed);
                    (true, None)
                }
                Err(e) => {
                    errors.lock().unwrap().push(ProcessError {
                        file: file_label.clone(),
                        error: e.clone(),
                    });
                    (false, Some(e.clone()))
                }
            };

            let current = counter.fetch_add(1, Ordering::Relaxed) + 1;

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
        });

        ProcessResult {
            total,
            ok: ok_counter.load(Ordering::Relaxed),
            errors: errors.into_inner().unwrap(),
            skipped_no_image: false,
        }
    })
    .await
    .map_err(|e| format!("task interrupted: {e}"))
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
        .expect("error while running Tauri");
}
