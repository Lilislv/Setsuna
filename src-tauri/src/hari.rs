//! Built-in Hari (針) VN text hooker powered by the bundled native Frida 16.x worker (`hari-engine`).
//!
//! Runs the bundled `hari-engine` binary directly (zero Electron, zero Node.js, zero external runtime),
//! communicating over stdin/stdout NDJSON pipes with zero external window and zero WebSocket setup.
//! Scripts are synced automatically from `0xDC00/scripts` (base) and `Lilislv/sdfdsfs` (custom overrides).

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use sysinfo::{ProcessesToUpdate, System};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::AsyncWriteExt;

const MAX_LOGS: usize = 120;

const SCRIPT_REPO_OFFICIAL_URLS: &[&str] = &[
    "https://github.com/0xDC00/scripts/archive/refs/heads/main.zip",
    "https://codeload.github.com/0xDC00/scripts/zip/refs/heads/main",
];
const SCRIPT_REPO_CUSTOM_URLS: &[&str] = &[
    "https://github.com/Lilislv/sdfdsfs/archive/refs/heads/main.zip",
    "https://codeload.github.com/Lilislv/sdfdsfs/zip/refs/heads/main",
];
const SCRIPT_REPO_OFFICIAL_HEAD_URL: &str =
    "https://api.github.com/repos/0xDC00/scripts/commits/main";
const SCRIPT_REPO_CUSTOM_HEAD_URL: &str =
    "https://api.github.com/repos/Lilislv/sdfdsfs/commits/main";
const AUTO_SYNC_COOLDOWN_MS: u64 = 30 * 60 * 1000;
const BASELINE_RESYNC_AGE_MS: u64 = 12 * 60 * 60 * 1000;

fn engine_exe_name() -> &'static str {
    #[cfg(target_os = "windows")]
    return "hari-engine.exe";
    #[cfg(not(target_os = "windows"))]
    return "hari-engine";
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HariLogEntry {
    pub level: String,
    pub message: String,
    pub at: u64,
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HariTargetRequest {
    pub tab_id: i64,
    pub enabled: bool,
    pub exe_name: String,
    pub exe_path: Option<String>,
    pub script_path: String,
    pub script_name: Option<String>,
    pub runtime: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HariStatusSnapshot {
    pub state: String,
    pub tab_id: Option<i64>,
    pub exe_name: Option<String>,
    pub script_path: Option<String>,
    pub script_name: Option<String>,
    pub pid: Option<u32>,
    pub error: Option<String>,
    pub engine_path: Option<String>,
    pub scripts_dir: Option<String>,
    pub runtime_installed: bool,
    pub script_count: usize,
    pub downloading: bool,
    pub logs: Vec<HariLogEntry>,
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HariScriptItem {
    pub key: String,
    pub name: String,
    pub relative_path: String,
    pub full_path: String,
    pub category: String,
    pub favorite: bool,
    pub emulator: String,
}

struct WorkerProcess {
    child: Child,
    stdin: ChildStdin,
    engine_bin: PathBuf,
    scripts_dir: PathBuf,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct AttachedSession {
    pid: u32,
    script_full_path: PathBuf,
    runtime: String,
    tab_id: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct SnapshotKey {
    state: String,
    tab_id: Option<i64>,
    exe_name: Option<String>,
    script_path: Option<String>,
    pid: Option<u32>,
    error: Option<String>,
    runtime_installed: bool,
    script_count: usize,
    downloading: bool,
}

struct HariInner {
    desired: Option<HariTargetRequest>,
    state: String,
    pid: Option<u32>,
    error: Option<String>,
    attached: Option<AttachedSession>,
    worker: Option<WorkerProcess>,
    logs: VecDeque<HariLogEntry>,
    last_attach_attempt: Option<Instant>,
    cached_script_count: Option<usize>,
    last_emitted_key: Option<SnapshotKey>,
}

impl Default for HariInner {
    fn default() -> Self {
        Self {
            desired: None,
            state: "disabled".to_string(),
            pid: None,
            error: None,
            attached: None,
            worker: None,
            logs: VecDeque::new(),
            last_attach_attempt: None,
            cached_script_count: None,
            last_emitted_key: None,
        }
    }
}

#[derive(Default)]
pub struct HariState {
    inner: Mutex<HariInner>,
    downloading: AtomicBool,
}

// ---------------------------------------------------------------------------
// Directory & native engine resolution
// ---------------------------------------------------------------------------

fn hari_root_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("hari");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn resolve_engine_bin(app: &AppHandle) -> Option<PathBuf> {
    let bin = engine_exe_name();
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join("bin").join(bin));
        candidates.push(res_dir.join(bin));
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join("bin").join(bin));
            candidates.push(parent.join(bin));
            // Dev mode fallback (target/debug or target/release -> src-tauri/bin)
            if let Some(p2) = parent.parent() {
                candidates.push(p2.join("bin").join(bin));
                if let Some(p3) = p2.parent() {
                    candidates.push(p3.join("bin").join(bin));
                }
            }
        }
    }

    if let Ok(root) = hari_root_dir(app) {
        candidates.push(root.join("bin").join(bin));
        candidates.push(root.join(bin));
    }

    candidates.into_iter().find(|p| p.is_file())
}

fn resolve_data_dir(app: &AppHandle) -> Option<PathBuf> {
    hari_root_dir(app).ok().map(|r| r.join("data"))
}

fn resolve_scripts_dir(app: &AppHandle) -> Option<PathBuf> {
    resolve_data_dir(app).map(|d| d.join("scripts"))
}

fn resolve_script_file(scripts_dir: Option<&Path>, raw_script: &str) -> Option<PathBuf> {
    let trimmed = raw_script.trim();
    if trimmed.is_empty() {
        return None;
    }
    let direct = PathBuf::from(trimmed);
    if direct.is_absolute() {
        return direct.is_file().then_some(direct);
    }
    if let Some(dir) = scripts_dir {
        let joined = dir.join(trimmed);
        if joined.is_file() {
            return Some(joined);
        }
        let needle = trimmed.replace('\\', "/").to_lowercase();
        for item in collect_script_files(dir) {
            if item.0 == needle {
                return Some(item.2);
            }
        }
    }
    None
}

fn collect_script_files_recursive(
    dir: &Path,
    prefix: &str,
    out: &mut Vec<(String, String, PathBuf, String)>,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if path.is_dir() {
            let lower_dir = name.to_lowercase();
            if lower_dir == ".git" || lower_dir == "charsets" || lower_dir == "node_modules" {
                continue;
            }
            let next_prefix = if prefix.is_empty() {
                name.to_string()
            } else {
                format!("{prefix}/{name}")
            };
            collect_script_files_recursive(&path, &next_prefix, out);
            continue;
        }
        if !path.is_file() {
            continue;
        }
        let lower = name.to_lowercase();
        if !lower.ends_with(".js") || lower.starts_with("lib") {
            continue;
        }
        let rel = if prefix.is_empty() {
            name.to_string()
        } else {
            format!("{prefix}/{name}")
        };
        let category = if prefix.is_empty() {
            "script".to_string()
        } else {
            prefix.to_string()
        };
        out.push((rel.to_lowercase(), rel, path, category));
    }
}

fn collect_script_files(scripts_dir: &Path) -> Vec<(String, String, PathBuf, String)> {
    let mut out = Vec::new();
    collect_script_files_recursive(scripts_dir, "", &mut out);
    out
}

fn count_scripts(scripts_dir: Option<&Path>) -> usize {
    scripts_dir.map(|d| collect_script_files(d).len()).unwrap_or(0)
}

