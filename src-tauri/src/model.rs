use std::{
    collections::{BTreeMap, HashMap},
    fs::{self, File},
    io::{self, BufReader, Write},
    path::{Path, PathBuf},
};

use chrono::Utc;
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use url::{Host, Url};

pub const BLANK: &str = "about:blank";
pub const NEW_TAB: &str = "https://www.google.com/";
const SEARCH: &str = "https://duckduckgo.com/?q=%s";

fn defaults() -> BTreeMap<String, Value> {
    serde_json::from_value(json!({
        "adBlockEnabled": true,
        "cosmeticFilteringEnabled": true,
        "youtubeAdSkipEnabled": true,
        "httpsUpgrade": true,
        "thirdPartyCookiesBlocked": true,
        "javascriptEnabled": true,
        "searchEngineUrl": SEARCH,
        "homepage": "https://example.com/",
        "startupBehavior": "homepage",
        "theme": "light",
        "downloadLocation": "",
        "askWhereToSaveDownloads": false,
        "hardwareAcceleration": true
    }))
    .expect("valid default settings")
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(transparent)]
pub struct Settings(BTreeMap<String, Value>);

impl Default for Settings {
    fn default() -> Self {
        Self(defaults())
    }
}

impl Settings {
    fn validated(self) -> Self {
        let mut result = Self::default();
        for (key, value) in self.0 {
            let _ = result.set(&key, value);
        }
        result
    }

    pub fn flag(&self, key: &str) -> bool {
        self.0[key].as_bool().expect("validated boolean setting")
    }

    pub fn text(&self, key: &str) -> &str {
        self.0[key].as_str().expect("validated string setting")
    }

    pub fn set(&mut self, key: &str, value: Value) -> Result<Value, String> {
        let previous = self.0.get(key).ok_or("Unknown setting.")?;
        let value = if previous.is_boolean() {
            value
                .as_bool()
                .map(Value::Bool)
                .ok_or("Choose on or off.")?
        } else {
            let text = value.as_str().ok_or("Enter a text value.")?.trim();
            match key {
                "homepage" => explicit_url(text).map(|url| json!(url.as_str())).ok_or(
                    "Enter an HTTP or HTTPS address, about:blank, or a built-in Bold page.",
                )?,
                "searchEngineUrl" => {
                    let authority = text
                        .split("://")
                        .nth(1)
                        .and_then(|value| value.split(['/', '?', '#']).next())
                        .unwrap_or("");
                    if !text.contains("%s")
                        || authority.contains("%s")
                        || web_url(&text.replace("%s", "bold-search")).is_none()
                    {
                        return Err(
                            "Enter an HTTP or HTTPS search URL with %s in its path or query."
                                .into(),
                        );
                    }
                    json!(text)
                }
                "startupBehavior" if matches!(text, "homepage" | "newtab" | "continue") => {
                    json!(text)
                }
                "theme" if matches!(text, "light" | "dark") => json!(text),
                "downloadLocation"
                    if text.is_empty()
                        || (Path::new(text).is_absolute()
                            && !text.chars().any(char::is_control)) =>
                {
                    json!(text)
                }
                "downloadLocation" => return Err("Enter an absolute download folder path.".into()),
                _ => return Err("Choose an available option.".into()),
            }
        };
        self.0.insert(key.into(), value.clone());
        Ok(value)
    }
}

pub fn internal_page(url: &Url) -> Option<&'static str> {
    if url.as_str() == BLANK {
        return Some("blank");
    }
    if url.scheme() != "bold"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !matches!(url.path(), "" | "/")
    {
        return None;
    }
    match url.host_str()?.to_ascii_lowercase().as_str() {
        "settings" => Some("settings"),
        "about" => Some("about"),
        "extensions" => Some("extensions"),
        "history" => Some("history"),
        "bookmarks" => Some("bookmarks"),
        "downloads" => Some("downloads"),
        "newtab" => Some("blank"),
        _ => None,
    }
}

