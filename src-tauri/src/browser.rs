use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{
        Mutex, MutexGuard,
        atomic::{AtomicU64, Ordering},
    },
};

use serde::Serialize;
use serde_json::{Value, json};
use tauri::{
    AppHandle, Emitter, EventTarget, LogicalPosition, LogicalSize, Manager, Rect, Webview,
    WebviewUrl, Window, WindowEvent,
    webview::{NewWindowResponse, WebviewBuilder},
    window::WindowBuilder,
};
use url::Url;

#[cfg(windows)]
use crate::{extensions, web_engine::PermissionRequest};
use crate::{
    filters::{self, Filters},
    model::{self, BLANK, NEW_TAB, Page, Profile, SavedTab, SavedWindow},
    web_engine,
};

type Result<T> = std::result::Result<T, String>;
const TOOLBAR: f64 = 76.0;

struct Tab {
    id: u64,
    label: String,
    title: String,
    favicon: Option<String>,
    entries: Vec<Url>,
    index: usize,
    pinned: bool,
    muted: bool,
    #[cfg(not(windows))]
    javascript: bool,
    loading: bool,
    pending: bool,
    error: Option<String>,
}

impl Tab {
    fn url(&self) -> &Url {
        &self.entries[self.index]
    }

    fn push(&mut self, url: Url) {
        if self.url() != &url {
            self.entries.truncate(self.index + 1);
            self.entries.push(url);
            self.index += 1;
        }
    }

    fn snapshot(&self) -> SavedTab {
        SavedTab {
            url: self.url().to_string(),
            pinned: self.pinned,
            muted: self.muted,
        }
    }

    fn render(&self) -> Value {
        json!({
            "id": self.id, "url": self.url(), "title": self.title, "loading": self.loading,
            "pinned": self.pinned, "muted": self.muted, "canGoBack": self.index > 0,
            "canGoForward": self.index + 1 < self.entries.len(),
            "page": model::internal_page(self.url()), "error": self.error, "favicon": self.favicon
        })
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Download {
    pub id: u64,
    pub filename: String,
    pub path: PathBuf,
    pub received_bytes: i64,
    pub total_bytes: i64,
    pub state: &'static str,
}

struct BrowserWindow {
    private: Option<Profile>,
    private_dir: Option<tempfile::TempDir>,
    tabs: Vec<Tab>,
    active: u64,
    closed: Vec<SavedTab>,
    downloads: BTreeMap<u64, Download>,
    panel: f64,
    fullscreen: Option<u64>,
    initialized: bool,
}

impl BrowserWindow {
    fn tab(&self, id: u64) -> Option<&Tab> {
        self.tabs.iter().find(|tab| tab.id == id)
    }

    fn tab_mut(&mut self, id: u64) -> Option<&mut Tab> {
        self.tabs.iter_mut().find(|tab| tab.id == id)
    }

    fn snapshot(&self) -> SavedWindow {
        SavedWindow {
            tabs: self.tabs.iter().map(Tab::snapshot).collect(),
            active_index: self
                .tabs
                .iter()
                .position(|tab| tab.id == self.active)
                .unwrap_or(0),
        }
    }
}

struct Data {
    profile: Profile,
    windows: BTreeMap<String, BrowserWindow>,
    exiting: bool,
    restoring: bool,
}

impl Data {
    fn profile(&self, label: &str) -> Result<&Profile> {
        Ok(self
            .windows
            .get(label)
            .ok_or("This window has closed.")?
            .private
            .as_ref()
            .unwrap_or(&self.profile))
    }

    fn profile_mut(&mut self, label: &str) -> Result<&mut Profile> {
        Ok(self
            .windows
            .get_mut(label)
            .ok_or("This window has closed.")?
            .private
            .as_mut()
            .unwrap_or(&mut self.profile))
    }
}

struct Browser {
    data: Mutex<Data>,
    next: AtomicU64,
    directory: PathBuf,
    session_path: PathBuf,
    filters: Filters,
    #[cfg(any(windows, target_os = "linux"))]
    hardware_acceleration: bool,
    tab_actions: tokio::sync::Mutex<()>,
}

impl Browser {
    fn lock(&self) -> MutexGuard<'_, Data> {
        self.data.lock().expect("browser state")
    }

    fn persist(&self, data: &Data) {
        if data.restoring {
            return;
        }
        let windows: Vec<_> = data
            .windows
            .values()
            .filter(|window| {
                window.private.is_none() && window.initialized && !window.tabs.is_empty()
            })
            .map(BrowserWindow::snapshot)
            .collect();
        if !windows.is_empty()
            && let Err(error) = model::write(&self.session_path, &windows)
        {
            eprintln!("Could not save browsing session: {error}");
        }
    }
}

pub fn next_id(app: &AppHandle) -> u64 {
    app.state::<Browser>().next.fetch_add(1, Ordering::Relaxed)
}

fn chrome_label(window: &str) -> String {
    format!("chrome-{window}")
}

fn emit(app: &AppHandle, window: &str, event: &str, value: impl Serialize + Clone) {
    let _ = app.emit_to(EventTarget::webview(chrome_label(window)), event, value);
}

fn state(app: &AppHandle, window: &str) -> Result<Value> {
    let browser = app.state::<Browser>();
    let data = browser.lock();
    let window = data.windows.get(window).ok_or("This window has closed.")?;
    Ok(json!({
        "tabs": window.tabs.iter().map(Tab::render).collect::<Vec<_>>(),
        "activeId": window.active, "incognito": window.private.is_some()
    }))
}

fn tabs_updated(app: &AppHandle, window: &str) {
    if let Ok(value) = state(app, window) {
        emit(app, window, "tabs-update", value);
    }
}

fn app_url(url: &Url) -> bool {
    let origin = if cfg!(windows) {
        ("http", "tauri.localhost")
    } else {
        ("tauri", "localhost")
    };
    url.scheme() == origin.0
        && url.host_str() == Some(origin.1)
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(url.path(), "/" | "/index.html")
}

#[cfg(test)]
mod tests {
    use super::app_url;
    use url::Url;