fn script_display_name(raw_path: &str) -> String {
    Path::new(raw_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(raw_path)
        .trim_end_matches(".js")
        .to_string()
}

fn read_favorites(data_dir: &Path) -> Vec<String> {
    let p = data_dir.join("custom-favorites.json");
    fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.replace('\\', "/").to_lowercase())
        .collect()
}

fn write_favorites(data_dir: &Path, list: &[String]) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    let p = data_dir.join("custom-favorites.json");
    let tmp = data_dir.join("custom-favorites.json.tmp");
    let body = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    fs::write(&tmp, body).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &p).map_err(|e| e.to_string())?;
    Ok(())
}

fn read_emulators(data_dir: &Path) -> HashMap<String, String> {
    let p = data_dir.join("custom-emulators.json");
    fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str::<HashMap<String, String>>(&s).ok())
        .unwrap_or_default()
        .into_iter()
        .map(|(k, v)| (k.replace('\\', "/").to_lowercase(), v))
        .collect()
}

fn write_emulators(data_dir: &Path, map: &HashMap<String, String>) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    let p = data_dir.join("custom-emulators.json");
    let tmp = data_dir.join("custom-emulators.json.tmp");
    let body = serde_json::to_string_pretty(map).map_err(|e| e.to_string())?;
    fs::write(&tmp, body).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &p).map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Process matching
// ---------------------------------------------------------------------------

fn normalize_exe_name(raw: &str) -> String {
    Path::new(raw.trim())
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(raw.trim())
        .to_lowercase()
}

fn find_matching_pid(exe_name: &str, exe_path: Option<&str>) -> Option<u32> {
    let target_name = normalize_exe_name(exe_name);
    let target_stem = target_name.strip_suffix(".exe").unwrap_or(&target_name);
    let target_path = exe_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.replace('/', "\\").to_lowercase());

    if target_name.is_empty() && target_path.is_none() {
        return None;
    }

    let mut sys = System::new();
    sys.refresh_processes(ProcessesToUpdate::All, true);

    let mut fallback_pid: Option<u32> = None;
    for process in sys.processes().values() {
        let p_name = process.name().to_string_lossy().to_lowercase();
        let p_stem = p_name.strip_suffix(".exe").unwrap_or(&p_name);
        let p_path = process
            .exe()
            .map(|p| p.to_string_lossy().replace('/', "\\").to_lowercase());

        if let (Some(ref want_path), Some(ref got_path)) = (&target_path, &p_path) {
            if want_path == got_path {
                return Some(process.pid().as_u32());
            }
        }
        if !target_name.is_empty() && (p_name == target_name || p_stem == target_stem) {
            if fallback_pid.is_none() {
                fallback_pid = Some(process.pid().as_u32());
            }
        }
    }
    fallback_pid
}

fn is_pid_alive(pid: u32) -> bool {
    #[cfg(windows)]
    if let Some(alive) = pid_alive_fast(pid) {
        return alive;
    }
    let mut sys = System::new();
    let target = sysinfo::Pid::from_u32(pid);
    sys.refresh_processes(ProcessesToUpdate::Some(&[target]), true);
    sys.process(target).is_some()
}

#[cfg(windows)]
fn pid_alive_fast(pid: u32) -> Option<bool> {
    use winapi::um::handleapi::CloseHandle;
    use winapi::um::processthreadsapi::{GetExitCodeProcess, OpenProcess};
    use winapi::um::winnt::PROCESS_QUERY_LIMITED_INFORMATION;
    const STILL_ACTIVE: u32 = 259;
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(handle, &mut code) != 0;
        CloseHandle(handle);
        ok.then_some(code == STILL_ACTIVE)
    }
}

#[cfg(windows)]
fn exe_name_running(exe_name: &str) -> Option<bool> {
    use winapi::um::handleapi::{CloseHandle, INVALID_HANDLE_VALUE};
    use winapi::um::tlhelp32::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    let target = normalize_exe_name(exe_name);
    let target_stem = target.strip_suffix(".exe").unwrap_or(&target).to_string();
    if target_stem.is_empty() {
        return None;
    }
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut found = false;
        let mut more = Process32FirstW(snapshot, &mut entry) != 0;
        while more {
            let len = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..len]).to_lowercase();
            if name == target || name.strip_suffix(".exe").unwrap_or(&name) == target_stem {
                found = true;
                break;
            }
            more = Process32NextW(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
        Some(found)
    }
}

/// Skip background polling when there is nothing actionable to retry.
fn watcher_tick_idle(inner: &HariInner) -> bool {
    let Some(desired) = inner.desired.as_ref() else {
        return true;
    };
    if !desired.enabled {
        return true;
    }
    match (inner.attached.as_ref(), inner.state.as_str()) {
        // Static missing states don't resolve on their own — re-evaluated on target/script changes.
        (_, "disabled" | "runtime_missing" | "script_not_found") => true,
        #[cfg(windows)]
        (Some(current), "connected") => pid_alive_fast(current.pid).unwrap_or(false),
        #[cfg(windows)]
        (None, "exe_not_open") => {
            let name = if desired.exe_name.trim().is_empty() {
                desired
                    .exe_path
                    .as_deref()
                    .map(normalize_exe_name)
                    .unwrap_or_default()
            } else {
                desired.exe_name.clone()
            };
            exe_name_running(&name) == Some(false)
        }
        _ => false,
    }
}

// ---------------------------------------------------------------------------
// Snapshot & logging
// ---------------------------------------------------------------------------

fn push_log(inner: &mut HariInner, app: &AppHandle, level: &str, message: impl Into<String>) {
    let entry = HariLogEntry {
        level: level.to_string(),
        message: message.into(),
        at: now_ms(),
    };
    inner.logs.push_back(entry.clone());
    while inner.logs.len() > MAX_LOGS {
        inner.logs.pop_front();
    }
    let _ = app.emit("hari://log", entry);
}

fn snapshot_key(snap: &HariStatusSnapshot) -> SnapshotKey {
    SnapshotKey {
        state: snap.state.clone(),
        tab_id: snap.tab_id,
        exe_name: snap.exe_name.clone(),
        script_path: snap.script_path.clone(),
        pid: snap.pid,
        error: snap.error.clone(),
        runtime_installed: snap.runtime_installed,
        script_count: snap.script_count,
        downloading: snap.downloading,
    }
}

fn build_snapshot(app: &AppHandle, state: &HariState, inner: &mut HariInner) -> HariStatusSnapshot {
    let engine_bin = resolve_engine_bin(app);
    let scripts_dir = resolve_scripts_dir(app);
    let script_count = match inner.cached_script_count {
        Some(n) => n,
        None => {
            let n = count_scripts(scripts_dir.as_deref());
            inner.cached_script_count = Some(n);
            n
        }
    };
    let desired = inner.desired.as_ref();
    HariStatusSnapshot {
        state: inner.state.clone(),
        tab_id: desired.map(|d| d.tab_id),
        exe_name: desired
            .map(|d| d.exe_name.clone())
            .filter(|s| !s.is_empty()),
        script_path: desired
            .map(|d| d.script_path.clone())
            .filter(|s| !s.is_empty()),
        script_name: desired.and_then(|d| {
            d.script_name
                .clone()
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    if d.script_path.is_empty() {
                        None
                    } else {
                        Some(script_display_name(&d.script_path))
                    }
                })
        }),
        pid: inner.pid,
        error: inner.error.clone(),
        engine_path: engine_bin.as_ref().map(|p| p.display().to_string()),
        scripts_dir: scripts_dir.as_ref().map(|p| p.display().to_string()),
        runtime_installed: engine_bin.is_some(),
        script_count,
        downloading: state.downloading.load(Ordering::SeqCst),
        logs: inner.logs.iter().cloned().collect(),
    }
}

