//! Local gzip-compressed safety snapshots of texthooker tabs taken automatically
//! before cloud auto-sync overwrites, archives, or resolves a conflict.
//!
//! Stored under `<data>/tab-sync-snapshots/` with a lightweight `index.json`
//! manifest so listing snapshots is instant without decompressing payloads.

use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const MAX_SNAPSHOTS: usize = 30;
const RETENTION_MS: u64 = 30 * 24 * 60 * 60 * 1000;
const MIN_RETAINED_COUNT: usize = 10;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TabSyncSnapshotMeta {
    pub id: String,
    pub created_at: u64,
    pub reason: String,
    pub tab_uid: String,
    pub tab_name: String,
    pub line_count: usize,
    pub chars: usize,
    pub time: u64,
    #[serde(default)]
    pub device_name: String,
    #[serde(default)]
    pub compressed_bytes: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewTabSyncSnapshotMeta {
    pub id: String,
    pub created_at: u64,
    pub reason: String,
    pub tab_uid: String,
    pub tab_name: String,
    pub line_count: usize,
    pub chars: usize,
    pub time: u64,
    #[serde(default)]
    pub device_name: String,
}

fn validate_snapshot_id(id: &str) -> Result<&str, String> {
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed.len() > 80 {
        return Err("Invalid snapshot id length".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("Invalid snapshot id characters".to_string());
    }
    Ok(trimmed)
}

fn index_path(dir: &Path) -> PathBuf {
    dir.join("index.json")
}

fn snapshot_file_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.json.gz"))
}

fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create snapshots directory: {e}"))?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes).map_err(|e| format!("Failed to write snapshot file: {e}"))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("Failed to commit snapshot file: {e}"))
}

fn read_index(dir: &Path) -> Vec<TabSyncSnapshotMeta> {
    let Ok(raw) = std::fs::read_to_string(index_path(dir)) else {
        return Vec::new();
    };
    let mut items: Vec<TabSyncSnapshotMeta> = serde_json::from_str(&raw).unwrap_or_default();
    items.retain(|item| {
        validate_snapshot_id(&item.id).is_ok() && snapshot_file_path(dir, &item.id).exists()
    });
    items.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| b.id.cmp(&a.id)));
    items
}

fn write_index(dir: &Path, items: &[TabSyncSnapshotMeta]) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(items)
        .map_err(|e| format!("Failed to serialize snapshot index: {e}"))?;
    write_bytes_atomic(&index_path(dir), &json)
}

fn save_snapshot_impl(
    dir: &Path,
    meta: NewTabSyncSnapshotMeta,
    tab_json: &str,
    now_ms: u64,
) -> Result<TabSyncSnapshotMeta, String> {
    let id = validate_snapshot_id(&meta.id)?.to_string();
    serde_json::from_str::<serde_json::Value>(tab_json)
        .map_err(|e| format!("Invalid tab snapshot JSON: {e}"))?;

    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder
        .write_all(tab_json.as_bytes())
        .map_err(|e| format!("Failed to compress tab snapshot: {e}"))?;
    let compressed = encoder
        .finish()
        .map_err(|e| format!("Failed to finish compressing tab snapshot: {e}"))?;

    let compressed_bytes = compressed.len();
    write_bytes_atomic(&snapshot_file_path(dir, &id), &compressed)?;

    let saved = TabSyncSnapshotMeta {
        id: id.clone(),
        created_at: meta.created_at,
        reason: meta.reason,
        tab_uid: meta.tab_uid,
        tab_name: meta.tab_name,
        line_count: meta.line_count,
        chars: meta.chars,
        time: meta.time,
        device_name: meta.device_name,
        compressed_bytes,
    };

    let mut items = read_index(dir);
    items.retain(|item| item.id != id);
    items.insert(0, saved.clone());
    items.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| b.id.cmp(&a.id)));

    let cutoff = now_ms.saturating_sub(RETENTION_MS);
    let mut kept = Vec::with_capacity(items.len().min(MAX_SNAPSHOTS));
    for (idx, item) in items.into_iter().enumerate() {
        let within_cap = idx < MAX_SNAPSHOTS;
        let fresh_enough = idx < MIN_RETAINED_COUNT || item.created_at >= cutoff;
        if within_cap && fresh_enough {
            kept.push(item);
        } else {
            let _ = std::fs::remove_file(snapshot_file_path(dir, &item.id));
        }
    }
    write_index(dir, &kept)?;
    Ok(saved)
}

