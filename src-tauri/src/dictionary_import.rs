use flate2::read::GzDecoder;
use rusqlite::{params, ErrorCode, Transaction, TransactionBehavior};
use serde::de::DeserializeSeed;
use serde_json::Value;
use std::cell::RefCell;
use std::fs::File;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Emitter;
use xz2::read::XzDecoder;
use zip::ZipArchive;

const MAX_PLAIN_DICTIONARY_BYTES: u64 = MAX_STREAM_DICTIONARY_BYTES;
const MAX_STREAM_DICTIONARY_BYTES: u64 = 64 * 1024 * 1024 * 1024;
const STREAM_JSON_THRESHOLD_BYTES: u64 = if cfg!(target_os = "android") { 1024 * 1024 } else { 32 * 1024 * 1024 };
const MAX_SINGLE_DEFINITION_BYTES: usize = 8 * 1024 * 1024;
const MAX_JSONL_SNIFF_LINE_BYTES: u64 = 2 * 1024 * 1024;
static DICTIONARY_IMPORT_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static RECENT_DICTIONARY_IMPORT: OnceLock<Mutex<Option<(Vec<String>, Instant)>>> = OnceLock::new();

thread_local! {
    static IMPORT_BATCH_POSITION: RefCell<Option<(usize, usize)>> = const { RefCell::new(None) };
    static IMPORT_PERCENT: std::cell::Cell<Option<f64>> = const { std::cell::Cell::new(None) };
    static IMPORT_DATABASE_ERROR: RefCell<Option<String>> = const { RefCell::new(None) };
}

#[derive(Clone, Debug)]
struct YomitanDictionaryMetadata {
    title: String,
    revision: String,
    format: i64,
    index_url: String,
    download_url: String,
    is_updatable: bool,
}

#[derive(serde::Serialize, Clone)]
struct ImportProgress {
    dict_name: String,
    total_dicts: usize,
    current_file: usize,
    total_files: usize,
    words_added: usize,
    status: String,
    /// Position of this dictionary in the batch (1-based) and the batch size.
    dict_index: usize,
    dict_count: usize,
    /// Progress of the current dictionary, 0-100, when it is known precisely.
    percent: Option<f64>,
}

#[tauri::command]
pub async fn import_dictionary(app: tauri::AppHandle, path: String) -> Result<usize, String> {
    import_dictionaries(app, vec![path]).await
}

#[tauri::command]
pub async fn import_dictionaries(
    app: tauri::AppHandle,
    paths: Vec<String>,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        lower_import_thread_priority();
        import_dictionaries_blocking(app, paths)
    })
    .await
    .map_err(|e| format!("Dictionary import worker failed: {}", e))?
}

/// Imports a single unpacked SQLite dictionary pack as part of a multi-dictionary
/// shared download without emitting standalone 1/1 progress or rebuilding indexes
/// on every item. Call [`finish_shared_pack_import`] once after the batch ends.
pub(crate) async fn import_shared_pack_part(
    app: tauri::AppHandle,
    path: PathBuf,
    drop_indexes_now: bool,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        lower_import_thread_priority();
        let _import_guard = DICTIONARY_IMPORT_LOCK
            .get_or_init(|| Mutex::new(()))
            .lock()
            .map_err(|_| "Dictionary import lock is poisoned".to_string())?;
        let mut db = super::open_db(&app)?;
        db.busy_timeout(Duration::from_secs(5))
            .map_err(|e| format!("Failed to configure dictionary database: {}", e))?;
        db.execute_batch(if cfg!(target_os = "android") {
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
             PRAGMA temp_store = FILE; PRAGMA cache_size = -16384;"
        } else {
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = OFF;
             PRAGMA temp_store = MEMORY;
             PRAGMA cache_size = -131072;"
        })
        .map_err(|e| format!("Failed to optimize dictionary database: {}", e))?;
        if !super::core::database::has_dictionary_name_indexes(&db) {
            super::core::database::ensure_dictionary_name_indexes(&db)?;
        }
        struct ImportActiveGuard;
        impl Drop for ImportActiveGuard {
            fn drop(&mut self) {
                super::core::database::IMPORT_ACTIVE.store(false, std::sync::atomic::Ordering::SeqCst);
            }
        }
        super::core::database::IMPORT_ACTIVE.store(true, std::sync::atomic::Ordering::SeqCst);
        let _import_active = ImportActiveGuard;
        if drop_indexes_now && !cfg!(target_os = "android") {
            drop_import_indexes(&db)?;
        }
        import_database(&mut db, &path.to_string_lossy())
    })
    .await
    .map_err(|e| format!("Dictionary import worker failed: {}", e))?
}

/// Rebuilds secondary lookup indexes and runs `PRAGMA optimize` once after a
/// shared dictionary download batch completes (or aborts partway through).
pub(crate) async fn finish_shared_pack_import(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        lower_import_thread_priority();
        let _import_guard = DICTIONARY_IMPORT_LOCK
            .get_or_init(|| Mutex::new(()))
            .lock()
            .map_err(|_| "Dictionary import lock is poisoned".to_string())?;
        struct ImportActiveGuard;
        impl Drop for ImportActiveGuard {
            fn drop(&mut self) {
                super::core::database::IMPORT_ACTIVE.store(false, std::sync::atomic::Ordering::SeqCst);
            }
        }
        super::core::database::IMPORT_ACTIVE.store(true, std::sync::atomic::Ordering::SeqCst);
        let _import_active = ImportActiveGuard;
        let db = super::open_db(&app)?;
        db.busy_timeout(Duration::from_secs(5))
            .map_err(|e| format!("Failed to configure dictionary database: {}", e))?;
        let index_result = rebuild_import_indexes(&db);
        db.execute_batch("PRAGMA optimize; PRAGMA wal_checkpoint(PASSIVE);")
            .ok();
        index_result
    })
    .await
    .map_err(|e| format!("Dictionary index rebuild failed: {}", e))?
}

/// Finishes schema/index work an import left undone (the app was closed while it was
/// "Building lookup indexes..."). Before, the first lookup did this silently on a
/// multi-GB database and every lookup looked dead for minutes. Runs once at startup
/// and shows the import pill. Returns true when something was repaired.
#[tauri::command]
pub async fn repair_dictionary_database(app: tauri::AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || repair_dictionary_database_blocking(&app))
        .await
        .map_err(|e| format!("Dictionary repair worker failed: {}", e))?
}

fn repair_dictionary_database_blocking(app: &tauri::AppHandle) -> Result<bool, String> {
    // An import running right now finishes the indexes itself.
    let Ok(_import_guard) = DICTIONARY_IMPORT_LOCK.get_or_init(|| Mutex::new(())).try_lock() else {
        return Ok(false);
    };
    struct MaintenanceGuard;
    impl Drop for MaintenanceGuard {
        fn drop(&mut self) {
            super::core::database::IMPORT_ACTIVE.store(false, std::sync::atomic::Ordering::SeqCst);
        }
    }
    // Set before opening: open_db must not start the same repair silently, and
    // lookups meanwhile read without trying schema maintenance.
    super::core::database::IMPORT_ACTIVE.store(true, std::sync::atomic::Ordering::SeqCst);
    let _maintenance = MaintenanceGuard;
    let mut db = super::open_db(app)?;
    repair_schema(&mut db, &mut |percent, status| emit_repair_step(app, percent, status))
}

/// Shared by the command and its test. `report` is only called for databases that
/// already hold dictionary data (a fresh install gets its schema silently).
fn repair_schema(
    db: &mut rusqlite::Connection,
    report: &mut dyn FnMut(f64, &str),
) -> Result<bool, String> {
    if super::core::database::schema_is_current(db) {
        return Ok(false);
    }
    let visible = super::core::database::table_exists(db, "entries")?;
    let mut progress = |percent: f64| {
        if visible {
            report(percent, "Rebuilding dictionary indexes...");
        }
    };
    super::core::database::apply_canonical_schema(db, &mut progress)?;
    db.execute_batch("PRAGMA optimize;").ok();
    if visible {
        report(100.0, "Done");
    }
    Ok(true)
}

fn emit_repair_step(app: &tauri::AppHandle, percent: f64, status: &str) {
    let _ = app.emit(
        "import_progress",
        serde_json::json!({
            "operation": "repair",
            "dict_name": "dictionary.db",
            "total_dicts": 1,
            "dict_index": 1,
            "dict_count": 1,
            "current_file": 0,
            "total_files": 1,
            "words_added": 0,
            "percent": percent.clamp(0.0, 100.0),
            "status": status,
        }),
    );
}

#[cfg(target_os = "windows")]
fn lower_import_thread_priority() {
    unsafe {
        let _ = winapi::um::processthreadsapi::SetThreadPriority(
            winapi::um::processthreadsapi::GetCurrentThread(),
            winapi::um::winbase::THREAD_PRIORITY_BELOW_NORMAL as i32,
        );
    }
}

#[cfg(not(target_os = "windows"))]
fn lower_import_thread_priority() {}

fn import_dictionaries_blocking(
    app: tauri::AppHandle,
    paths: Vec<String>,
) -> Result<usize, String> {
    let paths = unique_dictionary_paths(paths);
    if paths.is_empty() {
        return Err("No dictionary files selected".to_string());
    }
    let _import_guard = DICTIONARY_IMPORT_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| "Dictionary import lock is poisoned".to_string())?;
    let import_key: Vec<String> = paths
        .iter()
        .map(|path| {
            let path = std::fs::canonicalize(path)
                .unwrap_or_else(|_| PathBuf::from(path))
                .to_string_lossy()
                .into_owned();
            if cfg!(windows) { path.to_lowercase() } else { path }
        })
        .collect();
    if RECENT_DICTIONARY_IMPORT
        .get_or_init(|| Mutex::new(None))
        .lock()
        .map(|recent| {
            recent
                .as_ref()
                .map(|(key, completed_at)| {
                    key == &import_key && completed_at.elapsed() < Duration::from_secs(10)
                })
                .unwrap_or(false)
        })
        .unwrap_or(false)
    {
        return Ok(0);
    }
    let total_dicts = paths.len();
    emit_progress(
        &app,
        "Dictionary import",
        total_dicts,
        0,
        1,
        0,
        "Opening database...",
    );

    let mut db = super::open_db(&app)?;
    db.busy_timeout(Duration::from_secs(5))
        .map_err(|e| format!("Failed to configure dictionary database: {}", e))?;
    db.execute_batch(if cfg!(target_os = "android") {
        "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
         PRAGMA temp_store = FILE; PRAGMA cache_size = -16384;"
    } else {
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = OFF;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -131072;"
    })
    .map_err(|e| format!("Failed to optimize dictionary database: {}", e))?;
    if !super::core::database::has_dictionary_name_indexes(&db) {
        emit_progress(
            &app,
            "Dictionary import",
            total_dicts,
            0,
            1,
            0,
            "Optimizing dictionary database (one time)...",
        );
        super::core::database::ensure_dictionary_name_indexes(&db)?;
    }
    struct ImportActiveGuard;
    impl Drop for ImportActiveGuard {
        fn drop(&mut self) {
            super::core::database::IMPORT_ACTIVE.store(false, std::sync::atomic::Ordering::SeqCst);
        }
    }
    super::core::database::IMPORT_ACTIVE.store(true, std::sync::atomic::Ordering::SeqCst);
    let _import_active = ImportActiveGuard;
    if !cfg!(target_os = "android") { drop_import_indexes(&db)?; }

    let mut total_added = 0usize;
    let mut batch_result = Ok(());
    for (index, path) in paths.iter().enumerate() {
        IMPORT_BATCH_POSITION.with(|position| {
            *position.borrow_mut() = Some((index + 1, total_dicts));
        });
        IMPORT_PERCENT.with(|cell| cell.set(None));
        let display_name = Path::new(path)
            .file_name()
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.clone());
        emit_progress(
            &app,
            &display_name,
            total_dicts,
            0,
            1,
            total_added,
            "Preparing dictionary...",
        );
        match import_dictionary_path(&app, &mut db, path) {
            Ok(added) => total_added += added,
            Err(error) => {
                batch_result = Err(format!("{}: {}", display_name, error));
                break;
            }
        }
    }
    IMPORT_BATCH_POSITION.with(|position| *position.borrow_mut() = None);
    IMPORT_PERCENT.with(|cell| cell.set(Some(100.0)));

    emit_progress(
        &app,
        "Dictionary import",
        total_dicts,
        total_dicts,
        total_dicts,
        total_added,
        "Building lookup indexes...",
    );
    let index_result = rebuild_import_indexes(&db);
    db.execute_batch("PRAGMA optimize; PRAGMA wal_checkpoint(PASSIVE);")
        .ok();
    index_result?;
    let result = batch_result.map(|_| total_added);
    if result.is_ok() {
        emit_progress(
            &app,
            "Dictionary import",
            total_dicts,
            total_dicts,
            total_dicts,
            total_added,
            "Import complete",
        );
        if let Ok(mut recent) = RECENT_DICTIONARY_IMPORT
            .get_or_init(|| Mutex::new(None))
            .lock()
        {
            *recent = Some((import_key, Instant::now()));
        }
    }
    result
}

fn unique_dictionary_paths(paths: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    paths.into_iter().filter(|path| {
        // Android's picker must copy all StarDict companions, but import the set once.
        let normalized = std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
        let key = stardict_base_path(&normalized.to_string_lossy()).unwrap_or(normalized).to_string_lossy().into_owned();
        seen.insert(if cfg!(windows) { key.to_lowercase() } else { key })
    }).collect()
}

fn import_dictionary_path(
    app: &tauri::AppHandle,
    db: &mut rusqlite::Connection,
    path: &str,
) -> Result<usize, String> {
    let lower = path.to_lowercase();
    if lower.ends_with(".db") || lower.ends_with(".sqlite") || lower.ends_with(".sqlite3") {
        import_database(db, path)
    } else if lower.ends_with(".tar.xz") || lower.ends_with(".txz") {
        import_tar_xz_dictionary(app, db, path)
    } else if lower.ends_with(".zip") {
        import_yomitan_zip(app, db, path)
    } else if lower.ends_with(".json") {
        import_simple_json_dictionary(app, db, path)
    } else if lower.ends_with(".jsonl") || lower.ends_with(".jsonl.gz") {
        import_kaikki_jsonl_dictionary(app, db, path)
    } else if lower.ends_with(".ifo")
        || lower.ends_with(".idx")
        || lower.ends_with(".idx.gz")
        || lower.ends_with(".dict")
        || lower.ends_with(".dict.dz")
    {
        import_stardict_dictionary(app, db, path)
    } else if lower.ends_with(".csv")
        || lower.ends_with(".tsv")
        || lower.ends_with(".txt")
        || lower.ends_with(".dsl")
    {
        import_plain_text_dictionary(app, db, path)
    } else {
        Err("Unsupported dictionary format. Use Yomitan ZIP, JSON/JSONL, StarDict IFO/IDX/DICT, CSV, TSV, TXT, or DSL.".to_string())
    }
}

fn is_database_busy(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(details, _)
            if details.code == ErrorCode::DatabaseBusy
                || details.code == ErrorCode::DatabaseLocked
    )
}

fn begin_import_transaction(db: &rusqlite::Connection) -> Result<Transaction<'_>, String> {
    let mut last_error = None;
    for _ in 0..12 {
        match Transaction::new_unchecked(db, TransactionBehavior::Immediate) {
            Ok(transaction) => {
                IMPORT_DATABASE_ERROR.with(|slot| *slot.borrow_mut() = None);
                return Ok(transaction);
            }
            Err(error) if is_database_busy(&error) => {
                last_error = Some(error.to_string());
                std::thread::sleep(Duration::from_millis(250));
            }
            Err(error) => return Err(format!("Transaction error: {}", error)),
        }
    }
    Err(format!(
        "Dictionary database stayed locked for too long{}",
        last_error
            .map(|error| format!(": {}", error))
            .unwrap_or_default()
    ))
}

fn remember_import_database_error(error: impl Into<String>) {
    IMPORT_DATABASE_ERROR.with(|slot| {
        let mut slot = slot.borrow_mut();
        if slot.is_none() {
            *slot = Some(error.into());
        }
    });
}

fn commit_import_transaction(transaction: Transaction<'_>) -> Result<(), String> {
    if let Some(error) = IMPORT_DATABASE_ERROR.with(|slot| slot.borrow_mut().take()) {
        return Err(format!("Database write error: {}", error));
    }
    transaction
        .commit()
        .map_err(|e| format!("Database save error: {}", e))
}

/// Drops only the indexes lookups never use. The term/reading indexes stay:
/// without them every Shift-scan during an import scanned millions of rows
/// (4 s instead of 7 ms on wty-en-en), so lookups looked broken until the
/// import finished. Keeping them costs about 18% more import time.
fn drop_import_indexes(db: &rusqlite::Connection) -> Result<(), String> {
    let transaction = begin_import_transaction(db)?;
    transaction
        .execute_batch(
            "DROP INDEX IF EXISTS idx_freq_reading;
         DROP INDEX IF EXISTS idx_pitch_reading;
         DROP INDEX IF EXISTS idx_pron_reading;",
        )
        .map_err(|e| format!("Failed to prepare dictionary indexes: {}", e))?;
    transaction
        .commit()
        .map_err(|e| format!("Failed to save dictionary index changes: {}", e))
}

