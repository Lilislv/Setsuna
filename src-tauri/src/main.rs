#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod dictionary_engine;
use dictionary_engine::*;

#[cfg(target_os = "windows")]
mod webview_recovery;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use discord_rich_presence::{activity, DiscordIpc, DiscordIpcClient};
use rusqlite::{params, Connection};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime as StdSystemTime, UNIX_EPOCH};
use sysinfo::{Disks, System};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri::menu::{Menu, MenuItem};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::utils::config::Color;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri_plugin_window_state::StateFlags;

// Windows-only helpers for icons and foreground/window tracking.
#[cfg(target_os = "windows")]
use std::os::windows::ffi::OsStrExt;
#[cfg(target_os = "windows")]
use winapi::shared::windef::POINT;
#[cfg(target_os = "windows")]
use winapi::um::handleapi::CloseHandle;
#[cfg(target_os = "windows")]
use winapi::um::memoryapi::ReadProcessMemory;
#[cfg(target_os = "windows")]
use winapi::um::processthreadsapi::OpenProcess;
#[cfg(target_os = "windows")]
use winapi::um::processthreadsapi::{GetCurrentProcess, GetCurrentProcessId};
#[cfg(target_os = "windows")]
use winapi::um::psapi::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
#[cfg(target_os = "windows")]
use winapi::um::shellapi::ExtractIconExW;
#[cfg(target_os = "windows")]
use winapi::um::wingdi::{GetDIBits, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS};
#[cfg(target_os = "windows")]
use winapi::um::winnt::{PROCESS_QUERY_INFORMATION, PROCESS_VM_READ};
#[cfg(target_os = "windows")]
use winapi::um::winuser::{
    DestroyIcon, GetClassNameW, GetCursorPos, GetDC, GetForegroundWindow, GetIconInfo,
    GetWindowThreadProcessId, ReleaseDC, ScreenToClient, SendMessageW, WindowFromPoint,
};
#[cfg(target_os = "windows")]
use windows::Win32::Foundation::POINT as UiaPoint;
#[cfg(target_os = "windows")]
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED,
};
#[cfg(target_os = "windows")]
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationElement, IUIAutomationTextPattern,
    TextPatternRangeEndpoint_End, TextPatternRangeEndpoint_Start, TextUnit_Character,
    TextUnit_Word, UIA_TextPatternId,
};

mod ai_assistant;
mod flow_ocr;
mod flow_overlay;
mod hari;
mod database_access;
mod dictionary_share;
mod drive_download;
mod core;
mod dictionary_import;
mod epub_audio;
mod epub_import;
mod manga_import;
mod manga_catalog;
mod manga_ocr_server;
mod mokuro_setup;
mod ws_discover;
mod update_channel;
#[cfg(target_os = "windows")]
mod global_lookup;
#[cfg(target_os = "windows")]
mod clipboard_watch;
#[cfg(target_os = "linux")]
mod hover_lookup;
#[cfg(target_os = "linux")]
mod linux_titlebar;
mod japanese_tokenizer;
mod text_stats;
mod http_client;
mod tab_lines;
mod tab_sync_snapshots;
mod system_fonts;
mod lookup_normalization;
mod japanese_deinflector;
mod local_audio;
mod player_library;
mod player_media;
mod player_posters;
use dictionary_import::{import_dictionaries, import_dictionary, repair_dictionary_database};
use epub_import::{epub_chapter, epub_cover, epub_drive_download, epub_drive_upload, epub_gallery, epub_open, epub_prune, epub_read_binary, epub_scan_folder, epub_search, epub_starter_discard, epub_starter_download, epub_store, import_epub};
use japanese_tokenizer::segment_text as segment_japanese_text;
use lookup_normalization::{japanese_lookup_variants, katakana_to_hiragana};
use player_media::{extract_player_clip, get_ffmpeg_status};

static APP_EXIT_REQUESTED: AtomicBool = AtomicBool::new(false);

pub struct ForegroundHistory {
    pub hwnds: Mutex<VecDeque<u64>>,
}

pub struct CaptureAgentState {
    pub runtime: Mutex<Option<CaptureAgentRuntime>>,
}

pub struct TextSyncState {
    pub runtime: Mutex<Option<TextSyncRuntime>>,
    pub lines: Arc<Mutex<VecDeque<TextSyncLine>>>,
    pub seq: Arc<Mutex<u64>>,
}

pub struct DiscordPresenceState {
    pub runtime: Arc<Mutex<Option<DiscordPresenceRuntime>>>,
}

static OAUTH_SERVER_PORT: OnceLock<Mutex<Option<u16>>> = OnceLock::new();

#[derive(serde::Serialize)]
struct OAuthServerStart {
    port: u16,
    redirect_uri: String,
    reused: bool,
}

#[derive(serde::Serialize)]
struct GlobalLookupCopyResult {
    x: i32,
    y: i32,
    text: Option<String>,
    context: Option<String>,
    cursor: Option<usize>,
    source: Option<String>,
    foreground_pid: Option<u32>,
    foreground_title: Option<String>,
    foreground_process: Option<String>,
}

#[tauri::command]
fn launch_anki() -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let mut candidates = Vec::new();
        if let Ok(path) = env::var("LOCALAPPDATA") {
            let local_app_data = PathBuf::from(&path);
            candidates.push(
                local_app_data
                    .join("AnkiProgramFiles")
                    .join(".venv")
                    .join("Scripts")
                    .join("anki.exe"),
            );
            candidates.push(
                local_app_data
                    .join("Programs")
                    .join("Anki")
                    .join("anki.exe"),
            );
        }
        if let Ok(path) = env::var("ProgramFiles") {
            candidates.push(PathBuf::from(path).join("Anki").join("anki.exe"));
        }
        if let Ok(path) = env::var("ProgramFiles(x86)") {
            candidates.push(PathBuf::from(path).join("Anki").join("anki.exe"));
        }

        for executable in candidates {
            if executable.is_file() {
                Command::new(&executable).spawn().map_err(|error| {
                    format!("Failed to start {}: {}", executable.display(), error)
                })?;
                return Ok(());
            }
        }

        Command::new("anki.exe")
            .spawn()
            .map(|_| ())
            .map_err(|_| "Anki не найден. Установите Anki или откройте его вручную.".to_string())
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .args(["-a", "Anki"])
            .spawn()
            .map(|_| ())
            .map_err(|error| format!("Failed to start Anki: {}", error))
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        Command::new("anki")
            .spawn()
            .map(|_| ())
            .map_err(|error| format!("Failed to start Anki: {}", error))
    }
}

#[tauri::command]
async fn anki_request(action: String, params: Value) -> Result<Value, String> {
    let mut payload = serde_json::json!({
        "action": &action,
        "version": 6,
        "params": params,
    });
    if let Some(api_key) = read_ankiconnect_api_key() {
        payload["key"] = Value::String(api_key);
    }

    // AnkiConnect is strictly local. Bypassing system/VPN proxies avoids sending
    // 127.0.0.1 traffic through a proxy which can reply with an unrelated 403.
    // Adding a note can make AnkiConnect download the audio first, which often
    // takes longer than a normal request; a too-short timeout reported failure
    // for notes that were actually added.
    let timeout = if matches!(action.as_str(), "addNote" | "addNotes" | "storeMediaFile" | "multi") {
        Duration::from_secs(45)
    } else {
        Duration::from_secs(8)
    };
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(timeout)
        .build()
        .map_err(|error| format!("Could not create AnkiConnect client: {error}"))?;
    let response = client
        .post("http://127.0.0.1:8765")
        .header(reqwest::header::ORIGIN, "http://localhost")
        .json(&payload)
        .send()
        .await
        .map_err(|error| {
            if error.is_timeout() {
                format!("AnkiConnect timed out: {error}")
            } else {
                format!("AnkiConnect is unavailable: {error}")
            }
        })?;

    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|error| format!("AnkiConnect response could not be read: {error}"))?;
    if !status.is_success() {
        return Err(format!("AnkiConnect HTTP {status}: {body}"));
    }

    let payload: Value = serde_json::from_str(&body)
        .map_err(|error| format!("Invalid AnkiConnect response: {error}"))?;
    if let Some(error) = payload.get("error").and_then(Value::as_str) {
        return Err(error.to_string());
    }
    Ok(payload.get("result").cloned().unwrap_or(Value::Null))
}

const SETSUNA_ANKI_ORIGINS: [&str; 5] = [
    "http://localhost",
    "http://tauri.localhost",
    "tauri://localhost",
    "http://127.0.0.1:1420",
    "http://localhost:1420",
];

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AnkiConnectConfigResult {
    path: String,
    changed: bool,
    requires_anki_restart: bool,
    origins: Vec<String>,
}

fn ankiconnect_config_path() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    let base = env::var_os("APPDATA")
        .map(PathBuf::from)
        .map(|path| path.join("Anki2"));

    #[cfg(target_os = "macos")]
    let base = env::var_os("HOME").map(PathBuf::from).map(|path| {
        path.join("Library")
            .join("Application Support")
            .join("Anki2")
    });

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let base = env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("HOME")
                .map(PathBuf::from)
                .map(|path| path.join(".local").join("share"))
        })
        .map(|path| path.join("Anki2"));

    base.map(|path| path.join("addons21").join("2055492159").join("config.json"))
}

fn read_ankiconnect_config() -> Option<(PathBuf, Value)> {
    let path = ankiconnect_config_path()?;
    let contents = fs::read_to_string(&path).ok()?;
    let config = serde_json::from_str(&contents).ok()?;
    Some((path, config))
}

fn read_ankiconnect_api_key() -> Option<String> {
    let (_, config) = read_ankiconnect_config()?;
    config
        .get("apiKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(str::to_string)
}

#[tauri::command]
fn configure_ankiconnect() -> Result<AnkiConnectConfigResult, String> {
    let path = ankiconnect_config_path()
        .ok_or_else(|| "Could not locate the Anki data directory on this computer.".to_string())?;
    if !path.is_file() {
        return Err(format!(
            "AnkiConnect config was not found at {}. Install add-on 2055492159 and restart Anki first.",
            path.display()
        ));
    }

    let contents = fs::read_to_string(&path)
        .map_err(|error| format!("Could not read {}: {error}", path.display()))?;
    let mut config: Value = serde_json::from_str(&contents)
        .map_err(|error| format!("AnkiConnect config is not valid JSON: {error}"))?;
    let original_config = config.clone();
    let object = config
        .as_object_mut()
        .ok_or_else(|| "AnkiConnect config must be a JSON object.".to_string())?;

    let mut origins = object
        .get("webCorsOriginList")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    origins.retain(|value| value.as_str() != Some("*"));
    for origin in SETSUNA_ANKI_ORIGINS {
        if !origins.iter().any(|value| value.as_str() == Some(origin)) {
            origins.push(Value::String(origin.to_string()));
        }
    }
    object.insert("webCorsOriginList".to_string(), Value::Array(origins));
    object
        .entry("webBindAddress".to_string())
        .or_insert_with(|| Value::String("127.0.0.1".to_string()));
    object
        .entry("webBindPort".to_string())
        .or_insert_with(|| Value::Number(8765.into()));

    if let Some(ignored) = object
        .get_mut("ignoreOriginList")
        .and_then(Value::as_array_mut)
    {
        ignored.retain(|value| {
            value
                .as_str()
                .map(|origin| !SETSUNA_ANKI_ORIGINS.contains(&origin))
                .unwrap_or(true)
        });
    } else {
        object.insert("ignoreOriginList".to_string(), Value::Array(Vec::new()));
    }

    let updated = serde_json::to_string_pretty(&config)
        .map_err(|error| format!("Could not serialize AnkiConnect config: {error}"))?;
    let changed = config != original_config;
    if changed {
        let backup_path = path.with_extension("json.setsuna-backup");
        if !backup_path.exists() {
            fs::copy(&path, &backup_path)
                .map_err(|error| format!("Could not back up AnkiConnect config: {error}"))?;
        }
        fs::write(&path, format!("{updated}\n"))
            .map_err(|error| format!("Could not write AnkiConnect config: {error}"))?;
    }

    Ok(AnkiConnectConfigResult {
        path: path.display().to_string(),
        changed,
        requires_anki_restart: changed,
        origins: SETSUNA_ANKI_ORIGINS
            .iter()
            .map(|origin| origin.to_string())
            .collect(),
    })
}

fn oauth_server_port_state() -> &'static Mutex<Option<u16>> {
    OAUTH_SERVER_PORT.get_or_init(|| Mutex::new(None))
}

#[cfg(target_os = "windows")]
fn clean_uia_lookup_text(text: &str) -> Option<String> {
    let cleaned = text
        .replace('\r', "")
        .replace('\n', "")
        .trim()
        .trim_matches(|c: char| {
            c.is_whitespace()
                || matches!(
                    c,
                    '「' | '」'
                        | '『'
                        | '』'
                        | '（'
                        | '）'
                        | '('
                        | ')'
                        | '['
                        | ']'
                        | '【'
                        | '】'
                        | '"'
                        | '\''
                        | '、'
                        | '。'
                        | '，'
                        | '．'
                        | '.'
                        | ','
                        | '!'
                        | '?'
                        | '！'
                        | '？'
                        | ':'
                        | ';'
                        | '：'
                        | '；'
                )
        })
        .to_string();
    if cleaned.is_empty() || cleaned.chars().count() > 80 {
        None
    } else {
        Some(cleaned)
    }
}

#[cfg(target_os = "windows")]
fn uia_text_under_cursor(point: POINT) -> Option<String> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let result = (|| -> Option<String> {
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            let pattern = uia_text_pattern_from_point(&automation, point)?;
            let range = pattern
                .RangeFromPoint(UiaPoint {
                    x: point.x,
                    y: point.y,
                })
                .ok()?;
            range.ExpandToEnclosingUnit(TextUnit_Word).ok()?;
            let _ = range.Select();
            let text = range.GetText(80).ok()?.to_string();
            clean_uia_lookup_text(&text)
        })();
        CoUninitialize();
        result
    }
}

#[cfg(target_os = "windows")]
unsafe fn uia_text_pattern_from_element(
    element: &IUIAutomationElement,
) -> Option<IUIAutomationTextPattern> {
    element.GetCurrentPatternAs(UIA_TextPatternId).ok()
}

#[cfg(target_os = "windows")]
unsafe fn uia_text_pattern_from_point(
    automation: &IUIAutomation,
    point: POINT,
) -> Option<IUIAutomationTextPattern> {
    let mut element = automation
        .ElementFromPoint(UiaPoint {
            x: point.x,
            y: point.y,
        })
        .ok()?;

    for _ in 0..8 {
        if let Some(pattern) = uia_text_pattern_from_element(&element) {
            return Some(pattern);
        }

        let walker = automation
            .RawViewWalker()
            .or_else(|_| automation.ControlViewWalker())
            .ok()?;
        element = walker.GetParentElement(&element).ok()?;
    }

    None
}

#[cfg(target_os = "windows")]
unsafe fn uia_name_from_point(automation: &IUIAutomation, point: POINT) -> Option<String> {
    let mut element = automation
        .ElementFromPoint(UiaPoint {
            x: point.x,
            y: point.y,
        })
        .ok()?;

    for _ in 0..8 {
        if let Ok(name) = element.CurrentName() {
            let text = name.to_string();
            if let Some(cleaned) = clean_uia_lookup_text(&text) {
                return Some(cleaned);
            }
            let context = normalize_uia_context(&text);
            if !context.trim().is_empty() && context.chars().count() <= 220 {
                return Some(context);
            }
        }

        let walker = automation
            .RawViewWalker()
            .or_else(|_| automation.ControlViewWalker())
            .ok()?;
        element = walker.GetParentElement(&element).ok()?;
    }

    None
}

#[cfg(target_os = "windows")]
fn normalize_uia_context(text: &str) -> String {
    text.replace('\r', "")
        .replace('\n', "")
        .chars()
        .collect::<String>()
}

#[cfg(target_os = "windows")]
fn uia_context_under_cursor(point: POINT) -> Option<(String, usize)> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let result = (|| -> Option<(String, usize)> {
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
            let pattern = uia_text_pattern_from_point(&automation, point)?;
            let caret = pattern
                .RangeFromPoint(UiaPoint {
                    x: point.x,
                    y: point.y,
                })
                .ok()?;

            let left = caret.Clone().ok()?;
            let right = caret.Clone().ok()?;
            let context = caret.Clone().ok()?;

            let _ =
                left.MoveEndpointByUnit(TextPatternRangeEndpoint_Start, TextUnit_Character, -48);
            let _ = left.MoveEndpointByRange(
                TextPatternRangeEndpoint_End,
                &caret,
                TextPatternRangeEndpoint_Start,
            );

            let _ = right.MoveEndpointByUnit(TextPatternRangeEndpoint_End, TextUnit_Character, 48);
            let _ = right.MoveEndpointByRange(
                TextPatternRangeEndpoint_Start,
                &caret,
                TextPatternRangeEndpoint_End,
            );

            let _ =
                context.MoveEndpointByUnit(TextPatternRangeEndpoint_Start, TextUnit_Character, -48);
            let _ =
                context.MoveEndpointByUnit(TextPatternRangeEndpoint_End, TextUnit_Character, 48);

            let left_text = normalize_uia_context(&left.GetText(96).ok()?.to_string());
            let context_text = normalize_uia_context(&context.GetText(160).ok()?.to_string());
            let cursor = left_text.chars().count().min(context_text.chars().count());
            if context_text.trim().is_empty() {
                None
            } else {
                Some((context_text, cursor))
            }
        })();
        CoUninitialize();
        result
    }
}

#[cfg(target_os = "windows")]
fn scintilla_word_under_cursor(point: POINT) -> Option<String> {
    const SCI_POSITIONFROMPOINTCLOSE: u32 = 2023;
    const SCI_SETSEL: u32 = 2160;
    const SCI_WORDSTARTPOSITION: u32 = 2266;
    const SCI_WORDENDPOSITION: u32 = 2267;
    const SCI_GETRANGEPOINTER: u32 = 2643;

    unsafe {
        let hwnd = WindowFromPoint(point);
        if hwnd.is_null() {
            return None;
        }
        let mut class_name = [0_u16; 96];
        let class_len = GetClassNameW(hwnd, class_name.as_mut_ptr(), class_name.len() as i32);
        if class_len <= 0 {
            return None;
        }
        let class_name = String::from_utf16_lossy(&class_name[..class_len as usize]);
        if !class_name.to_ascii_lowercase().contains("scintilla") {
            return None;
        }

        let mut client_point = point;
        if ScreenToClient(hwnd, &mut client_point) == 0 {
            return None;
        }
        let position = SendMessageW(
            hwnd,
            SCI_POSITIONFROMPOINTCLOSE,
            client_point.x as usize,
            client_point.y as isize,
        ) as isize;
        if position < 0 {
            return None;
        }
        let start = SendMessageW(hwnd, SCI_WORDSTARTPOSITION, position as usize, 1) as isize;
        let end = SendMessageW(hwnd, SCI_WORDENDPOSITION, position as usize, 1) as isize;
        let length = end.saturating_sub(start) as usize;
        if start < 0 || length == 0 || length > 160 {
            return None;
        }
        let remote_pointer =
            SendMessageW(hwnd, SCI_GETRANGEPOINTER, start as usize, length as isize)
                as *const winapi::ctypes::c_void;
        if remote_pointer.is_null() {
            return None;
        }

        let mut pid = 0_u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 {
            return None;
        }
        let process = OpenProcess(PROCESS_VM_READ | PROCESS_QUERY_INFORMATION, 0, pid);
        if process.is_null() {
            return None;
        }
        let mut bytes = vec![0_u8; length];
        let mut bytes_read = 0_usize;
        let read_ok = ReadProcessMemory(
            process,
            remote_pointer,
            bytes.as_mut_ptr() as *mut winapi::ctypes::c_void,
            length,
            &mut bytes_read,
        );
        CloseHandle(process);
        if read_ok == 0 || bytes_read == 0 {
            return None;
        }
        bytes.truncate(bytes_read);
        let text = String::from_utf8(bytes).ok()?;
        let text = clean_uia_lookup_text(&text)?;
        SendMessageW(hwnd, SCI_SETSEL, start as usize, end as isize);
        Some(text)
    }
}

#[cfg(target_os = "windows")]
#[tauri::command]
fn select_hovered_lookup_range(
    x: i32,
    y: i32,
    match_start: usize,
    match_len: usize,
) -> Result<(), String> {
    if match_len == 0 {
        return Ok(());
    }
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let result = (|| -> Result<(), String> {
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
                    .map_err(|error| error.to_string())?;
            let pattern = uia_text_pattern_from_point(&automation, POINT { x, y })
                .ok_or_else(|| "Text selection is not available here".to_string())?;
            let caret = pattern
                .RangeFromPoint(UiaPoint { x, y })
                .map_err(|error| error.to_string())?;
            let context = caret.Clone().map_err(|error| error.to_string())?;
            let _ =
                context.MoveEndpointByUnit(TextPatternRangeEndpoint_Start, TextUnit_Character, -48);
            let selection = context.Clone().map_err(|error| error.to_string())?;
            selection
                .MoveEndpointByRange(
                    TextPatternRangeEndpoint_End,
                    &context,
                    TextPatternRangeEndpoint_Start,
                )
                .map_err(|error| error.to_string())?;
            let _ = selection.MoveEndpointByUnit(
                TextPatternRangeEndpoint_Start,
                TextUnit_Character,
                match_start.min(i32::MAX as usize) as i32,
            );
            let _ = selection.MoveEndpointByUnit(
                TextPatternRangeEndpoint_End,
                TextUnit_Character,
                match_start.saturating_add(match_len).min(i32::MAX as usize) as i32,
            );
            selection.Select().map_err(|error| error.to_string())?;
            Ok(())
        })();
        CoUninitialize();
        result
    }
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
fn select_hovered_lookup_range(
    _x: i32,
    _y: i32,
    _match_start: usize,
    _match_len: usize,
) -> Result<(), String> {
    Err(global_lookup_unavailable_reason("selection"))
}

pub struct DiagnosticsState {
    pub frontend: Mutex<Option<Value>>,
}

pub struct JlModeState {
    pub last_line: Mutex<String>,
    /// Whether the Flow window is shown (it is shown/hidden through Win32
    /// directly, so the window's own visibility flag is not reliable).
    pub visible: AtomicBool,
    /// While Flow is collapsed into its bubble: the full window size and where
    /// the bubble sits inside it (logical px), to expand back around the bubble.
    pub collapsed: Mutex<Option<FlowCollapsedRect>>,
}

#[derive(Clone, Copy)]
pub struct FlowCollapsedRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub bubble_x: f64,
    pub bubble_y: f64,
    /// The bubble has its own place: expanding puts Flow back where it was
    /// instead of around the bubble.
    pub detached: bool,
}

/// Where the looked-up word is on screen (logical px): the lookup window is
/// placed under it, or above it when there is no room below.
#[derive(Clone, Copy, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowLookupAnchor {
    pub x: f64,
    pub top: f64,
    pub bottom: f64,
}

pub struct JlLookupState {
    pub payload: Mutex<Option<Value>>,
    pub anchor: Mutex<FlowLookupAnchor>,
    /// The lookup window is on screen (shown/hidden through Win32 directly).
    pub shown: AtomicBool,
    /// A thread is watching for clicks/taps outside the Flow windows.
    pub watching: AtomicBool,
}

pub struct FlowTimerState {
    pub paused: AtomicBool,
}

pub struct DiscordPresenceRuntime {
    pub client_id: String,
    pub client: DiscordIpcClient,
}

pub struct CaptureAgentRuntime {
    pub stop: Arc<AtomicBool>,
    pub port: u16,
    pub token: String,
}