fn load_snapshot_impl(dir: &Path, snapshot_id: &str) -> Result<Option<String>, String> {
    let id = validate_snapshot_id(snapshot_id)?;
    let path = snapshot_file_path(dir, id);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Failed to read snapshot: {error}")),
    };
    let mut decoder = GzDecoder::new(&bytes[..]);
    let mut out = String::new();
    decoder
        .read_to_string(&mut out)
        .map_err(|e| format!("Failed to decompress snapshot: {e}"))?;
    Ok(Some(out))
}

fn delete_snapshot_impl(dir: &Path, snapshot_id: &str) -> Result<bool, String> {
    let id = validate_snapshot_id(snapshot_id)?;
    let existed = std::fs::remove_file(snapshot_file_path(dir, id)).is_ok();
    let mut items = read_index(dir);
    let before = items.len();
    items.retain(|item| item.id != id);
    if items.len() != before || existed {
        write_index(dir, &items)?;
    }
    Ok(existed || items.len() != before)
}

fn snapshots_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    crate::get_data_path(app, "tab-sync-snapshots")
}

fn current_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[tauri::command]
pub async fn save_tab_sync_snapshot(
    app: tauri::AppHandle,
    meta: NewTabSyncSnapshotMeta,
    tab_json: String,
) -> Result<TabSyncSnapshotMeta, String> {
    let dir = snapshots_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        save_snapshot_impl(&dir, meta, &tab_json, current_epoch_ms())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn list_tab_sync_snapshots(
    app: tauri::AppHandle,
) -> Result<Vec<TabSyncSnapshotMeta>, String> {
    let dir = snapshots_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || Ok(read_index(&dir)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn load_tab_sync_snapshot(
    app: tauri::AppHandle,
    snapshot_id: String,
) -> Result<Option<String>, String> {
    let dir = snapshots_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || load_snapshot_impl(&dir, &snapshot_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_tab_sync_snapshot(
    app: tauri::AppHandle,
    snapshot_id: String,
) -> Result<bool, String> {
    let dir = snapshots_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || delete_snapshot_impl(&dir, &snapshot_id))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "setsuna-tab-sync-snaps-{tag}-{}-{}",
            std::process::id(),
            current_epoch_ms()
        ))
    }

    #[test]
    fn saves_lists_loads_and_deletes_gzipped_snapshots() {
        let dir = temp_dir("roundtrip");
        let meta = NewTabSyncSnapshotMeta {
            id: "snap_1".into(),
            created_at: 1_700_000_000_000,
            reason: "before_pull".into(),
            tab_uid: "uid-abc".into(),
            tab_name: "死月妖花".into(),
            line_count: 2,
            chars: 14,
            time: 120,
            device_name: "ПК".into(),
        };
        let payload = r#"{"uid":"uid-abc","name":"死月妖花","lines":["こんにちは","世界"]}"#;
        let saved = save_snapshot_impl(&dir, meta, payload, 1_700_000_000_000).unwrap();
        assert!(saved.compressed_bytes > 0);

        let listed = read_index(&dir);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].tab_name, "死月妖花");

        let loaded = load_snapshot_impl(&dir, "snap_1").unwrap();
        assert_eq!(loaded.as_deref(), Some(payload));

        assert!(delete_snapshot_impl(&dir, "snap_1").unwrap());
        assert!(read_index(&dir).is_empty());
        assert_eq!(load_snapshot_impl(&dir, "snap_1").unwrap(), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn prunes_ring_buffer_and_rejects_path_traversal() {
        let dir = temp_dir("prune");
        let now = 2_000_000_000_000u64;
        for i in 0..(MAX_SNAPSHOTS + 5) {
            let meta = NewTabSyncSnapshotMeta {
                id: format!("snap_{i:03}"),
                created_at: now + i as u64,
                reason: "conflict".into(),
                tab_uid: "u1".into(),
                tab_name: "Game".into(),
                line_count: i,
                chars: i * 10,
                time: 0,
                device_name: "Laptop".into(),
            };
            save_snapshot_impl(&dir, meta, r#"{"lines":[]}"#, now + 100).unwrap();
        }
        let listed = read_index(&dir);
        assert_eq!(listed.len(), MAX_SNAPSHOTS);
        assert_eq!(listed[0].id, format!("snap_{:03}", MAX_SNAPSHOTS + 4));
        assert!(load_snapshot_impl(&dir, "snap_000").unwrap().is_none());

        assert!(load_snapshot_impl(&dir, "../evil").is_err());
        assert!(delete_snapshot_impl(&dir, "a/b").is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
