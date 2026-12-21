#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(not(target_os = "windows"))]
compile_error!("Bold Browser's Tauri edition currently targets Windows with WebView2");

mod browser;
mod extensions;
mod filters;
mod model;
mod webview2;

fn main() {
    browser::run();
}