fn rebuild_import_indexes(db: &rusqlite::Connection) -> Result<(), String> {
    let transaction = begin_import_transaction(db)?;
    transaction
        .execute_batch(
            "CREATE INDEX IF NOT EXISTS idx_term ON entries(term);
         CREATE INDEX IF NOT EXISTS idx_reading ON entries(reading);
         CREATE INDEX IF NOT EXISTS idx_freq_term ON frequencies(term);
         CREATE INDEX IF NOT EXISTS idx_freq_reading ON frequencies(reading);
         CREATE INDEX IF NOT EXISTS idx_pitch_term ON pitches(term);
         CREATE INDEX IF NOT EXISTS idx_pitch_reading ON pitches(reading);
         CREATE INDEX IF NOT EXISTS idx_pron_term ON pronunciations(term);
         CREATE INDEX IF NOT EXISTS idx_pron_reading ON pronunciations(reading);",
        )
        .map_err(|e| format!("Failed to build dictionary indexes: {}", e))?;
    transaction
        .commit()
        .map_err(|e| format!("Failed to save dictionary indexes: {}", e))?;
    db.execute_batch("PRAGMA synchronous = NORMAL;")
        .map_err(|e| format!("Failed to finalize dictionary database: {}", e))
}

// Copy on SQLite's side: even a multi-gigabyte desktop DB never enters the WebView
// or a Rust Vec. One transaction preserves installed dictionaries on any failure.
fn import_database(db: &mut rusqlite::Connection, path: &str) -> Result<usize, String> {
    if db.path().is_some_and(|current| std::fs::canonicalize(current).ok() == std::fs::canonicalize(path).ok()) {
        return Err("This is already the active dictionary database.".into());
    }
    let source = rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| e.to_string())?;
    let check: String = source.query_row("PRAGMA quick_check", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if check != "ok" { return Err(format!("Dictionary database is damaged: {check}")); }
    if !crate::core::database::table_exists(&source, "entries")? { return Err("Select a Setsuna dictionary.db exported from PC.".into()); }
    drop(source);
    db.execute("ATTACH DATABASE ?1 AS incoming_dictionary", [path]).map_err(|e| e.to_string())?;
    let result = (|| {
        let tx = db.transaction().map_err(|e| e.to_string())?;
        let mut added = 0;
        let tables = [
            ("entries", "term,reading,definition,dict_name,tags,lookup_rules,score", "dict_name"),
            ("frequencies", "term,reading,value,display_value,dict_name", "dict_name"),
            ("pitches", "term,reading,position,dict_name", "dict_name"),
            ("pronunciations", "term,reading,ipa,tags,dict_name", "dict_name"),
            ("dictionary_meta", "title,revision,format,index_url,download_url,is_updatable,imported_at_ms", "title"),
        ];
        tx.execute_batch("CREATE TEMP TABLE setsuna_incoming_names(name TEXT PRIMARY KEY);").map_err(|e| e.to_string())?;
        // Replacing a dictionary also removes metadata that disappeared in its new
        // version, while unrelated dictionaries in the destination remain installed.
        for (table, _, key) in tables {
            let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM incoming_dictionary.sqlite_master WHERE type='table' AND name=?1)", [table], |row| row.get(0)).map_err(|e| e.to_string())?;
            if exists {
                tx.execute(&format!("INSERT OR IGNORE INTO setsuna_incoming_names SELECT DISTINCT {key} FROM incoming_dictionary.{table} WHERE {key} IS NOT NULL"), []).map_err(|e| e.to_string())?;
            }
        }
        for (table, _, key) in tables {
            tx.execute(&format!("DELETE FROM {table} WHERE {key} IN (SELECT name FROM setsuna_incoming_names)"), []).map_err(|e| e.to_string())?;
        }
        for (table, columns, key) in tables {
            let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM incoming_dictionary.sqlite_master WHERE type='table' AND name=?1)", [table], |row| row.get(0)).map_err(|e| e.to_string())?;
            if !exists {
                if table == "entries" { return Err("This database needs migration in Setsuna on PC first.".into()); }
                continue;
            }
            let mut stmt = tx.prepare(&format!("PRAGMA incoming_dictionary.table_info({table})")).map_err(|e| e.to_string())?;
            let available = stmt.query_map([], |r| r.get::<_, String>(1)).map_err(|e| e.to_string())?.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
            drop(stmt);
            if !available.iter().any(|c| c == key) { return Err(format!("Invalid dictionary database: {table}.{key} is missing")); }
            let columns = columns.split(',').filter(|c| available.iter().any(|a| a == c)).collect::<Vec<_>>().join(",");
            added += tx.execute(&format!("INSERT INTO {table} ({columns}) SELECT {columns} FROM incoming_dictionary.{table}"), []).map_err(|e| e.to_string())?;
        }
        tx.execute_batch("DROP TABLE setsuna_incoming_names;").map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(added)
    })();
    let detached = db.execute_batch("DETACH DATABASE incoming_dictionary").map_err(|e| e.to_string());
    match result { Ok(count) => detached.map(|_| count), Err(error) => Err(error) }
}

/// Removes superseded revisions of auto-updatable dictionaries.
///
/// Yomitan dictionaries commonly put the revision date in `title`.  The
/// source URL is the stable identity, so retaining every title creates a new
/// dictionary on every update and makes the settings list grow indefinitely.
pub fn cleanup_stale_dictionary_revisions(db: &mut rusqlite::Connection) -> Result<usize, String> {
    let mut stmt = db
        .prepare(
            "SELECT title, imported_at_ms,
                    CASE WHEN download_url != '' THEN download_url ELSE index_url END AS source_key
             FROM dictionary_meta
             WHERE is_updatable = 1
               AND (download_url != '' OR index_url != '')
             ORDER BY source_key, imported_at_ms DESC, title DESC",
        )
        .map_err(|e| format!("Failed to inspect dictionary revisions: {e}"))?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1).unwrap_or_default(),
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|e| format!("Failed to read dictionary revisions: {e}"))?;

    let mut latest_by_source = std::collections::HashSet::new();
    let mut stale_titles = Vec::new();
    for row in rows {
        let (title, _imported_at, source_key) =
            row.map_err(|e| format!("Failed to read dictionary revision: {e}"))?;
        if !latest_by_source.insert(source_key) {
            stale_titles.push(title);
        }
    }
    drop(stmt);

    if stale_titles.is_empty() {
        return Ok(0);
    }

    let tx = db
        .transaction()
        .map_err(|e| format!("Failed to start dictionary cleanup: {e}"))?;
    for title in &stale_titles {
        for table in ["entries", "frequencies", "pitches", "pronunciations"] {
            tx.execute(
                &format!("DELETE FROM {table} WHERE dict_name = ?1"),
                params![title],
            )
            .map_err(|e| format!("Failed to remove stale dictionary data: {e}"))?;
        }
        tx.execute(
            "DELETE FROM dictionary_meta WHERE title = ?1",
            params![title],
        )
        .map_err(|e| format!("Failed to remove stale dictionary metadata: {e}"))?;
    }
    tx.commit()
        .map_err(|e| format!("Failed to save dictionary cleanup: {e}"))?;
    Ok(stale_titles.len())
}

fn emit_progress(
    app: &tauri::AppHandle,
    dict_name: &str,
    total_dicts: usize,
    current_file: usize,
    total_files: usize,
    words_added: usize,
    status: &str,
) {
    let (dict_index, dict_count) = IMPORT_BATCH_POSITION
        .with(|position| *position.borrow())
        .unwrap_or((1, total_dicts.max(1)));
    let percent = IMPORT_PERCENT.with(|cell| cell.get());
    app.emit(
        "import_progress",
        ImportProgress {
            dict_name: dict_name.to_string(),
            total_dicts: dict_count,
            current_file,
            total_files,
            words_added,
            status: status.to_string(),
            dict_index,
            dict_count,
            percent,
        },
    )
    .ok();
}

/// Counts the decompressed bytes read from an archive entry, for progress.
struct CountingReader<R> {
    inner: R,
    count: std::rc::Rc<std::cell::Cell<u64>>,
}

impl<R: Read> Read for CountingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.count.set(self.count.get() + n as u64);
        Ok(n)
    }
}

fn stream_json_array<R, F>(reader: R, on_value: F) -> Result<usize, String>
where
    R: Read,
    F: FnMut(Value) -> Result<(), String>,
{
    stream_json_array_of::<Value, R, F>(reader, on_value)
}

/// Streams the elements of a top-level JSON array as `T`.
fn stream_json_array_of<T, R, F>(reader: R, mut on_value: F) -> Result<usize, String>
where
    T: serde::de::DeserializeOwned,
    R: Read,
    F: FnMut(T) -> Result<(), String>,
{
    struct ArraySeed<'a, T, F> {
        on_value: &'a mut F,
        _element: std::marker::PhantomData<T>,
    }

    impl<'de, 'a, T, F> serde::de::DeserializeSeed<'de> for ArraySeed<'a, T, F>
    where
        T: serde::de::DeserializeOwned,
        F: FnMut(T) -> Result<(), String>,
    {
        type Value = usize;

        fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
        where
            D: serde::Deserializer<'de>,
        {
            struct ArrayVisitor<'a, T, F> {
                on_value: &'a mut F,
                _element: std::marker::PhantomData<T>,
            }

            impl<'de, 'a, T, F> serde::de::Visitor<'de> for ArrayVisitor<'a, T, F>
            where
                T: serde::de::DeserializeOwned,
                F: FnMut(T) -> Result<(), String>,
            {
                type Value = usize;

                fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    formatter.write_str("a top-level JSON array")
                }

                fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
                where
                    A: serde::de::SeqAccess<'de>,
                {
                    let mut count = 0usize;
                    while let Some(value) = seq.next_element::<T>()? {
                        (self.on_value)(value).map_err(serde::de::Error::custom)?;
                        count += 1;
                    }
                    Ok(count)
                }
            }

            deserializer.deserialize_seq(ArrayVisitor {
                on_value: self.on_value,
                _element: std::marker::PhantomData,
            })
        }
    }

    let mut deserializer = serde_json::Deserializer::from_reader(std::io::BufReader::with_capacity(1 << 20, reader));
    let count = ArraySeed {
        on_value: &mut on_value,
        _element: std::marker::PhantomData,
    }
    .deserialize(&mut deserializer)
    .map_err(|e| format!("Failed to stream JSON array: {}", e))?;
    Ok(count)
}

enum StreamedJsonItem {
    Entry(Value),
    MapEntry(String, Value),
}

fn stream_json_dictionary<R, F>(reader: R, mut on_item: F) -> Result<usize, String>
where
    R: Read,
    F: FnMut(StreamedJsonItem) -> Result<(), String>,
{
    struct EntriesSeed<'a, F> {
        on_item: &'a mut F,
    }

    impl<'de, 'a, F> DeserializeSeed<'de> for EntriesSeed<'a, F>
    where
        F: FnMut(StreamedJsonItem) -> Result<(), String>,
    {
        type Value = usize;

        fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
        where
            D: serde::Deserializer<'de>,
        {
            struct EntriesVisitor<'a, F> {
                on_item: &'a mut F,
            }

            impl<'de, 'a, F> serde::de::Visitor<'de> for EntriesVisitor<'a, F>
            where
                F: FnMut(StreamedJsonItem) -> Result<(), String>,
            {
                type Value = usize;

                fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    formatter.write_str("an entries array")
                }

                fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
                where
                    A: serde::de::SeqAccess<'de>,
                {
                    let mut count = 0usize;
                    while let Some(value) = seq.next_element::<Value>()? {
                        (self.on_item)(StreamedJsonItem::Entry(value))
                            .map_err(serde::de::Error::custom)?;
                        count += 1;
                    }
                    Ok(count)
                }
            }

            deserializer.deserialize_seq(EntriesVisitor {
                on_item: self.on_item,
            })
        }
    }

    struct DictionarySeed<'a, F> {
        on_item: &'a mut F,
    }

    impl<'de, 'a, F> DeserializeSeed<'de> for DictionarySeed<'a, F>
    where
        F: FnMut(StreamedJsonItem) -> Result<(), String>,
    {
        type Value = usize;

        fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
        where
            D: serde::Deserializer<'de>,
        {
            struct DictionaryVisitor<'a, F> {
                on_item: &'a mut F,
            }

            impl<'de, 'a, F> serde::de::Visitor<'de> for DictionaryVisitor<'a, F>
            where
                F: FnMut(StreamedJsonItem) -> Result<(), String>,
            {
                type Value = usize;

                fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    formatter.write_str("a dictionary array or object")
                }

                fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
                where
                    A: serde::de::SeqAccess<'de>,
                {
                    let mut count = 0usize;
                    while let Some(value) = seq.next_element::<Value>()? {
                        (self.on_item)(StreamedJsonItem::Entry(value))
                            .map_err(serde::de::Error::custom)?;
                        count += 1;
                    }
                    Ok(count)
                }

                fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
                where
                    A: serde::de::MapAccess<'de>,
                {
                    let mut count = 0usize;
                    while let Some(key) = map.next_key::<String>()? {
                        if key == "entries" {
                            count += map.next_value_seed(EntriesSeed {
                                on_item: self.on_item,
                            })?;
                        } else {
                            let value = map.next_value::<Value>()?;
                            (self.on_item)(StreamedJsonItem::MapEntry(key, value))
                                .map_err(serde::de::Error::custom)?;
                            count += 1;
                        }
                    }
                    Ok(count)
                }
            }

            deserializer.deserialize_any(DictionaryVisitor {
                on_item: self.on_item,
            })
        }
    }

    let mut deserializer = serde_json::Deserializer::from_reader(reader);
    let count = DictionarySeed {
        on_item: &mut on_item,
    }
    .deserialize(&mut deserializer)
    .map_err(|e| format!("Failed to stream JSON dictionary: {}", e))?;
    deserializer
        .end()
        .map_err(|e| format!("Invalid data after JSON dictionary: {}", e))?;
    Ok(count)
}

fn import_yomitan_zip(
    app: &tauri::AppHandle,
    db: &mut rusqlite::Connection,
    path: &str,
) -> Result<usize, String> {
    let file = File::open(path).map_err(|e| format!("Failed to open dictionary file: {}", e))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("Failed to read ZIP: {}", e))?;
    let metadata = read_zip_dictionary_metadata(&mut archive, path)?;
    let dict_name = metadata.title.clone();
    let total_files = archive.len();
    emit_progress(
        app,
        &dict_name,
        1,
        0,
        total_files,
        0,
        "Waiting for dictionary database...",
    );
    let tx = begin_import_transaction(db)?;
    emit_progress(
        app,
        &dict_name,
        1,
        0,
        total_files,
        0,
        "Removing previous version...",
    );
    let mut words_added = 0usize;
    let is_bank = |name: &str| {
        !name.contains("__MACOSX")
            && name.ends_with(".json")
            && (name.contains("term_bank_") || name.contains("kanji_bank_") || name.contains("term_meta_bank_"))
    };
    let total_bytes: u64 = (0..total_files)
        .filter_map(|i| archive.by_index_raw(i).ok().filter(|f| is_bank(f.name())).map(|f| f.size()))
        .sum::<u64>()
        .max(1);
    let done_bytes = std::rc::Rc::new(std::cell::Cell::new(0u64));

    // A revision may have a different title (for example `JMdict [2026-07-31]`)
    // while keeping the same update source. Remove the previous revision inside
    // this transaction before importing the replacement.
    remove_stale_dictionary_revisions(&tx, &metadata)?;

    // Re-imports and updates replace the prior revision atomically.
    delete_dictionary_data_rows(&tx, &dict_name)?;

    for i in 0..total_files {
        emit_progress(
            app,
            &dict_name,
            1,
            i + 1,
            total_files,
            words_added,
            "Reading dictionary archive...",
        );

        let file = match archive.by_index(i) {
            Ok(file) => file,
            Err(_) => continue,
        };
        let file_name = file.name().to_string();
        if !is_bank(&file_name) {
            continue;
        }

        let reader = CountingReader { inner: file, count: done_bytes.clone() };
        let mut last_emit = Instant::now();
        let mut report = |words_added: usize| {
            if words_added % 2048 == 0 && last_emit.elapsed() >= Duration::from_millis(250) {
                last_emit = Instant::now();
                let percent = (done_bytes.get() as f64 / total_bytes as f64 * 100.0).min(99.0);
                IMPORT_PERCENT.with(|cell| cell.set(Some(percent)));
                emit_progress(app, &dict_name, 1, i + 1, total_files, words_added, "Reading dictionary archive...");
            }
        };
        let imported = if file_name.contains("term_bank_") {
            stream_json_array_of::<Vec<Box<serde_json::value::RawValue>>, _, _>(reader, |row| {
                import_yomitan_term_raw(&tx, &row, &dict_name, &mut words_added);
                report(words_added);
                Ok(())
            })
        } else {
            stream_json_array(reader, |entry| {
                let Some(data_arr) = entry.as_array() else {
                    return Ok(());
                };
                import_yomitan_bank_entry(&tx, &file_name, data_arr, &dict_name, &mut words_added);
                report(words_added);
                Ok(())
            })
        };
        if let Err(error) = imported {
            return Err(format!("Failed to import {}: {}", file_name, error));
        }
    }

    emit_progress(
        app,
        &dict_name,
        1,
        total_files,
        total_files,
        words_added,
        "Saving dictionary...",
    );
    upsert_dictionary_meta(&tx, &metadata)?;
    commit_import_transaction(tx)?;
    Ok(words_added)
}