pub struct TextSyncRuntime {
    pub stop: Arc<AtomicBool>,
    pub port: u16,
    pub token: String,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TextSyncLine {
    seq: u64,
    text: String,
    at_ms: u64,
    #[serde(default = "default_text_sync_kind")]
    kind: String,
    #[serde(default)]
    payload: Option<Value>,
}

fn default_text_sync_kind() -> String {
    "line".to_string()
}

#[derive(serde::Serialize, Clone)]
pub struct TextSyncStartResult {
    url: String,
    port: u16,
    token: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextSyncEventsResponse {
    ok: bool,
    seq: u64,
    lines: Vec<TextSyncLine>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct TextSyncRelayState {
    version: u8,
    device_id: String,
    updated_at_ms: u64,
    state_key: String,
    payload: Value,
}

#[derive(serde::Deserialize)]
struct TextSyncPushRequest {
    kind: String,
    payload: Value,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountAuthRequest {
    email: String,
    password: String,
    device_id: String,
    device_name: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountDeviceRequest {
    device_id: String,
    device_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    capture_agent_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    capture_agent_token: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct ProcessInfo {
    name: String,
    path: String,
    pid: u32,
    icon: Option<String>,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
pub struct CaptureWindowInfo {
    id: u64,
    title: String,
    app_name: String,
    process_name: String,
    path: String,
    pid: u32,
    width: u32,
    height: u32,
    is_focused: bool,
    is_recent: bool,
    icon: Option<String>,
}

#[derive(serde::Serialize, Clone)]
pub struct CaptureAgentStartResult {
    url: String,
    port: u16,
    token: String,
}

#[derive(serde::Deserialize)]
struct RemoteSourcesResponse {
    sources: Vec<CaptureWindowInfo>,
}

#[derive(serde::Deserialize)]
struct RemoteCaptureResponse {
    image: String,
}

#[derive(Clone, Debug)]
struct ScreenshotTarget {
    name: String,
    path: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscordPresencePayload {
    enabled: bool,
    client_id: String,
    details: String,
    state: String,
    activity_type: String,
    start_timestamp_ms: Option<i64>,
    large_image: Option<String>,
    large_text: Option<String>,
    small_image: Option<String>,
    small_text: Option<String>,
    button_label: Option<String>,
    button_url: Option<String>,
    second_button_label: Option<String>,
    second_button_url: Option<String>,
    /// Which field the member list shows after "Playing": "details" puts the
    /// reading title there instead of the app name.
    #[serde(default)]
    status_display: Option<String>,
}

static DIAGNOSTICS_LOG_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
const DIAGNOSTICS_LOG_MAX_BYTES: u64 = 8 * 1024 * 1024;
fn unix_time_ms() -> u128 {
    StdSystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn diagnostics_log_path(app: &tauri::AppHandle) -> PathBuf {
    get_data_path(app, "setsuna-diagnostics.log").unwrap_or_else(|_| {
        env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|dir| dir.join("setsuna-diagnostics.log")))
            .unwrap_or_else(|| PathBuf::from("setsuna-diagnostics.log"))
    })
}

fn append_diagnostics_line(app: &tauri::AppHandle, payload: Value) {
    let Ok(_guard) = DIAGNOSTICS_LOG_LOCK.get_or_init(|| Mutex::new(())).lock() else {
        return;
    };
    let path = diagnostics_log_path(app);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    let should_truncate = std::fs::metadata(&path)
        .map(|metadata| metadata.len() >= DIAGNOSTICS_LOG_MAX_BYTES)
        .unwrap_or(false);
    if let Ok(mut file) = OpenOptions::new()
        .create(true)
        .write(true)
        .append(!should_truncate)
        .truncate(should_truncate)
        .open(path)
    {
        let _ = writeln!(file, "{}", payload);
    }
}

fn collect_setsuna_processes() -> Vec<Value> {
    vec![current_process_memory_snapshot()]
}

#[cfg(target_os = "windows")]
fn current_process_memory_snapshot() -> Value {
    let exe_label = std::env::current_exe()
        .ok()
        .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
        .unwrap_or_else(|| "setsuna-reader.exe".to_string());
    unsafe {
        let process = GetCurrentProcess();
        let mut counters: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
        let ok = GetProcessMemoryInfo(
            process,
            &mut counters,
            std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
        );

        if ok != 0 {
            return serde_json::json!({
                "pid": std::process::id().to_string(),
                "name": exe_label,
                "role": "main",
                "memoryRaw": counters.WorkingSetSize,
                "privateRaw": counters.PagefileUsage,
                "peakMemoryRaw": counters.PeakWorkingSetSize,
                "source": "GetProcessMemoryInfo",
            });
        }
    }

    serde_json::json!({
        "pid": std::process::id().to_string(),
        "name": exe_label,
        "role": "main",
        "memoryRaw": 0,
        "source": "GetProcessMemoryInfoFailed",
    })
}

#[cfg(target_os = "linux")]
fn current_process_memory_snapshot() -> Value {
    // /proc/self/status reports these in kB. VmRSS is the closest analogue to
    // the Windows working set, VmHWM to the peak working set, and RssAnon to
    // the private (non file-backed) resident pages.
    fn read_kib(status: &str, key: &str) -> Option<u64> {
        status.lines().find_map(|line| {
            let rest = line.strip_prefix(key)?.strip_prefix(':')?;
            rest.split_whitespace().next()?.parse::<u64>().ok()
        })
    }

    if let Ok(status) = std::fs::read_to_string("/proc/self/status") {
        if let Some(rss_kib) = read_kib(&status, "VmRSS") {
            let mut snapshot = serde_json::json!({
                "pid": std::process::id().to_string(),
                "name": "Setsuna",
                "role": "main",
                "memoryRaw": rss_kib * 1024,
                "source": "/proc/self/status",
            });
            if let Some(peak_kib) = read_kib(&status, "VmHWM") {
                snapshot["peakMemoryRaw"] = (peak_kib * 1024).into();
            }
            if let Some(private_kib) = read_kib(&status, "RssAnon") {
                snapshot["privateRaw"] = (private_kib * 1024).into();
            }
            return snapshot;
        }
    }

    serde_json::json!({
        "pid": std::process::id().to_string(),
        "name": "Setsuna",
        "role": "main",
        "memoryRaw": 0,
        "source": "procStatusUnavailable",
    })
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn current_process_memory_snapshot() -> Value {
    serde_json::json!({
        "pid": std::process::id().to_string(),
        "name": "Setsuna",
        "role": "main",
        "memoryRaw": 0,
        "source": "unsupported",
    })
}

fn start_diagnostics_logger(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let dictionary_path = get_dictionary_db_path(&app).ok();
        let dictionary_bytes = dictionary_path
            .as_ref()
            .and_then(|path| std::fs::metadata(path).ok())
            .map(|metadata| metadata.len())
            .unwrap_or(0);
        append_diagnostics_line(
            &app,
            serde_json::json!({
                "ts": unix_time_ms(),
                "kind": "startup_snapshot",
                "dictionaryPath": dictionary_path.map(|path| path.to_string_lossy().to_string()).unwrap_or_default(),
                "dictionaryBytes": dictionary_bytes,
                "processes": collect_setsuna_processes(),
            }),
        );
    });
}

fn get_data_path(app: &tauri::AppHandle, filename: &str) -> Result<PathBuf, String> {
    if let Ok(current_exe) = env::current_exe() {
        if let Some(exe_dir) = current_exe.parent() {
            let data_dir = exe_dir.join("data");
            if exe_dir.join("portable.txt").exists() || data_dir.exists() {
                if !data_dir.exists() {
                    std::fs::create_dir_all(&data_dir).ok();
                }
                return Ok(data_dir.join(filename));
            }
        }
    }
    let app_dir = app
        .path()
        .app_data_dir()
        .map_err(|_| "Failed to access AppData".to_string())?;
    if !app_dir.exists() {
        std::fs::create_dir_all(&app_dir).map_err(|e| e.to_string())?;
    }
    Ok(app_dir.join(filename))
}

fn dictionary_entry_count(path: &Path) -> Option<i64> {
    core::database::dictionary_entry_count(path)
}

fn is_usable_dictionary(path: &Path) -> bool {
    dictionary_entry_count(path).unwrap_or(0) > 0
}

fn push_dictionary_candidate(candidates: &mut Vec<PathBuf>, path: PathBuf) {
    if path.exists() && !candidates.iter().any(|existing| existing == &path) {
        candidates.push(path);
    }
}

fn get_dictionary_db_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let primary = get_data_path(app, "dictionary.db")?;
    if is_usable_dictionary(&primary) {
        return Ok(primary);
    }

    let mut candidates = Vec::new();
    if let Ok(cwd) = env::current_dir() {
        for dir in cwd.ancestors() {
            push_dictionary_candidate(&mut candidates, dir.join("dictionary.db"));
            push_dictionary_candidate(&mut candidates, dir.join("target").join("dictionary.db"));
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            for dir in exe_dir.ancestors() {
                push_dictionary_candidate(&mut candidates, dir.join("dictionary.db"));
                push_dictionary_candidate(
                    &mut candidates,
                    dir.join("target").join("dictionary.db"),
                );
            }
        }
    }

    candidates.sort_by_key(|path| {
        std::cmp::Reverse(path.metadata().map(|m| m.modified().ok()).ok().flatten())
    });

    for candidate in candidates {
        if is_usable_dictionary(&candidate) {
            return Ok(candidate);
        }
    }

    Ok(primary)
}

fn install_panic_logger() {
    std::panic::set_hook(Box::new(|info| {
        let message = if let Some(location) = info.location() {
            format!(
                "panic at {}:{}: {}\n",
                location.file(),
                location.line(),
                info
            )
        } else {
            format!("panic: {}\n", info)
        };
        let log_path = env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|dir| dir.join("setsuna-crash.log")))
            .unwrap_or_else(|| PathBuf::from("setsuna-crash.log"));
        let _ = std::fs::write(log_path, message);
    }));
}

fn open_db(app: &tauri::AppHandle) -> Result<database_access::DatabaseConnection, String> {
    let db_path = get_dictionary_db_path(app)?;
    let mut db = database_access::DatabaseConnection::open(&db_path)?;
    core::database::ensure_canonical_schema(&mut db)?;
    Ok(db)
}

#[tauri::command]
fn get_diagnostics_log_path(app: tauri::AppHandle) -> Result<String, String> {
    Ok(diagnostics_log_path(&app).to_string_lossy().to_string())
}

#[tauri::command]
fn log_frontend_diagnostics(
    app: tauri::AppHandle,
    payload: Value,
    state: tauri::State<DiagnosticsState>,
) -> Result<(), String> {
    if let Ok(mut frontend) = state.frontend.lock() {
        *frontend = Some(payload.clone());
    }

    append_diagnostics_line(
        &app,
        serde_json::json!({
            "ts": unix_time_ms(),
            "kind": "frontend",
            "frontend": payload,
        }),
    );

    Ok(())
}

fn available_space_for_path(path: &Path) -> Option<u64> {
    let base = if path.is_dir() {
        path.to_path_buf()
    } else {
        path.parent()?.to_path_buf()
    };
    let resolved = base.canonicalize().unwrap_or(base);
    let disks = Disks::new_with_refreshed_list();
    disks
        .list()
        .iter()
        .filter(|disk| resolved.starts_with(disk.mount_point()))
        .max_by_key(|disk| disk.mount_point().components().count())
        .map(|disk| disk.available_space())
}

fn emit_drive_progress_phase(
    app: &tauri::AppHandle,
    operation: &str,
    transferred: u64,
    total: u64,
    phase: Option<&str>,
) {
    let percent = if total == 0 {
        0
    } else {
        ((transferred.saturating_mul(100) / total).min(100)) as u8
    };
    let _ = app.emit(
        "drive_dictionary_progress",
        DriveTransferProgress {
            operation: operation.to_string(),
            transferred,
            total,
            percent,
            phase: phase.map(str::to_string),
        },
    );
}

fn resumable_next_offset(range: Option<&str>) -> u64 {
    range
        .and_then(|value| value.rsplit('-').next())
        .and_then(|value| value.parse::<u64>().ok())
        .map(|last| last.saturating_add(1))
        .unwrap_or(0)
}

async fn query_resumable_upload_offset(
    client: &reqwest::Client,
    url: &str,
    file_len: u64,
) -> Result<u64, String> {
    let response = client
        .put(url)
        .header("Content-Length", "0")
        .header("Content-Range", format!("bytes */{}", file_len))
        .body(Vec::<u8>::new())
        .send()
        .await
        .map_err(|error| format!("Failed to query dictionary upload state: {}", error.without_url()))?;

    if response.status().is_success() {
        return Ok(file_len);
    }
    if response.status().as_u16() == 308 {
        return Ok(resumable_next_offset(
            response
                .headers()
                .get("range")
                .and_then(|value| value.to_str().ok()),
        )
        .min(file_len));
    }
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Err("Google Drive upload session expired. Start the upload again.".to_string());
    }

    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    Err(format!(
        "Failed to query dictionary upload state: {} - {}",
        status, body
    ))
}

fn dictionary_effective_size(path: &Path) -> u64 {
    let main_size = fs::metadata(path).map(|metadata| metadata.len()).unwrap_or(0);
    let wal_size = fs::metadata(sqlite_sidecar(path, "-wal"))
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    main_size.saturating_add(wal_size)
}

#[tauri::command]
fn get_dictionary_storage_info(app: tauri::AppHandle) -> Result<DictionaryStorageInfo, String> {
    let path = get_dictionary_db_path(&app)?;
    let size = dictionary_effective_size(&path);
    Ok(DictionaryStorageInfo {
        path: path.to_string_lossy().into_owned(),
        size,
        available_bytes: available_space_for_path(&path),
    })
}

/// Folds any pending SQLite WAL frames into `dictionary.db` and returns the
/// exact post-checkpoint byte size so `X-Upload-Content-Length` matches what
/// `upload_db_to_drive` actually sends to Google Drive.
#[tauri::command]
async fn prepare_dictionary_for_upload(app: tauri::AppHandle) -> Result<DictionaryStorageInfo, String> {
    let db_path = get_dictionary_db_path(&app)?;
    tauri::async_runtime::spawn_blocking(move || -> Result<DictionaryStorageInfo, String> {
        if !db_path.exists() {
            return Err("Dictionary database does not exist yet.".to_string());
        }
        #[cfg(target_os = "windows")]
        let _pause = global_lookup::pause_live_lookup_db();
        let _exclusive = database_access::replacing_blocking(Duration::from_secs(3))?;
        checkpoint_dictionary_wal(&db_path)?;
        let size = fs::metadata(&db_path)
            .map(|metadata| metadata.len())
            .unwrap_or(0);
        if size == 0 {
            return Err("Dictionary database is empty.".to_string());
        }
        Ok(DictionaryStorageInfo {
            path: db_path.to_string_lossy().into_owned(),
            size,
            available_bytes: available_space_for_path(&db_path),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn store_google_refresh_token(refresh_token: String) -> Result<(), String> {
    if refresh_token.trim().is_empty() {
        return Err("Google refresh token is empty".to_string());
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let entry = keyring::Entry::new("com.serichka.setsuna", "google-drive")
            .map_err(|e| format!("Credential storage is unavailable: {}", e))?;
        return entry
            .set_password(refresh_token.trim())
            .map_err(|e| format!("Failed to protect Google credentials: {}", e));
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        Err("Secure Google credential storage is not available on mobile yet".to_string())
    }
}

#[tauri::command]
fn load_google_refresh_token() -> Result<Option<String>, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let entry = keyring::Entry::new("com.serichka.setsuna", "google-drive")
            .map_err(|e| format!("Credential storage is unavailable: {}", e))?;
        return match entry.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(format!("Failed to read Google credentials: {}", error)),
        };
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        Ok(None)
    }
}

#[tauri::command]
fn delete_google_refresh_token() -> Result<(), String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let entry = keyring::Entry::new("com.serichka.setsuna", "google-drive")
            .map_err(|e| format!("Credential storage is unavailable: {}", e))?;
        return match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(format!("Failed to remove Google credentials: {}", error)),
        };
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        Ok(())
    }
}

/// The dictionary DB runs in WAL mode: recent writes may live only in
/// `dictionary.db-wal`. Fold them into the main file before it is copied/replaced.
fn checkpoint_dictionary_wal(db_path: &Path) -> Result<(), String> {
    if !db_path.exists() {
        return Ok(());
    }
    let conn = Connection::open(db_path).map_err(|e| format!("Failed to open dictionary database: {}", e))?;
    conn.busy_timeout(Duration::from_secs(10)).map_err(|e| e.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let busy: i64 = conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get::<_, i64>(0))
            .map_err(|e| format!("Failed to checkpoint dictionary database: {}", e))?;
        if busy == 0 {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err("Dictionary database is busy; try again after the current import or lookup finishes.".to_string());
        }
        std::thread::sleep(Duration::from_millis(80));
    }
}

fn sqlite_sidecar(db_path: &Path, suffix: &str) -> PathBuf {
    let mut name = db_path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

#[tauri::command]
async fn upload_db_to_drive(
    app: tauri::AppHandle,
    url: String,
    token: String,
) -> Result<(), String> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    let db_path = get_dictionary_db_path(&app)?;
    if !db_path.exists() {
        return Err("Dictionary database does not exist yet.".to_string());
    }
    let wal_has_data = fs::metadata(sqlite_sidecar(&db_path, "-wal"))
        .map(|metadata| metadata.len() > 0)
        .unwrap_or(false);
    if wal_has_data {
        let path = db_path.clone();
        tauri::async_runtime::spawn_blocking(move || {
            #[cfg(target_os = "windows")]
            let _pause = global_lookup::pause_live_lookup_db();
            let _exclusive = database_access::replacing_blocking(Duration::from_secs(3))?;
            checkpoint_dictionary_wal(&path)
        })
        .await
        .map_err(|e| e.to_string())??;
    }
    let mut file = tokio::fs::File::open(&db_path)
        .await
        .map_err(|e| format!("Failed to open dictionary database: {}", e))?;
    let file_len = file
        .metadata()
        .await
        .map_err(|e| format!("Failed to inspect dictionary database: {}", e))?
        .len();
    if file_len == 0 {
        return Err("Dictionary database is empty.".to_string());
    }
    let client = http_client::builder()
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {}", e))?;
    emit_drive_progress_phase(&app, "upload", 0, file_len, Some("uploading"));

    if !url.contains("uploadType=resumable") && !url.contains("upload_id=") {
        let stream = tokio_util::io::ReaderStream::new(file);
        let body = reqwest::Body::wrap_stream(stream);
        let res = client
            .patch(&url)
            .bearer_auth(token)
            .header("Content-Type", "application/octet-stream")
            .header("Content-Length", file_len.to_string())
            .body(body)
            .send()
            .await
            .map_err(|e| format!("Failed to upload dictionary database: {}", e.without_url()))?;
        if !res.status().is_success() {
            let status = res.status();
            let body = res.text().await.unwrap_or_default();
            return Err(format!(
                "Dictionary database upload failed: {} - {}",
                status, body
            ));
        }
        emit_drive_progress_phase(&app, "upload", file_len, file_len, Some("uploading"));
        return Ok(());
    }

    const CHUNK_SIZE: usize = 8 * 1024 * 1024;
    let mut offset = 0_u64;
    while offset < file_len {
        file.seek(std::io::SeekFrom::Start(offset))
            .await
            .map_err(|e| format!("Failed to seek dictionary database: {}", e))?;
        let amount = ((file_len - offset) as usize).min(CHUNK_SIZE);
        let mut chunk = vec![0_u8; amount];
        file.read_exact(&mut chunk)
            .await
            .map_err(|e| format!("Failed to read dictionary database: {}", e))?;
        let end = offset + amount as u64 - 1;
        let mut attempts = 0_u8;
        loop {
            attempts += 1;
            // The resumable session URI (`upload_id=...`) acts as the session
            // credential; omitting Bearer avoids 401 failures if a multi-GB
            // upload runs past the 1-hour access token lifetime.
            let result = client
                .put(&url)
                .header("Content-Type", "application/octet-stream")
                .header("Content-Length", amount.to_string())
                .header(
                    "Content-Range",
                    format!("bytes {}-{}/{}", offset, end, file_len),
                )
                .body(chunk.clone())
                .send()
                .await;
            match result {
                Ok(response) if response.status().is_success() => {
                    offset = file_len;
                    break;
                }
                Ok(response) if response.status().as_u16() == 308 => {
                    let confirmed = resumable_next_offset(
                        response
                            .headers()
                            .get("range")
                            .and_then(|value| value.to_str().ok()),
                    )
                    .min(file_len);
                    if confirmed > offset {
                        offset = confirmed;
                        break;
                    }
                    if attempts >= 4 {
                        return Err(
                            "Google Drive did not accept the current dictionary chunk.".to_string()
                        );
                    }
                }
                Ok(response) => {
                    let status = response.status();
                    let retryable = status.is_server_error() || status.as_u16() == 429;
                    let body = response.text().await.unwrap_or_default();
                    if retryable && attempts < 4 {
                        tokio::time::sleep(Duration::from_millis(500 * attempts as u64)).await;
                        if let Ok(confirmed) =
                            query_resumable_upload_offset(&client, &url, file_len).await
                        {
                            if confirmed > offset {
                                offset = confirmed;
                                break;
                            }
                        }
                        continue;
                    }
                    return Err(format!(
                        "Dictionary database upload failed: {} - {}",
                        status, body
                    ));
                }
                Err(error) if attempts < 4 => {
                    let _ = error;
                    tokio::time::sleep(Duration::from_millis(500 * attempts as u64)).await;
                    if let Ok(confirmed) =
                        query_resumable_upload_offset(&client, &url, file_len).await
                    {
                        if confirmed > offset {
                            offset = confirmed;
                            break;
                        }
                    }
                }
                Err(error) => {
                    return Err(format!(
                        "Failed to upload dictionary database: {}",
                        error.without_url()
                    ))
                }
            }
        }
        emit_drive_progress_phase(&app, "upload", offset, file_len, Some("uploading"));
    }
    Ok(())
}

static DRIVE_DOWNLOAD_ACTIVE: AtomicBool = AtomicBool::new(false);

struct DriveDownloadGuard(PathBuf);
impl Drop for DriveDownloadGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
        let _ = fs::remove_file(sqlite_sidecar(&self.0, "-wal"));
        let _ = fs::remove_file(sqlite_sidecar(&self.0, "-shm"));
        DRIVE_DOWNLOAD_ACTIVE.store(false, Ordering::SeqCst);
    }
}

#[tauri::command]
async fn download_db_from_drive(
    app: tauri::AppHandle,
    url: String,
    token: String,
    expected_size: Option<u64>,
) -> Result<(), String> {
    if DRIVE_DOWNLOAD_ACTIVE.swap(true, Ordering::SeqCst) {
        return Err("A dictionary download is already running.".to_string());
    }
    let db_path = get_data_path(&app, "dictionary.db")?;
    let temp_path = db_path.with_extension("db.drive-download");
    let rollback_path = db_path.with_extension("db.before-drive-restore");
    let guard = DriveDownloadGuard(temp_path.clone());

    if expected_size == Some(0) {
        return Err("The dictionary on Google Drive is empty. Upload it again first.".to_string());
    }
    if let (Some(total), Some(available)) = (expected_size, available_space_for_path(&db_path)) {
        let margin = (total / 50).max(32 * 1024 * 1024);
        if available < total.saturating_add(margin) {
            return Err(format!(
                "Not enough local disk space. Need at least {} bytes, available {} bytes.",
                total.saturating_add(margin),
                available
            ));
        }
    }

    let downloaded = drive_download::download(
        &drive_download::client()?,
        &url,
        &token,
        &temp_path,
        expected_size,
        |done, total, phase| {
            emit_drive_progress_phase(&app, "download", done, total, Some(phase));
        },
    )
    .await?;

    let replace_temp = temp_path.clone();
    let replace_db = db_path.clone();
    let replace_rollback = rollback_path.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        // Keep cleanup/active guard alive through validation and replacement.
        let _guard = guard;
        let mut header = [0_u8; 16];
        fs::File::open(&replace_temp)
            .and_then(|mut file| file.read_exact(&mut header))
            .map_err(|e| format!("Failed to read downloaded dictionary database: {}", e))?;
        if &header != b"SQLite format 3\0" {
            return Err("Downloaded file is not a SQLite dictionary database.".to_string());
        }
        {
            let mut validation = Connection::open(&replace_temp)
                .map_err(|e| format!("Failed to open downloaded dictionary database: {}", e))?;
            let check: String = validation
                .query_row("PRAGMA quick_check", [], |row| row.get(0))
                .map_err(|e| format!("Failed to verify downloaded dictionary: {}", e))?;
            if check != "ok" {
                return Err(format!("Downloaded dictionary is damaged: {}", check));
            }
            if !core::database::table_exists(&validation, "entries")?
                && !core::database::table_exists(&validation, "dictionary")?
            {
                return Err("The downloaded SQLite file is not a Setsuna dictionary.".to_string());
            }
            core::database::configure_connection(&validation)?;
            core::database::ensure_canonical_schema(&mut validation)?;
            validation
                .execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;")
                .map_err(|e| format!("Failed to prepare downloaded dictionary: {}", e))?;
        }
        // Release background Windows live-lookup handle & acquire exclusive DB lock
        // so renaming `dictionary.db` never fails with OS sharing violation (error 32).
        #[cfg(target_os = "windows")]
        let _pause = global_lookup::pause_live_lookup_db();
        let _exclusive = database_access::replacing_blocking(Duration::from_secs(3))?;

        checkpoint_dictionary_wal(&replace_db)?;
        for suffix in ["-wal", "-shm"] {
            let _ = fs::remove_file(sqlite_sidecar(&replace_db, suffix));
        }
        let _ = fs::remove_file(&replace_rollback);
        if replace_db.exists() {
            fs::rename(&replace_db, &replace_rollback)
                .map_err(|e| format!("Failed to prepare dictionary replacement: {}", e))?;
        }
        if let Err(error) = fs::rename(&replace_temp, &replace_db) {
            if replace_rollback.exists() {
                let _ = fs::rename(&replace_rollback, &replace_db);
            }
            return Err(format!("Failed to apply downloaded dictionary: {}", error));
        }
        let _ = fs::remove_file(&replace_rollback);
        for suffix in ["-wal", "-shm"] {
            let _ = fs::remove_file(sqlite_sidecar(&replace_db, suffix));
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("Dictionary restore worker failed: {}", e))??;

    emit_drive_progress_phase(&app, "download", downloaded, downloaded, Some("done"));
    Ok(())
}

#[tauri::command]
async fn start_oauth_server(app: tauri::AppHandle) -> Result<OAuthServerStart, String> {
    {
        let guard = oauth_server_port_state()
            .lock()
            .map_err(|e| format!("OAuth server state is locked: {}", e))?;
        if let Some(port) = *guard {
            return Ok(OAuthServerStart {
                port,
                redirect_uri: format!("http://127.0.0.1:{}", port),
                reused: true,
            });
        }
    }

    let listener = TcpListener::bind("127.0.0.1:1337")
        .or_else(|err| {
            if err.kind() == std::io::ErrorKind::AddrInUse {
                TcpListener::bind("127.0.0.1:0")
            } else {
                Err(err)
            }
        })
        .map_err(|e| format!("Failed to start local OAuth callback server: {}", e))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("Failed to configure local OAuth callback server: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read local OAuth callback address: {}", e))?
        .port();
    {
        let mut guard = oauth_server_port_state()
            .lock()
            .map_err(|e| format!("OAuth server state is locked: {}", e))?;
        *guard = Some(port);
    }

    std::thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(600);
        loop {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    prepare_accepted_stream(&stream);
                    if let Ok(request) = read_http_request(&mut stream) {
                        if request.starts_with("GET ") {
                            let first_line = request.lines().next().unwrap_or("");
                            let parts: Vec<&str> = first_line.split_whitespace().collect();
                            if parts.len() > 1 {
                                let path = parts[1];
                                if let Some(query) = path.split('?').nth(1) {
                                    let mut has_code_or_error = false;
                                    for pair in query.split('&') {
                                        let mut kv = pair.split('=');
                                        if matches!(kv.next(), Some("code") | Some("error")) {
                                            has_code_or_error = true;
                                            break;
                                        }
                                    }
                                    if has_code_or_error {
                                        let callback_url =
                                            format!("http://127.0.0.1:{}{}", port, path);
                                        let _ = app.emit("oauth_code", callback_url);
                                        let html = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Setsuna</title></head><body style=\"background:#1a1a1a;color:#fff;text-align:center;padding:48px 24px;font-family:sans-serif;\"><h1>Code received</h1><p>Return to Setsuna to finish connecting Google Drive.</p><p style=\"color:#999\">Код получен. Вернитесь в Setsuna для завершения подключения.</p></body></html>";
                                        let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\r\n{}", html.len(), html).as_bytes());
                                        break;
                                    }
                                }
                            }
                        }
                        let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if Instant::now() >= deadline {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(_) => break,
            }
        }
        if let Ok(mut guard) = oauth_server_port_state().lock() {
            if *guard == Some(port) {
                *guard = None;
            }
        }
    });
    Ok(OAuthServerStart {
        port,
        redirect_uri: format!("http://127.0.0.1:{}", port),
        reused: false,
    })
}

#[tauri::command]
async fn save_sync_file(path: String, content: String) -> Result<(), String> {
    std::fs::write(&path, content).map_err(|e| e.to_string())
}

#[tauri::command]
async fn load_sync_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| e.to_string())
}

#[tauri::command]
async fn save_workspace_state(app: AppHandle, content: String) -> Result<(), String> {
    serde_json::from_str::<Value>(&content)
        .map_err(|error| format!("Invalid workspace state: {error}"))?;
    let path = get_data_path(&app, "workspace-state.json")?;
    let temporary = path.with_extension("json.tmp");
    let backup = path.with_extension("json.bak");

    tokio::fs::write(&temporary, content)
        .await
        .map_err(|error| format!("Failed to write workspace state: {error}"))?;
    if path.exists() {
        let _ = tokio::fs::copy(&path, &backup).await;
        tokio::fs::remove_file(&path)
            .await
            .map_err(|error| format!("Failed to replace workspace state: {error}"))?;
    }
    if let Err(error) = tokio::fs::rename(&temporary, &path).await {
        if backup.exists() && !path.exists() {
            let _ = tokio::fs::copy(&backup, &path).await;
        }
        return Err(format!("Failed to save workspace state: {error}"));
    }
    Ok(())
}

