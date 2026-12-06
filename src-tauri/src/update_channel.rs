//! Update channels: "stable" (GitHub releases, the endpoint in tauri.conf.json)
//! and "unstable" (micro-builds published by scripts/publish-unstable.mjs to the
//! fixed `unstable` pre-release).
//!
//! The JS `check()` from @tauri-apps/plugin-updater cannot change endpoints, so the
//! unstable channel goes through this command. It returns the same metadata shape
//! as the plugin's own `check`, and the update is stored in the webview resource
//! table, so the frontend wraps it in `new Update(metadata)` and keeps using the
//! plugin's `downloadAndInstall` (signature verification included).

use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{Manager, Runtime, Webview};
use tauri_plugin_updater::UpdaterExt;

const UNSTABLE_ENDPOINT: &str =
    "https://github.com/Lilislv/Setsuna/releases/download/unstable/latest.json";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelUpdateMetadata {
    rid: tauri::ResourceId,
    current_version: String,
    version: String,
    date: Option<String>,
    body: Option<String>,
    raw_json: serde_json::Value,
    channel: &'static str,
}

fn into_metadata<R: Runtime>(
    webview: &Webview<R>,
    update: tauri_plugin_updater::Update,
    channel: &'static str,
) -> ChannelUpdateMetadata {
    let date = update
        .raw_json
        .get("pub_date")
        .and_then(|value| value.as_str())
        .map(str::to_string);
    ChannelUpdateMetadata {
        current_version: update.current_version.clone(),
        version: update.version.clone(),
        date,
        body: update.body.clone(),
        raw_json: update.raw_json.clone(),
        rid: webview.resources_table().add(update),
        channel,
    }
}

/// Unstable channel check. Also looks at the stable endpoint and offers whichever
/// build is newer, so unstable users still get a stable release that supersedes
/// their micro-build (0.6.1 > 0.6.1-unstable.N).
#[tauri::command]
pub async fn check_unstable_update<R: Runtime>(
    webview: Webview<R>,
) -> Result<Option<ChannelUpdateMetadata>, String> {
    // Newest stable version seen, used to make the unstable check stricter.
    let stable_seen = Arc::new(Mutex::new(None));

    let stable_seen_writer = Arc::clone(&stable_seen);
    let stable_result = match webview
        .updater_builder()
        .version_comparator(move |current, remote| {
            let newer = remote.version > current;
            if newer {
                if let Ok(mut seen) = stable_seen_writer.lock() {
                    *seen = Some(remote.version.clone());
                }
            }
            newer
        })
        .build()
    {
        Ok(updater) => updater.check().await.map_err(|error| error.to_string()),
        Err(error) => Err(error.to_string()),
    };

    let unstable_endpoint = UNSTABLE_ENDPOINT
        .parse()
        .map_err(|error| format!("bad unstable endpoint: {error}"))?;
    let stable_seen_reader = Arc::clone(&stable_seen);
    let unstable_result = match webview
        .updater_builder()
        .endpoints(vec![unstable_endpoint])
        .map_err(|error| error.to_string())?
        .version_comparator(move |current, remote| {
            if remote.version <= current {
                return false;
            }
            match stable_seen_reader.lock().ok().and_then(|seen| seen.clone()) {
                Some(stable) => remote.version > stable,
                None => true,
            }
        })
        .build()
    {
        Ok(updater) => updater.check().await.map_err(|error| error.to_string()),
        Err(error) => Err(error.to_string()),
    };

    match (unstable_result, stable_result) {
        (Ok(Some(update)), _) => Ok(Some(into_metadata(&webview, update, "unstable"))),
        (_, Ok(Some(update))) => Ok(Some(into_metadata(&webview, update, "stable"))),
        (Ok(None), _) | (_, Ok(None)) => Ok(None),
        (Err(unstable_error), Err(stable_error)) => Err(format!(
            "unstable: {unstable_error}; stable: {stable_error}"
        )),
    }
}
