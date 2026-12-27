//! Invisible Flow: a transparent window that lies on the game's own text, so a
//! click on a word in the game looks it up, plus a Steam-style in-game HUD
//! overlay toggled with a configurable hotkey (default Shift+Tab, with
//! per-game/window overrides).
//!
//! The hook says what the line is; `text_locator` finds where each character of
//! it is drawn. Normally the window covers the game's client area but is cut
//! (window region) to the rows of text, so every other click goes to the game
//! untouched. When the HUD is opened, the region expands to the whole game
//! client area and the window temporarily becomes focusable until dismissed.
use crate::flow_ocr::{self, FlowOcrStatus, OcrEnginePref, OcrOverlayLine};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

pub const LABEL: &str = "flow_overlay";

#[derive(Clone, Copy, Default, PartialEq, Eq, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OcrMode {
    #[default]
    Always,
    Toggle,
    Hold,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OcrScope {
    #[default]
    Full,
    Region,
}

#[derive(Clone, Default, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrConfigInput {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub engine: OcrEnginePref,
    #[serde(default)]
    pub mode: OcrMode,
    #[serde(default)]
    pub scope: OcrScope,
    #[serde(default)]
    pub region: Option<[f32; 4]>,
    #[serde(default)]
    pub regions_by_game: BTreeMap<String, [f32; 4]>,
    #[serde(default)]
    pub hotkey: Option<String>,
}

#[derive(Clone, PartialEq, Debug)]
struct OcrConfig {
    enabled: bool,
    engine: OcrEnginePref,
    mode: OcrMode,
    scope: OcrScope,
    region: Option<[f32; 4]>,
    regions_by_game: BTreeMap<String, [f32; 4]>,
    hotkey: HotkeySpec,
}

impl Default for OcrConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            engine: OcrEnginePref::Auto,
            mode: OcrMode::Always,
            scope: OcrScope::Full,
            region: None,
            regions_by_game: BTreeMap::new(),
            hotkey: HotkeySpec::alt_q(),
        }
    }
}

fn sanitize_region(raw: Option<[f32; 4]>) -> Option<[f32; 4]> {
    let [x, y, w, h] = raw?;
    if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() {
        return None;
    }
    let cx = x.clamp(0.0, 0.98);
    let cy = y.clamp(0.0, 0.98);
    let cw = w.clamp(0.0, 1.0 - cx);
    let ch = h.clamp(0.0, 1.0 - cy);
    if cw < 0.02 || ch < 0.02 {
        return None;
    }
    Some([cx, cy, cw, ch])
}

impl OcrConfig {
    fn from_input(input: OcrConfigInput) -> Self {
        let mut regions_by_game = BTreeMap::new();
        for (game, rect) in input.regions_by_game {
            let key = normalize_window_key(&game);
            if !key.is_empty() {
                if let Some(clean) = sanitize_region(Some(rect)) {
                    regions_by_game.insert(key, clean);
                }
            }
        }
        let hotkey = input
            .hotkey
            .as_deref()
            .and_then(HotkeySpec::try_parse)
            .unwrap_or_else(HotkeySpec::alt_q);
        Self {
            enabled: input.enabled,
            engine: input.engine,
            mode: input.mode,
            scope: input.scope,
            region: sanitize_region(input.region),
            regions_by_game,
            hotkey,
        }
    }

    fn effective_region(&self, game_name: &str) -> Option<[f32; 4]> {
        let key = normalize_window_key(game_name);
        if !key.is_empty() {
            if let Some(&rect) = self.regions_by_game.get(&key) {
                return Some(rect);
            }
        }
        self.region
    }
}

/// A parsed global shortcut (Win32 modifier mask + virtual key code + canonical display label).
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct HotkeySpec {
    /// Bitmask of MOD_ALT (1), MOD_CONTROL (2), MOD_SHIFT (4).
    pub mods: u32,
    /// Win32 VK_* code.
    pub vk: u32,
    pub label: String,
}

impl Default for HotkeySpec {
    fn default() -> Self {
        Self::shift_tab()
    }
}

impl HotkeySpec {
    pub fn shift_tab() -> Self {
        Self { mods: 0x0004, vk: 0x09, label: "Shift+Tab".into() }
    }

    pub fn f8() -> Self {
        Self { mods: 0, vk: 0x77, label: "F8".into() }
    }

    pub fn alt_q() -> Self {
        Self { mods: 0x0001, vk: b'Q' as u32, label: "Alt+Q".into() }
    }

    /// Parses strings like "Shift+Tab", "F8", "Alt+Z", "Ctrl+Shift+O", "Alt+~".
    /// Returns `None` for invalid or unsafe bindings (e.g. bare letters or bare Space/Tab).
    pub fn try_parse(raw: &str) -> Option<Self> {
        let mut mods: u32 = 0;
        let mut key_token: Option<&str> = None;
        for part in raw.split('+').map(str::trim).filter(|s| !s.is_empty()) {
            match part.to_ascii_lowercase().as_str() {
                "ctrl" | "control" => mods |= 0x0002,
                "alt" => mods |= 0x0001,
                "shift" => mods |= 0x0004,
                _ => key_token = Some(part),
            }
        }
        let token = key_token?;
        let (vk, key_label, allow_bare) = parse_vk(token)?;
        if mods == 0 && !allow_bare {
            return None;
        }
        let mut label = String::new();
        if mods & 0x0002 != 0 { label.push_str("Ctrl+"); }
        if mods & 0x0001 != 0 { label.push_str("Alt+"); }
        if mods & 0x0004 != 0 { label.push_str("Shift+"); }
        label.push_str(&key_label);
        Some(Self { mods, vk, label })
    }

    pub fn parse(raw: &str) -> Self {
        Self::try_parse(raw).unwrap_or_default()
    }

    pub fn label(&self) -> &str {
        &self.label
    }
}

fn parse_vk(token: &str) -> Option<(u32, String, bool)> {
    let lower = token.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix('f') {
        if let Ok(num) = rest.parse::<u32>() {
            if (1..=24).contains(&num) {
                return Some((0x70 + (num - 1), format!("F{num}"), true));
            }
        }
    }
    if lower.len() == 1 {
        let ch = lower.as_bytes()[0];
        if ch.is_ascii_lowercase() {
            let upper = ch.to_ascii_uppercase();
            return Some((upper as u32, (upper as char).to_string(), false));
        }
        if ch.is_ascii_digit() {
            return Some((ch as u32, (ch as char).to_string(), false));
        }
    }
    match lower.as_str() {
        "tab" => Some((0x09, "Tab".into(), false)),
        "space" => Some((0x20, "Space".into(), false)),
        "insert" | "ins" => Some((0x2D, "Insert".into(), true)),
        "delete" | "del" => Some((0x2E, "Delete".into(), false)),
        "home" => Some((0x24, "Home".into(), true)),
        "end" => Some((0x23, "End".into(), true)),
        "pageup" | "pgup" => Some((0x21, "PageUp".into(), true)),
        "pagedown" | "pgdn" => Some((0x22, "PageDown".into(), true)),
        "pause" => Some((0x13, "Pause".into(), true)),
        "scrolllock" => Some((0x91, "ScrollLock".into(), true)),
        "backspace" => Some((0x08, "Backspace".into(), false)),
        "up" | "arrowup" => Some((0x26, "Up".into(), false)),
        "down" | "arrowdown" => Some((0x28, "Down".into(), false)),
        "left" | "arrowleft" => Some((0x25, "Left".into(), false)),
        "right" | "arrowright" => Some((0x27, "Right".into(), false)),
        "~" | "`" | "backquote" => Some((0xC0, "~".into(), true)),
        "-" | "minus" => Some((0xBD, "-".into(), false)),
        "=" | "equal" => Some((0xBB, "=".into(), false)),
        "[" | "bracketleft" => Some((0xDB, "[".into(), false)),
        "]" | "bracketright" => Some((0xDD, "]".into(), false)),
        "\\" | "backslash" => Some((0xDC, "\\".into(), false)),
        ";" | "semicolon" => Some((0xBA, ";".into(), false)),
        "'" | "quote" => Some((0xDE, "'".into(), false)),
        "," | "comma" => Some((0xBC, ",".into(), false)),
        "." | "period" => Some((0xBE, ".".into(), false)),
        "/" | "slash" => Some((0xBF, "/".into(), false)),
        "numpad0" | "num0" => Some((0x60, "Num0".into(), true)),
        "numpad1" | "num1" => Some((0x61, "Num1".into(), true)),
        "numpad2" | "num2" => Some((0x62, "Num2".into(), true)),
        "numpad3" | "num3" => Some((0x63, "Num3".into(), true)),
        "numpad4" | "num4" => Some((0x64, "Num4".into(), true)),
        "numpad5" | "num5" => Some((0x65, "Num5".into(), true)),
        "numpad6" | "num6" => Some((0x66, "Num6".into(), true)),
        "numpad7" | "num7" => Some((0x67, "Num7".into(), true)),
        "numpad8" | "num8" => Some((0x68, "Num8".into(), true)),
        "numpad9" | "num9" => Some((0x69, "Num9".into(), true)),
        "numpadmultiply" | "num*" => Some((0x6A, "Num*".into(), true)),
        "numpadadd" | "num+" => Some((0x6B, "Num+".into(), true)),
        "numpadsubtract" | "num-" => Some((0x6D, "Num-".into(), true)),
        "numpaddecimal" | "num." => Some((0x6E, "Num.".into(), true)),
        "numpaddivide" | "num/" => Some((0x6F, "Num/".into(), true)),
        _ => None,
    }
}

fn normalize_window_key(raw: &str) -> String {
    raw.trim().to_ascii_lowercase()
}

