#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod browser;
#[cfg(windows)]
mod extensions;
mod filters;
mod model;
#[cfg_attr(windows, path = "webview2.rs")]
#[cfg_attr(not(windows), path = "webkit.rs")]
mod web_engine;

fn main() {
    browser::run();
}
