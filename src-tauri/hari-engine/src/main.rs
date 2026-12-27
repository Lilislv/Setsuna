//! Native headless Frida 16.x worker for Setsuna Hari.
//!
//! Speaks NDJSON over stdin/stdout (same protocol as the former Node/Agent worker),
//! embedding Frida Core directly with zero Electron, zero Node.js, and zero external runtime.

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::ffi::{CStr, CString};
use std::fs;
use std::io::{self, BufRead, BufWriter, Write};
use std::os::raw::{c_char, c_int, c_uint, c_ulong, c_void};
use std::path::{Component, Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};

// ---------------------------------------------------------------------------
// Minimal Frida Core 16.x + GLib FFI
// ---------------------------------------------------------------------------

const FRIDA_DEVICE_TYPE_LOCAL: c_int = 0;
const FRIDA_REALM_NATIVE: c_int = 0;
const FRIDA_REALM_EMULATED: c_int = 1;
const FRIDA_SCRIPT_RUNTIME_QJS: c_int = 1;
const FRIDA_SCRIPT_RUNTIME_V8: c_int = 2;

#[repr(C)]
struct GError {
    domain: u32,
    code: c_int,
    message: *const c_char,
}

type GClosureNotify = Option<unsafe extern "C" fn(data: *mut c_void, closure: *mut c_void)>;

extern "C" {
    fn frida_init();
    fn frida_version_string() -> *const c_char;
    fn frida_unref(obj: *mut c_void);

    fn frida_device_manager_new() -> *mut c_void;
    fn frida_device_manager_close_sync(
        manager: *mut c_void,
        cancellable: *mut c_void,
        error: *mut *mut GError,
    );
    fn frida_device_manager_get_device_by_type_sync(
        manager: *mut c_void,
        dtype: c_int,
        timeout: c_int,
        cancellable: *mut c_void,
        error: *mut *mut GError,
    ) -> *mut c_void;

    fn frida_session_options_new() -> *mut c_void;
    fn frida_session_options_set_realm(options: *mut c_void, realm: c_int);

    fn frida_device_attach_sync(
        device: *mut c_void,
        pid: c_uint,
        options: *mut c_void,
        cancellable: *mut c_void,
        error: *mut *mut GError,
    ) -> *mut c_void;

    fn frida_session_is_detached(session: *mut c_void) -> c_int;
    fn frida_session_detach_sync(
        session: *mut c_void,
        cancellable: *mut c_void,
        error: *mut *mut GError,
    );
    fn frida_session_create_script_sync(
        session: *mut c_void,
        source: *const c_char,
        options: *mut c_void,
        cancellable: *mut c_void,
        error: *mut *mut GError,
    ) -> *mut c_void;

    fn frida_script_options_new() -> *mut c_void;
    fn frida_script_options_set_name(options: *mut c_void, name: *const c_char);
    fn frida_script_options_set_runtime(options: *mut c_void, runtime: c_int);

    fn frida_script_load_sync(
        script: *mut c_void,
        cancellable: *mut c_void,
        error: *mut *mut GError,
    );
    fn frida_script_unload_sync(
        script: *mut c_void,
        cancellable: *mut c_void,
        error: *mut *mut GError,
    );
    fn frida_script_post(script: *mut c_void, json: *const c_char, data: *mut c_void);

    // The Linux devkit prefixes its bundled GLib symbols with `_frida_` (see the
    // #defines in frida-core.h); the Windows one exports the plain names.
    #[cfg_attr(target_os = "linux", link_name = "_frida_g_error_free")]
    fn g_error_free(error: *mut GError);
    #[cfg_attr(target_os = "linux", link_name = "_frida_g_object_unref")]
    fn g_object_unref(obj: *mut c_void);
    #[cfg_attr(target_os = "linux", link_name = "_frida_g_bytes_new")]
    fn g_bytes_new(data: *const c_void, size: usize) -> *mut c_void;
    #[cfg_attr(target_os = "linux", link_name = "_frida_g_bytes_get_data")]
    fn g_bytes_get_data(bytes: *mut c_void, size: *mut usize) -> *const u8;
    #[cfg_attr(target_os = "linux", link_name = "_frida_g_bytes_unref")]
    fn g_bytes_unref(bytes: *mut c_void);

    #[cfg_attr(target_os = "linux", link_name = "_frida_g_signal_connect_data")]
    fn g_signal_connect_data(
        instance: *mut c_void,
        detailed_signal: *const c_char,
        c_handler: *const c_void,
        data: *mut c_void,
        destroy_data: GClosureNotify,
        connect_flags: c_uint,
    ) -> c_ulong;
    #[cfg_attr(target_os = "linux", link_name = "_frida_g_signal_handler_disconnect")]
    fn g_signal_handler_disconnect(instance: *mut c_void, handler_id: c_ulong);

    #[cfg_attr(target_os = "linux", link_name = "_frida_g_main_loop_new")]
    fn g_main_loop_new(context: *mut c_void, is_running: c_int) -> *mut c_void;
    #[cfg_attr(target_os = "linux", link_name = "_frida_g_main_loop_run")]
    fn g_main_loop_run(main_loop: *mut c_void);
    #[cfg_attr(target_os = "linux", link_name = "_frida_g_main_loop_quit")]
    fn g_main_loop_quit(main_loop: *mut c_void);
    #[cfg_attr(target_os = "linux", link_name = "_frida_g_main_loop_unref")]
    fn g_main_loop_unref(main_loop: *mut c_void);
}

