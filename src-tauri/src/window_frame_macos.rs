//! An undecorated NSWindow has square corners: AppKit only rounds titled windows.
//! Clip the content layer, which also holds the WebView, and make the window itself
//! transparent so the system shadow follows the rounded silhouette.
use objc2_app_kit::{NSColor, NSWindow, NSWindowStyleMask};
use tauri::{Manager, WebviewWindow, WindowEvent};

/// Matches the Windows frame in window_frame.rs.
const WINDOW_RADIUS: f64 = 16.0;

/// Must run on the main thread, like every AppKit call.
fn apply(window: &WebviewWindow) {
    let Ok(raw) = window.ns_window() else { return };
    // Tauri returns the live NSWindow behind this handle; it outlives this call.
    let Some(ns_window) = (unsafe { raw.cast::<NSWindow>().as_ref() }) else { return };
    let Some(content) = ns_window.contentView() else { return };
    content.setWantsLayer(true);
    let Some(layer) = content.layer() else { return };
    // A full-screen window reaches every screen edge and must not show gaps.
    let full_screen = ns_window.styleMask().contains(NSWindowStyleMask::FullScreen);
    layer.setCornerRadius(if full_screen { 0.0 } else { WINDOW_RADIUS });
    layer.setMasksToBounds(true);
    ns_window.setOpaque(false);
    ns_window.setBackgroundColor(Some(&NSColor::clearColor()));
    ns_window.invalidateShadow();
}

pub fn install(app: &tauri::App) {
    let Some(main) = app.get_webview_window("main") else { return };
    apply(&main);
    // Window events arrive on the main thread. Entering or leaving full screen resizes too.
    let window = main.clone();
    main.on_window_event(move |event| {
        if matches!(event, WindowEvent::Resized(_)) {
            apply(&window);
        }
    });
}
