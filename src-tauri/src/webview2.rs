use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    ffi::OsStr,
    fs,
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
    rc::Rc,
    result::Result,
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Serialize;
use tauri::{AppHandle, Manager, Webview};
use tokio::sync::oneshot;
use url::Url;
use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows::Win32::{
    System::Com::IStream,
    UI::Input::KeyboardAndMouse::{GetKeyState, VK_CONTROL, VK_MENU, VK_SHIFT},
};
use windows_core::{BOOL, Interface, PCWSTR, PWSTR, w};

use crate::{
    browser::{self, Download, string},
    filters::{COSMETIC_IDENTIFIERS, CosmeticIdentifiers},
    model,
};

pub const NAME: &str = "Microsoft Edge WebView2";

pub fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain(Some(0)).collect()
}

fn string_from(
    read: impl FnOnce(*mut PWSTR) -> windows_core::Result<()>,
) -> windows_core::Result<String> {
    let mut value = PWSTR::null();
    read(&mut value)?;
    Ok(take_pwstr(value))
}

pub fn version() -> String {
    string_from(|value| unsafe {
        GetAvailableCoreWebView2BrowserVersionString(PCWSTR::null(), value)
    })
    .unwrap_or_else(|_| "Unavailable".into())
}

pub fn profile(core: &ICoreWebView2) -> windows_core::Result<ICoreWebView2Profile> {
    unsafe { core.cast::<ICoreWebView2_13>()?.Profile() }
}

fn command(
    view: &Webview,
    operation: impl FnOnce(ICoreWebView2) -> windows_core::Result<()> + Send + 'static,
) -> tauri::Result<()> {
    view.with_webview(move |native| {
        if let Err(error) = unsafe { native.controller().CoreWebView2() }.and_then(operation) {
            eprintln!("WebView2: {error}");
        }
    })
}

pub async fn call<T: Send + 'static>(
    view: &Webview,
    operation: impl FnOnce(ICoreWebView2, Reply<T>) -> windows_core::Result<()> + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = oneshot::channel();
    view.with_webview(move |native| {
        let reply = Reply(Rc::new(RefCell::new(Some(tx))));
        let result = unsafe { native.controller().CoreWebView2() }
            .and_then(|core| operation(core, reply.clone()));
        if let Err(error) = result {
            reply.send(Err(error));
        }
    })
    .map_err(string)?;
    tokio::time::timeout(Duration::from_secs(45), rx)
        .await
        .map_err(|_| "The browser engine did not finish the operation.".to_owned())?
        .map_err(|_| "The browser engine closed before the operation completed.".to_owned())?
}

pub struct Reply<T>(Rc<RefCell<Option<oneshot::Sender<Result<T, String>>>>>);

impl<T> Clone for Reply<T> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

impl<T> Reply<T> {
    pub fn send(&self, result: windows_core::Result<T>) {
        if let Some(sender) = self.0.borrow_mut().take() {
            let _ = sender.send(result.map_err(string));
        }
    }
}

pub fn navigate(view: &Webview, url: Url, reload: bool, javascript: bool) -> tauri::Result<()> {
    command(view, move |core| unsafe {
        core.Settings()?.SetIsScriptEnabled(javascript)?;
        let current = string_from(|value| core.Source(value))?;
        if reload && current == url.as_str() {
            core.Reload()
        } else {
            core.Navigate(PCWSTR(wide(url.as_str()).as_ptr()))
        }
    })
}

pub fn stop(view: &Webview) -> tauri::Result<()> {
    command(view, |core| unsafe { core.Stop() })
}

pub fn mute(view: &Webview, enabled: bool) -> tauri::Result<()> {
    command(view, move |core| unsafe {
        core.cast::<ICoreWebView2_8>()?.SetIsMuted(enabled)
    })
}

pub fn devtools(view: &Webview) -> tauri::Result<()> {
    command(view, |core| unsafe { core.OpenDevToolsWindow() })
}