fn delete_dictionary_data_rows(tx: &Transaction<'_>, dict_name: &str) -> Result<(), String> {
    for table in ["entries", "frequencies", "pitches", "pronunciations"] {
        tx.execute(
            &format!("DELETE FROM {table} WHERE dict_name = ?1"),
            params![dict_name],
        )
        .map_err(|e| format!("Failed to replace existing dictionary: {e}"))?;
    }
    Ok(())
}

fn remove_stale_dictionary_revisions(
    tx: &Transaction<'_>,
    metadata: &YomitanDictionaryMetadata,
) -> Result<(), String> {
    let source_key = if !metadata.download_url.trim().is_empty() {
        metadata.download_url.trim()
    } else {
        metadata.index_url.trim()
    };
    if source_key.is_empty() {
        return Ok(());
    }
    let mut stale_stmt = tx
        .prepare(
            "SELECT title FROM dictionary_meta
             WHERE title != ?1 AND is_updatable = 1
               AND (download_url = ?2 OR (download_url = '' AND index_url = ?2))",
        )
        .map_err(|e| format!("Failed to inspect previous dictionary revision: {e}"))?;
    let stale_titles = stale_stmt
        .query_map(params![&metadata.title, source_key], |row| {
            row.get::<_, String>(0)
        })
        .map_err(|e| format!("Failed to read previous dictionary revision: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("Failed to collect previous dictionary revision: {e}"))?;
    drop(stale_stmt);
    for stale_title in stale_titles {
        delete_dictionary_data_rows(tx, &stale_title)?;
        tx.execute(
            "DELETE FROM dictionary_meta WHERE title = ?1",
            params![&stale_title],
        )
        .map_err(|e| format!("Failed to replace previous dictionary metadata: {e}"))?;
    }
    Ok(())
}

fn upsert_dictionary_meta(
    tx: &Transaction<'_>,
    metadata: &YomitanDictionaryMetadata,
) -> Result<(), String> {
    tx.execute(
        "INSERT INTO dictionary_meta (title, revision, format, index_url, download_url, is_updatable, imported_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(title) DO UPDATE SET revision = excluded.revision, format = excluded.format,
         index_url = excluded.index_url, download_url = excluded.download_url,
         is_updatable = excluded.is_updatable, imported_at_ms = excluded.imported_at_ms",
        params![
            &metadata.title,
            &metadata.revision,
            metadata.format,
            &metadata.index_url,
            &metadata.download_url,
            if metadata.is_updatable { 1 } else { 0 },
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64,
        ],
    )
    .map_err(|e| format!("Failed to save dictionary metadata: {e}"))?;
    Ok(())
}

fn read_json_prefix(path: &str, max_bytes: usize) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("Failed to open JSON dictionary: {e}"))?;
    let mut buf = vec![0u8; max_bytes];
    let n = file
        .read(&mut buf)
        .map_err(|e| format!("Failed to read JSON dictionary: {e}"))?;
    buf.truncate(n);
    Ok(String::from_utf8_lossy(&buf)
        .trim_start_matches('\u{feff}')
        .to_string())
}

fn is_yomitan_dexie_prefix(prefix: &str) -> bool {
    let trimmed = prefix.trim_start();
    if !trimmed.starts_with('{') {
        return false;
    }
    let Some(idx) = trimmed.find("\"formatName\"") else {
        return false;
    };
    let rest = trimmed[idx + "\"formatName\"".len()..].trim_start();
    let Some(rest) = rest.strip_prefix(':') else {
        return false;
    };
    rest.trim_start().starts_with("\"dexie\"")
}

fn looks_like_yomitan_dexie_json(path: &str) -> Result<bool, String> {
    Ok(is_yomitan_dexie_prefix(&read_json_prefix(path, 4096)?))
}

fn looks_like_yomitan_settings_json(path: &str) -> Result<bool, String> {
    let prefix = read_json_prefix(path, 4096)?;
    let trimmed = prefix.trim_start();
    Ok(trimmed.starts_with('{')
        && trimmed.contains("\"profileCurrent\"")
        && trimmed.contains("\"profiles\""))
}

fn unwrap_dexie_value(row: &Value) -> &Value {
    match row.get("$") {
        Some(Value::Array(arr)) if arr.len() >= 2 => &arr[1],
        _ => row,
    }
}

#[derive(serde::Deserialize)]
struct DexieTermInner {
    #[serde(default)]
    expression: Option<String>,
    #[serde(default)]
    reading: Option<String>,
    #[serde(default, rename = "definitionTags")]
    definition_tags: Option<String>,
    #[serde(default, rename = "termTags")]
    term_tags: Option<String>,
    #[serde(default)]
    rules: Option<String>,
    #[serde(default)]
    score: Option<f64>,
    #[serde(default)]
    glossary: Option<Box<serde_json::value::RawValue>>,
    #[serde(default)]
    dictionary: Option<String>,
}

#[derive(serde::Deserialize)]
struct DexieTermRow {
    #[serde(default, rename = "$")]
    wrapped: Option<(serde::de::IgnoredAny, DexieTermInner)>,
    #[serde(default)]
    expression: Option<String>,
    #[serde(default)]
    reading: Option<String>,
    #[serde(default, rename = "definitionTags")]
    definition_tags: Option<String>,
    #[serde(default, rename = "termTags")]
    term_tags: Option<String>,
    #[serde(default)]
    rules: Option<String>,
    #[serde(default)]
    score: Option<f64>,
    #[serde(default)]
    glossary: Option<Box<serde_json::value::RawValue>>,
    #[serde(default)]
    dictionary: Option<String>,
}

impl DexieTermRow {
    fn into_inner(self) -> DexieTermInner {
        if let Some((_, inner)) = self.wrapped {
            inner
        } else {
            DexieTermInner {
                expression: self.expression,
                reading: self.reading,
                definition_tags: self.definition_tags,
                term_tags: self.term_tags,
                rules: self.rules,
                score: self.score,
                glossary: self.glossary,
                dictionary: self.dictionary,
            }
        }
    }
}

fn import_yomitan_dexie_json(
    app: &tauri::AppHandle,
    db: &mut rusqlite::Connection,
    path: &str,
) -> Result<usize, String> {
    let fallback_name = Path::new(path)
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Yomitan JSON".to_string());
    let file_size = std::fs::metadata(path)
        .map_err(|e| format!("Failed to read Yomitan JSON: {e}"))?
        .len()
        .max(1);
    let file = File::open(path).map_err(|e| format!("Failed to open Yomitan JSON: {e}"))?;
    emit_progress(
        app,
        &fallback_name,
        1,
        0,
        1,
        0,
        "Waiting for dictionary database...",
    );

    let done_bytes = std::rc::Rc::new(std::cell::Cell::new(0u64));
    let reader = CountingReader {
        inner: file,
        count: done_bytes.clone(),
    };
    let result = import_yomitan_dexie_reader(
        db,
        reader,
        &fallback_name,
        |dict_label, total_dicts, current_table, total_tables, words_added, status| {
            let percent = if status == "Saving dictionary..." {
                99.0
            } else {
                (done_bytes.get() as f64 / file_size as f64 * 100.0).min(99.0)
            };
            IMPORT_PERCENT.with(|cell| cell.set(Some(percent)));
            emit_progress(
                app,
                dict_label,
                total_dicts,
                current_table,
                total_tables,
                words_added,
                status,
            );
        },
    )?;
    Ok(result)
}

/// Streams a Yomitan IndexedDB (Dexie) export JSON directly into SQLite with
/// constant memory usage: large `media`/`tagMeta` tables are skipped via
/// `IgnoredAny` and term `glossary` blobs stay unparsed (`RawValue`).
fn import_yomitan_dexie_reader<R, F>(
    db: &mut rusqlite::Connection,
    reader: R,
    fallback_label: &str,
    mut on_progress: F,
) -> Result<usize, String>
where
    R: Read,
    F: FnMut(&str, usize, usize, usize, usize, &str),
{
    let mut buffered = BufReader::with_capacity(1 << 20, reader);
    if buffered
        .fill_buf()
        .map_err(|e| format!("Failed to read Yomitan JSON: {e}"))?
        .starts_with(&[0xEF, 0xBB, 0xBF])
    {
        buffered.consume(3);
    }

    let tx = begin_import_transaction(db)?;

    struct DexieImportState<'tx, 'db, F> {
        tx: &'tx Transaction<'db>,
        cleared_dicts: std::collections::HashSet<String>,
        dict_titles: Vec<String>,
        total_tables: usize,
        current_table: usize,
        words_added: usize,
        items_seen: usize,
        last_dict_label: String,
        last_emit: Instant,
        on_progress: F,
    }

    impl<'tx, 'db, F> DexieImportState<'tx, 'db, F>
    where
        F: FnMut(&str, usize, usize, usize, usize, &str),
    {
        fn ensure_dict_cleared(&mut self, dict_name: &str) -> Result<(), String> {
            if self.cleared_dicts.insert(dict_name.to_string()) {
                delete_dictionary_data_rows(self.tx, dict_name)?;
            }
            Ok(())
        }

        fn maybe_report(&mut self, dict_label: &str, step_mask: usize, force: bool) {
            if !dict_label.is_empty() && self.last_dict_label != dict_label {
                self.last_dict_label.clear();
                self.last_dict_label.push_str(dict_label);
            }
            if force
                || (self.items_seen % step_mask == 0
                    && self.last_emit.elapsed() >= Duration::from_millis(250))
            {
                self.last_emit = Instant::now();
                (self.on_progress)(
                    &self.last_dict_label,
                    self.dict_titles.len().max(1),
                    self.current_table,
                    self.total_tables.max(self.current_table).max(1),
                    self.words_added,
                    "Streaming Yomitan JSON...",
                );
            }
        }
    }

    struct DexieRowsSeed<'a, 'tx, 'db, F> {
        table_name: &'a str,
        state: &'a mut DexieImportState<'tx, 'db, F>,
    }

    impl<'de, 'a, 'tx, 'db, F> DeserializeSeed<'de> for DexieRowsSeed<'a, 'tx, 'db, F>
    where
        F: FnMut(&str, usize, usize, usize, usize, &str),
    {
        type Value = ();

        fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
        where
            D: serde::Deserializer<'de>,
        {
            struct RowsVisitor<'a, 'tx, 'db, F> {
                table_name: &'a str,
                state: &'a mut DexieImportState<'tx, 'db, F>,
            }

            impl<'de, 'a, 'tx, 'db, F> serde::de::Visitor<'de> for RowsVisitor<'a, 'tx, 'db, F>
            where
                F: FnMut(&str, usize, usize, usize, usize, &str),
            {
                type Value = ();

                fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    formatter.write_str("a Dexie table rows array")
                }

                fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
                where
                    A: serde::de::SeqAccess<'de>,
                {
                    match self.table_name {
                        "dictionaries" => {
                            while let Some(row) = seq.next_element::<Value>()? {
                                let item = unwrap_dexie_value(&row);
                                let Some(title) = item
                                    .get("title")
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|value| !value.is_empty())
                                else {
                                    continue;
                                };
                                let revision = item
                                    .get("revision")
                                    .map(|value| {
                                        value
                                            .as_str()
                                            .map(str::to_string)
                                            .or_else(|| value.as_i64().map(|n| n.to_string()))
                                            .unwrap_or_default()
                                    })
                                    .unwrap_or_default();
                                let metadata = YomitanDictionaryMetadata {
                                    title: title.to_string(),
                                    revision,
                                    format: item
                                        .get("format")
                                        .or_else(|| item.get("version"))
                                        .and_then(Value::as_i64)
                                        .unwrap_or(0),
                                    index_url: item
                                        .get("indexUrl")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string(),
                                    download_url: item
                                        .get("downloadUrl")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string(),
                                    is_updatable: item
                                        .get("isUpdatable")
                                        .and_then(Value::as_bool)
                                        .unwrap_or(false),
                                };
                                remove_stale_dictionary_revisions(self.state.tx, &metadata)
                                    .map_err(serde::de::Error::custom)?;
                                self.state
                                    .ensure_dict_cleared(&metadata.title)
                                    .map_err(serde::de::Error::custom)?;
                                upsert_dictionary_meta(self.state.tx, &metadata)
                                    .map_err(serde::de::Error::custom)?;
                                self.state.dict_titles.push(metadata.title);
                            }
                        }
                        "terms" => {
                            while let Some(row) = seq.next_element::<DexieTermRow>()? {
                                self.state.items_seen += 1;
                                let inner = row.into_inner();
                                let dict_name =
                                    inner.dictionary.as_deref().unwrap_or("").trim();
                                if dict_name.is_empty() {
                                    continue;
                                }
                                self.state
                                    .ensure_dict_cleared(dict_name)
                                    .map_err(serde::de::Error::custom)?;
                                let term = inner.expression.as_deref().unwrap_or("");
                                if !term.trim().is_empty() {
                                    let reading = inner.reading.as_deref().unwrap_or("");
                                    let def_tags =
                                        inner.definition_tags.as_deref().unwrap_or("");
                                    let term_tags = inner.term_tags.as_deref().unwrap_or("");
                                    let tags = if def_tags.is_empty() {
                                        term_tags.trim().to_string()
                                    } else if term_tags.is_empty() {
                                        def_tags.trim().to_string()
                                    } else {
                                        format!("{def_tags} {term_tags}").trim().to_string()
                                    };
                                    let rules = inner.rules.as_deref();
                                    let score = inner.score.map(|v| v as i64).unwrap_or(0);
                                    let definition = inner
                                        .glossary
                                        .as_deref()
                                        .map(|raw| raw.get())
                                        .unwrap_or("[]");
                                    let result = self.state.tx
                                        .prepare_cached("INSERT INTO entries (term, reading, definition, dict_name, tags, lookup_rules, score) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
                                        .and_then(|mut statement| {
                                            statement.execute(params![
                                                term, reading, definition, dict_name, tags, rules, score
                                            ])
                                        });
                                    if let Err(error) = result {
                                        remember_import_database_error(error.to_string());
                                        return Err(serde::de::Error::custom(format!(
                                            "Database write error: {error}"
                                        )));
                                    }
                                    self.state.words_added += 1;
                                }
                                self.state.maybe_report(dict_name, 2048, false);
                            }
                        }
                        "kanji" => {
                            while let Some(row) = seq.next_element::<Value>()? {
                                self.state.items_seen += 1;
                                let item = unwrap_dexie_value(&row);
                                let dict_name = item
                                    .get("dictionary")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .trim();
                                if dict_name.is_empty() {
                                    continue;
                                }
                                self.state
                                    .ensure_dict_cleared(dict_name)
                                    .map_err(serde::de::Error::custom)?;
                                let term =
                                    item.get("character").and_then(Value::as_str).unwrap_or("");
                                if !term.trim().is_empty() {
                                    let onyomi =
                                        item.get("onyomi").and_then(Value::as_str).unwrap_or("");
                                    let kunyomi =
                                        item.get("kunyomi").and_then(Value::as_str).unwrap_or("");
                                    let tags =
                                        item.get("tags").and_then(Value::as_str).unwrap_or("");
                                    let definition = item
                                        .get("meanings")
                                        .or_else(|| item.get("glossary"))
                                        .map(|value| value.to_string())
                                        .unwrap_or_else(|| "[]".to_string());
                                    let reading = format!("{onyomi} {kunyomi}").trim().to_string();
                                    insert_entry(
                                        self.state.tx,
                                        term,
                                        &reading,
                                        &definition,
                                        dict_name,
                                        tags,
                                    );
                                    self.state.words_added += 1;
                                }
                                self.state.maybe_report(dict_name, 1024, false);
                            }
                        }
                        "termMeta" | "kanjiMeta" => {
                            while let Some(row) = seq.next_element::<Value>()? {
                                self.state.items_seen += 1;
                                let item = unwrap_dexie_value(&row);
                                let dict_name = item
                                    .get("dictionary")
                                    .and_then(Value::as_str)
                                    .unwrap_or("")
                                    .trim();
                                if dict_name.is_empty() {
                                    continue;
                                }
                                self.state
                                    .ensure_dict_cleared(dict_name)
                                    .map_err(serde::de::Error::custom)?;
                                let term = item
                                    .get("expression")
                                    .or_else(|| item.get("character"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                let mode = item.get("mode").and_then(Value::as_str).unwrap_or("");
                                let data_obj = item.get("data");
                                match mode {
                                    "freq" => insert_frequency_from_value(
                                        self.state.tx,
                                        term,
                                        data_obj,
                                        dict_name,
                                        &mut self.state.words_added,
                                    ),
                                    "pitch" => insert_pitch_from_value(
                                        self.state.tx,
                                        term,
                                        data_obj,
                                        dict_name,
                                        &mut self.state.words_added,
                                    ),
                                    "ipa" => insert_pronunciation_from_value(
                                        self.state.tx,
                                        term,
                                        data_obj,
                                        dict_name,
                                        &mut self.state.words_added,
                                    ),
                                    _ => {}
                                }
                                self.state.maybe_report(dict_name, 2048, false);
                            }
                        }
                        _ => {
                            // `media`, `tagMeta`, etc.: stream past without allocating.
                            while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {
                                self.state.items_seen += 1;
                                self.state.maybe_report("", 32, false);
                            }
                        }
                    }
                    Ok(())
                }
            }

            deserializer.deserialize_seq(RowsVisitor {
                table_name: self.table_name,
                state: self.state,
            })
        }
    }

    struct DexieTableSeed<'a, 'tx, 'db, F> {
        state: &'a mut DexieImportState<'tx, 'db, F>,
    }

    impl<'de, 'a, 'tx, 'db, F> DeserializeSeed<'de> for DexieTableSeed<'a, 'tx, 'db, F>
    where
        F: FnMut(&str, usize, usize, usize, usize, &str),
    {
        type Value = ();

        fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
        where
            D: serde::Deserializer<'de>,
        {
            struct TableVisitor<'a, 'tx, 'db, F> {
                state: &'a mut DexieImportState<'tx, 'db, F>,
            }

            impl<'de, 'a, 'tx, 'db, F> serde::de::Visitor<'de> for TableVisitor<'a, 'tx, 'db, F>
            where
                F: FnMut(&str, usize, usize, usize, usize, &str),
            {
                type Value = ();

                fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    formatter.write_str("a Dexie table object")
                }

                fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
                where
                    A: serde::de::MapAccess<'de>,
                {
                    let mut table_name: Option<String> = None;
                    while let Some(key) = map.next_key::<String>()? {
                        match key.as_str() {
                            "tableName" => {
                                table_name = Some(map.next_value::<String>()?);
                            }
                            "rows" => {
                                let Some(name) = table_name.as_deref() else {
                                    return Err(serde::de::Error::custom(
                                        "Invalid Yomitan (Dexie) export: rows appeared before tableName",
                                    ));
                                };
                                self.state.current_table += 1;
                                self.state.maybe_report("", 1, true);
                                map.next_value_seed(DexieRowsSeed {
                                    table_name: name,
                                    state: self.state,
                                })?;
                            }
                            _ => {
                                map.next_value::<serde::de::IgnoredAny>()?;
                            }
                        }
                    }
                    Ok(())
                }
            }

            deserializer.deserialize_map(TableVisitor { state: self.state })
        }
    }

    struct DexieTablesSeed<'a, 'tx, 'db, F> {
        state: &'a mut DexieImportState<'tx, 'db, F>,
    }

    impl<'de, 'a, 'tx, 'db, F> DeserializeSeed<'de> for DexieTablesSeed<'a, 'tx, 'db, F>
    where
        F: FnMut(&str, usize, usize, usize, usize, &str),
    {
        type Value = ();

        fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
        where
            D: serde::Deserializer<'de>,
        {
            struct TablesVisitor<'a, 'tx, 'db, F> {
                state: &'a mut DexieImportState<'tx, 'db, F>,
            }

            impl<'de, 'a, 'tx, 'db, F> serde::de::Visitor<'de> for TablesVisitor<'a, 'tx, 'db, F>
            where
                F: FnMut(&str, usize, usize, usize, usize, &str),
            {
                type Value = ();

                fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    formatter.write_str("a Dexie tables array")
                }

                fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
                where
                    A: serde::de::SeqAccess<'de>,
                {
                    while seq
                        .next_element_seed(DexieTableSeed { state: self.state })?
                        .is_some()
                    {}
                    Ok(())
                }
            }

            deserializer.deserialize_seq(TablesVisitor { state: self.state })
        }
    }

    struct DexieDatabaseSeed<'a, 'tx, 'db, F> {
        state: &'a mut DexieImportState<'tx, 'db, F>,
    }

    impl<'de, 'a, 'tx, 'db, F> DeserializeSeed<'de> for DexieDatabaseSeed<'a, 'tx, 'db, F>
    where
        F: FnMut(&str, usize, usize, usize, usize, &str),
    {
        type Value = ();

        fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
        where
            D: serde::Deserializer<'de>,
        {
            struct DatabaseVisitor<'a, 'tx, 'db, F> {
                state: &'a mut DexieImportState<'tx, 'db, F>,
            }

            impl<'de, 'a, 'tx, 'db, F> serde::de::Visitor<'de> for DatabaseVisitor<'a, 'tx, 'db, F>
            where
                F: FnMut(&str, usize, usize, usize, usize, &str),
            {
                type Value = ();

                fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    formatter.write_str("a Dexie database object")
                }

                fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
                where
                    A: serde::de::MapAccess<'de>,
                {
                    let mut saw_data = false;
                    while let Some(key) = map.next_key::<String>()? {
                        match key.as_str() {
                            "tables" => {
                                let tables = map.next_value::<Vec<serde::de::IgnoredAny>>()?;
                                self.state.total_tables = tables.len();
                            }
                            "data" => {
                                saw_data = true;
                                map.next_value_seed(DexieTablesSeed { state: self.state })?;
                            }
                            _ => {
                                map.next_value::<serde::de::IgnoredAny>()?;
                            }
                        }
                    }
                    if !saw_data {
                        return Err(serde::de::Error::custom(
                            "Invalid Yomitan (Dexie) export: missing data tables",
                        ));
                    }
                    Ok(())
                }
            }

            deserializer.deserialize_map(DatabaseVisitor { state: self.state })
        }
    }

    struct DexieRootSeed<'a, 'tx, 'db, F> {
        state: &'a mut DexieImportState<'tx, 'db, F>,
    }

    impl<'de, 'a, 'tx, 'db, F> DeserializeSeed<'de> for DexieRootSeed<'a, 'tx, 'db, F>
    where
        F: FnMut(&str, usize, usize, usize, usize, &str),
    {
        type Value = ();

        fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
        where
            D: serde::Deserializer<'de>,
        {
            struct RootVisitor<'a, 'tx, 'db, F> {
                state: &'a mut DexieImportState<'tx, 'db, F>,
            }

            impl<'de, 'a, 'tx, 'db, F> serde::de::Visitor<'de> for RootVisitor<'a, 'tx, 'db, F>
            where
                F: FnMut(&str, usize, usize, usize, usize, &str),
            {
                type Value = ();

                fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                    formatter.write_str("a Yomitan Dexie export object")
                }

                fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
                where
                    A: serde::de::MapAccess<'de>,
                {
                    let mut saw_dexie = false;
                    let mut saw_data = false;
                    while let Some(key) = map.next_key::<String>()? {
                        match key.as_str() {
                            "formatName" => {
                                let name = map.next_value::<String>()?;
                                if name != "dexie" {
                                    return Err(serde::de::Error::custom(
                                        "File is not a Yomitan (Dexie) database export",
                                    ));
                                }
                                saw_dexie = true;
                            }
                            "data" => {
                                saw_data = true;
                                map.next_value_seed(DexieDatabaseSeed { state: self.state })?;
                            }
                            _ => {
                                map.next_value::<serde::de::IgnoredAny>()?;
                            }
                        }
                    }
                    if !saw_dexie || !saw_data {
                        return Err(serde::de::Error::custom(
                            "Invalid Yomitan (Dexie) export structure",
                        ));
                    }
                    Ok(())
                }
            }

            deserializer.deserialize_map(RootVisitor { state: self.state })
        }
    }

    let mut state = DexieImportState {
        tx: &tx,
        cleared_dicts: std::collections::HashSet::new(),
        dict_titles: Vec::new(),
        total_tables: 0,
        current_table: 0,
        words_added: 0,
        items_seen: 0,
        last_dict_label: fallback_label.to_string(),
        last_emit: Instant::now() - Duration::from_secs(1),
        on_progress: &mut on_progress,
    };

    let mut deserializer = serde_json::Deserializer::from_reader(buffered);
    DexieRootSeed { state: &mut state }
        .deserialize(&mut deserializer)
        .map_err(|e| format!("Failed to import Yomitan database JSON: {e}"))?;
    deserializer
        .end()
        .map_err(|e| format!("Invalid trailing data in Yomitan database JSON: {e}"))?;

    let words_added = state.words_added;
    let total_dicts = state.dict_titles.len().max(1);
    let total_tables = state.total_tables.max(state.current_table).max(1);
    let save_label = match state.dict_titles.as_slice() {
        [] => fallback_label.to_string(),
        [single] => single.clone(),
        [first, second] => format!("{first}, {second}"),
        [first, second, rest @ ..] => format!("{first}, {second} (+{})", rest.len()),
    };
    let had_dicts = !state.dict_titles.is_empty();
    drop(state);

    if words_added == 0 && !had_dicts {
        return Err(
            "Yomitan database export did not contain any dictionaries or entries.".to_string(),
        );
    }

    on_progress(
        &save_label,
        total_dicts,
        total_tables,
        total_tables,
        words_added,
        "Saving dictionary...",
    );
    commit_import_transaction(tx)?;
    Ok(words_added)
}

