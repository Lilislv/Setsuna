//! Makes the title bar buttons clickable on Wayland.
//!
//! tao 0.34 puts its own header bar into every Wayland window, inside an
//! `EventBox` whose input window lies above its children. That input window
//! swallows the clicks meant for minimize, maximize and close
//! (tauri-apps/tauri#11856, tauri-apps/tao#1046). tao 0.36 dropped the custom
//! header, so this module can go once Tauri is updated to a version that uses it.

use gtk::prelude::*;

/// Must run on the main thread. Does nothing on X11 or with a fixed tao: there
/// is no such `EventBox` in the title bar.
pub fn make_buttons_clickable(window: &tauri::WebviewWindow) {
    let Ok(window) = window.gtk_window() else {
        return;
    };
    if let Some(event_box) = window
        .titlebar()
        .and_then(|titlebar| titlebar.downcast::<gtk::EventBox>().ok())
    {
        event_box.set_above_child(false);
    }
}
