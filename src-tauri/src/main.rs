// Empêche l'ouverture de la console Windows en release
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    gravyr_cropper_lib::run();
}