pub async fn clear_data(view: &Webview, cache: bool, cookies: bool) -> Result<(), String> {
    let mut kinds = COREWEBVIEW2_BROWSING_DATA_KINDS(0);
    if cache {
        kinds.0 |= COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE.0;
    }
    if cookies {
        kinds.0 |= COREWEBVIEW2_BROWSING_DATA_KINDS_ALL_DOM_STORAGE.0
            | COREWEBVIEW2_BROWSING_DATA_KINDS_COOKIES.0;
    }
    call(view, move |core, reply| unsafe {
        profile(&core)?
            .cast::<ICoreWebView2Profile2>()?
            .ClearBrowsingData(
                kinds,
                &ClearBrowsingDataCompletedHandler::create(Box::new(move |status| {
                    reply.send(status);
                    Ok(())
                })),
            )
    })
    .await
}

pub async fn cosmetic_identifiers(view: &Webview) -> CosmeticIdentifiers {
    call(view, |core, reply| unsafe {
        core.ExecuteScript(
            PCWSTR(wide(COSMETIC_IDENTIFIERS).as_ptr()),
            &ExecuteScriptCompletedHandler::create(Box::new(move |status, result| {
                reply.send(status.map(|()| {
                    serde_json::from_str::<CosmeticIdentifiers>(&result).unwrap_or_default()
                }));
                Ok(())
            })),
        )
    })
    .await
    .unwrap_or_default()
}

pub fn install_chrome(view: &Webview, app: AppHandle, label: String) -> tauri::Result<()> {
    view.with_webview(move |native| {
        let result = install_shortcuts(&native.controller(), app, label);
        if let Err(error) = result {
            eprintln!("Browser keyboard shortcuts unavailable: {error}");
        }
    })
}

pub fn install_site(
    view: &Webview,
    app: AppHandle,
    label: String,
    id: u64,
    url: Url,
    muted: bool,
    javascript: bool,
) -> tauri::Result<()> {
    view.with_webview(move |native| {
        let controller = native.controller();
        let environment = native.environment();
        let result = (|| unsafe {
            let core = controller.CoreWebView2()?;
            let settings = core.Settings()?;
            settings.SetIsScriptEnabled(javascript)?;
            settings.SetIsStatusBarEnabled(false)?;
            settings
                .cast::<ICoreWebView2Settings3>()?
                .SetAreBrowserAcceleratorKeysEnabled(false)?;
            if let Ok(controller) = controller.cast::<ICoreWebView2Controller4>() {
                controller.SetAllowExternalDrop(false)?;
            }
            core.cast::<ICoreWebView2_8>()?.SetIsMuted(muted)?;
            install_shortcuts(&controller, app.clone(), label.clone())?;
            install_navigation(&core, app.clone(), label.clone(), id)?;
            install_filters(&core, environment, app.clone(), label.clone(), id)?;
            install_permissions(&core, app.clone(), label.clone(), id)?;
            install_downloads(&core, app.clone(), label.clone(), id)?;
            core.Navigate(PCWSTR(wide(url.as_str()).as_ptr()))
        })();
        if let Err(error) = result {
            browser::navigation_failed(&app, &label, id, error.to_string());
        }
    })
}

fn install_shortcuts(
    controller: &ICoreWebView2Controller,
    app: AppHandle,
    label: String,
) -> windows_core::Result<()> {
    unsafe {
        controller.add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                args.KeyEventKind(&mut kind)?;
                if !matches!(
                    kind,
                    COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                        | COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN
                ) {
                    return Ok(());
                }
                let mut key = 0;
                args.VirtualKey(&mut key)?;
                let ctrl = GetKeyState(i32::from(VK_CONTROL.0)) < 0;
                let shift = GetKeyState(i32::from(VK_SHIFT.0)) < 0;
                let alt = GetKeyState(i32::from(VK_MENU.0)) < 0;
                let action = match (key, ctrl, shift, alt) {
                    (0x7B, false, false, false) | (0x49, true, true, false) => "devtools",
                    (0x74, false, false, false) | (0x52, true, _, false) => "reload",
                    (0x25, false, false, true) => "back",
                    (0x27, false, false, true) => "forward",
                    (0x54, true, false, false) => "new-tab",
                    (0x54, true, true, false) => "reopen",
                    (0x57, true, false, false) => "close",
                    (0x4C, true, false, false) => "focus",
                    (0x4E, true, false, false) => "new-window",
                    (0x4E, true, true, false) => "private-window",
                    (0xBC, true, false, false) => "settings",
                    (0x09, true, false, false) => "next-tab",
                    (0x09, true, true, false) => "previous-tab",
                    (0x48, true, false, false) => "history",
                    (0x4A, true, false, false) => "downloads",
                    (0x44, true, false, false) => "bookmark",
                    (0x4F, true, true, false) => "bookmarks",
                    _ => return Ok(()),
                };
                args.SetHandled(true)?;
                browser::shortcut(&app, &label, action);
                Ok(())
            })),
            &mut 0,
        )
    }
}