    #[test]
    fn toolbar_commands_require_the_platforms_bundled_page() {
        let origin = if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        assert!(app_url(
            &Url::parse(&format!("{origin}/index.html?theme=dark")).unwrap()
        ));
        for url in [
            format!("{origin}/internal/settings.html"),
            format!("{origin}.example.com/"),
            "http://localhost/index.html".into(),
            "https://tauri.localhost/index.html".into(),
        ] {
            assert!(!app_url(&Url::parse(&url).unwrap()), "{url}");
        }
    }
}

fn layout(app: &AppHandle, label: &str, focus: bool) -> tauri::Result<()> {
    let Some(window) = app.get_window(label) else {
        return Ok(());
    };
    let size = window
        .inner_size()?
        .to_logical::<f64>(window.scale_factor()?);
    let browser = app.state::<Browser>();
    let (webviews, top) = {
        let data = browser.lock();
        let Some(entry) = data.windows.get(label) else {
            return Ok(());
        };
        let top = if entry.fullscreen == Some(entry.active) {
            0.0
        } else {
            entry.panel.max(TOOLBAR)
        };
        let webviews = entry
            .tabs
            .iter()
            .map(|tab| {
                (
                    &tab.label,
                    tab.id == entry.active
                        && tab.error.is_none()
                        && model::internal_page(tab.url()).is_none(),
                )
            })
            .map(|(label, visible)| (label.clone(), visible))
            .collect::<Vec<_>>();
        (webviews, top)
    };
    for (label, visible) in webviews {
        if let Some(view) = app.get_webview(&label) {
            if visible {
                view.set_bounds(Rect {
                    position: LogicalPosition::new(0.0, top).into(),
                    size: LogicalSize::new(size.width, (size.height - top).max(1.0)).into(),
                })?;
                view.show()?;
                if focus {
                    view.set_focus()?;
                }
            } else {
                view.hide()?;
            }
        }
    }
    Ok(())
}

fn create_window(app: &AppHandle, private: bool, saved: Option<SavedWindow>) -> Result<String> {
    let label = format!("window-{}", next_id(app));
    let private_dir = private
        .then(|| tempfile::Builder::new().prefix("bold-private-").tempdir())
        .transpose()
        .map_err(string)?;
    let window = WindowBuilder::new(app, &label)
        .title(if private {
            "Bold Browser · Private"
        } else {
            "Bold Browser"
        })
        .inner_size(1210.0, 800.0)
        .min_inner_size(660.0, 400.0)
        .visible(false)
        .build()
        .map_err(string)?;
    let browser = app.state::<Browser>();
    browser.lock().windows.insert(
        label.clone(),
        BrowserWindow {
            private: private.then(Profile::default),
            private_dir,
            tabs: Vec::new(),
            active: 0,
            closed: Vec::new(),
            downloads: BTreeMap::new(),
            panel: TOOLBAR,
            fullscreen: None,
            initialized: false,
        },
    );

    let window_app = app.clone();
    let window_label = label.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
            let _ = layout(&window_app, &window_label, false);
        }
        WindowEvent::Destroyed => {
            #[cfg(windows)]
            web_engine::cancel_permissions(&window_app, &window_label, None);
            let browser = window_app.state::<Browser>();
            let mut data = browser.lock();
            if !data.exiting {
                browser.persist(&data);
            }
            let private_dir = data
                .windows
                .remove(&window_label)
                .and_then(|window| window.private_dir);
            if !data.exiting {
                browser.persist(&data);
            }
            drop(data);
            if let Some(folder) = private_dir {
                tauri::async_runtime::spawn(async move {
                    // WebView2 may retain the profile folder briefly after its controller closes.
                    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                    drop(folder);
                });
            }
        }
        _ => {}
    });

    let startup = (|| {
        let size = window.inner_size().map_err(string)?;
        let settings = browser.lock().profile(&label)?.settings.clone();
        let chrome_url = format!("index.html?theme={}", settings.text("theme"));
        let chrome = window
            .add_child(
                WebviewBuilder::new(chrome_label(&label), WebviewUrl::App(chrome_url.into()))
                    .auto_resize()
                    .data_directory(browser.directory.join("Chrome"))
                    .on_navigation(app_url)
                    .on_new_window(|_, _| NewWindowResponse::Deny),
                LogicalPosition::new(0, 0),
                size,
            )
            .map_err(string)?;
        #[cfg(windows)]
        web_engine::install_chrome(&chrome, app.clone(), label.clone()).map_err(string)?;
        #[cfg(not(windows))]
        let _ = chrome;

        let hidden_test =
            cfg!(debug_assertions) && std::env::var_os("BOLD_BROWSER_HIDDEN_TEST").is_some();
        let fallback = if !private && settings.text("startupBehavior") == "homepage" {
            settings.text("homepage")
        } else if private && hidden_test {
            BLANK
        } else {
            NEW_TAB
        };
        let saved = saved
            .filter(|value| !value.tabs.is_empty())
            .unwrap_or_else(|| SavedWindow {
                tabs: vec![SavedTab {
                    url: fallback.to_owned(),
                    pinned: false,
                    muted: false,
                }],
                active_index: 0,
            });
        let active_index = saved.active_index.min(saved.tabs.len() - 1);
        for (index, tab) in saved.tabs.into_iter().enumerate() {
            add_tab(app, &label, tab, index == active_index)?;
        }
        browser
            .lock()
            .windows
            .get_mut(&label)
            .ok_or("This window has closed.")?
            .initialized = true;
        if !hidden_test {
            window.show().map_err(string)?;
        }
        layout(app, &label, false).map_err(string)?;
        tabs_updated(app, &label);
        Ok::<_, String>(())
    })();
    if startup.is_err() {
        let _ = window.destroy();
    }
    startup.map(|()| label)
}

fn add_tab(app: &AppHandle, label: &str, saved: SavedTab, activate: bool) -> Result<u64> {
    let browser = app.state::<Browser>();
    let id = next_id(app);
    {
        let mut data = browser.lock();
        let entry = data
            .windows
            .get_mut(label)
            .ok_or("This window has closed.")?;
        let url = Url::parse(&saved.url)
            .ok()
            .filter(|url| model::internal_page(url).is_some())
            .or_else(|| model::web_url(&saved.url))
            .unwrap_or_else(|| Url::parse(BLANK).unwrap());
        let tab = Tab {
            id,
            label: format!("site-{id}"),
            title: String::new(),
            favicon: None,
            entries: vec![url],
            index: 0,
            pinned: saved.pinned,
            muted: saved.muted,
            #[cfg(not(windows))]
            javascript: true,
            loading: false,
            pending: false,
            error: None,
        };
        let at = if tab.pinned {
            entry.tabs.iter().take_while(|tab| tab.pinned).count()
        } else {
            entry.tabs.len()
        };
        entry.tabs.insert(at, tab);
    }
    if activate {
        activate_tab(app, label, id)?;
    } else {
        tabs_updated(app, label);
    }
    save_session(app);
    Ok(id)
}