fn import_simple_json_dictionary(
    app: &tauri::AppHandle,
    db: &mut rusqlite::Connection,
    path: &str,
) -> Result<usize, String> {
    let file_name = Path::new(path)
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default();
    if is_yomitan_bank_file(&file_name) {
        return import_yomitan_bank_json_file(app, db, path, &file_name);
    }

    if looks_like_yomitan_dexie_json(path)? {
        return import_yomitan_dexie_json(app, db, path);
    }

    if looks_like_yomitan_settings_json(path)? {
        return Err("This is a Yomitan settings file (yomitan-settings.json), not a dictionary export. Select yomitan-dictionaries-*.json or dictionary .zip files.".to_string());
    }

    if looks_like_jsonl_file(path)? {
        return import_cambridge_jsonl_dictionary(app, db, path);
    }

    let file_size = std::fs::metadata(path)
        .map_err(|e| format!("Failed to read dictionary file: {}", e))?
        .len();
    if file_size >= STREAM_JSON_THRESHOLD_BYTES {
        return import_streaming_json_dictionary(app, db, path);
    }

    emit_progress(
        app,
        "JSON dictionary",
        1,
        0,
        1,
        0,
        "Reading JSON dictionary...",
    );
    let bytes = read_dictionary_bytes(path)?;
    let contents = decode_dictionary_text(&bytes);
    let json: Value = serde_json::from_str(&contents)
        .map_err(|e| format!("Failed to parse JSON dictionary: {}", e))?;
    let dict_name = json
        .get("title")
        .or_else(|| json.get("name"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| dictionary_name_from_path(path));

    let tx = begin_import_transaction(db)?;
    let mut words_added = 0usize;

    let cambridge_words = import_cambridge_map_dictionary(app, &tx, &json, &dict_name)?;
    if cambridge_words > 0 {
        words_added = cambridge_words;
    } else if import_json_entry(&tx, &json, &dict_name) {
        words_added += 1;
    } else if let Some(entries) = json
        .get("entries")
        .and_then(|v| v.as_array())
        .or_else(|| json.as_array())
    {
        for (index, entry) in entries.iter().enumerate() {
            if index % 1000 == 0 {
                emit_progress(
                    app,
                    &dict_name,
                    1,
                    index + 1,
                    entries.len(),
                    words_added,
                    "Importing JSON entries...",
                );
            }
            if import_json_entry(&tx, entry, &dict_name) {
                words_added += 1;
            }
        }
    } else if let Some(map) = json.as_object() {
        let total = map.len();
        for (index, (term, definition)) in map.iter().enumerate() {
            if matches!(term.as_str(), "title" | "name" | "metadata" | "format") {
                continue;
            }
            if index % 1000 == 0 {
                emit_progress(
                    app,
                    &dict_name,
                    1,
                    index + 1,
                    total,
                    words_added,
                    "Importing JSON entries...",
                );
            }
            let definition = definition_to_string(definition);
            if !definition.trim().is_empty() {
                insert_entry(&tx, term, "", &definition, &dict_name, "en");
                words_added += 1;
            }
        }
    }

    commit_import_transaction(tx)?;
    Ok(words_added)
}

fn import_streaming_json_dictionary(
    app: &tauri::AppHandle,
    db: &mut rusqlite::Connection,
    path: &str,
) -> Result<usize, String> {
    let dict_name = dictionary_name_from_path(path);
    emit_progress(
        app,
        &dict_name,
        1,
        0,
        0,
        0,
        "Streaming large JSON dictionary...",
    );
    let file = File::open(path).map_err(|e| format!("Failed to open JSON dictionary: {}", e))?;
    let reader = BufReader::with_capacity(1024 * 1024, file);
    let tx = begin_import_transaction(db)?;
    let mut words_added = 0usize;
    let mut items_seen = 0usize;

    stream_json_dictionary(reader, |item| {
        items_seen += 1;
        if items_seen % 5000 == 0 {
            emit_progress(
                app,
                &dict_name,
                1,
                items_seen,
                0,
                words_added,
                "Streaming large JSON dictionary...",
            );
        }

        let added = match item {
            StreamedJsonItem::Entry(entry) => {
                if entry.get("pos_items").is_some() {
                    import_cambridge_jsonl_entry(&tx, &entry, &dict_name)
                } else if entry.get("senses").is_some() || entry.get("lang_code").is_some() {
                    import_kaikki_entry(&tx, &entry, &dict_name)
                } else {
                    import_json_entry(&tx, &entry, &dict_name)
                }
            }
            StreamedJsonItem::MapEntry(term, entry) => {
                if matches!(term.as_str(), "title" | "name" | "metadata" | "format") {
                    false
                } else if import_json_entry(&tx, &entry, &dict_name) {
                    true
                } else {
                    let definition = if entry.get("def").is_some() || entry.get("example").is_some()
                    {
                        format_cambridge_map_entry(&entry)
                    } else {
                        entry
                            .get("definition")
                            .or_else(|| entry.get("definitions"))
                            .or_else(|| entry.get("meaning"))
                            .or_else(|| entry.get("meanings"))
                            .or_else(|| entry.get("gloss"))
                            .or_else(|| entry.get("glosses"))
                            .map(definition_to_string)
                            .unwrap_or_else(|| definition_to_string(&entry))
                    };
                    if term.trim().is_empty() || definition.trim().is_empty() {
                        false
                    } else if definition.len() > MAX_SINGLE_DEFINITION_BYTES {
                        return Err("Unsupported JSON dictionary structure (entry is too large). Use Yomitan ZIP, Yomitan backup JSON (yomitan-dictionaries-*.json), Kaikki JSONL, or a standard dictionary JSON.".to_string());
                    } else {
                        insert_entry(&tx, &term, "", &definition, &dict_name, "en");
                        true
                    }
                }
            }
        };
        if added {
            words_added += 1;
        }
        Ok(())
    })?;

    commit_import_transaction(tx)?;
    Ok(words_added)
}

fn is_yomitan_bank_file(file_name: &str) -> bool {
    file_name.contains("term_bank_")
        || file_name.contains("kanji_bank_")
        || file_name.contains("term_meta_bank_")
}

fn import_yomitan_bank_json_file(
    app: &tauri::AppHandle,
    db: &mut rusqlite::Connection,
    path: &str,
    file_name: &str,
) -> Result<usize, String> {
    let dict_name = dictionary_name_from_path(path);
    emit_progress(app, &dict_name, 1, 0, 1, 0, "Streaming Yomitan JSON...");
    let file = File::open(path).map_err(|e| format!("Failed to open Yomitan JSON: {}", e))?;
    let reader = BufReader::with_capacity(1024 * 1024, file);
    let tx = begin_import_transaction(db)?;
    let mut words_added = 0usize;
    let mut seen = 0usize;

    stream_json_array(reader, |entry| {
        seen += 1;
        if seen % 5000 == 0 {
            emit_progress(
                app,
                &dict_name,
                1,
                seen,
                0,
                words_added,
                "Streaming Yomitan JSON...",
            );
        }
        let Some(data_arr) = entry.as_array() else {
            return Ok(());
        };
        import_yomitan_bank_entry(&tx, file_name, data_arr, &dict_name, &mut words_added);
        Ok(())
    })?;

    commit_import_transaction(tx)?;
    Ok(words_added)
}

fn import_plain_text_dictionary(
    app: &tauri::AppHandle,
    db: &mut rusqlite::Connection,
    path: &str,
) -> Result<usize, String> {
    let dict_name = dictionary_name_from_path(path);
    emit_progress(app, &dict_name, 1, 0, 1, 0, "Reading text dictionary...");
    let bytes = read_dictionary_bytes(path)?;
    let contents = decode_dictionary_text(&bytes);
    let tx = begin_import_transaction(db)?;

    let lower = path.to_lowercase();
    let words_added = if lower.ends_with(".dsl") {
        import_dsl_lines(app, &tx, &dict_name, &contents)
    } else {
        import_delimited_lines(app, &tx, &dict_name, &contents, lower.ends_with(".tsv"))
    };

    commit_import_transaction(tx)?;
    Ok(words_added)
}

fn import_kaikki_jsonl_dictionary(
    app: &tauri::AppHandle,
    db: &mut rusqlite::Connection,
    path: &str,
) -> Result<usize, String> {
    emit_progress(
        app,
        "Kaikki / Wiktionary",
        1,
        0,
        1,
        0,
        "Opening JSONL dictionary...",
    );
    let metadata =
        std::fs::metadata(path).map_err(|e| format!("Failed to read dictionary file: {}", e))?;
    if metadata.len() > MAX_STREAM_DICTIONARY_BYTES {
        return Err(format!(
            "Dictionary file is too large for safe import ({} MB).",
            metadata.len() / 1024 / 1024
        ));
    }

    let file = File::open(path).map_err(|e| format!("Failed to open JSONL dictionary: {}", e))?;
    let lower = path.to_lowercase();
    let reader: Box<dyn BufRead> = if lower.ends_with(".gz") {
        Box::new(BufReader::new(GzDecoder::new(file)))
    } else {
        Box::new(BufReader::new(file))
    };

    let dict_name = if lower.contains("kaikki") || lower.contains("wiktionary") {
        dictionary_name_from_path(path)
    } else {
        format!("Kaikki {}", dictionary_name_from_path(path))
    };

    let tx = begin_import_transaction(db)?;
    let mut words_added = 0usize;
    let mut lines_seen = 0usize;

    for line_result in reader.lines() {
        lines_seen += 1;
        if lines_seen % 1000 == 0 {
            emit_progress(
                app,
                &dict_name,
                1,
                lines_seen,
                0,
                words_added,
                "Importing Kaikki JSONL...",
            );
        }
        let Ok(line) = line_result else {
            continue;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if import_kaikki_entry(&tx, &entry, &dict_name) {
            words_added += 1;
        }
    }

    commit_import_transaction(tx)?;
    Ok(words_added)
}

fn import_stardict_dictionary(
    app: &tauri::AppHandle,
    db: &mut rusqlite::Connection,
    path: &str,
) -> Result<usize, String> {
    emit_progress(app, "StarDict", 1, 0, 1, 0, "Opening StarDict files...");
    let base = stardict_base_path(path)?;
    let ifo_path = base.with_extension("ifo");
    let idx_path = first_existing_path(&[
        base.with_extension("idx"),
        PathBuf::from(format!("{}.idx.gz", base.to_string_lossy())),
    ])
    .ok_or_else(|| {
        "StarDict index file not found. Select the .ifo file or keep .idx near it.".to_string()
    })?;
    let dict_path = first_existing_path(&[
        base.with_extension("dict"),
        PathBuf::from(format!("{}.dict.dz", base.to_string_lossy())),
    ])
    .ok_or_else(|| {
        "StarDict data file not found. Keep .dict or .dict.dz near the .ifo/.idx file.".to_string()
    })?;

    let dict_name =
        read_stardict_name(&ifo_path).unwrap_or_else(|| dictionary_name_from_path(path));
    let idx_bytes = read_maybe_gzip_file(&idx_path)?;
    let dict_bytes = read_maybe_gzip_file(&dict_path)?;
    import_stardict_bytes(app, db, &dict_name, &idx_bytes, &dict_bytes)
}

fn import_tar_xz_dictionary(
    app: &tauri::AppHandle,
    db: &mut rusqlite::Connection,
    path: &str,
) -> Result<usize, String> {
    emit_progress(
        app,
        "Dictionary archive",
        1,
        0,
        1,
        0,
        "Opening TAR.XZ dictionary...",
    );
    let metadata =
        std::fs::metadata(path).map_err(|e| format!("Failed to read dictionary archive: {}", e))?;
    if metadata.len() > MAX_STREAM_DICTIONARY_BYTES {
        return Err(format!(
            "Dictionary archive is too large for safe import ({} MB).",
            metadata.len() / 1024 / 1024
        ));
    }

    let file = File::open(path).map_err(|e| format!("Failed to open dictionary archive: {}", e))?;
    let decoder = XzDecoder::new(file);
    let mut archive = tar::Archive::new(decoder);
    let mut files: Vec<(String, Vec<u8>)> = Vec::new();

    for entry_result in archive
        .entries()
        .map_err(|e| format!("Failed to read TAR.XZ archive: {}", e))?
    {
        let mut entry = match entry_result {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        let Ok(entry_path) = entry.path() else {
            continue;
        };
        let name = entry_path.to_string_lossy().replace('\\', "/");
        let lower = name.to_lowercase();
        let is_dictionary_file = lower.ends_with(".ifo")
            || lower.ends_with(".idx")
            || lower.ends_with(".idx.gz")
            || lower.ends_with(".dict")
            || lower.ends_with(".dict.dz")
            || lower.ends_with(".index");
        if !is_dictionary_file {
            continue;
        }
        let mut buffer = Vec::new();
        if entry.read_to_end(&mut buffer).is_ok() {
            files.push((name, buffer));
        }
    }

    if let (
        Some((ifo_name, ifo_bytes)),
        Some((idx_name, idx_bytes)),
        Some((dict_name_path, dict_bytes)),
    ) = (
        find_archive_file(&files, &[".ifo"]),
        find_archive_file(&files, &[".idx", ".idx.gz"]),
        find_archive_file(&files, &[".dict", ".dict.dz"]),
    ) {
        let dict_name = read_stardict_name_from_bytes(ifo_bytes)
            .unwrap_or_else(|| archive_dictionary_name(ifo_name, path));
        let idx_bytes = read_maybe_gzip_bytes(idx_name, idx_bytes)?;
        let dict_bytes = read_maybe_gzip_bytes(dict_name_path, dict_bytes)?;
        return import_stardict_bytes(app, db, &dict_name, &idx_bytes, &dict_bytes);
    }

    if find_archive_file(&files, &[".index"]).is_some()
        && find_archive_file(&files, &[".dict.dz"]).is_some()
    {
        let (index_name, index_bytes) = find_archive_file(&files, &[".index"]).unwrap();
        let (dict_name_path, dict_bytes) = find_archive_file(&files, &[".dict.dz"]).unwrap();
        let dict_name = archive_dictionary_name(index_name, path);
        let index_text = decode_dictionary_text(index_bytes);
        let dict_bytes = read_maybe_gzip_bytes(dict_name_path, dict_bytes)?;
        return import_dictd_bytes(app, db, &dict_name, &index_text, &dict_bytes);
    }

    Err("No supported dictionary files found inside TAR.XZ. Use a StarDict archive with .ifo, .idx/.idx.gz and .dict/.dict.dz.".to_string())
}

fn import_stardict_bytes(
    app: &tauri::AppHandle,
    db: &mut rusqlite::Connection,
    dict_name: &str,
    idx_bytes: &[u8],
    dict_bytes: &[u8],
) -> Result<usize, String> {
    let entries = parse_stardict_idx(&idx_bytes);

    let tx = begin_import_transaction(db)?;
    let total = entries.len().max(1);
    let mut words_added = 0usize;

    for (index, (term, offset, size)) in entries.into_iter().enumerate() {
        if index % 1000 == 0 {
            emit_progress(
                app,
                &dict_name,
                1,
                index + 1,
                total,
                words_added,
                "Importing StarDict entries...",
            );
        }
        let offset = offset as usize;
        let size = size as usize;
        if offset >= dict_bytes.len() || offset.saturating_add(size) > dict_bytes.len() {
            continue;
        }
        let (reading, definition) =
            decode_stardict_definition(&term, &dict_bytes[offset..offset + size]);
        if definition.trim().is_empty() {
            continue;
        }
        insert_entry(&tx, &term, &reading, &definition, &dict_name, "en");
        words_added += 1;
    }

    commit_import_transaction(tx)?;
    Ok(words_added)
}

fn import_dictd_bytes(
    app: &tauri::AppHandle,
    db: &mut rusqlite::Connection,
    dict_name: &str,
    index_text: &str,
    dict_bytes: &[u8],
) -> Result<usize, String> {
    let entries = parse_dictd_index(index_text);
    let tx = begin_import_transaction(db)?;
    let total = entries.len().max(1);
    let mut words_added = 0usize;

    for (index, (term, offset, size)) in entries.into_iter().enumerate() {
        if index % 1000 == 0 {
            emit_progress(
                app,
                dict_name,
                1,
                index + 1,
                total,
                words_added,
                "Importing DICTD entries...",
            );
        }
        let offset = offset as usize;
        let size = size as usize;
        if offset >= dict_bytes.len() || offset.saturating_add(size) > dict_bytes.len() {
            continue;
        }
        let (reading, definition) =
            decode_stardict_definition(&term, &dict_bytes[offset..offset + size]);
        if definition.trim().is_empty() {
            continue;
        }
        insert_entry(&tx, &term, &reading, &definition, dict_name, "en");
        words_added += 1;
    }

    commit_import_transaction(tx)?;
    Ok(words_added)
}

fn looks_like_jsonl_file(path: &str) -> Result<bool, String> {
    let file = File::open(path).map_err(|e| format!("Failed to open JSON dictionary: {}", e))?;
    let mut reader = BufReader::new(file.take(MAX_JSONL_SNIFF_LINE_BYTES));
    let mut first = String::new();
    let mut second = String::new();
    while first.trim().is_empty()
        && reader
            .read_line(&mut first)
            .map_err(|e| format!("Failed to read JSON dictionary: {}", e))?
            > 0
    {}
    // If line 1 hit the sniff cap without a newline, it's a large single-line JSON file, not JSONL.
    if !first.ends_with('\n') && !first.ends_with('\r') {
        return Ok(false);
    }
    while second.trim().is_empty()
        && reader
            .read_line(&mut second)
            .map_err(|e| format!("Failed to read JSON dictionary: {}", e))?
            > 0
    {}
    let first = first.trim().trim_start_matches('\u{feff}');
    let second = second.trim();
    if first.is_empty() || second.is_empty() {
        return Ok(false);
    }
    Ok(first.starts_with('{')
        && first.ends_with('}')
        && second.starts_with('{')
        && second.ends_with('}'))
}

fn import_cambridge_jsonl_dictionary(
    app: &tauri::AppHandle,
    db: &mut rusqlite::Connection,
    path: &str,
) -> Result<usize, String> {
    let dict_name = dictionary_name_from_path(path);
    emit_progress(app, &dict_name, 1, 0, 0, 0, "Importing Cambridge JSONL...");

    let file = File::open(path).map_err(|e| format!("Failed to open JSONL dictionary: {}", e))?;
    let reader = BufReader::new(file);
    let tx = begin_import_transaction(db)?;
    let mut words_added = 0usize;
    let mut lines_seen = 0usize;

    for line_result in reader.lines() {
        lines_seen += 1;
        if lines_seen % 1000 == 0 {
            emit_progress(
                app,
                &dict_name,
                1,
                lines_seen,
                0,
                words_added,
                "Importing Cambridge JSONL...",
            );
        }
        let Ok(line) = line_result else {
            continue;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if import_cambridge_jsonl_entry(&tx, &entry, &dict_name) {
            words_added += 1;
        }
    }

    commit_import_transaction(tx)?;
    Ok(words_added)
}

fn import_cambridge_jsonl_entry(tx: &Transaction<'_>, entry: &Value, dict_name: &str) -> bool {
    let Some(obj) = entry.as_object() else {
        return false;
    };
    let term = obj
        .get("word")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if term.is_empty() {
        return false;
    }

    let Some(pos_items) = obj.get("pos_items").and_then(|v| v.as_array()) else {
        return false;
    };

    let mut readings = Vec::new();
    let mut parts = Vec::new();
    for item in pos_items {
        let pos = item
            .get("type")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        if !pos.is_empty() {
            parts.push(format!("[{}]", pos));
        }

        if let Some(prons) = item.get("pronunciations").and_then(|v| v.as_array()) {
            for pron in prons {
                let region = pron
                    .get("region")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let value = pron
                    .get("pronunciation")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let Some(clean) = clean_cambridge_pronunciation(value) else {
                    continue;
                };
                let formatted = if region.is_empty() {
                    clean
                } else {
                    format!("{} {}", region.to_uppercase(), clean)
                };
                if !readings.contains(&formatted) {
                    readings.push(formatted);
                }
            }
        }

        if let Some(definitions) = item.get("definitions").and_then(|v| v.as_array()) {
            for (index, definition) in definitions.iter().enumerate() {
                let text = definition
                    .get("definition")
                    .and_then(|v| v.as_str())
                    .map(clean_cambridge_text)
                    .unwrap_or_default();
                if !text.is_empty() {
                    parts.push(format!("{}. {}", index + 1, text));
                }
                if let Some(examples) = definition.get("examples").and_then(|v| v.as_array()) {
                    for example in examples.iter().take(3) {
                        if let Some(example) = example
                            .as_str()
                            .map(clean_cambridge_text)
                            .filter(|s| !s.is_empty())
                        {
                            parts.push(format!("   eg. {}", example));
                        }
                    }
                }
            }
        }
    }

    let definition = parts.join("\n");
    if definition.trim().is_empty() {
        return false;
    }
    insert_entry(
        tx,
        term,
        &readings.join(" / "),
        &definition,
        dict_name,
        "en cambridge",
    );
    true
}

fn import_cambridge_map_dictionary(
    app: &tauri::AppHandle,
    tx: &Transaction<'_>,
    json: &Value,
    dict_name: &str,
) -> Result<usize, String> {
    let Some(map) = json.as_object() else {
        return Ok(0);
    };
    if !map
        .values()
        .any(|value| value.get("def").is_some() || value.get("example").is_some())
    {
        return Ok(0);
    }

    let total = map.len().max(1);
    let mut words_added = 0usize;
    for (index, (term, entry)) in map.iter().enumerate() {
        if index % 1000 == 0 {
            emit_progress(
                app,
                dict_name,
                1,
                index + 1,
                total,
                words_added,
                "Importing Cambridge JSON...",
            );
        }
        let definition = format_cambridge_map_entry(entry);
        if definition.trim().is_empty() {
            continue;
        }
        insert_entry(tx, term, "", &definition, dict_name, "en cambridge");
        words_added += 1;
    }
    Ok(words_added)
}

fn format_cambridge_map_entry(entry: &Value) -> String {
    let mut parts = Vec::new();
    if let Some(defs) = entry.get("def") {
        collect_cambridge_definitions(defs, &mut Vec::new(), &mut parts);
    }
    if let Some(examples) = entry.get("example").and_then(|v| v.as_array()) {
        let mut example_parts = Vec::new();
        for pair in examples.iter().take(5) {
            if let Some(items) = pair.as_array() {
                let en = items
                    .get(0)
                    .and_then(|v| v.as_str())
                    .map(clean_cambridge_text)
                    .unwrap_or_default();
                let translation = items
                    .get(1)
                    .and_then(|v| v.as_str())
                    .map(clean_cambridge_text)
                    .unwrap_or_default();
                if !en.is_empty() && !translation.is_empty() {
                    example_parts.push(format!("eg. {}\n   {}", en, translation));
                } else if !en.is_empty() {
                    example_parts.push(format!("eg. {}", en));
                }
            }
        }
        if !example_parts.is_empty() {
            parts.push("[examples]".to_string());
            parts.extend(example_parts);
        }
    }
    parts.join("\n")
}

fn collect_cambridge_definitions(value: &Value, path: &mut Vec<String>, parts: &mut Vec<String>) {
    if let Some(array) = value.as_array() {
        for pair in array {
            let Some(items) = pair.as_array() else {
                continue;
            };
            let en = items
                .get(0)
                .and_then(|v| v.as_str())
                .map(clean_cambridge_text)
                .unwrap_or_default();
            let translation = items
                .get(1)
                .and_then(|v| v.as_str())
                .map(clean_cambridge_text)
                .unwrap_or_default();
            if en.is_empty() && translation.is_empty() {
                continue;
            }
            let label = path
                .iter()
                .filter(|part| part.as_str() != "NONE")
                .cloned()
                .collect::<Vec<_>>()
                .join(" / ");
            if !label.is_empty() {
                parts.push(format!("[{}]", label));
            }
            if !en.is_empty() {
                parts.push(en);
            }
            if !translation.is_empty() {
                parts.push(format!("=> {}", translation));
            }
        }
        return;
    }

    if let Some(map) = value.as_object() {
        for (key, child) in map {
            path.push(key.to_string());
            collect_cambridge_definitions(child, path, parts);
            path.pop();
        }
    }
}

fn clean_cambridge_pronunciation(value: &str) -> Option<String> {
    let cleaned = clean_cambridge_text(value);
    if cleaned.is_empty()
        || cleaned
            .chars()
            .any(|ch| ('\u{ff61}'..='\u{ff9f}').contains(&ch))
        || cleaned.contains('�')
    {
        None
    } else {
        Some(cleaned)
    }
}

fn clean_cambridge_text(value: &str) -> String {
    clean_dictionary_markup(value)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn read_dictionary_bytes(path: &str) -> Result<Vec<u8>, String> {
    let metadata =
        std::fs::metadata(path).map_err(|e| format!("Failed to read dictionary file: {}", e))?;
    if metadata.len() > MAX_PLAIN_DICTIONARY_BYTES {
        return Err(format!(
            "Dictionary file is too large for safe import ({} MB). Split it into smaller files.",
            metadata.len() / 1024 / 1024
        ));
    }
    std::fs::read(path).map_err(|e| format!("Failed to read dictionary file: {}", e))
}

fn decode_dictionary_text(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|chunk| u16::from_be_bytes([chunk[0], chunk[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes)
            .trim_start_matches('\u{feff}')
            .to_string()
    }
}

fn dictionary_name_from_path(path: &str) -> String {
    Path::new(path)
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| "English Dictionary".to_string())
}

fn import_json_entry(tx: &Transaction<'_>, entry: &Value, dict_name: &str) -> bool {
    if let Some(obj) = entry.as_object() {
        let term = obj
            .get("term")
            .or_else(|| obj.get("word"))
            .or_else(|| obj.get("headword"))
            .or_else(|| obj.get("expression"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let reading = obj
            .get("reading")
            .or_else(|| obj.get("pronunciation"))
            .or_else(|| obj.get("ipa"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let definition_value = obj
            .get("definition")
            .or_else(|| obj.get("definitions"))
            .or_else(|| obj.get("meaning"))
            .or_else(|| obj.get("meanings"))
            .or_else(|| obj.get("gloss"))
            .or_else(|| obj.get("glosses"))
            .or_else(|| obj.get("text"));
        let definition = definition_value
            .map(definition_to_string)
            .unwrap_or_default();
        if !term.is_empty() && !definition.trim().is_empty() {
            insert_entry(tx, term, reading, &definition, dict_name, "en");
            return true;
        }
    } else if let Some(arr) = entry.as_array() {
        let term = arr.get(0).and_then(|v| v.as_str()).unwrap_or("").trim();
        let (reading, definition_value) = if arr.len() >= 3 {
            (
                arr.get(1).and_then(|v| v.as_str()).unwrap_or("").trim(),
                arr.get(2),
            )
        } else {
            ("", arr.get(1))
        };
        let definition = definition_value
            .map(definition_to_string)
            .unwrap_or_default();
        if !term.is_empty() && !definition.trim().is_empty() {
            insert_entry(tx, term, reading, &definition, dict_name, "en");
            return true;
        }
    }
    false
}

fn definition_to_string(value: &Value) -> String {
    if let Some(text) = value.as_str() {
        text.trim().to_string()
    } else if let Some(items) = value.as_array() {
        let strings: Vec<String> = items
            .iter()
            .map(definition_to_string)
            .filter(|s| !s.trim().is_empty())
            .collect();
        if strings
            .iter()
            .all(|s| !s.starts_with('{') && !s.starts_with('['))
        {
            strings.join("; ")
        } else {
            value.to_string()
        }
    } else {
        value.to_string()
    }
}

fn import_kaikki_entry(tx: &Transaction<'_>, entry: &Value, dict_name: &str) -> bool {
    let Some(obj) = entry.as_object() else {
        return false;
    };
    if let Some(lang_code) = obj.get("lang_code").and_then(|v| v.as_str()) {
        if lang_code != "en" {
            return false;
        }
    }

    let term = obj
        .get("word")
        .or_else(|| obj.get("term"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if term.is_empty() {
        return false;
    }

    let pos = obj.get("pos").and_then(|v| v.as_str()).unwrap_or("").trim();
    let reading = obj
        .get("sounds")
        .and_then(|v| v.as_array())
        .and_then(|sounds| {
            sounds
                .iter()
                .find_map(|sound| sound.get("ipa").and_then(|v| v.as_str()))
        })
        .unwrap_or("")
        .trim();

    let mut parts = Vec::new();
    if !pos.is_empty() {
        parts.push(format!("[{}]", pos));
    }

    if let Some(senses) = obj.get("senses").and_then(|v| v.as_array()) {
        for (index, sense) in senses.iter().enumerate() {
            let glosses = sense
                .get("glosses")
                .or_else(|| sense.get("raw_glosses"))
                .and_then(value_string_list)
                .unwrap_or_default();
            if glosses.is_empty() {
                continue;
            }
            parts.push(format!("{}. {}", index + 1, glosses.join("; ")));

            if let Some(examples) = sense.get("examples").and_then(|v| v.as_array()) {
                for example in examples.iter().take(2) {
                    if let Some(text) = example.get("text").and_then(|v| v.as_str()) {
                        let text = text.trim();
                        if !text.is_empty() {
                            parts.push(format!("   eg. {}", text));
                        }
                    }
                }
            }
        }
    }

    if parts.is_empty() {
        if let Some(definition) = obj
            .get("definition")
            .or_else(|| obj.get("definitions"))
            .or_else(|| obj.get("glosses"))
            .map(definition_to_string)
        {
            if !definition.trim().is_empty() {
                parts.push(definition);
            }
        }
    }

    let definition = parts.join("\n");
    if definition.trim().is_empty() {
        return false;
    }

    let tags = if pos.is_empty() {
        "en".to_string()
    } else {
        format!("en {}", pos)
    };
    insert_entry(tx, term, reading, &definition, dict_name, &tags);
    true
}

fn value_string_list(value: &Value) -> Option<Vec<String>> {
    if let Some(text) = value.as_str() {
        let text = text.trim();
        if text.is_empty() {
            None
        } else {
            Some(vec![text.to_string()])
        }
    } else {
        let items = value.as_array()?;
        let strings: Vec<String> = items
            .iter()
            .filter_map(|item| item.as_str().map(|s| s.trim().to_string()))
            .filter(|s| !s.is_empty())
            .collect();
        if strings.is_empty() {
            None
        } else {
            Some(strings)
        }
    }
}

fn import_delimited_lines(
    app: &tauri::AppHandle,
    tx: &Transaction<'_>,
    dict_name: &str,
    contents: &str,
    force_tsv: bool,
) -> usize {
    let lines: Vec<&str> = contents.lines().collect();
    let total = lines.len().max(1);
    let mut words_added = 0usize;
    for (index, line) in lines.iter().enumerate() {
        if index % 1000 == 0 {
            emit_progress(
                app,
                dict_name,
                1,
                index + 1,
                total,
                words_added,
                "Importing text entries...",
            );
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let columns = if force_tsv || trimmed.contains('\t') {
            split_tsv_line(trimmed)
        } else {
            let csv_columns = split_csv_line(trimmed);
            if csv_columns.len() >= 2 {
                csv_columns
            } else {
                split_loose_dictionary_line(trimmed)
            }
        };
        if columns.len() < 2 {
            continue;
        }
        let term = columns[0].trim();
        let definition = columns[1..].join("; ");
        if term.is_empty() || definition.trim().is_empty() {
            continue;
        }
        insert_entry(tx, term, "", definition.trim(), dict_name, "en");
        words_added += 1;
    }
    words_added
}

fn import_dsl_lines(
    app: &tauri::AppHandle,
    tx: &Transaction<'_>,
    dict_name: &str,
    contents: &str,
) -> usize {
    let lines: Vec<&str> = contents.lines().collect();
    let total = lines.len().max(1);
    let mut words_added = 0usize;
    let mut current_terms: Vec<String> = Vec::new();
    let mut definition_lines: Vec<String> = Vec::new();

    let flush = |terms: &mut Vec<String>, defs: &mut Vec<String>, count: &mut usize| {
        if terms.is_empty() || defs.is_empty() {
            terms.clear();
            defs.clear();
            return;
        }
        let definition = cleanup_dsl_definition(&defs.join("\n"));
        if !definition.trim().is_empty() {
            for term in terms.iter() {
                insert_entry(tx, term.trim(), "", &definition, dict_name, "en");
                *count += 1;
            }
        }
        terms.clear();
        defs.clear();
    };

    for (index, raw_line) in lines.iter().enumerate() {
        if index % 1000 == 0 {
            emit_progress(
                app,
                dict_name,
                1,
                index + 1,
                total,
                words_added,
                "Importing DSL entries...",
            );
        }
        let line = raw_line.trim_end();
        if line.trim().is_empty() {
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if raw_line.starts_with(' ') || raw_line.starts_with('\t') {
            definition_lines.push(line.trim().to_string());
        } else {
            if !definition_lines.is_empty() {
                flush(&mut current_terms, &mut definition_lines, &mut words_added);
            }
            current_terms.push(line.trim().to_string());
        }
    }
    flush(&mut current_terms, &mut definition_lines, &mut words_added);
    words_added
}

fn cleanup_dsl_definition(value: &str) -> String {
    value
        .replace("[m1]", "")
        .replace("[m2]", "")
        .replace("[m3]", "")
        .replace("[/m]", "")
        .replace("[b]", "")
        .replace("[/b]", "")
        .replace("[i]", "")
        .replace("[/i]", "")
        .replace("[c]", "")
        .replace("[/c]", "")
        .trim()
        .to_string()
}

fn split_tsv_line(line: &str) -> Vec<String> {
    line.split('\t')
        .map(|part| part.trim().to_string())
        .collect()
}

fn split_csv_line(line: &str) -> Vec<String> {
    let mut columns = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut chars = line.chars().peekable();

    while let Some(ch) = chars.next() {
        match ch {
            '"' => {
                if in_quotes && chars.peek() == Some(&'"') {
                    current.push('"');
                    chars.next();
                } else {
                    in_quotes = !in_quotes;
                }
            }
            ',' if !in_quotes => {
                columns.push(current.trim().to_string());
                current.clear();
            }
            _ => current.push(ch),
        }
    }
    columns.push(current.trim().to_string());
    columns
}

fn split_loose_dictionary_line(line: &str) -> Vec<String> {
    for separator in [" - ", " — ", " – ", ": "] {
        if let Some(index) = line.find(separator) {
            return vec![
                line[..index].trim().to_string(),
                line[index + separator.len()..].trim().to_string(),
            ];
        }
    }
    vec![line.trim().to_string()]
}

fn stardict_base_path(path: &str) -> Result<PathBuf, String> {
    let source = Path::new(path);
    let file_name = source
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "Invalid StarDict file path.".to_string())?;
    let lower = file_name.to_lowercase();
    let parent = source.parent().unwrap_or_else(|| Path::new(""));
    let stem = if lower.ends_with(".dict.dz") {
        &file_name[..file_name.len().saturating_sub(".dict.dz".len())]
    } else if lower.ends_with(".idx.gz") {
        &file_name[..file_name.len().saturating_sub(".idx.gz".len())]
    } else if lower.ends_with(".ifo") || lower.ends_with(".idx") || lower.ends_with(".dict") {
        source
            .file_stem()
            .and_then(|value| value.to_str())
            .ok_or_else(|| "Invalid StarDict file path.".to_string())?
    } else {
        return Err(
            "Unsupported StarDict file. Select .ifo, .idx, .idx.gz, .dict, or .dict.dz."
                .to_string(),
        );
    };
    Ok(parent.join(stem))
}

fn first_existing_path(paths: &[PathBuf]) -> Option<PathBuf> {
    paths.iter().find(|path| path.exists()).cloned()
}

fn read_stardict_name(path: &Path) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    read_stardict_name_from_bytes(&bytes)
}

fn read_stardict_name_from_bytes(bytes: &[u8]) -> Option<String> {
    let contents = decode_dictionary_text(&bytes);
    contents.lines().find_map(|line| {
        line.strip_prefix("bookname=")
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    })
}

fn find_archive_file<'a>(
    files: &'a [(String, Vec<u8>)],
    suffixes: &[&str],
) -> Option<(&'a str, &'a [u8])> {
    files.iter().find_map(|(name, bytes)| {
        let lower = name.to_lowercase();
        if suffixes.iter().any(|suffix| lower.ends_with(suffix)) {
            Some((name.as_str(), bytes.as_slice()))
        } else {
            None
        }
    })
}

fn archive_dictionary_name(entry_name: &str, archive_path: &str) -> String {
    Path::new(entry_name)
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| dictionary_name_from_path(archive_path))
}

fn read_maybe_gzip_file(path: &Path) -> Result<Vec<u8>, String> {
    let metadata =
        std::fs::metadata(path).map_err(|e| format!("Failed to read dictionary file: {}", e))?;
    if metadata.len() > MAX_STREAM_DICTIONARY_BYTES {
        return Err(format!(
            "Dictionary file is too large for safe import ({} MB).",
            metadata.len() / 1024 / 1024
        ));
    }
    let file = File::open(path).map_err(|e| format!("Failed to open dictionary file: {}", e))?;
    let lower = path.to_string_lossy().to_lowercase();
    let mut buffer = Vec::new();
    if lower.ends_with(".gz") || lower.ends_with(".dz") {
        GzDecoder::new(file)
            .read_to_end(&mut buffer)
            .map_err(|e| format!("Failed to decompress dictionary file: {}", e))?;
    } else {
        BufReader::new(file)
            .read_to_end(&mut buffer)
            .map_err(|e| format!("Failed to read dictionary file: {}", e))?;
    }
    Ok(buffer)
}

fn read_maybe_gzip_bytes(name: &str, bytes: &[u8]) -> Result<Vec<u8>, String> {
    let lower = name.to_lowercase();
    if lower.ends_with(".gz") || lower.ends_with(".dz") {
        let mut buffer = Vec::new();
        GzDecoder::new(bytes)
            .read_to_end(&mut buffer)
            .map_err(|e| format!("Failed to decompress dictionary file: {}", e))?;
        Ok(buffer)
    } else {
        Ok(bytes.to_vec())
    }
}

fn parse_stardict_idx(bytes: &[u8]) -> Vec<(String, u32, u32)> {
    let mut entries = Vec::new();
    let mut cursor = 0usize;

    while cursor < bytes.len() {
        let Some(relative_end) = bytes[cursor..].iter().position(|byte| *byte == 0) else {
            break;
        };
        let word_end = cursor + relative_end;
        let word = String::from_utf8_lossy(&bytes[cursor..word_end])
            .trim()
            .to_string();
        cursor = word_end + 1;
        if cursor + 8 > bytes.len() {
            break;
        }
        let offset = u32::from_be_bytes([
            bytes[cursor],
            bytes[cursor + 1],
            bytes[cursor + 2],
            bytes[cursor + 3],
        ]);
        let size = u32::from_be_bytes([
            bytes[cursor + 4],
            bytes[cursor + 5],
            bytes[cursor + 6],
            bytes[cursor + 7],
        ]);
        cursor += 8;
        if !word.is_empty() && size > 0 {
            entries.push((word, offset, size));
        }
    }

    entries
}

fn parse_dictd_index(contents: &str) -> Vec<(String, u32, u32)> {
    let mut entries = Vec::new();
    for line in contents.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("00database") {
            continue;
        }
        let mut parts = trimmed.split('\t');
        let Some(term) = parts.next().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let Some(offset_text) = parts.next().map(str::trim) else {
            continue;
        };
        let Some(size_text) = parts.next().map(str::trim) else {
            continue;
        };
        let Some(offset) = decode_dictd_base64(offset_text) else {
            continue;
        };
        let Some(size) = decode_dictd_base64(size_text) else {
            continue;
        };
        if size > 0 {
            entries.push((term.to_string(), offset, size));
        }
    }
    entries
}

fn decode_dictd_base64(value: &str) -> Option<u32> {
    let mut result: u32 = 0;
    for ch in value.chars() {
        let digit = match ch {
            'A'..='Z' => ch as u32 - 'A' as u32,
            'a'..='z' => 26 + ch as u32 - 'a' as u32,
            '0'..='9' => 52 + ch as u32 - '0' as u32,
            '+' => 62,
            '/' => 63,
            _ => return None,
        };
        result = result.checked_mul(64)?.checked_add(digit)?;
    }
    Some(result)
}

fn decode_stardict_definition(term: &str, bytes: &[u8]) -> (String, String) {
    let cleaned = clean_dictionary_markup(&String::from_utf8_lossy(bytes));
    split_free_dict_header(term, &cleaned)
}

fn clean_dictionary_markup(value: &str) -> String {
    let mut text = value
        .replace('\0', "\n")
        .replace("<br>", "\n")
        .replace("<br/>", "\n")
        .replace("<br />", "\n")
        .replace("</div>", "\n")
        .replace("</p>", "\n")
        .replace("</li>", "\n")
        .replace("<li>", "- ");

    let mut cleaned = String::with_capacity(text.len());
    let mut in_tag = false;
    for ch in text.chars() {
        match ch {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => cleaned.push(ch),
            _ => {}
        }
    }

    text = decode_html_entities(&cleaned);
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn decode_html_entities(value: &str) -> String {
    let mut output = value
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'");

    while let Some(start) = output.find("&#") {
        let Some(relative_end) = output[start..].find(';') else {
            break;
        };
        let end = start + relative_end;
        let entity = &output[start + 2..end];
        let number = if let Some(hex) = entity.strip_prefix(['x', 'X']) {
            u32::from_str_radix(hex, 16).ok()
        } else {
            entity.parse::<u32>().ok()
        };
        let Some(ch) = number.and_then(char::from_u32) else {
            break;
        };
        output.replace_range(start..=end, &ch.to_string());
    }

    output
}

fn split_free_dict_header(term: &str, value: &str) -> (String, String) {
    let mut lines: Vec<String> = value
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect();

    if lines.is_empty() {
        return (String::new(), String::new());
    }

    let first = lines[0].trim();
    let term_lower = term.trim().to_lowercase();
    let first_lower = first.to_lowercase();
    let mut first_body = first.to_string();
    let mut consumed_first_line = false;

    if !term_lower.is_empty() && first_lower.starts_with(&term_lower) {
        first_body = first[term.trim().len().min(first.len())..]
            .trim()
            .to_string();
        consumed_first_line = true;
    }

    let (reading_parts, definition_prefix) = extract_leading_ipa(&first_body);

    if consumed_first_line || !definition_prefix.is_empty() || !reading_parts.is_empty() {
        lines.remove(0);
        if !definition_prefix.is_empty() {
            lines.insert(0, definition_prefix);
        }
    }

    (
        reading_parts.join(" "),
        format_free_dict_definition(&lines.join("\n")),
    )
}

fn extract_leading_ipa(value: &str) -> (Vec<String>, String) {
    let mut readings = Vec::new();
    let mut rest = value.trim_start();

    loop {
        let trimmed = rest.trim_start();
        if !trimmed.starts_with('/') {
            rest = trimmed;
            break;
        }

        let Some(end_rel) = trimmed[1..].find('/') else {
            rest = trimmed;
            break;
        };

        let end = 1 + end_rel;
        let ipa = trimmed[1..end].trim();
        if !ipa.is_empty() {
            readings.push(format!("/{}/", ipa));
        }

        rest = trimmed[end + 1..].trim_start();
        if rest.starts_with(',') || rest.starts_with(';') {
            rest = rest[1..].trim_start();
        }
    }

    (readings, rest.trim().to_string())
}

fn format_free_dict_definition(value: &str) -> String {
    let mut lines: Vec<String> = value
        .lines()
        .map(|line| normalize_free_dict_line(line.trim()))
        .filter(|line| !line.is_empty())
        .collect();

    if lines.is_empty() {
        return String::new();
    }

    let mut formatted = Vec::new();
    let first = lines.remove(0);
    let (labels, body) = split_free_dict_labels(&first);
    for label in labels {
        formatted.push(format!("[{}]", label));
    }
    if !body.is_empty() {
        formatted.push(format_free_dict_body_line(&body));
    }
    for line in lines {
        formatted.push(format_free_dict_body_line(&line));
    }

    formatted
        .into_iter()
        .filter(|line| !line.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn normalize_free_dict_line(line: &str) -> String {
    line.replace("竊陳", "")
        .replace("竊陳", "")
        .replace("", " ")
        .replace(" ,", ",")
        .replace(" ;", ";")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn split_free_dict_labels(line: &str) -> (Vec<String>, String) {
    const PARTS_OF_SPEECH: &[&str] = &[
        "adjective",
        "adverb",
        "article",
        "auxiliary verb",
        "conjunction",
        "determiner",
        "exclamation",
        "interjection",
        "noun",
        "number",
        "particle",
        "phrasal verb",
        "phrase",
        "prefix",
        "preposition",
        "pronoun",
        "suffix",
        "verb",
    ];

    let mut labels = Vec::new();
    let lower = line.to_lowercase();
    let mut rest = line.trim();

    for part in PARTS_OF_SPEECH {
        if lower == *part {
            labels.push((*part).to_string());
            return (labels, String::new());
        }
        let with_space = format!("{} ", part);
        if lower.starts_with(&with_space) {
            labels.push((*part).to_string());
            rest = line[part.len()..].trim();
            break;
        }
    }

    loop {
        let trimmed = rest.trim_start();
        if !trimmed.starts_with('(') {
            rest = trimmed;
            break;
        }
        let Some(end) = trimmed.find(')') else {
            rest = trimmed;
            break;
        };
        let label = trimmed[1..end].trim();
        if !label.is_empty() && label.len() <= 48 {
            labels.push(label.to_string());
            rest = trimmed[end + 1..].trim_start();
        } else {
            rest = trimmed;
            break;
        }
    }

    (labels, rest.to_string())
}

fn format_free_dict_body_line(line: &str) -> String {
    let line = line.trim();
    if line.is_empty() {
        return String::new();
    }

    if let Some((left, right)) = line.split_once(" - ") {
        let left = left.trim();
        let right = right.trim();
        if !left.is_empty() && !right.is_empty() {
            return format!("{}\n=> {}", left, right);
        }
    }

    line.to_string()
}

fn read_zip_dictionary_metadata(
    archive: &mut ZipArchive<File>,
    path: &str,
) -> Result<YomitanDictionaryMetadata, String> {
    let fallback_title = std::path::Path::new(path)
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Imported Dictionary".to_string());
    for i in 0..archive.len() {
        let Ok(mut file) = archive.by_index(i) else {
            continue;
        };
        let file_name = file.name().to_string();
        if !file_name.ends_with("index.json") || file_name.contains("__MACOSX") {
            continue;
        }
        let mut buffer = Vec::new();
        if file.read_to_end(&mut buffer).is_err() {
            continue;
        }
        let contents = String::from_utf8_lossy(&buffer);
        let Some(start) = contents.find('{') else {
            continue;
        };
        if let Ok(json) = serde_json::from_str::<Value>(&contents[start..]) {
            let title = json
                .get("title")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or(&fallback_title)
                .to_string();
            return Ok(YomitanDictionaryMetadata {
                title,
                revision: json
                    .get("revision")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                format: json
                    .get("format")
                    .or_else(|| json.get("version"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0),
                index_url: json
                    .get("indexUrl")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                download_url: json
                    .get("downloadUrl")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                is_updatable: json
                    .get("isUpdatable")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
            });
        }
    }
    Ok(YomitanDictionaryMetadata {
        title: fallback_title,
        revision: String::new(),
        format: 0,
        index_url: String::new(),
        download_url: String::new(),
        is_updatable: false,
    })
}

fn insert_entry(
    tx: &Transaction<'_>,
    term: &str,
    reading: &str,
    definition: &str,
    dict_name: &str,
    tags: &str,
) {
    if term.trim().is_empty() {
        return;
    }

    match tx.prepare_cached(
        "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, ?4, ?5)",
    ) {
        Ok(mut statement) => {
            if let Err(error) =
                statement.execute(params![term, reading, definition, dict_name, tags])
            {
                remember_import_database_error(error.to_string());
            }
        }
        Err(error) => remember_import_database_error(error.to_string()),
    }
}

/// Imports one `term_bank` row whose fields are still raw JSON. The glossary
/// (by far the largest field) is stored as its original text instead of being
/// parsed into a tree and serialized back.
fn import_yomitan_term_raw(
    tx: &Transaction<'_>,
    row: &[Box<serde_json::value::RawValue>],
    dict_name: &str,
    words_added: &mut usize,
) {
    let text = |index: usize| -> String {
        row.get(index)
            .and_then(|raw| serde_json::from_str::<Option<String>>(raw.get()).ok().flatten())
            .unwrap_or_default()
    };
    let term = text(0);
    let reading = text(1);
    let tags = format!("{} {}", text(2), text(7)).trim().to_string();
    let rules = row
        .get(3)
        .and_then(|raw| serde_json::from_str::<Option<String>>(raw.get()).ok().flatten());
    let score = row
        .get(4)
        .and_then(|raw| serde_json::from_str::<f64>(raw.get()).ok())
        .map(|value| value as i64)
        .unwrap_or(0);
    let definition = row.get(5).map(|raw| raw.get()).unwrap_or("[]");
    if !term.trim().is_empty() {
        let result = tx.prepare_cached("INSERT INTO entries (term, reading, definition, dict_name, tags, lookup_rules, score) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
            .and_then(|mut statement| statement.execute(params![term, reading, definition, dict_name, tags, rules, score]));
        if let Err(error) = result { remember_import_database_error(error.to_string()); }
    }
    *words_added += 1;
}

fn import_yomitan_bank_entry(
    tx: &Transaction<'_>,
    file_name: &str,
    data_arr: &[Value],
    dict_name: &str,
    words_added: &mut usize,
) {
    if file_name.contains("term_bank_") {
        let term = data_arr.get(0).and_then(|v| v.as_str()).unwrap_or("");
        let reading = data_arr.get(1).and_then(|v| v.as_str()).unwrap_or("");
        let def_tags = data_arr.get(2).and_then(|v| v.as_str()).unwrap_or("");
        let term_tags = data_arr.get(7).and_then(|v| v.as_str()).unwrap_or("");
        let tags = format!("{} {}", def_tags, term_tags).trim().to_string();
        let definition = data_arr
            .get(5)
            .map(|v| v.to_string())
            .unwrap_or_else(|| "[]".to_string());
        let rules = data_arr.get(3).and_then(Value::as_str);
        let score = data_arr.get(4).and_then(Value::as_i64).unwrap_or(0);
        if !term.trim().is_empty() {
            let result = tx.prepare_cached("INSERT INTO entries (term, reading, definition, dict_name, tags, lookup_rules, score) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
                .and_then(|mut statement| statement.execute(params![term, reading, definition, dict_name, tags, rules, score]));
            if let Err(error) = result { remember_import_database_error(error.to_string()); }
        }
        *words_added += 1;
    } else if file_name.contains("kanji_bank_") {
        let term = data_arr.get(0).and_then(|v| v.as_str()).unwrap_or("");
        let onyomi = data_arr.get(1).and_then(|v| v.as_str()).unwrap_or("");
        let kunyomi = data_arr.get(2).and_then(|v| v.as_str()).unwrap_or("");
        let tags = data_arr.get(3).and_then(|v| v.as_str()).unwrap_or("");
        let definition = data_arr
            .get(4)
            .map(|v| v.to_string())
            .unwrap_or_else(|| "[]".to_string());
        let reading = format!("{} {}", onyomi, kunyomi).trim().to_string();
        insert_entry(tx, term, &reading, &definition, dict_name, tags);
        *words_added += 1;
    } else if file_name.contains("term_meta_bank_") {
        let term = data_arr.get(0).and_then(|v| v.as_str()).unwrap_or("");
        let mode = data_arr.get(1).and_then(|v| v.as_str()).unwrap_or("");
        let data_obj = data_arr.get(2);
        if mode == "freq" {
            insert_frequency_from_value(tx, term, data_obj, dict_name, words_added);
        } else if mode == "pitch" {
            insert_pitch_from_value(tx, term, data_obj, dict_name, words_added);
        } else if mode == "ipa" {
            insert_pronunciation_from_value(tx, term, data_obj, dict_name, words_added);
        }
    }
}

fn insert_frequency_from_value(
    tx: &Transaction<'_>,
    term: &str,
    data_obj: Option<&Value>,
    dict_name: &str,
    words_added: &mut usize,
) {
    if term.trim().is_empty() {
        return;
    }

    let mut value = 0;
    let mut display_value = String::new();
    let mut reading = "";
    if let Some(obj) = data_obj.and_then(|v| v.as_object()) {
        reading = obj.get("reading").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(freq_obj) = obj.get("frequency").and_then(|v| v.as_object()) {
            value = freq_obj.get("value").and_then(|v| v.as_i64()).unwrap_or(0);
            display_value = json_display_value(freq_obj.get("displayValue"));
        } else if let Some(freq_val) = obj.get("frequency").and_then(|v| v.as_i64()) {
            value = freq_val;
            display_value = freq_val.to_string();
        } else if let Some(freq_str) = obj.get("frequency").and_then(|v| v.as_str()) {
            display_value = freq_str.to_string();
            value = freq_str.parse().unwrap_or(0);
        } else {
            value = obj.get("value").and_then(|v| v.as_i64()).unwrap_or(0);
            display_value = json_display_value(obj.get("displayValue"));
        }
    } else if let Some(num) = data_obj.and_then(|v| v.as_i64()) {
        value = num;
        display_value = num.to_string();
    } else if let Some(text) = data_obj.and_then(|v| v.as_str()) {
        display_value = text.to_string();
        value = text.parse().unwrap_or(0);
    }
    if display_value.is_empty() && value > 0 {
        display_value = value.to_string();
    }
    if !display_value.is_empty() {
        match tx.prepare_cached(
            "INSERT INTO frequencies (term, reading, value, display_value, dict_name) VALUES (?1, ?2, ?3, ?4, ?5)",
        ) {
            Ok(mut statement) => {
                match statement.execute(params![term, reading, value, display_value, dict_name]) {
                    Ok(_) => *words_added += 1,
                    Err(error) => remember_import_database_error(error.to_string()),
                }
            }
            Err(error) => remember_import_database_error(error.to_string()),
        }
    }
}

fn insert_pitch_from_value(
    tx: &Transaction<'_>,
    term: &str,
    data_obj: Option<&Value>,
    dict_name: &str,
    words_added: &mut usize,
) {
    if term.trim().is_empty() {
        return;
    }

    let Some(obj) = data_obj.and_then(|v| v.as_object()) else {
        return;
    };
    let reading = obj.get("reading").and_then(|v| v.as_str()).unwrap_or("");
    let Some(pitches_arr) = obj.get("pitches").and_then(|v| v.as_array()) else {
        return;
    };
    for pitch in pitches_arr {
        if let Some(position) = pitch.get("position").and_then(|v| v.as_i64()) {
            match tx.prepare_cached(
                "INSERT INTO pitches (term, reading, position, dict_name) VALUES (?1, ?2, ?3, ?4)",
            ) {
                Ok(mut statement) => {
                    match statement.execute(params![term, reading, position, dict_name]) {
                        Ok(_) => *words_added += 1,
                        Err(error) => remember_import_database_error(error.to_string()),
                    }
                }
                Err(error) => remember_import_database_error(error.to_string()),
            }
        }
    }
}

fn insert_pronunciation_from_value(
    tx: &Transaction<'_>,
    term: &str,
    data_obj: Option<&Value>,
    dict_name: &str,
    words_added: &mut usize,
) {
    if term.trim().is_empty() {
        return;
    }
    let Some(obj) = data_obj.and_then(|v| v.as_object()) else {
        return;
    };
    let reading = obj.get("reading").and_then(|v| v.as_str()).unwrap_or("");
    let Some(transcriptions) = obj.get("transcriptions").and_then(|v| v.as_array()) else {
        return;
    };

    for transcription in transcriptions {
        let ipa = transcription
            .get("ipa")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if ipa.trim().is_empty() {
            continue;
        }
        let tags = transcription
            .get("tags")
            .and_then(|v| v.as_array())
            .map(|values| {
                values
                    .iter()
                    .filter_map(|value| value.as_str())
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .unwrap_or_default();
        match tx.prepare_cached(
            "INSERT INTO pronunciations (term, reading, ipa, tags, dict_name) VALUES (?1, ?2, ?3, ?4, ?5)",
        ) {
            Ok(mut statement) => {
                match statement.execute(params![term, reading, ipa, tags, dict_name]) {
                    Ok(_) => *words_added += 1,
                    Err(error) => remember_import_database_error(error.to_string()),
                }
            }
            Err(error) => remember_import_database_error(error.to_string()),
        }
    }
}

fn json_display_value(value: Option<&Value>) -> String {
    value
        .and_then(|v| {
            v.as_str()
                .map(|s| s.to_string())
                .or_else(|| v.as_i64().map(|n| n.to_string()))
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::io::Cursor;


    #[test]
    fn raw_term_rows_import_like_parsed_rows() {
        // Row shapes seen in real dictionaries: null tags, float score,
        // structured content and a plain gloss list.
        let bank = r#"[
            ["abuse", "", null, "n", 0.5, [{"type": "structured-content", "content": [{"tag": "ol", "content": [{"tag": "li", "content": "злоупотребление"}]}]}], 1, "common"],
            ["食べる", "たべる", "v1", "v1", 12, ["to eat"], 2, ""],
            ["", "", "", "", 0, [], 3, ""]
        ]"#;
        let import = |raw: bool| {
            let mut conn = Connection::open_in_memory().unwrap();
            crate::core::database::ensure_canonical_schema(&mut conn).unwrap();
            let tx = conn.transaction().unwrap();
            let mut added = 0usize;
            if raw {
                stream_json_array_of::<Vec<Box<serde_json::value::RawValue>>, _, _>(Cursor::new(bank), |row| {
                    import_yomitan_term_raw(&tx, &row, "Test", &mut added);
                    Ok(())
                }).unwrap();
            } else {
                stream_json_array(Cursor::new(bank), |entry| {
                    import_yomitan_bank_entry(&tx, "term_bank_1.json", entry.as_array().unwrap(), "Test", &mut added);
                    Ok(())
                }).unwrap();
            }
            tx.commit().unwrap();
            let mut stmt = conn.prepare("SELECT term, reading, definition, tags, COALESCE(lookup_rules, ''), score FROM entries ORDER BY term").unwrap();
            let rows: Vec<(String, String, Value, String, String, i64)> = stmt
                .query_map([], |r| {
                    let definition: String = r.get(2)?;
                    Ok((r.get(0)?, r.get(1)?, serde_json::from_str(&definition).unwrap(), r.get(3)?, r.get(4)?, r.get(5)?))
                })
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            (added, rows)
        };
        let parsed = import(false);
        let raw = import(true);
        assert_eq!(raw.0, 3);
        assert_eq!(raw.1.len(), 2, "the empty term is skipped");
        assert_eq!(raw, parsed);
    }

    #[test]
    fn stardict_companions_are_imported_as_one_dictionary() {
        let paths = ["one.ifo", "one.idx.gz", "one.dict.dz", "two.json", "three.ifo", "three.idx", "three.dict"];
        assert_eq!(unique_dictionary_paths(paths.map(String::from).to_vec()), ["one.ifo", "two.json", "three.ifo"]);
    }

    #[test]
    fn desktop_database_import_preserves_lookup_metadata_and_rolls_back_failure() {
        let path = std::env::temp_dir().join(format!("setsuna-db-import-{}-{}.db", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let mut source = Connection::open(&path).unwrap();
        crate::core::database::ensure_canonical_schema(&mut source).unwrap();
        source.execute_batch(r#"
            INSERT INTO entries(term,reading,definition,dict_name,tags,lookup_rules,score) VALUES ('食べる','たべる','[{"type":"structured-content","content":{"tag":"span","content":"eat"}}]','PC','common','v1',42);
            INSERT INTO frequencies(term,reading,value,display_value,dict_name) VALUES ('食べる','たべる',12,'12','PC freq');
            INSERT INTO pitches(term,reading,position,dict_name) VALUES ('食べる','たべる',2,'PC pitch');
            INSERT INTO pronunciations(term,reading,ipa,tags,dict_name) VALUES ('食べる','たべる','tabe','test','PC IPA');
            INSERT INTO dictionary_meta(title,revision,index_url,is_updatable) VALUES ('PC','2026','https://example.invalid/index.json',1);
        "#).unwrap();
        drop(source);
        let mut target = Connection::open_in_memory().unwrap();
        crate::core::database::ensure_canonical_schema(&mut target).unwrap();
        target.execute_batch("INSERT INTO entries(term,definition,dict_name) VALUES ('old','preserved','PC'); CREATE TRIGGER reject_import BEFORE INSERT ON entries WHEN NEW.term='食べる' BEGIN SELECT RAISE(ABORT,'test failure'); END;").unwrap();
        assert!(import_database(&mut target, path.to_str().unwrap()).is_err());
        assert_eq!(target.query_row("SELECT term FROM entries", [], |r| r.get::<_, String>(0)).unwrap(), "old");
        target.execute_batch("DROP TRIGGER reject_import").unwrap();
        target.execute_batch("INSERT INTO frequencies(term,dict_name,value) VALUES ('stale','PC',99); INSERT INTO entries(term,definition,dict_name) VALUES ('unrelated','keep','Other');").unwrap();
        assert_eq!(import_database(&mut target, path.to_str().unwrap()).unwrap(), 5);
        assert_eq!(target.query_row("SELECT COUNT(*) FROM frequencies WHERE dict_name='PC'", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(target.query_row("SELECT COUNT(*) FROM entries WHERE dict_name='Other'", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        let found = crate::dictionary_engine::scan_cursor_in_db(&target, "食べた", 0).unwrap();
        assert_eq!(found.word, "食べた");
        let entry = &found.entries[0];
        assert_eq!(entry.term, "食べる");
        assert!(entry.definition.contains("structured-content"));
        assert_eq!(entry.score, 42);
        assert_eq!(entry.frequencies[0].value, 12);
        assert_eq!(entry.pitches[0].position, 2);
        assert_eq!(entry.pronunciations[0].ipa, "tabe");
        let wire = serde_json::to_value(found).unwrap();
        assert_eq!(wire["match_start"], 0);
        assert_eq!(wire["match_len"], 3);
        assert!(wire["entries"][0]["definition"].is_string());
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn yomitan_import_preserves_grammar_separately_from_display_tags_and_score() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::core::database::ensure_canonical_schema(&mut db).unwrap();
        let tx = db.transaction().unwrap();
        let row = serde_json::json!(["食べる", "たべる", "common", "v1", 42, ["eat"], 1, "popular"]);
        let mut added = 0;
        import_yomitan_bank_entry(&tx, "term_bank_1.json", row.as_array().unwrap(), "Test", &mut added);
        tx.commit().unwrap();
        let entry: (String, String, i64) = db.query_row("SELECT tags, lookup_rules, score FROM entries", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
        assert_eq!(entry, ("common popular".into(), "v1".into(), 42));
        assert_eq!(added, 1);
    }

    #[test]
    fn kanji_bank_import_keeps_meanings() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::core::database::ensure_canonical_schema(&mut db).unwrap();
        let tx = db.transaction().unwrap();
        let bank = r#"[["亜", "ア", "つ.ぐ", "jouyou", ["Asia", "rank next", "come after", "-ous"], {"freq": "1509", "grade": "8", "jlpt": "1"}]]"#;
        let mut added = 0;
        stream_json_array(Cursor::new(bank.as_bytes()), |entry| {
            import_yomitan_bank_entry(&tx, "kanji_bank_1.json", entry.as_array().unwrap(), "KANJIDIC (English)", &mut added);
            Ok(())
        })
        .unwrap();
        tx.commit().unwrap();
        let (reading, definition): (String, String) = db
            .query_row("SELECT reading, definition FROM entries WHERE term = '亜'", [], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap();
        assert_eq!(reading, "ア つ.ぐ");
        assert_eq!(definition, r#"["Asia","rank next","come after","-ous"]"#);
    }

    #[test]
    fn streams_nested_entries_without_materializing_the_document() {
        let json = br#"{
            "title": "Large dictionary",
            "entries": [
                {"term": "alpha", "definition": "first"},
                ["beta", "second"]
            ]
        }"#;
        let mut entries = Vec::new();
        let count = stream_json_dictionary(Cursor::new(json), |item| {
            if let StreamedJsonItem::Entry(value) = item {
                entries.push(value);
            }
            Ok(())
        })
        .unwrap();

        assert_eq!(count, 3);
        assert_eq!(entries.len(), 2);
        assert_eq!(
            entries[0].get("term").and_then(Value::as_str),
            Some("alpha")
        );
        assert_eq!(entries[1].get(0).and_then(Value::as_str), Some("beta"));
    }

    #[test]
    fn database_insert_errors_abort_the_import_transaction() {
        let db = Connection::open_in_memory().unwrap();
        let transaction = begin_import_transaction(&db).unwrap();
        insert_entry(&transaction, "missing-table", "", "definition", "test", "");

        let error = commit_import_transaction(transaction).unwrap_err();
        assert!(error.contains("Database write error"));
    }

    #[test]
    fn import_transaction_waits_for_existing_writer() {
        let path = std::env::temp_dir().join(format!(
            "setsuna-import-lock-test-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let holder = Connection::open(&path).unwrap();
        holder
            .execute("CREATE TABLE values_table (value INTEGER)", [])
            .unwrap();
        holder.execute_batch("BEGIN IMMEDIATE").unwrap();

        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            holder.execute_batch("COMMIT").unwrap();
        });

        let db = Connection::open(&path).unwrap();
        db.busy_timeout(Duration::from_millis(50)).unwrap();
        let transaction = begin_import_transaction(&db).unwrap();
        transaction
            .execute("INSERT INTO values_table (value) VALUES (1)", [])
            .unwrap();
        transaction.commit().unwrap();
        release.join().unwrap();
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn startup_repair_rebuilds_indexes_an_interrupted_import_left_out() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::core::database::ensure_canonical_schema(&mut db).unwrap();
        db.execute("INSERT INTO entries (term, reading, definition, dict_name) VALUES ('冴える', 'さえる', '[]', 'JMdict')", []).unwrap();
        db.execute_batch("DROP INDEX idx_term; DROP INDEX idx_pitch_reading;").unwrap();
        assert!(!crate::core::database::schema_is_current(&db));

        let mut steps = Vec::new();
        assert!(repair_schema(&mut db, &mut |percent, status| steps.push((percent, status.to_string()))).unwrap());
        assert!(crate::core::database::schema_is_current(&db));
        assert_eq!(steps.last().unwrap(), &(100.0, "Done".to_string()));
        assert!(steps.windows(2).all(|w| w[0].0 <= w[1].0), "progress only grows");

        // Healthy database: nothing to do, nothing shown.
        let mut again = Vec::new();
        assert!(!repair_schema(&mut db, &mut |percent, status| again.push((percent, status.to_string()))).unwrap());
        assert!(again.is_empty());
    }

    #[test]
    fn startup_repair_of_an_empty_database_is_silent() {
        let mut db = Connection::open_in_memory().unwrap();
        let mut steps = 0;
        assert!(repair_schema(&mut db, &mut |_, _| steps += 1).unwrap());
        assert_eq!(steps, 0);
        assert!(crate::core::database::schema_is_current(&db));
    }

    #[test]
    fn yomitan_dexie_prefix_detection_handles_bom_and_whitespace() {
        assert!(is_yomitan_dexie_prefix(
            r#"{"formatName":"dexie","formatVersion":1,"data":{}}"#
        ));
        assert!(is_yomitan_dexie_prefix(
            "  {\n  \"formatName\" : \"dexie\",\n  \"formatVersion\": 1\n}"
        ));
        assert!(!is_yomitan_dexie_prefix(r#"{"title":"Normal Dict","entries":[]}"#));
        assert!(!is_yomitan_dexie_prefix(r#"[{"term":"foo","definition":"bar"}]"#));
        assert!(!is_yomitan_dexie_prefix(r#"{"formatName":"other"}"#));
    }

    #[test]
    fn yomitan_dexie_json_streams_all_tables_and_replaces_existing_dicts() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::core::database::ensure_canonical_schema(&mut db).unwrap();
        // Seed an unrelated dictionary (must survive), an older revision sharing downloadUrl
        // (must be replaced), and stale rows for the same dictionary title (must be replaced).
        db.execute_batch(
            r#"
            INSERT INTO entries(term, reading, definition, dict_name, tags)
                VALUES ('keep', '', '["ok"]', 'Unrelated Dict', '');
            INSERT INTO entries(term, reading, definition, dict_name, tags)
                VALUES ('old-rev', '', '["stale"]', 'JMdict [2026-01-01]', '');
            INSERT INTO dictionary_meta(title, revision, format, index_url, download_url, is_updatable)
                VALUES ('JMdict [2026-01-01]', '2026-01-01', 3, 'https://example.invalid/index.json', 'https://example.invalid/jmdict.zip', 1);
            INSERT INTO entries(term, reading, definition, dict_name, tags)
                VALUES ('dup-before', '', '["old"]', 'JMdict [2026-12-07]', '');
            "#,
        )
        .unwrap();

        let dexie_json = concat!(
            "\u{feff}",
            r#"{
                "formatName": "dexie",
                "formatVersion": 1,
                "data": {
                    "databaseName": "dict",
                    "databaseVersion": 6,
                    "tables": [
                        {"name": "dictionaries", "rowCount": 2},
                        {"name": "kanji", "rowCount": 1},
                        {"name": "kanjiMeta", "rowCount": 1},
                        {"name": "media", "rowCount": 1},
                        {"name": "tagMeta", "rowCount": 1},
                        {"name": "termMeta", "rowCount": 3},
                        {"name": "terms", "rowCount": 3}
                    ],
                    "data": [
                        {
                            "tableName": "dictionaries",
                            "inbound": false,
                            "rows": [
                                {
                                    "$": [1, {
                                        "title": "JMdict [2026-12-07]",
                                        "revision": "JMdict.2026-12-07",
                                        "version": 3,
                                        "isUpdatable": true,
                                        "indexUrl": "https://example.invalid/index.json",
                                        "downloadUrl": "https://example.invalid/jmdict.zip"
                                    }],
                                    "$types": {"$": {"": "arrayNonindexKeys"}}
                                },
                                {
                                    "$": [2, {
                                        "title": "KANJIDIC",
                                        "revision": "2026",
                                        "version": 3
                                    }]
                                }
                            ]
                        },
                        {
                            "tableName": "kanji",
                            "inbound": false,
                            "rows": [
                                {
                                    "$": [1, {
                                        "character": "食",
                                        "onyomi": "ショク",
                                        "kunyomi": "た.べる",
                                        "tags": "jouyou",
                                        "meanings": ["eat", "food"],
                                        "dictionary": "KANJIDIC"
                                    }]
                                }
                            ]
                        },
                        {
                            "tableName": "kanjiMeta",
                            "inbound": false,
                            "rows": [
                                {
                                    "$": [1, {
                                        "character": "食",
                                        "mode": "freq",
                                        "data": 328,
                                        "dictionary": "KANJIDIC"
                                    }]
                                }
                            ]
                        },
                        {
                            "tableName": "media",
                            "inbound": true,
                            "rows": [
                                {"dictionary": "JMdict [2026-12-07]", "path": "a.avif", "content": "AAAA"}
                            ]
                        },
                        {
                            "tableName": "tagMeta",
                            "inbound": false,
                            "rows": [
                                {"$": [1, {"name": "v1", "notes": "Ichidan verb", "dictionary": "JMdict [2026-12-07]"}]}
                            ]
                        },
                        {
                            "tableName": "termMeta",
                            "inbound": false,
                            "rows": [
                                {
                                    "$": [1, {
                                        "expression": "食べる",
                                        "mode": "freq",
                                        "data": {"reading": "たべる", "frequency": {"value": 150, "displayValue": "150"}},
                                        "dictionary": "JMdict [2026-12-07]"
                                    }]
                                },
                                {
                                    "$": [2, {
                                        "expression": "食べる",
                                        "mode": "pitch",
                                        "data": {"reading": "たべる", "pitches": [{"position": 2}]},
                                        "dictionary": "JMdict [2026-12-07]"
                                    }]
                                },
                                {
                                    "expression": "食べる",
                                    "mode": "ipa",
                                    "data": {"reading": "たべる", "transcriptions": [{"ipa": "tabeɾɯ", "tags": ["jp"]}]},
                                    "dictionary": "JMdict [2026-12-07]"
                                }
                            ]
                        },
                        {
                            "tableName": "terms",
                            "inbound": true,
                            "rows": [
                                {
                                    "expression": "食べる",
                                    "reading": "たべる",
                                    "definitionTags": "v1 vt",
                                    "rules": "v1",
                                    "score": 1999800,
                                    "glossary": [{"type": "structured-content", "content": {"tag": "span", "content": "to eat"}}],
                                    "sequence": 1358280,
                                    "termTags": "common",
                                    "dictionary": "JMdict [2026-12-07]",
                                    "id": 1,
                                    "$types": {"glossary": "arrayNonindexKeys"}
                                },
                                {
                                    "$": [2, {
                                        "expression": "先駆者",
                                        "reading": "せんくしゃ",
                                        "definitionTags": null,
                                        "termTags": "",
                                        "rules": null,
                                        "score": -200.5,
                                        "glossary": ["пионер"],
                                        "dictionary": "JMdict [2026-12-07]"
                                    }]
                                },
                                {
                                    "expression": "",
                                    "reading": "",
                                    "glossary": [],
                                    "dictionary": "JMdict [2026-12-07]"
                                }
                            ]
                        }
                    ]
                }
            }"#
        );

        let mut progress_statuses = Vec::new();
        let added = import_yomitan_dexie_reader(
            &mut db,
            Cursor::new(dexie_json.as_bytes()),
            "yomitan-dictionaries.json",
            |_label, _dicts, _cur, _tot, _words, status| {
                progress_statuses.push(status.to_string());
            },
        )
        .unwrap();
        assert_eq!(added, 7);
        assert!(progress_statuses.iter().any(|s| s == "Streaming Yomitan JSON..."));
        assert_eq!(progress_statuses.last().map(String::as_str), Some("Saving dictionary..."));

        // Unrelated dictionary survived; stale revision & old duplicate rows are gone.
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM entries WHERE dict_name = 'Unrelated Dict'", [], |r| r.get::<_, i64>(0)).unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM entries WHERE dict_name = 'JMdict [2026-01-01]'", [], |r| r.get::<_, i64>(0)).unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM entries WHERE term = 'dup-before'", [], |r| r.get::<_, i64>(0)).unwrap(),
            0
        );

        // End-to-end lookup verifies grammar rules, score, structured-content, freq, pitch, and IPA.
        let found = crate::dictionary_engine::scan_cursor_in_db(&db, "食べた", 0).unwrap();
        assert_eq!(found.word, "食べた");
        let entry = &found.entries[0];
        assert_eq!(entry.term, "食べる");
        assert_eq!(entry.reading, "たべる");
        assert_eq!(entry.tags, "v1 vt common");
        assert_eq!(entry.score, 1999800);
        assert!(entry.definition.contains("structured-content"));
        assert_eq!(entry.frequencies[0].value, 150);
        assert_eq!(entry.pitches[0].position, 2);
        assert_eq!(entry.pronunciations[0].ipa, "tabeɾɯ");

        // Kanji and kanji frequency imported too.
        let (k_reading, k_def): (String, String) = db
            .query_row(
                "SELECT reading, definition FROM entries WHERE term = '食' AND dict_name = 'KANJIDIC'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(k_reading, "ショク た.べる");
        assert_eq!(k_def, r#"["eat","food"]"#);
        assert_eq!(
            db.query_row("SELECT value FROM frequencies WHERE term = '食'", [], |r| r.get::<_, i64>(0)).unwrap(),
            328
        );

        // Metadata updated for auto-updates.
        let (rev, url): (String, String) = db
            .query_row(
                "SELECT revision, download_url FROM dictionary_meta WHERE title = 'JMdict [2026-12-07]'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(rev, "JMdict.2026-12-07");
        assert_eq!(url, "https://example.invalid/jmdict.zip");
    }

    #[test]
    #[ignore = "Manual benchmark against a real multi-GB Yomitan Dexie export via SETSUNA_TEST_DEXIE_JSON"]
    fn benchmark_real_yomitan_dexie_export() {
        let json_path = std::env::var("SETSUNA_TEST_DEXIE_JSON")
            .expect("Set SETSUNA_TEST_DEXIE_JSON to a real yomitan-dictionaries-*.json file");
        assert!(looks_like_yomitan_dexie_json(&json_path).unwrap());

        let db_path = std::env::temp_dir().join(format!(
            "setsuna-dexie-bench-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let started = Instant::now();
        let mut db = Connection::open(&db_path).unwrap();
        crate::core::database::ensure_canonical_schema(&mut db).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = OFF;
             PRAGMA temp_store = MEMORY;
             PRAGMA cache_size = -131072;",
        )
        .unwrap();
        drop_import_indexes(&db).unwrap();

        let file = File::open(&json_path).unwrap();
        let added = import_yomitan_dexie_reader(&mut db, file, "bench.json", |_, _, _, _, _, _| {})
            .unwrap();
        rebuild_import_indexes(&db).unwrap();
        let elapsed = started.elapsed();

        let mut stmt = db
            .prepare("SELECT dict_name, COUNT(*) FROM entries GROUP BY dict_name ORDER BY COUNT(*) DESC")
            .unwrap();
        let counts: Vec<(String, i64)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let meta_count: i64 = db
            .query_row("SELECT COUNT(*) FROM dictionary_meta", [], |r| r.get(0))
            .unwrap();
        eprintln!(
            "Imported {added} entries across {meta_count} dictionaries in {:.2}s: {:?}",
            elapsed.as_secs_f64(),
            counts
        );
        assert!(added > 0);
        assert!(meta_count > 0);

        // Quick lookup sanity check on the real imported data.
        let found = crate::dictionary_engine::scan_cursor_in_db(&db, "先駆者", 0).unwrap();
        assert_eq!(found.word, "先駆者");
        assert!(!found.entries.is_empty());

        drop(stmt);
        drop(db);
        let _ = std::fs::remove_file(&db_path);
        let _ = std::fs::remove_file(format!("{}-wal", db_path.display()));
        let _ = std::fs::remove_file(format!("{}-shm", db_path.display()));
    }
}