unsafe fn take_gerror(err: *mut GError) -> String {
    if err.is_null() {
        return "Unknown Frida error".to_string();
    }
    let msg = if (*err).message.is_null() {
        "Frida error".to_string()
    } else {
        CStr::from_ptr((*err).message).to_string_lossy().into_owned()
    };
    g_error_free(err);
    msg
}

fn frida_version() -> String {
    unsafe {
        let p = frida_version_string();
        if p.is_null() {
            "unknown".to_string()
        } else {
            CStr::from_ptr(p).to_string_lossy().into_owned()
        }
    }
}

fn detach_reason_str(reason: c_int) -> &'static str {
    match reason {
        1 => "application-requested",
        2 => "process-replaced",
        3 => "process-terminated",
        4 => "connection-terminated",
        5 => "device-lost",
        _ => "detached",
    }
}

// ---------------------------------------------------------------------------
// Thread-safe NDJSON stdout output
// ---------------------------------------------------------------------------

fn stdout_writer() -> &'static Mutex<BufWriter<io::Stdout>> {
    static OUT: OnceLock<Mutex<BufWriter<io::Stdout>>> = OnceLock::new();
    OUT.get_or_init(|| Mutex::new(BufWriter::new(io::stdout())))
}

fn emit(val: &Value) {
    if let Ok(line) = serde_json::to_string(val) {
        if let Ok(mut w) = stdout_writer().lock() {
            let _ = w.write_all(line.as_bytes());
            let _ = w.write_all(b"\n");
            let _ = w.flush();
        }
    }
}

fn emit_log(level: &str, message: impl AsRef<str>) {
    emit(&json!({
        "type": "log",
        "level": level,
        "message": message.as_ref(),
    }));
}

// ---------------------------------------------------------------------------
// Host storage (localStorage + sessionStorage) and Node-compatible path utils
// ---------------------------------------------------------------------------

struct MemStore {
    pid: u32,
    entries: Vec<(String, String)>,
}

impl MemStore {
    fn new(pid: u32) -> Self {
        Self {
            pid,
            entries: Vec::new(),
        }
    }

    fn get(&self, key: &str) -> Option<String> {
        self.entries
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
    }

    fn set(&mut self, key: String, value: String) {
        if let Some(slot) = self.entries.iter_mut().find(|(k, _)| k == &key) {
            slot.1 = value;
        } else {
            self.entries.push((key, value));
        }
    }

    fn remove(&mut self, key: &str) {
        self.entries.retain(|(k, _)| k != key);
    }

    fn clear(&mut self) {
        self.entries.clear();
    }

    fn key_at(&self, index: usize) -> Option<String> {
        self.entries.get(index).map(|(k, _)| k.clone())
    }

    fn keys(&self) -> Vec<String> {
        self.entries.iter().map(|(k, _)| k.clone()).collect()
    }
}

struct HostStorage {
    storage_file: Option<PathBuf>,
    persisted: Map<String, Value>,
    sessions: HashMap<String, MemStore>,
}

impl HostStorage {
    fn load(storage_file: Option<PathBuf>) -> Self {
        let mut persisted = Map::new();
        if let Some(ref path) = storage_file {
            if let Ok(raw) = fs::read_to_string(path) {
                if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(&raw) {
                    persisted = obj;
                }
            }
        }
        Self {
            storage_file,
            persisted,
            sessions: HashMap::new(),
        }
    }

    fn flush_persisted(&self) {
        let Some(ref path) = self.storage_file else {
            return;
        };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let tmp = PathBuf::from(format!("{}.tmp", path.display()));
        if let Ok(body) = serde_json::to_string_pretty(&Value::Object(self.persisted.clone())) {
            if fs::write(&tmp, body).is_ok() {
                let _ = fs::rename(&tmp, path);
            }
        }
    }

    fn session_mut(&mut self, bucket: &str, pid: u32) -> &mut MemStore {
        let needs_reset = self
            .sessions
            .get(bucket)
            .map(|s| s.pid != pid)
            .unwrap_or(true);
        if needs_reset {
            self.sessions.insert(bucket.to_string(), MemStore::new(pid));
        }
        self.sessions.get_mut(bucket).unwrap()
    }
}

/// Lexical `path.resolve(base, input)` matching Node.js semantics on Windows & Unix.
fn resolve_path(base: &Path, raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    let candidate = Path::new(trimmed);
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        base.join(candidate)
    };
    normalize_lexical(&joined)
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(seg) => out.push(seg),
        }
    }
    out
}

fn strip_verbatim_prefix(p: PathBuf) -> String {
    let s = p.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    s
}

fn node_path_dirname(raw: &str) -> String {
    let p = Path::new(raw);
    match p.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.to_string_lossy().into_owned(),
        Some(_) => ".".to_string(),
        None => raw.to_string(),
    }
}

fn list_scripts_in_dir(dir: &Path) -> Vec<Value> {
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.ends_with(".js") || name.starts_with("lib") {
            continue;
        }
        out.push(json!({
            "name": name,
            "fullPath": path.to_string_lossy(),
        }));
    }
    out
}

fn read_patched_lib_loader(loader_path: &Path) -> Result<String, String> {
    let mut source = fs::read_to_string(loader_path)
        .map_err(|e| format!("Cannot read {}: {e}", loader_path.display()))?;
    if !source.contains("__setsunaRichText") {
        source = source.replace(
            r#"_copy(e){send({cmd:"copy",text:e})}"#,
            r#"_copy(e){e&&"object"==typeof e&&e.__setsunaRichText?send({cmd:"copy",text:e.text,furigana:e.furigana}):send({cmd:"copy",text:e})}"#,
        );
    }
    let url = loader_path.to_string_lossy().replace('\\', "/");
    source.push_str(&format!(" //@ sourceURL=file:///{url}"));
    Ok(source)
}

