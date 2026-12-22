use std::{cell::RefCell, path::Path, rc::Rc, time::Duration};

use gtk::prelude::{FileChooserExt, NativeDialogExt, WidgetExt};
use tauri::{AppHandle, Webview};
use tokio::sync::oneshot;
use webkit2gtk::{
    DownloadExt, HardwareAccelerationPolicy, NetworkError, PolicyError, SettingsExt, URIRequestExt,
    WebContextExt, WebViewExt, WebsiteDataManagerExtManual, WebsiteDataTypes, gio,
    glib::{self, prelude::*},
};

use super::download_path;
use crate::{
    browser::{self, Download},
    model,
};

pub const NAME: &str = "WebKitGTK";

pub fn version() -> String {
    unsafe {
        use webkit2gtk::ffi::*;
        format!(
            "{}.{}.{}",
            webkit_get_major_version(),
            webkit_get_minor_version(),
            webkit_get_micro_version()
        )
    }
}

pub fn stop(view: &Webview) -> tauri::Result<()> {
    view.with_webview(|native| native.inner().stop_loading())
}

pub fn mute(view: &Webview, enabled: bool) -> tauri::Result<()> {
    view.with_webview(move |native| native.inner().set_is_muted(enabled))
}

pub fn read_title(
    view: &Webview,
    reply: impl FnOnce(String) + Send + 'static,
) -> tauri::Result<()> {
    view.with_webview(move |native| {
        reply(
            native
                .inner()
                .title()
                .map(|title| title.to_string())
                .unwrap_or_default(),
        );
    })
}

pub async fn clear_data(view: &Webview, cache: bool, cookies: bool) -> Result<(), String> {
    let (sender, receiver) = oneshot::channel();
    view.with_webview(move |native| {
        let Some(manager) = native.inner().website_data_manager() else {
            let _ = sender.send(Err("The WebKit data store is unavailable.".to_owned()));
            return;
        };
        let mut types = WebsiteDataTypes::empty();
        if cache {
            types |= WebsiteDataTypes::DISK_CACHE | WebsiteDataTypes::MEMORY_CACHE;
        }
        if cookies {
            types |= WebsiteDataTypes::COOKIES
                | WebsiteDataTypes::LOCAL_STORAGE
                | WebsiteDataTypes::SESSION_STORAGE
                | WebsiteDataTypes::INDEXEDDB_DATABASES
                | WebsiteDataTypes::SERVICE_WORKER_REGISTRATIONS
                | WebsiteDataTypes::DOM_CACHE;
        }
        manager.clear(
            types,
            glib::TimeSpan(0),
            None::<&gio::Cancellable>,
            move |result| {
                let _ = sender.send(result.map_err(browser::string));
            },
        );
    })
    .map_err(browser::string)?;
    tokio::time::timeout(Duration::from_secs(30), receiver)
        .await
        .map_err(browser::string)?
        .map_err(browser::string)?
}

pub fn install_site(
    view: &Webview,
    app: AppHandle,
    label: String,
    id: u64,
    acceleration: bool,
) -> tauri::Result<()> {
    view.with_webview(move |native| {
        let site = native.inner();
        if !acceleration && let Some(settings) = WebViewExt::settings(&site) {
            settings.set_hardware_acceleration_policy(HardwareAccelerationPolicy::Never);
        }
        let handle = app.clone();
        let window = label.clone();
        site.connect_load_failed(move |_, _, uri, error| {
            if error.matches(NetworkError::Cancelled)
                || error.matches(PolicyError::FrameLoadInterruptedByPolicyChange)
            {
                return false;
            }
            if browser::current_url(&handle, &window, id).is_some_and(|url| url.as_str() == uri) {
                browser::navigation_failed(&handle, &window, id, error.message().to_owned());
            }
            true
        });
        let handle = app.clone();
        let window = label.clone();
        site.connect_title_notify(move |site| {
            if let Some(title) = site.title() {
                browser::title_changed(&handle, &window, id, title.to_string());
            }
        });
        let handle = app.clone();
        let window = label.clone();
        site.connect_enter_fullscreen(move |_| {
            browser::fullscreen(&handle, &window, id, true);
            true
        });
        let handle = app.clone();
        let window = label.clone();
        site.connect_leave_fullscreen(move |_| {
            browser::fullscreen(&handle, &window, id, false);
            true
        });
        install_downloads(&site, app, label, id);
    })
}

fn install_downloads(site: &webkit2gtk::WebView, app: AppHandle, label: String, tab: u64) {
    let Some(context) = site.context() else {
        return;
    };
    let site_ref = site.downgrade();
    let handler = context.connect_download_started(move |_, download| {
        if site_ref
            .upgrade()
            .is_none_or(|site| download.web_view().as_ref() != Some(&site))
        {
            return;
        }
        let active: Rc<RefCell<Option<Download>>> = Rc::default();
        let record = active.clone();
        let handle = app.clone();
        let window = label.clone();
        download.connect_decide_destination(move |download, filename| {
            let Some(site) = download.web_view() else {
                download.cancel();
                return true;
            };
            let source = site.uri().map(|url| url.to_string()).unwrap_or_default();
            let target = download
                .request()
                .and_then(|request| request.uri())
                .map(|uri| uri.to_string())
                .unwrap_or_default();
            let title = site
                .title()
                .map(|title| title.to_string())
                .unwrap_or_default();
            browser::download_navigation(&handle, &window, tab, &target, &source, title);
            let filename = model::safe_filename(filename);
            let path =
                browser::download_settings(&handle, &window)
                    .ok()
                    .and_then(|(folder, ask)| {
                        if ask {
                            choose_destination(&folder, &filename)
                        } else {
                            download_path(&folder, &filename, |_| false)
                        }
                    });
            let Some(path) = path.filter(|path| path.is_absolute() && !path.exists()) else {
                download.cancel();
                return true;
            };
            download.set_allow_overwrite(false);
            download.set_destination(&path.to_string_lossy());
            let item = Download {
                id: browser::next_id(&handle),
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
            browser::download(&handle, &window, item.clone());
            *record.borrow_mut() = Some(item);
            true
        });
        let record = active.clone();
        let handle = app.clone();
        let window = label.clone();
        download.connect_failed(move |_, _| {
            if let Some(mut item) = record.borrow_mut().take() {
                item.state = "interrupted";
                browser::download(&handle, &window, item);
            }
        });
        let handle = app.clone();
        let window = label.clone();
        download.connect_finished(move |download| {
            if let Some(mut item) = active.borrow_mut().take() {
                item.state = "completed";
                item.received_bytes =
                    i64::try_from(download.received_data_length()).unwrap_or(i64::MAX);
                item.total_bytes = item.received_bytes;
                browser::download(&handle, &window, item);
            }
        });
    });
    let handler = RefCell::new(Some(handler));
    site.connect_destroy(move |_| {
        if let Some(handler) = handler.borrow_mut().take() {
            context.disconnect(handler);
        }
    });
}

fn choose_destination(folder: &Path, filename: &str) -> Option<std::path::PathBuf> {
    let dialog = gtk::FileChooserNative::new(
        Some("Save download"),
        None::<&gtk::Window>,
        gtk::FileChooserAction::Save,
        Some("Save"),
        Some("Cancel"),
    );
    dialog.set_current_folder(folder);
    dialog.set_current_name(filename);
    (dialog.run() == gtk::ResponseType::Accept)
        .then(|| dialog.filename())
        .flatten()
}