#[derive(Default)]
pub struct FlowOverlayState {
    /// Number of the running session, 0 while off. The worker stops when it changes.
    session: AtomicU64,
    /// The whole window takes clicks: the next one outside the text only closes the lookup.
    hold: AtomicBool,
    /// The Steam-style in-game HUD overlay is open over the game.
    hud: AtomicBool,
    /// Keeps the window region empty after HUD closes until WebView2 paints a clean transparent frame.
    hud_clearing: AtomicBool,
    /// Temporarily unregisters the hotkey while the user records a new shortcut in the HUD.
    hotkey_paused: AtomicBool,
    /// User asked to reset cached positions and re-scan the screen.
    rescan: AtomicBool,
    /// User asked to reload OCR engine and scan immediately.
    ocr_rescan: AtomicBool,
    /// User clicked the HUD toggle for OCR Toggle mode.
    ocr_toggle_flip: AtomicBool,
    shared: Mutex<Shared>,
}

#[derive(Default)]
struct Shared {
    view: OverlayView,
    /// The notice drawn by the page, window px: [x, y, width, height].
    notice: Option<[i32; 4]>,
    /// The compact amber OCR status pill drawn by the page, window px: [x, y, width, height].
    ocr_badge: Option<[i32; 4]>,
    /// The game window and its client area on the screen: [left, top, right, bottom].
    game: isize,
    area: [i32; 4],
    /// Global default hotkey chosen by the user.
    hotkey: HotkeySpec,
    /// Per-game/window hotkey overrides keyed by normalized process name.
    window_hotkeys: BTreeMap<String, HotkeySpec>,
    /// Optional extra OCR layer configuration.
    ocr: OcrConfig,
    /// Incremented whenever `ocr` changes so the worker syncs immediately.
    ocr_version: u64,
}

#[derive(Clone, Copy, Default, PartialEq, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OverlayStatus {
    #[default]
    Off,
    /// No game window to lie on.
    NoGame,
    /// Waiting for the first line from the hook.
    Waiting,
    Searching,
    Placed,
    /// The line is not visible in the game.
    Missed,
}

/// What the overlay page needs to know.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayView {
    status: OverlayStatus,
    text: String,
    /// [index of the character in the text, x, y, width, height], window px.
    chars: Vec<[f32; 5]>,
    /// The hotkey that toggles the in-game overlay works.
    hotkey: bool,
    /// Display label of the active hotkey (e.g. "Shift+Tab", "F8").
    hotkey_label: String,
    /// Normalized process name of the attached game window (used for per-window keybind overrides).
    game_name: String,
    /// Window title of the attached game window.
    game_title: String,
    /// Extra OCR lines recognized over the game screen (lookup-only, never written to history).
    ocr_lines: Vec<OcrOverlayLine>,
    /// True when the extra OCR layer is currently active (always on, toggled on, or key held).
    ocr_active: bool,
    /// True while the Mokuro GPU/CPU OCR model is loading in the background.
    ocr_loading: bool,
    /// True while a background OCR scan is currently running.
    ocr_scanning: bool,
    /// Short warning code or error if OCR cannot run or lacks Japanese language support.
    ocr_warning: String,
}

/// The game window chosen for screenshots, or the hooked game.
#[derive(Clone, Default, Deserialize)]
#[serde(default)]
pub struct OverlaySource {
    name: String,
    pid: u32,
}

/// Rows of text as window px rectangles [left, top, right, bottom].
fn rows(chars: &[[f32; 5]]) -> Vec<[i32; 4]> {
    let mut rows: Vec<[f32; 4]> = Vec::new();
    for [_, x, y, width, height] in chars {
        let pad = height * 0.12;
        let cell = [*x, y - pad, x + width, y + height + pad];
        match rows.last_mut() {
            Some(row) if (row[1] - cell[1]).abs() < height * 0.5 => {
                *row = [row[0].min(cell[0]), row[1].min(cell[1]), row[2].max(cell[2]), row[3].max(cell[3])];
            }
            _ => rows.push(cell),
        }
    }
    rows.iter().map(|row| [row[0].floor() as i32, row[1].floor() as i32, row[2].ceil() as i32, row[3].ceil() as i32]).collect()
}

impl FlowOverlayState {
    fn shared(&self) -> std::sync::MutexGuard<'_, Shared> {
        self.shared.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// The parts of the window that take the mouse, window px.
    fn hot_areas(&self) -> Vec<[i32; 4]> {
        let shared = self.shared();
        let [left, top, right, bottom] = shared.area;
        if self.hud.load(Ordering::SeqCst) || self.hold.load(Ordering::SeqCst) {
            return vec![[0, 0, right - left, bottom - top]];
        }
        if self.hud_clearing.load(Ordering::SeqCst) {
            return Vec::new();
        }
        let mut areas = rows(&shared.view.chars);
        for line in &shared.view.ocr_lines {
            areas.extend(rows(&line.chars));
        }
        areas.extend(shared.notice.map(|[x, y, width, height]| [x, y, x + width, y + height]));
        areas.extend(shared.ocr_badge.map(|[x, y, width, height]| [x, y, x + width, y + height]));
        areas
    }

    /// Does a click at this point of the screen go to the overlay?
    #[cfg(target_os = "windows")]
    pub fn takes(&self, x: i32, y: i32) -> bool {
        if self.session.load(Ordering::SeqCst) == 0 {
            return false;
        }
        let (left, top) = { let shared = self.shared(); (shared.area[0], shared.area[1]) };
        let (x, y) = (x - left, y - top);
        self.hot_areas().iter().any(|area| x >= area[0] && y >= area[1] && x < area[2] && y < area[3])
    }
}

fn parse_window_hotkeys(map: Option<BTreeMap<String, String>>) -> BTreeMap<String, HotkeySpec> {
    let mut out = BTreeMap::new();
    if let Some(entries) = map {
        for (key, value) in entries {
            let norm = normalize_window_key(&key);
            if !norm.is_empty() {
                if let Some(spec) = HotkeySpec::try_parse(&value) {
                    out.insert(norm, spec);
                }
            }
        }
    }
    out
}

/// Lays Flow over the game's text and hides the usual Flow window.
#[tauri::command]
pub async fn flow_overlay_start(
    app: AppHandle,
    source: Option<OverlaySource>,
    hotkey: Option<String>,
    window_hotkeys: Option<BTreeMap<String, String>>,
    ocr: Option<OcrConfigInput>,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let spec = hotkey.as_deref().map(HotkeySpec::parse).unwrap_or_default();
        let overrides = parse_window_hotkeys(window_hotkeys);
        let ocr_cfg = ocr.map(OcrConfig::from_input).unwrap_or_default();
        win::start(app, source.unwrap_or_default(), spec, overrides, ocr_cfg)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, source, hotkey, window_hotkeys, ocr);
        Err("Windows only".into())
    }
}

/// Checks whether a target game window is currently open without starting a session.
#[tauri::command]
pub fn flow_overlay_has_game(app: AppHandle, source: Option<OverlaySource>) -> bool {
    #[cfg(target_os = "windows")]
    {
        win::has_game(&app, &source.unwrap_or_default())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, source);
        false
    }
}

/// Removes the overlay; `show_flow` brings the usual Flow window back.
#[tauri::command]
pub async fn flow_overlay_stop(app: AppHandle, show_flow: bool) {
    stop(&app, show_flow.then_some("user"));
}

#[tauri::command]
pub fn flow_overlay_view(state: State<'_, FlowOverlayState>) -> OverlayView {
    state.shared().view.clone()
}

/// Opens or closes the Steam-style in-game HUD over the game window.
#[tauri::command]
pub fn flow_overlay_set_hud(app: AppHandle, open: bool, focus_game: Option<bool>) {
    #[cfg(target_os = "windows")]
    win::set_hud(&app, open, focus_game.unwrap_or(true));
    #[cfg(not(target_os = "windows"))]
    let _ = (app, open, focus_game);
}

/// Called by the overlay page after React unmounts the HUD and WebView2 commits
/// a clean transparent frame, so restoring the text-row window region never
/// exposes stale HUD pixels (e.g. after Alt+Tab).
#[tauri::command]
pub fn flow_overlay_hud_cleared(app: AppHandle, state: State<'_, FlowOverlayState>) {
    if state.hud_clearing.swap(false, Ordering::SeqCst) {
        apply_region(&app);
    }
}

/// Temporarily unregisters the overlay hotkey while recording a new shortcut.
#[tauri::command]
pub fn flow_overlay_pause_hotkey(state: State<'_, FlowOverlayState>, paused: bool) {
    state.hotkey_paused.store(paused, Ordering::SeqCst);
}

/// Forces the locator to reset cached text areas and re-scan the current line.
#[tauri::command]
pub fn flow_overlay_rescan(state: State<'_, FlowOverlayState>) {
    state.rescan.store(true, Ordering::SeqCst);
    state.ocr_rescan.store(true, Ordering::SeqCst);
}

/// Updates the extra OCR layer configuration live while Invisible Flow is running.
#[tauri::command]
pub fn flow_overlay_set_ocr(state: State<'_, FlowOverlayState>, ocr: OcrConfigInput) {
    let mut shared = state.shared();
    shared.ocr = OcrConfig::from_input(ocr);
    shared.ocr_version = shared.ocr_version.wrapping_add(1);
}

/// Triggers an immediate OCR engine check and scan (e.g. after installing Windows Japanese OCR).
#[tauri::command]
pub fn flow_overlay_ocr_rescan(state: State<'_, FlowOverlayState>) {
    state.ocr_rescan.store(true, Ordering::SeqCst);
}

/// Toggles the active OCR overlay in Toggle mode from the HUD.
#[tauri::command]
pub fn flow_overlay_ocr_toggle(state: State<'_, FlowOverlayState>) {
    state.ocr_toggle_flip.store(true, Ordering::SeqCst);
}

/// Returns whether native Windows OCR and the Japanese language pack are installed.
#[tauri::command]
pub fn flow_overlay_ocr_status() -> FlowOcrStatus {
    flow_ocr::ocr_status()
}