fn install_navigation(
    core: &ICoreWebView2,
    app: AppHandle,
    label: String,
    id: u64,
) -> windows_core::Result<()> {
    let navigation_id = Rc::new(Cell::new(0));
    let favicon_revision = Rc::new(Cell::new(0));
    unsafe {
        if let Ok(favicons) = core.cast::<ICoreWebView2_15>() {
            let (handle, window, revision) = (app.clone(), label.clone(), favicon_revision.clone());
            let _ = favicons.add_FaviconChanged(
                &FaviconChangedEventHandler::create(Box::new(move |sender, _| {
                    if let Some(sender) = sender {
                        request_favicon(&sender, &handle, &window, id, &revision);
                    }
                    Ok(())
                })),
                &mut 0,
            );
        }

        let (handle, window, latest) = (app.clone(), label.clone(), navigation_id.clone());
        let revision = favicon_revision.clone();
        core.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |sender, args| {
                let (Some(_), Some(args)) = (sender, args) else {
                    return Ok(());
                };
                let uri = string_from(|value| args.Uri(value))?;
                let Some(url) = model::web_url(&uri) else {
                    return args.SetCancel(true);
                };
                let mut redirect = BOOL(0);
                args.IsRedirected(&mut redirect)?;
                let mut navigation = 0;
                args.NavigationId(&mut navigation)?;
                latest.set(navigation);
                revision.set(revision.get() + 1);
                if let Some(upgraded) =
                    browser::navigation_started(&handle, &window, id, url, redirect.as_bool())
                {
                    args.SetCancel(true)?;
                    // The canceled navigation finishes before the queued replacement begins.
                    let app = handle.clone();
                    let window = window.clone();
                    let _ = handle.run_on_main_thread(move || {
                        if browser::current_url(&app, &window, id).as_ref() == Some(&upgraded)
                            && let Some(view) = app.get_webview(&format!("site-{id}"))
                        {
                            let _ = view.navigate(upgraded);
                        }
                    });
                }
                Ok(())
            })),
            &mut 0,
        )?;

        let (handle, window, latest) = (app.clone(), label.clone(), navigation_id);
        core.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |sender, args| {
                let (Some(sender), Some(args)) = (sender, args) else {
                    return Ok(());
                };
                let mut navigation = 0;
                args.NavigationId(&mut navigation)?;
                if navigation != latest.get() {
                    return Ok(());
                }
                let mut success = BOOL(0);
                args.IsSuccess(&mut success)?;
                if success.as_bool() {
                    notify_location(&sender, &handle, &window, id, false)?;
                    request_favicon(&sender, &handle, &window, id, &favicon_revision);
                } else {
                    let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                    args.WebErrorStatus(&mut status)?;
                    if status != COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED {
                        browser::navigation_failed(
                            &handle,
                            &window,
                            id,
                            format!("WebView2 navigation error ({})", status.0),
                        );
                    }
                }
                Ok(())
            })),
            &mut 0,
        )?;

        let (handle, window) = (app.clone(), label.clone());
        core.add_SourceChanged(
            &SourceChangedEventHandler::create(Box::new(move |sender, args| {
                let (Some(sender), Some(args)) = (sender, args) else {
                    return Ok(());
                };
                let mut document = BOOL(0);
                args.IsNewDocument(&mut document)?;
                if !document.as_bool() {
                    notify_location(&sender, &handle, &window, id, true)?;
                }
                Ok(())
            })),
            &mut 0,
        )?;

        let (handle, window) = (app.clone(), label.clone());
        core.add_DocumentTitleChanged(
            &DocumentTitleChangedEventHandler::create(Box::new(move |sender, _| {
                if let Some(sender) = sender {
                    browser::title_changed(
                        &handle,
                        &window,
                        id,
                        string_from(|value| sender.DocumentTitle(value))?,
                    );
                }
                Ok(())
            })),
            &mut 0,
        )?;

        core.add_ContainsFullScreenElementChanged(
            &ContainsFullScreenElementChangedEventHandler::create(Box::new(move |sender, _| {
                if let Some(sender) = sender {
                    let mut enabled = BOOL(0);
                    sender.ContainsFullScreenElement(&mut enabled)?;
                    browser::fullscreen(&app, &label, id, enabled.as_bool());
                }
                Ok(())
            })),
            &mut 0,
        )?;
        core.cast::<ICoreWebView2_18>()?
            .add_LaunchingExternalUriScheme(
                &LaunchingExternalUriSchemeEventHandler::create(Box::new(|_, args| {
                    if let Some(args) = args {
                        args.SetCancel(true)?;
                    }
                    Ok(())
                })),
                &mut 0,
            )
    }
}