fn emit_status_if_changed(
    app: &AppHandle,
    inner: &mut HariInner,
    snapshot: &HariStatusSnapshot,
    force: bool,
) {
    let key = snapshot_key(snapshot);
    if force || inner.last_emitted_key.as_ref() != Some(&key) {
        inner.last_emitted_key = Some(key);
        let _ = app.emit("hari://status", snapshot);
    }
}

// ---------------------------------------------------------------------------
// Headless native Frida worker process management
// ---------------------------------------------------------------------------

#[cfg(target_os = "windows")]
fn attach_kill_on_close(child: &Child) {
    use std::os::windows::io::AsRawHandle;
    use std::sync::OnceLock;
    use winapi::um::jobapi2::{AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject};
    use winapi::um::winnt::{
        JobObjectExtendedLimitInformation, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    static JOB: OnceLock<usize> = OnceLock::new();
    let job = *JOB.get_or_init(|| unsafe {
        let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
        if job.is_null() {
            return 0;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &mut info as *mut _ as *mut _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        job as usize
    });
    if job != 0 {
        unsafe {
            AssignProcessToJobObject(job as _, child.as_raw_handle() as _);
        }
    }
}

fn send_worker_command(worker: &mut WorkerProcess, payload: &Value) -> Result<(), String> {
    let mut line = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    line.push('\n');
    worker
        .stdin
        .write_all(line.as_bytes())
        .and_then(|_| worker.stdin.flush())
        .map_err(|e| format!("Failed writing to Hari engine: {e}"))
}

fn stop_worker_inner(inner: &mut HariInner) {
    inner.attached = None;
    inner.pid = None;
    if let Some(mut worker) = inner.worker.take() {
        let _ = send_worker_command(&mut worker, &json!({ "cmd": "quit" }));
        drop(worker.stdin);
        let _ = worker.child.kill();
        let _ = worker.child.wait();
    }
}

fn ensure_worker(
    app: &AppHandle,
    inner: &mut HariInner,
    engine_bin: &Path,
    scripts_dir: &Path,
) -> Result<(), String> {
    let need_spawn = match inner.worker.as_mut() {
        Some(w) => {
            let alive = matches!(w.child.try_wait(), Ok(None));
            !alive || w.engine_bin != engine_bin || w.scripts_dir != scripts_dir
        }
        None => true,
    };
    if !need_spawn {
        return Ok(());
    }
    stop_worker_inner(inner);

    if !engine_bin.is_file() {
        return Err(format!("Hari engine not found at {}", engine_bin.display()));
    }
    let storage_file = hari_root_dir(app)?.join("local-storage.json");

    let mut cmd = Command::new(engine_bin);
    cmd.env("HARI_SCRIPTS_DIR", scripts_dir)
        .env("HARI_STORAGE_FILE", &storage_file)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = engine_bin.parent() {
        cmd.current_dir(dir);
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start Hari engine ({}): {e}", engine_bin.display()))?;
    #[cfg(target_os = "windows")]
    attach_kill_on_close(&child);

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Hari engine stdin unavailable".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Hari engine stdout unavailable".to_string())?;
    let stderr = child.stderr.take();

    let app_out = app.clone();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line_res in reader.lines() {
            let Ok(line) = line_res else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                if let Some(state) = app_out.try_state::<HariState>() {
                    if let Ok(mut inner) = state.inner.lock() {
                        push_log(&mut inner, &app_out, "info", trimmed);
                    }
                }
                continue;
            };
            handle_worker_event(&app_out, val);
        }
    });

    if let Some(stderr) = stderr {
        let app_err = app.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line_res in reader.lines() {
                let Ok(line) = line_res else { break };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Some(state) = app_err.try_state::<HariState>() {
                    if let Ok(mut inner) = state.inner.lock() {
                        push_log(&mut inner, &app_err, "warn", trimmed);
                    }
                }
            }
        });
    }

    inner.worker = Some(WorkerProcess {
        child,
        stdin,
        engine_bin: engine_bin.to_path_buf(),
        scripts_dir: scripts_dir.to_path_buf(),
    });
    Ok(())
}

fn handle_worker_event(app: &AppHandle, event: Value) {
    let Some(state) = app.try_state::<HariState>() else {
        return;
    };
    let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
    match kind {
        "text" => {
            let text = event.get("text").and_then(Value::as_str).unwrap_or("");
            if text.is_empty() {
                return;
            }
            let furigana = event.get("furigana").cloned();
            let tab_id = state
                .inner
                .lock()
                .ok()
                .and_then(|g| g.desired.as_ref().filter(|d| d.enabled).map(|d| d.tab_id));
            if let Some(tid) = tab_id {
                let _ = app.emit(
                    "hari://text",
                    json!({
                        "tabId": tid,
                        "text": text,
                        "furigana": furigana,
                    }),
                );
            }
        }
        "attached" => {
            let pid = event.get("pid").and_then(Value::as_u64).map(|v| v as u32);
            let script_path = event.get("scriptPath").and_then(Value::as_str).unwrap_or("");
            if let Ok(mut inner) = state.inner.lock() {
                if inner.desired.as_ref().map(|d| d.enabled).unwrap_or(false) {
                    inner.state = "connected".to_string();
                    inner.pid = pid;
                    inner.error = None;
                    if let (Some(p), Some(d)) = (pid, inner.desired.as_ref()) {
                        inner.attached = Some(AttachedSession {
                            pid: p,
                            script_full_path: PathBuf::from(script_path),
                            runtime: d.runtime.clone().unwrap_or_else(|| "qjs".to_string()),
                            tab_id: d.tab_id,
                        });
                    }
                    push_log(
                        &mut inner,
                        app,
                        "info",
                        format!("[Hari] Connected (PID {})", pid.unwrap_or(0)),
                    );
                }
                let snap = build_snapshot(app, &state, &mut inner);
                emit_status_if_changed(app, &mut inner, &snap, true);
            }
        }
        "detached" => {
            let reason = event
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("detached");
            if let Ok(mut inner) = state.inner.lock() {
                inner.attached = None;
                inner.pid = None;
                if let Some(d) = inner.desired.as_ref() {
                    if d.enabled {
                        if reason == "application-requested" {
                            if inner.state == "connected" {
                                inner.state = "exe_not_open".to_string();
                            }
                        } else {
                            inner.state = "exe_not_open".to_string();
                            inner.error = None;
                        }
                    } else {
                        inner.state = "disabled".to_string();
                    }
                } else {
                    inner.state = "disabled".to_string();
                }
                let snap = build_snapshot(app, &state, &mut inner);
                emit_status_if_changed(app, &mut inner, &snap, false);
            }
        }
        "error" => {
            let code = event.get("code").and_then(Value::as_str).unwrap_or("");
            let msg = event
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Hari hook error");
            if let Ok(mut inner) = state.inner.lock() {
                inner.attached = None;
                inner.pid = None;
                push_log(&mut inner, app, "error", format!("[Hari] {msg}"));
                if inner.desired.as_ref().map(|d| d.enabled).unwrap_or(false) {
                    inner.state = match code {
                        "SCRIPT_NOT_FOUND" | "LOADER_NOT_FOUND" => "script_not_found".to_string(),
                        "ENGINE_INIT_FAILED" => "runtime_missing".to_string(),
                        _ => "error".to_string(),
                    };
                    inner.error = Some(msg.to_string());
                }
                let snap = build_snapshot(app, &state, &mut inner);
                emit_status_if_changed(app, &mut inner, &snap, true);
            }
        }
        "log" => {
            let level = event.get("level").and_then(Value::as_str).unwrap_or("info");
            let msg = event.get("message").and_then(Value::as_str).unwrap_or("");
            if !msg.is_empty() {
                if let Ok(mut inner) = state.inner.lock() {
                    push_log(&mut inner, app, level, msg);
                }
            }
        }
        "ready" => {
            let ver = event
                .get("fridaVersion")
                .and_then(Value::as_str)
                .unwrap_or("");
            if let Ok(mut inner) = state.inner.lock() {
                let label = if ver.is_empty() {
                    "[Hari] Native engine ready".to_string()
                } else {
                    format!("[Hari] Native engine ready (Frida {ver})")
                };
                push_log(&mut inner, app, "info", label);
            }
        }
        _ => {}
    }
}