#[tauri::command]
async fn load_workspace_state(app: AppHandle) -> Result<Option<String>, String> {
    let path = get_data_path(&app, "workspace-state.json")?;
    let backup = path.with_extension("json.bak");
    for candidate in [path, backup] {
        let Ok(content) = tokio::fs::read_to_string(&candidate).await else {
            continue;
        };
        if serde_json::from_str::<Value>(&content).is_ok() {
            return Ok(Some(content));
        }
    }
    Ok(None)
}

fn emit_jl_mode_line(app: AppHandle, text: String) {
    let text = text.trim().to_string();
    if text.is_empty() {
        return;
    }
    if app.get_webview_window("jl_mode").is_none() {
        return;
    }

    std::thread::spawn(move || {
        for delay in [30_u64, 120, 320, 700, 1400] {
            std::thread::sleep(Duration::from_millis(delay));
            if let Some(window) = app.get_webview_window("jl_mode") {
                let _ = window.emit("jl_mode_line", text.clone());
            } else {
                break;
            }
        }
    });
}

#[tauri::command]
fn set_jl_mode_line(
    app: AppHandle,
    state: State<'_, JlModeState>,
    text: String,
) -> Result<(), String> {
    let normalized = text.trim().to_string();
    {
        let mut last_line = state.last_line.lock().unwrap_or_else(|e| e.into_inner());
        *last_line = normalized.clone();
    }
    emit_jl_mode_line(app, normalized);
    Ok(())
}

#[tauri::command]
fn get_jl_mode_line(state: State<'_, JlModeState>) -> String {
    state
        .last_line
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

// ---- Setsuna Flow windows ----
//
// Flow floats over a game. Both of its windows are created non-focusable and
// are shown with SW_SHOWNOACTIVATE, so opening Flow, looking a word up or
// clicking inside never takes keyboard focus away from the game (many games
// pause or drop input when they lose focus). tao's own show() always uses
// SW_SHOW, which activates the window, hence the direct Win32 calls.

const FLOW_LOOKUP_WIDTH: f64 = 440.0;
const FLOW_LOOKUP_MAX_HEIGHT: f64 = 540.0;
const FLOW_LOOKUP_MIN_HEIGHT: f64 = 140.0;

#[cfg(target_os = "windows")]
fn flow_hwnd(window: &tauri::WebviewWindow) -> Option<windows::Win32::Foundation::HWND> {
    window
        .hwnd()
        .ok()
        .map(|handle| windows::Win32::Foundation::HWND(handle.0 as _))
}

fn show_flow_window(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "windows")]
    webview_recovery::set_visible(window, true);
    #[cfg(target_os = "windows")]
    if let Some(hwnd) = flow_hwnd(window) {
        use windows::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, ShowWindow, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
            SWP_SHOWWINDOW, SW_SHOWNOACTIVATE,
        };
        unsafe {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = SetWindowPos(
                hwnd,
                HWND_TOPMOST,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
        }
        return;
    }
    let _ = window.show();
}

fn hide_flow_window(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "windows")]
    if let Some(hwnd) = flow_hwnd(window) {
        use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
        unsafe {
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
        webview_recovery::set_visible(window, false);
        return;
    }
    let _ = window.hide();
}

fn set_flow_visible(app: &AppHandle, visible: bool) {
    if let Some(state) = app.try_state::<JlModeState>() {
        state.visible.store(visible, Ordering::SeqCst);
    }
    let _ = app.emit("setsuna://flow-visibility", visible);
}

fn build_flow_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    let window = tauri::WebviewWindowBuilder::new(app, "jl_mode", WebviewUrl::App("jl-window.html".into()))
        .title("Setsuna Flow")
        .visible(false)
        .focused(false)
        .focusable(false)
        .decorations(false)
        .transparent(true)
        .background_color(Color(0, 0, 0, 0))
        .shadow(false)
        .resizable(true)
        .always_on_top(true)
        .skip_taskbar(false)
        // 46 px on top is the transparent strip for the control bar.
        .inner_size(900.0, 236.0)
        .min_inner_size(260.0, 136.0)
        .build()
        .map_err(|error| format!("Failed to create Setsuna Flow window: {error}"))?;
    restore_flow_geometry(&window);
    let handle = app.clone();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_)) {
            schedule_flow_geometry_save(&handle);
        }
    });
    Ok(window)
}

// Flow's place and size survive a restart (the window-state plugin only keeps
// the main window: it would also save Flow while folded into the bubble).
#[derive(serde::Serialize, serde::Deserialize, Clone, Copy)]
struct FlowGeometry {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

static FLOW_GEOMETRY_SAVE_PENDING: AtomicBool = AtomicBool::new(false);

fn flow_geometry_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join("flow-window.json"))
}

fn restore_flow_geometry(window: &tauri::WebviewWindow) {
    let Some(path) = flow_geometry_path(window.app_handle()) else { return };
    let Some(saved) = std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<FlowGeometry>(&raw).ok())
    else {
        return;
    };
    if saved.width < FLOW_MIN_WIDTH || saved.height < FLOW_MIN_HEIGHT {
        return;
    }
    // Skip a place on a monitor that is gone: its grab corner must be on a screen.
    let on_screen = window.available_monitors().map(|monitors| monitors.iter().any(|monitor| {
        let scale = monitor.scale_factor();
        let area = monitor.work_area();
        let (left, top) = (area.position.x as f64 / scale, area.position.y as f64 / scale);
        let (right, bottom) = (left + area.size.width as f64 / scale, top + area.size.height as f64 / scale);
        let (x, y) = (saved.x + 60.0, saved.y + 30.0);
        x >= left && x < right && y >= top && y < bottom
    })).unwrap_or(false);
    let _ = window.set_size(tauri::LogicalSize::new(saved.width, saved.height));
    if on_screen {
        let _ = window.set_position(tauri::LogicalPosition::new(saved.x, saved.y));
    }
}

/// Saves Flow's rect at most every 0.7 s while it is being moved or resized.
/// Folded into the bubble it is not saved (that is the bubble's place).
fn schedule_flow_geometry_save(app: &AppHandle) {
    if FLOW_GEOMETRY_SAVE_PENDING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(700));
        FLOW_GEOMETRY_SAVE_PENDING.store(false, Ordering::SeqCst);
        let collapsed = app
            .try_state::<JlModeState>()
            .map(|state| state.collapsed.lock().unwrap_or_else(|error| error.into_inner()).is_some())
            .unwrap_or(false);
        let Some(window) = app.get_webview_window("jl_mode") else { return };
        if collapsed || window.is_minimized().unwrap_or(false) {
            return;
        }
        let (Ok(scale), Ok(position), Ok(size)) = (window.scale_factor(), window.outer_position(), window.inner_size()) else { return };
        let geometry = FlowGeometry {
            x: position.x as f64 / scale,
            y: position.y as f64 / scale,
            width: size.width as f64 / scale,
            height: size.height as f64 / scale,
        };
        if geometry.width < FLOW_MIN_WIDTH || geometry.height < FLOW_MIN_HEIGHT {
            return;
        }
        if let (Some(path), Ok(raw)) = (flow_geometry_path(&app), serde_json::to_string(&geometry)) {
            if let Some(dir) = path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let _ = std::fs::write(path, raw);
        }
    });
}

fn build_flow_lookup_window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
    let mut builder = tauri::WebviewWindowBuilder::new(
        app,
        "jl_lookup",
        WebviewUrl::App("jl-popup.html".into()),
    )
    .title("Setsuna Flow Lookup")
    .visible(false)
    .focused(false)
    .focusable(false)
    .decorations(false)
    .transparent(true)
    .background_color(Color(0, 0, 0, 0))
    .shadow(false)
    .resizable(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .inner_size(FLOW_LOOKUP_WIDTH, 360.0);
    if let Some(owner) = app.get_webview_window("jl_mode") {
        builder = builder
            .parent(&owner)
            .map_err(|error| format!("Failed to attach Setsuna Flow lookup window: {error}"))?;
    }
    let win = builder
        .build()
        .map_err(|error| format!("Failed to create Setsuna Flow lookup window: {error}"))?;
    #[cfg(target_os = "windows")]
    if let Ok(hwnd) = win.hwnd() {
        use winapi::shared::windef::HWND;
        use winapi::um::winuser::{
            GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, GWL_STYLE,
            HWND_TOPMOST, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, WS_BORDER,
            WS_CAPTION, WS_DLGFRAME, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW, WS_MAXIMIZEBOX,
            WS_MINIMIZEBOX, WS_POPUP, WS_SYSMENU, WS_THICKFRAME,
        };
        let raw = hwnd.0 as HWND;
        unsafe {
            let st = GetWindowLongPtrW(raw, GWL_STYLE);
            let strip = (WS_CAPTION | WS_THICKFRAME | WS_BORDER | WS_DLGFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX) as isize;
            SetWindowLongPtrW(raw, GWL_STYLE, (st & !strip) | (WS_POPUP as isize));
            let ex = GetWindowLongPtrW(raw, GWL_EXSTYLE);
            SetWindowLongPtrW(raw, GWL_EXSTYLE, (ex & !(WS_EX_APPWINDOW as isize)) | (WS_EX_TOOLWINDOW as isize));
            SetWindowPos(raw, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED);
        }
    }
    Ok(win)
}

#[tauri::command]
fn open_jl_mode_window(
    app: AppHandle,
    state: State<'_, JlModeState>,
    initial_text: Option<String>,
) -> Result<(), String> {
    let text_to_send = initial_text
        .filter(|text| !text.trim().is_empty())
        .unwrap_or_else(|| {
            state
                .last_line
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
        });

    if !text_to_send.trim().is_empty() {
        let mut last_line = state.last_line.lock().unwrap_or_else(|e| e.into_inner());
        *last_line = text_to_send.clone();
    }

    flow_overlay::stop(&app, None);
    let window = match app.get_webview_window("jl_mode") {
        Some(window) => window,
        None => build_flow_window(&app)?,
    };
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    show_flow_window(&window);
    set_flow_visible(&app, true);
    if !text_to_send.trim().is_empty() {
        let _ = window.emit("jl_mode_line", text_to_send.clone());
    }
    emit_jl_mode_line(app, text_to_send);
    Ok(())
}

#[tauri::command]
fn close_jl_mode_window(app: AppHandle) {
    flow_overlay::stop(&app, None);
    hide_flow_lookup(&app);
    if let Some(window) = app.get_webview_window("jl_mode") {
        hide_flow_window(&window);
    }
    set_flow_visible(&app, false);
}

#[tauri::command]
fn is_jl_mode_window_open(state: State<'_, JlModeState>) -> bool {
    state.visible.load(Ordering::SeqCst)
}

/// Places the lookup window under the word, or above it when the screen has
/// no room below, keeping it inside the monitor's work area.
fn place_flow_lookup_window(window: &tauri::WebviewWindow, anchor: FlowLookupAnchor, height: f64) {
    // The monitor with the word; the lookup may still be on another one.
    let monitor = window
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .find(|monitor| {
            let scale = monitor.scale_factor();
            let (left, top) = (monitor.position().x as f64 / scale, monitor.position().y as f64 / scale);
            anchor.x >= left && anchor.x < left + monitor.size().width as f64 / scale
                && anchor.top >= top && anchor.top < top + monitor.size().height as f64 / scale
        })
        .or_else(|| window.current_monitor().ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten());
    let (left, top, right, bottom) = match &monitor {
        Some(monitor) => {
            let scale = monitor.scale_factor();
            let area = monitor.work_area();
            let left = area.position.x as f64 / scale;
            let top = area.position.y as f64 / scale;
            (
                left,
                top,
                left + area.size.width as f64 / scale,
                top + area.size.height as f64 / scale,
            )
        }
        None => (0.0, 0.0, 1920.0, 1080.0),
    };
    let gap = 8.0;
    let y = if anchor.bottom + gap + height <= bottom {
        anchor.bottom + gap
    } else if anchor.top - gap - height >= top {
        anchor.top - gap - height
    } else {
        (bottom - height).max(top)
    };
    let x = (anchor.x - 18.0).clamp(left, (right - FLOW_LOOKUP_WIDTH).max(left));
    let _ = window.set_size(tauri::LogicalSize::new(FLOW_LOOKUP_WIDTH, height));
    let _ = window.set_position(tauri::LogicalPosition::new(x, y));
}

#[tauri::command]
fn show_jl_lookup_window(
    app: AppHandle,
    state: State<'_, JlLookupState>,
    payload: serde_json::Value,
    anchor: FlowLookupAnchor,
) -> Result<(), String> {
    *state.payload.lock().unwrap_or_else(|error| error.into_inner()) = Some(payload.clone());
    *state.anchor.lock().unwrap_or_else(|error| error.into_inner()) = anchor;

    let window = match app.get_webview_window("jl_lookup") {
        Some(window) => window,
        None => build_flow_lookup_window(&app)?,
    };
    // Start from the last fitted height; the popup reports its real content
    // height right after rendering (fit_jl_lookup_window).
    let height = window
        .inner_size()
        .ok()
        .zip(window.scale_factor().ok())
        .map(|(size, scale)| size.height as f64 / scale)
        .unwrap_or(360.0)
        .clamp(FLOW_LOOKUP_MIN_HEIGHT, FLOW_LOOKUP_MAX_HEIGHT);
    place_flow_lookup_window(&window, anchor, height);
    window
        .emit("jl_lookup_result", payload)
        .map_err(|error| error.to_string())?;
    show_flow_window(&window);
    state.shown.store(true, Ordering::SeqCst);
    #[cfg(target_os = "windows")]
    watch_flow_lookup_outside_clicks(app.clone());
    Ok(())
}

/// Hides the Flow lookup window and tells Flow (its auto-collapse waits for it).
fn hide_flow_lookup(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("jl_lookup") {
        hide_flow_window(&window);
    }
    if let Some(state) = app.try_state::<JlLookupState>() {
        state.shown.store(false, Ordering::SeqCst);
    }
    let _ = app.emit("jl_lookup_hidden", ());
}

/// Both Flow windows are non-focusable and a click or tap on the game never
/// reaches them, so while the lookup is open a thread watches for one outside
/// Flow and its lookup and closes the lookup. A mouse click shows up in the
/// left button's async state. A finger tap does not (touch is turned into
/// mouse messages per window, past the global input state), but it moves the
/// cursor to the tapped point while Windows keeps the cursor suppressed
/// (CURSOR_SUPPRESSED), so a jump of the suppressed cursor counts as a tap.
#[cfg(target_os = "windows")]
fn watch_flow_lookup_outside_clicks(app: AppHandle) {
    let Some(state) = app.try_state::<JlLookupState>() else { return };
    if state.watching.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        use winapi::shared::windef::{HWND as RawHwnd, POINT as RawPoint, RECT};
        use winapi::um::winuser::{GetAsyncKeyState, GetCursorInfo, GetWindowRect, IsWindowVisible, CURSORINFO, VK_LBUTTON};
        const CURSOR_SUPPRESSED: u32 = 0x0000_0002;
        let button_down = || (unsafe { GetAsyncKeyState(VK_LBUTTON) } as u16 & 0x8000) != 0;
        // (suppressed by touch/pen, position)
        let cursor = || -> Option<(bool, RawPoint)> {
            let mut info: CURSORINFO = unsafe { std::mem::zeroed() };
            info.cbSize = std::mem::size_of::<CURSORINFO>() as u32;
            (unsafe { GetCursorInfo(&mut info) } != 0)
                .then(|| (info.flags & CURSOR_SUPPRESSED != 0, info.ptScreenPos))
        };
        let rect_of = |label: &str| -> Option<RECT> {
            let window = app.get_webview_window(label)?;
            let hwnd = window.hwnd().ok()?.0 as RawHwnd;
            let mut rect: RECT = unsafe { std::mem::zeroed() };
            // Flow itself is hidden while it lies on the game's text.
            (unsafe { IsWindowVisible(hwnd) != 0 && GetWindowRect(hwnd, &mut rect) != 0 }).then_some(rect)
        };
        let mut was_down = button_down();
        let mut last_point = cursor().map(|(_, point)| (point.x, point.y));
        loop {
            std::thread::sleep(Duration::from_millis(30));
            let state = app.state::<JlLookupState>();
            if !state.shown.load(Ordering::SeqCst) {
                state.watching.store(false, Ordering::SeqCst);
                // Shown again between the check and the store: keep watching.
                if state.shown.load(Ordering::SeqCst) && !state.watching.swap(true, Ordering::SeqCst) {
                    continue;
                }
                break;
            }
            let down = button_down();
            let now = cursor();
            let now_point = now.map(|(_, point)| (point.x, point.y));
            let touch_tap = matches!(now, Some((true, _))) && now_point != last_point;
            last_point = now_point;
            if (down && !was_down) || touch_tap {
                let mut point = RawPoint { x: 0, y: 0 };
                if let Some((_, tapped)) = now.filter(|_| touch_tap) {
                    point = tapped;
                } else if unsafe { GetCursorPos(&mut point) } == 0 {
                    was_down = down;
                    continue;
                }
                {
                    let inside = ["jl_mode", "jl_lookup"].iter().filter_map(|label| rect_of(label)).any(|rect| {
                        point.x >= rect.left && point.x < rect.right && point.y >= rect.top && point.y < rect.bottom
                    }) || app.state::<flow_overlay::FlowOverlayState>().takes(point.x, point.y);
                    if !inside {
                        state.shown.store(false, Ordering::SeqCst);
                        let handle = app.clone();
                        let _ = app.run_on_main_thread(move || hide_flow_lookup(&handle));
                    }
                }
            }
            was_down = down;
        }
    });
}

/// Called by the lookup popup with the height its article needs.
#[tauri::command]
fn fit_jl_lookup_window(app: AppHandle, state: State<'_, JlLookupState>, height: f64) {
    let Some(window) = app.get_webview_window("jl_lookup") else { return };
    let anchor = *state.anchor.lock().unwrap_or_else(|error| error.into_inner());
    let height = height.clamp(FLOW_LOOKUP_MIN_HEIGHT, FLOW_LOOKUP_MAX_HEIGHT);
    place_flow_lookup_window(&window, anchor, height);
}

#[tauri::command]
fn get_jl_lookup_payload(state: State<'_, JlLookupState>) -> Option<Value> {
    state
        .payload
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone()
}

#[tauri::command]
fn hide_jl_lookup_window(app: AppHandle) {
    hide_flow_lookup(&app);
}

const FLOW_BUBBLE_SIZE: f64 = 56.0;
const FLOW_MIN_WIDTH: f64 = 260.0;
const FLOW_MIN_HEIGHT: f64 = 136.0;

/// The monitor work area (logical px) the window is on.
fn flow_work_area(window: &tauri::WebviewWindow) -> (f64, f64, f64, f64) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    match monitor {
        Some(monitor) => {
            let scale = monitor.scale_factor();
            let area = monitor.work_area();
            let left = area.position.x as f64 / scale;
            let top = area.position.y as f64 / scale;
            (left, top, left + area.size.width as f64 / scale, top + area.size.height as f64 / scale)
        }
        None => (0.0, 0.0, 1920.0, 1080.0),
    }
}

/// Is the point (logical px) inside some monitor's work area?
fn flow_point_on_screen(window: &tauri::WebviewWindow, x: f64, y: f64) -> bool {
    window.available_monitors().map(|monitors| monitors.iter().any(|monitor| {
        let scale = monitor.scale_factor();
        let area = monitor.work_area();
        let (left, top) = (area.position.x as f64 / scale, area.position.y as f64 / scale);
        let (right, bottom) = (left + area.size.width as f64 / scale, top + area.size.height as f64 / scale);
        x >= left && y >= top && x + FLOW_BUBBLE_SIZE <= right && y + FLOW_BUBBLE_SIZE <= bottom
    })).unwrap_or(false)
}

/// Collapses Flow into a small bubble (so the game under it gets its clicks
/// and taps back) or expands it again.
/// `bubble_x`/`bubble_y`: where the bubble goes inside the full window.
/// `detached`: the bubble keeps its own place (`home_x`/`home_y`, screen
/// logical px, where it was last time) and Flow expands back where it was;
/// otherwise Flow expands around wherever the bubble is now.
#[tauri::command]
fn set_flow_collapsed(
    app: AppHandle,
    state: State<'_, JlModeState>,
    collapsed: bool,
    bubble_x: Option<f64>,
    bubble_y: Option<f64>,
    detached: Option<bool>,
    home_x: Option<f64>,
    home_y: Option<f64>,
) -> Result<bool, String> {
    let Some(window) = app.get_webview_window("jl_mode") else { return Ok(false) };
    let scale = window.scale_factor().map_err(|error| error.to_string())?;
    let position = window.outer_position().map_err(|error| error.to_string())?;
    let size = window.inner_size().map_err(|error| error.to_string())?;
    let (x, y) = (position.x as f64 / scale, position.y as f64 / scale);
    let (width, height) = (size.width as f64 / scale, size.height as f64 / scale);
    let mut stored = state.collapsed.lock().unwrap_or_else(|error| error.into_inner());

    if collapsed {
        if stored.is_some() {
            return Ok(true);
        }
        hide_flow_lookup(&app);
        let bubble_x = bubble_x.unwrap_or(width - FLOW_BUBBLE_SIZE).clamp(0.0, (width - FLOW_BUBBLE_SIZE).max(0.0));
        let bubble_y = bubble_y.unwrap_or(0.0).clamp(0.0, (height - FLOW_BUBBLE_SIZE).max(0.0));
        let detached = detached.unwrap_or(false);
        *stored = Some(FlowCollapsedRect { x, y, width, height, bubble_x, bubble_y, detached });
        let (to_x, to_y) = match (home_x, home_y) {
            (Some(home_x), Some(home_y)) if detached && flow_point_on_screen(&window, home_x, home_y) => (home_x, home_y),
            _ => (x + bubble_x, y + bubble_y),
        };
        let _ = window.set_min_size(Some(tauri::LogicalSize::new(FLOW_BUBBLE_SIZE, FLOW_BUBBLE_SIZE)));
        let _ = window.set_size(tauri::LogicalSize::new(FLOW_BUBBLE_SIZE, FLOW_BUBBLE_SIZE));
        let _ = window.set_position(tauri::LogicalPosition::new(to_x, to_y));
        return Ok(true);
    }

    let Some(rect) = stored.take() else {
        // Not collapsed (or the page reloaded): make sure it is not stuck tiny.
        if width < FLOW_MIN_WIDTH || height < FLOW_MIN_HEIGHT {
            let _ = window.set_min_size(Some(tauri::LogicalSize::new(FLOW_MIN_WIDTH, FLOW_MIN_HEIGHT)));
            let _ = window.set_size(tauri::LogicalSize::new(900.0, 236.0));
        }
        return Ok(false);
    };
    let (new_x, new_y) = if rect.detached {
        (rect.x, rect.y)
    } else {
        let (left, top, right, bottom) = flow_work_area(&window);
        (
            (x - rect.bubble_x).clamp(left, (right - rect.width).max(left)),
            (y - rect.bubble_y).clamp(top, (bottom - rect.height).max(top)),
        )
    };
    let _ = window.set_size(tauri::LogicalSize::new(rect.width, rect.height));
    let _ = window.set_position(tauri::LogicalPosition::new(new_x, new_y));
    let _ = window.set_min_size(Some(tauri::LogicalSize::new(FLOW_MIN_WIDTH, FLOW_MIN_HEIGHT)));
    Ok(false)
}

/// Moves (dx, dy) or resizes (dw, dh) Flow by logical px. Finger drags use it:
/// the native drag/resize loops only follow a held mouse button.
#[tauri::command]
fn nudge_flow_window(app: AppHandle, dx: f64, dy: f64, dw: f64, dh: f64) -> Result<(), String> {
    let Some(window) = app.get_webview_window("jl_mode") else { return Ok(()) };
    let scale = window.scale_factor().map_err(|error| error.to_string())?;
    if dx != 0.0 || dy != 0.0 {
        let position = window.outer_position().map_err(|error| error.to_string())?;
        let _ = window.set_position(tauri::LogicalPosition::new(
            position.x as f64 / scale + dx,
            position.y as f64 / scale + dy,
        ));
    }
    if dw != 0.0 || dh != 0.0 {
        let size = window.inner_size().map_err(|error| error.to_string())?;
        let width = (size.width as f64 / scale + dw).max(FLOW_MIN_WIDTH);
        let height = (size.height as f64 / scale + dh).max(FLOW_MIN_HEIGHT);
        let _ = window.set_size(tauri::LogicalSize::new(width, height));
    }
    Ok(())
}

#[tauri::command]
fn get_flow_timer_state(state: State<'_, FlowTimerState>) -> bool {
    state.paused.load(Ordering::SeqCst)
}

/// Starts the clipboard change listener; false = not available, poll instead.
#[tauri::command]
fn start_clipboard_watch(app: AppHandle) -> bool {
    #[cfg(target_os = "windows")]
    {
        clipboard_watch::start(app)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app;
        false
    }
}

// Windows that show the timer listen to this instead of polling it.
#[tauri::command]
fn set_flow_timer_state(app: AppHandle, state: State<'_, FlowTimerState>, paused: bool) -> bool {
    if state.paused.swap(paused, Ordering::SeqCst) != paused {
        let _ = app.emit("flow_timer_state", paused);
    }
    paused
}