fn request_favicon(
    core: &ICoreWebView2,
    app: &AppHandle,
    label: &str,
    id: u64,
    revision: &Rc<Cell<u64>>,
) {
    let Ok(favicons) = core.cast::<ICoreWebView2_15>() else {
        return;
    };
    let request = revision.get() + 1;
    revision.set(request);
    let Some(url) = string_from(|value| unsafe { core.Source(value) })
        .ok()
        .and_then(|uri| model::web_url(&uri))
    else {
        return;
    };
    // GetFavicon can still return the previous page's image when the current URI is empty.
    if string_from(|value| unsafe { favicons.FaviconUri(value) }).is_ok_and(|uri| uri.is_empty()) {
        browser::favicon_changed(app, label, id, &url, None);
        return;
    }
    let (core, app, label, revision) = (
        core.clone(),
        app.clone(),
        label.to_owned(),
        revision.clone(),
    );
    let handler = GetFaviconCompletedHandler::create(Box::new(move |status, stream| {
        if request == revision.get()
            && let Some(url) = model::web_url(&string_from(|value| unsafe { core.Source(value) })?)
        {
            let favicon = status.ok().and_then(|()| stream.and_then(favicon_data_url));
            browser::favicon_changed(&app, &label, id, &url, favicon);
        }
        Ok(())
    }));
    let _ = unsafe { favicons.GetFavicon(COREWEBVIEW2_FAVICON_IMAGE_FORMAT_PNG, &handler) };
}

fn favicon_data_url(stream: IStream) -> Option<String> {
    const MAX_ICON_BYTES: usize = 256 * 1024;
    let mut png = Vec::new();
    let mut buffer = [0; 4096];
    loop {
        let mut read = 0;
        unsafe {
            stream.Read(
                buffer.as_mut_ptr().cast(),
                buffer.len() as u32,
                Some(&mut read),
            )
        }
        .ok()
        .ok()?;
        let read = read as usize;
        if png.len() + read > MAX_ICON_BYTES {
            return None;
        }
        png.extend_from_slice(&buffer[..read]);
        if read < buffer.len() {
            break;
        }
    }
    (!png.is_empty()).then(|| format!("data:image/png;base64,{}", STANDARD.encode(png)))
}

fn notify_location(
    core: &ICoreWebView2,
    app: &AppHandle,
    label: &str,
    id: u64,
    same_document: bool,
) -> windows_core::Result<()> {
    unsafe {
        let uri = string_from(|value| core.Source(value))?;
        if let Some(url) = model::web_url(&uri) {
            let title = string_from(|value| core.DocumentTitle(value))?;
            browser::location_changed(app, label, id, url, title, same_document);
        }
    }
    Ok(())
}

fn resource_kind(kind: COREWEBVIEW2_WEB_RESOURCE_CONTEXT) -> &'static str {
    match kind {
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT => "subdocument",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_IMAGE => "image",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_STYLESHEET => "stylesheet",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_SCRIPT => "script",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_FONT => "font",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_MEDIA | COREWEBVIEW2_WEB_RESOURCE_CONTEXT_TEXT_TRACK => {
            "media"
        }
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_XML_HTTP_REQUEST
        | COREWEBVIEW2_WEB_RESOURCE_CONTEXT_FETCH
        | COREWEBVIEW2_WEB_RESOURCE_CONTEXT_EVENT_SOURCE => "xmlhttprequest",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_WEBSOCKET => "websocket",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_PING => "ping",
        _ => "other",
    }
}

