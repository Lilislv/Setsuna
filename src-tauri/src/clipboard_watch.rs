//! Event-driven clipboard capture (Windows). A message-only window registered
//! with `AddClipboardFormatListener` emits `setsuna://clipboard-changed` on
//! every `WM_CLIPBOARDUPDATE`, so the frontend reads the clipboard only when it
//! changed instead of opening it twice a second (which kept laptops awake).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use tauri::{AppHandle, Emitter};
use winapi::shared::minwindef::{LPARAM, LRESULT, UINT, WPARAM};
use winapi::shared::windef::HWND;
use winapi::um::libloaderapi::GetModuleHandleW;
use winapi::um::winuser::{
    AddClipboardFormatListener, CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW,
    RegisterClassExW, TranslateMessage, HWND_MESSAGE, MSG, WM_CLIPBOARDUPDATE, WNDCLASSEXW,
};

static STARTED: AtomicBool = AtomicBool::new(false);
static READY: AtomicBool = AtomicBool::new(false);
static APP: OnceLock<AppHandle> = OnceLock::new();

unsafe extern "system" fn window_proc(hwnd: HWND, message: UINT, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if message == WM_CLIPBOARDUPDATE {
        if let Some(app) = APP.get() {
            let _ = app.emit("setsuna://clipboard-changed", ());
        }
        return 0;
    }
    DefWindowProcW(hwnd, message, wparam, lparam)
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Starts the listener once. Returns whether change events will arrive (the
/// caller falls back to polling otherwise).
pub fn start(app: AppHandle) -> bool {
    if STARTED.swap(true, Ordering::SeqCst) {
        return READY.load(Ordering::SeqCst);
    }
    let _ = APP.set(app);
    let (sender, receiver) = std::sync::mpsc::channel::<bool>();
    let spawned = std::thread::Builder::new()
        .name("setsuna-clipboard-watch".to_string())
        .spawn(move || unsafe {
            let instance = GetModuleHandleW(std::ptr::null());
            let class_name = wide("SetsunaClipboardWatch");
            let mut class: WNDCLASSEXW = std::mem::zeroed();
            class.cbSize = std::mem::size_of::<WNDCLASSEXW>() as u32;
            class.lpfnWndProc = Some(window_proc);
            class.hInstance = instance;
            class.lpszClassName = class_name.as_ptr();
            RegisterClassExW(&class);
            let hwnd = CreateWindowExW(
                0,
                class_name.as_ptr(),
                class_name.as_ptr(),
                0,
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                std::ptr::null_mut(),
                instance,
                std::ptr::null_mut(),
            );
            let ok = !hwnd.is_null() && AddClipboardFormatListener(hwnd) != 0;
            let _ = sender.send(ok);
            if !ok {
                return;
            }
            let mut message: MSG = std::mem::zeroed();
            while GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) > 0 {
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        })
        .is_ok();
    let ready = spawned && receiver.recv_timeout(std::time::Duration::from_secs(2)).unwrap_or(false);
    READY.store(ready, Ordering::SeqCst);
    ready
}