fn activate_tab(app: &AppHandle, label: &str, id: u64) -> Result<()> {
    let browser = app.state::<Browser>();
    let (previous, site, url, was_fullscreen, error) = {
        let mut data = browser.lock();
        let entry = data
            .windows
            .get_mut(label)
            .ok_or("This window has closed.")?;
        let tab = entry.tab(id).ok_or("This tab has closed.")?;
        let (site, url, error) = (tab.label.clone(), tab.url().clone(), tab.error.is_some());
        let previous = entry.active;
        let was_fullscreen = previous != id && entry.fullscreen.take().is_some();
        entry.active = id;
        (previous, site, url, was_fullscreen, error)
    };
    #[cfg(windows)]
    if previous != id {
        web_engine::cancel_permissions(app, label, Some(previous));
    }
    if was_fullscreen {
        if let Some(window) = app.get_window(label) {
            let _ = window.set_fullscreen(false);
        }
        if let Some(view) = view_for(app, label, previous) {
            let _ = view.eval("document.exitFullscreen?.().catch(() => {});");
        }
    }
    if model::internal_page(&url).is_none() && !error && app.get_webview(&site).is_none() {
        load(app, label, id, url, false)?;
    }
    layout(app, label, false).map_err(string)?;
    tabs_updated(app, label);
    save_session(app);
    Ok(())
}

fn close_tab(app: &AppHandle, label: &str, id: u64) -> Result<()> {
    let browser = app.state::<Browser>();
    let (site, next, exit_fullscreen) = {
        let mut data = browser.lock();
        let entry = data
            .windows
            .get_mut(label)
            .ok_or("This window has closed.")?;
        let index = entry
            .tabs
            .iter()
            .position(|tab| tab.id == id)
            .ok_or("This tab has closed.")?;
        let removed = entry.tabs.remove(index);
        let exit_fullscreen = entry.fullscreen == Some(id);
        if exit_fullscreen {
            entry.fullscreen = None;
        }
        if entry.closed.len() == 30 {
            entry.closed.remove(0);
        }
        entry.closed.push(removed.snapshot());
        let next = if entry.active == id {
            entry
                .tabs
                .get(index.min(entry.tabs.len().saturating_sub(1)))
                .map(|tab| tab.id)
        } else {
            Some(entry.active)
        };
        (removed.label, next, exit_fullscreen)
    };
    #[cfg(windows)]
    web_engine::cancel_permissions(app, label, Some(id));
    if let Some(view) = app.get_webview(&site) {
        view.close().map_err(string)?;
    }
    if exit_fullscreen && let Some(window) = app.get_window(label) {
        let _ = window.set_fullscreen(false);
    }
    match next {
        Some(id) => activate_tab(app, label, id)?,
        None => {
            add_tab(
                app,
                label,
                SavedTab {
                    url: NEW_TAB.into(),
                    pinned: false,
                    muted: false,
                },
                true,
            )?;
        }
    }
    Ok(())
}

fn site_builder(
    app: &AppHandle,
    label: &str,
    view_label: &str,
    id: Option<u64>,
) -> Result<WebviewBuilder<tauri::Wry>> {
    let browser = app.state::<Browser>();
    let (private, folder, script, javascript) = {
        let data = browser.lock();
        let entry = data.windows.get(label).ok_or("This window has closed.")?;
        let folder = entry
            .private_dir
            .as_ref()
            .map(|directory| directory.path().join("WebView"))
            .unwrap_or_else(|| browser.directory.join("WebView"));
        let profile = data.profile(label)?;
        (
            entry.private.is_some(),
            folder,
            filters::document_start(profile),
            profile.settings.flag("javascriptEnabled"),
        )
    };
    let mut builder =
        WebviewBuilder::new(view_label, WebviewUrl::External(Url::parse(BLANK).unwrap()))
            .data_directory(folder)
            .incognito(private)
            .focused(false)
            .on_navigation(|url| url.as_str() == BLANK || model::web_url(url.as_str()).is_some());
    #[cfg(windows)]
    {
        let _ = javascript;
        builder = builder.browser_extensions_enabled(!private);
        if !browser.hardware_acceleration {
            builder = builder.additional_browser_args("--disable-gpu");
        }
    }
    #[cfg(not(windows))]
    {
        if !javascript {
            builder = builder.disable_javascript();
        }
        if let Some(id) = id {
            builder = web_engine::site_events(builder, app.clone(), label.to_owned(), id);
        }
    }
    if id.is_some() && !script.is_empty() {
        builder = builder.initialization_script(script);
    }
    let popup_app = app.clone();
    let popup_label = label.to_owned();
    Ok(builder.on_new_window(move |url, _| {
        if let Some(url) = model::web_url(url.as_str()) {
            let app = popup_app.clone();
            let label = popup_label.clone();
            tauri::async_runtime::spawn(async move {
                let browser = app.state::<Browser>();
                let _guard = browser.tab_actions.lock().await;
                let _ = add_tab(
                    &app,
                    &label,
                    SavedTab {
                        url: url.to_string(),
                        pinned: false,
                        muted: false,
                    },
                    true,
                );
            });
        }
        NewWindowResponse::Deny
    }))
}

fn load(app: &AppHandle, label: &str, id: u64, url: Url, reload: bool) -> Result<()> {
    let browser = app.state::<Browser>();
    #[cfg(windows)]
    web_engine::cancel_permissions(app, label, Some(id));
    let (site, muted, javascript, script_changed) = {
        let mut data = browser.lock();
        let javascript = data.profile(label)?.settings.flag("javascriptEnabled");
        let tab = data
            .windows
            .get_mut(label)
            .and_then(|entry| entry.tab_mut(id))
            .ok_or("This tab has closed.")?;
        #[cfg(not(windows))]
        let script_changed = std::mem::replace(&mut tab.javascript, javascript) != javascript;
        #[cfg(windows)]
        let script_changed = false;
        tab.error = None;
        tab.favicon = None;
        tab.loading = model::internal_page(&url).is_none();
        tab.pending = tab.loading;
        if !reload {
            tab.title = String::new();
        }
        (tab.label.clone(), tab.muted, javascript, script_changed)
    };
    let result = (|| {
        if script_changed && let Some(view) = app.get_webview(&site) {
            view.close().map_err(string)?;
        }
        if model::internal_page(&url).is_some() {
            if let Some(view) = app.get_webview(&site) {
                web_engine::stop(&view).map_err(string)?;
            }
        } else if let Some(view) = app.get_webview(&site) {
            web_engine::navigate(&view, url, reload, javascript).map_err(string)?;
        } else {
            let window = app.get_window(label).ok_or("This window has closed.")?;
            let view = window
                .add_child(
                    site_builder(app, label, &site, Some(id))?,
                    LogicalPosition::new(0.0, TOOLBAR),
                    LogicalSize::new(1, 1),
                )
                .map_err(string)?;
            #[cfg(windows)]
            web_engine::install_site(&view, app.clone(), label.into(), id, url, muted, javascript)
                .map_err(string)?;
            #[cfg(not(windows))]
            {
                #[cfg(target_os = "linux")]
                web_engine::install_site(
                    &view,
                    app.clone(),
                    label.into(),
                    id,
                    browser.hardware_acceleration,
                )
                .map_err(string)?;
                web_engine::mute(&view, muted).map_err(string)?;
                web_engine::navigate(&view, url, false, javascript).map_err(string)?;
            }
        }
        Ok::<_, String>(())
    })();
    if let Err(error) = &result {
        navigation_failed(app, label, id, error.clone());
    }
    layout(app, label, false).map_err(string)?;
    tabs_updated(app, label);
    result
}