fn install_filters(
    core: &ICoreWebView2,
    environment: ICoreWebView2Environment,
    app: AppHandle,
    label: String,
    id: u64,
) -> windows_core::Result<()> {
    unsafe {
        core.cast::<ICoreWebView2_22>()?
            .AddWebResourceRequestedFilterWithRequestSourceKinds(
                w!("*"),
                COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
            )?;
        core.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let request = args.Request()?;
                let target = string_from(|value| request.Uri(value))?;
                let mut kind = COREWEBVIEW2_WEB_RESOURCE_CONTEXT::default();
                args.ResourceContext(&mut kind)?;
                let blocked_host = Url::parse(&target)
                    .ok()
                    .and_then(|url| url.host_str().map(str::to_owned))
                    .is_some_and(|host| {
                        matches!(
                            host.trim_end_matches('.'),
                            "tauri.localhost" | "ipc.localhost"
                        )
                    });
                if kind == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT
                    && browser::current_url(&app, &label, id)
                        .is_some_and(|url| url.as_str() == target)
                {
                    return Ok(());
                }
                let method = string_from(|value| request.Method(value))?;
                if blocked_host
                    || browser::filter_request(
                        &app,
                        &label,
                        id,
                        &target,
                        resource_kind(kind),
                        &method,
                    )
                {
                    // Fetch rejects redirects to non-HTTP(S) URLs. An HTTP error alone
                    // resolves as an opaque response for a cross-origin no-CORS request.
                    let (status, reason, headers) = if !blocked_host
                        && matches!(
                            kind,
                            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_FETCH
                                | COREWEBVIEW2_WEB_RESOURCE_CONTEXT_XML_HTTP_REQUEST
                        )
                    {
                        (
                            307,
                            w!("Temporary Redirect"),
                            w!("Cache-Control: no-store\r\nContent-Length: 0\r\nLocation: about:blank"),
                        )
                    } else {
                        (
                            403,
                            w!("Blocked"),
                            w!("Cache-Control: no-store\r\nContent-Length: 0"),
                        )
                    };
                    let response = environment.CreateWebResourceResponse(
                        None::<&IStream>,
                        status,
                        reason,
                        headers,
                    )?;
                    args.SetResponse(&response)?;
                }
                Ok(())
            })),
            &mut 0,
        )
    }
}

#[derive(Clone, Serialize)]
pub struct PermissionRequest {
    pub id: u64,
    pub origin: String,
    pub permission: String,
}

struct PendingPermission {
    window: String,
    tab: u64,
    request: PermissionRequest,
    args: ICoreWebView2PermissionRequestedEventArgs,
    deferral: ICoreWebView2Deferral,
}

thread_local! {
    static PERMISSIONS: RefCell<HashMap<u64, PendingPermission>> = RefCell::default();
    static DOWNLOAD_DIALOGS: RefCell<HashMap<u64, PendingDownload>> = RefCell::default();
}

fn permission_kind(kind: COREWEBVIEW2_PERMISSION_KIND) -> Option<&'static str> {
    Some(match kind {
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE => "microphone",
        COREWEBVIEW2_PERMISSION_KIND_CAMERA => "camera",
        COREWEBVIEW2_PERMISSION_KIND_GEOLOCATION => "geolocation",
        COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS => "notifications",
        COREWEBVIEW2_PERMISSION_KIND_OTHER_SENSORS => "sensors",
        COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ => "clipboard-read",
        COREWEBVIEW2_PERMISSION_KIND_MULTIPLE_AUTOMATIC_DOWNLOADS => "automatic-downloads",
        COREWEBVIEW2_PERMISSION_KIND_FILE_READ_WRITE => "file-read-write",
        COREWEBVIEW2_PERMISSION_KIND_AUTOPLAY => "autoplay",
        COREWEBVIEW2_PERMISSION_KIND_LOCAL_FONTS => "local-fonts",
        COREWEBVIEW2_PERMISSION_KIND_MIDI_SYSTEM_EXCLUSIVE_MESSAGES => "midi",
        COREWEBVIEW2_PERMISSION_KIND_WINDOW_MANAGEMENT => "window-management",
        _ => return None,
    })
}