pub fn web_url(input: &str) -> Option<Url> {
    if input
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return None;
    }
    let url = Url::parse(input).ok()?;
    let host = url.host_str()?.trim_end_matches('.');
    (matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && !host.eq_ignore_ascii_case("tauri.localhost")
        && !host.eq_ignore_ascii_case("ipc.localhost"))
    .then_some(url)
}

fn explicit_url(input: &str) -> Option<Url> {
    if let Ok(url) = Url::parse(input)
        && let Some(page) = internal_page(&url)
    {
        return if url.scheme() == "bold" && page != "blank" {
            Url::parse(&format!("bold://{page}")).ok()
        } else {
            Some(url)
        };
    }
    if input.contains("://") {
        return web_url(input);
    }
    let authority = input.split(['/', '?', '#']).next()?;
    let is_local = authority.eq_ignore_ascii_case("localhost")
        || authority.to_ascii_lowercase().starts_with("localhost:")
        || authority.starts_with('[')
        || authority
            .split(':')
            .next()?
            .parse::<std::net::Ipv4Addr>()
            .is_ok();
    if is_local || authority.contains('.') {
        return web_url(&format!(
            "{}://{input}",
            if is_local { "http" } else { "https" }
        ));
    }
    None
}

pub fn address(input: &str, settings: &Settings) -> Result<Url, String> {
    let input = input.trim();
    if let Some(url) = explicit_url(input) {
        return Ok(url);
    }
    if input.contains("://") || input.to_ascii_lowercase().starts_with("javascript:") {
        return Err("This address or protocol is unavailable.".into());
    }
    let escaped = utf8_percent_encode(input, NON_ALPHANUMERIC).to_string();
    web_url(&settings.text("searchEngineUrl").replace("%s", &escaped))
        .ok_or_else(|| "Could not create a search URL.".into())
}