pub fn profile_view(app: &AppHandle, label: &str) -> Result<Webview> {
    let view_label = format!("profile-{label}");
    if let Some(view) = app.get_webview(&view_label) {
        return Ok(view);
    }
    let window = app.get_window(label).ok_or("This window has closed.")?;
    let view = window
        .add_child(
            site_builder(app, label, &view_label, None)?,
            LogicalPosition::new(0.0, TOOLBAR),
            LogicalSize::new(1, 1),
        )
        .map_err(string)?;
    view.hide().map_err(string)?;
    Ok(view)
}

fn navigate(app: &AppHandle, label: &str, id: u64, url: Url) -> Result<()> {
    let browser = app.state::<Browser>();
    let url = {
        let mut data = browser.lock();
        let url = if data.profile(label)?.settings.flag("httpsUpgrade") {
            model::https_upgrade(&url).unwrap_or(url)
        } else {
            url
        };
        let tab = data
            .windows
            .get_mut(label)
            .and_then(|entry| entry.tab_mut(id))
            .ok_or("This tab has closed.")?;
        tab.push(url.clone());
        url
    };
    let result = load(app, label, id, url, false);
    save_session(app);
    result
}

fn step(app: &AppHandle, label: &str, id: u64, backwards: bool) -> Result<()> {
    let browser = app.state::<Browser>();
    let url = {
        let mut data = browser.lock();
        let tab = data
            .windows
            .get_mut(label)
            .and_then(|entry| entry.tab_mut(id))
            .ok_or("This tab has closed.")?;
        let next = if backwards {
            tab.index.checked_sub(1)
        } else {
            Some(tab.index + 1)
        };
        let Some(next) = next.filter(|next| *next < tab.entries.len()) else {
            return Ok(());
        };
        tab.index = next;
        tab.url().clone()
    };
    let result = load(app, label, id, url, false);
    save_session(app);
    result
}

fn view_for(app: &AppHandle, window: &str, id: u64) -> Option<Webview> {
    let label = app
        .state::<Browser>()
        .lock()
        .windows
        .get(window)?
        .tab(id)?
        .label
        .clone();
    app.get_webview(&label)
}

fn save_session(app: &AppHandle) {
    let browser = app.state::<Browser>();
    let data = browser.lock();
    if !data.exiting {
        browser.persist(&data);
    }
}

pub fn navigation_started(
    app: &AppHandle,
    label: &str,
    id: u64,
    url: Url,
    redirect: bool,
) -> Option<Url> {
    let browser = app.state::<Browser>();
    #[cfg(windows)]
    let upgraded = {
        let data = browser.lock();
        let profile = data.profile(label).ok()?;
        profile
            .settings
            .flag("httpsUpgrade")
            .then(|| model::https_upgrade(&url))
            .flatten()
    };
    #[cfg(not(windows))]
    let upgraded: Option<Url> = None;
    {
        let mut data = browser.lock();
        let tab = data.windows.get_mut(label)?.tab_mut(id)?;
        if tab.pending || redirect {
            tab.entries[tab.index] = upgraded.as_ref().unwrap_or(&url).clone();
        } else {
            tab.push(upgraded.as_ref().unwrap_or(&url).clone());
        }
        tab.pending = upgraded.is_some();
        tab.loading = true;
        tab.error = None;
        tab.favicon = None;
    }
    #[cfg(windows)]
    web_engine::cancel_permissions(app, label, Some(id));
    tabs_updated(app, label);
    upgraded
}

pub fn location_changed(
    app: &AppHandle,
    label: &str,
    id: u64,
    url: Url,
    title: String,
    same_document: bool,
) {
    let browser = app.state::<Browser>();
    {
        let mut data = browser.lock();
        let Some(tab) = data
            .windows
            .get_mut(label)
            .and_then(|entry| entry.tab_mut(id))
        else {
            return;
        };
        if model::internal_page(tab.url()).is_some() {
            return;
        }
        if same_document {
            tab.push(url.clone());
        } else {
            tab.entries[tab.index] = url.clone();
        }
        tab.loading = false;
        tab.pending = false;
        tab.error = None;
        tab.title = title.clone();
        if let Ok(profile) = data.profile_mut(label)
            && let Err(error) = profile.visit(url.to_string(), title)
        {
            eprintln!("Could not save history: {error}");
        }
    }
    refresh_protection(app, label, id);
    tabs_updated(app, label);
    save_session(app);
}

#[cfg(not(windows))]
pub fn webkit_loaded(app: &AppHandle, label: &str, id: u64, url: Url, title: String) {
    let browser = app.state::<Browser>();
    let should_update = browser
        .lock()
        .windows
        .get(label)
        .and_then(|window| window.tab(id))
        .is_some_and(|tab| tab.error.is_none());
    if should_update {
        location_changed(app, label, id, url, title, false);
    }
}

#[cfg(any(windows, target_os = "linux"))]
pub fn title_changed(app: &AppHandle, label: &str, id: u64, title: String) {
    if let Some(tab) = app
        .state::<Browser>()
        .lock()
        .windows
        .get_mut(label)
        .and_then(|entry| entry.tab_mut(id))
        && model::internal_page(tab.url()).is_none()
    {
        tab.title = title;
    }
    tabs_updated(app, label);
}