fn permission_state(allow: bool) -> COREWEBVIEW2_PERMISSION_STATE {
    if allow {
        COREWEBVIEW2_PERMISSION_STATE_ALLOW
    } else {
        COREWEBVIEW2_PERMISSION_STATE_DENY
    }
}

fn install_permissions(
    core: &ICoreWebView2,
    app: AppHandle,
    label: String,
    id: u64,
) -> windows_core::Result<()> {
    unsafe {
        core.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                args.cast::<ICoreWebView2PermissionRequestedEventArgs3>()?
                    .SetSavesInProfile(false)?;
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                args.PermissionKind(&mut kind)?;
                let uri = string_from(|value| args.Uri(value))?;
                let (Some(permission), Some(uri)) = (permission_kind(kind), model::web_url(&uri))
                else {
                    return args.SetState(permission_state(false));
                };
                let origin = uri.origin().ascii_serialization();
                if let Some(allowed) =
                    browser::permission_request(&app, &label, id, &origin, permission)
                {
                    return args.SetState(permission_state(allowed));
                }
                let request = PermissionRequest {
                    id: browser::next_id(&app),
                    origin,
                    permission: permission.into(),
                };
                let deferral = args.GetDeferral()?;
                PERMISSIONS.with_borrow_mut(|pending| {
                    pending.insert(
                        request.id,
                        PendingPermission {
                            window: label.clone(),
                            tab: id,
                            request: request.clone(),
                            args,
                            deferral,
                        },
                    )
                });
                browser::show_permission(&app, &label, &request);

                let handle = app.clone();
                let window = label.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    let dispatcher = handle.clone();
                    let _ = dispatcher.run_on_main_thread(move || {
                        if resolve_permission(&window, request.id, false).is_some() {
                            browser::dismiss_permission(&handle, &window, request.id);
                        }
                    });
                });
                Ok(())
            })),
            &mut 0,
        )
    }
}

fn resolve_permission(label: &str, id: u64, allow: bool) -> Option<PermissionRequest> {
    let entry = PERMISSIONS.with_borrow_mut(|pending| {
        (pending.get(&id)?.window == label)
            .then(|| pending.remove(&id))
            .flatten()
    })?;
    unsafe {
        let _ = entry.args.SetState(permission_state(allow));
        let _ = entry.deferral.Complete();
    }
    Some(entry.request)
}

pub async fn respond_permission(
    app: &AppHandle,
    label: &str,
    id: u64,
    allow: bool,
) -> Result<Option<PermissionRequest>, String> {
    let label = label.to_owned();
    let (sender, reply) = oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = sender.send(resolve_permission(&label, id, allow));
    })
    .map_err(string)?;
    reply.await.map_err(string)
}

pub fn cancel_permissions(app: &AppHandle, label: &str, tab: Option<u64>) {
    let label = label.to_owned();
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let ids = PERMISSIONS.with_borrow(|items| {
            items
                .iter()
                .filter(|(_, entry)| entry.window == label && tab.is_none_or(|id| entry.tab == id))
                .map(|(id, _)| *id)
                .collect::<Vec<_>>()
        });
        for id in ids {
            resolve_permission(&label, id, false);
            browser::dismiss_permission(&handle, &label, id);
        }
    });
}

struct PendingDownload {
    args: ICoreWebView2DownloadStartingEventArgs,
    deferral: ICoreWebView2Deferral,
}

