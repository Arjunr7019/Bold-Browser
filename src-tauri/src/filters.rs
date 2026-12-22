use std::{path::PathBuf, sync::RwLock, time::Duration};

#[cfg(any(windows, test))]
use adblock::request::Request;
use adblock::{
    Engine,
    lists::{FilterSet, ParseOptions},
};
use url::Url;

use crate::model::{self, Profile};

const BUNDLED: [&str; 2] = [
    include_str!("../filterlists/easylist.txt"),
    include_str!("../filterlists/easyprivacy.txt"),
];
const LOCAL: [&str; 3] = [
    include_str!("../filterlists/starter.txt"),
    include_str!("../filterlists/bold-supplemental.txt"),
    include_str!("../filterlists/cosmetic-starter.txt"),
];
const LIST_URLS: [&str; 2] = [
    "https://easylist.to/easylist/easylist.txt",
    "https://easylist.to/easylist/easyprivacy.txt",
];
const YOUTUBE: &str = include_str!("../sitescripts/youtube.js");
const YOUTUBE_CSS: &str = include_str!("../sitescripts/youtube.css");
const FACEBOOK: &str = include_str!("../sitescripts/facebook.js");
const MAX_LIST_SIZE: usize = 16 * 1024 * 1024;

pub struct Filters {
    engine: RwLock<Engine>,
    cache: PathBuf,
    updating: tokio::sync::Mutex<()>,
}

impl Filters {
    pub fn new(cache: PathBuf) -> Self {
        let stored = model::read::<[String; 2]>(&cache)
            .ok()
            .filter(|lists| lists.iter().all(|list| valid_list(list)));
        let engine = match &stored {
            Some(lists) => compile(lists.each_ref().map(String::as_str)),
            None => compile(BUNDLED),
        };
        Self {
            engine: RwLock::new(engine),
            cache,
            updating: tokio::sync::Mutex::new(()),
        }
    }

    #[cfg(any(windows, test))]
    pub fn blocked(&self, target: &str, source: &str, kind: &str, method: &str) -> bool {
        Request::new(target, source, kind, method).is_ok_and(|request| {
            self.engine
                .read()
                .expect("filter engine")
                .check_network_request(&request)
                .should_block()
        })
    }

    pub fn css(&self, url: &Url, youtube: bool, classes: &[String], ids: &[String]) -> String {
        let engine = self.engine.read().expect("filter engine");
        let resources = engine.url_cosmetic_resources(url.as_str());
        let generic = if resources.generichide {
            Vec::new()
        } else {
            engine.hidden_class_id_selectors(classes, ids, &resources.exceptions)
        };
        let mut css = String::new();
        for selector in resources.hide_selectors.into_iter().chain(generic) {
            css.push_str(&selector);
            css.push_str("{display:none!important}\n");
        }
        if youtube && is_youtube(url.host_str().unwrap_or_default()) {
            css.push_str(YOUTUBE_CSS);
        }
        css
    }

    pub async fn refresh(&self) -> Result<(), String> {
        let _updating = self
            .updating
            .try_lock()
            .map_err(|_| "A filter update is already running.")?;
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| error.to_string())?;
        let mut lists = [String::new(), String::new()];
        for (list, url) in lists.iter_mut().zip(LIST_URLS) {
            let mut response = client
                .get(url)
                .send()
                .await
                .and_then(reqwest::Response::error_for_status)
                .map_err(|error| error.to_string())?;
            let mut body = Vec::new();
            while let Some(bytes) = response.chunk().await.map_err(|error| error.to_string())? {
                if body.len().saturating_add(bytes.len()) > MAX_LIST_SIZE {
                    return Err("A filter list exceeded its size limit.".into());
                }
                body.extend_from_slice(&bytes);
            }
            *list = String::from_utf8(body).map_err(|error| error.to_string())?;
            if !valid_list(list) {
                return Err("The server returned an invalid filter list.".into());
            }
        }
        let cache = self.cache.clone();
        let engine = tauri::async_runtime::spawn_blocking(move || {
            let engine = compile(lists.each_ref().map(String::as_str));
            model::write(&cache, &lists).map_err(|error| error.to_string())?;
            Ok::<_, String>(engine)
        })
        .await
        .map_err(|error| error.to_string())??;
        *self.engine.write().expect("filter engine") = engine;
        Ok(())
    }
}