/// Opens Windows Language settings or launches an elevated PowerShell prompt to
/// install the official Microsoft Japanese OCR pack (`Language.OCR~~~ja-JP~0.0.1.0`).
#[tauri::command]
pub fn flow_overlay_open_ocr_settings(install_elevated: Option<bool>) -> Result<(), String> {
    flow_ocr::open_language_settings(install_elevated.unwrap_or(false))
}

/// Updates global and/or per-window overlay hotkeys live while Invisible Flow is running.
#[tauri::command]
pub fn flow_overlay_set_hotkey(
    state: State<'_, FlowOverlayState>,
    hotkey: Option<String>,
    window_hotkeys: Option<BTreeMap<String, String>>,
) {
    let mut shared = state.shared();
    if let Some(raw) = hotkey {
        if let Some(spec) = HotkeySpec::try_parse(&raw) {
            shared.hotkey = spec;
        }
    }
    if let Some(overrides) = window_hotkeys {
        shared.window_hotkeys = parse_window_hotkeys(Some(overrides));
    }
}

/// Dismisses the in-game HUD and brings Setsuna's main window to the foreground.
#[tauri::command]
pub fn flow_overlay_show_main(app: AppHandle) {
    #[cfg(target_os = "windows")]
    win::set_hud(&app, false, false);
    crate::show_main_from_tray(&app);
}

/// While the lookup is open the overlay takes every click over the game, so the
/// click that closes the lookup does not also turn the page.
#[tauri::command]
pub fn flow_overlay_hold(app: AppHandle, state: State<'_, FlowOverlayState>, hold: bool) {
    if state.hold.swap(hold, Ordering::SeqCst) != hold {
        apply_region(&app);
    }
}

/// The page drew a notice there (window px) or removed it.
#[tauri::command]
pub fn flow_overlay_notice(app: AppHandle, state: State<'_, FlowOverlayState>, area: Option<[i32; 4]>) {
    state.shared().notice = area;
    apply_region(&app);
}

/// The page drew the amber OCR status pill there (window px) or removed it.
#[tauri::command]
pub fn flow_overlay_ocr_badge(app: AppHandle, state: State<'_, FlowOverlayState>, area: Option<[i32; 4]>) {
    state.shared().ocr_badge = area;
    apply_region(&app);
}