#[tauri::command]
fn toggle_flow_timer(app: AppHandle, state: State<'_, FlowTimerState>) -> bool {
    let paused = !state.paused.fetch_xor(true, Ordering::SeqCst);
    let _ = app.emit("flow_timer_state", paused);
    paused
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn prepare_jl_windows(app: &AppHandle) -> Result<(), String> {
    if app.get_webview_window("jl_mode").is_none() {
        build_flow_window(app)?;
    }
    if app.get_webview_window("jl_lookup").is_none() {
        build_flow_lookup_window(app)?;
    }
    Ok(())
}

fn sanitize_main_window_size(main_win: &tauri::WebviewWindow) {
    const MIN_WIDTH: f64 = 480.0;
    const MIN_HEIGHT: f64 = 400.0;
    const FALLBACK_WIDTH: f64 = 1280.0;
    const FALLBACK_HEIGHT: f64 = 800.0;

    let _ = main_win.set_min_size(Some(tauri::LogicalSize::new(MIN_WIDTH, MIN_HEIGHT)));
    // A maximized or fullscreen window is exactly as large as the monitor.
    // Clamping it below that size un-maximized it on every start and left a
    // strip of desktop visible at the right edge.
    if main_win.is_maximized().unwrap_or(false) || main_win.is_fullscreen().unwrap_or(false) {
        return;
    }
    let monitors = main_win.available_monitors().unwrap_or_default();
    let monitor = main_win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| monitors.first().cloned());
    let scale = monitor
        .as_ref()
        .map(|item| item.scale_factor())
        .unwrap_or(1.0);
    let physical_size = match main_win.inner_size() {
        Ok(size) => size,
        Err(_) => return,
    };
    let logical_size = physical_size.to_logical::<f64>(scale);
    let monitor_logical = monitor
        .as_ref()
        .map(|item| item.size().to_logical::<f64>(item.scale_factor()));
    // A window that covers (almost) the whole monitor but is not maximized is
    // what older builds left behind after clamping a maximized window; the
    // window-state plugin keeps restoring it. Maximize it properly instead.
    if let Some(size) = monitor_logical {
        if logical_size.width >= size.width * 0.9 && logical_size.height >= size.height * 0.8 {
            let _ = main_win.maximize();
            return;
        }
    }
    let max_width = monitor_logical
        .map(|size| (size.width - 32.0).max(MIN_WIDTH))
        .unwrap_or(3840.0);
    let max_height = monitor_logical
        .map(|size| (size.height - 48.0).max(MIN_HEIGHT))
        .unwrap_or(2160.0);

    let width = if logical_size.width < 100.0 {
        FALLBACK_WIDTH.min(max_width)
    } else {
        logical_size.width.clamp(MIN_WIDTH, max_width)
    };
    let height = if logical_size.height < 100.0 {
        FALLBACK_HEIGHT.min(max_height)
    } else {
        logical_size.height.clamp(MIN_HEIGHT, max_height)
    };
    if (width - logical_size.width).abs() > 0.5 || (height - logical_size.height).abs() > 0.5 {
        let _ = main_win.set_size(tauri::LogicalSize::new(width, height));
    }

    let is_visible = match (main_win.outer_position(), main_win.outer_size()) {
        (Ok(position), Ok(size)) => monitors.iter().any(|item| {
            let monitor_position = item.position();
            let monitor_size = item.size();
            let left = i64::from(position.x).max(i64::from(monitor_position.x));
            let top = i64::from(position.y).max(i64::from(monitor_position.y));
            let right = (i64::from(position.x) + i64::from(size.width))
                .min(i64::from(monitor_position.x) + i64::from(monitor_size.width));
            let bottom = (i64::from(position.y) + i64::from(size.height))
                .min(i64::from(monitor_position.y) + i64::from(monitor_size.height));
            right - left >= 80 && bottom - top >= 60
        }),
        _ => true,
    };
    if !is_visible {
        let _ = main_win.center();
    }
}

#[tauri::command]
async fn get_data_file_path(app: AppHandle, filename: String) -> Result<String, String> {
    if filename.contains("..") || filename.contains('/') || filename.contains('\\') {
        return Err("Invalid data filename".to_string());
    }
    if filename == "dictionary.db" {
        return get_dictionary_db_path(&app).map(|path| path.to_string_lossy().to_string());
    }
    get_data_path(&app, &filename).map(|path| path.to_string_lossy().to_string())
}

#[tauri::command]
async fn read_file_bytes(path: String) -> Result<Vec<u8>, String> {
    tokio::fs::read(&path).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn write_file_bytes(path: String, bytes: Vec<u8>) -> Result<(), String> {
    tokio::fs::write(&path, bytes)
        .await
        .map_err(|e| e.to_string())
}

fn presence_text(value: &str, max_chars: usize) -> String {
    let trimmed = value.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(max_chars.saturating_sub(3)).collect();
    out.push_str("...");
    out
}

fn close_discord_runtime(runtime: &mut Option<DiscordPresenceRuntime>) {
    if let Some(mut old) = runtime.take() {
        let _ = old.client.close();
    }
}

fn clear_discord_runtime_mutex(
    runtime: &Mutex<Option<DiscordPresenceRuntime>>,
) -> Result<(), String> {
    let mut runtime = runtime.lock().map_err(|e| e.to_string())?;
    close_discord_runtime(&mut runtime);
    Ok(())
}

fn clear_discord_runtime(state: &DiscordPresenceState) -> Result<(), String> {
    clear_discord_runtime_mutex(&state.runtime)
}

#[tauri::command]
async fn clear_discord_presence(
    state: tauri::State<'_, DiscordPresenceState>,
) -> Result<(), String> {
    let runtime = Arc::clone(&state.runtime);
    tauri::async_runtime::spawn_blocking(move || clear_discord_runtime_mutex(&runtime))
        .await
        .map_err(|e| format!("Discord RPC task failed: {}", e))?
}

fn update_discord_presence_blocking(
    payload: DiscordPresencePayload,
    runtime: &Mutex<Option<DiscordPresenceRuntime>>,
) -> Result<(), String> {
    let client_id = payload.client_id.trim().to_string();
    let mut runtime = runtime.lock().map_err(|e| e.to_string())?;

    if !payload.enabled || client_id.is_empty() {
        close_discord_runtime(&mut runtime);
        return Ok(());
    }

    let needs_connect = runtime
        .as_ref()
        .map(|current| current.client_id != client_id)
        .unwrap_or(true);

    if needs_connect {
        close_discord_runtime(&mut runtime);
        let mut client = DiscordIpcClient::new(&client_id);
        client
            .connect()
            .map_err(|e| format!("Discord RPC connect failed: {}", e))?;
        *runtime = Some(DiscordPresenceRuntime {
            client_id: client_id.clone(),
            client,
        });
    }

    let activity_type = match payload.activity_type.as_str() {
        "watching" => activity::ActivityType::Watching,
        "listening" => activity::ActivityType::Listening,
        "competing" => activity::ActivityType::Competing,
        _ => activity::ActivityType::Playing,
    };

    let mut presence = activity::Activity::new()
        .activity_type(activity_type)
        .details(presence_text(&payload.details, 128))
        .state(presence_text(&payload.state, 128));

    if let Some(start) = payload.start_timestamp_ms {
        presence = presence.timestamps(activity::Timestamps::new().start(start));
    }

    let large_image = payload.large_image.unwrap_or_default();
    let small_image = payload.small_image.unwrap_or_default();
    if !large_image.trim().is_empty() || !small_image.trim().is_empty() {
        let mut assets = activity::Assets::new();
        if !large_image.trim().is_empty() {
            assets = assets
                .large_image(presence_text(&large_image, 256))
                .large_text(presence_text(
                    payload.large_text.as_deref().unwrap_or("Setsuna"),
                    128,
                ));
        }
        if !small_image.trim().is_empty() {
            assets = assets
                .small_image(presence_text(&small_image, 256))
                .small_text(presence_text(
                    payload.small_text.as_deref().unwrap_or("Reading"),
                    128,
                ));
        }
        presence = presence.assets(assets);
    }

    match payload.status_display.as_deref() {
        Some("details") => {
            presence = presence.status_display_type(activity::StatusDisplayType::Details);
        }
        Some("state") => {
            presence = presence.status_display_type(activity::StatusDisplayType::State);
        }
        _ => {}
    }

    let mut buttons = Vec::new();
    if let (Some(label), Some(url)) = (payload.button_label, payload.button_url) {
        if !label.trim().is_empty() && !url.trim().is_empty() {
            buttons.push(activity::Button::new(
                presence_text(&label, 32),
                presence_text(&url, 512),
            ));
        }
    }
    if let (Some(label), Some(url)) = (payload.second_button_label, payload.second_button_url) {
        if !label.trim().is_empty() && !url.trim().is_empty() {
            buttons.push(activity::Button::new(
                presence_text(&label, 32),
                presence_text(&url, 512),
            ));
        }
    }
    if !buttons.is_empty() {
        presence = presence.buttons(buttons);
    }

    let Some(current) = runtime.as_mut() else {
        return Err("Discord RPC client is not connected".to_string());
    };
    if let Err(e) = current.client.set_activity(presence) {
        close_discord_runtime(&mut runtime);
        return Err(format!("Discord RPC update failed: {}", e));
    }

    Ok(())
}

#[cfg(target_os = "windows")]
pub(crate) fn get_icon_as_base64(path: &str) -> Option<String> {
    let wide_path: Vec<u16> = std::ffi::OsStr::new(path)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut h_icon_large = std::ptr::null_mut();
    unsafe {
        if ExtractIconExW(
            wide_path.as_ptr(),
            0,
            &mut h_icon_large,
            std::ptr::null_mut(),
            1,
        ) > 0
            && !h_icon_large.is_null()
        {
            let mut icon_info = std::mem::zeroed();
            if GetIconInfo(h_icon_large, &mut icon_info) != 0 {
                let hdc = GetDC(std::ptr::null_mut());
                let mut bi: BITMAPINFOHEADER = std::mem::zeroed();
                bi.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
                bi.biWidth = 32;
                bi.biHeight = -32;
                bi.biPlanes = 1;
                bi.biBitCount = 32;
                bi.biCompression = BI_RGB;
                let mut buffer: Vec<u8> = vec![0; (32 * 32 * 4) as usize];
                let res = GetDIBits(
                    hdc,
                    icon_info.hbmColor,
                    0,
                    32,
                    buffer.as_mut_ptr() as *mut _,
                    &mut bi as *mut _ as *mut _,
                    DIB_RGB_COLORS,
                );
                ReleaseDC(std::ptr::null_mut(), hdc);
                DestroyIcon(h_icon_large);
                if !icon_info.hbmColor.is_null() {
                    winapi::um::wingdi::DeleteObject(icon_info.hbmColor as *mut _);
                }
                if !icon_info.hbmMask.is_null() {
                    winapi::um::wingdi::DeleteObject(icon_info.hbmMask as *mut _);
                }
                if res != 0 {
                    for chunk in buffer.chunks_exact_mut(4) {
                        let b = chunk[0];
                        let r = chunk[2];
                        chunk[0] = r;
                        chunk[2] = b;
                    }
                    if let Some(img) = screenshots::image::RgbaImage::from_raw(32, 32, buffer) {
                        let dyn_img = screenshots::image::DynamicImage::ImageRgba8(img);
                        let mut cursor = std::io::Cursor::new(Vec::new());
                        if dyn_img
                            .write_to(&mut cursor, screenshots::image::ImageFormat::Png)
                            .is_ok()
                        {
                            return Some(STANDARD.encode(cursor.into_inner()));
                        }
                    }
                }
            } else {
                DestroyIcon(h_icon_large);
            }
        }
    }
    None
}

/// Directories that hold XDG data, most specific first.
#[cfg(target_os = "linux")]
fn xdg_data_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = std::env::var_os("XDG_DATA_HOME") {
        dirs.push(PathBuf::from(home));
    } else if let Some(home) = std::env::var_os("HOME") {
        dirs.push(PathBuf::from(home).join(".local/share"));
    }
    let system = std::env::var("XDG_DATA_DIRS")
        .unwrap_or_else(|_| "/usr/local/share:/usr/share".to_string());
    dirs.extend(
        system
            .split(':')
            .filter(|s| !s.is_empty())
            .map(PathBuf::from),
    );
    dirs
}

/// Maps an executable's file name to the `Icon=` value of the desktop entry
/// that launches it. Built once — scanning every applications directory per
/// process would be far too slow for `get_running_processes`.
#[cfg(target_os = "linux")]
fn desktop_entry_icons() -> &'static HashMap<String, String> {
    static INDEX: std::sync::OnceLock<HashMap<String, String>> = std::sync::OnceLock::new();
    INDEX.get_or_init(|| {
        let mut index = HashMap::new();
        for dir in xdg_data_dirs() {
            let entries = match std::fs::read_dir(dir.join("applications")) {
                Ok(entries) => entries,
                Err(_) => continue,
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("desktop") {
                    continue;
                }
                let contents = match std::fs::read_to_string(&path) {
                    Ok(contents) => contents,
                    Err(_) => continue,
                };

                let mut icon = None;
                let mut executables = Vec::new();
                for line in contents.lines() {
                    let line = line.trim();
                    if let Some(value) = line.strip_prefix("Icon=") {
                        if icon.is_none() {
                            icon = Some(value.trim().to_string());
                        }
                    } else if let Some(value) = line
                        .strip_prefix("Exec=")
                        .or_else(|| line.strip_prefix("TryExec="))
                    {
                        // Exec may carry a full command line and %-field codes.
                        if let Some(program) = value.split_whitespace().next() {
                            if let Some(name) = Path::new(program).file_name() {
                                executables.push(name.to_string_lossy().to_string());
                            }
                        }
                    }
                }

                if let Some(icon) = icon {
                    if let Some(stem) = path.file_stem() {
                        executables.push(stem.to_string_lossy().to_string());
                    }
                    for executable in executables {
                        // Earlier directories win, matching XDG precedence.
                        index.entry(executable).or_insert_with(|| icon.clone());
                    }
                }
            }
        }
        index
    })
}

/// Icon themes to consult, best first. Themes disagree on directory order
/// (hicolor uses <size>/apps, Breeze uses apps/<size>) and icons referenced by
/// desktop entries are not always under `apps` — plenty are status, device or
/// action icons — so the index below searches every category instead.
#[cfg(target_os = "linux")]
fn icon_theme_search_order() -> Vec<String> {
    let mut themes: Vec<String> = Vec::new();
    if let Some(home) = std::env::var_os("HOME") {
        let settings = PathBuf::from(home).join(".config/gtk-3.0/settings.ini");
        if let Ok(contents) = std::fs::read_to_string(settings) {
            for line in contents.lines() {
                if let Some(value) = line.trim().strip_prefix("gtk-icon-theme-name=") {
                    themes.push(value.trim().to_string());
                }
            }
        }
    }
    for fallback in ["breeze", "hicolor", "Adwaita"] {
        if !themes.iter().any(|t| t == fallback) {
            themes.push(fallback.to_string());
        }
    }
    themes
}

/// Ranks two files for the same icon: scalable art beats bitmaps, and among
/// bitmaps the largest wins, since the caller downscales to 32px.
#[cfg(target_os = "linux")]
fn icon_candidate_quality(path: &Path) -> u32 {
    if path.extension().and_then(|e| e.to_str()) == Some("svg") {
        return u32::MAX;
    }
    path.components()
        .filter_map(|component| component.as_os_str().to_str())
        .filter_map(|name| {
            let digits: String = name.chars().take_while(|c| c.is_ascii_digit()).collect();
            digits.parse::<u32>().ok()
        })
        .max()
        .unwrap_or(0)
}

#[cfg(target_os = "linux")]
fn collect_icon_files(
    dir: &Path,
    depth: usize,
    wanted: &HashSet<String>,
    theme_rank: usize,
    best: &mut HashMap<String, (usize, u32, PathBuf)>,
) {
    if depth > 3 {
        return;
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_icon_files(&path, depth + 1, wanted, theme_rank, best);
            continue;
        }
        let extension = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if extension != "svg" && extension != "png" {
            continue;
        }
        let stem = match path.file_stem().and_then(|s| s.to_str()) {
            Some(stem) if wanted.contains(stem) => stem.to_string(),
            _ => continue,
        };
        let quality = icon_candidate_quality(&path);
        match best.get(&stem) {
            // A theme earlier in the search order always wins; within one
            // theme, the better rendition wins.
            Some((rank, existing, _)) if *rank < theme_rank || *existing >= quality => {}
            _ => {
                best.insert(stem, (theme_rank, quality, path));
            }
        }
    }
}

/// Resolves every icon named by a desktop entry to a file, in a single pass.
/// Walking the themes per lookup would be far too slow — Breeze alone holds
/// thousands of files.
#[cfg(target_os = "linux")]
fn icon_file_index() -> &'static HashMap<String, PathBuf> {
    static INDEX: std::sync::OnceLock<HashMap<String, PathBuf>> = std::sync::OnceLock::new();
    INDEX.get_or_init(|| {
        let wanted: HashSet<String> = desktop_entry_icons().values().cloned().collect();
        let mut best: HashMap<String, (usize, u32, PathBuf)> = HashMap::new();
        let themes = icon_theme_search_order();

        for base in xdg_data_dirs() {
            let icons_root = base.join("icons");
            for (rank, theme) in themes.iter().enumerate() {
                collect_icon_files(&icons_root.join(theme), 0, &wanted, rank, &mut best);
            }
            collect_icon_files(&base.join("pixmaps"), 3, &wanted, themes.len(), &mut best);
        }

        best.into_iter()
            .map(|(name, (_, _, path))| (name, path))
            .collect()
    })
}

#[cfg(target_os = "linux")]
fn resolve_icon_file(icon: &str) -> Option<PathBuf> {
    let direct = Path::new(icon);
    if direct.is_absolute() && direct.is_file() {
        return Some(direct.to_path_buf());
    }
    icon_file_index().get(icon).cloned()
}

/// Rasterises an SVG icon to a square RGBA image.
#[cfg(target_os = "linux")]
fn render_svg_icon(data: &[u8], size: u32) -> Option<image::RgbaImage> {
    let tree = resvg::usvg::Tree::from_data(data, &resvg::usvg::Options::default()).ok()?;
    let mut pixmap = resvg::tiny_skia::Pixmap::new(size, size)?;

    let tree_size = tree.size();
    let scale = (size as f32 / tree_size.width()).min(size as f32 / tree_size.height());
    resvg::render(
        &tree,
        resvg::tiny_skia::Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );

    // tiny-skia stores premultiplied alpha; PNG expects straight alpha.
    let mut rgba = image::RgbaImage::new(size, size);
    for (source, target) in pixmap.pixels().iter().zip(rgba.pixels_mut()) {
        let color = source.demultiply();
        *target = image::Rgba([color.red(), color.green(), color.blue(), color.alpha()]);
    }
    Some(rgba)
}

#[cfg(target_os = "linux")]
pub(crate) fn get_icon_as_base64(path: &str) -> Option<String> {
    let executable = Path::new(path).file_name()?.to_string_lossy().to_string();
    let icon = desktop_entry_icons().get(&executable)?;
    let icon_file = resolve_icon_file(icon)?;

    // Match the 32x32 RGBA PNG the Windows path produces.
    let resized = if icon_file.extension().and_then(|e| e.to_str()) == Some("svg") {
        image::DynamicImage::ImageRgba8(render_svg_icon(&std::fs::read(&icon_file).ok()?, 32)?)
    } else {
        image::open(&icon_file)
            .ok()?
            .resize_exact(32, 32, image::imageops::FilterType::Lanczos3)
    };

    let mut encoded = std::io::Cursor::new(Vec::new());
    resized
        .write_to(&mut encoded, image::ImageFormat::Png)
        .ok()?;
    Some(STANDARD.encode(encoded.into_inner()))
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
pub(crate) fn get_icon_as_base64(_path: &str) -> Option<String> {
    None
}

#[tauri::command]
fn get_running_processes() -> Result<Vec<ProcessInfo>, String> {
    let mut sys = System::new_all();
    sys.refresh_all();
    let mut proc_list = Vec::new();
    let mut seen = HashSet::new();
    for process in sys.processes().values() {
        let name = process.name().to_string_lossy().to_string();
        let path = process
            .exe()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        if name.is_empty() || name.to_lowercase().starts_with("svchost") {
            continue;
        }
        let seen_key = if path.is_empty() {
            format!("{}:{}", name.to_lowercase(), process.pid().as_u32())
        } else {
            path.to_lowercase()
        };
        if seen.insert(seen_key) {
            let icon = if path.is_empty() {
                None
            } else {
                get_icon_as_base64(&path)
            };
            proc_list.push(ProcessInfo {
                name,
                path,
                pid: process.pid().as_u32(),
                icon,
            });
        }
    }
    proc_list.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.path.to_lowercase().cmp(&b.path.to_lowercase()))
    });
    Ok(proc_list)
}

fn running_process_map() -> HashMap<u32, (String, String)> {
    let mut sys = System::new_all();
    sys.refresh_all();
    let mut process_map = HashMap::new();

    for process in sys.processes().values() {
        let name = process.name().to_string_lossy().to_string();
        let path = process
            .exe()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        process_map.insert(process.pid().as_u32(), (name, path));
    }

    process_map
}

fn collect_capture_windows(recent_hwnds: &[u64]) -> Result<Vec<CaptureWindowInfo>, String> {
    let process_map = running_process_map();
    let mut seen_icons = HashMap::<String, Option<String>>::new();
    let mut windows = Vec::new();

    for window in xcap::Window::all().map_err(|e| format!("Window lookup failed: {}", e))? {
        let width = window.width().unwrap_or(0);
        let height = window.height().unwrap_or(0);

        if width < 80 || height < 80 || window.is_minimized().unwrap_or(false) {
            continue;
        }

        let pid = window.pid().unwrap_or(0);
        let title = window.title().unwrap_or_default();
        let app_name = window.app_name().unwrap_or_default();
        let (mut process_name, path) = process_map
            .get(&pid)
            .cloned()
            .unwrap_or_else(|| (String::new(), String::new()));

        if process_name.is_empty() {
            process_name = if !app_name.is_empty() {
                app_name.clone()
            } else {
                title.clone()
            };
        }

        if process_name.is_empty() && path.is_empty() && title.is_empty() && app_name.is_empty() {
            continue;
        }

        let icon = if path.is_empty() {
            None
        } else if let Some(icon) = seen_icons.get(&path) {
            icon.clone()
        } else {
            let icon = get_icon_as_base64(&path);
            seen_icons.insert(path.clone(), icon.clone());
            icon
        };

        let id = window.id().unwrap_or(0) as u64;
        windows.push(CaptureWindowInfo {
            id,
            title,
            app_name,
            process_name,
            path,
            pid,
            width,
            height,
            is_focused: window.is_focused().unwrap_or(false),
            is_recent: recent_hwnds.iter().any(|hwnd| *hwnd == id),
            icon,
        });
    }

    windows.sort_by(|a, b| {
        b.is_focused
            .cmp(&a.is_focused)
            .then_with(|| b.is_recent.cmp(&a.is_recent))
            .then_with(|| {
                (b.width as u64 * b.height as u64).cmp(&(a.width as u64 * a.height as u64))
            })
            .then_with(|| {
                a.process_name
                    .to_lowercase()
                    .cmp(&b.process_name.to_lowercase())
            })
    });

    Ok(windows)
}

#[tauri::command]
fn get_capture_windows(
    history: tauri::State<'_, ForegroundHistory>,
) -> Result<Vec<CaptureWindowInfo>, String> {
    let recent_hwnds: Vec<u64> = history
        .hwnds
        .lock()
        .map(|hwnds| hwnds.iter().copied().collect())
        .unwrap_or_default();
    collect_capture_windows(&recent_hwnds)
}

#[cfg(target_os = "windows")]
fn start_foreground_tracker(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(200)).await;
            let hwnd = unsafe { GetForegroundWindow() as u64 };
            if hwnd == 0 {
                continue;
            }

            let history = app.state::<ForegroundHistory>();
            if let Ok(mut hwnds) = history.hwnds.lock() {
                if hwnds.front().copied() == Some(hwnd) {
                    continue;
                }

                hwnds.push_front(hwnd);
                while hwnds.len() > 24 {
                    hwnds.pop_back();
                }
            };
        }
    });
}

fn normalize_process_name(value: &str) -> String {
    value
        .trim()
        .to_lowercase()
        .trim_end_matches(".exe")
        .to_string()
}

fn parse_screenshot_targets(processes: Vec<serde_json::Value>) -> Vec<ScreenshotTarget> {
    processes
        .into_iter()
        .filter_map(|value| {
            if let Some(name) = value.as_str() {
                let name = name.trim();
                if name.is_empty() {
                    return None;
                }

                return Some(ScreenshotTarget {
                    name: name.to_string(),
                    path: String::new(),
                });
            }

            let obj = value.as_object()?;
            let name = obj
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let path = obj
                .get("path")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();

            if name.is_empty() && path.is_empty() {
                None
            } else {
                Some(ScreenshotTarget {
                    name: name.to_string(),
                    path: path.to_string(),
                })
            }
        })
        .collect()
}

fn process_target_aliases(target: &ScreenshotTarget) -> Vec<String> {
    let mut aliases = Vec::new();

    if !target.name.trim().is_empty() {
        aliases.push(normalize_process_name(&target.name));
    }

    if !target.path.trim().is_empty() {
        let path = std::path::Path::new(&target.path);

        if let Some(file_name) = path.file_name().and_then(|s| s.to_str()) {
            aliases.push(normalize_process_name(file_name));
        }

        if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
            aliases.push(normalize_process_name(stem));
        }

        if let Some(parent_name) = path
            .parent()
            .and_then(|p| p.file_name())
            .and_then(|s| s.to_str())
        {
            aliases.push(normalize_process_name(parent_name));
        }
    }

    aliases.sort();
    aliases.dedup();
    aliases.into_iter().filter(|s| !s.is_empty()).collect()
}

fn encode_window_jpeg(window: xcap::Window) -> Result<String, String> {
    let rgba_image = window
        .capture_image()
        .map_err(|e| format!("Window capture failed: {}", e))?;
    let mut dyn_img = image::DynamicImage::ImageRgba8(rgba_image);

    let max_side = 1600_u32;
    let width = dyn_img.width();
    let height = dyn_img.height();
    let longest_side = width.max(height);
    if longest_side > max_side {
        let scale = max_side as f32 / longest_side as f32;
        let next_width = ((width as f32 * scale).round() as u32).max(1);
        let next_height = ((height as f32 * scale).round() as u32).max(1);
        dyn_img = dyn_img.resize(
            next_width,
            next_height,
            image::imageops::FilterType::Triangle,
        );
    }

    let mut cursor = std::io::Cursor::new(Vec::new());
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut cursor, 82);
    encoder
        .encode_image(&dyn_img)
        .map_err(|e| format!("JPEG encode failed: {}", e))?;

    Ok(STANDARD.encode(cursor.into_inner()))
}

#[tauri::command]
async fn take_external_lookup_screenshot(x: i32, y: i32) -> Result<Option<String>, String> {
    tokio::task::spawn_blocking(move || -> Result<Option<String>, String> {
        let windows = xcap::Window::all().map_err(|e| format!("Window lookup failed: {}", e))?;

        #[cfg(target_os = "windows")]
        let foreground_id = unsafe { GetForegroundWindow() as u64 };
        #[cfg(not(target_os = "windows"))]
        let foreground_id = 0_u64;

        let mut best_window = None;
        let mut best_score = 0_u64;

        for window in windows {
            let width = window.width().unwrap_or(0);
            let height = window.height().unwrap_or(0);

            if width < 80 || height < 80 || window.is_minimized().unwrap_or(false) {
                continue;
            }

            let left = window.x().unwrap_or(0);
            let top = window.y().unwrap_or(0);
            let right = left.saturating_add(width as i32);
            let bottom = top.saturating_add(height as i32);
            let contains_point = x >= left && x <= right && y >= top && y <= bottom;
            let window_id = window.id().unwrap_or(0) as u64;
            let area = (width as u64).saturating_mul(height as u64);

            let score = if contains_point {
                20_000_000_000_u64.saturating_add(area)
            } else if foreground_id != 0 && window_id == foreground_id {
                10_000_000_000_u64.saturating_add(area)
            } else {
                0
            };

            if score > best_score {
                best_score = score;
                best_window = Some(window);
            }
        }

        match best_window {
            Some(window) => Ok(Some(encode_window_jpeg(window)?)),
            None => Ok(None),
        }
    })
    .await
    .map_err(|e| format!("Screenshot worker failed: {}", e))?
}