fn valid_list(list: &str) -> bool {
    list.len() <= MAX_LIST_SIZE
        && list
            .lines()
            .next()
            .is_some_and(|header| header.starts_with("[Adblock"))
        && list
            .lines()
            .filter(|line| !line.is_empty() && !line.starts_with('!'))
            .take(100)
            .count()
            == 100
}

fn compile(lists: [&str; 2]) -> Engine {
    let mut rules = FilterSet::new(false);
    for list in lists.into_iter().chain(LOCAL) {
        rules.add_filter_list(list.to_owned(), ParseOptions::default());
    }
    Engine::new_with_filter_set(rules)
}

fn is_youtube(host: &str) -> bool {
    matches!(
        host,
        "youtube.com"
            | "www.youtube.com"
            | "m.youtube.com"
            | "music.youtube.com"
            | "youtube-nocookie.com"
            | "www.youtube-nocookie.com"
    )
}

pub fn document_start(profile: &Profile) -> String {
    if !profile.settings.flag("youtubeAdSkipEnabled") || !profile.settings.flag("adBlockEnabled") {
        return String::new();
    }
    let excluded = serde_json::to_string(
        &profile
            .disabled_sites
            .keys()
            .filter(|host| is_youtube(host))
            .collect::<Vec<_>>(),
    )
    .expect("serializable host names");
    format!("if (self === top && !{excluded}.includes(location.hostname)) {{ {YOUTUBE} }}")
}

pub fn styling(
    filters: &Filters,
    profile: &Profile,
    url: &Url,
    classes: &[String],
    ids: &[String],
) -> String {
    let host = url.host_str().unwrap_or_default();
    let enabled = profile.shields(host) && profile.settings.flag("cosmeticFilteringEnabled");
    let youtube = profile.shields(host) && profile.settings.flag("youtubeAdSkipEnabled");
    let css = if enabled {
        filters.css(url, youtube, classes, ids)
    } else {
        String::new()
    };
    let css = serde_json::to_string(&css).expect("serializable stylesheet");
    let expected = serde_json::to_string(url.as_str()).expect("serializable URL");
    format!(
        r#"(() => {{
        if (location.href !== {expected}) return;
        const enabled = {enabled};
        const previous = window.__boldCosmeticSheet;
        if (previous) {{
            document.adoptedStyleSheets = document.adoptedStyleSheets.filter(sheet => sheet !== previous);
        }}
        if (enabled) {{
            const sheet = new CSSStyleSheet();
            sheet.replaceSync({css});
            document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
            window.__boldCosmeticSheet = sheet;
        }} else {{
            window.__boldCosmeticSheet = undefined;
        }}
        if ({youtube}) {{ {YOUTUBE} }}
        window.__boldYouTubeProtection?.setEnabled({youtube});
        {FACEBOOK}
    }})();"#
    )
}

#[derive(Default, serde::Deserialize)]
pub struct CosmeticIdentifiers {
    pub classes: Vec<String>,
    pub ids: Vec<String>,
}

pub const COSMETIC_IDENTIFIERS: &str = r#"(() => {
    const classes = new Set();
    const ids = new Set();
    const nodes = document.querySelectorAll('[id], [class]');
    for (let index = 0; index < Math.min(nodes.length, 3500); index++) {
        const node = nodes[index];
        if (node.id && node.id.length < 128) ids.add(node.id);
        for (const name of node.classList) {
            if (name.length < 128) classes.add(name);
            if (classes.size >= 2500) break;
        }
        if (classes.size >= 2500) break;
    }
    return { classes: [...classes], ids: [...ids] };
})()"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_types_and_exceptions_reach_the_native_engine() {
        let engine = compile(["||ads.example^$script\n@@||ads.example/allow.js$script", ""]);
        let request = |url, kind| Request::new(url, "https://site.example/", kind, "GET").unwrap();
        assert!(
            engine
                .check_network_request(&request("https://ads.example/tracker.js", "script"))
                .should_block()
        );
        assert!(
            !engine
                .check_network_request(&request("https://ads.example/allow.js", "script"))
                .should_block()
        );
        assert!(
            !engine
                .check_network_request(&request("https://ads.example/picture", "image"))
                .should_block()
        );
    }
}