fn install_downloads(
    core: &ICoreWebView2,
    app: AppHandle,
    label: String,
    tab: u64,
) -> windows_core::Result<()> {
    unsafe {
        core.cast::<ICoreWebView2_4>()?.add_DownloadStarting(
            &DownloadStartingEventHandler::create(Box::new(move |sender, args| {
                let Some(args) = args else { return Ok(()) };
                args.SetHandled(true)?;
                if let Some(sender) = sender {
                    let operation = args.DownloadOperation()?;
                    let target = string_from(|value| operation.Uri(value))?;
                    let source = string_from(|value| sender.Source(value))?;
                    let title = string_from(|value| sender.DocumentTitle(value))?;
                    browser::download_navigation(&app, &label, tab, &target, &source, title);
                }
                let Ok((folder, ask)) = browser::download_settings(&app, &label) else {
                    return args.SetCancel(true);
                };
                let folder = match dunce::canonicalize(folder) {
                    Ok(folder) if folder.is_dir() => folder,
                    _ => return args.SetCancel(true),
                };
                let raw = string_from(|value| args.ResultFilePath(value))?;
                let filename = model::safe_filename(&raw);
                let id = browser::next_id(&app);
                if !ask {
                    let Some(path) = available_download(&folder, &filename) else {
                        return args.SetCancel(true);
                    };
                    let result = accept_download(&app, &label, id, &args, path.clone());
                    if let Err(error) = &result {
                        eprintln!("Could not start WebView2 download: {error}");
                        let _ = fs::remove_file(path);
                        args.SetCancel(true)?;
                    }
                    return result;
                }
                let deferral = args.GetDeferral()?;
                DOWNLOAD_DIALOGS.with_borrow_mut(|pending| {
                    pending.insert(id, PendingDownload { args, deferral })
                });
                let handle = app.clone();
                let window = label.clone();
                tauri::async_runtime::spawn_blocking(move || {
                    let path = rfd::FileDialog::new()
                        .set_directory(folder)
                        .set_file_name(filename)
                        .save_file();
                    let dispatcher = handle.clone();
                    let _ = dispatcher.run_on_main_thread(move || {
                        if let Some(download) =
                            DOWNLOAD_DIALOGS.with_borrow_mut(|pending| pending.remove(&id))
                        {
                            let result = path
                                .filter(|path| {
                                    handle.get_window(&window).is_some() && path.is_absolute()
                                })
                                .map_or_else(
                                    || download.args.SetCancel(true),
                                    |path| {
                                        accept_download(&handle, &window, id, &download.args, path)
                                    },
                                );
                            if result.is_err() {
                                let _ = download.args.SetCancel(true);
                            }
                            let _ = download.deferral.Complete();
                        }
                    });
                });
                Ok(())
            })),
            &mut 0,
        )
    }
}

fn available_download(folder: &Path, filename: &str) -> Option<PathBuf> {
    let input = Path::new(filename);
    let stem = input.file_stem()?.to_str()?;
    let extension = input
        .extension()
        .and_then(OsStr::to_str)
        .map(|ext| format!(".{ext}"))
        .unwrap_or_default();
    for index in 0..1000 {
        let target = if index == 0 {
            folder.join(filename)
        } else {
            folder.join(format!("{stem} ({index}){extension}"))
        };
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
        {
            Ok(file) => {
                drop(file);
                return Some(target);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return None,
        }
    }
    None
}

fn accept_download(
    app: &AppHandle,
    label: &str,
    id: u64,
    args: &ICoreWebView2DownloadStartingEventArgs,
    path: PathBuf,
) -> windows_core::Result<()> {
    unsafe {
        args.SetResultFilePath(PCWSTR(wide(dunce::simplified(&path).as_os_str()).as_ptr()))?;
        let operation = args.DownloadOperation()?;
        let filename = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let update = move |app: &AppHandle,
                           label: &str,
                           operation: &ICoreWebView2DownloadOperation,
                           path: &Path,
                           filename: &str|
              -> windows_core::Result<()> {
            let mut total_bytes = -1;
            let mut received_bytes = 0;
            let mut status = COREWEBVIEW2_DOWNLOAD_STATE::default();
            operation.TotalBytesToReceive(&mut total_bytes)?;
            operation.BytesReceived(&mut received_bytes)?;
            operation.State(&mut status)?;
            browser::download(
                app,
                label,
                Download {
                    id,
                    total_bytes,
                    received_bytes,
                    filename: filename.into(),
                    path: path.to_owned(),
                    state: match status {
                        COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED => "completed",
                        COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED => "interrupted",
                        _ => "progressing",
                    },
                },
            );
            Ok(())
        };
        update(app, label, &operation, &path, &filename)?;
        let app = app.clone();
        let label = label.to_owned();
        let update = move |sender: Option<ICoreWebView2DownloadOperation>, _| {
            if let Some(sender) = sender {
                update(&app, &label, &sender, &path, &filename)?;
            }
            Ok(())
        };
        operation.add_BytesReceivedChanged(
            &BytesReceivedChangedEventHandler::create(Box::new(update.clone())),
            &mut 0,
        )?;
        operation.add_StateChanged(&StateChangedEventHandler::create(Box::new(update)), &mut 0)?;
        Ok(())
    }
}
