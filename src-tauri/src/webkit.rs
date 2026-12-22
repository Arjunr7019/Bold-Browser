use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

use tauri::{
    AppHandle, Manager, Webview,
    menu::{MenuBuilder, MenuItemBuilder, SubmenuBuilder},
    webview::{PageLoadEvent, WebviewBuilder},
};
use tokio::sync::oneshot;
use url::Url;

use crate::{browser, filters, model};

#[cfg_attr(target_os = "linux", path = "webkit_linux.rs")]
#[cfg_attr(target_os = "macos", path = "webkit_macos.rs")]
mod native;
#[cfg(target_os = "linux")]
pub use native::install_site;
pub use native::{NAME, clear_data, mute, stop, version};

const SHORTCUTS: &[(&str, &str, &str)] = &[
    ("new-tab", "New Tab", "CmdOrCtrl+T"),
    ("reopen", "Reopen Closed Tab", "CmdOrCtrl+Shift+T"),
    ("close", "Close Tab", "CmdOrCtrl+W"),
    ("new-window", "New Window", "CmdOrCtrl+N"),
    ("private-window", "New Private Window", "CmdOrCtrl+Shift+N"),
    ("focus", "Focus Address Bar", "CmdOrCtrl+L"),
    ("reload", "Reload", "CmdOrCtrl+R"),
    ("back", "Back", "Alt+Left"),
    ("forward", "Forward", "Alt+Right"),
    ("history", "History", "CmdOrCtrl+H"),
    ("downloads", "Downloads", "CmdOrCtrl+J"),
    ("bookmark", "Bookmark This Page", "CmdOrCtrl+D"),
    ("bookmarks", "Bookmarks", "CmdOrCtrl+Shift+O"),
    ("devtools", "Developer Tools", "CmdOrCtrl+Shift+I"),
];

pub fn install_menu(app: &AppHandle) -> tauri::Result<()> {
    let mut browser_menu = SubmenuBuilder::new(app, "Browser");
    for &(action, label, accelerator) in SHORTCUTS {
        let item = MenuItemBuilder::with_id(action, label)
            .accelerator(accelerator)
            .build(app)?;
        browser_menu = browser_menu.item(&item);
    }
    let application_menu = SubmenuBuilder::new(app, "Bold Browser").quit().build()?;
    app.set_menu(
        MenuBuilder::new(app)
            .item(&application_menu)
            .item(&browser_menu.build()?)
            .build()?,
    )?;
    app.on_menu_event(|app, event| {
        if let Some(&(action, _, _)) = SHORTCUTS.iter().find(|entry| event.id() == entry.0)
            && let Some(window) = app
                .windows()
                .into_values()
                .find(|window| window.is_focused().unwrap_or(false))
        {
            browser::shortcut(app, window.label(), action);
        }
    });
    Ok(())
}

pub fn site_events(
    builder: WebviewBuilder<tauri::Wry>,
    app: AppHandle,
    label: String,
    id: u64,
) -> WebviewBuilder<tauri::Wry> {
    #[cfg(target_os = "macos")]
    let builder = native::download_events(builder, app.clone(), label.clone(), id);
    builder.on_page_load(move |view, payload| {
        let url = payload.url().clone();
        let Some(current) = browser::current_url(&app, &label, id) else {
            return;
        };
        if model::internal_page(&current).is_some()
            || (url.as_str() == model::BLANK && url != current)
        {
            return;
        }
        match payload.event() {
            PageLoadEvent::Started => {
                browser::navigation_started(&app, &label, id, url, false);
            }
            PageLoadEvent::Finished => {
                let app = app.clone();
                let label = label.clone();
                let _ = native::read_title(&view, move |title| {
                    browser::webkit_loaded(&app, &label, id, url, title);
                });
            }
        }
    })
}

pub fn navigate(view: &Webview, url: Url, reload: bool, _javascript: bool) -> tauri::Result<()> {
    if reload && view.url()? == url {
        view.reload()
    } else {
        view.navigate(url)
    }
}

pub fn devtools(view: &Webview) -> tauri::Result<()> {
    view.open_devtools();
    Ok(())
}

use filters::CosmeticIdentifiers;

pub async fn cosmetic_identifiers(view: &Webview) -> CosmeticIdentifiers {
    let (sender, receiver) = oneshot::channel();
    let sender = Mutex::new(Some(sender));
    if view
        .eval_with_callback(filters::COSMETIC_IDENTIFIERS, move |json| {
            if let Some(sender) = sender.lock().expect("cosmetic callback").take() {
                let _ = sender
                    .send(serde_json::from_str::<CosmeticIdentifiers>(&json).unwrap_or_default());
            }
        })
        .is_err()
    {
        return CosmeticIdentifiers::default();
    }
    tokio::time::timeout(std::time::Duration::from_secs(5), receiver)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default()
}

fn download_path(
    folder: &Path,
    filename: &str,
    mut reserved: impl FnMut(&Path) -> bool,
) -> Option<PathBuf> {
    let input = Path::new(filename);
    let stem = input.file_stem()?.to_str()?;
    let extension = input
        .extension()
        .and_then(|part| part.to_str())
        .map(|part| format!(".{part}"))
        .unwrap_or_default();
    (0..1000)
        .map(|index| {
            if index == 0 {
                folder.join(input)
            } else {
                folder.join(format!("{stem} ({index}){extension}"))
            }
        })
        .find(|path| !path.exists() && !reserved(path))
}