#[tauri::command]
fn hide_external_lookup_window(app: AppHandle, restore_focus: Option<bool>) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    global_lookup::clear_latest_live_lookup();
    if let Some(window) = app.get_webview_window("lookup_external") {
        #[cfg(target_os = "windows")]
        if let Ok(hwnd) = window.hwnd() {
            global_lookup::hide_hwnd_no_activate(hwnd.0 as winapi::shared::windef::HWND);
        } else {
            window.hide().map_err(|error| error.to_string())?;
        }
        #[cfg(not(target_os = "windows"))]
        window.hide().map_err(|error| error.to_string())?;
    }
    #[cfg(target_os = "windows")]
    if restore_focus.unwrap_or(false) {
        global_lookup::restore_external_foreground();
    }
    #[cfg(not(target_os = "windows"))]
    let _ = restore_focus;
    Ok(())
}

#[tauri::command]
fn read_system_clipboard_text() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        global_lookup::read_clipboard_text()
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn prepare_lookup_agent_windows(app: &AppHandle) -> Result<(), String> {
    if app.get_webview_window("lookup_external").is_none() {
        let lookup_win = tauri::WebviewWindowBuilder::new(
            app,
            "lookup_external",
            WebviewUrl::App("lookup-window.html".into()),
        )
        .title("Setsuna Lookup")
        .visible(false)
        .focused(false)
        .decorations(false)
        .transparent(true)
        .background_color(Color(0, 0, 0, 0))
        .shadow(true)
        .resizable(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .inner_size(440.0, 520.0)
        .build()
        .map_err(|error| format!("Failed to create lookup agent window: {error}"))?;

        let app_for_blur = app.clone();
        lookup_win.on_window_event(move |event| {
            if let tauri::WindowEvent::Focused(false) = event {
                let _ = app_for_blur.emit_to("lookup_external", "lookup_agent_blur", ());
            }
        });

        #[cfg(target_os = "windows")]
        global_lookup::start_live_hover_watcher(app.clone());
    }

    if app.get_webview_window("lookup_capture_region").is_none() {
        tauri::WebviewWindowBuilder::new(
            app,
            "lookup_capture_region",
            WebviewUrl::App("capture-region.html".into()),
        )
        .title("Setsuna Capture")
        .visible(false)
        .focused(false)
        .decorations(false)
        .transparent(true)
        .background_color(Color(0, 0, 0, 0))
        .shadow(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .inner_size(800.0, 600.0)
        .build()
        .map_err(|error| format!("Failed to create capture overlay: {error}"))?;
    }

    Ok(())
}

#[tauri::command]
fn update_global_live_scan_config(
    enabled: bool,
    modifier: String,
    lookup_width: Option<u32>,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        global_lookup::set_live_scan_config(enabled, &modifier, lookup_width);
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (enabled, modifier, lookup_width);
    }
    Ok(())
}

#[tauri::command]
fn get_latest_live_lookup() -> Option<serde_json::Value> {
    #[cfg(target_os = "windows")]
    {
        global_lookup::get_latest_live_lookup()
            .and_then(|payload| serde_json::to_value(payload).ok())
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

pub(crate) fn show_lookup_agent_window_internal(
    app: &AppHandle,
    x: i32,
    y: i32,
    width: Option<u32>,
    height: Option<u32>,
    focus: bool,
) -> Result<(), String> {
    let window = app
        .get_webview_window("lookup_external")
        .ok_or_else(|| "Lookup agent window is not ready".to_string())?;
    let monitor = app
        .available_monitors()
        .map_err(|error| error.to_string())?
        .into_iter()
        .find(|monitor| {
            let pos = monitor.position();
            let size = monitor.size();
            x >= pos.x
                && y >= pos.y
                && x < pos.x.saturating_add(size.width as i32)
                && y < pos.y.saturating_add(size.height as i32)
        })
        .or_else(|| app.primary_monitor().ok().flatten());

    let scale = monitor.as_ref().map(|m| m.scale_factor()).unwrap_or(1.0);
    let logical_w = width.unwrap_or(440).clamp(320, 760) as f64;
    let logical_h = height.unwrap_or(520).clamp(300, 760) as f64;
    let phys_w = (logical_w * scale).round() as i32;
    let phys_h = (logical_h * scale).round() as i32;
    let cursor_gap = (24.0 * scale).round() as i32;

    let (left, top) = if let Some(monitor) = monitor {
        let pos = monitor.position();
        let size = monitor.size();
        let min_left = pos.x.saturating_add(8);
        let min_top = pos.y.saturating_add(8);
        let max_left = pos
            .x
            .saturating_add(size.width as i32)
            .saturating_sub(phys_w)
            .saturating_sub(8)
            .max(min_left);
        let max_top = pos
            .y
            .saturating_add(size.height as i32)
            .saturating_sub(phys_h)
            .saturating_sub(8)
            .max(min_top);

        let below_top = y.saturating_add(cursor_gap);
        let fits_below = below_top.saturating_add(phys_h)
            <= pos.y.saturating_add(size.height as i32).saturating_sub(8);
        let chosen_top = if fits_below {
            below_top
        } else {
            let above_top = y.saturating_sub(phys_h).saturating_sub(cursor_gap);
            if above_top >= min_top {
                above_top
            } else {
                below_top.clamp(min_top, max_top)
            }
        };

        (
            x.saturating_add((12.0 * scale).round() as i32)
                .clamp(min_left, max_left),
            chosen_top.clamp(min_top, max_top),
        )
    } else {
        (x.saturating_add(16).max(8), y.saturating_add(16).max(8))
    };

    if focus {
        #[cfg(target_os = "windows")]
        if let Ok(hwnd) = window.hwnd() {
            global_lookup::set_hwnd_no_activate(hwnd.0 as winapi::shared::windef::HWND, false);
        }
        window
            .set_size(tauri::PhysicalSize::new(phys_w as u32, phys_h as u32))
            .map_err(|error| error.to_string())?;
        window
            .set_position(tauri::PhysicalPosition::new(left, top))
            .map_err(|error| error.to_string())?;
        window.show().map_err(|error| error.to_string())?;
        let _ = window.unminimize();
        let _ = window.set_always_on_top(true);
        let _ = window.set_focus();
    } else {
        #[cfg(target_os = "windows")]
        {
            let win_for_ui = window.clone();
            app.run_on_main_thread(move || {
                let _ = win_for_ui.set_size(tauri::PhysicalSize::new(phys_w as u32, phys_h as u32));
                let _ = win_for_ui.set_position(tauri::PhysicalPosition::new(left, top));
                if let Ok(hwnd) = win_for_ui.hwnd() {
                    global_lookup::show_hwnd_topmost_no_activate(
                        hwnd.0 as winapi::shared::windef::HWND,
                    );
                }
            })
            .map_err(|error| error.to_string())?;
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = window.set_size(tauri::PhysicalSize::new(phys_w as u32, phys_h as u32));
            let _ = window.set_position(tauri::PhysicalPosition::new(left, top));
            let _ = window.show();
            let _ = window.set_always_on_top(true);
        }
    }
    Ok(())
}

#[tauri::command]
fn show_lookup_agent_window(
    app: AppHandle,
    x: i32,
    y: i32,
    width: Option<u32>,
    height: Option<u32>,
    focus: Option<bool>,
) -> Result<(), String> {
    show_lookup_agent_window_internal(&app, x, y, width, height, focus.unwrap_or(true))
}

#[tauri::command]
fn begin_lookup_region_capture(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let cursor = {
        let mut point = POINT { x: 0, y: 0 };
        unsafe {
            if GetCursorPos(&mut point) == 0 {
                return Err("Could not read cursor position".to_string());
            }
        }
        (point.x, point.y)
    };
    #[cfg(not(target_os = "windows"))]
    let cursor = (0, 0);

    let monitor = app
        .available_monitors()
        .map_err(|error| error.to_string())?
        .into_iter()
        .find(|monitor| {
            let pos = monitor.position();
            let size = monitor.size();
            cursor.0 >= pos.x
                && cursor.1 >= pos.y
                && cursor.0 < pos.x.saturating_add(size.width as i32)
                && cursor.1 < pos.y.saturating_add(size.height as i32)
        })
        .or_else(|| app.primary_monitor().ok().flatten())
        .ok_or_else(|| "No monitor available for area capture".to_string())?;
    let window = app
        .get_webview_window("lookup_capture_region")
        .ok_or_else(|| "Capture overlay is not ready".to_string())?;
    let _ = app
        .get_webview_window("lookup_external")
        .map(|lookup| lookup.hide());
    window
        .set_position(tauri::PhysicalPosition::new(
            monitor.position().x,
            monitor.position().y,
        ))
        .map_err(|error| error.to_string())?;
    window
        .set_size(tauri::PhysicalSize::new(
            monitor.size().width,
            monitor.size().height,
        ))
        .map_err(|error| error.to_string())?;
    window.show().map_err(|error| error.to_string())?;
    let _ = window.set_always_on_top(true);
    let _ = window.set_focus();
    Ok(())
}

fn restore_lookup_after_region_capture(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("lookup_external") {
        let _ = window.show();
        let _ = window.set_always_on_top(true);
        let _ = window.set_focus();
    }
}

#[tauri::command]
fn cancel_lookup_region_capture(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("lookup_capture_region") {
        window.hide().map_err(|error| error.to_string())?;
    }
    restore_lookup_after_region_capture(&app);
    Ok(())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
async fn finish_lookup_region_capture(
    app: AppHandle,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<String, String> {
    if width < 8 || height < 8 {
        return Err("Selected area is too small".to_string());
    }
    if let Some(window) = app.get_webview_window("lookup_capture_region") {
        let _ = window.hide();
    }
    tokio::time::sleep(Duration::from_millis(120)).await;
    let capture = tokio::task::spawn_blocking(move || -> Result<String, String> {
        let screen = screenshots::Screen::from_point(x, y)
            .map_err(|error| format!("Could not find screen: {error}"))?;
        let relative_x = x.saturating_sub(screen.display_info.x);
        let relative_y = y.saturating_sub(screen.display_info.y);
        let raw = screen
            .capture_area(relative_x, relative_y, width, height)
            .map_err(|error| format!("Area capture failed: {error}"))?;
        let raw_width = raw.width();
        let raw_height = raw.height();
        let rgba = image::RgbaImage::from_raw(raw_width, raw_height, raw.into_raw())
            .ok_or_else(|| "Could not convert captured area".to_string())?;
        let mut image = image::DynamicImage::ImageRgba8(rgba);
        let longest_side = image.width().max(image.height());
        if longest_side > 1600 {
            let scale = 1600.0 / longest_side as f32;
            image = image.resize(
                ((image.width() as f32 * scale).round() as u32).max(1),
                ((image.height() as f32 * scale).round() as u32).max(1),
                image::imageops::FilterType::Triangle,
            );
        }
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 86)
            .encode_image(&image)
            .map_err(|error| format!("JPEG encode failed: {error}"))?;
        Ok(STANDARD.encode(bytes.into_inner()))
    })
    .await
    .map_err(|error| format!("Area capture worker failed: {error}"))?;
    restore_lookup_after_region_capture(&app);
    capture
}

#[tauri::command]
fn open_external_lookup_window(app: AppHandle, key: String, x: i32, y: i32) -> Result<(), String> {
    const LABEL: &str = "lookup_external";

    append_diagnostics_line(
        &app,
        serde_json::json!({
            "ts": unix_time_ms(),
            "kind": "global_lookup",
            "event": "external_window_open_start",
            "x": x,
            "y": y,
        }),
    );

    let url = format!("lookup-window.html?key={}", key);
    let width = 460.0;
    let height = 500.0;
    let mut min_left = 8_i32;
    let mut min_top = 8_i32;
    let mut max_left = 1920_i32.saturating_sub(width as i32).saturating_sub(8);
    let mut max_top = 1080_i32.saturating_sub(height as i32).saturating_sub(8);
    if let Ok(monitors) = app.available_monitors() {
        if let Some(monitor) = monitors
            .into_iter()
            .find(|monitor| {
                let pos = monitor.position();
                let size = monitor.size();
                x >= pos.x
                    && y >= pos.y
                    && x <= pos.x.saturating_add(size.width as i32)
                    && y <= pos.y.saturating_add(size.height as i32)
            })
            .or_else(|| app.primary_monitor().ok().flatten())
        {
            let pos = monitor.position();
            let size = monitor.size();
            min_left = pos.x.saturating_add(8);
            min_top = pos.y.saturating_add(8);
            max_left = pos
                .x
                .saturating_add(size.width as i32)
                .saturating_sub(width as i32)
                .saturating_sub(8);
            max_top = pos
                .y
                .saturating_add(size.height as i32)
                .saturating_sub(height as i32)
                .saturating_sub(8);
        }
    }
    let preferred_left = x.saturating_add(18);
    let preferred_top = y.saturating_add(18);
    let left = preferred_left.clamp(min_left, max_left.max(min_left));
    let top = preferred_top.clamp(min_top, max_top.max(min_top));
    let window = app.get_webview_window(LABEL).ok_or_else(|| {
        append_diagnostics_line(
            &app,
            serde_json::json!({
                "ts": unix_time_ms(),
                "kind": "global_lookup",
                "event": "external_window_missing",
            }),
        );
        "Lookup window is not prepared yet".to_string()
    })?;

    let script = format!("window.location.href = {:?};", url);
    let _ = window.eval(&script);
    let _ = window.set_position(tauri::PhysicalPosition::new(left, top));
    let _ = window.set_size(tauri::PhysicalSize::new(width as u32, height as u32));
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_always_on_top(true);
    let _ = window.set_focus();
    append_diagnostics_line(
        &app,
        serde_json::json!({
            "ts": unix_time_ms(),
            "kind": "global_lookup",
            "event": "external_window_reused",
            "left": left,
            "top": top,
            "width": width,
            "height": height,
        }),
    );
    Ok(())
}

fn capture_window_by_pid(pid: u32) -> Result<String, String> {
    let window = xcap::Window::all()
        .map_err(|e| format!("Window lookup failed: {}", e))?
        .into_iter()
        .filter(|window| window.pid().unwrap_or(0) == pid)
        .filter(|window| window.width().unwrap_or(0) >= 80 && window.height().unwrap_or(0) >= 80)
        .filter(|window| !window.is_minimized().unwrap_or(false))
        .max_by_key(|window| {
            let width = window.width().unwrap_or(0) as u64;
            let height = window.height().unwrap_or(0) as u64;
            width.saturating_mul(height)
        })
        .ok_or_else(|| format!("No visible window found for pid {}", pid))?;

    encode_window_jpeg(window)
}

fn http_json(status: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {}\r\nContent-Type: application/json; charset=utf-8\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: {}\r\n\r\n{}",
        status,
        body.as_bytes().len(),
        body
    )
}

fn local_lan_ip() -> String {
    std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|socket| {
            let _ = socket.connect("8.8.8.8:80");
            socket.local_addr()
        })
        .map(|addr| addr.ip().to_string())
        .unwrap_or_else(|_| "127.0.0.1".to_string())
}

fn query_param(path: &str, key: &str) -> Option<String> {
    let query = path.split_once('?')?.1;
    for pair in query.split('&') {
        let mut parts = pair.splitn(2, '=');
        if parts.next() == Some(key) {
            return parts.next().map(|value| value.replace("%20", " "));
        }
    }
    None
}

fn request_has_token(request: &str, path: &str, token: &str) -> bool {
    if token.is_empty() {
        return true;
    }

    if query_param(path, "token").as_deref() == Some(token) {
        return true;
    }

    let bearer = format!("authorization: bearer {}", token.to_lowercase());
    request.lines().any(|line| line.to_lowercase() == bearer)
}

fn handle_capture_agent_request(request: &str, token: &str) -> String {
    let first_line = request.lines().next().unwrap_or("");
    let parts: Vec<&str> = first_line.split_whitespace().collect();
    let path = parts.get(1).copied().unwrap_or("/");

    if !request_has_token(request, path, token) {
        return http_json("401 Unauthorized", r#"{"error":"unauthorized"}"#);
    }

    if path.starts_with("/health") {
        return http_json("200 OK", r#"{"ok":true}"#);
    }

    if path.starts_with("/sources") {
        return match collect_capture_windows(&[]) {
            Ok(sources) => {
                match serde_json::to_string(&serde_json::json!({ "sources": sources })) {
                    Ok(body) => http_json("200 OK", &body),
                    Err(e) => http_json(
                        "500 Internal Server Error",
                        &serde_json::json!({ "error": e.to_string() }).to_string(),
                    ),
                }
            }
            Err(e) => http_json(
                "500 Internal Server Error",
                &serde_json::json!({ "error": e }).to_string(),
            ),
        };
    }

    if path.starts_with("/capture") {
        let Some(pid) = query_param(path, "pid").and_then(|pid| pid.parse::<u32>().ok()) else {
            return http_json("400 Bad Request", r#"{"error":"missing pid"}"#);
        };

        return match capture_window_by_pid(pid) {
            Ok(image) => http_json(
                "200 OK",
                &serde_json::json!({ "image": image, "format": "jpeg" }).to_string(),
            ),
            Err(e) => http_json(
                "500 Internal Server Error",
                &serde_json::json!({ "error": e }).to_string(),
            ),
        };
    }

    http_json("404 Not Found", r#"{"error":"not found"}"#)
}

fn publish_text_sync_line_to_state(state: &TextSyncState, text: String) -> Result<u64, String> {
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err("Empty text sync line".to_string());
    }

    let mut seq_guard = state
        .seq
        .lock()
        .map_err(|_| "Text sync seq lock failed".to_string())?;
    *seq_guard = seq_guard.saturating_add(1);
    let seq = *seq_guard;

    let line = TextSyncLine {
        seq,
        text,
        at_ms: unix_time_ms() as u64,
        kind: "line".to_string(),
        payload: None,
    };

    let mut lines = state
        .lines
        .lock()
        .map_err(|_| "Text sync buffer lock failed".to_string())?;
    lines.push_back(line);
    while lines.len() > 500 {
        lines.pop_front();
    }

    Ok(seq)
}

fn publish_text_sync_event_to_state(
    state: &TextSyncState,
    kind: String,
    payload: Value,
) -> Result<TextSyncLine, String> {
    publish_text_sync_event_to_shared(&state.lines, &state.seq, kind, payload)
}

fn publish_text_sync_event_to_shared(
    lines_state: &Arc<Mutex<VecDeque<TextSyncLine>>>,
    seq_state: &Arc<Mutex<u64>>,
    kind: String,
    payload: Value,
) -> Result<TextSyncLine, String> {
    let kind = kind.trim().to_string();
    if kind.is_empty() {
        return Err("Empty text sync event kind".to_string());
    }

    let mut seq_guard = seq_state
        .lock()
        .map_err(|_| "Text sync seq lock failed".to_string())?;
    *seq_guard = seq_guard.saturating_add(1);
    let seq = *seq_guard;

    let line = TextSyncLine {
        seq,
        text: String::new(),
        at_ms: unix_time_ms() as u64,
        kind,
        payload: Some(payload),
    };

    let mut lines = lines_state
        .lock()
        .map_err(|_| "Text sync buffer lock failed".to_string())?;
    // A state event is a complete workspace, so every older state/line is
    // superseded. Retaining 500 snapshots multiplied history by 500 and sent
    // them all to a reconnecting WebView in one giant response.
    if line.kind == "state" { lines.clear(); }
    lines.push_back(line.clone());
    while lines.len() > 500 {
        lines.pop_front();
    }

    Ok(line)
}

fn handle_text_sync_request(
    request: &str,
    token: &str,
    lines_state: &Arc<Mutex<VecDeque<TextSyncLine>>>,
    seq_state: &Arc<Mutex<u64>>,
    app_handle: &AppHandle,
) -> String {
    let first_line = request.lines().next().unwrap_or("");
    let parts: Vec<&str> = first_line.split_whitespace().collect();
    let method = parts.get(0).copied().unwrap_or("");
    let path = parts.get(1).copied().unwrap_or("/");

    if method.eq_ignore_ascii_case("OPTIONS") {
        return http_json("200 OK", r#"{"ok":true}"#);
    }

    if !request_has_token(request, path, token) {
        return http_json("401 Unauthorized", r#"{"error":"unauthorized"}"#);
    }

    if path.starts_with("/health") {
        let seq = seq_state.lock().map(|guard| *guard).unwrap_or(0);
        return http_json(
            "200 OK",
            &serde_json::json!({ "ok": true, "seq": seq, "service": "setsuna-text-sync" })
                .to_string(),
        );
    }

    if path.starts_with("/events") {
        let since = query_param(path, "since")
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0);
        let seq = seq_state.lock().map(|guard| *guard).unwrap_or(0);
        let lines = lines_state
            .lock()
            .map(|guard| {
                guard
                    .iter()
                    .filter(|line| line.seq > since)
                    .cloned()
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        return match serde_json::to_string(&TextSyncEventsResponse {
            ok: true,
            seq,
            lines,
        }) {
            Ok(body) => http_json("200 OK", &body),
            Err(e) => http_json(
                "500 Internal Server Error",
                &serde_json::json!({ "error": e.to_string() }).to_string(),
            ),
        };
    }

    if method.eq_ignore_ascii_case("POST") && path.starts_with("/push") {
        let body = request.split("\r\n\r\n").nth(1).unwrap_or("");
        let push = match serde_json::from_str::<TextSyncPushRequest>(body) {
            Ok(push) => push,
            Err(e) => {
                return http_json(
                    "400 Bad Request",
                    &serde_json::json!({ "error": format!("invalid push body: {}", e) })
                        .to_string(),
                )
            }
        };

        return match publish_text_sync_event_to_shared(
            lines_state,
            seq_state,
            push.kind,
            push.payload,
        ) {
            Ok(event) => {
                let _ = app_handle.emit("text_sync_remote_event", event.clone());
                http_json(
                    "200 OK",
                    &serde_json::json!({ "ok": true, "seq": event.seq }).to_string(),
                )
            }
            Err(e) => http_json(
                "500 Internal Server Error",
                &serde_json::json!({ "error": e }).to_string(),
            ),
        };
    }

    http_json("404 Not Found", r#"{"error":"not found"}"#)
}

/// Accepted sockets inherit the listener's non-blocking mode on Windows, so the
/// first `read` could fail with `WouldBlock` before the request bytes arrived and
/// large responses could be cut off mid-`write_all`. Switch them back to blocking
/// I/O with timeouts.
fn prepare_accepted_stream(stream: &TcpStream) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));
}

/// Binds a LAN listener, retrying briefly while a just-stopped server thread on the
/// same port is still releasing its socket (it polls its stop flag every 50 ms).
fn bind_lan_listener(port: u16) -> std::io::Result<TcpListener> {
    let deadline = Instant::now() + Duration::from_millis(1500);
    loop {
        match TcpListener::bind(("0.0.0.0", port)) {
            Err(error) if error.kind() == std::io::ErrorKind::AddrInUse && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(60));
            }
            result => return result,
        }
    }
}

/// How long a LAN server's accept loop sleeps when nothing is waiting: 50 ms
/// while clients are talking to it, 250 ms after 3 s without requests, so an
/// enabled-but-unused server does not wake the CPU 20 times a second.
fn lan_accept_backoff(last_request: Instant) -> Duration {
    if last_request.elapsed() > Duration::from_secs(3) {
        Duration::from_millis(250)
    } else {
        Duration::from_millis(50)
    }
}

fn read_http_request(stream: &mut TcpStream) -> std::io::Result<String> {
    let mut buffer = Vec::new();
    let mut chunk = [0_u8; 8192];
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok();

    loop {
        let size = stream.read(&mut chunk)?;
        if size == 0 {
            break;
        }
        buffer.extend_from_slice(&chunk[..size]);

        let header_end = buffer.windows(4).position(|window| window == b"\r\n\r\n");
        if let Some(header_end) = header_end {
            let header_text = String::from_utf8_lossy(&buffer[..header_end]).to_lowercase();
            let content_length = header_text
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .and_then(|value| value.trim().parse::<usize>().ok())
                .unwrap_or(0);
            if buffer.len() >= header_end + 4 + content_length {
                break;
            }
        } else if buffer.len() > 128 * 1024 {
            break;
        }
    }

    Ok(String::from_utf8_lossy(&buffer).to_string())
}

#[tauri::command]
fn publish_text_sync_line(
    text: String,
    state: tauri::State<'_, TextSyncState>,
) -> Result<u64, String> {
    publish_text_sync_line_to_state(state.inner(), text)
}

#[tauri::command]
fn publish_text_sync_event(
    kind: String,
    payload: Value,
    state: tauri::State<'_, TextSyncState>,
) -> Result<u64, String> {
    publish_text_sync_event_to_state(state.inner(), kind, payload).map(|event| event.seq)
}

#[tauri::command]
fn start_text_sync_server(
    port: Option<u16>,
    token: Option<String>,
    state: tauri::State<'_, TextSyncState>,
    app: AppHandle,
) -> Result<TextSyncStartResult, String> {
    let token = token
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| {
            format!(
                "{:x}",
                StdSystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos()
            )
        });
    let bind_port = port.unwrap_or(48732);
    if let Ok(runtime) = state.runtime.lock() {
        if let Some(existing) = runtime.as_ref() {
            if existing.port == bind_port && existing.token == token {
                return Ok(TextSyncStartResult {
                    url: format!("http://{}:{}", local_lan_ip(), existing.port),
                    port: existing.port,
                    token,
                });
            }
        }
    }

    // Stop a running instance first so its listener releases the port.
    if let Ok(mut runtime) = state.runtime.lock() {
        if let Some(old) = runtime.take() {
            old.stop.store(true, Ordering::Relaxed);
        }
    }
    let listener = bind_lan_listener(bind_port)
        .map_err(|e| format!("Text sync bind failed: {}", e))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("Text sync setup failed: {}", e))?;
    let actual_port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let stop = Arc::new(AtomicBool::new(false));

    if let Ok(mut runtime) = state.runtime.lock() {
        if let Some(old) = runtime.take() {
            old.stop.store(true, Ordering::Relaxed);
        }

        *runtime = Some(TextSyncRuntime {
            stop: stop.clone(),
            port: actual_port,
            token: token.clone(),
        });
    }

    let server_token = token.clone();
    let lines_for_thread = state.lines.clone();
    let seq_for_thread = state.seq.clone();
    let app_for_thread = app.clone();

    std::thread::spawn(move || {
        let mut last_request = Instant::now();
        while !stop.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((mut stream, _addr)) => {
                    last_request = Instant::now();
                    prepare_accepted_stream(&stream);
                    if let Ok(request) = read_http_request(&mut stream) {
                        let response = handle_text_sync_request(
                            &request,
                            &server_token,
                            &lines_for_thread,
                            &seq_for_thread,
                            &app_for_thread,
                        );
                        let _ = stream.write_all(response.as_bytes());
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(lan_accept_backoff(last_request));
                }
                Err(_) => {
                    std::thread::sleep(Duration::from_millis(200));
                }
            }
        }
    });

    Ok(TextSyncStartResult {
        url: format!("http://{}:{}", local_lan_ip(), actual_port),
        port: actual_port,
        token,
    })
}

#[tauri::command]
fn stop_text_sync_server(state: tauri::State<'_, TextSyncState>) -> Result<(), String> {
    if let Ok(mut runtime) = state.runtime.lock() {
        if let Some(old) = runtime.take() {
            old.stop.store(true, Ordering::Relaxed);
        }
    }

    Ok(())
}

#[tauri::command]
async fn poll_remote_text_sync(
    url: String,
    token: String,
    since: Option<u64>,
) -> Result<TextSyncEventsResponse, String> {
    let client = reqwest::Client::new();
    let response = client
        .get(format!(
            "{}/events?since={}",
            normalize_agent_url(&url),
            since.unwrap_or(0)
        ))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format!("Remote text sync request failed: {}", e))?;

    if !response.status().is_success() {
        return Err(format!(
            "Remote text sync request failed: {}",
            response.status()
        ));
    }

    let text = response
        .text()
        .await
        .map_err(|e| format!("Remote text sync read failed: {}", e))?;

    serde_json::from_str::<TextSyncEventsResponse>(&text)
        .map_err(|e| format!("Remote text sync parse failed: {}", e))
}