fn evaluate_and_apply(app: &AppHandle, state: &HariState, force_retry: bool) -> HariStatusSnapshot {
    let mut inner = match state.inner.lock() {
        Ok(g) => g,
        Err(e) => e.into_inner(),
    };

    let Some(desired) = inner.desired.clone() else {
        if inner.attached.is_some() {
            if let Some(w) = inner.worker.as_mut() {
                let _ = send_worker_command(w, &json!({ "cmd": "detach" }));
            }
            inner.attached = None;
            inner.pid = None;
        }
        inner.state = "disabled".to_string();
        inner.error = None;
        let snap = build_snapshot(app, state, &mut inner);
        emit_status_if_changed(app, &mut inner, &snap, force_retry);
        return snap;
    };

    if !desired.enabled {
        if inner.attached.is_some() || inner.state == "connecting" {
            if let Some(w) = inner.worker.as_mut() {
                let _ = send_worker_command(w, &json!({ "cmd": "detach" }));
            }
            inner.attached = None;
            inner.pid = None;
        }
        inner.state = "disabled".to_string();
        inner.error = None;
        let snap = build_snapshot(app, state, &mut inner);
        emit_status_if_changed(app, &mut inner, &snap, force_retry);
        return snap;
    }

    let Some(engine_bin) = resolve_engine_bin(app) else {
        inner.attached = None;
        inner.pid = None;
        inner.state = "runtime_missing".to_string();
        inner.error = None;
        let snap = build_snapshot(app, state, &mut inner);
        emit_status_if_changed(app, &mut inner, &snap, force_retry);
        return snap;
    };

    let scripts_dir = resolve_scripts_dir(app);
    let Some(script_full_path) = resolve_script_file(scripts_dir.as_deref(), &desired.script_path)
    else {
        if inner.attached.is_some() {
            if let Some(w) = inner.worker.as_mut() {
                let _ = send_worker_command(w, &json!({ "cmd": "detach" }));
            }
            inner.attached = None;
            inner.pid = None;
        }
        inner.state = "script_not_found".to_string();
        inner.error = None;
        let snap = build_snapshot(app, state, &mut inner);
        emit_status_if_changed(app, &mut inner, &snap, force_retry);
        return snap;
    };

    let Some(scripts_root) = scripts_dir.filter(|d| d.join("libLoader.js").is_file()) else {
        inner.attached = None;
        inner.pid = None;
        inner.state = "script_not_found".to_string();
        inner.error = Some("libLoader.js not found in scripts folder".to_string());
        let snap = build_snapshot(app, state, &mut inner);
        emit_status_if_changed(app, &mut inner, &snap, force_retry);
        return snap;
    };

    let runtime = desired.runtime.clone().unwrap_or_else(|| "qjs".to_string());

    if let Some(cur) = inner.attached.clone() {
        if cur.script_full_path == script_full_path
            && cur.runtime == runtime
            && is_pid_alive(cur.pid)
        {
            if inner.state != "connected" {
                inner.state = "connected".to_string();
                inner.pid = Some(cur.pid);
                inner.error = None;
                let snap = build_snapshot(app, state, &mut inner);
                emit_status_if_changed(app, &mut inner, &snap, true);
                return snap;
            }
            return build_snapshot(app, state, &mut inner);
        }
    }

    let Some(pid) = find_matching_pid(&desired.exe_name, desired.exe_path.as_deref()) else {
        if inner.attached.is_some() {
            if let Some(w) = inner.worker.as_mut() {
                let _ = send_worker_command(w, &json!({ "cmd": "detach" }));
            }
            inner.attached = None;
            inner.pid = None;
        }
        inner.state = "exe_not_open".to_string();
        inner.error = None;
        let snap = build_snapshot(app, state, &mut inner);
        emit_status_if_changed(app, &mut inner, &snap, force_retry);
        return snap;
    };

    if !force_retry {
        if let Some(last) = inner.last_attach_attempt {
            if inner.state == "connecting" && last.elapsed() < Duration::from_secs(6) {
                return build_snapshot(app, state, &mut inner);
            }
            if inner.state == "error" && last.elapsed() < Duration::from_secs(8) {
                return build_snapshot(app, state, &mut inner);
            }
        }
    }

    inner.last_attach_attempt = Some(Instant::now());
    if let Err(err) = ensure_worker(app, &mut inner, &engine_bin, &scripts_root) {
        push_log(&mut inner, app, "error", format!("[Hari] {err}"));
        inner.state = "error".to_string();
        inner.error = Some(err);
        let snap = build_snapshot(app, state, &mut inner);
        emit_status_if_changed(app, &mut inner, &snap, true);
        return snap;
    }

    let attach_cmd = json!({
        "cmd": "attach",
        "pid": pid,
        "exeName": desired.exe_name,
        "scriptPath": script_full_path.to_string_lossy(),
        "scriptsDir": scripts_root.to_string_lossy(),
        "runtime": runtime,
        "tabId": desired.tab_id,
    });
    if let Some(worker) = inner.worker.as_mut() {
        if let Err(err) = send_worker_command(worker, &attach_cmd) {
            push_log(&mut inner, app, "error", format!("[Hari] {err}"));
            stop_worker_inner(&mut inner);
            inner.state = "error".to_string();
            inner.error = Some(err);
            let snap = build_snapshot(app, state, &mut inner);
            emit_status_if_changed(app, &mut inner, &snap, true);
            return snap;
        }
    }

    inner.state = "connecting".to_string();
    inner.pid = Some(pid);
    inner.error = None;
    let snap = build_snapshot(app, state, &mut inner);
    emit_status_if_changed(app, &mut inner, &snap, true);
    snap
}

/// Background watcher that auto-attaches when a bound game .exe launches and detects exits.
pub fn start_watcher(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(2));
        let Some(state) = app.try_state::<HariState>() else {
            continue;
        };
        let should_tick = state
            .inner
            .lock()
            .map(|g| !watcher_tick_idle(&g))
            .unwrap_or(false);
        if !should_tick || state.downloading.load(Ordering::SeqCst) {
            continue;
        }
        evaluate_and_apply(&app, &state, false);
    });
}

/// Stops the native Frida worker cleanly when Setsuna exits.
pub fn shutdown(app: &AppHandle) {
    if let Some(state) = app.try_state::<HariState>() {
        if let Ok(mut inner) = state.inner.lock() {
            stop_worker_inner(&mut inner);
        }
    }
}

// ---------------------------------------------------------------------------
// Resilient GitHub script sync (retries + HTTP/1.1 fallback + spawn_blocking)
// ---------------------------------------------------------------------------

fn emit_download(app: &AppHandle, phase: &str, downloaded: u64, total: u64, message: &str) {
    let _ = app.emit(
        "hari://download",
        json!({
            "phase": phase,
            "downloaded": downloaded,
            "total": total,
            "message": message,
        }),
    );
}

