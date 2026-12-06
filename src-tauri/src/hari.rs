//! Built-in Hari (針) VN text hooker powered by Agent/Frida in headless worker mode (desktop only).
//!
//! Runs `<agentDir>/agent.exe` with `ELECTRON_RUN_AS_NODE=1` and our embedded `hari-worker.cjs`,
//! communicating over stdin/stdout NDJSON pipes with zero external window and zero WebSocket setup.
//! Supports pointing at an existing local Agent / Agent Custom folder OR 1-click downloading the
//! official `0xDC00/agent` runtime + syncing scripts from `0xDC00/scripts` & `Lilislv/sdfdsfs`.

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

const WORKER_SCRIPT_SOURCE: &str = include_str!("hari-worker.cjs");
const MAX_LOGS: usize = 120;

const SCRIPT_REPO_OFFICIAL: &str = "https://github.com/0xDC00/scripts/archive/refs/heads/main.zip";
const SCRIPT_REPO_CUSTOM: &str = "https://github.com/Lilislv/sdfdsfs/archive/refs/heads/main.zip";

fn agent_release_url() -> Option<&'static str> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    return Some("https://github.com/0xDC00/agent/releases/download/nightly/agent-v0.1.4-win32-x64.zip");
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    return Some("https://github.com/0xDC00/agent/releases/download/nightly/agent-v0.1.4-linux-x64.zip");
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    return Some("https://github.com/0xDC00/agent/releases/download/nightly/agent-v0.1.4-darwin-arm64.zip");
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    return Some("https://github.com/0xDC00/agent/releases/download/nightly/agent-v0.1.4-darwin-x64.zip");
    #[allow(unreachable_code)]
    None
}

fn agent_exe_name() -> &'static str {
    #[cfg(target_os = "windows")]
    return "agent.exe";
    #[cfg(not(target_os = "windows"))]
    return "agent";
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
    pub agent_dir: Option<String>,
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

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HariConfig {
    agent_dir: Option<String>,
}

struct WorkerProcess {
    child: Child,
    stdin: ChildStdin,
    agent_dir: PathBuf,
    scripts_dir: PathBuf,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct AttachedSession {
    pid: u32,
    script_full_path: PathBuf,
    runtime: String,
    tab_id: i64,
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
        }
    }
}

#[derive(Default)]
pub struct HariState {
    inner: Mutex<HariInner>,
    downloading: AtomicBool,
}

// ---------------------------------------------------------------------------
// Directory & config helpers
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

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(hari_root_dir(app)?.join("config.json"))
}

fn read_config(app: &AppHandle) -> HariConfig {
    config_path(app)
        .ok()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str::<HariConfig>(&s).ok())
        .unwrap_or_default()
}

fn write_config(app: &AppHandle, cfg: &HariConfig) -> Result<(), String> {
    let path = config_path(app)?;
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    fs::write(&tmp, body).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(())
}

fn find_frida_binding(agent_dir: &Path) -> Option<PathBuf> {
    let candidates = [
        agent_dir.join("resources").join("app").join("build").join("Release").join("frida_binding.node"),
        agent_dir.join("resources").join("app").join("build").join("frida_binding.node"),
        agent_dir.join("build").join("Release").join("frida_binding.node"),
    ];
    candidates.into_iter().find(|p| p.is_file())
}

fn is_valid_agent_dir(dir: &Path) -> bool {
    dir.join(agent_exe_name()).is_file() && find_frida_binding(dir).is_some()
}

fn find_nested_agent_dir(root: &Path) -> Option<PathBuf> {
    if is_valid_agent_dir(root) {
        return Some(root.to_path_buf());
    }
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() && is_valid_agent_dir(&p) {
                return Some(p);
            }
        }
    }
    None
}

fn resolve_agent_dir(app: &AppHandle) -> Option<PathBuf> {
    let cfg = read_config(app);
    if let Some(custom) = cfg.agent_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(custom);
        if let Some(valid) = find_nested_agent_dir(&p) {
            return Some(valid);
        }
    }
    if let Ok(root) = hari_root_dir(app) {
        if let Some(valid) = find_nested_agent_dir(&root.join("agent")) {
            return Some(valid);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            if let Some(valid) = find_nested_agent_dir(&parent.join("agent")) {
                return Some(valid);
            }
        }
    }
    None
}