#[cfg(windows)]
pub fn favicon_changed(app: &AppHandle, label: &str, id: u64, url: &Url, favicon: Option<String>) {
    {
        let browser = app.state::<Browser>();
        let mut data = browser.lock();
        let Some(tab) = data
            .windows
            .get_mut(label)
            .and_then(|entry| entry.tab_mut(id))
        else {
            return;
        };
        if tab.url() != url || tab.pending || tab.error.is_some() || tab.favicon == favicon {
            return;
        }
        tab.favicon = favicon;
    }
    tabs_updated(app, label);
}

pub fn navigation_failed(app: &AppHandle, label: &str, id: u64, message: String) {
    if let Some(tab) = app
        .state::<Browser>()
        .lock()
        .windows
        .get_mut(label)
        .and_then(|entry| entry.tab_mut(id))
        && model::internal_page(tab.url()).is_none()
    {
        tab.error = Some(message);
        tab.favicon = None;
        tab.pending = false;
        tab.loading = false;
    }
    let _ = layout(app, label, false);
    tabs_updated(app, label);
    save_session(app);
}

pub fn current_url(app: &AppHandle, label: &str, id: u64) -> Option<Url> {
    Some(
        app.state::<Browser>()
            .lock()
            .windows
            .get(label)?
            .tab(id)?
            .url()
            .clone(),
    )
}

#[cfg(windows)]
pub fn filter_request(
    app: &AppHandle,
    label: &str,
    id: u64,
    target: &str,
    kind: &str,
    method: &str,
) -> bool {
    let browser = app.state::<Browser>();
    let Some(source) = current_url(app, label, id) else {
        return false;
    };
    let Some(host) = source.host_str() else {
        return false;
    };
    if !browser
        .lock()
        .profile(label)
        .is_ok_and(|profile| profile.shields(host))
        || !browser
            .filters
            .blocked(target, source.as_str(), kind, method)
    {
        return false;
    }
    if let Ok(profile) = browser.lock().profile_mut(label) {
        *profile.blocked.entry(host.into()).or_default() += 1;
    }
    true
}

fn refresh_protection(app: &AppHandle, label: &str, id: u64) {
    let (Some(view), Some(url)) = (view_for(app, label, id), current_url(app, label, id)) else {
        return;
    };
    if model::internal_page(&url).is_some() {
        return;
    }
    let app = app.clone();
    let label = label.to_owned();
    tauri::async_runtime::spawn(async move {
        let browser = app.state::<Browser>();
        let (javascript, cosmetic) = {
            let data = browser.lock();
            let Ok(profile) = data.profile(&label) else {
                return;
            };
            (
                profile.settings.flag("javascriptEnabled"),
                profile.shields(url.host_str().unwrap_or_default())
                    && profile.settings.flag("cosmeticFilteringEnabled"),
            )
        };
        if !javascript {
            return;
        }
        let identifiers = if cosmetic {
            web_engine::cosmetic_identifiers(&view).await
        } else {
            filters::CosmeticIdentifiers::default()
        };
        let script = {
            let data = browser.lock();
            if data
                .windows
                .get(&label)
                .and_then(|entry| entry.tab(id))
                .map(Tab::url)
                != Some(&url)
            {
                return;
            }
            let Ok(profile) = data.profile(&label) else {
                return;
            };
            filters::styling(
                &browser.filters,
                profile,
                &url,
                &identifiers.classes,
                &identifiers.ids,
            )
        };
        let _ = view.eval(script);
    });
}

#[cfg(windows)]
pub fn permission_request(
    app: &AppHandle,
    label: &str,
    id: u64,
    origin: &str,
    permission: &str,
) -> Option<bool> {
    let browser = app.state::<Browser>();
    let data = browser.lock();
    let entry = data.windows.get(label)?;
    if entry.active != id || entry.tab(id).is_none() {
        return Some(false);
    }
    data.profile(label)
        .ok()?
        .permissions
        .get(&format!("{origin}|{permission}"))
        .map(|entry| entry.decision == "granted")
}

#[cfg(windows)]
pub fn show_permission(app: &AppHandle, label: &str, request: &PermissionRequest) {
    emit(app, label, "permission-request", request);
}

#[cfg(windows)]
pub fn dismiss_permission(app: &AppHandle, label: &str, id: u64) {
    emit(app, label, "permission-cancelled", id);
}

pub fn download(app: &AppHandle, label: &str, record: Download) {
    if let Some(window) = app.state::<Browser>().lock().windows.get_mut(label) {
        if window.downloads.len() >= 250
            && !window.downloads.contains_key(&record.id)
            && let Some(old) = window
                .downloads
                .values()
                .find(|entry| entry.state != "progressing")
                .map(|entry| entry.id)
        {
            window.downloads.remove(&old);
        }
        window.downloads.insert(record.id, record.clone());
    }
    emit(app, label, "download-update", record);
}

pub fn download_navigation(
    app: &AppHandle,
    label: &str,
    id: u64,
    target: &str,
    source: &str,
    title: String,
) {
    let browser = app.state::<Browser>();
    {
        let mut data = browser.lock();
        let Some(tab) = data
            .windows
            .get_mut(label)
            .and_then(|entry| entry.tab_mut(id))
        else {
            return;
        };
        if !tab.loading || tab.url().as_str() != target {
            return;
        }
        let previous = model::web_url(source).unwrap_or_else(|| Url::parse(BLANK).unwrap());
        if tab.index > 0 && tab.entries[tab.index - 1] == previous {
            tab.entries.remove(tab.index);
            tab.index -= 1;
        } else {
            tab.entries[tab.index] = previous;
        }
        tab.loading = false;
        tab.pending = false;
        tab.title = title;
    }
    let _ = layout(app, label, false);
    tabs_updated(app, label);
    save_session(app);
}

pub fn download_settings(app: &AppHandle, label: &str) -> Result<(PathBuf, bool)> {
    let browser = app.state::<Browser>();
    let data = browser.lock();
    let settings = &data.profile(label)?.settings;
    let configured = PathBuf::from(settings.text("downloadLocation"));
    let folder = if configured.is_absolute() && configured.is_dir() {
        configured
    } else {
        app.path().download_dir().map_err(string)?
    };
    Ok((folder, settings.flag("askWhereToSaveDownloads")))
}