async fn download_once(
    app: &AppHandle,
    url: &str,
    dest: &Path,
    phase: &str,
    label: &str,
    force_http1: bool,
) -> Result<(), String> {
    let mut builder = crate::http_client::builder()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(45))
        .timeout(Duration::from_secs(180));
    if force_http1 {
        builder = builder.http1_only();
    }
    let client = builder.build().map_err(|e| e.to_string())?;
    let mut resp = client
        .get(url)
        .header("User-Agent", "Setsuna-Hari")
        .send()
        .await
        .map_err(|e| format!("GitHub ({label}): {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("GitHub HTTP {} ({label})", resp.status()));
    }
    let total = resp.content_length().unwrap_or(0);
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = dest.with_extension("part");
    let mut out = tokio::fs::File::create(&tmp)
        .await
        .map_err(|e| format!("Cannot create {}: {e}", tmp.display()))?;
    let mut done: u64 = 0;
    let mut last_emit = Instant::now();
    emit_download(app, phase, 0, total, label);
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("GitHub ({label}): {e}"))?
    {
        out.write_all(&chunk).await.map_err(|e| e.to_string())?;
        done += chunk.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(250) {
            last_emit = Instant::now();
            emit_download(app, phase, done, total, label);
        }
    }
    out.flush().await.map_err(|e| e.to_string())?;
    drop(out);
    if dest.exists() {
        let _ = fs::remove_file(dest);
    }
    fs::rename(&tmp, dest).map_err(|e| e.to_string())?;
    emit_download(app, phase, done, total.max(done), label);
    Ok(())
}

async fn download_with_retries(
    app: &AppHandle,
    urls: &[&str],
    dest: &Path,
    phase: &str,
    label: &str,
) -> Result<(), String> {
    let attempts: [(usize, bool, u64); 3] = [
        (0, false, 0),
        (0, true, 1200),
        (urls.len().saturating_sub(1), true, 2500),
    ];
    let mut last_err = String::new();
    for (idx, (url_idx, force_http1, delay_ms)) in attempts.into_iter().enumerate() {
        if delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        }
        let url = urls[url_idx.min(urls.len() - 1)];
        let status_label = if idx == 0 {
            label.to_string()
        } else {
            format!("{label} ({}/3)", idx + 1)
        };
        match download_once(app, url, dest, phase, &status_label, force_http1).await {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = err;
            }
        }
    }
    Err(last_err)
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn extract_zip_strip_root(
    zip_path: &Path,
    dest_dir: &Path,
    strip_first_component: bool,
    manifest: Option<&mut HashMap<String, Value>>,
    source_id: &str,
) -> Result<(), String> {
    let file = File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("Invalid zip archive: {e}"))?;
    let mut manifest = manifest;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let Some(enclosed) = entry.enclosed_name().map(|p| p.to_path_buf()) else {
            continue;
        };
        let rel: PathBuf = if strip_first_component {
            let mut comps = enclosed.components();
            let _ = comps.next();
            comps.as_path().to_path_buf()
        } else {
            enclosed
        };
        if rel.as_os_str().is_empty() {
            continue;
        }
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if rel_str.starts_with(".git/") || rel_str == ".git" {
            continue;
        }
        let target = dest_dir.join(&rel);
        if entry.is_dir() {
            fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut out = File::create(&target).map_err(|e| e.to_string())?;
        std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
        drop(out);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Some(mode) = entry.unix_mode() {
                let _ = fs::set_permissions(&target, fs::Permissions::from_mode(mode));
            }
        }
        if let Some(map) = manifest.as_deref_mut() {
            if let Ok(digest) = sha256_file(&target) {
                map.insert(rel_str, json!({ "source": source_id, "hash": digest }));
            }
        }
    }
    Ok(())
}

#[derive(Clone, Serialize, Deserialize, Debug, Default, PartialEq, Eq)]
struct RepoHeadMeta {
    sha: String,
    #[serde(default)]
    etag: Option<String>,
}

enum RepoHeadCheck {
    NotModified,
    Head(RepoHeadMeta),
    Unavailable,
}

#[derive(Clone, Debug, Default)]
struct ScriptManifestMeta {
    updated_at: u64,
    checked_at: u64,
    official_head: Option<RepoHeadMeta>,
    custom_head: Option<RepoHeadMeta>,
}

struct ScriptSyncOutcome {
    script_count: usize,
    added_count: usize,
    updated_count: usize,
    added_names: Vec<String>,
    warning: Option<String>,
}

fn read_manifest_meta(data_dir: &Path) -> ScriptManifestMeta {
    let manifest_path = data_dir.join("custom-sources.json");
    let Ok(raw) = fs::read_to_string(&manifest_path) else {
        return ScriptManifestMeta::default();
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return ScriptManifestMeta::default();
    };
    let parse_u64 = |v: Option<&Value>| -> u64 {
        v.and_then(|x| x.as_u64().or_else(|| x.as_str()?.parse::<u64>().ok()))
            .unwrap_or(0)
    };
    let parse_head = |key: &str| -> Option<RepoHeadMeta> {
        let obj = val.get("repoHeads")?.get(key)?;
        let sha = obj.get("sha")?.as_str()?.trim().to_string();
        if sha.is_empty() {
            return None;
        }
        let etag = obj
            .get("etag")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Some(RepoHeadMeta { sha, etag })
    };
    ScriptManifestMeta {
        updated_at: parse_u64(val.get("updatedAt")),
        checked_at: parse_u64(val.get("checkedAt")),
        official_head: parse_head("official"),
        custom_head: parse_head("Lilislv"),
    }
}

fn write_manifest_check_meta(
    data_dir: &Path,
    checked_at: u64,
    official_head: Option<&RepoHeadMeta>,
    custom_head: Option<&RepoHeadMeta>,
) {
    let manifest_path = data_dir.join("custom-sources.json");
    let mut val = fs::read_to_string(&manifest_path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({ "version": 1, "files": {} }));
    if let Some(obj) = val.as_object_mut() {
        obj.insert("checkedAt".to_string(), json!(checked_at));
        let mut heads = obj
            .get("repoHeads")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        if let Some(h) = official_head {
            heads.insert("official".to_string(), json!(h));
        }
        if let Some(h) = custom_head {
            heads.insert("Lilislv".to_string(), json!(h));
        }
        if !heads.is_empty() {
            obj.insert("repoHeads".to_string(), Value::Object(heads));
        }
    }
    let tmp = manifest_path.with_extension("json.tmp");
    if let Ok(text) = serde_json::to_string_pretty(&val) {
        if fs::write(&tmp, text).is_ok() {
            let _ = fs::rename(&tmp, &manifest_path);
        }
    }
}

fn compute_script_sync_diff(
    prev_files: &HashMap<String, String>,
    new_files: &HashMap<String, Value>,
) -> (Vec<String>, usize) {
    let mut added: Vec<String> = Vec::new();
    let mut updated = 0usize;
    for (rel, meta) in new_files {
        let lower = rel.to_lowercase();
        if !lower.ends_with(".js") || lower == "libloader.js" || lower == "libtranslate.js" {
            continue;
        }
        let new_hash = meta.get("hash").and_then(|v| v.as_str()).unwrap_or("");
        match prev_files.get(rel) {
            None => added.push(script_display_name(rel)),
            Some(old_hash) if !new_hash.is_empty() && old_hash != new_hash => {
                updated += 1;
            }
            _ => {}
        }
    }
    added.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
    (added, updated)
}

fn should_skip_auto_check(
    scripts_ready: bool,
    force_check: bool,
    checked_at: u64,
    now: u64,
) -> bool {
    scripts_ready && !force_check && checked_at > 0 && now.saturating_sub(checked_at) < AUTO_SYNC_COOLDOWN_MS
}