pub fn https_upgrade(url: &Url) -> Option<Url> {
    if url.scheme() != "http"
        || url.port().is_some()
        || !matches!(url.host(), Some(Host::Domain(host)) if host.contains('.') && !host.trim_end_matches('.').ends_with(".localhost"))
    {
        return None;
    }
    let mut upgraded = url.clone();
    upgraded.set_scheme("https").ok()?;
    Some(upgraded)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub url: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visited_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub added_at: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Permission {
    pub origin: String,
    pub permission: String,
    pub decision: String,
    pub decided_at: String,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Profile {
    pub settings: Settings,
    pub history: Vec<Page>,
    pub bookmarks: Vec<Page>,
    pub permissions: BTreeMap<String, Permission>,
    pub disabled_sites: BTreeMap<String, bool>,
    #[serde(skip)]
    pub blocked: HashMap<String, u64>,
    #[serde(skip)]
    pub file: Option<PathBuf>,
}

impl Profile {
    pub fn load(file: PathBuf, legacy: Option<&Path>) -> io::Result<Self> {
        let mut profile = if file.exists() {
            match read(&file) {
                Ok(profile) => profile,
                Err(error) if error.kind() == io::ErrorKind::Other => {
                    let folder = file
                        .parent()
                        .ok_or_else(|| io::Error::other("Missing profile folder"))?;
                    let mut backup = tempfile::Builder::new()
                        .prefix("profile-invalid-")
                        .suffix(".json")
                        .tempfile_in(folder)?;
                    io::copy(&mut File::open(&file)?, &mut backup)?;
                    backup.as_file().sync_all()?;
                    backup.keep().map_err(|error| error.error)?;
                    Self::default()
                }
                Err(error) => return Err(error),
            }
        } else if let Some(legacy) = legacy {
            Self {
                settings: read_or_default(&legacy.join("settings.json")),
                history: read_or_default(&legacy.join("history.json")),
                bookmarks: read_or_default(&legacy.join("bookmarks.json")),
                permissions: read_or_default(&legacy.join("permissions.json")),
                ..Self::default()
            }
        } else {
            Self::default()
        };
        profile.settings = profile.settings.validated();
        profile.history.retain(|page| web_url(&page.url).is_some());
        if profile.history.len() > 5000 {
            profile.history.drain(..profile.history.len() - 5000);
        }
        profile
            .bookmarks
            .retain(|page| web_url(&page.url).is_some());
        profile.file = Some(file);
        Ok(profile)
    }

    pub fn update(&mut self, change: impl FnOnce(&mut Self)) -> io::Result<()> {
        if self.file.is_none() {
            change(self);
            return Ok(());
        }
        let mut updated = self.clone();
        change(&mut updated);
        if let Some(file) = &updated.file {
            write(file, &updated)?;
        }
        *self = updated;
        Ok(())
    }

    pub fn shields(&self, host: &str) -> bool {
        self.settings.flag("adBlockEnabled") && self.site_enabled(host)
    }

    pub fn site_enabled(&self, host: &str) -> bool {
        !self.disabled_sites.get(host).copied().unwrap_or(false)
    }

    pub fn visit(&mut self, url: String, title: String) -> io::Result<()> {
        if self.file.is_none() || web_url(&url).is_none() {
            return Ok(());
        }
        self.update(|profile| {
            if let Some(last) = profile.history.last_mut().filter(|last| last.url == url) {
                last.title = title;
                last.visited_at = Some(now());
                return;
            }
            profile.history.push(Page {
                url,
                title,
                visited_at: Some(now()),
                added_at: None,
            });
            if profile.history.len() > 5000 {
                profile.history.remove(0);
            }
        })
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct SavedTab {
    pub url: String,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub muted: bool,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedWindow {
    pub tabs: Vec<SavedTab>,
    pub active_index: usize,
}

pub fn now() -> String {
    Utc::now().to_rfc3339()
}

pub fn read<T: DeserializeOwned>(path: &Path) -> io::Result<T> {
    serde_json::from_reader(BufReader::new(File::open(path)?)).map_err(io::Error::other)
}

pub fn read_or_default<T: DeserializeOwned + Default>(path: &Path) -> T {
    read(path).unwrap_or_default()
}

pub fn write(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("Missing profile folder"))?;
    fs::create_dir_all(parent)?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer(&mut temp, value)?;
    temp.flush()?;
    temp.as_file().sync_all()?;
    temp.persist(path).map_err(|error| error.error)?;
    Ok(())
}

pub fn safe_filename(input: &str) -> String {
    let base = input.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean: String = base
        .chars()
        .take(200)
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._-() ".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let clean = clean.trim_end_matches(['.', ' ']);
    let stem = clean
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|suffix| {
                matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9")
            });
    match (clean.is_empty(), reserved) {
        (true, _) => "download".into(),
        (_, true) => format!("_{clean}"),
        _ => clean.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_distinguish_web_pages_from_internal_pages_and_searches() {
        let settings = Settings::default();
        assert_eq!(
            address("BOLD://SETTINGS", &settings).unwrap().as_str(),
            "bold://settings"
        );
        assert_eq!(
            address("localhost:8080/a", &settings).unwrap().scheme(),
            "http"
        );
        assert_eq!(
            address("example.com:3000", &settings).unwrap().port(),
            Some(3000)
        );
        assert!(
            address("two words", &settings)
                .unwrap()
                .query()
                .unwrap()
                .contains("two%20words")
        );
        assert!(address("https://tauri.localhost./", &settings).is_err());
        assert!(address("javascript:alert(1)", &settings).is_err());
    }

    #[test]
    fn download_names_have_no_paths_or_windows_devices() {
        assert_eq!(safe_filename(r"..\foo/CON.txt"), "_CON.txt");
        assert_eq!(safe_filename("... "), "download");
        assert_eq!(safe_filename("report:2026.pdf"), "report_2026.pdf");
    }
}