#[cfg(any(windows, target_os = "linux"))]
pub fn fullscreen(app: &AppHandle, label: &str, tab: u64, enabled: bool) {
    let browser = app.state::<Browser>();
    {
        let mut data = browser.lock();
        let Some(window) = data.windows.get_mut(label) else {
            return;
        };
        if window.active != tab || enabled == (window.fullscreen == Some(tab)) {
            return;
        }
        window.fullscreen = enabled.then_some(tab);
    }
    if let Some(window) = app.get_window(label) {
        let _ = window.set_fullscreen(enabled);
    }
    let _ = layout(app, label, false);
}

pub fn shortcut(app: &AppHandle, label: &str, action: &'static str) {
    let app = app.clone();
    let label = label.to_owned();
    tauri::async_runtime::spawn(async move {
        let browser = app.state::<Browser>();
        let _guard = browser.tab_actions.lock().await;
        let result = perform_shortcut(&app, &label, action);
        if let Err(error) = result {
            emit(&app, &label, "browser-error", error);
        }
    });
}

fn perform_shortcut(app: &AppHandle, label: &str, action: &str) -> Result<()> {
    let browser = app.state::<Browser>();
    let (active, switch) = {
        let data = browser.lock();
        let entry = data.windows.get(label).ok_or("This window has closed.")?;
        let index = entry
            .tabs
            .iter()
            .position(|tab| tab.id == entry.active)
            .unwrap_or(0);
        let step = if action == "previous-tab" {
            entry.tabs.len().saturating_sub(1)
        } else {
            1
        };
        (
            entry.active,
            entry
                .tabs
                .get((index + step) % entry.tabs.len().max(1))
                .map(|tab| tab.id),
        )
    };
    match action {
        "focus" => {
            if let Some(view) = app.get_webview(&chrome_label(label)) {
                view.set_focus().map_err(string)?;
            }
            emit(app, label, "focus-address-bar", ());
        }
        "new-tab" | "settings" | "history" | "bookmarks" | "downloads" => {
            let url = if action == "new-tab" {
                NEW_TAB.into()
            } else {
                format!("bold://{action}")
            };
            add_tab(
                app,
                label,
                SavedTab {
                    url,
                    pinned: false,
                    muted: false,
                },
                true,
            )?;
        }
        "close" => close_tab(app, label, active)?,
        "reopen" => {
            reopen(app, label)?;
        }
        "new-window" | "private-window" => {
            create_window(app, action == "private-window", None)?;
        }
        "reload" => {
            if let Some(url) = current_url(app, label, active) {
                load(app, label, active, url, true)?;
            }
        }
        "back" | "forward" => step(app, label, active, action == "back")?,
        "previous-tab" | "next-tab" => {
            if let Some(id) = switch {
                activate_tab(app, label, id)?;
            }
        }
        "devtools" => {
            if let Some(view) = view_for(app, label, active) {
                web_engine::devtools(&view).map_err(string)?;
            }
        }
        "bookmark" => {
            if let Some(url) = current_url(app, label, active) {
                let mut data = browser.lock();
                let title = data
                    .windows
                    .get(label)
                    .and_then(|window| window.tab(active))
                    .map(|tab| tab.title.clone())
                    .unwrap_or_default();
                bookmark(data.profile_mut(label)?, url.as_str(), &title)?;
                emit(app, label, "bookmark-added", ());
            }
        }
        _ => return Err("Unknown shortcut.".into()),
    }
    Ok(())
}

fn reopen(app: &AppHandle, label: &str) -> Result<Value> {
    let browser = app.state::<Browser>();
    let closed = browser
        .lock()
        .windows
        .get_mut(label)
        .ok_or("This window has closed.")?
        .closed
        .pop();
    match closed {
        Some(tab) => add_tab(app, label, tab, true).map(|id| json!({ "id": id })),
        None => Ok(Value::Null),
    }
}

fn bookmark(profile: &mut Profile, url: &str, title: &str) -> Result<()> {
    if profile.file.is_some()
        && model::web_url(url).is_some()
        && !profile.bookmarks.iter().any(|item| item.url == url)
    {
        profile
            .update(|profile| {
                profile.bookmarks.push(Page {
                    url: url.into(),
                    title: title.into(),
                    visited_at: None,
                    added_at: Some(model::now()),
                })
            })
            .map_err(string)?;
    }
    Ok(())
}

fn text<'a>(args: &'a Value, key: &str) -> Result<&'a str> {
    args[key].as_str().ok_or_else(|| format!("Missing {key}."))
}

fn flag(args: &Value, key: &str) -> Result<bool> {
    args[key].as_bool().ok_or_else(|| format!("Missing {key}."))
}

fn num(args: &Value, key: &str) -> Result<u64> {
    args[key].as_u64().ok_or_else(|| format!("Missing {key}."))
}

pub fn string(error: impl std::fmt::Display) -> String {
    error.to_string()
}

#[tauri::command]
async fn browser(view: Webview, action: String, args: Value) -> Result<Value> {
    let window = view.window();
    let label = window.label();
    if view.label() != chrome_label(label) || !app_url(&view.url().map_err(string)?) {
        return Err("This command requires the browser toolbar.".into());
    }
    dispatch(view.app_handle(), &window, &action, &args).await
}