async fn fetch_repo_head(url: &str, prev_etag: Option<&str>) -> RepoHeadCheck {
    for force_http1 in [false, true] {
        let mut builder = crate::http_client::builder()
            .connect_timeout(Duration::from_secs(8))
            .read_timeout(Duration::from_secs(12))
            .timeout(Duration::from_secs(15));
        if force_http1 {
            builder = builder.http1_only();
        }
        let Ok(client) = builder.build() else {
            continue;
        };
        let mut req = client
            .get(url)
            .header("User-Agent", "Setsuna-Hari")
            .header("Accept", "application/vnd.github.sha");
        if let Some(etag) = prev_etag.filter(|s| !s.trim().is_empty()) {
            req = req.header("If-None-Match", etag.trim());
        }
        let Ok(resp) = req.send().await else {
            continue;
        };
        if resp.status() == reqwest::StatusCode::NOT_MODIFIED {
            return RepoHeadCheck::NotModified;
        }
        if !resp.status().is_success() {
            return RepoHeadCheck::Unavailable;
        }
        let etag = resp
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let Ok(body) = resp.text().await else {
            continue;
        };
        let sha = body.trim().to_string();
        if sha.len() >= 16 && sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return RepoHeadCheck::Head(RepoHeadMeta { sha, etag });
        }
        return RepoHeadCheck::Unavailable;
    }
    RepoHeadCheck::Unavailable
}

async fn sync_scripts_into_data_dir(
    app: &AppHandle,
    data_dir: &Path,
    official_head: Option<RepoHeadMeta>,
    custom_head: Option<RepoHeadMeta>,
    silent: bool,
) -> Result<ScriptSyncOutcome, String> {
    fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    let job_dir = hari_root_dir(app)?.join("tmp-sync");
    let _ = fs::remove_dir_all(&job_dir);
    fs::create_dir_all(&job_dir).map_err(|e| e.to_string())?;

    let official_zip = job_dir.join("official.zip");
    let custom_zip = job_dir.join("custom.zip");

    download_with_retries(
        app,
        SCRIPT_REPO_OFFICIAL_URLS,
        &official_zip,
        "scripts",
        "0xDC00/scripts",
    )
    .await?;

    let custom_warning = match download_with_retries(
        app,
        SCRIPT_REPO_CUSTOM_URLS,
        &custom_zip,
        "scripts",
        "Lilislv/sdfdsfs",
    )
    .await
    {
        Ok(()) => None,
        Err(err) => Some(err),
    };

    if !silent {
        emit_download(app, "extract", 0, 100, "Extracting scripts…");
    }

    let data_dir_owned = data_dir.to_path_buf();
    let job_dir_owned = job_dir.clone();
    let has_custom = custom_warning.is_none() && custom_zip.is_file();
    let official_head_owned = official_head;
    let custom_head_owned = if has_custom { custom_head } else { None };

    let (count, added_names, updated_count) =
        tokio::task::spawn_blocking(move || -> Result<(usize, Vec<String>, usize), String> {
            let target_scripts = data_dir_owned.join("scripts");
            let manifest_path = data_dir_owned.join("custom-sources.json");
            let prev_val = fs::read_to_string(&manifest_path)
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok());
            let prev_files: HashMap<String, String> = prev_val
                .as_ref()
                .and_then(|v| v.get("files")?.as_object().cloned())
                .map(|obj| {
                    obj.into_iter()
                        .filter_map(|(k, v)| Some((k, v.get("hash")?.as_str()?.to_string())))
                        .collect()
                })
                .unwrap_or_default();

            fs::create_dir_all(&target_scripts).map_err(|e| e.to_string())?;
            for (rel, old_hash) in &prev_files {
                let p = target_scripts.join(rel);
                if p.is_file() {
                    if let Ok(cur_hash) = sha256_file(&p) {
                        if &cur_hash == old_hash {
                            let _ = fs::remove_file(&p);
                        }
                    }
                }
            }

            let mut new_manifest_files: HashMap<String, Value> = HashMap::new();
            extract_zip_strip_root(
                &official_zip,
                &target_scripts,
                true,
                Some(&mut new_manifest_files),
                "official",
            )?;
            if has_custom {
                extract_zip_strip_root(
                    &custom_zip,
                    &target_scripts,
                    true,
                    Some(&mut new_manifest_files),
                    "Lilislv",
                )?;
            }

            for required in ["libLoader.js", "libTranslate.js"] {
                if !target_scripts.join(required).is_file() {
                    return Err(format!(
                        "Missing required runtime script after sync: {required}"
                    ));
                }
            }

            let (added_names, updated_count) =
                compute_script_sync_diff(&prev_files, &new_manifest_files);
            let now = now_ms();

            let mut repo_heads = prev_val
                .as_ref()
                .and_then(|v| v.get("repoHeads")?.as_object().cloned())
                .unwrap_or_default();
            if let Some(h) = official_head_owned {
                repo_heads.insert("official".to_string(), json!(h));
            }
            if let Some(h) = custom_head_owned {
                repo_heads.insert("Lilislv".to_string(), json!(h));
            }

            let manifest_json = json!({
                "version": 1,
                "updatedAt": format!("{now}"),
                "checkedAt": now,
                "repoHeads": repo_heads,
                "sources": [
                    { "id": "official", "url": "https://github.com/0xDC00/scripts.git" },
                    { "id": "Lilislv", "url": "https://github.com/Lilislv/sdfdsfs.git" }
                ],
                "files": new_manifest_files,
            });
            let tmp_manifest = manifest_path.with_extension("json.tmp");
            fs::write(
                &tmp_manifest,
                serde_json::to_string_pretty(&manifest_json).map_err(|e| e.to_string())?,
            )
            .map_err(|e| e.to_string())?;
            fs::rename(&tmp_manifest, &manifest_path).map_err(|e| e.to_string())?;

            let _ = fs::remove_dir_all(&job_dir_owned);
            Ok((
                collect_script_files(&target_scripts).len(),
                added_names,
                updated_count,
            ))
        })
        .await
        .map_err(|e| e.to_string())??;

    emit_download(app, "done", 100, 100, &format!("{count} scripts ready"));
    let added_count = added_names.len();
    let _ = app.emit(
        "hari://scripts-updated",
        json!({
            "scriptCount": count,
            "addedCount": added_count,
            "updatedCount": updated_count,
            "addedNames": added_names.iter().take(12).cloned().collect::<Vec<_>>(),
            "auto": silent,
            "at": now_ms(),
        }),
    );

    Ok(ScriptSyncOutcome {
        script_count: count,
        added_count,
        updated_count,
        added_names,
        warning: custom_warning,
    })
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn hari_get_status(
    app: AppHandle,
    state: State<'_, HariState>,
) -> Result<HariStatusSnapshot, String> {
    let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
    Ok(build_snapshot(&app, &state, &mut inner))
}

#[tauri::command]
pub fn hari_sync_target(
    app: AppHandle,
    state: State<'_, HariState>,
    target: Option<HariTargetRequest>,
) -> Result<HariStatusSnapshot, String> {
    {
        let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
        inner.desired = target;
    }
    Ok(evaluate_and_apply(&app, &state, true))
}

#[tauri::command]
pub fn hari_detach(
    app: AppHandle,
    state: State<'_, HariState>,
) -> Result<HariStatusSnapshot, String> {
    {
        let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
        if let Some(d) = inner.desired.as_mut() {
            d.enabled = false;
        }
    }
    Ok(evaluate_and_apply(&app, &state, true))
}