#[tauri::command]
async fn push_remote_text_sync_event(
    url: String,
    token: String,
    kind: String,
    payload: Value,
) -> Result<u64, String> {
    let client = reqwest::Client::new();
    let response = client
        .post(format!("{}/push", normalize_agent_url(&url)))
        .bearer_auth(token)
        .json(&serde_json::json!({ "kind": kind, "payload": payload }))
        .send()
        .await
        .map_err(|e| format!("Remote text sync push failed: {}", e))?;

    if !response.status().is_success() {
        return Err(format!(
            "Remote text sync push failed: {}",
            response.status()
        ));
    }

    let text = response
        .text()
        .await
        .map_err(|e| format!("Remote text sync push read failed: {}", e))?;
    let value: Value = serde_json::from_str(&text)
        .map_err(|e| format!("Remote text sync push parse failed: {}", e))?;
    Ok(value.get("seq").and_then(|seq| seq.as_u64()).unwrap_or(0))
}

#[tauri::command]
async fn create_text_sync_cloud_room() -> Result<String, String> {
    let client = reqwest::Client::new();
    let initial = TextSyncRelayState {
        version: 1,
        device_id: String::new(),
        updated_at_ms: unix_time_ms() as u64,
        state_key: String::new(),
        payload: serde_json::json!({ "version": 1, "activeTabId": 1, "isPaused": true, "tabs": [] }),
    };
    let response = client
        .post("https://jsonblob.com/api/jsonBlob")
        .json(&initial)
        .send()
        .await
        .map_err(|e| format!("Cloud room create failed: {}", e))?;

    if !response.status().is_success() {
        return Err(format!("Cloud room create failed: {}", response.status()));
    }

    response
        .headers()
        .get("location")
        .and_then(|value| value.to_str().ok())
        .map(|value| value.to_string())
        .ok_or_else(|| "Cloud room create failed: missing Location header".to_string())
}

#[tauri::command]
async fn push_text_sync_cloud_state(
    url: String,
    device_id: String,
    state_key: String,
    payload: Value,
) -> Result<(), String> {
    if url.trim().is_empty() {
        return Err("Cloud room URL is empty".to_string());
    }

    let body = TextSyncRelayState {
        version: 1,
        device_id,
        updated_at_ms: unix_time_ms() as u64,
        state_key,
        payload,
    };

    let response = reqwest::Client::new()
        .put(normalize_agent_url(&url))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Cloud state push failed: {}", e))?;

    if !response.status().is_success() {
        return Err(format!("Cloud state push failed: {}", response.status()));
    }

    Ok(())
}

#[tauri::command]
async fn pull_text_sync_cloud_state(url: String) -> Result<Value, String> {
    if url.trim().is_empty() {
        return Err("Cloud room URL is empty".to_string());
    }

    let response = reqwest::Client::new()
        .get(normalize_agent_url(&url))
        .send()
        .await
        .map_err(|e| format!("Cloud state pull failed: {}", e))?;

    if !response.status().is_success() {
        return Err(format!("Cloud state pull failed: {}", response.status()));
    }

    response
        .json::<Value>()
        .await
        .map_err(|e| format!("Cloud state parse failed: {}", e))
}

fn normalize_api_base_url(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

async fn read_account_json_response(
    response: reqwest::Response,
    action: &str,
) -> Result<Value, String> {
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|e| format!("{} read failed: {}", action, e))?;
    let value: Value = serde_json::from_str(&body).map_err(|e| {
        let preview: String = body
            .chars()
            .take(220)
            .collect::<String>()
            .replace('\n', " ")
            .replace('\r', " ");
        if preview.is_empty() {
            format!(
                "{} parse failed: {}. Server returned an empty response ({})",
                action, e, status
            )
        } else {
            format!(
                "{} parse failed: {}. Server returned {}: {}",
                action, e, status, preview
            )
        }
    })?;
    if !status.is_success() {
        return Err(value
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or(action)
            .to_string());
    }
    Ok(value)
}

#[tauri::command]
fn get_windows_device_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "Setsuna PC".to_string())
}

#[tauri::command]
async fn account_register(
    api_base_url: String,
    email: String,
    password: String,
    device_id: String,
    device_name: String,
) -> Result<Value, String> {
    let response = reqwest::Client::new()
        .post(format!(
            "{}/auth/register",
            normalize_api_base_url(&api_base_url)
        ))
        .json(&AccountAuthRequest {
            email,
            password,
            device_id,
            device_name,
        })
        .send()
        .await
        .map_err(|e| format!("Account register failed: {}", e))?;
    read_account_json_response(response, "Account register").await
}

#[tauri::command]
async fn account_login(
    api_base_url: String,
    email: String,
    password: String,
    device_id: String,
    device_name: String,
) -> Result<Value, String> {
    let response = reqwest::Client::new()
        .post(format!(
            "{}/auth/login",
            normalize_api_base_url(&api_base_url)
        ))
        .json(&AccountAuthRequest {
            email,
            password,
            device_id,
            device_name,
        })
        .send()
        .await
        .map_err(|e| format!("Account login failed: {}", e))?;
    read_account_json_response(response, "Account login").await
}

#[tauri::command]
async fn account_register_device(
    api_base_url: String,
    token: String,
    device_id: String,
    device_name: String,
    capture_agent_url: Option<String>,
    capture_agent_token: Option<String>,
) -> Result<Value, String> {
    let response = reqwest::Client::new()
        .post(format!("{}/devices", normalize_api_base_url(&api_base_url)))
        .bearer_auth(token)
        .json(&AccountDeviceRequest {
            device_id,
            device_name,
            capture_agent_url,
            capture_agent_token,
        })
        .send()
        .await
        .map_err(|e| format!("Device register failed: {}", e))?;
    read_account_json_response(response, "Device register").await
}

#[tauri::command]
async fn account_list_devices(api_base_url: String, token: String) -> Result<Value, String> {
    let response = reqwest::Client::new()
        .get(format!("{}/devices", normalize_api_base_url(&api_base_url)))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format!("Device list failed: {}", e))?;
    read_account_json_response(response, "Device list").await
}

#[cfg(target_os = "windows")]
#[tauri::command]
async fn copy_hovered_text_to_clipboard(
    allow_selection: Option<bool>,
    restore_clipboard: Option<bool>,
) -> Result<GlobalLookupCopyResult, String> {
    let allow_sel = allow_selection.unwrap_or(true);
    let restore_cb = restore_clipboard.unwrap_or(true);
    let captured = tokio::task::spawn_blocking(move || {
        global_lookup::capture_at_cursor(allow_sel, restore_cb)
    })
    .await
    .map_err(|error| format!("Global lookup worker failed: {error}"))??;

    Ok(GlobalLookupCopyResult {
        x: captured.x,
        y: captured.y,
        text: captured.text,
        context: captured.context,
        cursor: captured.cursor,
        source: Some(captured.source),
        foreground_pid: captured.foreground_pid,
        foreground_title: captured.foreground_title,
        foreground_process: captured.foreground_process,
    })
}

/// Names the reason point-based lookup cannot run. Returns an i18n key rather
/// than prose so the lookup window can render it in the selected language;
/// Wayland is a hard blocker rather than merely unfinished work, and the two
/// cases are separate keys so translations can say so.
#[cfg(not(target_os = "windows"))]
fn global_lookup_unavailable_reason(feature: &str) -> String {
    #[cfg(target_os = "linux")]
    let on_wayland = hover_lookup::is_wayland_session();
    #[cfg(not(target_os = "linux"))]
    let on_wayland = false;

    if on_wayland {
        format!("lookup.error.{feature}Wayland")
    } else {
        format!("lookup.error.{feature}Unsupported")
    }
}

#[cfg(target_os = "linux")]
#[tauri::command]
async fn copy_hovered_text_to_clipboard(
    _allow_selection: Option<bool>,
    _restore_clipboard: Option<bool>,
) -> Result<GlobalLookupCopyResult, String> {
    if hover_lookup::is_wayland_session() {
        return Err(global_lookup_unavailable_reason("hover"));
    }

    let (x, y) = hover_lookup::pointer_position()?;
    let hovered = hover_lookup::text_at_point(x, y).await?;

    Ok(GlobalLookupCopyResult {
        x,
        y,
        text: hovered.text,
        context: hovered.context,
        cursor: hovered.cursor,
        source: Some("atspi".to_string()),
        foreground_pid: None,
        foreground_title: None,
        foreground_process: None,
    })
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
#[tauri::command]
fn copy_hovered_text_to_clipboard(
    _allow_selection: Option<bool>,
    _restore_clipboard: Option<bool>,
) -> Result<GlobalLookupCopyResult, String> {
    Err(global_lookup_unavailable_reason("hover"))
}

#[tauri::command]
fn start_capture_agent_server(
    port: Option<u16>,
    token: Option<String>,
    state: tauri::State<'_, CaptureAgentState>,
) -> Result<CaptureAgentStartResult, String> {
    let token = token
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| {
            format!(
                "{:x}",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos()
            )
        });
    let bind_port = port.unwrap_or(48731);
    // Stop a running instance first so its listener releases the port.
    if let Ok(mut runtime) = state.runtime.lock() {
        if let Some(old) = runtime.take() {
            old.stop.store(true, Ordering::Relaxed);
        }
    }
    let listener = bind_lan_listener(bind_port)
        .map_err(|e| format!("Capture agent bind failed: {}", e))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| format!("Capture agent setup failed: {}", e))?;
    let actual_port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let stop = Arc::new(AtomicBool::new(false));

    if let Ok(mut runtime) = state.runtime.lock() {
        if let Some(old) = runtime.take() {
            old.stop.store(true, Ordering::Relaxed);
        }

        *runtime = Some(CaptureAgentRuntime {
            stop: stop.clone(),
            port: actual_port,
            token: token.clone(),
        });
    }

    let server_token = token.clone();
    std::thread::spawn(move || {
        let mut last_request = Instant::now();
        while !stop.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((mut stream, _addr)) => {
                    last_request = Instant::now();
                    prepare_accepted_stream(&stream);
                    if let Ok(request) = read_http_request(&mut stream) {
                        let response = handle_capture_agent_request(&request, &server_token);
                        let _ = stream.write_all(response.as_bytes());
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(lan_accept_backoff(last_request));
                }
                Err(_) => {
                    std::thread::sleep(Duration::from_millis(200));
                }
            }
        }
    });

    Ok(CaptureAgentStartResult {
        url: format!("http://{}:{}", local_lan_ip(), actual_port),
        port: actual_port,
        token,
    })
}

#[tauri::command]
fn stop_capture_agent_server(state: tauri::State<'_, CaptureAgentState>) -> Result<(), String> {
    if let Ok(mut runtime) = state.runtime.lock() {
        if let Some(old) = runtime.take() {
            old.stop.store(true, Ordering::Relaxed);
        }
    }

    Ok(())
}

fn normalize_agent_url(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

#[tauri::command]
async fn list_remote_capture_sources(
    url: String,
    token: String,
) -> Result<Vec<CaptureWindowInfo>, String> {
    let client = reqwest::Client::new();
    let response = client
        .get(format!("{}/sources", normalize_agent_url(&url)))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format!("Remote capture source request failed: {}", e))?;

    if !response.status().is_success() {
        return Err(format!(
            "Remote capture source request failed: {}",
            response.status()
        ));
    }

    let text = response
        .text()
        .await
        .map_err(|e| format!("Remote capture source read failed: {}", e))?;

    serde_json::from_str::<RemoteSourcesResponse>(&text)
        .map(|body| body.sources)
        .map_err(|e| format!("Remote capture source parse failed: {}", e))
}

#[tauri::command]
async fn take_remote_capture_screenshot(
    url: String,
    token: String,
    pid: u32,
) -> Result<Option<String>, String> {
    let client = reqwest::Client::new();
    let response = client
        .get(format!("{}/capture?pid={}", normalize_agent_url(&url), pid))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| format!("Remote screenshot request failed: {}", e))?;

    if !response.status().is_success() {
        return Err(format!(
            "Remote screenshot request failed: {}",
            response.status()
        ));
    }

    let text = response
        .text()
        .await
        .map_err(|e| format!("Remote screenshot read failed: {}", e))?;

    serde_json::from_str::<RemoteCaptureResponse>(&text)
        .map(|body| Some(body.image))
        .map_err(|e| format!("Remote screenshot parse failed: {}", e))
}