fn resolve_data_dir(app: &AppHandle, agent_dir: Option<&Path>) -> Option<PathBuf> {
    let cfg = read_config(app);
    // If the user explicitly pointed to an external Agent folder that already has scripts, use its data/ directly
    if cfg.agent_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_some() {
        if let Some(dir) = agent_dir {
            let data = dir.join("data");
            if data.join("scripts").is_dir() {
                return Some(data);
            }
        }
    }
    // Otherwise unify managed scripts under <appData>/hari/data so scripts auto-downloaded
    // before or after engine installation live in one place and are never duplicated.
    hari_root_dir(app).ok().map(|r| r.join("data"))
}

fn resolve_scripts_dir(app: &AppHandle, agent_dir: Option<&Path>) -> Option<PathBuf> {
    resolve_data_dir(app, agent_dir).map(|d| d.join("scripts"))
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
        // Fallback case-insensitive match inside scripts dir for renamed casing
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
    // Returns (lowercase_key, relative_path, full_path, category)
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
    let base = Path::new(raw.trim())
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(raw.trim())
        .to_lowercase();
    base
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

/// Is the process still running? `None` when it cannot be opened (an elevated
/// game, for example): callers fall back to the full sysinfo query.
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

/// Is a process with this .exe name running? A Toolhelp snapshot lists names
/// without opening any process, unlike the sysinfo refresh `find_matching_pid`
/// does (it reads every process's path, memory and times).
#[cfg(windows)]
fn exe_name_running(exe_name: &str) -> Option<bool> {
    use winapi::um::handleapi::{CloseHandle, INVALID_HANDLE_VALUE};
    use winapi::um::tlhelp32::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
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
            let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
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

/// The watcher's tick has nothing to do: still attached to a live game, or
/// still waiting for a game that is not running. The full evaluation reads the
/// config and scripts folder from disk and lists every process, every 2 s.
fn watcher_tick_idle(inner: &HariInner) -> bool {
    let Some(desired) = inner.desired.as_ref() else { return false };
    match (inner.attached.as_ref(), inner.state.as_str()) {
        #[cfg(windows)]
        (Some(current), "connected") => pid_alive_fast(current.pid).unwrap_or(false),
        #[cfg(windows)]
        (None, "exe_not_open") => {
            let name = if desired.exe_name.trim().is_empty() {
                desired.exe_path.as_deref().map(normalize_exe_name).unwrap_or_default()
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

fn build_snapshot(app: &AppHandle, state: &HariState, inner: &HariInner) -> HariStatusSnapshot {
    let agent_dir = resolve_agent_dir(app);
    let scripts_dir = resolve_scripts_dir(app, agent_dir.as_deref());
    let desired = inner.desired.as_ref();
    HariStatusSnapshot {
        state: inner.state.clone(),
        tab_id: desired.map(|d| d.tab_id),
        exe_name: desired.map(|d| d.exe_name.clone()).filter(|s| !s.is_empty()),
        script_path: desired.map(|d| d.script_path.clone()).filter(|s| !s.is_empty()),
        script_name: desired
            .and_then(|d| d.script_name.clone().filter(|s| !s.is_empty()).or_else(|| {
                if d.script_path.is_empty() { None } else { Some(script_display_name(&d.script_path)) }
            })),
        pid: inner.pid,
        error: inner.error.clone(),
        agent_dir: agent_dir.as_ref().map(|p| p.display().to_string()),
        scripts_dir: scripts_dir.as_ref().map(|p| p.display().to_string()),
        runtime_installed: agent_dir.is_some(),
        script_count: count_scripts(scripts_dir.as_deref()),
        downloading: state.downloading.load(Ordering::SeqCst),
        logs: inner.logs.iter().cloned().collect(),
    }
}

fn emit_status(app: &AppHandle, snapshot: &HariStatusSnapshot) {
    let _ = app.emit("hari://status", snapshot);
}

// ---------------------------------------------------------------------------
// Headless worker process management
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

fn write_worker_script(app: &AppHandle) -> Result<PathBuf, String> {
    let path = hari_root_dir(app)?.join("hari-worker.cjs");
    fs::write(&path, WORKER_SCRIPT_SOURCE).map_err(|e| format!("Cannot write hari-worker.cjs: {e}"))?;
    Ok(path)
}

fn send_worker_command(worker: &mut WorkerProcess, payload: &Value) -> Result<(), String> {
    let mut line = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    line.push('\n');
    worker
        .stdin
        .write_all(line.as_bytes())
        .and_then(|_| worker.stdin.flush())
        .map_err(|e| format!("Failed writing to Hari worker: {e}"))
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
    agent_dir: &Path,
    scripts_dir: &Path,
) -> Result<(), String> {
    let need_spawn = match inner.worker.as_mut() {
        Some(w) => {
            let alive = matches!(w.child.try_wait(), Ok(None));
            !alive || w.agent_dir != agent_dir || w.scripts_dir != scripts_dir
        }
        None => true,
    };
    if !need_spawn {
        return Ok(());
    }
    stop_worker_inner(inner);

    let worker_js = write_worker_script(app)?;
    let storage_file = hari_root_dir(app)?.join("local-storage.json");
    let exe = agent_dir.join(agent_exe_name());
    if !exe.is_file() {
        return Err(format!("Agent binary not found at {}", exe.display()));
    }

    let mut cmd = Command::new(&exe);
    cmd.arg(&worker_js)
        .current_dir(agent_dir)
        .env("ELECTRON_RUN_AS_NODE", "1")
        .env("HARI_AGENT_DIR", agent_dir)
        .env("HARI_SCRIPTS_DIR", scripts_dir)
        .env("HARI_STORAGE_FILE", &storage_file)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start Hari worker ({}): {e}", exe.display()))?;
    #[cfg(target_os = "windows")]
    attach_kill_on_close(&child);

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Hari worker stdin unavailable".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Hari worker stdout unavailable".to_string())?;
    let stderr = child.stderr.take();

    // Reader thread for stdout NDJSON events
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

    // Reader thread for stderr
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
        agent_dir: agent_dir.to_path_buf(),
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
            let snapshot = if let Ok(mut inner) = state.inner.lock() {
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
                    push_log(&mut inner, app, "info", format!("[Hari] Connected (PID {})", pid.unwrap_or(0)));
                }
                Some(build_snapshot(app, &state, &inner))
            } else {
                None
            };
            if let Some(snap) = snapshot {
                emit_status(app, &snap);
            }
        }
        "detached" => {
            let reason = event
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("detached");
            let snapshot = if let Ok(mut inner) = state.inner.lock() {
                inner.attached = None;
                inner.pid = None;
                if let Some(d) = inner.desired.as_ref() {
                    if d.enabled {
                        if reason == "application-requested" {
                            // Likely switching target; only flip if we were connected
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
                Some(build_snapshot(app, &state, &inner))
            } else {
                None
            };
            if let Some(snap) = snapshot {
                emit_status(app, &snap);
            }
        }
        "error" => {
            let code = event.get("code").and_then(Value::as_str).unwrap_or("");
            let msg = event
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Hari hook error");
            let snapshot = if let Ok(mut inner) = state.inner.lock() {
                inner.attached = None;
                inner.pid = None;
                push_log(&mut inner, app, "error", format!("[Hari] {msg}"));
                if inner.desired.as_ref().map(|d| d.enabled).unwrap_or(false) {
                    inner.state = match code {
                        "SCRIPT_NOT_FOUND" | "LOADER_NOT_FOUND" => "script_not_found".to_string(),
                        "BINDING_LOAD_FAILED" => "runtime_missing".to_string(),
                        _ => "error".to_string(),
                    };
                    inner.error = Some(msg.to_string());
                }
                Some(build_snapshot(app, &state, &inner))
            } else {
                None
            };
            if let Some(snap) = snapshot {
                emit_status(app, &snap);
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
            let node_ver = event.get("nodeVersion").and_then(Value::as_str).unwrap_or("");
            if let Ok(mut inner) = state.inner.lock() {
                push_log(&mut inner, app, "info", format!("[Hari] Worker ready ({node_ver})"));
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
        let snap = build_snapshot(app, state, &inner);
        emit_status(app, &snap);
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
        let snap = build_snapshot(app, state, &inner);
        emit_status(app, &snap);
        return snap;
    }

    let Some(agent_dir) = resolve_agent_dir(app) else {
        inner.attached = None;
        inner.pid = None;
        inner.state = "runtime_missing".to_string();
        inner.error = None;
        let snap = build_snapshot(app, state, &inner);
        emit_status(app, &snap);
        return snap;
    };

    let scripts_dir = resolve_scripts_dir(app, Some(&agent_dir));
    let Some(script_full_path) = resolve_script_file(scripts_dir.as_deref(), &desired.script_path) else {
        if inner.attached.is_some() {
            if let Some(w) = inner.worker.as_mut() {
                let _ = send_worker_command(w, &json!({ "cmd": "detach" }));
            }
            inner.attached = None;
            inner.pid = None;
        }
        inner.state = "script_not_found".to_string();
        inner.error = None;
        let snap = build_snapshot(app, state, &inner);
        emit_status(app, &snap);
        return snap;
    };

    let Some(scripts_root) = scripts_dir.filter(|d| d.join("libLoader.js").is_file()) else {
        inner.attached = None;
        inner.pid = None;
        inner.state = "script_not_found".to_string();
        inner.error = Some("libLoader.js not found in scripts folder".to_string());
        let snap = build_snapshot(app, state, &inner);
        emit_status(app, &snap);
        return snap;
    };

    let runtime = desired.runtime.clone().unwrap_or_else(|| "qjs".to_string());

    // Already attached to this exact PID + script + runtime?
    if let Some(cur) = inner.attached.clone() {
        if cur.script_full_path == script_full_path
            && cur.runtime == runtime
            && is_pid_alive(cur.pid)
        {
            if inner.state != "connected" {
                inner.state = "connected".to_string();
                inner.pid = Some(cur.pid);
                inner.error = None;
                let snap = build_snapshot(app, state, &inner);
                emit_status(app, &snap);
                return snap;
            }
            return build_snapshot(app, state, &inner);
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
        let prev = inner.state.clone();
        inner.state = "exe_not_open".to_string();
        inner.error = None;
        let snap = build_snapshot(app, state, &inner);
        if prev != "exe_not_open" || force_retry {
            emit_status(app, &snap);
        }
        return snap;
    };

    // Avoid tight retry loop on repeated attach errors unless explicitly forced
    if !force_retry {
        if let Some(last) = inner.last_attach_attempt {
            if inner.state == "connecting" && last.elapsed() < Duration::from_secs(6) {
                return build_snapshot(app, state, &inner);
            }
            if inner.state == "error" && last.elapsed() < Duration::from_secs(8) {
                return build_snapshot(app, state, &inner);
            }
        }
    }

    inner.last_attach_attempt = Some(Instant::now());
    if let Err(err) = ensure_worker(app, &mut inner, &agent_dir, &scripts_root) {
        push_log(&mut inner, app, "error", format!("[Hari] {err}"));
        inner.state = "error".to_string();
        inner.error = Some(err);
        let snap = build_snapshot(app, state, &inner);
        emit_status(app, &snap);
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
            let snap = build_snapshot(app, state, &inner);
            emit_status(app, &snap);
            return snap;
        }
    }

    inner.state = "connecting".to_string();
    inner.pid = Some(pid);
    inner.error = None;
    let snap = build_snapshot(app, state, &inner);
    emit_status(app, &snap);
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
            .map(|g| g.desired.as_ref().map(|d| d.enabled).unwrap_or(false) && !watcher_tick_idle(&g))
            .unwrap_or(false);
        if !should_tick || state.downloading.load(Ordering::SeqCst) {
            continue;
        }
        evaluate_and_apply(&app, &state, false);
    });
}

/// Stops the headless Frida worker cleanly when Setsuna exits.
pub fn shutdown(app: &AppHandle) {
    if let Some(state) = app.try_state::<HariState>() {
        if let Ok(mut inner) = state.inner.lock() {
            stop_worker_inner(&mut inner);
        }
    }
}

// ---------------------------------------------------------------------------
// Download & script sync helpers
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

async fn download_to_file(
    app: &AppHandle,
    url: &str,
    dest: &Path,
    phase: &str,
    label: &str,
) -> Result<(), String> {
    let client = crate::http_client::builder()
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| e.to_string())?;
    let mut resp = client
        .get(url)
        .header("User-Agent", "Setsuna-Hari")
        .send()
        .await
        .map_err(|e| format!("Download failed ({label}): {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {} while downloading {label}", resp.status()));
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
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        out.write_all(&chunk).await.map_err(|e| e.to_string())?;
        done += chunk.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(180) {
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
                map.insert(
                    rel_str,
                    json!({ "source": source_id, "hash": digest }),
                );
            }
        }
    }
    Ok(())
}

async fn sync_scripts_into_data_dir(app: &AppHandle, data_dir: &Path) -> Result<usize, String> {
    fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    let target_scripts = data_dir.join("scripts");
    let job_dir = hari_root_dir(app)?.join("tmp-sync");
    let _ = fs::remove_dir_all(&job_dir);
    fs::create_dir_all(&job_dir).map_err(|e| e.to_string())?;

    let official_zip = job_dir.join("official.zip");
    let custom_zip = job_dir.join("custom.zip");

    download_to_file(app, SCRIPT_REPO_OFFICIAL, &official_zip, "scripts", "0xDC00/scripts").await?;
    download_to_file(app, SCRIPT_REPO_CUSTOM, &custom_zip, "scripts", "Lilislv/sdfdsfs").await?;

    emit_download(app, "extract", 0, 100, "Merging scripts…");

    // Preserve local-only scripts by removing only unmodified files from previous manifest
    let manifest_path = data_dir.join("custom-sources.json");
    let prev_files: HashMap<String, String> = fs::read_to_string(&manifest_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("files")?.as_object().cloned())
        .map(|obj| {
            obj.into_iter()
                .filter_map(|(k, v)| Some((k, v.get("hash")?.as_str()?.to_string())))
                .collect()
        })
        .unwrap_or_default();

    fs::create_dir_all(&target_scripts).map_err(|e| e.to_string())?;
    for (rel, old_hash) in prev_files {
        let p = target_scripts.join(&rel);
        if p.is_file() {
            if let Ok(cur_hash) = sha256_file(&p) {
                if cur_hash == old_hash {
                    let _ = fs::remove_file(&p);
                }
            }
        }
    }

    let mut new_manifest_files: HashMap<String, Value> = HashMap::new();
    // Official first, Lilislv overrides official (exact priority of agent-custom)
    extract_zip_strip_root(&official_zip, &target_scripts, true, Some(&mut new_manifest_files), "official")?;
    extract_zip_strip_root(&custom_zip, &target_scripts, true, Some(&mut new_manifest_files), "Lilislv")?;

    for required in ["libLoader.js", "libTranslate.js"] {
        if !target_scripts.join(required).is_file() {
            return Err(format!("Missing required runtime script after sync: {required}"));
        }
    }

    let manifest_json = json!({
        "version": 1,
        "updatedAt": format!("{}", now_ms()),
        "sources": [
            { "id": "official", "url": "https://github.com/0xDC00/scripts.git" },
            { "id": "Lilislv", "url": "https://github.com/Lilislv/sdfdsfs.git" }
        ],
        "files": new_manifest_files,
    });
    let tmp_manifest = manifest_path.with_extension("json.tmp");
    fs::write(&tmp_manifest, serde_json::to_string_pretty(&manifest_json).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    fs::rename(&tmp_manifest, &manifest_path).map_err(|e| e.to_string())?;

    let _ = fs::remove_dir_all(&job_dir);
    let count = collect_script_files(&target_scripts).len();
    emit_download(app, "done", 100, 100, &format!("{count} scripts ready"));
    Ok(count)
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn hari_get_status(app: AppHandle, state: State<'_, HariState>) -> Result<HariStatusSnapshot, String> {
    let inner = state.inner.lock().map_err(|e| e.to_string())?;
    Ok(build_snapshot(&app, &state, &inner))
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
pub fn hari_detach(app: AppHandle, state: State<'_, HariState>) -> Result<HariStatusSnapshot, String> {
    {
        let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
        if let Some(d) = inner.desired.as_mut() {
            d.enabled = false;
        }
    }
    Ok(evaluate_and_apply(&app, &state, true))
}

#[tauri::command]
pub fn hari_list_scripts(app: AppHandle) -> Result<Vec<HariScriptItem>, String> {
    let agent_dir = resolve_agent_dir(&app);
    let Some(data_dir) = resolve_data_dir(&app, agent_dir.as_deref()) else {
        return Ok(Vec::new());
    };
    let scripts_dir = data_dir.join("scripts");
    if !scripts_dir.is_dir() {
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

    items.sort_by(|a, b| {
        b.favorite
            .cmp(&a.favorite)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(items)
}

#[tauri::command]
pub fn hari_toggle_favorite(app: AppHandle, script_key: String) -> Result<bool, String> {
    let agent_dir = resolve_agent_dir(&app);
    let data_dir = resolve_data_dir(&app, agent_dir.as_deref())
        .ok_or_else(|| "Hari data directory unavailable".to_string())?;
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
    let agent_dir = resolve_agent_dir(&app);
    let data_dir = resolve_data_dir(&app, agent_dir.as_deref())
        .ok_or_else(|| "Hari data directory unavailable".to_string())?;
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
pub fn hari_set_agent_dir(
    app: AppHandle,
    state: State<'_, HariState>,
    dir: Option<String>,
) -> Result<HariStatusSnapshot, String> {
    let cleaned = dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    if let Some(ref p) = cleaned {
        if find_nested_agent_dir(p).is_none() {
            return Err(format!(
                "В выбранной папке не найдены {} и frida_binding.node",
                agent_exe_name()
            ));
        }
    }
    let cfg = HariConfig {
        agent_dir: cleaned
            .as_ref()
            .and_then(|p| find_nested_agent_dir(p))
            .map(|p| p.display().to_string()),
    };
    write_config(&app, &cfg)?;
    {
        let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
        stop_worker_inner(&mut inner);
        push_log(
            &mut inner,
            &app,
            "info",
            match &cfg.agent_dir {
                Some(d) => format!("[Hari] Using Agent folder: {d}"),
                None => "[Hari] Reset Agent folder to managed Setsuna directory".to_string(),
            },
        );
    }
    Ok(evaluate_and_apply(&app, &state, true))
}

#[tauri::command]
pub async fn hari_install_engine(
    app: AppHandle,
    state: State<'_, HariState>,
) -> Result<HariStatusSnapshot, String> {
    let url = agent_release_url().ok_or_else(|| "Hari engine download is unsupported on this OS".to_string())?;
    if state.downloading.swap(true, Ordering::SeqCst) {
        return Err("Download already in progress".to_string());
    }

    let result: Result<(), String> = async {
        let root = hari_root_dir(&app)?;
        let zip_path = root.join("agent-download.zip");
        download_to_file(&app, url, &zip_path, "engine", "Agent runtime").await?;

        emit_download(&app, "extract", 0, 100, "Extracting Hari engine…");
        let stage = root.join("agent-stage");
        let _ = fs::remove_dir_all(&stage);
        fs::create_dir_all(&stage).map_err(|e| e.to_string())?;
        extract_zip_strip_root(&zip_path, &stage, false, None, "agent")?;
        let _ = fs::remove_file(&zip_path);

        let extracted_agent = find_nested_agent_dir(&stage)
            .ok_or_else(|| "Downloaded Agent archive is missing frida_binding.node".to_string())?;

        {
            let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
            stop_worker_inner(&mut inner);
        }

        let target_agent = root.join("agent");
        let _ = fs::remove_dir_all(&target_agent);
        if extracted_agent == stage {
            fs::rename(&stage, &target_agent).map_err(|e| e.to_string())?;
        } else {
            fs::rename(&extracted_agent, &target_agent).map_err(|e| e.to_string())?;
            let _ = fs::remove_dir_all(&stage);
        }

        // Point config to managed install
        write_config(&app, &HariConfig { agent_dir: None })?;

        let data_dir = root.join("data");
        if !data_dir.join("scripts").join("libLoader.js").is_file() {
            sync_scripts_into_data_dir(&app, &data_dir).await?;
        }
        Ok(())
    }
    .await;

    state.downloading.store(false, Ordering::SeqCst);
    if let Err(err) = result {
        emit_download(&app, "error", 0, 0, &err);
        return Err(err);
    }
    Ok(evaluate_and_apply(&app, &state, true))
}

#[tauri::command]
pub async fn hari_update_scripts(
    app: AppHandle,
    state: State<'_, HariState>,
) -> Result<Value, String> {
    if state.downloading.swap(true, Ordering::SeqCst) {
        return Err("Update already in progress".to_string());
    }
    let agent_dir = resolve_agent_dir(&app);
    let data_dir = resolve_data_dir(&app, agent_dir.as_deref())
        .ok_or_else(|| "Hari data directory unavailable".to_string())?;

    let res = sync_scripts_into_data_dir(&app, &data_dir).await;
    state.downloading.store(false, Ordering::SeqCst);
    match res {
        Ok(count) => {
            let snap = evaluate_and_apply(&app, &state, true);
            Ok(json!({ "scriptCount": count, "status": snap }))
        }
        Err(err) => {
            emit_download(&app, "error", 0, 0, &err);
            Err(err)
        }
    }
}

#[tauri::command]
pub fn hari_clear_logs(app: AppHandle, state: State<'_, HariState>) -> Result<HariStatusSnapshot, String> {
    let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
    inner.logs.clear();
    Ok(build_snapshot(&app, &state, &inner))
}

// ---------------------------------------------------------------------------
// Native crosshair drag-and-drop window picker (like Agent's target icon)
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
            String::from_utf16_lossy(&title_buf[..title_len as usize]).trim().to_string()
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
