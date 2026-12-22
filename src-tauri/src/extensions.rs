use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    result::Result,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{
    AppHandle, Emitter, EventTarget, WebviewUrl, WebviewWindowBuilder, webview::NewWindowResponse,
};
use url::Url;
use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows_core::{BOOL, Interface, PCWSTR, PWSTR};

use crate::{
    browser::{next_id, profile_view, string},
    model,
    web_engine::{self as webview2, wide},
};

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Metadata {
    path: PathBuf,
    version: String,
    popup: Option<String>,
    icon: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeExtension {
    id: String,
    name: String,
    enabled: bool,
}

static CHANGES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn string_from(
    read: impl FnOnce(*mut PWSTR) -> windows_core::Result<()>,
) -> windows_core::Result<String> {
    let mut value = PWSTR::null();
    read(&mut value)?;
    Ok(take_pwstr(value))
}

fn details(extension: &ICoreWebView2BrowserExtension) -> windows_core::Result<NativeExtension> {
    unsafe {
        let id = string_from(|value| extension.Id(value))?;
        let name = string_from(|value| extension.Name(value))?;
        let mut enabled = BOOL(0);
        extension.IsEnabled(&mut enabled)?;
        Ok(NativeExtension {
            id,
            name,
            enabled: enabled.as_bool(),
        })
    }
}

fn installed(
    list: &ICoreWebView2BrowserExtensionList,
) -> windows_core::Result<Vec<ICoreWebView2BrowserExtension>> {
    unsafe {
        let mut count = 0;
        list.Count(&mut count)?;
        (0..count)
            .map(|index| list.GetValueAtIndex(index))
            .collect()
    }
}

fn extension_profile(core: &ICoreWebView2) -> windows_core::Result<ICoreWebView2Profile7> {
    webview2::profile(core)?.cast()
}

fn package_file(root: &Path, relative: &str) -> Option<PathBuf> {
    let file = dunce::canonicalize(root.join(relative.trim_start_matches('/'))).ok()?;
    (file.starts_with(root) && file.is_file()).then_some(file)
}

fn metadata(folder: PathBuf) -> Result<Metadata, String> {
    let path = dunce::canonicalize(folder).map_err(string)?;
    let manifest = package_file(&path, "manifest.json")
        .ok_or("Choose the folder containing manifest.json.")?;
    if fs::metadata(&manifest).map_err(string)?.len() > 2 * 1024 * 1024 {
        return Err("The extension manifest is too large.".into());
    }
    let manifest: Value = model::read(&manifest).map_err(string)?;
    let action = manifest
        .get("action")
        .or_else(|| manifest.get("browser_action"));
    let popup = action
        .and_then(|value| value["default_popup"].as_str())
        .filter(|relative| package_file(&path, relative).is_some())
        .map(str::to_owned);
    let icon = manifest["icons"]
        .as_object()
        .and_then(|icons| {
            icons
                .iter()
                .max_by_key(|(size, _)| size.parse::<u32>().unwrap_or(0))
                .and_then(|(_, file)| file.as_str())
        })
        .and_then(|relative| package_file(&path, relative))
        .and_then(|file| {
            let mime = match file.extension()?.to_str()?.to_ascii_lowercase().as_str() {
                "png" => "image/png",
                "jpeg" | "jpg" => "image/jpeg",
                "gif" => "image/gif",
                "webp" => "image/webp",
                _ => return None,
            };
            if fs::metadata(&file).ok()?.len() > 256 * 1024 {
                return None;
            }
            Some(format!(
                "data:{mime};base64,{}",
                STANDARD.encode(fs::read(file).ok()?)
            ))
        });
    Ok(Metadata {
        path,
        version: manifest["version"].as_str().unwrap_or_default().into(),
        popup,
        icon,
    })
}

fn popup_url(id: &str, relative: &str) -> Option<Url> {
    if id.len() != 32 || !id.bytes().all(|byte| (b'a'..=b'p').contains(&byte)) {
        return None;
    }
    let origin = Url::parse(&format!("chrome-extension://{id}/")).ok()?;
    let url = origin.join(relative).ok()?;
    (url.scheme() == origin.scheme()
        && url.host_str() == origin.host_str()
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none())
    .then_some(url)
}

pub async fn command(
    app: &AppHandle,
    label: &str,
    action: &str,
    args: &Value,
    directory: &Path,
    hardware_acceleration: bool,
) -> Result<Value, String> {
    let metadata_file = directory.join("extensions.json");
    let _lock = CHANGES.lock().await;
    let view = profile_view(app, label)?;
    let mut records: BTreeMap<String, Metadata> = model::read_or_default(&metadata_file);
    if action == "extensions:add" {
        let chosen = tauri::async_runtime::spawn_blocking(|| {
            if cfg!(debug_assertions)
                && std::env::var_os("BOLD_BROWSER_HIDDEN_TEST").is_some()
                && let Some(folder) = std::env::var_os("BOLD_BROWSER_TEST_EXTENSION")
            {
                return Some(PathBuf::from(folder));
            }
            rfd::FileDialog::new()
                .set_title("Load an unpacked extension")
                .pick_folder()
        })
        .await
        .map_err(string)?;
        let Some(folder) = chosen else {
            return Ok(json!({ "canceled": true }));
        };
        let metadata = metadata(folder)?;
        let path = metadata.path.clone();
        let extension = webview2::call(&view, move |core, reply| unsafe {
            extension_profile(&core)?.AddBrowserExtension(
                PCWSTR(wide(path.as_os_str()).as_ptr()),
                &ProfileAddBrowserExtensionCompletedHandler::create(Box::new(
                    move |status, extension| {
                        reply.send(status.and_then(|()| {
                            details(&extension.ok_or_else(windows_core::Error::empty)?)
                        }));
                        Ok(())
                    },
                )),
            )
        })
        .await?;
        records.insert(extension.id, metadata);
        model::write(&metadata_file, &records).map_err(string)?;
    } else {
        let mut extensions = webview2::call(&view, |core, reply| unsafe {
            extension_profile(&core)?.GetBrowserExtensions(
                &ProfileGetBrowserExtensionsCompletedHandler::create(Box::new(
                    move |status, extensions| {
                        reply.send(status.and_then(|()| {
                            let extensions = extensions.ok_or_else(windows_core::Error::empty)?;
                            installed(&extensions)?
                                .iter()
                                .map(details)
                                .collect::<windows_core::Result<Vec<_>>>()
                        }));
                        Ok(())
                    },
                )),
            )
        })
        .await?;
        extensions.retain(|extension| records.contains_key(&extension.id));

        if action == "extensions:list" {
            return Ok(json!(extensions.iter().map(|extension| {
                let metadata = records.get(&extension.id);
                let popup = extension.enabled.then(|| {
                    popup_url(&extension.id, metadata?.popup.as_deref()?)
                }).flatten();
                json!({
                    "id": extension.id, "name": extension.name, "enabled": extension.enabled,
                    "running": extension.enabled, "path": extension.id,
                    "version": metadata.map(|metadata| &metadata.version),
                    "iconUrl": metadata.and_then(|metadata| metadata.icon.as_ref()),
                    "popupUrl": popup
                })
            }).collect::<Vec<_>>()));
        }

        let id = args["id"].as_str().ok_or("Choose an extension.")?;
        let extension = extensions
            .iter()
            .find(|extension| extension.id == id)
            .ok_or("The extension is no longer installed.")?;
        if action == "extensions:popup" {
            let url = records
                .get(id)
                .and_then(|metadata| metadata.popup.as_deref())
                .filter(|_| extension.enabled)
                .and_then(|relative| popup_url(id, relative))
                .ok_or("This extension has no active popup.")?;
            let host = id.to_owned();
            let label = format!("extension-{}", next_id(app));
            let hidden_test =
                cfg!(debug_assertions) && std::env::var_os("BOLD_BROWSER_HIDDEN_TEST").is_some();
            let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
                .title(&extension.name)
                .inner_size(400.0, 580.0)
                .resizable(true)
                .visible(!hidden_test)
                .data_directory(directory.join("WebView"))
                .browser_extensions_enabled(true)
                .on_navigation(move |url| {
                    url.scheme() == "chrome-extension" && url.host_str() == Some(&host)
                })
                .on_new_window(|_, _| NewWindowResponse::Deny);
            if hardware_acceleration {
                builder
            } else {
                builder.additional_browser_args("--disable-gpu")
            }
            .build()
            .map_err(string)?;
            return Ok(json!({ "ok": true }));
        }

        let id_owned = id.to_owned();
        let enable = args["enabled"].as_bool();
        let remove = action == "extensions:remove";
        webview2::call(&view, move |core, reply| unsafe {
            extension_profile(&core)?.GetBrowserExtensions(
                &ProfileGetBrowserExtensionsCompletedHandler::create(Box::new(
                    move |status, extensions| {
                        let result = status.and_then(|()| {
                            let extensions = extensions.ok_or_else(windows_core::Error::empty)?;
                            let extension = installed(&extensions)?
                                .into_iter()
                                .find(|extension| {
                                    details(extension).is_ok_and(|record| record.id == id_owned)
                                })
                                .ok_or_else(windows_core::Error::empty)?;
                            let completion = reply.clone();
                            if remove {
                                extension.Remove(&BrowserExtensionRemoveCompletedHandler::create(
                                    Box::new(move |status| {
                                        completion.send(status);
                                        Ok(())
                                    }),
                                ))
                            } else {
                                extension.Enable(
                                    enable.ok_or_else(windows_core::Error::empty)?,
                                    &BrowserExtensionEnableCompletedHandler::create(Box::new(
                                        move |status| {
                                            completion.send(status);
                                            Ok(())
                                        },
                                    )),
                                )
                            }
                        });
                        if result.is_err() {
                            reply.send(result);
                        }
                        Ok(())
                    },
                )),
            )
        })
        .await?;
        if remove {
            records.remove(id);
            model::write(&metadata_file, &records).map_err(string)?;
        }
    }
    let _ = app.emit_to(EventTarget::any(), "extensions-update", ());
    Ok(json!({ "ok": true }))
}