/// Passes the wheel or a right click made over the text on to the game.
#[tauri::command]
pub fn flow_overlay_forward(state: State<'_, FlowOverlayState>, x: i32, y: i32, wheel: Option<i32>) {
    #[cfg(target_os = "windows")]
    {
        let game = state.shared().game;
        win::forward(game, x, y, wheel);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = (state, x, y, wheel);
}

/// Turns the overlay off. With a reason ("user", "no_game") the usual Flow
/// window comes back and is told it.
pub fn stop(app: &AppHandle, back: Option<&'static str>) {
    let Some(state) = app.try_state::<FlowOverlayState>() else { return };
    if state.session.swap(0, Ordering::SeqCst) == 0 {
        return;
    }
    let was_hud = state.hud.swap(false, Ordering::SeqCst);
    state.hud_clearing.store(false, Ordering::SeqCst);
    state.hold.store(false, Ordering::SeqCst);
    state.hotkey_paused.store(false, Ordering::SeqCst);
    state.rescan.store(false, Ordering::SeqCst);
    state.ocr_rescan.store(false, Ordering::SeqCst);
    state.ocr_toggle_flip.store(false, Ordering::SeqCst);
    *state.shared() = Shared::default();
    super::hide_flow_lookup(app);
    #[cfg(target_os = "windows")]
    win::set_focusable(app, false);
    if let Some(window) = app.get_webview_window(LABEL) {
        super::hide_flow_window(&window);
    }
    if was_hud {
        emit(app, "flow_overlay_hud", false);
    }
    emit(app, "flow_overlay_active", false);
    if let Some(reason) = back {
        emit(app, "flow_overlay_returned", reason);
        if let Some(window) = app.get_webview_window("jl_mode") {
            super::show_flow_window(&window);
        }
        super::set_flow_visible(app, true);
    }
}

fn emit<T: Serialize + Clone>(app: &AppHandle, event: &str, payload: T) {
    use tauri::Emitter;
    let _ = app.emit(event, payload);
}

fn apply_region(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    win::apply_region(app);
    #[cfg(not(target_os = "windows"))]
    let _ = app;
}

/// Where the text of each game was, by "process@widthxheight".
type Places = std::collections::BTreeMap<String, Vec<[f32; 6]>>;

fn places_file(app: &AppHandle) -> Option<std::path::PathBuf> {
    crate::get_data_path(app, "flow-overlay-places.json").ok()
}

fn read_places(app: &AppHandle) -> Places {
    places_file(app).and_then(|path| std::fs::read(path).ok()).and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
}

fn save_places(app: &AppHandle, key: String, places: &[[f32; 6]]) {
    let mut all = read_places(app);
    all.insert(key, places.to_vec());
    if let (Some(path), Ok(bytes)) = (places_file(app), serde_json::to_vec(&all)) {
        let _ = std::fs::write(path, bytes);
    }
}

#[cfg(target_os = "windows")]
mod win {
    use super::*;
    use std::time::{Duration, Instant};
    use tauri::utils::config::Color;
    use text_locator::{Gray, Located, Locator};
    use winapi::shared::windef::{HWND, POINT, RECT};
    use winapi::um::processthreadsapi::GetCurrentThreadId;
    use winapi::um::wingdi::*;
    use winapi::um::winuser::*;

    /// When to look for a new line, ms after it came: it may fade in or be typed out.
    const TRIES: [u64; 8] = [120, 450, 800, 1300, 2000, 3200, 5000, 8000];
    /// The same when text has been seen in this game before: those places are
    /// looked at every `QUICK` ms, so the whole screen can wait for the text to be drawn.
    const TRIES_KNOWN: [u64; 7] = [350, 700, 1300, 2000, 3200, 5000, 8000];
    const QUICK: u64 = 60;
    /// A line still being typed out is followed this often and this long.
    const TYPING: (u64, u64) = (150, 20_000);
    const CHECK: Duration = Duration::from_millis(400);
    const OCR_CHECK_INTERVAL: Duration = Duration::from_millis(700);
    const HOTKEY_ID: i32 = 1;
    const HOTKEY_OCR_ID: i32 = 2;

    pub fn start(
        app: AppHandle,
        source: OverlaySource,
        hotkey: HotkeySpec,
        window_hotkeys: BTreeMap<String, HotkeySpec>,
        ocr: OcrConfig,
    ) -> Result<(), String> {
        static SESSIONS: AtomicU64 = AtomicU64::new(0);
        let state = app.state::<FlowOverlayState>();
        let window = match app.get_webview_window(LABEL) {
            Some(window) => window,
            None => build(&app)?,
        };
        let session = SESSIONS.fetch_add(1, Ordering::SeqCst) + 1;
        {
            let mut shared = state.shared();
            *shared = Shared::default();
            shared.hotkey = hotkey;
            shared.window_hotkeys = window_hotkeys;
            shared.ocr = ocr;
            shared.ocr_version = 1;
        }
        state.hold.store(false, Ordering::SeqCst);
        state.hud.store(false, Ordering::SeqCst);
        state.hud_clearing.store(false, Ordering::SeqCst);
        state.hotkey_paused.store(false, Ordering::SeqCst);
        state.rescan.store(false, Ordering::SeqCst);
        state.ocr_rescan.store(false, Ordering::SeqCst);
        state.ocr_toggle_flip.store(false, Ordering::SeqCst);
        state.session.store(session, Ordering::SeqCst);
        style_overlay_hwnd(&app);
        set_focusable(&app, false);
        set_capture_excluded(&app, true);
        // Cut to nothing until the text is found.
        apply_region(&app);
        crate::hide_flow_lookup(&app);
        if let Some(flow) = app.get_webview_window("jl_mode") {
            crate::hide_flow_window(&flow);
        }
        crate::set_flow_visible(&app, true);
        emit(&app, "flow_overlay_hud", false);
        emit(&app, "flow_overlay_active", true);
        let _ = window;
        std::thread::spawn(move || Worker::new(app, session, source).run());
        Ok(())
    }

    fn build(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
        tauri::WebviewWindowBuilder::new(app, LABEL, tauri::WebviewUrl::App("flow-overlay.html".into()))
            .title("Setsuna Flow Overlay")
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
            .inner_size(800.0, 600.0)
            .build()
            .map_err(|error| format!("Failed to create the Flow overlay: {error}"))
    }

    fn handle(app: &AppHandle) -> Option<HWND> {
        app.get_webview_window(LABEL)?.hwnd().ok().map(|hwnd| hwnd.0 as HWND)
    }

    pub fn has_game(app: &AppHandle, source: &OverlaySource) -> bool {
        find_game(app, source).is_some()
    }

    #[repr(C)]
    struct DwmMargins {
        cx_left_width: i32,
        cx_right_width: i32,
        cy_top_height: i32,
        cy_bottom_height: i32,
    }

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: HWND,
            dw_attribute: u32,
            pv_attribute: *const std::ffi::c_void,
            cb_attribute: u32,
        ) -> i32;
        fn DwmExtendFrameIntoClientArea(hwnd: HWND, p_mar_inset: *const DwmMargins) -> i32;
    }

    /// Strips all non-client frame/caption/minmax styles, switches `WS_EX_APPWINDOW`
    /// to `WS_EX_TOOLWINDOW`, and extends DWM glass across the full surface so
    /// showing or expanding the overlay never flashes a white Windows 11 titlebar
    /// strip along `y = 0`.
    pub fn style_overlay_hwnd(app: &AppHandle) {
        let Some(hwnd) = handle(app) else { return };
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
            let frame_bits = (WS_CAPTION
                | WS_THICKFRAME
                | WS_BORDER
                | WS_DLGFRAME
                | WS_SYSMENU
                | WS_MINIMIZEBOX
                | WS_MAXIMIZEBOX) as isize;
            let cleaned = (style & !frame_bits) | ((WS_POPUP | WS_CLIPSIBLINGS | WS_CLIPCHILDREN) as isize);

            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let drop_ex = (WS_EX_APPWINDOW
                | WS_EX_DLGMODALFRAME
                | WS_EX_WINDOWEDGE
                | WS_EX_CLIENTEDGE
                | WS_EX_STATICEDGE) as isize;
            let cleaned_ex = (ex & !drop_ex) | (WS_EX_TOOLWINDOW as isize);

            let changed = cleaned != style || cleaned_ex != ex;
            if cleaned != style {
                SetWindowLongPtrW(hwnd, GWL_STYLE, cleaned);
            }
            if cleaned_ex != ex {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, cleaned_ex);
            }
            if changed {
                SetWindowPos(
                    hwnd,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
            let margins = DwmMargins {
                cx_left_width: -1,
                cx_right_width: -1,
                cy_top_height: -1,
                cy_bottom_height: -1,
            };
            DwmExtendFrameIntoClientArea(hwnd, &margins);
            // DWMWA_WINDOW_CORNER_PREFERENCE (33) = DWMWCP_DONOTROUND (1)
            // DWMWA_BORDER_COLOR (34) = DWMWA_COLOR_NONE (0xFFFFFFFE)
            let no_round: u32 = 1;
            let no_border: u32 = 0xFFFF_FFFE;
            DwmSetWindowAttribute(hwnd, 33, &no_round as *const u32 as _, 4);
            DwmSetWindowAttribute(hwnd, 34, &no_border as *const u32 as _, 4);
        }
    }

    /// Excludes `flow_overlay` from Desktop BitBlt captures while in gameplay
    /// mode so `.fo-zone` / `.fo-mark` visuals never corrupt `text-locator` or
    /// Anki screenshots; cleared while the HUD is open so users can screenshot the HUD.
    pub fn set_capture_excluded(app: &AppHandle, excluded: bool) {
        let Some(hwnd) = handle(app) else { return };
        use windows::Win32::Foundation::HWND as WinHwnd;
        use windows::Win32::UI::WindowsAndMessaging::{
            SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_NONE,
        };
        let affinity = if excluded { WDA_EXCLUDEFROMCAPTURE } else { WDA_NONE };
        unsafe {
            let _ = SetWindowDisplayAffinity(WinHwnd(hwnd as *mut _), affinity);
        }
    }

    fn window_title(hwnd: HWND) -> String {
        if hwnd.is_null() {
            return String::new();
        }
        let mut buf = [0u16; 256];
        let len = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) }.max(0) as usize;
        String::from_utf16_lossy(&buf[..len]).trim().to_string()
    }

    /// Toggles `WS_EX_NOACTIVATE` so normal in-game clicks never steal focus,
    /// while the Steam-style HUD can receive real keyboard typing & Esc.
    pub fn set_focusable(app: &AppHandle, focusable: bool) {
        let Some(hwnd) = handle(app) else { return };
        unsafe {
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let next = if focusable {
                ex & !(WS_EX_NOACTIVATE as isize)
            } else {
                ex | (WS_EX_NOACTIVATE as isize)
            };
            if next != ex {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
                SetWindowPos(
                    hwnd,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
        }
    }

    fn focus_hwnd(target: HWND) {
        unsafe {
            if target.is_null() || IsWindow(target) == 0 {
                return;
            }
            let current_fg = GetForegroundWindow();
            let fg_thread = if !current_fg.is_null() {
                GetWindowThreadProcessId(current_fg, std::ptr::null_mut())
            } else {
                0
            };
            let target_thread = GetWindowThreadProcessId(target, std::ptr::null_mut());
            let my_thread = GetCurrentThreadId();
            let attach_fg = fg_thread != 0 && fg_thread != my_thread;
            let attach_target = target_thread != 0 && target_thread != my_thread && target_thread != fg_thread;
            if attach_fg {
                AttachThreadInput(my_thread, fg_thread, 1);
            }
            if attach_target {
                AttachThreadInput(my_thread, target_thread, 1);
            }
            BringWindowToTop(target);
            SetForegroundWindow(target);
            if attach_target {
                AttachThreadInput(my_thread, target_thread, 0);
            }
            if attach_fg {
                AttachThreadInput(my_thread, fg_thread, 0);
            }
        }
    }

    pub fn set_hud(app: &AppHandle, open: bool, focus_game: bool) {
        let Some(state) = app.try_state::<FlowOverlayState>() else { return };
        if state.session.load(Ordering::SeqCst) == 0 {
            return;
        }
        if state.hud.swap(open, Ordering::SeqCst) == open {
            return;
        }
        crate::hide_flow_lookup(app);
        if !open {
            state.hotkey_paused.store(false, Ordering::SeqCst);
        }
        if open {
            state.hud_clearing.store(false, Ordering::SeqCst);
            state.hold.store(false, Ordering::SeqCst);
            set_capture_excluded(app, false);
            apply_region(app);
            set_focusable(app, true);
            if let Some(hwnd) = handle(app) {
                focus_hwnd(hwnd);
            }
            if let Some(window) = app.get_webview_window(LABEL) {
                let _ = window.set_focus();
            }
        } else {
            // Keep the region completely empty until the WebView paints a clean
            // transparent frame so stale HUD pixels never peek through text rows.
            state.hud_clearing.store(true, Ordering::SeqCst);
            set_capture_excluded(app, true);
            set_focusable(app, false);
            apply_region(app);
            if focus_game {
                let game = state.shared().game as HWND;
                focus_hwnd(game);
            }
        }
        emit(app, "flow_overlay_hud", open);
    }

    /// Cuts the window to the areas that take the mouse; it draws only there too.
    pub fn apply_region(app: &AppHandle) {
        let (Some(hwnd), Some(state)) = (handle(app), app.try_state::<FlowOverlayState>()) else { return };
        // When the full overlay window is active (HUD or lookup hold), pass a
        // NULL window region so DWM stays in native DirectComposition transparent
        // mode instead of GDI region clipping at y = 0 (which flashes a white bar
        // along the top edge on Windows 11).
        if state.hud.load(Ordering::SeqCst) || state.hold.load(Ordering::SeqCst) {
            unsafe {
                SetWindowRgn(hwnd, std::ptr::null_mut(), 0);
            }
            return;
        }
        let areas = state.hot_areas();
        unsafe {
            let region = CreateRectRgn(0, 0, 0, 0);
            for [left, top, right, bottom] in areas {
                let part = CreateRectRgn(left, top, right, bottom);
                CombineRgn(region, region, part, RGN_OR);
                DeleteObject(part as _);
            }
            if SetWindowRgn(hwnd, region, 0) == 0 {
                DeleteObject(region as _);
            }
        }
    }

    pub fn forward(game: isize, x: i32, y: i32, wheel: Option<i32>) {
        let game = game as HWND;
        unsafe {
            if game.is_null() || IsWindow(game) == 0 {
                return;
            }
            // Many engines draw in a child window, which is the one to get the message.
            let mut target = game;
            let mut point = POINT { x, y };
            loop {
                let child = ChildWindowFromPointEx(target, point, CWP_SKIPINVISIBLE | CWP_SKIPDISABLED | CWP_SKIPTRANSPARENT);
                if child.is_null() || child == target {
                    break;
                }
                MapWindowPoints(target, child, &mut point, 1);
                target = child;
            }
            let pack = |point: POINT| ((point.y as u16 as u32) << 16 | point.x as u16 as u32) as isize;
            match wheel {
                Some(delta) => {
                    ClientToScreen(target, &mut point);
                    PostMessageW(target, WM_MOUSEWHEEL, ((delta as i16 as u16 as u32) << 16) as usize, pack(point));
                }
                None => {
                    PostMessageW(target, WM_RBUTTONDOWN, MK_RBUTTON, pack(point));
                    PostMessageW(target, WM_RBUTTONUP, 0, pack(point));
                }
            }
        }
    }

    fn owner(hwnd: HWND) -> u32 {
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        pid
    }

    /// The client area on the screen: [left, top, right, bottom].
    fn client_area(hwnd: HWND) -> Option<[i32; 4]> {
        unsafe {
            let mut rect: RECT = std::mem::zeroed();
            let mut origin = POINT { x: 0, y: 0 };
            (GetClientRect(hwnd, &mut rect) != 0 && ClientToScreen(hwnd, &mut origin) != 0 && rect.right >= 200 && rect.bottom >= 150)
                .then_some([origin.x, origin.y, origin.x + rect.right, origin.y + rect.bottom])
        }
    }

    /// The largest visible window of these processes.
    fn largest_window(pids: &[u32]) -> Option<HWND> {
        struct Search<'a> {
            pids: &'a [u32],
            best: Option<(i64, HWND)>,
        }
        unsafe extern "system" fn visit(hwnd: HWND, data: isize) -> i32 {
            let search = &mut *(data as *mut Search);
            if IsWindowVisible(hwnd) != 0 && search.pids.contains(&owner(hwnd)) {
                if let Some([left, top, right, bottom]) = client_area(hwnd) {
                    let size = (right - left) as i64 * (bottom - top) as i64;
                    if search.best.is_none_or(|(best, _)| size > best) {
                        search.best = Some((size, hwnd));
                    }
                }
            }
            1
        }
        let mut search = Search { pids, best: None };
        unsafe { EnumWindows(Some(visit), &mut search as *mut Search as isize) };
        search.best.map(|(_, hwnd)| hwnd)
    }

    fn find_game(app: &AppHandle, source: &OverlaySource) -> Option<HWND> {
        if !source.name.is_empty() || source.pid != 0 {
            if let Some(found) = (source.pid != 0).then(|| largest_window(&[source.pid])).flatten() {
                return Some(found);
            }
            // The game was started again: same name, another process.
            let name = crate::normalize_process_name(&source.name);
            let pids: Vec<u32> = crate::running_process_map()
                .into_iter()
                .filter(|(_, (process, _))| !name.is_empty() && crate::normalize_process_name(process) == name)
                .map(|(pid, _)| pid)
                .collect();
            return largest_window(&pids);
        }
        // Nothing chosen: the window that was in front before Setsuna.
        let recent: Vec<u64> = app.state::<crate::ForegroundHistory>().hwnds.lock().map(|hwnds| hwnds.iter().copied().collect()).unwrap_or_default();
        recent.into_iter().map(|hwnd| hwnd as HWND).find(|hwnd| unsafe {
            let mut class = [0u16; 64];
            let length = GetClassNameW(*hwnd, class.as_mut_ptr(), class.len() as i32).max(0) as usize;
            let class = String::from_utf16_lossy(&class[..length]);
            IsWindowVisible(*hwnd) != 0
                && owner(*hwnd) != std::process::id()
                && !matches!(class.as_str(), "Progman" | "WorkerW" | "Shell_TrayWnd" | "XamlExplorerHostIslandWindow" | "ForegroundStaging" | "CabinetWClass")
                && client_area(*hwnd).is_some()
        })
    }

    /// Copies a part of the screen as raw 32-bit top-down BGRA pixels.
    fn grab_bgra([left, top, right, bottom]: [i32; 4]) -> Option<(usize, usize, Vec<u8>)> {
        let (width, height) = (right - left, bottom - top);
        if width <= 0 || height <= 0 {
            return None;
        }
        unsafe {
            let screen = GetDC(std::ptr::null_mut());
            let dc = CreateCompatibleDC(screen);
            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            info.bmiHeader.biWidth = width;
            info.bmiHeader.biHeight = -height;
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            let mut bits = std::ptr::null_mut();
            let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, std::ptr::null_mut(), 0);
            let mut picture = None;
            if !bitmap.is_null() && !bits.is_null() {
                let old = SelectObject(dc, bitmap as _);
                if BitBlt(dc, 0, 0, width, height, screen, left, top, SRCCOPY) != 0 {
                    GdiFlush();
                    let bytes = std::slice::from_raw_parts(bits as *const u8, width as usize * height as usize * 4);
                    picture = Some((width as usize, height as usize, bytes.to_vec()));
                }
                SelectObject(dc, old);
            }
            if !bitmap.is_null() {
                DeleteObject(bitmap as _);
            }
            DeleteDC(dc);
            ReleaseDC(std::ptr::null_mut(), screen);
            picture
        }
    }

    /// Copies a part of the screen, as brightness.
    fn grab(rect: [i32; 4]) -> Option<Gray> {
        let (width, height, bgra) = grab_bgra(rect)?;
        Some(Gray::from_bgra(width, height, &bgra))
    }

    fn key_down(vk: i32) -> bool {
        unsafe { (GetAsyncKeyState(vk) as u16 & 0x8000) != 0 }
    }

    fn is_hotkey_held(spec: &HotkeySpec) -> bool {
        if !key_down(spec.vk as i32) {
            return false;
        }
        if (spec.mods & 0x0002) != 0 && !key_down(VK_CONTROL) {
            return false;
        }
        if (spec.mods & 0x0001) != 0 && !key_down(VK_MENU) {
            return false;
        }
        if (spec.mods & 0x0004) != 0 && !key_down(VK_SHIFT) {
            return false;
        }
        true
    }

    enum OcrMsg {
        Warmup {
            engine: OcrEnginePref,
        },
        Scan {
            gen: u64,
            engine: OcrEnginePref,
            reload_engine: bool,
            width: usize,
            height: usize,
            offset_x: f32,
            offset_y: f32,
            bgra: Vec<u8>,
            hooked_rows: Vec<[i32; 4]>,
        },
        ShutdownEngine,
    }

    enum OcrDone {
        Warmed {
            result: Result<(), String>,
        },
        Scanned {
            gen: u64,
            has_japanese: bool,
            result: Result<Vec<OcrOverlayLine>, String>,
        },
    }

    struct Worker {
        app: AppHandle,
        session: u64,
        source: OverlaySource,
        locator: Locator,
        /// The hotkey currently registered with Windows (only while game/overlay is in front).
        registered_hotkey: Option<HotkeySpec>,
        /// The Toggle-mode OCR hotkey currently registered with Windows.
        registered_ocr_hotkey: Option<HotkeySpec>,
        /// Last hotkey label we reported to the page.
        active_hotkey_label: String,
        hotkey_ok: bool,
        game: HWND,
        area: [i32; 4],
        /// A game window was found in this session.
        met: bool,
        shown: bool,
        line: String,
        since: Instant,
        tries: usize,
        next: Option<Instant>,
        /// When to search the whole screen; `None` if it has been tried enough.
        whole: Option<Instant>,
        /// The game's process name, window title, and saved places.
        name: String,
        title: String,
        saved: Vec<[f32; 6]>,
        found: Option<Located>,
        /// Match right after the line was found, to compare later checks with.
        presence: f32,
        /// Checks in a row that did not see the line; from two on it is hidden.
        absent: u32,
        /// When we started waiting for WebView2 to paint an empty post-HUD frame while shown.
        clearing_since: Option<Instant>,
        /// Last published hooked overlay status.
        last_status: OverlayStatus,
        /// Background OCR channel & state.
        ocr_tx: std::sync::mpsc::SyncSender<OcrMsg>,
        ocr_rx: std::sync::mpsc::Receiver<OcrDone>,
        ocr_config: OcrConfig,
        ocr_version: u64,
        ocr_toggled: bool,
        ocr_held: bool,
        ocr_hold_keep_for_lookup: bool,
        ocr_gen: u64,
        ocr_worker_busy: bool,
        ocr_loading: bool,
        ocr_scanning: bool,
        ocr_need_warmup: bool,
        ocr_force: bool,
        ocr_reload: bool,
        ocr_last_check: Option<Instant>,
        ocr_last_fp: Vec<u8>,
        ocr_raw_lines: Vec<OcrOverlayLine>,
        ocr_warning: String,
    }

    impl Worker {
        pub fn new(app: AppHandle, session: u64, source: OverlaySource) -> Self {
            let (initial_label, ocr_config, ocr_version) = {
                let state = app.state::<FlowOverlayState>();
                let shared = state.shared();
                (shared.hotkey.label().to_string(), shared.ocr.clone(), shared.ocr_version)
            };
            let (ocr_tx, job_rx) = std::sync::mpsc::sync_channel::<OcrMsg>(4);
            let (done_tx, ocr_rx) = std::sync::mpsc::channel::<OcrDone>();
            let _ = std::thread::Builder::new()
                .name("flow-overlay-ocr".into())
                .spawn(move || {
                    let mut engine: Option<flow_ocr::FlowOcrSession> = None;
                    while let Ok(msg) = job_rx.recv() {
                        match msg {
                            OcrMsg::ShutdownEngine => {
                                if let Some(session) = &mut engine {
                                    session.shutdown_mokuro();
                                }
                            }
                            OcrMsg::Warmup { engine: pref } => {
                                let session = engine.get_or_insert_with(flow_ocr::FlowOcrSession::new);
                                let result = session.warmup(pref);
                                if done_tx.send(OcrDone::Warmed { result }).is_err() {
                                    break;
                                }
                            }
                            OcrMsg::Scan {
                                gen,
                                engine: pref,
                                reload_engine,
                                width,
                                height,
                                offset_x,
                                offset_y,
                                bgra,
                                hooked_rows,
                            } => {
                                let session = engine.get_or_insert_with(flow_ocr::FlowOcrSession::new);
                                if reload_engine {
                                    session.reload();
                                }
                                let (has_japanese, result) = session.recognize_bgra(
                                    pref,
                                    width,
                                    height,
                                    &bgra,
                                    offset_x,
                                    offset_y,
                                    &hooked_rows,
                                );
                                if done_tx.send(OcrDone::Scanned { gen, has_japanese, result }).is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            let initial_force = ocr_config.enabled && ocr_config.mode == OcrMode::Always;
            let mut initial_busy = false;
            let mut initial_loading = false;
            if ocr_config.enabled && ocr_tx.try_send(OcrMsg::Warmup { engine: ocr_config.engine }).is_ok() {
                initial_busy = true;
                initial_loading = true;
            }
            Self {
                app, session, source,
                locator: Locator::new(),
                registered_hotkey: None,
                registered_ocr_hotkey: None,
                active_hotkey_label: initial_label,
                hotkey_ok: false,
                game: std::ptr::null_mut(),
                area: [0; 4],
                met: false,
                shown: false,
                line: String::new(),
                since: Instant::now(),
                tries: 0,
                next: None,
                whole: None,
                name: String::new(),
                title: String::new(),
                saved: Vec::new(),
                found: None,
                presence: 0.0,
                absent: 0,
                clearing_since: None,
                last_status: OverlayStatus::Off,
                ocr_tx,
                ocr_rx,
                ocr_config,
                ocr_version,
                ocr_toggled: false,
                ocr_held: false,
                ocr_hold_keep_for_lookup: false,
                ocr_gen: 0,
                ocr_worker_busy: initial_busy,
                ocr_loading: initial_loading,
                ocr_scanning: false,
                ocr_need_warmup: false,
                ocr_force: initial_force,
                ocr_reload: false,
                ocr_last_check: None,
                ocr_last_fp: Vec::new(),
                ocr_raw_lines: Vec::new(),
                ocr_warning: String::new(),
            }
        }

        fn running(&self) -> bool {
            self.app.state::<FlowOverlayState>().session.load(Ordering::SeqCst) == self.session
        }

        fn desired_hotkey(&self) -> HotkeySpec {
            let state = self.app.state::<FlowOverlayState>();
            let shared = state.shared();
            let key = normalize_window_key(&self.name);
            if !key.is_empty() {
                if let Some(override_spec) = shared.window_hotkeys.get(&key) {
                    return override_spec.clone();
                }
            }
            shared.hotkey.clone()
        }

        /// Registers the toggle hotkey ONLY while the game or our HUD is in front
        /// (and not paused for keybind recording), so combinations like Shift+Tab
        /// never interfere with browsers/Discord/editors.
        fn sync_hotkey(&mut self, active: bool) {
            let state = self.app.state::<FlowOverlayState>();
            let paused = state.hotkey_paused.load(Ordering::SeqCst);
            let hud_open = state.hud.load(Ordering::SeqCst);
            if !active || paused {
                if self.registered_hotkey.take().is_some() {
                    unsafe { UnregisterHotKey(std::ptr::null_mut(), HOTKEY_ID) };
                }
                if self.registered_ocr_hotkey.take().is_some() {
                    unsafe { UnregisterHotKey(std::ptr::null_mut(), HOTKEY_OCR_ID) };
                }
                return;
            }
            let desired = self.desired_hotkey();
            if self.registered_hotkey.as_ref() != Some(&desired) {
                if self.registered_hotkey.take().is_some() {
                    unsafe { UnregisterHotKey(std::ptr::null_mut(), HOTKEY_ID) };
                }
                let try_register = |spec: &HotkeySpec| -> bool {
                    let mods = spec.mods | (MOD_NOREPEAT as u32);
                    unsafe { RegisterHotKey(std::ptr::null_mut(), HOTKEY_ID, mods, spec.vk) != 0 }
                };
                let prev_label = self.active_hotkey_label.clone();
                let prev_ok = self.hotkey_ok;
                let fallback = HotkeySpec::f8();
                if try_register(&desired) {
                    self.active_hotkey_label = desired.label.clone();
                    self.registered_hotkey = Some(desired);
                    self.hotkey_ok = true;
                } else if desired != fallback && try_register(&fallback) {
                    self.active_hotkey_label = fallback.label.clone();
                    self.registered_hotkey = Some(fallback);
                    self.hotkey_ok = true;
                } else {
                    self.active_hotkey_label = desired.label.clone();
                    self.hotkey_ok = false;
                }
                if prev_label != self.active_hotkey_label || prev_ok != self.hotkey_ok {
                    let status = self.app.state::<FlowOverlayState>().shared().view.status;
                    if status != OverlayStatus::Off {
                        self.publish(status);
                    }
                }
            }

            // Secondary hotkey for Extra OCR Toggle mode (only while HUD is closed & distinct from HUD hotkey).
            let want_ocr_hotkey = (!hud_open
                && self.ocr_config.enabled
                && self.ocr_config.mode == OcrMode::Toggle
                && self.registered_hotkey.as_ref() != Some(&self.ocr_config.hotkey))
            .then(|| self.ocr_config.hotkey.clone());
            if self.registered_ocr_hotkey != want_ocr_hotkey {
                if self.registered_ocr_hotkey.take().is_some() {
                    unsafe { UnregisterHotKey(std::ptr::null_mut(), HOTKEY_OCR_ID) };
                }
                if let Some(spec) = want_ocr_hotkey {
                    let mods = spec.mods | (MOD_NOREPEAT as u32);
                    if unsafe { RegisterHotKey(std::ptr::null_mut(), HOTKEY_OCR_ID, mods, spec.vk) != 0 } {
                        self.registered_ocr_hotkey = Some(spec);
                    }
                }
            }
        }

        fn ocr_is_active(&self) -> bool {
            if !self.ocr_config.enabled {
                return false;
            }
            match self.ocr_config.mode {
                OcrMode::Always => true,
                OcrMode::Toggle => self.ocr_toggled,
                OcrMode::Hold => self.ocr_held || self.ocr_hold_keep_for_lookup,
            }
        }

        fn clear_ocr_results(&mut self) {
            self.ocr_gen = self.ocr_gen.wrapping_add(1);
            self.ocr_scanning = false;
            self.ocr_raw_lines.clear();
            self.ocr_last_fp.clear();
        }

        fn publish_current(&mut self) {
            let status = if self.last_status != OverlayStatus::Off {
                self.last_status
            } else if self.line.is_empty() {
                OverlayStatus::Waiting
            } else {
                OverlayStatus::Searching
            };
            self.publish(status);
        }

        /// Shows the state to the page and cuts the window accordingly.
        fn publish(&mut self, status: OverlayStatus) {
            self.last_status = status;
            let chars: Vec<[f32; 5]> = match &self.found {
                Some(found) if status == OverlayStatus::Placed => found
                    .chars
                    .iter()
                    .enumerate()
                    .filter_map(|(index, rect)| rect.map(|rect| [index as f32, rect.x, rect.y, rect.width, rect.height]))
                    .collect(),
                _ => Vec::new(),
            };
            let ocr_active = self.ocr_is_active();
            let hooked_rows = if status == OverlayStatus::Placed { rows(&chars) } else { Vec::new() };
            let ocr_lines = if ocr_active {
                flow_ocr::filter_overlapping_lines(self.ocr_raw_lines.clone(), &hooked_rows)
            } else {
                Vec::new()
            };
            let view = OverlayView {
                status,
                text: self.line.clone(),
                chars,
                hotkey: self.hotkey_ok,
                hotkey_label: self.active_hotkey_label.clone(),
                game_name: self.name.clone(),
                game_title: self.title.clone(),
                ocr_lines,
                ocr_active,
                ocr_loading: self.ocr_config.enabled && self.ocr_loading,
                ocr_scanning: ocr_active && self.ocr_scanning,
                ocr_warning: if self.ocr_config.enabled { self.ocr_warning.clone() } else { String::new() },
            };
            {
                let state = self.app.state::<FlowOverlayState>();
                let mut shared = state.shared();
                if !self.running()
                    || (shared.view.status == view.status
                        && shared.view.text == view.text
                        && shared.view.chars == view.chars
                        && shared.view.hotkey == view.hotkey
                        && shared.view.hotkey_label == view.hotkey_label
                        && shared.view.game_name == view.game_name
                        && shared.view.game_title == view.game_title
                        && shared.view.ocr_lines == view.ocr_lines
                        && shared.view.ocr_active == view.ocr_active
                        && shared.view.ocr_loading == view.ocr_loading
                        && shared.view.ocr_scanning == view.ocr_scanning
                        && shared.view.ocr_warning == view.ocr_warning)
                {
                    return;
                }
                shared.view = view.clone();
            }
            apply_region(&self.app);
            emit(&self.app, "flow_overlay_view", view);
        }

        fn show(&mut self, show: bool) {
            if self.shown == show {
                return;
            }
            self.shown = show;
            let Some(window) = self.app.get_webview_window(LABEL) else { return };
            if show {
                let state = self.app.state::<FlowOverlayState>();
                let hud = state.hud.load(Ordering::SeqCst);
                let clearing = state.hud_clearing.load(Ordering::SeqCst);
                self.clearing_since = clearing.then(Instant::now);
                apply_region(&self.app);
                crate::show_flow_window(&window);
                // Re-sync HUD state once WebView2 is visible again so a hidden
                // Alt-Tab close always triggers a clean transparent repaint.
                emit(&self.app, "flow_overlay_hud", hud);
            } else {
                self.clearing_since = None;
                set_hud(&self.app, false, false);
                crate::hide_flow_lookup(&self.app);
                crate::hide_flow_window(&window);
            }
        }

        /// When the whole screen is searched for the n-th time.
        fn whole_at(&self, tries: usize) -> Option<Instant> {
            let tries_at: &[u64] = if self.saved.is_empty() { &TRIES } else { &TRIES_KNOWN };
            tries_at.get(tries).map(|delay| self.since + Duration::from_millis(*delay))
        }

        fn places_key(&self) -> String {
            format!("{}@{}x{}", self.name, self.area[2] - self.area[0], self.area[3] - self.area[1])
        }

        /// Starts with the places where this game had text the last time.
        fn recall(&mut self) {
            self.locator.reset();
            self.saved = super::read_places(&self.app).remove(&self.places_key()).unwrap_or_default();
            self.locator.remember(&self.saved);
        }

        fn keep_places(&mut self) {
            let places = self.locator.places();
            let same = |a: &[f32; 6], b: &[f32; 6]| (a[1] - b[1]).abs() < b[2] * 0.3 && (a[2] / b[2] - 1.0).abs() < 0.05 && a[5] == b[5];
            let news = places.iter().any(|place| !self.saved.iter().any(|saved| same(place, saved)));
            if news {
                self.saved = places;
                super::save_places(&self.app, self.places_key(), &self.saved);
            }
        }

        fn search_again(&mut self) {
            self.found = None;
            self.absent = 0;
            self.tries = 0;
            self.since = Instant::now();
            self.whole = self.whole_at(0);
            self.next = (!self.line.is_empty()).then(|| if self.saved.is_empty() { self.since + Duration::from_millis(TRIES[0]) } else { self.since });
        }

        pub fn run(mut self) {
            let mut looked: Option<Instant> = None;
            while self.running() {
                self.poll_hotkeys();
                let pause = self.tick(&mut looked);
                std::thread::sleep(Duration::from_millis(pause));
            }
            self.sync_hotkey(false);
        }

        fn poll_hotkeys(&mut self) {
            unsafe {
                let mut message: MSG = std::mem::zeroed();
                while PeekMessageW(&mut message, std::ptr::null_mut(), WM_HOTKEY, WM_HOTKEY, PM_REMOVE) != 0 {
                    match message.wParam as i32 {
                        HOTKEY_ID => {
                            let hud_open = self.app.state::<FlowOverlayState>().hud.load(Ordering::SeqCst);
                            set_hud(&self.app, !hud_open, true);
                        }
                        HOTKEY_OCR_ID => {
                            let hud_open = self.app.state::<FlowOverlayState>().hud.load(Ordering::SeqCst);
                            if !hud_open && self.ocr_config.enabled && self.ocr_config.mode == OcrMode::Toggle {
                                self.toggle_ocr_now();
                            }
                        }
                        _ => {}
                    }
                }
            }
        }

        fn toggle_ocr_now(&mut self) {
            self.ocr_toggled = !self.ocr_toggled;
            if self.ocr_toggled {
                self.ocr_force = true;
                self.ocr_last_fp.clear();
                self.publish_current();
            } else {
                self.clear_ocr_results();
                self.publish_current();
            }
        }

        fn sync_ocr_config(&mut self) {
            let (next_version, next_config) = {
                let state = self.app.state::<FlowOverlayState>();
                let shared = state.shared();
                if shared.ocr_version == self.ocr_version {
                    return;
                }
                (shared.ocr_version, shared.ocr.clone())
            };
            let prev = self.ocr_config.clone();
            self.ocr_version = next_version;
            self.ocr_config = next_config;

            if !self.ocr_config.enabled {
                self.ocr_toggled = false;
                self.ocr_held = false;
                self.ocr_hold_keep_for_lookup = false;
                self.ocr_loading = false;
                self.ocr_need_warmup = false;
                self.ocr_warning.clear();
                self.clear_ocr_results();
                let _ = self.ocr_tx.try_send(OcrMsg::ShutdownEngine);
                self.publish_current();
                return;
            }

            if prev.mode != self.ocr_config.mode {
                if self.ocr_config.mode != OcrMode::Toggle {
                    self.ocr_toggled = false;
                }
                if self.ocr_config.mode != OcrMode::Hold {
                    self.ocr_held = false;
                    self.ocr_hold_keep_for_lookup = false;
                }
                self.clear_ocr_results();
            }

            let scope_changed = prev.scope != self.ocr_config.scope
                || prev.engine != self.ocr_config.engine
                || prev.region != self.ocr_config.region
                || prev.regions_by_game != self.ocr_config.regions_by_game
                || !prev.enabled;
            if scope_changed {
                self.clear_ocr_results();
            }

            // Pre-warm the GPU OCR engine as soon as OCR is enabled or engine changes,
            // even while the HUD is still open!
            if !prev.enabled || prev.engine != self.ocr_config.engine {
                self.ocr_warning.clear();
                self.ocr_need_warmup = true;
            }

            if self.ocr_is_active() {
                self.ocr_force = true;
            }
            self.publish_current();
        }

        fn ocr_crop_rect(&self) -> ([i32; 4], f32, f32) {
            if self.ocr_config.scope == OcrScope::Region {
                if let Some([rx, ry, rw, rh]) = self.ocr_config.effective_region(&self.name) {
                    let full_w = (self.area[2] - self.area[0]).max(1) as f32;
                    let full_h = (self.area[3] - self.area[1]).max(1) as f32;
                    let ox = (rx * full_w).round() as i32;
                    let oy = (ry * full_h).round() as i32;
                    let ow = (rw * full_w).round().max(16.0) as i32;
                    let oh = (rh * full_h).round().max(16.0) as i32;
                    let left = (self.area[0] + ox).clamp(self.area[0], self.area[2].saturating_sub(1));
                    let top = (self.area[1] + oy).clamp(self.area[1], self.area[3].saturating_sub(1));
                    let right = (left + ow).min(self.area[2]);
                    let bottom = (top + oh).min(self.area[3]);
                    if right - left >= 12 && bottom - top >= 12 {
                        return ([left, top, right, bottom], (left - self.area[0]) as f32, (top - self.area[1]) as f32);
                    }
                }
            }
            (self.area, 0.0, 0.0)
        }

        fn drain_ocr_and_warmup(&mut self) {
            // Drain any finished OCR job or warmup first — ALWAYS release `ocr_worker_busy`.
            while let Ok(done) = self.ocr_rx.try_recv() {
                self.ocr_worker_busy = false;
                match done {
                    OcrDone::Warmed { result } => {
                        self.ocr_loading = false;
                        if let Err(err) = result {
                            self.ocr_warning = err;
                        } else if self.ocr_is_active() {
                            self.ocr_force = true;
                        }
                        self.publish_current();
                    }
                    OcrDone::Scanned { gen, has_japanese, result } => {
                        self.ocr_loading = false;
                        self.ocr_scanning = false;
                        if gen == self.ocr_gen && self.ocr_is_active() {
                            match result {
                                Ok(lines) => {
                                    self.ocr_raw_lines = lines;
                                    self.ocr_warning = if has_japanese { String::new() } else { "no_japanese".into() };
                                }
                                Err(err) => {
                                    self.ocr_raw_lines.clear();
                                    self.ocr_warning = if err == "no_ocr_engine" { "no_engine".into() } else { err };
                                }
                            }
                            self.publish_current();
                        } else if self.ocr_is_active() {
                            // A newer config/region/toggle arrived while that scan was in flight:
                            // kick off a fresh scan on this tick.
                            self.ocr_force = true;
                        }
                    }
                }
            }

            // Run queued engine warmup immediately even while HUD or Settings is open!
            if self.ocr_config.enabled && self.ocr_need_warmup && !self.ocr_worker_busy {
                if self.ocr_tx.try_send(OcrMsg::Warmup { engine: self.ocr_config.engine }).is_ok() {
                    self.ocr_need_warmup = false;
                    self.ocr_worker_busy = true;
                    self.ocr_loading = true;
                    self.publish_current();
                }
            }
        }

        fn tick_ocr(&mut self, hud_open: bool, lookup: bool) {
            self.drain_ocr_and_warmup();

            let (toggle_flip, do_rescan, paused) = {
                let state = self.app.state::<FlowOverlayState>();
                (
                    state.ocr_toggle_flip.swap(false, Ordering::SeqCst),
                    state.ocr_rescan.swap(false, Ordering::SeqCst),
                    state.hotkey_paused.load(Ordering::SeqCst),
                )
            };
            if toggle_flip && self.ocr_config.enabled && self.ocr_config.mode == OcrMode::Toggle {
                self.toggle_ocr_now();
            }
            if do_rescan && self.ocr_config.enabled {
                self.ocr_reload = true;
                self.ocr_last_fp.clear();
                self.ocr_warning.clear();
                // Clicking "Scan now" in Toggle mode turns the OCR layer ON automatically.
                if self.ocr_config.mode == OcrMode::Toggle && !self.ocr_toggled {
                    self.ocr_toggled = true;
                }
                if self.ocr_is_active() {
                    self.ocr_force = true;
                    self.publish_current();
                }
            }

            // Hold ("when pressed") mode handling.
            if self.ocr_config.enabled && self.ocr_config.mode == OcrMode::Hold {
                let held = !hud_open && !paused && is_hotkey_held(&self.ocr_config.hotkey);
                if held {
                    self.ocr_hold_keep_for_lookup = false;
                    if !self.ocr_held {
                        self.ocr_held = true;
                        self.ocr_force = true;
                        self.ocr_last_fp.clear();
                        self.publish_current();
                    }
                } else if self.ocr_held {
                    self.ocr_held = false;
                    if lookup {
                        // Keep OCR overlay alive until the user dismisses the open dictionary popup.
                        self.ocr_hold_keep_for_lookup = true;
                    } else {
                        self.clear_ocr_results();
                        self.publish_current();
                    }
                } else if self.ocr_hold_keep_for_lookup && !lookup {
                    self.ocr_hold_keep_for_lookup = false;
                    self.clear_ocr_results();
                    self.publish_current();
                }
            }

            if !self.ocr_is_active() || hud_open || lookup || self.ocr_worker_busy {
                return;
            }
            let due = self.ocr_force
                || self.ocr_last_check.is_none_or(|t| t.elapsed() >= OCR_CHECK_INTERVAL);
            if !due {
                return;
            }
            self.ocr_last_check = Some(Instant::now());

            let (crop, offset_x, offset_y) = self.ocr_crop_rect();
            let Some((width, height, bgra)) = grab_bgra(crop) else {
                return;
            };
            let fp = flow_ocr::frame_fingerprint(width, height, &bgra);
            if !self.ocr_force && !flow_ocr::frame_changed(&self.ocr_last_fp, &fp) {
                return;
            }

            self.ocr_last_fp = fp;
            self.ocr_force = false;
            let reload_engine = std::mem::take(&mut self.ocr_reload);
            self.ocr_gen = self.ocr_gen.wrapping_add(1);
            let hooked_rows = if self.last_status == OverlayStatus::Placed {
                self.found
                    .as_ref()
                    .map(|f| {
                        let chars: Vec<[f32; 5]> = f
                            .chars
                            .iter()
                            .enumerate()
                            .filter_map(|(i, r)| r.map(|r| [i as f32, r.x, r.y, r.width, r.height]))
                            .collect();
                        rows(&chars)
                    })
                    .unwrap_or_default()
            } else {
                Vec::new()
            };
            let job = OcrMsg::Scan {
                gen: self.ocr_gen,
                engine: self.ocr_config.engine,
                reload_engine,
                width,
                height,
                offset_x,
                offset_y,
                bgra,
                hooked_rows,
            };
            if self.ocr_tx.try_send(job).is_ok() {
                self.ocr_worker_busy = true;
                self.ocr_scanning = true;
                self.publish_current();
            }
        }

        /// One step; returns how long to sleep, ms.
        fn tick(&mut self, looked: &mut Option<Instant>) -> u64 {
            if self.game.is_null() || unsafe { IsWindow(self.game) == 0 || IsWindowVisible(self.game) == 0 } {
                self.sync_hotkey(false);
                self.show(false);
                self.game = std::ptr::null_mut();
                if looked.is_none_or(|at| at.elapsed() > Duration::from_millis(1500)) {
                    *looked = Some(Instant::now());
                    self.game = find_game(&self.app, &self.source).unwrap_or(std::ptr::null_mut());
                    self.area = [0; 4];
                    let pid = owner(self.game);
                    self.name = crate::running_process_map().remove(&pid).map(|(name, _)| crate::normalize_process_name(&name)).unwrap_or_default();
                    self.title = window_title(self.game);
                }
                if self.game.is_null() {
                    self.publish(OverlayStatus::NoGame);
                    // Never found one: the user would be left with nothing on screen.
                    if !self.met && self.since.elapsed() > Duration::from_secs(4) {
                        stop(&self.app, Some("no_game"));
                    }
                    return 200;
                }
                self.met = true;
            }
            self.sync_ocr_config();
            self.drain_ocr_and_warmup();
            // Only over the game itself (or our own open HUD): never over other apps.
            let front = unsafe { GetForegroundWindow() };
            let overlay_hwnd = handle(&self.app).unwrap_or(std::ptr::null_mut());
            let hud_open = self.app.state::<FlowOverlayState>().hud.load(Ordering::SeqCst);
            let in_front = front == self.game
                || (!front.is_null() && owner(front) == owner(self.game))
                || (hud_open && !overlay_hwnd.is_null() && front == overlay_hwnd);
            let area = client_area(self.game).filter(|_| in_front && unsafe { IsIconic(self.game) } == 0);
            let Some(area) = area else {
                if self.ocr_held || self.ocr_hold_keep_for_lookup {
                    self.ocr_held = false;
                    self.ocr_hold_keep_for_lookup = false;
                    self.clear_ocr_results();
                }
                self.sync_hotkey(false);
                self.show(false);
                return 120;
            };
            self.sync_hotkey(true);
            if area != self.area {
                self.place(area);
            }
            self.show(true);

            // Safety valve: if the page didn't ack hud_clearing after showing (e.g. reload),
            // restore clickable text rows after a brief grace window.
            let state = self.app.state::<FlowOverlayState>();
            if state.hud_clearing.load(Ordering::SeqCst) {
                let started = *self.clearing_since.get_or_insert_with(Instant::now);
                if started.elapsed() > Duration::from_millis(450) {
                    state.hud_clearing.store(false, Ordering::SeqCst);
                    self.clearing_since = None;
                    apply_region(&self.app);
                }
            } else {
                self.clearing_since = None;
            }

            let line = self.app.state::<crate::JlModeState>().last_line.lock().unwrap_or_else(|error| error.into_inner()).clone();
            if line != self.line {
                self.line = line;
                self.search_again();
                self.publish(if self.line.is_empty() { OverlayStatus::Waiting } else { OverlayStatus::Searching });
            }
            if self.line.is_empty() {
                self.publish(OverlayStatus::Waiting);
            }

            if self.app.state::<FlowOverlayState>().rescan.swap(false, Ordering::SeqCst) {
                self.locator.reset();
                self.saved.clear();
                self.search_again();
                if !self.line.is_empty() {
                    self.publish(OverlayStatus::Searching);
                }
            }

            // While the HUD or lookup covers the game, pause screen grabs.
            let lookup = self.app.state::<crate::JlLookupState>().shown.load(Ordering::SeqCst);
            if !hud_open && !lookup && self.next.is_some_and(|next| Instant::now() >= next) {
                if self.found.as_ref().is_some_and(|found| found.complete || self.since.elapsed() > Duration::from_millis(TYPING.1)) {
                    self.check();
                } else {
                    self.search();
                }
            }
            self.tick_ocr(hud_open, lookup);
            50
        }

        fn place(&mut self, area: [i32; 4]) {
            let resized = area[2] - area[0] != self.area[2] - self.area[0] || area[3] - area[1] != self.area[3] - self.area[1];
            self.area = area;
            {
                let state = self.app.state::<FlowOverlayState>();
                let mut shared = state.shared();
                shared.game = self.game as isize;
                shared.area = area;
            }
            if let Some(hwnd) = handle(&self.app) {
                style_overlay_hwnd(&self.app);
                unsafe {
                    SetWindowPos(hwnd, HWND_TOPMOST, area[0], area[1], area[2] - area[0], area[3] - area[1], SWP_NOACTIVATE);
                }
            }
            if resized {
                self.recall();
                self.search_again();
                if self.ocr_is_active() {
                    self.clear_ocr_results();
                    self.ocr_force = true;
                }
                if !self.line.is_empty() {
                    self.publish(OverlayStatus::Searching);
                }
            }
        }

        fn search(&mut self) {
            let started = Instant::now();
            // An unfinished line is followed where it is, unless it takes too long
            // or the head of the text (an entire upper paragraph) was skipped by a
            // stale cached place below.
            let head_missing = self.found.as_ref().is_some_and(|f| {
                f.chars.len() >= 16 && f.chars.iter().take(16).all(|c| c.is_none())
            });
            let patient = self.found.is_some() && !head_missing && self.since.elapsed() < Duration::from_millis(1500);
            let everywhere = !patient && self.whole.is_some_and(|at| started >= at);
            let known = !self.locator.places().is_empty();
            let found = (everywhere || known).then(|| grab(self.area)).flatten().and_then(|picture| {
                let found = if everywhere { self.locator.locate(&picture, &self.line) } else { self.locator.locate_known(&picture, &self.line) }?;
                self.presence = self.locator.presence(&picture, 0.0, 0.0, &self.line, &found);
                Some(found)
            });
            let now = Instant::now();
            if everywhere {
                self.tries += 1;
                // Long searches must not follow each other without a break.
                self.whole = self.whole_at(self.tries).map(|at| at.max(now + Duration::from_millis(100) + (now - started)));
            }
            if let Some(found) = found {
                self.next = Some(now + if found.complete { CHECK } else { Duration::from_millis(TYPING.0) });
                self.absent = 0;
                if found.complete {
                    self.keep_places();
                }
                self.found = Some(found);
                self.publish(OverlayStatus::Placed);
                return;
            }
            if self.found.is_some() {
                self.next = Some(now + Duration::from_millis(TYPING.0));
                return;
            }
            if self.whole.is_none() {
                self.next = None;
                self.publish(OverlayStatus::Missed);
                return;
            }
            let quick = now + Duration::from_millis(QUICK);
            self.next = Some(if known { quick } else { self.whole.unwrap_or(quick) });
        }

        /// The game may hide the text box or open a menu over it: then the
        /// clicks there belong to the game.
        fn check(&mut self) {
            self.next = Some(Instant::now() + CHECK);
            let Some(bounds) = self.found.as_ref().and_then(Located::bounds) else { return };
            let [left, top, right, bottom] = self.area;
            let (x, y) = ((bounds.x - 8.0).max(0.0) as i32, (bounds.y - 8.0).max(0.0) as i32);
            let part = [
                left + x,
                top + y,
                (left + (bounds.x + bounds.width) as i32 + 8).min(right),
                (top + (bounds.y + bounds.height) as i32 + 8).min(bottom),
            ];
            let (Some(picture), Some(found)) = (grab(part), &self.found) else { return };
            let presence = self.locator.presence(&picture, x as f32, y as f32, &self.line, found);
            if presence >= self.presence * 0.6 {
                self.absent = 0;
                self.publish(OverlayStatus::Placed);
            } else {
                self.absent += 1;
                if self.absent >= 2 {
                    self.publish(OverlayStatus::Searching);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_rows_are_the_only_areas_that_take_clicks() {
        let state = FlowOverlayState::default();
        state.session.store(1, Ordering::SeqCst);
        {
            let mut shared = state.shared();
            shared.area = [100, 200, 1380, 920];
            shared.view.chars = vec![[0.0, 50.0, 500.0, 30.0, 30.0], [1.0, 80.0, 500.0, 30.0, 30.0], [2.0, 50.0, 546.0, 30.0, 30.0]];
        }
        assert_eq!(state.hot_areas(), vec![[50, 496, 110, 534], [50, 542, 80, 580]]);
        state.shared().view.ocr_lines = vec![OcrOverlayLine {
            text: "メニュー".into(),
            chars: vec![[0.0, 20.0, 20.0, 24.0, 24.0], [1.0, 44.0, 20.0, 24.0, 24.0]],
        }];
        assert_eq!(state.hot_areas()[2], [20, 17, 68, 47]);
        state.shared().notice = Some([600, 10, 80, 30]);
        assert_eq!(state.hot_areas()[3], [600, 10, 680, 40]);
        state.hold.store(true, Ordering::SeqCst);
        assert_eq!(state.hot_areas(), vec![[0, 0, 1280, 720]]);
        state.hold.store(false, Ordering::SeqCst);
        state.hud.store(true, Ordering::SeqCst);
        assert_eq!(state.hot_areas(), vec![[0, 0, 1280, 720]]);
        state.hud.store(false, Ordering::SeqCst);
        state.hud_clearing.store(true, Ordering::SeqCst);
        assert!(state.hot_areas().is_empty());
    }

    #[test]
    fn hotkey_parsing_supports_custom_combos_and_rejects_unsafe_bare_keys() {
        assert_eq!(HotkeySpec::parse("Shift+Tab"), HotkeySpec::shift_tab());
        assert_eq!(HotkeySpec::parse("f8"), HotkeySpec::f8());
        assert_eq!(HotkeySpec::try_parse("Ctrl+Shift+o").unwrap().label, "Ctrl+Shift+O");
        assert_eq!(HotkeySpec::try_parse("alt+~").unwrap().label, "Alt+~");
        assert_eq!(HotkeySpec::try_parse("Insert").unwrap().label, "Insert");
        assert!(HotkeySpec::try_parse("a").is_none());
        assert!(HotkeySpec::try_parse("Tab").is_none());
        assert!(HotkeySpec::try_parse("Space").is_none());
        assert_eq!(HotkeySpec::parse("unknown"), HotkeySpec::shift_tab());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn clicks_are_told_apart_in_screen_coordinates() {
        let state = FlowOverlayState::default();
        state.shared().area = [100, 200, 1380, 920];
        state.shared().view.chars = vec![[0.0, 50.0, 500.0, 30.0, 30.0]];
        assert!(!state.takes(160, 710), "off");
        state.session.store(1, Ordering::SeqCst);
        assert!(state.takes(160, 710));
        assert!(!state.takes(60, 510));
        assert!(!state.takes(400, 710));
    }
}