async fn dispatch(app: &AppHandle, window: &Window, action: &str, args: &Value) -> Result<Value> {
    let label = window.label();
    let browser = app.state::<Browser>();
    let _guard = if action != "tabs:get"
        && (action.starts_with("tabs:")
            || action.starts_with("nav:")
            || action.starts_with("window:")
            || action == "adblock:site")
    {
        Some(browser.tab_actions.lock().await)
    } else {
        None
    };
    match action {
        "tabs:get" => return state(app, label),
        "tabs:new" | "tabs:duplicate" => {
            let saved = {
                let data = browser.lock();
                if action == "tabs:duplicate" {
                    data.windows
                        .get(label)
                        .and_then(|entry| entry.tab(args["id"].as_u64()?))
                        .ok_or("This tab has closed.")?
                        .snapshot()
                } else {
                    let profile = data.profile(label)?;
                    let url =
                        model::address(args["url"].as_str().unwrap_or(NEW_TAB), &profile.settings)?;
                    SavedTab {
                        url: url.to_string(),
                        pinned: false,
                        muted: false,
                    }
                }
            };
            return add_tab(app, label, saved, true).map(|id| json!({ "id": id }));
        }
        "tabs:close" => close_tab(app, label, num(args, "id")?)?,
        "tabs:activate" => activate_tab(app, label, num(args, "id")?)?,
        "tabs:reopen" => return reopen(app, label),
        "tabs:pin" | "tabs:mute" => {
            let id = num(args, "id")?;
            let enabled = flag(args, "enabled")?;
            {
                let mut data = browser.lock();
                let entry = data
                    .windows
                    .get_mut(label)
                    .ok_or("This window has closed.")?;
                let tab = entry.tab_mut(id).ok_or("This tab has closed.")?;
                if action == "tabs:pin" {
                    tab.pinned = enabled;
                    entry.tabs.sort_by_key(|tab| !tab.pinned);
                } else {
                    tab.muted = enabled;
                }
            }
            if action == "tabs:mute"
                && let Some(view) = view_for(app, label, id)
            {
                web_engine::mute(&view, enabled).map_err(string)?;
            }
            tabs_updated(app, label);
            save_session(app);
        }
        "nav:navigate" => {
            let url = model::address(text(args, "url")?, &browser.lock().profile(label)?.settings)?;
            navigate(app, label, num(args, "id")?, url)?;
        }
        "nav:back" | "nav:forward" => step(app, label, num(args, "id")?, action == "nav:back")?,
        "nav:reload" => {
            let id = num(args, "id")?;
            let url = current_url(app, label, id).ok_or("This tab has closed.")?;
            load(app, label, id, url, true)?;
        }
        "nav:stop" | "nav:devtools" => {
            let id = num(args, "id")?;
            if let Some(view) = view_for(app, label, id) {
                if action == "nav:stop" {
                    web_engine::stop(&view).map_err(string)?;
                    if let Some(tab) = browser
                        .lock()
                        .windows
                        .get_mut(label)
                        .and_then(|entry| entry.tab_mut(id))
                    {
                        tab.loading = false;
                        tab.pending = false;
                    }
                    tabs_updated(app, label);
                } else {
                    web_engine::devtools(&view).map_err(string)?;
                }
            }
        }
        "window:new" | "window:private" => {
            return create_window(app, action == "window:private", None)
                .map(|id| json!({ "id": id }));
        }
        "chrome:panel" => {
            let bottom = args["bottom"]
                .as_f64()
                .unwrap_or(TOOLBAR)
                .clamp(TOOLBAR, 1200.0);
            browser
                .lock()
                .windows
                .get_mut(label)
                .ok_or("This window has closed.")?
                .panel = bottom;
            layout(app, label, false).map_err(string)?;
        }
        "history:get" => return Ok(json!(browser.lock().profile(label)?.history)),
        "history:clear" => browser
            .lock()
            .profile_mut(label)?
            .update(|profile| profile.history.clear())
            .map_err(string)?,
        "bookmarks:get" => return Ok(json!(browser.lock().profile(label)?.bookmarks)),
        "bookmarks:add" => bookmark(
            browser.lock().profile_mut(label)?,
            text(args, "url")?,
            text(args, "title")?,
        )?,
        "bookmarks:remove" => browser
            .lock()
            .profile_mut(label)?
            .update(|profile| {
                profile
                    .bookmarks
                    .retain(|page| page.url != args["url"].as_str().unwrap_or_default());
            })
            .map_err(string)?,
        "downloads:get" => {
            return Ok(json!(
                browser
                    .lock()
                    .windows
                    .get(label)
                    .ok_or("This window has closed.")?
                    .downloads
                    .values()
                    .rev()
                    .collect::<Vec<_>>()
            ));
        }
        "settings:get" => return Ok(json!(browser.lock().profile(label)?.settings)),
        "settings:set" => {
            return update_setting(app, label, text(args, "key")?, args["value"].clone());
        }
        "adblock:state" => {
            let data = browser.lock();
            let entry = data.windows.get(label).ok_or("This window has closed.")?;
            let profile = data.profile(label)?;
            let host = entry
                .tab(entry.active)
                .and_then(|tab| tab.url().host_str())
                .unwrap_or_default();
            return Ok(json!({
                "enabled": profile.settings.flag("adBlockEnabled"), "engine": "adblock-rust", "host": host,
                "networkFiltering": cfg!(windows),
                "siteEnabled": profile.site_enabled(host), "blockedOnSite": profile.blocked.get(host).copied().unwrap_or(0),
                "totalBlocked": profile.blocked.values().sum::<u64>()
            }));
        }
        "adblock:site" => {
            let host = text(args, "host")?;
            let enabled = flag(args, "enabled")?;
            let active = {
                let mut data = browser.lock();
                let entry = data.windows.get(label).ok_or("This window has closed.")?;
                let active = entry.tab(entry.active).ok_or("This tab has closed.")?;
                if active.url().host_str() != Some(host) {
                    return Err("The active site changed.".into());
                }
                let id = active.id;
                data.profile_mut(label)?
                    .update(|profile| {
                        if enabled {
                            profile.disabled_sites.remove(host);
                        } else {
                            profile.disabled_sites.insert(host.into(), true);
                        }
                    })
                    .map_err(string)?;
                id
            };
            if let Some(view) = view_for(app, label, active) {
                view.close().map_err(string)?;
            }
            activate_tab(app, label, active)?;
        }
        "adblock:update" => {
            return Ok(match browser.filters.refresh().await {
                Ok(()) => json!({ "ok": true }),
                Err(error) => json!({ "ok": false, "error": error }),
            });
        }
        "permissions:get" => {
            return Ok(json!(
                browser
                    .lock()
                    .profile(label)?
                    .permissions
                    .values()
                    .collect::<Vec<_>>()
            ));
        }
        "permissions:remove" => {
            let key = format!("{}|{}", text(args, "origin")?, text(args, "permission")?);
            browser
                .lock()
                .profile_mut(label)?
                .update(|profile| {
                    profile.permissions.remove(&key);
                })
                .map_err(string)?;
        }
        #[cfg(windows)]
        "permissions:respond" => {
            let decision = text(args, "decision")?;
            if !matches!(decision, "allow" | "block" | "granted" | "denied") {
                return Err("Choose Allow or Block.".into());
            }
            let allowed = matches!(decision, "allow" | "granted");
            let id = num(args, "id")?;
            if let Some(request) = web_engine::respond_permission(app, label, id, allowed).await?
                && flag(args, "remember")?
            {
                let key = format!("{}|{}", request.origin, request.permission);
                browser
                    .lock()
                    .profile_mut(label)?
                    .update(|profile| {
                        profile.permissions.insert(
                            key,
                            model::Permission {
                                origin: request.origin,
                                permission: request.permission,
                                decision: if allowed { "granted" } else { "denied" }.into(),
                                decided_at: model::now(),
                            },
                        );
                    })
                    .map_err(string)?;
            }
        }
        "data:clear" => {
            if args["history"].as_bool().unwrap_or(false) {
                browser
                    .lock()
                    .profile_mut(label)?
                    .update(|profile| profile.history.clear())
                    .map_err(string)?;
            }
            let cache = args["cache"].as_bool().unwrap_or(false);
            let cookies = args["cookies"].as_bool().unwrap_or(false);
            if cache || cookies {
                #[cfg(windows)]
                let views = [profile_view(app, label)?];
                #[cfg(not(windows))]
                let views = {
                    let private_tabs = {
                        let data = browser.lock();
                        let window = data.windows.get(label).ok_or("This window has closed.")?;
                        window.private.as_ref().map(|_| {
                            window
                                .tabs
                                .iter()
                                .filter_map(|tab| app.get_webview(&tab.label))
                                .collect::<Vec<_>>()
                        })
                    };
                    match private_tabs {
                        Some(views) => views,
                        None => vec![profile_view(app, label)?],
                    }
                };
                for view in views {
                    web_engine::clear_data(&view, cache, cookies).await?;
                }
            }
            return Ok(json!({ "ok": true }));
        }
        "extensions:list" | "extensions:add" | "extensions:enable" | "extensions:remove"
        | "extensions:popup" => {
            #[cfg(not(windows))]
            return Ok(if action == "extensions:list" {
                json!([])
            } else {
                json!({ "ok": false, "error": "Unpacked extensions are available on Windows." })
            });
            #[cfg(windows)]
            {
                if browser
                    .lock()
                    .windows
                    .get(label)
                    .ok_or("This window has closed.")?
                    .private
                    .is_some()
                {
                    return Ok(if action == "extensions:list" {
                        json!([])
                    } else {
                        json!({ "ok": false, "error": "Extensions are disabled in private windows." })
                    });
                }
                return extensions::command(
                    app,
                    label,
                    action,
                    args,
                    &browser.directory,
                    browser.hardware_acceleration,
                )
                .await;
            }
        }
        "app:info" => {
            return Ok(json!({
                "appVersion": env!("CARGO_PKG_VERSION"), "tauriVersion": tauri::VERSION,
                "webView": web_engine::NAME, "webViewVersion": web_engine::version(),
                "extensionsSupported": cfg!(windows), "platform": std::env::consts::OS, "arch": std::env::consts::ARCH
            }));
        }
        _ => return Err("Unknown browser action.".into()),
    }
    Ok(Value::Null)
}