// ---------------------------------------------------------------------------
// Engine commands & callback contexts
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct AttachReq {
    pid: u32,
    exe_name: String,
    script_path: String,
    scripts_dir: String,
    runtime: String,
    is_emu: bool,
}

enum EngineCmd {
    Ping,
    Attach(AttachReq),
    Detach { silent: bool },
    Quit,
}

struct SessionMeta {
    session_id: u64,
    pid: u32,
    exe_name: String,
    active_session_id: Arc<AtomicU64>,
}

struct ScriptCtx {
    pid: u32,
    exe_name: String,
    loader_dir: PathBuf,
    script_path: PathBuf,
    scripts_dir: PathBuf,
    runtime: String,
    is_emu: bool,
    target_id: Mutex<String>,
    storage: Arc<Mutex<HostStorage>>,
    cmd_tx: mpsc::Sender<EngineCmd>,
}

unsafe fn post_json(script: *mut c_void, val: &Value, bytes: Option<&[u8]>) {
    let Ok(text) = serde_json::to_string(val) else {
        return;
    };
    let Ok(cstr) = CString::new(text) else {
        return;
    };
    let gbytes = match bytes {
        Some(slice) => g_bytes_new(slice.as_ptr() as *const c_void, slice.len()),
        None => ptr::null_mut(),
    };
    frida_script_post(script, cstr.as_ptr(), gbytes);
    if !gbytes.is_null() {
        g_bytes_unref(gbytes);
    }
}

fn post_result(script: *mut c_void, key: &Value, result: Value) {
    if key.is_null() {
        return;
    }
    unsafe {
        post_json(script, &json!({ "type": key, "result": result }), None);
    }
}

fn post_bytes(script: *mut c_void, key: &Value, data: &[u8]) {
    if key.is_null() {
        return;
    }
    unsafe {
        post_json(script, &json!({ "type": key }), Some(data));
    }
}

fn arg_str<'a>(args: &'a [Value], idx: usize) -> Option<&'a str> {
    args.get(idx).and_then(Value::as_str)
}

fn arg_encoding(args: &[Value], idx: usize) -> Option<String> {
    match args.get(idx) {
        Some(Value::String(s)) if !s.is_empty() => Some(s.to_lowercase()),
        Some(Value::Object(obj)) => obj
            .get("encoding")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_lowercase()),
        _ => None,
    }
}