#[tauri::command]
pub fn hari_list_scripts(
    app: AppHandle,
    state: State<'_, HariState>,
) -> Result<Vec<HariScriptItem>, String> {
    let Some(data_dir) = resolve_data_dir(&app) else {
        return Ok(Vec::new());
    };
    let scripts_dir = data_dir.join("scripts");
    if !scripts_dir.is_dir() {
        if let Ok(mut inner) = state.inner.lock() {
            inner.cached_script_count = Some(0);
        }
        return Ok(Vec::new());
    }

    let favorites: HashSet<String> = read_favorites(&data_dir).into_iter().collect();
    let emulators = read_emulators(&data_dir);

    let mut items: Vec<HariScriptItem> = collect_script_files(&scripts_dir)
        .into_iter()
        .map(|(key, rel, full, category)| {
            let favorite = favorites.contains(&key);
            let emulator = emulators
                .get(&key)
                .cloned()
                .unwrap_or_else(|| "Auto".to_string());
            let name = script_display_name(&rel);
            HariScriptItem {
                key,
                name,
                relative_path: rel,
                full_path: full.display().to_string(),
                category,
                favorite,
                emulator,
            }
        })
        .collect();

    if let Ok(mut inner) = state.inner.lock() {
        inner.cached_script_count = Some(items.len());
    }

    items.sort_by(|a, b| {
        b.favorite
            .cmp(&a.favorite)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(items)
}

#[tauri::command]
pub fn hari_toggle_favorite(app: AppHandle, script_key: String) -> Result<bool, String> {
    let data_dir =
        resolve_data_dir(&app).ok_or_else(|| "Hari data directory unavailable".to_string())?;
    let key = script_key.replace('\\', "/").to_lowercase();
    let mut favs = read_favorites(&data_dir);
    let is_now_fav = if let Some(pos) = favs.iter().position(|x| x == &key) {
        favs.remove(pos);
        false
    } else {
        favs.push(key);
        true
    };
    write_favorites(&data_dir, &favs)?;
    Ok(is_now_fav)
}

#[tauri::command]
pub fn hari_set_script_emulator(
    app: AppHandle,
    script_key: String,
    emulator: String,
) -> Result<(), String> {
    let data_dir =
        resolve_data_dir(&app).ok_or_else(|| "Hari data directory unavailable".to_string())?;
    let key = script_key.replace('\\', "/").to_lowercase();
    let mut map = read_emulators(&data_dir);
    if emulator.is_empty() || emulator == "Auto" {
        map.remove(&key);
    } else {
        map.insert(key, emulator);
    }
    write_emulators(&data_dir, &map)
}

#[tauri::command]
pub async fn hari_update_scripts(
    app: AppHandle,
    state: State<'_, HariState>,
) -> Result<Value, String> {
    if state.downloading.swap(true, Ordering::SeqCst) {
        return Err("Update already in progress".to_string());
    }
    let data_dir =
        resolve_data_dir(&app).ok_or_else(|| "Hari data directory unavailable".to_string())?;

    let (off_check, cust_check) = tokio::join!(
        fetch_repo_head(SCRIPT_REPO_OFFICIAL_HEAD_URL, None),
        fetch_repo_head(SCRIPT_REPO_CUSTOM_HEAD_URL, None),
    );
    let official_head = match off_check {
        RepoHeadCheck::Head(h) => Some(h),
        _ => None,
    };
    let custom_head = match cust_check {
        RepoHeadCheck::Head(h) => Some(h),
        _ => None,
    };

    let res = sync_scripts_into_data_dir(&app, &data_dir, official_head, custom_head, false).await;
    state.downloading.store(false, Ordering::SeqCst);
    match res {
        Ok(outcome) => {
            if let Ok(mut inner) = state.inner.lock() {
                inner.cached_script_count = Some(outcome.script_count);
                if let Some(ref w) = outcome.warning {
                    push_log(
                        &mut inner,
                        &app,
                        "warn",
                        format!("[Hari] Partial script sync: {w}"),
                    );
                }
            }
            let snap = evaluate_and_apply(&app, &state, true);
            Ok(json!({
                "scriptCount": outcome.script_count,
                "addedCount": outcome.added_count,
                "updatedCount": outcome.updated_count,
                "addedNames": outcome.added_names.into_iter().take(12).collect::<Vec<_>>(),
                "status": snap,
                "warning": outcome.warning,
            }))
        }
        Err(err) => {
            emit_download(&app, "idle", 0, 0, "");
            if let Ok(mut inner) = state.inner.lock() {
                push_log(
                    &mut inner,
                    &app,
                    "error",
                    format!("[Hari] Script sync failed: {err}"),
                );
            }
            Err(err)
        }
    }
}

/// Lightweight background check for new scripts in `0xDC00/scripts` and `Lilislv/sdfdsfs`.
/// Uses GitHub commit SHA + ETag (`304 Not Modified`) with a 30-minute cooldown so it never
/// downloads ZIP archives or consumes rate limits unless a repo actually has a new commit.
#[tauri::command]
pub async fn hari_check_scripts_update(
    app: AppHandle,
    state: State<'_, HariState>,
    force_check: Option<bool>,
) -> Result<Value, String> {
    let force = force_check.unwrap_or(false);
    let data_dir =
        resolve_data_dir(&app).ok_or_else(|| "Hari data directory unavailable".to_string())?;
    let scripts_dir = data_dir.join("scripts");
    let scripts_ready = scripts_dir.join("libLoader.js").is_file()
        && scripts_dir.join("libTranslate.js").is_file();

    let meta = read_manifest_meta(&data_dir);
    let now = now_ms();
    if should_skip_auto_check(scripts_ready, force, meta.checked_at, now) {
        return Ok(json!({
            "checked": false,
            "updated": false,
            "reason": "cooldown",
        }));
    }

    if state.downloading.swap(true, Ordering::SeqCst) {
        return Ok(json!({
            "checked": false,
            "updated": false,
            "reason": "busy",
        }));
    }

    let (off_check, cust_check) = tokio::join!(
        fetch_repo_head(
            SCRIPT_REPO_OFFICIAL_HEAD_URL,
            meta.official_head.as_ref().and_then(|h| h.etag.as_deref()),
        ),
        fetch_repo_head(
            SCRIPT_REPO_CUSTOM_HEAD_URL,
            meta.custom_head.as_ref().and_then(|h| h.etag.as_deref()),
        ),
    );

    let (next_off, off_changed) = match off_check {
        RepoHeadCheck::NotModified => (meta.official_head.clone(), false),
        RepoHeadCheck::Head(h) => {
            let changed = match meta.official_head.as_ref() {
                Some(prev) => prev.sha != h.sha,
                None => !scripts_ready || now.saturating_sub(meta.updated_at) >= BASELINE_RESYNC_AGE_MS,
            };
            (Some(h), changed)
        }
        RepoHeadCheck::Unavailable => (meta.official_head.clone(), false),
    };

    let (next_cust, cust_changed) = match cust_check {
        RepoHeadCheck::NotModified => (meta.custom_head.clone(), false),
        RepoHeadCheck::Head(h) => {
            let changed = match meta.custom_head.as_ref() {
                Some(prev) => prev.sha != h.sha,
                None => !scripts_ready || now.saturating_sub(meta.updated_at) >= BASELINE_RESYNC_AGE_MS,
            };
            (Some(h), changed)
        }
        RepoHeadCheck::Unavailable => (meta.custom_head.clone(), false),
    };

    if scripts_ready && !off_changed && !cust_changed {
        write_manifest_check_meta(&data_dir, now, next_off.as_ref(), next_cust.as_ref());
        state.downloading.store(false, Ordering::SeqCst);
        return Ok(json!({
            "checked": true,
            "updated": false,
            "reason": "up_to_date",
        }));
    }

    let res = sync_scripts_into_data_dir(&app, &data_dir, next_off, next_cust, true).await;
    state.downloading.store(false, Ordering::SeqCst);
    match res {
        Ok(outcome) => {
            if let Ok(mut inner) = state.inner.lock() {
                inner.cached_script_count = Some(outcome.script_count);
                push_log(
                    &mut inner,
                    &app,
                    "info",
                    format!(
                        "[Hari] Auto-synced scripts: +{} new, ~{} updated ({} total)",
                        outcome.added_count, outcome.updated_count, outcome.script_count
                    ),
                );
                if let Some(ref w) = outcome.warning {
                    push_log(
                        &mut inner,
                        &app,
                        "warn",
                        format!("[Hari] Partial auto-sync: {w}"),
                    );
                }
            }
            let snap = evaluate_and_apply(&app, &state, true);
            Ok(json!({
                "checked": true,
                "updated": true,
                "scriptCount": outcome.script_count,
                "addedCount": outcome.added_count,
                "updatedCount": outcome.updated_count,
                "addedNames": outcome.added_names.into_iter().take(12).collect::<Vec<_>>(),
                "status": snap,
                "warning": outcome.warning,
            }))
        }
        Err(err) => {
            // Back off cleanly on transient network/GitHub failures (no retry flood).
            write_manifest_check_meta(&data_dir, now, meta.official_head.as_ref(), meta.custom_head.as_ref());
            emit_download(&app, "idle", 0, 0, "");
            if let Ok(mut inner) = state.inner.lock() {
                push_log(
                    &mut inner,
                    &app,
                    "warn",
                    format!("[Hari] Background script auto-sync skipped: {err}"),
                );
            }
            Ok(json!({
                "checked": true,
                "updated": false,
                "reason": "error",
                "error": err,
            }))
        }
    }
}

#[tauri::command]
pub fn hari_clear_logs(
    app: AppHandle,
    state: State<'_, HariState>,
) -> Result<HariStatusSnapshot, String> {
    let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
    inner.logs.clear();
    Ok(build_snapshot(&app, &state, &mut inner))
}

// ---------------------------------------------------------------------------
// Native crosshair drag-and-drop window picker
// ---------------------------------------------------------------------------

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HariPickedWindow {
    pub pid: u32,
    pub exe_name: String,
    pub exe_path: String,
    pub window_title: String,
    pub icon: Option<String>,
}

#[cfg(target_os = "windows")]
fn inspect_window_under_cursor(
    self_pid: u32,
    sys: &mut System,
) -> Option<(u32, String, String, String)> {
    use winapi::shared::windef::POINT;
    use winapi::um::winuser::{
        GetAncestor, GetCursorPos, GetWindowTextW, GetWindowThreadProcessId, WindowFromPoint,
        GA_ROOT,
    };

    let mut pt = POINT { x: 0, y: 0 };
    unsafe {
        if GetCursorPos(&mut pt) == 0 {
            return None;
        }
        let mut hwnd = WindowFromPoint(pt);
        if hwnd.is_null() {
            return None;
        }
        let root = GetAncestor(hwnd, GA_ROOT);
        if !root.is_null() {
            hwnd = root;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 || pid == self_pid {
            return None;
        }
        let mut title_buf = [0u16; 256];
        let title_len = GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32);
        let title = if title_len > 0 {
            String::from_utf16_lossy(&title_buf[..title_len as usize])
                .trim()
                .to_string()
        } else {
            String::new()
        };

        let spid = sysinfo::Pid::from_u32(pid);
        sys.refresh_processes(ProcessesToUpdate::Some(&[spid]), true);
        let proc_ref = sys.process(spid)?;
        let exe_name = proc_ref.name().to_string_lossy().to_string();
        if exe_name.is_empty() {
            return None;
        }
        let exe_path = proc_ref
            .exe()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        Some((pid, exe_name, exe_path, title))
    }
}

/// Tracks the cursor while the user holds Left Mouse Button on the crosshair target,
/// emits live `hari://pick-hover` previews, and returns the game window/process on release.
#[tauri::command]
pub async fn hari_pick_window_drag(app: AppHandle) -> Result<Option<HariPickedWindow>, String> {
    #[cfg(target_os = "windows")]
    {
        let app_handle = app.clone();
        tokio::task::spawn_blocking(move || {
            use winapi::um::winuser::{GetAsyncKeyState, VK_ESCAPE, VK_LBUTTON};

            let self_pid = std::process::id();
            let mut sys = System::new();
            let started = Instant::now();
            let mut last_pid: Option<u32> = None;
            let mut last_title = String::new();
            let mut cancelled = false;

            loop {
                if started.elapsed() > Duration::from_secs(30) {
                    cancelled = true;
                    break;
                }
                let esc_down = unsafe { (GetAsyncKeyState(VK_ESCAPE) as u16 & 0x8000) != 0 };
                if esc_down {
                    cancelled = true;
                    break;
                }
                let lmb_down = unsafe { (GetAsyncKeyState(VK_LBUTTON) as u16 & 0x8000) != 0 };
                if !lmb_down {
                    break;
                }

                match inspect_window_under_cursor(self_pid, &mut sys) {
                    Some((pid, exe_name, exe_path, title)) => {
                        if last_pid != Some(pid) || last_title != title {
                            last_pid = Some(pid);
                            last_title = title.clone();
                            let _ = app_handle.emit(
                                "hari://pick-hover",
                                json!({
                                    "pid": pid,
                                    "exeName": exe_name,
                                    "exePath": exe_path,
                                    "windowTitle": title,
                                }),
                            );
                        }
                    }
                    None => {
                        if last_pid.is_some() {
                            last_pid = None;
                            last_title.clear();
                            let _ = app_handle.emit("hari://pick-hover", Value::Null);
                        }
                    }
                }
                std::thread::sleep(Duration::from_millis(35));
            }

            let _ = app_handle.emit("hari://pick-hover", Value::Null);
            if cancelled {
                return Ok(None);
            }
            if let Some((pid, exe_name, exe_path, window_title)) =
                inspect_window_under_cursor(self_pid, &mut sys)
            {
                let icon = if exe_path.is_empty() {
                    None
                } else {
                    crate::get_icon_as_base64(&exe_path)
                };
                return Ok(Some(HariPickedWindow {
                    pid,
                    exe_name,
                    exe_path,
                    window_title,
                    icon,
                }));
            }
            Ok(None)
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_script_sync_diff_tracks_added_and_updated_js() {
        let mut prev = HashMap::new();
        prev.insert("PC_OldGame.js".to_string(), "hash1".to_string());
        prev.insert("PC_Updated.js".to_string(), "hash_old".to_string());
        prev.insert("libLoader.js".to_string(), "lib1".to_string());

        let mut next = HashMap::new();
        next.insert("PC_OldGame.js".to_string(), json!({ "hash": "hash1" }));
        next.insert("PC_Updated.js".to_string(), json!({ "hash": "hash_new" }));
        next.insert("PC_BrandNew.js".to_string(), json!({ "hash": "hash_brand" }));
        next.insert("README.md".to_string(), json!({ "hash": "readme" }));
        next.insert("libLoader.js".to_string(), json!({ "hash": "lib2" }));

        let (added, updated) = compute_script_sync_diff(&prev, &next);
        assert_eq!(added, vec!["PC_BrandNew".to_string()]);
        assert_eq!(updated, 1);
    }

    #[test]
    fn should_skip_auto_check_respects_cooldown_and_missing_files() {
        let now = 10_000_000u64;
        assert!(should_skip_auto_check(true, false, now - 60_000, now));
        assert!(!should_skip_auto_check(true, true, now - 60_000, now));
        assert!(!should_skip_auto_check(false, false, now - 60_000, now));
        assert!(!should_skip_auto_check(
            true,
            false,
            now - AUTO_SYNC_COOLDOWN_MS - 1,
            now
        ));
    }
}