fn update_setting(app: &AppHandle, label: &str, key: &str, value: Value) -> Result<Value> {
    let browser = app.state::<Browser>();
    let (value, targets) = {
        let mut data = browser.lock();
        let profile = data.profile_mut(label)?;
        let mut settings = profile.settings.clone();
        let value = match settings.set(key, value) {
            Ok(value) => value,
            Err(error) => return Ok(json!({ "ok": false, "error": error })),
        };
        let private = profile.file.is_none();
        profile
            .update(|profile| profile.settings = settings)
            .map_err(string)?;
        let targets = data
            .windows
            .iter()
            .filter(|(candidate, window)| {
                if private {
                    candidate.as_str() == label
                } else {
                    window.private.is_none()
                }
            })
            .map(|(label, window)| {
                (
                    label.clone(),
                    window.tabs.iter().map(|tab| tab.id).collect::<Vec<_>>(),
                )
            })
            .collect::<Vec<_>>();
        (value, targets)
    };
    for (label, tabs) in targets {
        emit(
            app,
            &label,
            "settings-update",
            json!({ "key": key, "value": value }),
        );
        if matches!(
            key,
            "adBlockEnabled" | "cosmeticFilteringEnabled" | "youtubeAdSkipEnabled"
        ) {
            for id in tabs {
                refresh_protection(app, &label, id);
            }
        }
    }
    Ok(json!({ "ok": true, "value": value }))
}

pub fn run() {
    let application = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let browser = app.state::<Browser>();
                let _guard = browser.tab_actions.lock().await;
                let _ = create_window(&app, false, None);
            });
        }))
        .invoke_handler(tauri::generate_handler![browser])
        .setup(|application| {
            let app = application.handle().clone();
            #[cfg(not(windows))]
            web_engine::install_menu(&app)?;
            let override_dir = std::env::var_os("BOLD_BROWSER_DATA_DIR")
                .map(PathBuf::from)
                .filter(|path| path.is_absolute());
            let directory = match &override_dir {
                Some(path) => path.clone(),
                None => app.path().app_local_data_dir()?.join("profile"),
            };
            std::fs::create_dir_all(&directory)?;
            let config = app.path().config_dir()?;
            let legacy = override_dir
                .is_none()
                .then(|| {
                    ["Bold Browser", "bold-browser"]
                        .into_iter()
                        .map(|name| config.join(name).join("profiles").join("default"))
                        .find(|path| path.is_dir())
                })
                .flatten();
            let profile = Profile::load(directory.join("profile.json"), legacy.as_deref())?;
            let session_path = directory.join("session.json");
            let saved = if profile.settings.text("startupBehavior") == "continue" {
                model::read_or_default::<Vec<SavedWindow>>(&if session_path.exists()
                    || legacy.is_none()
                {
                    session_path.clone()
                } else {
                    legacy
                        .as_ref()
                        .expect("legacy profile")
                        .join("session.json")
                })
            } else {
                Vec::new()
            };
            #[cfg(any(windows, target_os = "linux"))]
            let hardware_acceleration = profile.settings.flag("hardwareAcceleration");
            app.manage(Browser {
                data: Mutex::new(Data {
                    profile,
                    windows: BTreeMap::new(),
                    exiting: false,
                    restoring: true,
                }),
                next: AtomicU64::new(1),
                filters: Filters::new(directory.join("filters.json")),
                directory,
                session_path,
                #[cfg(any(windows, target_os = "linux"))]
                hardware_acceleration,
                tab_actions: tokio::sync::Mutex::new(()),
            });
            if saved.is_empty() {
                create_window(&app, false, None).map_err(std::io::Error::other)?;
            } else {
                for window in saved {
                    create_window(&app, false, Some(window)).map_err(std::io::Error::other)?;
                }
            }
            app.state::<Browser>().lock().restoring = false;
            save_session(&app);
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                let _ = app.state::<Browser>().filters.refresh().await;
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("initialize Bold Browser");
    application.run(|app, event| {
        if let tauri::RunEvent::ExitRequested { code: Some(_), .. } = event {
            let browser = app.state::<Browser>();
            let mut data = browser.lock();
            browser.persist(&data);
            data.exiting = true;
        }
    });
}