fn handle_script_message(
    script: *mut c_void,
    ctx: &ScriptCtx,
    raw_msg: &str,
    data: Option<&[u8]>,
) {
    let Ok(msg) = serde_json::from_str::<Value>(raw_msg) else {
        return;
    };
    let msg_type = msg.get("type").and_then(Value::as_str).unwrap_or("");
    if msg_type == "log" {
        let level = match msg.get("level").and_then(Value::as_str).unwrap_or("info") {
            "error" => "error",
            "warning" => "warn",
            _ => "info",
        };
        let payload = msg
            .get("payload")
            .and_then(Value::as_str)
            .unwrap_or("")
            .replace("    at <anonymous> (/hari.js)\n", "")
            .replace("    at <anonymous> (/agent.js)\n", "")
            .replace("[+] Agent loaded:", "[+] Hari loaded:");
        emit_log(level, payload);
        return;
    }
    if msg_type == "error" {
        let err_text = msg
            .get("stack")
            .and_then(Value::as_str)
            .map(|s| {
                s.replace("    at <anonymous> (/hari.js)\n", "")
                    .replace("    at <anonymous> (/agent.js)\n", "")
            })
            .unwrap_or_else(|| raw_msg.to_string());
        emit_log("error", err_text);
        return;
    }

    let Some(payload) = msg.get("payload") else {
        return;
    };
    let Some(obj) = payload.as_object() else {
        if let Some(arr) = payload.as_array() {
            if arr.first().and_then(Value::as_str) == Some("frida:rpc") {
                return;
            }
        }
        emit_log("warn", raw_msg);
        return;
    };

    let cmd = obj.get("cmd").and_then(Value::as_str).unwrap_or("");
    let key = obj.get("key").cloned().unwrap_or(Value::Null);
    let args: Vec<Value> = obj
        .get("args")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    match cmd {
        "copy" => {
            if let Some(text_val) = obj.get("text") {
                if !text_val.is_null() {
                    let text = match text_val {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
                    if !text.is_empty() {
                        let target = ctx
                            .target_id
                            .lock()
                            .map(|g| g.clone())
                            .unwrap_or_else(|_| ctx.exe_name.clone());
                        let mut out = Map::new();
                        out.insert("type".to_string(), Value::String("text".to_string()));
                        out.insert("text".to_string(), Value::String(text));
                        if let Some(furi) = obj.get("furigana") {
                            if !furi.is_null() {
                                out.insert("furigana".to_string(), furi.clone());
                            }
                        }
                        out.insert("target".to_string(), Value::String(target));
                        emit(&Value::Object(out));
                    }
                }
            }
        }
        "eval" => {
            let func = obj.get("func").and_then(Value::as_str).unwrap_or("");
            match func {
                "__dirname" => {
                    post_result(
                        script,
                        &key,
                        Value::String(ctx.loader_dir.to_string_lossy().into_owned()),
                    );
                }
                "__mission" => {
                    post_result(
                        script,
                        &key,
                        Value::String(ctx.script_path.to_string_lossy().into_owned()),
                    );
                }
                "fs_readFileSync" => {
                    let Some(rel) = arg_str(&args, 0) else {
                        post_result(script, &key, Value::Null);
                        return;
                    };
                    let resolved = resolve_path(&ctx.loader_dir, rel);
                    let Ok(bytes) = fs::read(&resolved) else {
                        post_result(script, &key, Value::Null);
                        return;
                    };
                    match arg_encoding(&args, 1).as_deref() {
                        Some("utf8" | "utf-8" | "ascii") => {
                            let s = String::from_utf8_lossy(&bytes).into_owned();
                            post_result(script, &key, Value::String(s));
                        }
                        Some("latin1" | "binary") => {
                            let s: String = bytes.into_iter().map(char::from).collect();
                            post_result(script, &key, Value::String(s));
                        }
                        Some(_) => {
                            let s = String::from_utf8_lossy(&bytes).into_owned();
                            post_result(script, &key, Value::String(s));
                        }
                        None => {
                            post_bytes(script, &key, &bytes);
                        }
                    }
                }
                "fs_writeFileSync" => {
                    let Some(rel) = arg_str(&args, 0) else {
                        post_result(script, &key, Value::Null);
                        return;
                    };
                    let resolved = resolve_path(&ctx.loader_dir, rel);
                    let content = match args.get(1) {
                        Some(Value::String(s)) => s.as_bytes().to_vec(),
                        Some(other) => other.to_string().into_bytes(),
                        None => Vec::new(),
                    };
                    if let Some(parent) = resolved.parent() {
                        let _ = fs::create_dir_all(parent);
                    }
                    let ok = fs::write(&resolved, content).is_ok();
                    post_result(script, &key, if ok { Value::Bool(true) } else { Value::Null });
                }
                "path_dirname" => {
                    let p = arg_str(&args, 0).unwrap_or("");
                    post_result(script, &key, Value::String(node_path_dirname(p)));
                }
                "fs_realpathSync" => {
                    let Some(raw_p) = arg_str(&args, 0) else {
                        post_result(script, &key, Value::Null);
                        return;
                    };
                    let resolved = resolve_path(&ctx.loader_dir, raw_p);
                    match fs::canonicalize(&resolved) {
                        Ok(canon) => {
                            post_result(script, &key, Value::String(strip_verbatim_prefix(canon)));
                        }
                        Err(_) => {
                            post_result(script, &key, Value::Null);
                        }
                    }
                }
                "_statPath" => {
                    let raw_p = arg_str(&args, 0).unwrap_or("");
                    let base = arg_str(&args, 1)
                        .filter(|s| !s.is_empty())
                        .map(PathBuf::from)
                        .unwrap_or_else(|| ctx.loader_dir.clone());
                    let resolved = resolve_path(&base, raw_p);
                    let resolved_str = strip_verbatim_prefix(resolved.clone());
                    match fs::metadata(&resolved) {
                        Ok(meta) => {
                            post_result(
                                script,
                                &key,
                                json!({
                                    "path": resolved_str,
                                    "isFile": meta.is_file(),
                                    "isDir": meta.is_dir(),
                                }),
                            );
                        }
                        Err(_) => {
                            post_result(
                                script,
                                &key,
                                json!({
                                    "path": resolved_str,
                                    "isFile": false,
                                    "isDir": false,
                                    "errno": true,
                                }),
                            );
                        }
                    }
                }
                _ => {
                    post_result(script, &key, Value::Null);
                }
            }
        }
        "writeBytes" => {
            let ok = if let (Some(rel), Some(bytes)) =
                (obj.get("path").and_then(Value::as_str), data)
            {
                let resolved = resolve_path(&ctx.loader_dir, rel);
                if let Some(parent) = resolved.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                fs::write(&resolved, bytes).is_ok()
            } else {
                false
            };
            post_result(script, &key, if ok { Value::Bool(true) } else { Value::Null });
        }
        "rpc_send" => {
            if obj.get("func").and_then(Value::as_str) == Some("alert") {
                if let Some(msg_text) = arg_str(&args, 1) {
                    emit_log("info", msg_text);
                }
            }
        }
        "rpc_invoke" => {
            post_result(script, &key, Value::Null);
        }
        "detach" => {
            let _ = ctx.cmd_tx.send(EngineCmd::Detach { silent: false });
        }
        "re_attach" => {
            if let Some(next_rel) = obj.get("script").and_then(Value::as_str) {
                let next_path = resolve_path(&ctx.scripts_dir, next_rel);
                let _ = ctx.cmd_tx.send(EngineCmd::Attach(AttachReq {
                    pid: ctx.pid,
                    exe_name: ctx.exe_name.clone(),
                    script_path: next_path.to_string_lossy().into_owned(),
                    scripts_dir: ctx.scripts_dir.to_string_lossy().into_owned(),
                    runtime: ctx.runtime.clone(),
                    is_emu: ctx.is_emu,
                }));
            }
        }
        "getScripts" => {
            post_result(script, &key, Value::Array(list_scripts_in_dir(&ctx.scripts_dir)));
        }
        "setTargetID" => {
            let next_id = obj
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| {
                    if ctx.exe_name.is_empty() {
                        ctx.pid.to_string()
                    } else {
                        ctx.exe_name.clone()
                    }
                });
            if let Ok(mut g) = ctx.target_id.lock() {
                *g = next_id;
            }
        }
        "loadHtml" => {
            let file = obj
                .get("fileName")
                .and_then(Value::as_str)
                .unwrap_or("inline");
            emit_log("info", format!("[Hari] Script requested HTML panel ({file})"));
        }
        "prompt" => {
            let def = obj.get("default").cloned().unwrap_or(Value::Null);
            post_result(script, &key, def);
        }
        "localStorage_setItem" => {
            if let (Some(k), Some(v)) = (args.first(), args.get(1)) {
                let ks = k.as_str().map(ToString::to_string).unwrap_or_else(|| k.to_string());
                let vs = v.as_str().map(ToString::to_string).unwrap_or_else(|| v.to_string());
                if let Ok(mut st) = ctx.storage.lock() {
                    st.persisted.insert(ks, Value::String(vs));
                    st.flush_persisted();
                }
            }
        }
        "localStorage_getItem" => {
            let ks = args
                .first()
                .map(|k| k.as_str().map(ToString::to_string).unwrap_or_else(|| k.to_string()))
                .unwrap_or_default();
            let val = ctx
                .storage
                .lock()
                .ok()
                .and_then(|st| st.persisted.get(&ks).cloned())
                .unwrap_or(Value::Null);
            post_result(script, &key, val);
        }
        "localStorage_removeItem" => {
            let ks = args
                .first()
                .map(|k| k.as_str().map(ToString::to_string).unwrap_or_else(|| k.to_string()))
                .unwrap_or_default();
            if let Ok(mut st) = ctx.storage.lock() {
                st.persisted.remove(&ks);
                st.flush_persisted();
            }
        }
        "localStorage_clear" => {
            if let Ok(mut st) = ctx.storage.lock() {
                st.persisted.clear();
                st.flush_persisted();
            }
        }
        "localStorage_key" => {
            let idx = args.first().and_then(Value::as_u64).unwrap_or(usize::MAX as u64) as usize;
            let val = ctx
                .storage
                .lock()
                .ok()
                .and_then(|st| st.persisted.keys().nth(idx).cloned())
                .map(Value::String)
                .unwrap_or(Value::Null);
            post_result(script, &key, val);
        }
        "localStorage_length" => {
            let len = ctx
                .storage
                .lock()
                .map(|st| st.persisted.len())
                .unwrap_or(0);
            post_result(script, &key, json!(len));
        }
        "localStorage_keys" => {
            let keys: Vec<Value> = ctx
                .storage
                .lock()
                .map(|st| st.persisted.keys().cloned().map(Value::String).collect())
                .unwrap_or_default();
            post_result(script, &key, Value::Array(keys));
        }
        "sessionStorage_setItem" => {
            if let (Some(k), Some(v)) = (args.first(), args.get(1)) {
                let ks = k.as_str().map(ToString::to_string).unwrap_or_else(|| k.to_string());
                let vs = v.as_str().map(ToString::to_string).unwrap_or_else(|| v.to_string());
                let bucket = ctx
                    .target_id
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_else(|_| ctx.script_path.to_string_lossy().into_owned());
                if let Ok(mut st) = ctx.storage.lock() {
                    st.session_mut(&bucket, ctx.pid).set(ks, vs);
                }
            }
        }
        "sessionStorage_getItem" => {
            let ks = args
                .first()
                .map(|k| k.as_str().map(ToString::to_string).unwrap_or_else(|| k.to_string()))
                .unwrap_or_default();
            let bucket = ctx
                .target_id
                .lock()
                .map(|g| g.clone())
                .unwrap_or_else(|_| ctx.script_path.to_string_lossy().into_owned());
            let val = ctx
                .storage
                .lock()
                .ok()
                .and_then(|mut st| st.session_mut(&bucket, ctx.pid).get(&ks))
                .map(Value::String)
                .unwrap_or(Value::Null);
            post_result(script, &key, val);
        }
        "sessionStorage_removeItem" => {
            let ks = args
                .first()
                .map(|k| k.as_str().map(ToString::to_string).unwrap_or_else(|| k.to_string()))
                .unwrap_or_default();
            let bucket = ctx
                .target_id
                .lock()
                .map(|g| g.clone())
                .unwrap_or_else(|_| ctx.script_path.to_string_lossy().into_owned());
            if let Ok(mut st) = ctx.storage.lock() {
                st.session_mut(&bucket, ctx.pid).remove(&ks);
            }
        }
        "sessionStorage_clear" => {
            let bucket = ctx
                .target_id
                .lock()
                .map(|g| g.clone())
                .unwrap_or_else(|_| ctx.script_path.to_string_lossy().into_owned());
            if let Ok(mut st) = ctx.storage.lock() {
                st.session_mut(&bucket, ctx.pid).clear();
            }
        }
        "sessionStorage_key" => {
            let idx = args.first().and_then(Value::as_u64).unwrap_or(usize::MAX as u64) as usize;
            let bucket = ctx
                .target_id
                .lock()
                .map(|g| g.clone())
                .unwrap_or_else(|_| ctx.script_path.to_string_lossy().into_owned());
            let val = ctx
                .storage
                .lock()
                .ok()
                .and_then(|mut st| st.session_mut(&bucket, ctx.pid).key_at(idx))
                .map(Value::String)
                .unwrap_or(Value::Null);
            post_result(script, &key, val);
        }
        "sessionStorage_length" => {
            let bucket = ctx
                .target_id
                .lock()
                .map(|g| g.clone())
                .unwrap_or_else(|_| ctx.script_path.to_string_lossy().into_owned());
            let len = ctx
                .storage
                .lock()
                .map(|mut st| st.session_mut(&bucket, ctx.pid).entries.len())
                .unwrap_or(0);
            post_result(script, &key, json!(len));
        }
        "sessionStorage_keys" => {
            let bucket = ctx
                .target_id
                .lock()
                .map(|g| g.clone())
                .unwrap_or_else(|_| ctx.script_path.to_string_lossy().into_owned());
            let keys: Vec<Value> = ctx
                .storage
                .lock()
                .map(|mut st| {
                    st.session_mut(&bucket, ctx.pid)
                        .keys()
                        .into_iter()
                        .map(Value::String)
                        .collect()
                })
                .unwrap_or_default();
            post_result(script, &key, Value::Array(keys));
        }
        _ => {
            if !key.is_null() {
                unsafe {
                    post_json(script, &json!({ "type": key }), None);
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// GLib C callbacks
// ---------------------------------------------------------------------------

unsafe extern "C" fn on_session_detached(
    _session: *mut c_void,
    reason: c_int,
    _crash: *mut c_void,
    user_data: *mut c_void,
) {
    if user_data.is_null() {
        return;
    }
    let meta = &*(user_data as *const SessionMeta);
    if meta.active_session_id.load(Ordering::SeqCst) != meta.session_id {
        return;
    }
    meta.active_session_id.store(0, Ordering::SeqCst);
    let reason_str = detach_reason_str(reason);
    let target = if meta.exe_name.is_empty() {
        meta.pid.to_string()
    } else {
        meta.exe_name.clone()
    };
    emit_log("info", format!("[Hari] Detached from {target} ({reason_str})"));
    emit(&json!({
        "type": "detached",
        "reason": reason_str,
        "pid": meta.pid,
    }));
}

unsafe extern "C" fn drop_session_meta(data: *mut c_void, _closure: *mut c_void) {
    if !data.is_null() {
        drop(Arc::from_raw(data as *const SessionMeta));
    }
}

unsafe extern "C" fn on_script_message(
    script: *mut c_void,
    message: *const c_char,
    data: *mut c_void,
    user_data: *mut c_void,
) {
    if message.is_null() || user_data.is_null() {
        return;
    }
    let ctx = &*(user_data as *const ScriptCtx);
    let msg_str = CStr::from_ptr(message).to_string_lossy();
    let bytes_opt = if data.is_null() {
        None
    } else {
        let mut size: usize = 0;
        let ptr = g_bytes_get_data(data, &mut size);
        if ptr.is_null() || size == 0 {
            Some(&[][..])
        } else {
            Some(std::slice::from_raw_parts(ptr, size))
        }
    };
    handle_script_message(script, ctx, &msg_str, bytes_opt);
}

unsafe extern "C" fn drop_script_ctx(data: *mut c_void, _closure: *mut c_void) {
    if !data.is_null() {
        drop(Arc::from_raw(data as *const ScriptCtx));
    }
}

// ---------------------------------------------------------------------------
// Active session controller
// ---------------------------------------------------------------------------

struct ActiveHook {
    session: *mut c_void,
    session_signal: c_ulong,
    script: *mut c_void,
    script_signal: c_ulong,
    target: Value,
}

struct Engine {
    manager: *mut c_void,
    local_device: *mut c_void,
    default_scripts_dir: PathBuf,
    storage: Arc<Mutex<HostStorage>>,
    cmd_tx: mpsc::Sender<EngineCmd>,
    active_session_id: Arc<AtomicU64>,
    next_session_id: u64,
    active: Option<ActiveHook>,
}

impl Engine {
    fn new(
        default_scripts_dir: PathBuf,
        storage_file: Option<PathBuf>,
        cmd_tx: mpsc::Sender<EngineCmd>,
    ) -> Result<Self, String> {
        unsafe {
            let manager = frida_device_manager_new();
            if manager.is_null() {
                return Err("Failed to create Frida DeviceManager".to_string());
            }
            let mut err: *mut GError = ptr::null_mut();
            let local_device = frida_device_manager_get_device_by_type_sync(
                manager,
                FRIDA_DEVICE_TYPE_LOCAL,
                0,
                ptr::null_mut(),
                &mut err,
            );
            if !err.is_null() || local_device.is_null() {
                let msg = take_gerror(err);
                frida_device_manager_close_sync(manager, ptr::null_mut(), ptr::null_mut());
                frida_unref(manager);
                return Err(format!("No local Frida device available: {msg}"));
            }
            Ok(Self {
                manager,
                local_device,
                default_scripts_dir,
                storage: Arc::new(Mutex::new(HostStorage::load(storage_file))),
                cmd_tx,
                active_session_id: Arc::new(AtomicU64::new(0)),
                next_session_id: 0,
                active: None,
            })
        }
    }

    fn detach_current(&mut self, silent: bool) {
        self.active_session_id.store(0, Ordering::SeqCst);
        if let Some(hook) = self.active.take() {
            unsafe {
                if hook.script_signal != 0 {
                    g_signal_handler_disconnect(hook.script, hook.script_signal);
                }
                let mut err: *mut GError = ptr::null_mut();
                frida_script_unload_sync(hook.script, ptr::null_mut(), &mut err);
                if !err.is_null() {
                    g_error_free(err);
                }
                frida_unref(hook.script);

                if hook.session_signal != 0 {
                    g_signal_handler_disconnect(hook.session, hook.session_signal);
                }
                if frida_session_is_detached(hook.session) == 0 {
                    let mut derr: *mut GError = ptr::null_mut();
                    frida_session_detach_sync(hook.session, ptr::null_mut(), &mut derr);
                    if !derr.is_null() {
                        g_error_free(derr);
                    }
                }
                frida_unref(hook.session);
            }
        }
        if !silent {
            emit(&json!({ "type": "detached", "reason": "application-requested" }));
        }
    }

    fn handle_attach(&mut self, req: AttachReq) {
        if req.pid == 0 {
            emit(&json!({
                "type": "error",
                "code": "INVALID_PID",
                "message": format!("Invalid process PID: {}", req.pid),
            }));
            return;
        }
        let scripts_dir = if req.scripts_dir.trim().is_empty() {
            self.default_scripts_dir.clone()
        } else {
            PathBuf::from(req.scripts_dir.trim())
        };
        let script_path = resolve_path(&scripts_dir, &req.script_path);
        if !script_path.is_file() {
            emit(&json!({
                "type": "error",
                "code": "SCRIPT_NOT_FOUND",
                "message": format!("Script not found: {}", script_path.display()),
            }));
            return;
        }
        let loader_path = scripts_dir.join("libLoader.js");
        if !loader_path.is_file() {
            emit(&json!({
                "type": "error",
                "code": "LOADER_NOT_FOUND",
                "message": format!("libLoader.js not found in {}", scripts_dir.display()),
            }));
            return;
        }

        let loader_source = match read_patched_lib_loader(&loader_path) {
            Ok(s) => s,
            Err(e) => {
                emit(&json!({
                    "type": "error",
                    "code": "LOADER_NOT_FOUND",
                    "message": e,
                }));
                return;
            }
        };

        self.detach_current(true);

        let runtime_label = if req.runtime == "v8" { "v8" } else { "qjs" };
        let script_file_name = script_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("script.js");
        let target_label = if req.exe_name.is_empty() {
            format!("PID {}", req.pid)
        } else {
            req.exe_name.clone()
        };
        emit_log(
            "info",
            format!(
                "[Hari] Attaching to {target_label} (PID {}) with {script_file_name} [{runtime_label}]",
                req.pid
            ),
        );

        unsafe {
            let attach_with_realm = |realm: c_int| -> Result<*mut c_void, String> {
                let opts = frida_session_options_new();
                frida_session_options_set_realm(opts, realm);
                let mut err: *mut GError = ptr::null_mut();
                let sess = frida_device_attach_sync(
                    self.local_device,
                    req.pid,
                    opts,
                    ptr::null_mut(),
                    &mut err,
                );
                g_object_unref(opts);
                if !err.is_null() || sess.is_null() {
                    return Err(take_gerror(err));
                }
                Ok(sess)
            };

            let session = if req.is_emu {
                match attach_with_realm(FRIDA_REALM_EMULATED) {
                    Ok(s) => s,
                    Err(msg) if msg.starts_with("Emulated realm") => {
                        emit_log("warn", &msg);
                        match attach_with_realm(FRIDA_REALM_NATIVE) {
                            Ok(s) => s,
                            Err(e) => {
                                emit(&json!({ "type": "error", "code": "ATTACH_FAILED", "message": e }));
                                return;
                            }
                        }
                    }
                    Err(e) => {
                        emit(&json!({ "type": "error", "code": "ATTACH_FAILED", "message": e }));
                        return;
                    }
                }
            } else {
                match attach_with_realm(FRIDA_REALM_NATIVE) {
                    Ok(s) => s,
                    Err(e) => {
                        emit(&json!({ "type": "error", "code": "ATTACH_FAILED", "message": e }));
                        return;
                    }
                }
            };

            self.next_session_id = self.next_session_id.wrapping_add(1).max(1);
            let sid = self.next_session_id;
            self.active_session_id.store(sid, Ordering::SeqCst);

            let meta = Arc::new(SessionMeta {
                session_id: sid,
                pid: req.pid,
                exe_name: req.exe_name.clone(),
                active_session_id: Arc::clone(&self.active_session_id),
            });
            let sig_detached = CString::new("detached").unwrap();
            let session_signal = g_signal_connect_data(
                session,
                sig_detached.as_ptr(),
                on_session_detached as *const c_void,
                Arc::into_raw(meta) as *mut c_void,
                Some(drop_session_meta),
                0,
            );

            let script_opts = frida_script_options_new();
            let script_name_c = CString::new("hari").unwrap();
            frida_script_options_set_name(script_opts, script_name_c.as_ptr());
            frida_script_options_set_runtime(
                script_opts,
                if req.runtime == "v8" {
                    FRIDA_SCRIPT_RUNTIME_V8
                } else {
                    FRIDA_SCRIPT_RUNTIME_QJS
                },
            );

            let Ok(source_c) = CString::new(loader_source) else {
                self.active_session_id.store(0, Ordering::SeqCst);
                g_object_unref(script_opts);
                g_signal_handler_disconnect(session, session_signal);
                let _ = frida_session_detach_sync(session, ptr::null_mut(), ptr::null_mut());
                frida_unref(session);
                emit(&json!({
                    "type": "error",
                    "code": "SCRIPT_ERROR",
                    "message": "libLoader.js contains NUL byte",
                }));
                return;
            };

            let mut err: *mut GError = ptr::null_mut();
            let script = frida_session_create_script_sync(
                session,
                source_c.as_ptr(),
                script_opts,
                ptr::null_mut(),
                &mut err,
            );
            g_object_unref(script_opts);
            if !err.is_null() || script.is_null() {
                let msg = take_gerror(err);
                self.active_session_id.store(0, Ordering::SeqCst);
                g_signal_handler_disconnect(session, session_signal);
                let _ = frida_session_detach_sync(session, ptr::null_mut(), ptr::null_mut());
                frida_unref(session);
                emit(&json!({ "type": "error", "code": "SCRIPT_ERROR", "message": msg }));
                return;
            }

            let loader_dir = loader_path
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| scripts_dir.clone());
            let initial_target = if req.exe_name.is_empty() {
                req.pid.to_string()
            } else {
                req.exe_name.clone()
            };
            let ctx = Arc::new(ScriptCtx {
                pid: req.pid,
                exe_name: req.exe_name.clone(),
                loader_dir,
                script_path: script_path.clone(),
                scripts_dir,
                runtime: runtime_label.to_string(),
                is_emu: req.is_emu,
                target_id: Mutex::new(initial_target),
                storage: Arc::clone(&self.storage),
                cmd_tx: self.cmd_tx.clone(),
            });
            let sig_message = CString::new("message").unwrap();
            let script_signal = g_signal_connect_data(
                script,
                sig_message.as_ptr(),
                on_script_message as *const c_void,
                Arc::into_raw(ctx) as *mut c_void,
                Some(drop_script_ctx),
                0,
            );

            let mut load_err: *mut GError = ptr::null_mut();
            frida_script_load_sync(script, ptr::null_mut(), &mut load_err);
            if !load_err.is_null() {
                let msg = take_gerror(load_err);
                self.active_session_id.store(0, Ordering::SeqCst);
                g_signal_handler_disconnect(script, script_signal);
                frida_unref(script);
                g_signal_handler_disconnect(session, session_signal);
                let _ = frida_session_detach_sync(session, ptr::null_mut(), ptr::null_mut());
                frida_unref(session);
                emit(&json!({ "type": "error", "code": "SCRIPT_LOAD_FAILED", "message": msg }));
                return;
            }

            self.active = Some(ActiveHook {
                session,
                session_signal,
                script,
                script_signal,
                target: json!({
                    "pid": req.pid,
                    "exeName": req.exe_name,
                    "scriptPath": script_path.to_string_lossy(),
                    "runtime": runtime_label,
                }),
            });

            emit(&json!({
                "type": "attached",
                "pid": req.pid,
                "exeName": req.exe_name,
                "scriptPath": script_path.to_string_lossy(),
            }));
        }
    }

    fn shutdown(mut self) {
        self.detach_current(true);
        unsafe {
            frida_unref(self.local_device);
            let mut err: *mut GError = ptr::null_mut();
            frida_device_manager_close_sync(self.manager, ptr::null_mut(), &mut err);
            if !err.is_null() {
                g_error_free(err);
            }
            frida_unref(self.manager);
        }
    }
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--version" || a == "-V") {
        unsafe { frida_init() };
        println!("hari-engine {} (frida {})", env!("CARGO_PKG_VERSION"), frida_version());
        return;
    }

    unsafe {
        frida_init();
    }

    // Run a background GLib main loop so default-context signals dispatch promptly.
    let main_loop_ptr = unsafe { g_main_loop_new(ptr::null_mut(), 0) as usize };
    std::thread::spawn(move || unsafe {
        g_main_loop_run(main_loop_ptr as *mut c_void);
    });

    let default_scripts_dir = std::env::var("HARI_SCRIPTS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::current_dir().unwrap_or_default().join("scripts"));
    let storage_file = std::env::var("HARI_STORAGE_FILE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);

    let (cmd_tx, cmd_rx) = mpsc::channel::<EngineCmd>();

    let mut engine = match Engine::new(default_scripts_dir.clone(), storage_file, cmd_tx.clone()) {
        Ok(e) => e,
        Err(err) => {
            emit(&json!({
                "type": "error",
                "code": "ENGINE_INIT_FAILED",
                "message": err,
            }));
            unsafe {
                g_main_loop_quit(main_loop_ptr as *mut c_void);
            }
            std::process::exit(2);
        }
    };

    let frida_ver = frida_version();
    emit(&json!({
        "type": "ready",
        "engine": "hari-native",
        "fridaVersion": frida_ver,
        "scriptsDir": default_scripts_dir.to_string_lossy(),
    }));

    // Read NDJSON commands from stdin on a dedicated thread so in-script re_attach/detach
    // and stdin commands serialize cleanly through cmd_rx.
    let stdin_tx = cmd_tx.clone();
    std::thread::spawn(move || {
        let stdin = io::stdin();
        for line_res in stdin.lock().lines() {
            let Ok(line) = line_res else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            let cmd = val.get("cmd").and_then(Value::as_str).unwrap_or("");
            match cmd {
                "ping" => {
                    let _ = stdin_tx.send(EngineCmd::Ping);
                }
                "attach" => {
                    let pid = val.get("pid").and_then(Value::as_u64).unwrap_or(0) as u32;
                    let exe_name = val
                        .get("exeName")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let script_path = val
                        .get("scriptPath")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let scripts_dir = val
                        .get("scriptsDir")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let runtime = val
                        .get("runtime")
                        .and_then(Value::as_str)
                        .unwrap_or("qjs")
                        .to_string();
                    let is_emu = val.get("isEmu").and_then(Value::as_bool).unwrap_or(false);
                    let _ = stdin_tx.send(EngineCmd::Attach(AttachReq {
                        pid,
                        exe_name,
                        script_path,
                        scripts_dir,
                        runtime,
                        is_emu,
                    }));
                }
                "detach" => {
                    let _ = stdin_tx.send(EngineCmd::Detach { silent: false });
                }
                "quit" => {
                    let _ = stdin_tx.send(EngineCmd::Quit);
                    break;
                }
                _ => {}
            }
        }
        let _ = stdin_tx.send(EngineCmd::Quit);
    });

    for cmd in cmd_rx {
        match cmd {
            EngineCmd::Ping => {
                emit(&json!({
                    "type": "pong",
                    "attached": engine.active.is_some(),
                    "target": engine.active.as_ref().map(|h| h.target.clone()).unwrap_or(Value::Null),
                }));
            }
            EngineCmd::Attach(req) => engine.handle_attach(req),
            EngineCmd::Detach { silent } => engine.detach_current(silent),
            EngineCmd::Quit => break,
        }
    }

    engine.shutdown();
    unsafe {
        g_main_loop_quit(main_loop_ptr as *mut c_void);
        g_main_loop_unref(main_loop_ptr as *mut c_void);
    }
}