#[tauri::command]
async fn take_smart_screenshot(
    processes: Vec<serde_json::Value>,
    history: tauri::State<'_, ForegroundHistory>,
) -> Result<Option<String>, String> {
    let targets = parse_screenshot_targets(processes);

    if targets.is_empty() {
        return Ok(None);
    }

    let recent_hwnds: Vec<u64> = history
        .hwnds
        .lock()
        .map(|hwnds| hwnds.iter().copied().collect())
        .unwrap_or_default();

    tokio::task::spawn_blocking(move || -> Result<Option<String>, String> {
        let process_map = running_process_map();

        let windows = xcap::Window::all().map_err(|e| format!("Window lookup failed: {}", e))?;
        let mut best_window = None;
        let mut best_score = 0_u64;
        let mut visible_windows = Vec::new();

        #[cfg(target_os = "windows")]
        let foreground_id = unsafe { GetForegroundWindow() as u64 };
        #[cfg(not(target_os = "windows"))]
        let foreground_id = 0_u64;

        for window in windows {
            let width = window.width().unwrap_or(0);
            let height = window.height().unwrap_or(0);

            if width < 80 || height < 80 || window.is_minimized().unwrap_or(false) {
                continue;
            }

            let app_name = window.app_name().unwrap_or_default().to_lowercase();
            let title = window.title().unwrap_or_default().to_lowercase();
            let pid = window.pid().unwrap_or(0);
            let (proc_name, proc_path) = process_map
                .get(&pid)
                .cloned()
                .unwrap_or_else(|| (String::new(), String::new()));
            let proc_name_lc = normalize_process_name(&proc_name);
            let proc_path_lc = proc_path.to_lowercase();
            let mut matched_by_pid = false;
            let mut matched_by_text = false;

            for target in &targets {
                let target_path_lc = target.path.to_lowercase();
                let target_name_lc = normalize_process_name(&target.name);

                if !target_path_lc.is_empty() && !proc_path_lc.is_empty() && proc_path_lc == target_path_lc {
                    matched_by_pid = true;
                    break;
                }

                if !target_name_lc.is_empty() && proc_name_lc == target_name_lc {
                    matched_by_pid = true;
                    break;
                }

                for alias in process_target_aliases(target) {
                    if app_name.contains(&alias) || title.contains(&alias) {
                        matched_by_text = true;
                    }
                }
            }

            visible_windows.push(format!(
                "{} | {} | {} | {}x{}",
                proc_name,
                window.title().unwrap_or_default(),
                proc_path,
                width,
                height
            ));

            let is_target = matched_by_pid || matched_by_text;

            if !is_target {
                continue;
            }

            let window_id = window.id().unwrap_or(0) as u64;
            let area = (width as u64).saturating_mul(height as u64);
            let foreground_bonus = if foreground_id != 0 && window_id == foreground_id {
                10_000_000_000_u64
            } else {
                0
            };
            let focused_bonus = if window.is_focused().unwrap_or(false) {
                5_000_000_000_u64
            } else {
                0
            };
            let recent_bonus = recent_hwnds
                .iter()
                .position(|hwnd| *hwnd == window_id)
                .map(|idx| 4_000_000_000_u64.saturating_sub((idx as u64).saturating_mul(100_000_000)))
                .unwrap_or(0);
            let score = foreground_bonus
                .saturating_add(focused_bonus)
                .saturating_add(recent_bonus)
                .saturating_add(if matched_by_pid { 2_000_000_000_u64 } else { 0 })
                .saturating_add(area);

            if score > best_score {
                best_score = score;
                best_window = Some(window);
            }
        }

        let window = best_window.ok_or_else(|| {
            let selected = targets
                .iter()
                .map(|target| if target.path.is_empty() { target.name.clone() } else { format!("{} ({})", target.name, target.path) })
                .collect::<Vec<_>>()
                .join(", ");
            let examples = visible_windows.into_iter().take(8).collect::<Vec<_>>().join("\n");
            format!(
                "No visible window was found for the selected screenshot processes: {}.\nVisible windows:\n{}",
                selected,
                examples
            )
        })?;

        Ok(Some(encode_window_jpeg(window)?))
    })
    .await
    .map_err(|e| format!("Screenshot worker failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_sync_retains_only_the_latest_full_workspace() {
        let lines = Arc::new(Mutex::new(VecDeque::new()));
        let seq = Arc::new(Mutex::new(0));
        for index in 0..600 {
            publish_text_sync_event_to_shared(&lines, &seq, "state".into(),
                serde_json::json!({"tabs": [{"lines": [format!("snapshot {index}")]}]})).unwrap();
        }
        publish_text_sync_event_to_shared(&lines, &seq, "line".into(), serde_json::json!({"text": "next"})).unwrap();
        let buffer = lines.lock().unwrap();
        assert_eq!(buffer.len(), 2);
        assert_eq!(buffer[0].seq, 600);
        assert_eq!(buffer[0].payload.as_ref().unwrap()["tabs"][0]["lines"][0], "snapshot 599");
        assert_eq!(buffer[1].seq, 601);
    }

    fn test_db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute(
            "CREATE TABLE entries (id INTEGER PRIMARY KEY, term TEXT NOT NULL, reading TEXT, definition TEXT NOT NULL, dict_name TEXT DEFAULT 'Unknown', tags TEXT DEFAULT '')",
            [],
        )
        .unwrap();
        db.execute(
            "CREATE TABLE frequencies (term TEXT NOT NULL, reading TEXT, value INTEGER, display_value TEXT, dict_name TEXT)",
            [],
        )
        .unwrap();
        db.execute(
            "CREATE TABLE pitches (term TEXT NOT NULL, reading TEXT, position INTEGER, dict_name TEXT)",
            [],
        )
        .unwrap();
        db.execute(
            "CREATE TABLE pronunciations (term TEXT NOT NULL, reading TEXT, ipa TEXT NOT NULL, tags TEXT, dict_name TEXT)",
            [],
        )
        .unwrap();
        db
    }

    fn insert_english_test_entry(db: &Connection, term: &str) {
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags)
             VALUES (?1, '', 'test definition', 'English test', '')",
            params![term],
        )
        .unwrap();
    }

    fn lookup_in_test_db(
        db: &Connection,
        word: &str,
        source_len: usize,
        max_depth: usize,
    ) -> Vec<DictEntry> {
        let rules = load_rules();
        let mut freq_stmt = db
            .prepare("SELECT dict_name, display_value, value FROM frequencies WHERE term = ?1 AND (reading = ?2 OR reading = '') ORDER BY CASE WHEN value > 0 THEN 0 ELSE 1 END, value ASC LIMIT 16")
            .unwrap();
        let mut pitch_stmt = db
            .prepare("SELECT dict_name, position, reading FROM pitches WHERE term = ?1 AND (reading = ?2 OR reading = '') LIMIT 16")
            .unwrap();
        let mut pronunciation_stmt = db
            .prepare("SELECT dict_name, reading, ipa, tags FROM pronunciations WHERE term = ?1 AND (reading = ?2 OR reading = '' OR ?2 = '') LIMIT 32")
            .unwrap();
        let mut stmt = core::database::prepare_term_lookup(&db)
            .unwrap();

        internal_lookup(
            &mut freq_stmt,
            &mut pitch_stmt,
            &mut pronunciation_stmt,
            &mut stmt,
            word,
            &rules,
            source_len,
            max_depth,
        )
    }

    #[test]
    fn lookup_deinflects_passive_ongoing_ku_verb() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', '')",
            params!["敷く", "しく", "to spread"],
        )
        .unwrap();

        let entries = lookup_in_test_db(&db, "敷かれている", 6, LOOKUP_SCAN_DEINFLECT_DEPTH);

        assert!(entries
            .iter()
            .any(|entry| entry.term == "敷く" && entry.source_length == 6));
    }

    #[test]
    fn metadata_only_english_dictionaries_are_returned_by_lookup() {
        let db = test_db();
        db.execute(
            "INSERT INTO frequencies (term, reading, value, display_value, dict_name) VALUES (?1, ?2, ?3, ?4, ?5)",
            params!["abandon", "", 3, "B1", "English CEFR Labels"],
        )
        .unwrap();
        db.execute(
            "INSERT INTO pronunciations (term, reading, ipa, tags, dict_name) VALUES (?1, ?2, ?3, ?4, ?5)",
            params!["abandon", "abandon", "/əˈbændən/", "UK", "seth-oald-ipa"],
        )
        .unwrap();

        let entries = lookup_in_test_db(&db, "abandon", 7, 0);

        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].frequencies[0].display_value, "B1");
        assert_eq!(entries[0].pronunciations[0].ipa, "/əˈbændən/");
    }

    #[test]
    fn lookup_deinflects_polite_passive_ru_verb() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', '')",
            params!["謀る", "はかる", "to plot"],
        )
        .unwrap();

        let entries = lookup_in_test_db(&db, "謀られました", 6, LOOKUP_SCAN_DEINFLECT_DEPTH);

        assert!(entries
            .iter()
            .any(|entry| entry.term == "謀る" && entry.source_length == 6));
    }

    #[test]
    fn lookup_deinflects_formal_ongoing_mu_verb() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', '')",
            params!["営む", "いとなむ", "to run a business"],
        )
        .unwrap();

        let entries = lookup_in_test_db(&db, "営まれております", 8, LOOKUP_SCAN_DEINFLECT_DEPTH);

        assert!(entries
            .iter()
            .any(|entry| entry.term == "営む" && entry.source_length == 8));
    }

    #[test]
    fn contextual_furigana_handles_compound_suffix_nai() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, '[]', 'test', '')",
            params!["\u{65BD}\u{8A2D}", "\u{3057}\u{305B}\u{3064}"],
        )
        .unwrap();

        let mut stmt = db
            .prepare("SELECT reading FROM entries WHERE term = ?1 AND reading != term AND reading NOT LIKE '% %' AND reading NOT LIKE '%.%' AND dict_name NOT LIKE '%kanji%' COLLATE NOCASE ORDER BY (SELECT value FROM frequencies WHERE frequencies.term = entries.term AND (frequencies.reading = entries.reading OR frequencies.reading = '') LIMIT 1) ASC NULLS LAST LIMIT 8")
            .unwrap();
        let chars: Vec<char> = "\u{65BD}\u{8A2D}\u{5185}".chars().collect();
        let tokens = contextual_furigana_tokens(&mut stmt, &[], &chars).unwrap();

        assert_eq!(tokens.len(), 2);
        assert_eq!(tokens[0].text, "\u{65BD}\u{8A2D}");
        assert_eq!(
            tokens[0].reading.as_deref(),
            Some("\u{3057}\u{305B}\u{3064}")
        );
        assert_eq!(tokens[1].text, "\u{5185}");
        assert_eq!(tokens[1].reading.as_deref(), Some("\u{306A}\u{3044}"));
    }

    #[test]
    fn furigana_slice_keeps_reading_from_context_token() {
        let tokens = vec![TextToken {
            text: "\u{5236}\u{5FA1}\u{5BA4}".to_string(),
            reading: Some("\u{305B}\u{3044}\u{304E}\u{3087}\u{3057}\u{3064}".to_string()),
        }];

        let sliced = slice_furigana_tokens(&tokens, 1, 2);

        assert_eq!(sliced.len(), 1);
        assert_eq!(sliced[0].text, "\u{5FA1}\u{5BA4}");
        assert_eq!(
            sliced[0].reading.as_deref(),
            Some("\u{305B}\u{3044}\u{304E}\u{3087}\u{3057}\u{3064}")
        );
    }

    #[test]
    fn furigana_lookup_prefers_contextual_morph_reading() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, '[]', 'test', '')",
            params!["\u{5165}\u{308B}", "\u{3044}\u{308B}"],
        )
        .unwrap();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, '[]', 'test', '')",
            params!["\u{5165}\u{308B}", "\u{306F}\u{3044}\u{308B}"],
        )
        .unwrap();
        db.execute(
            "INSERT INTO frequencies (term, reading, value, display_value, dict_name) VALUES (?1, ?2, 1, '1', 'freq')",
            params!["\u{5165}\u{308B}", "\u{3044}\u{308B}"],
        )
        .unwrap();
        db.execute(
            "INSERT INTO frequencies (term, reading, value, display_value, dict_name) VALUES (?1, ?2, 100, '100', 'freq')",
            params!["\u{5165}\u{308B}", "\u{306F}\u{3044}\u{308B}"],
        )
        .unwrap();

        let mut stmt = db
            .prepare("SELECT reading FROM entries WHERE term = ?1 AND reading != term AND reading NOT LIKE '% %' AND reading NOT LIKE '%.%' AND dict_name NOT LIKE '%kanji%' COLLATE NOCASE ORDER BY (SELECT value FROM frequencies WHERE frequencies.term = entries.term AND (frequencies.reading = entries.reading OR frequencies.reading = '') LIMIT 1) ASC NULLS LAST LIMIT 8")
            .unwrap();

        assert_eq!(
            lookup_furigana_reading_prefer(
                &mut stmt,
                "\u{5165}\u{308B}",
                Some("\u{306F}\u{3044}\u{308B}")
            )
            .as_deref(),
            Some("\u{306F}\u{3044}\u{308B}")
        );
    }

    #[test]
    fn lookup_kana_stem_finds_kanji_dictionary_entry_by_reading() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', '')",
            params!["\u{8DE8}\u{304C}\u{308B}", "\u{307E}\u{305F}\u{304C}\u{308B}", "to extend over"],
        )
        .unwrap();

        let rules = load_rules();
        let mut freq_stmt = db
            .prepare("SELECT dict_name, display_value, value FROM frequencies WHERE term = ?1 AND (reading = ?2 OR reading = '') ORDER BY CASE WHEN value > 0 THEN 0 ELSE 1 END, value ASC LIMIT 16")
            .unwrap();
        let mut pitch_stmt = db
            .prepare("SELECT dict_name, position, reading FROM pitches WHERE term = ?1 AND (reading = ?2 OR reading = '') LIMIT 16")
            .unwrap();
        let mut pronunciation_stmt = db
            .prepare("SELECT dict_name, reading, ipa, tags FROM pronunciations WHERE term = ?1 AND (reading = ?2 OR reading = '' OR ?2 = '') LIMIT 32")
            .unwrap();
        let mut stmt = core::database::prepare_term_lookup(&db)
            .unwrap();

        let entries = internal_lookup(
            &mut freq_stmt,
            &mut pitch_stmt,
            &mut pronunciation_stmt,
            &mut stmt,
            "\u{307E}\u{305F}\u{304C}\u{308A}",
            &rules,
            4,
            1,
        );
        assert!(entries
            .iter()
            .any(|entry| entry.term == "\u{8DE8}\u{304C}\u{308B}"
                && entry.reading == "\u{307E}\u{305F}\u{304C}\u{308B}"));
    }

    #[test]
    fn lookup_forms_keep_literal_katakana_first() {
        let forms = lookup_forms("\u{30ea}\u{30d0}\u{30fc}\u{30b7}");
        assert_eq!(forms[0], "\u{30ea}\u{30d0}\u{30fc}\u{30b7}");
        assert!(forms.contains(&"\u{308a}\u{3070}\u{30fc}\u{3057}".to_string()));
    }

    #[test]
    fn lookup_forms_include_prolonged_and_loose_yoon_readings() {
        let forms = lookup_forms("\u{3058}\u{3085}\u{30fc}");
        assert!(forms.contains(&"\u{3058}\u{3085}\u{3046}".to_string()));
        assert!(forms.contains(&"\u{3058}\u{3086}\u{3046}".to_string()));
    }

    #[test]
    fn lookup_deinflects_long_i_adjective_forms() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', '')",
            params![
                "\u{611F}\u{6168}\u{6DF1}\u{3044}",
                "\u{304B}\u{3093}\u{304C}\u{3044}\u{3076}\u{304B}\u{3044}",
                "deep emotion"
            ],
        )
        .unwrap();

        let rules = load_rules();
        let mut freq_stmt = db
            .prepare("SELECT dict_name, display_value, value FROM frequencies WHERE term = ?1 AND (reading = ?2 OR reading = '') ORDER BY CASE WHEN value > 0 THEN 0 ELSE 1 END, value ASC LIMIT 16")
            .unwrap();
        let mut pitch_stmt = db
            .prepare("SELECT dict_name, position, reading FROM pitches WHERE term = ?1 AND (reading = ?2 OR reading = '') LIMIT 16")
            .unwrap();
        let mut pronunciation_stmt = db
            .prepare("SELECT dict_name, reading, ipa, tags FROM pronunciations WHERE term = ?1 AND (reading = ?2 OR reading = '' OR ?2 = '') LIMIT 32")
            .unwrap();
        let mut stmt = core::database::prepare_term_lookup(&db)
            .unwrap();

        let entries = internal_lookup(
            &mut freq_stmt,
            &mut pitch_stmt,
            &mut pronunciation_stmt,
            &mut stmt,
            "\u{611F}\u{6168}\u{6DF1}\u{304F}",
            &rules,
            4,
            1,
        );

        assert!(entries.iter().any(|entry| {
            entry.term == "\u{611F}\u{6168}\u{6DF1}\u{3044}" && entry.source_length == 4
        }));
    }

    #[test]
    fn scan_cursor_does_not_cross_particle_before_cursor() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', '')",
            params![
                "\u{982C}\u{3092}\u{7D05}\u{6F6E}\u{3055}\u{305B}\u{308B}",
                "\u{307B}\u{304A}\u{3092}\u{3053}\u{3046}\u{3061}\u{3087}\u{3046}\u{3055}\u{305B}\u{308B}",
                "to make cheeks blush"
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', '')",
            params![
                "\u{7D05}\u{6F6E}\u{3055}\u{305B}\u{308B}",
                "\u{3053}\u{3046}\u{3061}\u{3087}\u{3046}\u{3055}\u{305B}\u{308B}",
                "to flush"
            ],
        )
        .unwrap();

        let sentence = "\u{982C}\u{3092}\u{7D05}\u{6F6E}\u{3055}\u{305B}\u{3066}\u{3002}";
        let result = scan_cursor_in_db(&db, sentence, 2).unwrap();

        assert_eq!(result.match_start, 2);
        assert_eq!(result.match_len, 5);
        assert!(result
            .entries
            .iter()
            .any(|entry| entry.term == "\u{7D05}\u{6F6E}\u{3055}\u{305B}\u{308B}"));
        assert!(!result
            .entries
            .iter()
            .any(|entry| entry.term == "\u{982C}\u{3092}\u{7D05}\u{6F6E}\u{3055}\u{305B}\u{308B}"));
    }

    #[test]
    fn scan_cursor_handles_katakana_surface_word() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'n')",
            params![
                "\u{30B3}\u{30F3}\u{30D3}\u{30CB}",
                "\u{30B3}\u{30F3}\u{30D3}\u{30CB}",
                "convenience store"
            ],
        )
        .unwrap();

        let sentence = "\u{30B3}\u{30F3}\u{30D3}\u{30CB}\u{3067}\u{8CB7}\u{3046}";
        let result = scan_cursor_in_db(&db, sentence, 0).unwrap();

        assert_eq!(result.match_start, 0);
        assert_eq!(result.match_len, 4);
        assert_eq!(result.word, "\u{30B3}\u{30F3}\u{30D3}\u{30CB}");
        assert!(result
            .entries
            .iter()
            .any(|entry| entry.term == "\u{30B3}\u{30F3}\u{30D3}\u{30CB}"));
    }

    #[test]
    fn scan_cursor_handles_katakana_reading_without_literal_surface() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'n')",
            params![
                "\u{73C8}\u{7432}",
                "\u{30B3}\u{30FC}\u{30D2}\u{30FC}",
                "coffee"
            ],
        )
        .unwrap();

        let sentence = "\u{30B3}\u{30FC}\u{30D2}\u{30FC}\u{3092}\u{98F2}\u{3080}";
        let result = scan_cursor_in_db(&db, sentence, 0).unwrap();

        assert_eq!(result.match_start, 0);
        assert_eq!(result.match_len, 4);
        assert_eq!(result.word, "\u{30B3}\u{30FC}\u{30D2}\u{30FC}");
        assert!(result
            .entries
            .iter()
            .any(|entry| entry.term == "\u{73C8}\u{7432}"));
    }

    #[test]
    fn scan_cursor_prefers_compound_word_over_single_kanji_entry() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'n')",
            params![
                "\u{5177}\u{5408}",
                "\u{3050}\u{3042}\u{3044}",
                "condition"
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'kanjidic', '')",
            params!["\u{5408}", "\u{3042}", "fit"],
        )
        .unwrap();

        let sentence = "\u{826F}\u{3044}\u{5177}\u{5408}\u{306B}";
        let result = scan_cursor_in_db(&db, sentence, 2).unwrap();

        assert_eq!(result.match_start, 2);
        assert_eq!(result.match_len, 2);
        assert_eq!(result.word, "\u{5177}\u{5408}");
    }

    #[test]
    fn scan_cursor_keeps_entries_for_every_matching_prefix() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'adj-na')",
            params![
                "\u{76DB}\u{5927}",
                "\u{305B}\u{3044}\u{3060}\u{3044}",
                "grand"
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'exp')",
            params![
                "\u{76DB}\u{5927}\u{306B}",
                "\u{305B}\u{3044}\u{3060}\u{3044}\u{306B}",
                "grandly"
            ],
        )
        .unwrap();

        let sentence = "\u{76DB}\u{5927}\u{306B}\u{3063}";
        let result = scan_cursor_in_db(&db, sentence, 0).unwrap();

        assert_eq!(result.match_start, 0);
        assert_eq!(result.match_len, 3);
        assert_eq!(result.word, "\u{76DB}\u{5927}\u{306B}");
        assert!(result
            .entries
            .iter()
            .any(|entry| { entry.term == "\u{76DB}\u{5927}\u{306B}" && entry.source_length == 3 }));
        assert!(result
            .entries
            .iter()
            .any(|entry| { entry.term == "\u{76DB}\u{5927}" && entry.source_length == 2 }));
    }

    #[test]
    fn scan_cursor_deinflects_from_the_selected_source_start() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', '')",
            params![
                "\u{611F}\u{6168}\u{6DF1}\u{3044}",
                "\u{304B}\u{3093}\u{304C}\u{3044}\u{3076}\u{304B}\u{3044}",
                "deep emotion"
            ],
        )
        .unwrap();

        let sentence = "\u{611F}\u{6168}\u{6DF1}\u{304F}";
        let result = scan_cursor_in_db(&db, sentence, 0).unwrap();

        assert_eq!(result.match_start, 0);
        assert_eq!(result.match_len, 4);
        assert!(result
            .entries
            .iter()
            .any(|entry| entry.term == "\u{611F}\u{6168}\u{6DF1}\u{3044}"));
    }

    #[test]
    fn scan_cursor_selects_complete_negative_verb_form() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'v1 vt')",
            params![
                "\u{898B}\u{3048}\u{308B}",
                "\u{307F}\u{3048}\u{308B}",
                "to be visible"
            ],
        )
        .unwrap();

        let sentence = "\u{5F7C}\u{304C}\u{898B}\u{3048}\u{306A}\u{3044}\u{3093}\u{3060}\u{3051}\u{3069}\u{3002}";
        let result = scan_cursor_in_db(&db, sentence, 2).unwrap();
        assert_eq!(result.match_start, 2);
        assert_eq!(result.match_len, 4);
        assert_eq!(result.word, "\u{898B}\u{3048}\u{306A}\u{3044}");
        assert!(result
            .entries
            .iter()
            .any(|entry| entry.term == "\u{898B}\u{3048}\u{308B}"));
    }

    #[test]
    fn scan_cursor_selects_complete_polite_u_verb_form() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'v5u vt')",
            params![
                "\u{884C}\u{3046}",
                "\u{304A}\u{3053}\u{306A}\u{3046}",
                "to perform"
            ],
        )
        .unwrap();

        let sentence = "\u{4F5C}\u{696D}\u{3092}\u{884C}\u{3044}\u{307E}\u{3059}\u{3002}";
        let result = scan_cursor_in_db(&db, sentence, 3).unwrap();
        assert_eq!(result.match_start, 3);
        assert_eq!(result.match_len, 4);
        assert_eq!(result.word, "\u{884C}\u{3044}\u{307E}\u{3059}");
        assert!(result
            .entries
            .iter()
            .any(|entry| entry.term == "\u{884C}\u{3046}"));
    }

    #[test]
    fn scan_cursor_keeps_masu_stem_noun_before_particle() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'n')",
            params![
                "\u{53D7}\u{3051}\u{53D6}\u{308A}",
                "\u{3046}\u{3051}\u{3068}\u{308A}",
                "receipt"
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'v5r vt')",
            params![
                "\u{53D7}\u{3051}\u{53D6}\u{308B}",
                "\u{3046}\u{3051}\u{3068}\u{308B}",
                "to receive"
            ],
        )
        .unwrap();

        let sentence = "\u{53D7}\u{3051}\u{53D6}\u{308A}\u{3092}\u{884C}\u{3046}";
        let result = scan_cursor_in_db(&db, sentence, 0).unwrap();
        assert_eq!(result.match_start, 0);
        assert_eq!(result.match_len, 4);
        assert_eq!(result.word, "\u{53D7}\u{3051}\u{53D6}\u{308A}");
        assert!(result.entries.iter().any(|entry| {
            entry.term == "\u{53D7}\u{3051}\u{53D6}\u{308A}"
                && entry.deinflection_reasons.is_empty()
        }));

        let polite_sentence = "\u{53D7}\u{3051}\u{53D6}\u{308A}\u{307E}\u{3059}\u{3002}";
        let result = scan_cursor_in_db(&db, polite_sentence, 0).unwrap();
        assert_eq!(result.match_start, 0);
        assert_eq!(result.match_len, 6);
        assert_eq!(
            result.word,
            "\u{53D7}\u{3051}\u{53D6}\u{308A}\u{307E}\u{3059}"
        );
        assert!(result
            .entries
            .iter()
            .any(|entry| entry.term == "\u{53D7}\u{3051}\u{53D6}\u{308B}"));
    }

    #[test]
    fn scan_cursor_prefers_full_renyoukei_before_no_particle() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'n')",
            params![
                "\u{7A81}\u{3063}\u{5F35}",
                "\u{3064}\u{3063}\u{3071}\u{308A}",
                "short dictionary headword"
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'v5r vt')",
            params![
                "\u{7A81}\u{3063}\u{5F35}\u{308B}",
                "\u{3064}\u{3063}\u{3071}\u{308B}",
                "to brace"
            ],
        )
        .unwrap();

        let sentence = "\u{7A81}\u{3063}\u{5F35}\u{308A}\u{306E}\u{56DE}\u{8EE2}\u{901F}\u{5EA6}";
        let result = scan_cursor_in_db(&db, sentence, 0).unwrap();
        assert_eq!(result.match_start, 0);
        assert_eq!(result.match_len, 4);
        assert_eq!(result.word, "\u{7A81}\u{3063}\u{5F35}\u{308A}");
        assert!(result
            .entries
            .iter()
            .any(|entry| entry.term == "\u{7A81}\u{3063}\u{5F35}\u{308B}"));
    }

    #[test]
    fn scan_cursor_rejects_deinflected_noun_homophone() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'n')",
            params!["\u{5225}", "\u{3079}\u{3064}", "different"],
        )
        .unwrap();

        let sentence = "\u{3079}\u{3063}\u{305F}\u{308A}";
        let result = scan_cursor_in_db(&db, sentence, 0);

        assert!(result.is_err());
    }

    #[test]
    fn lookup_prefers_plausible_kana_deinflection() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'v5r vi')",
            params![
                "\u{65E5}\u{548C}\u{308B}",
                "\u{3072}\u{3088}\u{308B}",
                "wait and see"
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'v1 vi')",
            params![
                "\u{5E72}\u{308B}",
                "\u{3072}\u{308B}",
                "dry"
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'n vs vi')",
            params![
                "\u{98DB}\u{63DA}",
                "\u{3072}\u{3088}\u{3046}",
                "soaring"
            ],
        )
        .unwrap();

        let sentence = "\u{3072}\u{3088}\u{3063}\u{305F}\u{3002}";
        let result = scan_cursor_in_db(&db, sentence, 0).unwrap();

        assert_eq!(result.match_start, 0);
        assert_eq!(result.match_len, 4);
        assert_eq!(result.entries[0].term, "\u{65E5}\u{548C}\u{308B}");
        assert!(result.entries.iter().any(|entry| {
            entry.term == "\u{5E72}\u{308B}" && entry.source_length < result.match_len
        }));
    }

    #[test]
    fn scan_cursor_prefers_word_after_kana_boundary_over_expression() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'exp')",
            params![
                "\u{826F}\u{3044}\u{5177}\u{5408}\u{306B}",
                "\u{3088}\u{3044}\u{3050}\u{3042}\u{3044}\u{306B}",
                "nicely"
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'n')",
            params![
                "\u{5177}\u{5408}",
                "\u{3050}\u{3042}\u{3044}",
                "condition"
            ],
        )
        .unwrap();

        let sentence = "\u{826F}\u{3044}\u{5177}\u{5408}\u{306B}\u{4F55}\u{304B}";
        let result = scan_cursor_in_db(&db, sentence, 2).unwrap();

        assert_eq!(result.match_start, 2);
        assert_eq!(result.match_len, 2);
        assert_eq!(result.word, "\u{5177}\u{5408}");
        assert!(scan_cursor_in_db(&db, sentence, 3).is_err());
    }

    #[test]
    fn scan_cursor_falls_back_from_numbered_japanese_expression() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', '')",
            params![
                "\u{65E5}\u{5F8C}",
                "\u{306B}\u{3061}\u{3054}",
                "days later"
            ],
        )
        .unwrap();

        let sentence = "\u{0034}\u{65E5}\u{5F8C}\u{2014}";
        let result = scan_cursor_in_db(&db, sentence, 0).unwrap();

        assert_eq!(result.match_start, 0);
        assert_eq!(result.match_len, 3);
        assert_eq!(result.word, "\u{0034}\u{65E5}\u{5F8C}");
        assert!(result
            .entries
            .iter()
            .any(|entry| entry.term == "\u{65E5}\u{5F8C}" && entry.source_length == 3));
    }

    #[test]
    fn scan_cursor_prefers_the_full_inflected_source_over_a_short_exact_prefix() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'adj-na')",
            params!["可愛", "かわい", "cute"],
        )
        .unwrap();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'v5r vt')",
            params!["可愛がる", "かわいがる", "to love; to cherish"],
        )
        .unwrap();

        let sentence = "可愛がりたい！";
        let direct = lookup_in_test_db(&db, "可愛がりたい", 6, LOOKUP_SCAN_DEINFLECT_DEPTH);
        assert!(
            direct.iter().any(|entry| entry.term == "可愛がる"),
            "direct deinflection missed 可愛がる: {:?}",
            direct
                .iter()
                .map(|entry| (&entry.term, &entry.tags, entry.deinflection_reasons.len()))
                .collect::<Vec<_>>()
        );
        let result = scan_cursor_in_db(&db, sentence, 0).unwrap();
        assert_eq!(result.match_start, 0);
        assert_eq!(result.match_len, 6);
        assert_eq!(result.entries[0].term, "可愛がる");
        assert!(result
            .entries
            .iter()
            .any(|entry| entry.term == "可愛" && entry.source_length == 2));
    }

    #[test]
    fn scan_cursor_keeps_an_exact_compound_instead_of_its_verb_prefix() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'v5r')",
            params!["乗る", "のる", "to ride"],
        )
        .unwrap();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'n adj-na')",
            params!["乗り気", "のりき", "interest; enthusiasm"],
        )
        .unwrap();

        let sentence = "乗り気だな";
        let result = scan_cursor_in_db(&db, sentence, 0).unwrap();
        assert_eq!(result.match_start, 0);
        assert_eq!(result.match_len, 3);
        assert_eq!(result.entries[0].term, "乗り気");
    }

    #[test]
    fn scan_cursor_returns_all_katakana_prefix_groups() {
        let db = test_db();
        for (term, definition) in [
            ("リバーシ", "Reversi"),
            ("リバー", "liver; river"),
            ("リバ", "reversible"),
        ] {
            db.execute(
                "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?1, ?2, 'test', 'n')",
                params![term, definition],
            )
            .unwrap();
        }

        let result = scan_cursor_in_db(&db, "リバーシを始める", 0).unwrap();
        assert_eq!(result.word, "リバーシ");
        assert_eq!(result.match_len, 4);
        assert!(result
            .entries
            .iter()
            .any(|entry| entry.term == "リバーシ" && entry.source_length == 4));
        assert!(result
            .entries
            .iter()
            .any(|entry| entry.term == "リバー" && entry.source_length == 3));
        assert!(result
            .entries
            .iter()
            .any(|entry| entry.term == "リバ" && entry.source_length == 2));
    }

    #[test]
    fn accepted_lan_stream_waits_for_late_request_bytes() {
        use std::io::Write;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let client = std::thread::spawn(move || {
            let mut stream = TcpStream::connect(address).unwrap();
            std::thread::sleep(Duration::from_millis(150));
            stream.write_all(b"GET /health HTTP/1.1
Host: x

").unwrap();
        });
        let mut accepted = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(_) => std::thread::sleep(Duration::from_millis(5)),
            }
        };
        prepare_accepted_stream(&accepted);
        let request = read_http_request(&mut accepted).unwrap();
        assert!(request.starts_with("GET /health"));
        client.join().unwrap();
    }

    #[test]
    fn scan_cursor_ignores_inline_furigana_readings() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES ('幽か', 'かすか', 'faint', 'test', 'adj-na')",
            [],
        )
        .unwrap();
        let sentence = "幽(かす)かに苦笑して、有島さんは肩をすくめた。";

        let result = scan_cursor_in_db(&db, sentence, 0).unwrap();
        assert_eq!(result.entries[0].term, "幽か");
        assert_eq!(result.match_start, 0);
        // 幽(かす)か spans 6 chars of the original line.
        assert_eq!(result.match_len, 6);
        assert!(result.entries.iter().all(|entry| entry.source_length <= 6));

        // Hovering the reading itself resolves the annotated word.
        let on_reading = scan_cursor_in_db(&db, sentence, 2).unwrap();
        assert_eq!(on_reading.entries[0].term, "幽か");
        assert_eq!(on_reading.match_start, 0);

        let full_width = scan_cursor_in_db(&db, "幽（かす）かに", 0).unwrap();
        assert_eq!(full_width.entries[0].term, "幽か");
        assert_eq!(full_width.match_len, 6);
    }

    #[test]
    fn inline_furigana_strip_keeps_regular_parentheses() {
        let chars: Vec<char> = "（ああ、雪が降っているのね）".chars().collect();
        assert!(dictionary_engine::strip_inline_furigana(&chars).is_none());
        let chars: Vec<char> = "彼(18歳)".chars().collect();
        assert!(dictionary_engine::strip_inline_furigana(&chars).is_none());
    }

    #[test]
    fn scan_cursor_uses_longest_kana_reading_and_keeps_shorter_homophones() {
        let db = test_db();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES ('制限', 'せいげん', 'restriction', 'test', 'n')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES ('所為', 'せい', 'cause', 'test', 'n')",
            [],
        )
        .unwrap();

        let result = scan_cursor_in_db(&db, "せいげんを超える", 0).unwrap();
        assert_eq!(result.word, "せいげん");
        assert_eq!(result.match_len, 4);
        assert_eq!(result.entries[0].term, "制限");
        assert!(result
            .entries
            .iter()
            .any(|entry| entry.term == "所為" && entry.source_length == 2));
    }

    #[test]
    #[ignore = "requires SETSUNA_REAL_DICTIONARY_DB"]
    fn real_dictionary_lookup_regressions() {
        let path = std::env::var("SETSUNA_REAL_DICTIONARY_DB")
            .expect("SETSUNA_REAL_DICTIONARY_DB must point to dictionary.db");
        let db = Connection::open_with_flags(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .unwrap();

        let kawaii = scan_cursor_in_db(&db, "可愛がりたい！", 0).unwrap();
        assert_eq!(kawaii.word, "可愛がりたい");
        assert!(kawaii.entries.iter().any(|entry| entry.term == "可愛がる"));

        let hibi = scan_cursor_in_db(&db, "こころどころヒビだらけで、いまにもくずれちゃいそうです", 6).unwrap();
        assert_eq!(hibi.word, "ヒビ");
        assert_ne!(hibi.entries[0].term, "日々");
        assert!(hibi.entries.iter().any(|entry| entry.term == "罅"));
        println!("Hibi first headword: {} ({})", hibi.entries[0].term, hibi.entries[0].dict_name);

        let noriki = scan_cursor_in_db(&db, "乗り気だな", 0).unwrap();
        assert_eq!(noriki.word, "乗り気");
        assert!(noriki.entries.iter().any(|entry| entry.term == "乗り気"));

        let doji = scan_cursor_in_db(&db, "そんなにドジじゃない。", 4).unwrap();
        assert_eq!(doji.word, "ドジ");
        assert_eq!(doji.match_len, 2);
        assert!(doji.entries.iter().any(|entry| entry.reading == "どじ"));
        assert!(!doji.entries.iter().any(|entry| entry.term == "爺"));

        let seigen = scan_cursor_in_db(&db, "せいげんを超える", 0).unwrap();
        assert_eq!(seigen.word, "せいげん");
        assert_eq!(seigen.match_len, 4);
        assert!(seigen.entries.iter().any(|entry| entry.term == "制限"));
        assert!(seigen
            .entries
            .iter()
            .any(|entry| entry.term == "所為" && entry.source_length == 2));

        let long_vowel = scan_cursor_in_db(&db, "じゅーが必要", 0).unwrap();
        assert_eq!(long_vowel.word, "じゅー");
        assert!(long_vowel
            .entries
            .iter()
            .any(|entry| entry.term == "事由" || entry.term == "自由"));
        assert!(!long_vowel.entries.is_empty());

        let reversi = scan_cursor_in_db(&db, "リバーシを始める", 0).unwrap();
        assert_eq!(reversi.word, "リバーシ");
        assert!(reversi
            .entries
            .iter()
            .any(|entry| entry.term == "リバーシ" && entry.source_length == 4));
        assert!(reversi
            .entries
            .iter()
            .any(|entry| entry.term == "リバー" && entry.source_length == 3));
        assert!(reversi
            .entries
            .iter()
            .any(|entry| entry.term == "リバ" && entry.source_length == 2));
    }

    #[test]
    fn scan_cursor_uses_yomitan_grammar_for_long_and_halfwidth_inflections() {
        let mut db = test_db();
        core::database::ensure_canonical_schema(&mut db).unwrap();
        db.execute("INSERT INTO entries (term, reading, definition, dict_name, tags, lookup_rules, score)
            VALUES ('食べる', 'たべる', '[\"eat\"]', 'Grammar', 'custom-display-tag', 'v1', 10)", []).unwrap();
        db.execute("INSERT INTO entries (term, reading, definition, dict_name, tags, lookup_rules)
            VALUES ('食べる', 'たべる', '[\"noun homograph\"]', 'Nouns', 'v1', '')", []).unwrap();
        for surface in ["食べさせられませんでした", "ﾀﾍﾞﾀ"] {
            let result = scan_cursor_in_db(&db, &format!("{surface}。"), 0).unwrap();
            assert_eq!(result.word, surface);
            assert!(result.entries.iter().any(|entry| entry.term == "食べる" && entry.dict_name == "Grammar"));
            assert!(!result.entries.iter().any(|entry| entry.dict_name == "Nouns"));
        }
    }

    #[test]
    fn scan_cursor_respects_dictionary_score_for_equivalent_entries() {
        let mut db = test_db();
        core::database::ensure_canonical_schema(&mut db).unwrap();
        db.execute("INSERT INTO entries (term, reading, definition, dict_name, score) VALUES
            ('橋', 'はし', '[\"bridge\"]', 'Test', 1), ('箸', 'はし', '[\"chopsticks\"]', 'Test', 50)", []).unwrap();
        let result = scan_cursor_in_db(&db, "はし", 0).unwrap();
        assert_eq!(result.entries[0].term, "箸");
    }

    #[test]
    fn scan_cursor_keeps_do_in_doji_before_ja_nai() {
        let db = test_db();
        db.execute("INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES
            ('ドジ', 'どじ', 'clumsy', 'test', 'n'),
            ('爺', 'じじ', 'old man', 'test', 'n')", []).unwrap();

        for sentence in ["ドジじゃない", "そんなにドジじゃない。"] {
            let cursor = sentence.chars().position(|ch| ch == 'ド').unwrap();
            let result = scan_cursor_in_db(&db, sentence, cursor).unwrap();
            assert_eq!(result.word, "ドジ");
            assert_eq!((result.match_start, result.match_len), (cursor, 2));
            assert_eq!(result.entries[0].term, "ドジ");
            assert!(!result.entries.iter().any(|entry| entry.term == "爺"));
        }
    }

    #[test]
    fn scan_cursor_prioritizes_kana_headwords_over_frequent_kanji_homophones() {
        let db = test_db();
        db.execute_batch("INSERT INTO entries(term,reading,definition,dict_name,tags) VALUES
            ('日々','ひび','every day','test','n'),('ひび','ひび','crack','test','n'),
            ('ヒビ','ひび','crack in katakana','test','n'),('ビ','び','second character','test','n');
            INSERT INTO frequencies(term,reading,dict_name,display_value,value) VALUES
            ('日々','ひび','freq','1',1),('ひび','ひび','freq','20000',20000),('ヒビ','ひび','freq','30000',30000);").unwrap();
        for surface in ["ヒビ", "ひび", "ﾋﾋﾞ"] {
            let result = scan_cursor_in_db(&db, &format!("{surface}だらけで、いまにもくずれちゃいそうです"), 0).unwrap();
            assert_ne!(result.entries[0].term, "日々", "{surface}");
            assert!(result.entries.iter().any(|entry| entry.term == "日々"));
            assert_eq!(result.match_start, 0);
        }
        assert_eq!(scan_cursor_in_db(&db, "ヒビだらけ", 1).unwrap().entries[0].term, "ビ");
        db.execute("DELETE FROM entries WHERE term='ヒビ'", []).unwrap();
        assert_eq!(scan_cursor_in_db(&db, "ヒビだらけ", 0).unwrap().entries[0].term, "ひび");
    }

    #[test]
    fn scan_cursor_does_not_invent_do_prefixed_headwords() {
        let db = test_db();
        db.execute("INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES
            ('爺', 'じじ', 'old man', 'test', 'n')", []).unwrap();
        assert!(scan_cursor_in_db(&db, "ドジじゃない", 0).is_err());
    }

    #[test]
    fn scan_cursor_preserves_do_even_when_exact_hit_has_only_metadata() {
        let db = test_db();
        db.execute(
            "INSERT INTO frequencies (term, reading, value, display_value, dict_name) VALUES (?1, '', 22740, '22740', 'frequency')",
            params!["\u{30C9}\u{5909}\u{614B}"],
        )
        .unwrap();
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES (?1, ?2, ?3, 'test', 'n')",
            params![
                "\u{5909}\u{614B}",
                "\u{3078}\u{3093}\u{305F}\u{3044}",
                "pervert"
            ],
        )
        .unwrap();

        let sentence = "\u{30C9}\u{5909}\u{614B}\u{304C}\u{3042}\u{3063}\u{305F}";
        assert!(scan_cursor_in_db(&db, sentence, 0).is_err());
        let result = scan_cursor_in_db(&db, sentence, 1).unwrap();
        assert_eq!(result.match_start, 1);
        assert_eq!(result.match_len, 2);
        assert_eq!(result.word, "変態");
        assert!(result.entries.iter().any(|entry| {
            entry.term == "\u{5909}\u{614B}"
                && entry.definition == "pervert"
                && entry.source_length == 2
        }));

        db.execute("INSERT INTO entries (term, reading, definition, dict_name, tags) VALUES
            ('ド変態', 'どへんたい', 'complete pervert', 'test', 'n')", []).unwrap();
        let full = scan_cursor_in_db(&db, sentence, 0).unwrap();
        assert_eq!(full.word, "ド変態");
        assert_eq!(full.entries[0].term, "ド変態");
    }

    #[test]
    fn english_token_bounds_handles_contractions_and_hyphens() {
        let chars: Vec<char> = "I don't want a half-baked fix.".chars().collect();

        assert_eq!(english_token_bounds(&chars, 3), Some((2, 5)));
        assert_eq!(english_token_bounds(&chars, 18), Some((15, 10)));
        assert_eq!(english_token_bounds(&chars, 0), Some((0, 1)));
        assert_eq!(english_token_bounds(&chars, 29), None);
    }

    #[test]
    fn english_token_near_cursor_extracts_the_whole_hovered_word() {
        let sentence = "Open the half-baked dictionary entry";
        let cursor = sentence.find("baked").unwrap() + 2;
        assert_eq!(
            english_token_near_cursor(sentence, cursor).as_deref(),
            Some("half-baked")
        );
        let after_word = sentence.find("dictionary").unwrap() + "dictionary".len();
        assert_eq!(
            english_token_near_cursor(sentence, after_word).as_deref(),
            Some("dictionary")
        );

        assert_eq!(
            english_token_near_cursor("      hover", 0).as_deref(),
            Some("hover")
        );
    }

    #[test]
    fn english_lookup_forms_include_case_variants() {
        let forms = lookup_forms("Running");

        assert!(forms.contains(&"Running".to_string()));
        assert!(forms.contains(&"running".to_string()));
        assert!(forms.contains(&"run".to_string()));
        assert!(forms.contains(&"RUNNING".to_string()));
    }

    #[test]
    fn english_lookup_forms_include_common_base_forms() {
        assert!(lookup_forms("studies").contains(&"study".to_string()));
        assert!(lookup_forms("liked").contains(&"like".to_string()));
        assert!(lookup_forms("dogs").contains(&"dog".to_string()));
        assert!(lookup_forms("went").contains(&"go".to_string()));
        assert!(lookup_forms("got").contains(&"get".to_string()));
    }

    #[test]
    fn scan_cursor_prefers_english_phrasal_verb_over_single_word() {
        let db = test_db();
        insert_english_test_entry(&db, "get out");
        insert_english_test_entry(&db, "out");

        let result = scan_cursor_in_db(&db, "Please get out now.", 12).unwrap();
        assert_eq!(result.word, "get out");
        assert_eq!((result.match_start, result.match_len), (7, 7));
        assert!(result.entries.iter().all(|entry| entry.term == "get out"));
    }

    #[test]
    fn scan_cursor_resolves_inflected_english_phrasal_verb() {
        let db = test_db();
        insert_english_test_entry(&db, "space out");

        let result = scan_cursor_in_db(&db, "I spaced out again.", 10).unwrap();
        assert_eq!(result.word, "space out");
        assert_eq!((result.match_start, result.match_len), (2, 10));
    }

    #[test]
    fn scan_cursor_prefers_closed_up_over_exact_closed_entry() {
        let db = test_db();
        insert_english_test_entry(&db, "close up");
        insert_english_test_entry(&db, "closed");

        let result = scan_cursor_in_db(&db, "I closed up", 5).unwrap();
        assert_eq!(result.word, "close up");
        assert_eq!((result.match_start, result.match_len), (2, 9));
        assert!(result.entries.iter().all(|entry| entry.term == "close up"));
    }

    #[test]
    fn scan_cursor_prefers_phrase_lemma_over_non_lemma_redirect() {
        let db = test_db();
        insert_english_test_entry(&db, "close up");
        insert_english_test_entry(&db, "close up shop");
        db.execute(
            "INSERT INTO entries (term, reading, definition, dict_name, tags)
             VALUES (?1, '', ?2, 'English test', 'non-lemma')",
            params![
                "closed up shop",
                r#"[["close up shop",["past participle"]]]"#
            ],
        )
        .unwrap();

        let result = scan_cursor_in_db(&db, "Anyway, I closed up shop.", 21).unwrap();
        assert_eq!(result.word, "close up shop");
        assert_eq!((result.match_start, result.match_len), (10, 14));
        assert!(result
            .entries
            .iter()
            .all(|entry| entry.term == "close up shop"));
    }

    #[test]
    fn scan_cursor_prefers_nearby_phrasal_verb_over_longer_idiom() {
        let db = test_db();
        insert_english_test_entry(&db, "close up");
        insert_english_test_entry(&db, "close up shop");

        let result = scan_cursor_in_db(&db, "Anyway, I closed up shop.", 13).unwrap();
        assert_eq!(result.word, "close up");
        assert_eq!((result.match_start, result.match_len), (10, 9));
        assert!(result.entries.iter().all(|entry| entry.term == "close up"));
    }

    #[test]
    fn scan_cursor_resolves_separable_english_phrasal_verb() {
        let db = test_db();
        insert_english_test_entry(&db, "space out");

        let sentence = "She spaced the cards out evenly.";
        let cursor = sentence.find("cards").unwrap() + 2;
        let result = scan_cursor_in_db(&db, sentence, cursor).unwrap();
        assert_eq!(result.word, "space out");
        assert_eq!((result.match_start, result.match_len), (4, 20));
    }

    #[test]
    fn scan_cursor_resolves_inflected_english_idiom() {
        let db = test_db();
        insert_english_test_entry(&db, "kick the bucket");

        let result = scan_cursor_in_db(&db, "He kicked the bucket yesterday.", 16).unwrap();
        assert_eq!(result.word, "kick the bucket");
        assert_eq!((result.match_start, result.match_len), (3, 17));
    }

    #[test]
    fn scan_cursor_resolves_english_idiom_possessive_placeholder() {
        let db = test_db();
        insert_english_test_entry(&db, "pull one's leg");

        let result = scan_cursor_in_db(&db, "Stop pulling my leg.", 17).unwrap();
        assert_eq!(result.word, "pull one's leg");
        assert_eq!((result.match_start, result.match_len), (5, 14));
    }

    #[test]
    fn resumable_upload_range_uses_only_confirmed_bytes() {
        assert_eq!(resumable_next_offset(Some("bytes=0-8388607")), 8_388_608);
        assert_eq!(resumable_next_offset(Some("0-42")), 43);
        assert_eq!(resumable_next_offset(None), 0);
        assert_eq!(resumable_next_offset(Some("invalid")), 0);
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn show_main_from_tray(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    if let Some(webview) = app.get_webview_window("main") {
        webview_recovery::set_visible(&webview, true);
    }
    if let Some(window) = app.get_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    let _ = app.emit("setsuna://tray-state", false);
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn hide_windows_to_tray(app: &AppHandle) {
    let discord_state = app.state::<DiscordPresenceState>();
    let _ = clear_discord_runtime(discord_state.inner());
    let _ = app.emit("setsuna://tray-state", true);
    flow_overlay::stop(app, None);
    if let Some(window) = app.get_window("main") {
        let _ = window.hide();
    }
    // In the tray nobody sees the page: let WebView2 throttle it.
    #[cfg(target_os = "windows")]
    if let Some(webview) = app.get_webview_window("main") {
        webview_recovery::set_visible(&webview, false);
    }
    if let Some(window) = app.get_webview_window("jl_mode") {
        let _ = window.hide();
    }
    if let Some(window) = app.get_webview_window("jl_lookup") {
        let _ = window.hide();
    }
}

/// In debug builds the window/tray icon gets an orange "dev" badge in the
/// bottom-right corner so a dev instance is easy to tell apart from the
/// installed release.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn app_icon(app: &tauri::App) -> Option<tauri::image::Image<'static>> {
    let icon = app.default_window_icon()?.clone().to_owned();
    if !cfg!(debug_assertions) {
        return Some(icon);
    }
    let (width, height) = (icon.width(), icon.height());
    let mut rgba = icon.rgba().to_vec();
    let size = width.min(height) as f32;
    let radius = size * 0.30;
    let border = (size * 0.045).max(1.0);
    let (cx, cy) = (width as f32 - radius - 1.0, height as f32 - radius - 1.0);
    for y in 0..height {
        for x in 0..width {
            let distance = ((x as f32 + 0.5 - cx).powi(2) + (y as f32 + 0.5 - cy).powi(2)).sqrt();
            if distance > radius {
                continue;
            }
            let color: [u8; 4] = if distance > radius - border { [255, 255, 255, 255] } else { [255, 138, 0, 255] };
            let index = ((y * width + x) * 4) as usize;
            rgba[index..index + 4].copy_from_slice(&color);
        }
    }
    Some(tauri::image::Image::new_owned(rgba, width, height))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn install_tray(app: &tauri::App) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "tray_show", "Открыть Setsuna", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "tray_quit", "Выйти", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

    let mut tray = TrayIconBuilder::with_id("setsuna-tray")
        .tooltip("Setsuna")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "tray_show" => show_main_from_tray(app),
            "tray_quit" => {
                APP_EXIT_REQUESTED.store(true, Ordering::SeqCst);
                hari::shutdown(app);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_from_tray(tray.app_handle());
            }
        });
    if let Some(icon) = app_icon(app) {
        tray = tray.icon(icon);
    }
    if cfg!(debug_assertions) {
        tray = tray.tooltip("Setsuna DEV");
    }
    tray.build(app)?;
    Ok(())
}

#[tauri::command]
async fn update_discord_presence(
    payload: DiscordPresencePayload,
    state: tauri::State<'_, DiscordPresenceState>,
) -> Result<(), String> {
    let runtime = Arc::clone(&state.runtime);
    tauri::async_runtime::spawn_blocking(move || {
        update_discord_presence_blocking(payload, &runtime)
    })
    .await
    .map_err(|e| format!("Discord RPC task failed: {}", e))?
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DriveTransferProgress {
    operation: String,
    transferred: u64,
    total: u64,
    percent: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    phase: Option<String>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DictionaryStorageInfo {
    path: String,
    size: u64,
    available_bytes: Option<u64>,
}

// Inside an AppImage the bundled GTK and mesa libraries frequently disagree
// with the host GPU driver, and WebKitGTK's DMA-BUF renderer then leaves the
// webview blank after a resize. Falling back to the older renderer fixes the
// blank paint but costs real compositing performance, so it is scoped to the
// AppImage rather than applied to every Linux install. Native packages use the
// system libraries and do not need it. Set the variable yourself to force
// either behaviour anywhere.
#[cfg(target_os = "linux")]
fn configure_linux_webview_environment() {
    // WebKitGTK only composites on the GPU on demand, dropping back to CPU
    // painting for ordinary content. Forcing it on keeps scrolling and resizing
    // on the GPU, which matters most on HiDPI screens where the CPU path has to
    // push four times the pixels.
    if std::env::var_os("WEBKIT_FORCE_COMPOSITING_MODE").is_none() {
        std::env::set_var("WEBKIT_FORCE_COMPOSITING_MODE", "1");
    }

    let running_from_appimage = std::env::var_os("APPIMAGE").is_some();
    if running_from_appimage && std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
}

fn main() {
    // Must happen before any GTK or WebKit initialisation.
    #[cfg(target_os = "linux")]
    configure_linux_webview_environment();

    install_panic_logger();

    let foreground_history = ForegroundHistory {
        hwnds: Mutex::new(VecDeque::with_capacity(24)),
    };
    let capture_agent_state = CaptureAgentState {
        runtime: Mutex::new(None),
    };
    let text_sync_state = TextSyncState {
        runtime: Mutex::new(None),
        lines: Arc::new(Mutex::new(VecDeque::with_capacity(500))),
        seq: Arc::new(Mutex::new(0)),
    };
    let discord_presence_state = DiscordPresenceState {
        runtime: Arc::new(Mutex::new(None)),
    };
    let diagnostics_state = DiagnosticsState {
        frontend: Mutex::new(None),
    };
    let jl_mode_state = JlModeState {
        last_line: Mutex::new(String::new()),
        visible: AtomicBool::new(false),
        collapsed: Mutex::new(None),
    };
    let jl_lookup_state = JlLookupState {
        payload: Mutex::new(None),
        anchor: Mutex::new(FlowLookupAnchor::default()),
        shown: AtomicBool::new(false),
        watching: AtomicBool::new(false),
    };
    let flow_timer_state = FlowTimerState {
        paused: AtomicBool::new(true),
    };

    let builder = tauri::Builder::default();

    // Register this first so a repeated launch exits before creating windows or a tray icon.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        show_main_from_tray(app);
    }));

    let builder = builder.plugin(tauri_plugin_opener::init());

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(
        tauri_plugin_window_state::Builder::default()
            .with_filename(".setsuna-main-window-state.json")
            .with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED)
            .with_filter(|label| label == "main")
            .build(),
    );

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(foreground_history)
        .manage(capture_agent_state)
        .manage(text_sync_state)
        .manage(discord_presence_state)
        .manage(diagnostics_state)
        .manage(jl_mode_state)
        .manage(jl_lookup_state)
        .manage(flow_timer_state)
        .invoke_handler(tauri::generate_handler![
            dictionary_share::share_dictionaries,
            dictionary_share::receive_shared_dictionaries,
            dictionary_share::inspect_shared_dictionaries,
            update_channel::check_unstable_update,
            flow_overlay::flow_overlay_start,
            flow_overlay::flow_overlay_has_game,
            flow_overlay::flow_overlay_stop,
            flow_overlay::flow_overlay_view,
            flow_overlay::flow_overlay_set_hud,
            flow_overlay::flow_overlay_hud_cleared,
            flow_overlay::flow_overlay_pause_hotkey,
            flow_overlay::flow_overlay_rescan,
            flow_overlay::flow_overlay_set_hotkey,
            flow_overlay::flow_overlay_set_ocr,
            flow_overlay::flow_overlay_ocr_rescan,
            flow_overlay::flow_overlay_ocr_toggle,
            flow_overlay::flow_overlay_ocr_status,
            flow_overlay::flow_overlay_open_ocr_settings,
            flow_overlay::flow_overlay_show_main,
            flow_overlay::flow_overlay_hold,
            flow_overlay::flow_overlay_notice,
            flow_overlay::flow_overlay_ocr_badge,
            flow_overlay::flow_overlay_forward,
            ai_assistant::ai_status,
            ai_assistant::ai_set_key,
            ai_assistant::ai_list_models,
            ai_assistant::ai_delete_local_data,
            ai_assistant::ai_chat,
            ai_assistant::ai_cancel,
            ai_assistant::ai_history_load,
            ai_assistant::ai_history_save,
            hari::hari_get_status,
            hari::hari_sync_target,
            hari::hari_detach,
            hari::hari_list_scripts,
            hari::hari_toggle_favorite,
            hari::hari_set_script_emulator,
            hari::hari_update_scripts,
            hari::hari_check_scripts_update,
            hari::hari_clear_logs,
            hari::hari_pick_window_drag,
            text_stats::count_text_stats,
            system_fonts::list_system_fonts,
            local_audio::inspect_local_audio_database,
            local_audio::lookup_local_audio,
            local_audio::lookup_online_audio,
            import_dictionary,
            import_dictionaries,
            repair_dictionary_database,
            import_epub,
            epub_store,
            epub_prune,
            epub_open,
            epub_cover,
            epub_drive_upload,
            epub_drive_download,
            epub_starter_download,
            epub_starter_discard,
            epub_scan_folder,
            epub_audio::epub_audio_allow_file,
            epub_audio::epub_audio_align,
            epub_audio::epub_audio_align_text,
            epub_audio::epub_audio_load_alignment,
            epub_audio::epub_audio_clear_alignment,
            epub_gallery,
            epub_search,
            epub_chapter,
            epub_read_binary,
            manga_import::manga_open,
            manga_import::manga_cover,
            manga_import::manga_page,
            manga_import::manga_store,
            manga_import::manga_attach_mokuro,
            manga_import::manga_load_overrides,
            manga_import::manga_save_override,
            manga_import::manga_scan_folder,
            manga_import::manga_extract_archive,
            manga_import::manga_mokuro_status,
            mokuro_setup::manga_install_mokuro,
            manga_import::manga_run_mokuro,
            manga_import::manga_export_mobile_cbz,
            manga_import::manga_convert_to_cbz,
            manga_ocr_server::manga_ocr_server_status,
            manga_ocr_server::manga_ocr_server_start,
            manga_ocr_server::manga_ocr_server_stop,
            manga_ocr_server::manga_ocr_local_recognize,
            manga_ocr_server::manga_ocr_remote_health,
            manga_ocr_server::manga_ocr_remote_recognize,
            manga_ocr_server::manga_ocr_set_remote_mokuro_state,
            manga_ocr_server::manga_ocr_remote_mokuro_request,
            manga_ocr_server::manga_ocr_remote_mokuro_status,
            ws_discover::discover_websocket_sources,
            get_diagnostics_log_path,
            log_frontend_diagnostics,
            dictionary_engine::lookup_word,
            dictionary_engine::get_installed_dicts,
            dictionary_engine::check_dictionary_updates,
            dictionary_engine::update_dictionary_from_source,
            open_jl_mode_window,
            close_jl_mode_window,
            is_jl_mode_window_open,
            show_jl_lookup_window,
            fit_jl_lookup_window,
            get_jl_lookup_payload,
            hide_jl_lookup_window,
            set_flow_collapsed,
            nudge_flow_window,
            get_flow_timer_state,
            set_flow_timer_state,
            toggle_flow_timer,
            start_clipboard_watch,
            set_jl_mode_line,
            get_jl_mode_line,
            save_sync_file,
            load_sync_file,
            tab_lines::save_tab_lines,
            tab_lines::load_tab_lines,
            tab_lines::prune_tab_lines,
            tab_lines::list_tab_lines,
            tab_sync_snapshots::save_tab_sync_snapshot,
            tab_sync_snapshots::list_tab_sync_snapshots,
            tab_sync_snapshots::load_tab_sync_snapshot,
            tab_sync_snapshots::delete_tab_sync_snapshot,
            save_workspace_state,
            load_workspace_state,
            get_data_file_path,
            read_file_bytes,
            write_file_bytes,
            update_discord_presence,
            clear_discord_presence,
            get_ffmpeg_status,
            launch_anki,
            anki_request,
            configure_ankiconnect,
            extract_player_clip,
            player_media::discard_player_clip,
            player_media::player_subtitle_tracks,
            player_media::player_subtitle_text,
            player_media::player_scene_frame,
            player_media::player_web_text,
            player_media::prepare_player_video,
            player_media::release_player_video,
            player_library::player_scan_folder,
            player_library::player_allow_library_media,
            player_library::player_forget_library_folder,
            player_library::player_read_local_subtitle,
            player_posters::player_search_posters,
            manga_catalog::manga_search_catalog,
            manga_catalog::manga_fetch_series_volumes,
            manga_catalog::manga_fetch_cover_data_uri,
            dictionary_engine::delete_dictionary,
            dictionary_engine::delete_dictionaries,
            dictionary_engine::clear_database,
            dictionary_engine::get_furigana,
            dictionary_engine::scan_cursor,
            start_oauth_server,
            store_google_refresh_token,
            load_google_refresh_token,
            delete_google_refresh_token,
            get_dictionary_storage_info,
            prepare_dictionary_for_upload,
            upload_db_to_drive,
            download_db_from_drive,
            get_running_processes,
            get_capture_windows,
            start_capture_agent_server,
            stop_capture_agent_server,
            list_remote_capture_sources,
            take_remote_capture_screenshot,
            start_text_sync_server,
            stop_text_sync_server,
            publish_text_sync_line,
            publish_text_sync_event,
            poll_remote_text_sync,
            push_remote_text_sync_event,
            create_text_sync_cloud_room,
            push_text_sync_cloud_state,
            pull_text_sync_cloud_state,
            account_register,
            account_login,
            account_register_device,
            account_list_devices,
            get_windows_device_name,
            take_smart_screenshot,
            take_external_lookup_screenshot,
            hide_external_lookup_window,
            read_system_clipboard_text,
            open_external_lookup_window,
            copy_hovered_text_to_clipboard,
            select_hovered_lookup_range,
            show_lookup_agent_window,
            update_global_live_scan_config,
            get_latest_live_lookup,
            begin_lookup_region_capture,
            cancel_lookup_region_capture,
            finish_lookup_region_capture
        ])
        .setup(|app| {
            start_diagnostics_logger(app.handle().clone());
            app.manage(ai_assistant::AiState::default());
            app.manage(flow_overlay::FlowOverlayState::default());
            app.manage(hari::HariState::default());
            hari::start_watcher(app.handle().clone());

            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                install_tray(app)?;
                prepare_lookup_agent_windows(app.handle())?;
                prepare_jl_windows(app.handle())?;
            }

            #[cfg(target_os = "windows")]
            start_foreground_tracker(app.handle().clone());

            if let Some(main_win) = app.get_webview_window("main") {
                sanitize_main_window_size(&main_win);
                #[cfg(target_os = "linux")]
                linux_titlebar::make_buttons_clickable(&main_win);
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                if cfg!(debug_assertions) {
                    if let Some(icon) = app_icon(app) {
                        let _ = main_win.set_icon(icon);
                    }
                    let _ = main_win.set_title("Setsuna DEV");
                }
                // The window is created hidden (tauri.conf.json) so the restored
                // size/maximized state and the dark background are in place
                // before it appears, instead of a white window that resizes.
                let _ = main_win.show();
                let _ = main_win.set_focus();
                #[cfg(target_os = "windows")]
                webview_recovery::install(&main_win);

                let app_handle = app.handle().clone();

                main_win.on_window_event(move |event| {
                    match event {
                        tauri::WindowEvent::CloseRequested { api, .. } => {
                            if !APP_EXIT_REQUESTED.load(Ordering::SeqCst) {
                                api.prevent_close();
                                hide_windows_to_tray(&app_handle);
                            }
                        }

                        tauri::WindowEvent::Destroyed => {
                            if let Some(window) = app_handle.get_webview_window("jl_mode") {
                                let _ = window.close();
                            }
                        }

                        // Minimized: WebView2 throttles an invisible page. Any
                        // way back on screen (restore, focus) makes it visible.
                        #[cfg(target_os = "windows")]
                        tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Focused(true) => {
                            if let Some(webview) = app_handle.get_webview_window("main") {
                                let minimized = webview.is_minimized().unwrap_or(false);
                                let hidden = !webview.is_visible().unwrap_or(true);
                                webview_recovery::set_visible(&webview, !minimized && !hidden);
                            }
                        }

                        _ => {}
                    }
                });
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
