use std::{cell::Cell, collections::BTreeMap, sync::Mutex, time::Duration};

use block2::RcBlock;
use objc2_foundation::{NSDate, NSSet};
use objc2_web_kit::{
    WKWebView, WKWebsiteDataTypeCookies, WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeFetchCache,
    WKWebsiteDataTypeIndexedDBDatabases, WKWebsiteDataTypeLocalStorage,
    WKWebsiteDataTypeMemoryCache, WKWebsiteDataTypeServiceWorkerRegistrations,
    WKWebsiteDataTypeSessionStorage,
};
use tauri::{
    AppHandle, Webview,
    webview::{DownloadEvent, WebviewBuilder},
};
use tokio::sync::oneshot;
use url::Url;

use super::download_path;
use crate::{
    browser::{self, Download},
    model,
};

pub const NAME: &str = "WebKit";

pub fn version() -> String {
    "Provided by macOS".into()
}

fn with_native(
    view: &Webview,
    operation: impl FnOnce(&WKWebView) + Send + 'static,
) -> tauri::Result<()> {
    view.with_webview(move |native| {
        // Tauri keeps the WKWebView alive on the main thread for this callback.
        let view = unsafe { &*native.inner().cast::<WKWebView>() };
        operation(view);
    })
}

pub fn stop(view: &Webview) -> tauri::Result<()> {
    with_native(view, |native| unsafe { native.stopLoading() })
}

pub fn mute(view: &Webview, enabled: bool) -> tauri::Result<()> {
    with_native(view, move |native| unsafe {
        native.setAllMediaPlaybackSuspended_completionHandler(enabled, None);
    })
}

pub fn read_title(
    view: &Webview,
    reply: impl FnOnce(String) + Send + 'static,
) -> tauri::Result<()> {
    with_native(view, move |native| {
        reply(
            unsafe { native.title() }
                .map(|title| title.to_string())
                .unwrap_or_default(),
        );
    })
}

pub async fn clear_data(view: &Webview, cache: bool, cookies: bool) -> Result<(), String> {
    let (sender, receiver) = oneshot::channel();
    with_native(view, move |native| unsafe {
        let mut types = Vec::new();
        if cache {
            types.extend([WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache]);
        }
        if cookies {
            types.extend([
                WKWebsiteDataTypeCookies,
                WKWebsiteDataTypeLocalStorage,
                WKWebsiteDataTypeSessionStorage,
                WKWebsiteDataTypeIndexedDBDatabases,
                WKWebsiteDataTypeServiceWorkerRegistrations,
                WKWebsiteDataTypeFetchCache,
            ]);
        }
        let types = NSSet::from_slice(&types);
        let date = NSDate::dateWithTimeIntervalSince1970(0.0);
        let sender = Cell::new(Some(sender));
        let completion = RcBlock::new(move || {
            if let Some(sender) = sender.take() {
                let _ = sender.send(());
            }
        });
        native
            .configuration()
            .websiteDataStore()
            .removeDataOfTypes_modifiedSince_completionHandler(&types, &date, &completion);
    })
    .map_err(browser::string)?;
    tokio::time::timeout(Duration::from_secs(30), receiver)
        .await
        .map_err(browser::string)?
        .map_err(browser::string)
}

pub fn download_events(
    builder: WebviewBuilder<tauri::Wry>,
    app: AppHandle,
    label: String,
    tab: u64,
) -> WebviewBuilder<tauri::Wry> {
    let active = Mutex::new(BTreeMap::<Url, Vec<Download>>::new());
    builder.on_download(move |view, event| {
        match event {
            DownloadEvent::Requested { url, destination } => {
                let source = view.url().map(|url| url.to_string()).unwrap_or_default();
                browser::download_navigation(
                    &app,
                    &label,
                    tab,
                    url.as_str(),
                    &source,
                    String::new(),
                );
                let Ok((folder, ask)) = browser::download_settings(&app, &label) else {
                    return false;
                };
                let filename = model::safe_filename(&destination.to_string_lossy());
                let selection = ask.then(|| {
                    rfd::FileDialog::new()
                        .set_directory(&folder)
                        .set_file_name(&filename)
                        .save_file()
                });
                let mut active = active.lock().expect("active downloads");
                let reserved = |path: &std::path::Path| {
                    active.values().flatten().any(|item| item.path == path)
                };
                let path = match selection {
                    Some(path) => {
                        path.filter(|path| path.is_absolute() && !path.exists() && !reserved(path))
                    }
                    None => download_path(&folder, &filename, reserved),
                };
                let Some(path) = path else { return false };
                *destination = path.clone();
                let record = Download {
                    id: browser::next_id(&app),
                    filename: path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                    path,
                    received_bytes: 0,
                    total_bytes: 0,
                    state: "progressing",
                };
                active.entry(url).or_default().push(record.clone());
                drop(active);
                browser::download(&app, &label, record);
            }
            DownloadEvent::Finished { url, success, .. } => {
                let mut active = active.lock().expect("active downloads");
                if let Some(records) = active.get_mut(&url) {
                    let index = records
                        .iter()
                        .position(|item| item.path.is_file() == success)
                        .unwrap_or(0);
                    let mut record = records.remove(index);
                    if records.is_empty() {
                        active.remove(&url);
                    }
                    drop(active);
                    record.state = if success { "completed" } else { "interrupted" };
                    if success && let Ok(metadata) = record.path.metadata() {
                        record.received_bytes = i64::try_from(metadata.len()).unwrap_or(i64::MAX);
                        record.total_bytes = record.received_bytes;
                    }
                    browser::download(&app, &label, record);
                }
            }
            _ => {}
        }
        true
    })
}
