mod api;
mod audio;
mod auth;
mod config;
mod live;
mod machine;
mod protection;
mod screenshot;
mod store;

use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

use api::Api;
use auth::{Auth, User};
use live::{AudioStatus, Live, LiveStatus};
use screenshot::{Screenshots, Shot};

#[derive(Clone, Serialize)]
struct AuthState {
    user: Option<User>,
}

type CmdResult<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

// ---- non-activating overlay window ---------------------------------------------------------------
//
// The overlay must never take focus away from the browser or meeting app. Otherwise the page sees
// a `blur` event and tab-switch detection fires. On Windows the default `ShowWindow(SW_SHOW)`
// activates the window even when `.focused(false)` was set at build time; the fix is the
// `WS_EX_NOACTIVATE` extended style plus `SW_SHOWNOACTIVATE`. `WS_EX_TOOLWINDOW` also hides the
// window from the Alt+Tab switcher. Both styles are lost across hide/show cycles on Windows and
// GTK, so they are re-applied before every show (and again after).
//
// Note on tao 0.37.1+: `WebviewWindowBuilder::with_focused(false)` followed by `show()` will now
// focus the window on some platforms. `set_focusable(false)` (macOS/Linux) is the counter.
//
// Windows: showing the overlay with `ShowWindow` directly goes behind tao's back. tao keeps its own
// record of each window and still has the overlay down as hidden, so for the overlay its `hide()`
// and `set_focus()` do nothing, and any tao setter that changes a window flag (`set_focusable`,
// `set_resizable`, `set_decorations`, ...) rewrites the window styles from that record and drops
// `WS_VISIBLE`. So the overlay is also hidden and focused directly (`hide_overlay`,
// `focus_overlay`), and none of those setters may be called on it on Windows.
//
// All of this is for the overlay only. The main window is an ordinary window the user types in.

#[cfg(target_os = "windows")]
mod win_style {
    use std::ffi::c_void;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetForegroundWindow, SetWindowLongPtrW, SetWindowPos, ShowWindow,
        GWL_EXSTYLE, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
        SW_HIDE, SW_SHOWNOACTIVATE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    };

    /// Add `WS_EX_NOACTIVATE` + `WS_EX_TOOLWINDOW` and force Windows to apply them immediately.
    pub fn apply(hwnd: *mut c_void) {
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let new_style = style
                | (WS_EX_NOACTIVATE as isize)
                | (WS_EX_TOOLWINDOW as isize);
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new_style);
            // Without SWP_FRAMECHANGED the extended style is sometimes not applied until the
            // next activation, defeating the purpose.
            let _ = SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }

    /// Remove `WS_EX_NOACTIVATE` so `activate` can actually bring the window forward.
    pub fn allow_activation(hwnd: *mut c_void) {
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let new_style = style & !(WS_EX_NOACTIVATE as isize);
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, new_style);
            let _ = SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
    }

    pub fn show_without_activation(hwnd: *mut c_void) {
        unsafe {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
    }

    pub fn hide(hwnd: *mut c_void) {
        unsafe {
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
    }

    /// Makes the window the foreground window, so it gets the keyboard.
    pub fn activate(hwnd: *mut c_void) {
        unsafe {
            let _ = SetForegroundWindow(hwnd);
        }
    }
}

/// Applies all platform-specific "don't steal focus, don't show in Alt+Tab" styles.
#[cfg(target_os = "windows")]
fn make_non_activating(w: &tauri::WebviewWindow) {
    if let Ok(hwnd) = w.hwnd() {
        let ptr = hwnd.0 as *mut std::ffi::c_void;
        win_style::apply(ptr);
    }
}

#[cfg(target_os = "macos")]
fn make_non_activating(w: &tauri::WebviewWindow) {
    // `ActivationPolicy::Accessory` (set in `run`) removes the app from Cmd+Tab and the Dock.
    // `set_focusable(false)` prevents the window from ever becoming the "key window", which
    // counteracts tao 0.37.1's `show()` behaviour of taking focus even with `.focused(false)`.
    let _ = w.set_focusable(false);
}

#[cfg(target_os = "linux")]
fn make_non_activating(w: &tauri::WebviewWindow) {
    // `skip_taskbar` sets both `_NET_WM_STATE_SKIP_TASKBAR` and `_NET_WM_STATE_SKIP_PAGER`, so
    // the overlay disappears from Alt+Tab. `set_focusable(false)` prevents tao 0.37.1's `show()`
    // from granting the keyboard on X11.
    let _ = w.set_skip_taskbar(true);
    let _ = w.set_focusable(false);
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn make_non_activating(_w: &tauri::WebviewWindow) {}

// ---- commands (called from src/bridge.ts) -------------------------------------------------------

#[tauri::command]
async fn auth_get(auth: State<'_, Auth>) -> CmdResult<AuthState> {
    Ok(AuthState { user: auth.user().await })
}

#[tauri::command]
async fn auth_sign_in(app: AppHandle, auth: State<'_, Auth>, api: State<'_, Api>) -> CmdResult<AuthState> {
    let opener = app.clone();
    let user = auth
        .sign_in(|url| opener.opener().open_url(url, None::<&str>).map_err(Into::into))
        .await
        .map_err(err)?;
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        focus_window(&main);
    }
    if let Err(e) = api.register_device(&auth, &app.package_info().version.to_string()).await {
        log::warn!("device registration failed: {e}");
    }
    let state = AuthState { user: Some(user) };
    let _ = app.emit("auth:changed", state.clone());
    Ok(state)
}

#[tauri::command]
async fn auth_sign_out(app: AppHandle, auth: State<'_, Auth>, api: State<'_, Api>, live: State<'_, Live>) -> CmdResult<()> {
    live.disconnect(&app);
    auth.sign_out().await;
    api.forget_registration();
    let _ = app.emit("auth:changed", AuthState { user: None });
    Ok(())
}

#[tauri::command]
async fn api_me(app: AppHandle, auth: State<'_, Auth>, api: State<'_, Api>) -> CmdResult<Value> {
    if !api.is_registered() {
        if let Err(e) = api.register_device(&auth, &app.package_info().version.to_string()).await {
            log::warn!("device registration failed: {e}");
        }
    }
    api.me(&auth).await.map_err(err)
}

#[tauri::command]
async fn api_health(api: State<'_, Api>) -> CmdResult<Value> {
    api.health().await.map_err(err)
}

#[tauri::command]
async fn profile_resume(auth: State<'_, Auth>, api: State<'_, Api>) -> CmdResult<Value> {
    api.resume(&auth).await.map_err(err)
}

#[tauri::command]
async fn profile_resume_upload(
    auth: State<'_, Auth>,
    api: State<'_, Api>,
    file_name: String,
    mime_type: String,
    data: String,
) -> CmdResult<Value> {
    api.upload_resume(&auth, &file_name, &mime_type, &data).await.map_err(err)
}

#[tauri::command]
async fn profile_resume_delete(auth: State<'_, Auth>, api: State<'_, Api>) -> CmdResult<Value> {
    api.delete_resume(&auth).await.map_err(err)
}

#[tauri::command]
async fn profile_interview(auth: State<'_, Auth>, api: State<'_, Api>) -> CmdResult<Value> {
    api.interview(&auth).await.map_err(err)
}

#[tauri::command]
async fn profile_interview_save(auth: State<'_, Auth>, api: State<'_, Api>, interview: Value) -> CmdResult<Value> {
    api.save_interview(&auth, interview).await.map_err(err)
}

#[tauri::command]
async fn profile_models(auth: State<'_, Auth>, api: State<'_, Api>) -> CmdResult<Value> {
    api.models(&auth).await.map_err(err)
}

#[tauri::command]
async fn report_answer(
    auth: State<'_, Auth>,
    api: State<'_, Api>,
    report: api::Report,
) -> CmdResult<Value> {
    api.report_answer(&auth, &report).await.map_err(err)
}

#[tauri::command]
fn live_connect(app: AppHandle, live: State<'_, Live>) {
    live.connect(app);
}

#[tauri::command]
fn live_disconnect(app: AppHandle, live: State<'_, Live>) {
    live.disconnect(&app);
}

#[tauri::command]
fn live_ask(
    app: AppHandle,
    live: State<'_, Live>,
    shots: State<'_, Screenshots>,
    text: String,
    image_ids: Option<Vec<String>>,
) -> CmdResult<String> {
    // Auto-answer / button path: show overlay without stealing focus.
    show_overlay(&app, false);
    let images = shots.take(&image_ids.unwrap_or_default()).map_err(err)?;
    live.ask(&app, &text, images)
}

#[tauri::command]
async fn screenshot_capture(app: AppHandle) -> CmdResult<Shot> {
    use screenshot::Rect;
    let rect = |m: &tauri::Monitor| Rect {
        x: m.position().x,
        y: m.position().y,
        width: m.size().width,
        height: m.size().height,
    };
    let overlay = app.get_webview_window("overlay");
    let target = overlay
        .as_ref()
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
        .map(|m| rect(&m));
    let all: Vec<Rect> = app.available_monitors().map(|ms| ms.iter().map(rect).collect()).unwrap_or_default();
    let data_dir = app.path().app_data_dir().map_err(err)?;

    let source = screenshot::Source::open(target, all, data_dir).await;
    let hide = protection::status().level != "hidden"
        && overlay.as_ref().is_some_and(|w| w.is_visible().unwrap_or(false));
    if hide {
        if let Some(w) = &overlay {
            hide_overlay(w);
        }
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    }
    let captured = source.capture().await;
    if hide {
        if let Some(w) = &overlay {
            show_inactive(w);
            // Screenshot hotkey is an explicit user action, and the user wants to type a
            // question about the screenshot next. Give focus.
            focus_overlay(w);
        }
    }
    let raw = captured.map_err(err)?;
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || handle.state::<Screenshots>().store(raw))
        .await
        .map_err(err)?
        .map_err(err)
}

#[tauri::command]
fn screenshot_discard(shots: State<'_, Screenshots>, id: String) {
    shots.discard(&id);
}

#[tauri::command]
fn live_cancel(live: State<'_, Live>, turn_id: String) -> CmdResult<()> {
    live.cancel(&turn_id)
}

#[tauri::command]
fn live_status(live: State<'_, Live>) -> LiveStatus {
    live.status()
}

#[tauri::command]
fn audio_status(live: State<'_, Live>) -> AudioStatus {
    live.audio_status()
}

#[tauri::command]
fn audio_set(app: AppHandle, live: State<'_, Live>, interviewer: bool, you: bool, auto_answer: bool) {
    live.set_audio(&app, interviewer, you, auto_answer);
}

#[tauri::command]
fn screen_share_protection() -> protection::Protection {
    protection::status()
}

#[tauri::command]
fn overlay_close(app: AppHandle, live: State<'_, Live>) {
    close_overlay(&app, &live);
}

#[tauri::command]
fn overlay_show(app: AppHandle) {
    // Explicit user action (UI button): focus is fine.
    present_overlay(&app, true);
}

#[tauri::command]
fn overlay_toggle(app: AppHandle) {
    toggle_overlay(&app);
}

#[tauri::command]
fn main_window_show(app: AppHandle) {
    show_main(&app);
}

// ---- main window --------------------------------------------------------------------------------

#[derive(Default)]
struct MainWindow {
    closed_by_user: AtomicBool,
}

fn show_main(app: &AppHandle) {
    app.state::<MainWindow>().closed_by_user.store(false, Ordering::Relaxed);
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.unminimize();
        let _ = main.show();
        stay_hidden_from_capture(&main);
        focus_window(&main);
    }
}

/// Focus a window because the user explicitly asked for it (hotkey, button, second launch, etc.).
/// On Linux under X11, `present_with_time` uses the server time so the window manager does not
/// reject the focus request as stale. For the overlay, call `focus_overlay`, which first lets the
/// window take focus at all.
#[cfg(target_os = "linux")]
fn focus_window(w: &tauri::WebviewWindow) {
    use gtk::prelude::*;
    use std::{cell::Cell, rc::Rc, time::Duration};
    let window = w.clone();
    let _ = w.run_on_main_thread(move || {
        gtk::glib::idle_add_local_once(move || {
            let shown = window.gtk_window().ok().filter(|gtk_window| gtk_window.is_visible()).and_then(|gtk_window| {
                let x11 = gtk_window.window()?.downcast::<gdkx11::X11Window>().ok()?;
                Some((gtk_window, x11))
            });
            let Some((gtk_window, x11)) = shown else {
                let _ = window.set_focus();
                return;
            };
            let ask = move |gtk_window: &gtk::ApplicationWindow| {
                gtk_window.present_with_time(gdkx11::functions::x11_get_server_time(&x11));
            };
            ask(&gtk_window);
            let waiting = Rc::new(Cell::new(None));
            waiting.set(Some(gtk_window.connect_map_event({
                let waiting = waiting.clone();
                move |gtk_window, _| {
                    if let Some(handler) = waiting.take() {
                        gtk_window.disconnect(handler);
                        ask(gtk_window);
                    }
                    gtk::glib::Propagation::Proceed
                }
            })));
            gtk::glib::timeout_add_local_once(Duration::from_secs(1), move || {
                if let Some(handler) = waiting.take() {
                    gtk_window.disconnect(handler);
                }
            });
        });
    });
}

#[cfg(not(target_os = "linux"))]
fn focus_window(w: &tauri::WebviewWindow) {
    let _ = w.set_focus();
}

/// Gives the overlay the keyboard because the user asked for it (Chat or Screenshot hotkey, a
/// button). On Windows, `WS_EX_NOACTIVATE` is removed while the window is brought forward and put
/// straight back: it only stops clicks and automatic activation, so the overlay keeps the keyboard
/// until the user goes elsewhere. tao's `set_focus()` is no use here: it skips a window it has down
/// as hidden (see the note at the top of this section).
#[cfg(target_os = "windows")]
fn focus_overlay(w: &tauri::WebviewWindow) {
    if let Ok(hwnd) = w.hwnd() {
        let ptr = hwnd.0 as *mut std::ffi::c_void;
        win_style::allow_activation(ptr);
        win_style::activate(ptr);
        win_style::apply(ptr);
    }
}

/// Linux and macOS: the overlay refuses focus entirely, so let it accept focus first. It goes back
/// to refusing as soon as it loses the keyboard again (`on_window_event`).
#[cfg(not(target_os = "windows"))]
fn focus_overlay(w: &tauri::WebviewWindow) {
    let _ = w.set_focusable(true);
    focus_window(w);
}

#[tauri::command]
fn app_quit(app: AppHandle) {
    app.exit(0);
}

// ---- overlay window -----------------------------------------------------------------------------

fn create_overlay(app: &AppHandle) -> tauri::Result<()> {
    let (width, height) = (960.0, 640.0);
    let mut builder = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("overlay.html".into()))
        .title("Friday AI Overlay")
        .inner_size(width, height)
        .min_inner_size(520.0, 60.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .content_protected(true)
        .focused(false)
        // Refuses focus from the start. Without this, tao on Linux lets a window built unfocused
        // accept focus again after its first draw, undoing `make_non_activating`.
        .focusable(false)
        // macOS: a window that is not the key window swallows the first click on it. The overlay is
        // almost never the key window, so its buttons must take that click.
        .accept_first_mouse(true)
        .visible(false);
    #[cfg(not(target_os = "linux"))]
    {
        builder = builder.resizable(false);
    }
    if let Some(monitor) = app.primary_monitor()? {
        let scale = monitor.scale_factor();
        let size = monitor.size().to_logical::<f64>(scale);
        let pos = monitor.position().to_logical::<f64>(scale);
        builder = builder.position(pos.x + (size.width - width) / 2.0, pos.y + 24.0);
    }
    let overlay = builder.build()?;
    // Set WS_EX_NOACTIVATE + WS_EX_TOOLWINDOW (Windows) / skip_taskbar + focusable(false)
    // (Linux) / set_focusable(false) (macOS) right away, before the first show.
    make_non_activating(&overlay);
    Ok(())
}

/// Re-applies settings that Windows and GTK silently drop across hide/show cycles: taskbar
/// visibility and content protection (screen-share exclusion). Used for both windows, so nothing
/// here may stop a window taking focus: the main window has to stay typeable.
fn stay_hidden_from_capture(w: &tauri::WebviewWindow) {
    let _ = w.set_skip_taskbar(true);
    let _ = w.set_content_protected(true);
}

/// Overlay only: also re-applies what keeps it above other windows, out of Alt+Tab and unable to
/// take focus.
fn keep_overlay_on_top(w: &tauri::WebviewWindow) {
    let _ = w.set_always_on_top(true);
    let _ = w.set_visible_on_all_workspaces(true);
    stay_hidden_from_capture(w);
    make_non_activating(w);
}

/// Puts the overlay on screen without it becoming the foreground window.
fn show_inactive(w: &tauri::WebviewWindow) {
    // Ensure non-activating styles are applied BEFORE show, so SW_SHOWNOACTIVATE respects them
    // and tao's show() doesn't grant focus on macOS/Linux.
    make_non_activating(w);

    #[cfg(target_os = "windows")]
    {
        if let Ok(hwnd) = w.hwnd() {
            let ptr = hwnd.0 as *mut std::ffi::c_void;
            win_style::show_without_activation(ptr);
        } else {
            let _ = w.show();
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = w.show();
    }

    keep_overlay_on_top(w);
}

/// Hides the overlay. On Windows it was shown with `ShowWindow` directly, so tao's `hide()` thinks
/// there is nothing to hide (see the note at the top of the non-activating section).
fn hide_overlay(w: &tauri::WebviewWindow) {
    let _ = w.hide();
    #[cfg(target_os = "windows")]
    if let Ok(hwnd) = w.hwnd() {
        win_style::hide(hwnd.0 as *mut std::ffi::c_void);
    }
}

/// Show the overlay. If `focus` is false, the window is displayed without ever becoming the
/// foreground window — this is the path used for auto-answers, so the browser / meeting app
/// never sees a `blur` event and tab-switch detection stays quiet.
fn show_overlay(app: &AppHandle, focus: bool) {
    let Some(w) = app.get_webview_window("overlay") else { return };
    if !w.is_visible().unwrap_or(false) {
        show_inactive(&w);
    }
    if focus {
        focus_overlay(&w);
    }
}

/// Show the overlay, hide the main window. `focus` should be true only when the user explicitly
/// asked for the overlay (hotkey / button).
fn present_overlay(app: &AppHandle, focus: bool) {
    show_overlay(app, focus);
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.hide();
    }
}

/// Global-shortcut handler for overlay commands that need the keyboard (Screenshot, Chat). The
/// user pressed a hotkey on purpose, so focus is wanted here.
fn overlay_command(app: &AppHandle, command: &str) {
    present_overlay(app, true);
    let _ = app.emit_to("overlay", "overlay:command", command);
}

fn close_overlay(app: &AppHandle, live: &Live) {
    live.disconnect(app);
    if let Some(w) = app.get_webview_window("overlay") {
        hide_overlay(&w);
    }
    if !app.state::<MainWindow>().closed_by_user.load(Ordering::Relaxed) {
        show_main(app);
    }
}

fn on_close_requested(window: &tauri::Window, api: &tauri::CloseRequestApi) {
    let app = window.app_handle();
    match window.label() {
        "main" => {
            api.prevent_close();
            app.state::<MainWindow>().closed_by_user.store(true, Ordering::Relaxed);
            let _ = window.hide();
        }
        "overlay" => {
            api.prevent_close();
            close_overlay(app, &app.state::<Live>());
        }
        _ => {}
    }
}

fn toggle_overlay(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("overlay") {
        if w.is_visible().unwrap_or(false) {
            hide_overlay(&w);
        } else {
            // Hotkey-driven show: no focus, so the browser keeps the cursor.
            present_overlay(app, false);
        }
    }
}

// ---- app ----------------------------------------------------------------------------------------

fn prefer_xwayland() {
    #[cfg(target_os = "linux")]
    if std::env::var_os("WAYLAND_DISPLAY").is_some()
        && std::env::var_os("DISPLAY").is_some()
        && std::env::var_os("FRIDAY_NATIVE_WAYLAND").is_none()
    {
        unsafe { std::env::set_var("GDK_BACKEND", "x11") };
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    prefer_xwayland();
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(if cfg!(debug_assertions) { log::LevelFilter::Info } else { log::LevelFilter::Warn })
                .build(),
        );

    #[cfg(desktop)]
    {
        use tauri_plugin_global_shortcut::{Shortcut, ShortcutState};
        let parse = |s: &str| s.parse::<Shortcut>().expect("valid shortcut");
        let (toggle, answer, screenshot, chat, open) = (
            parse(config::SHORTCUT_TOGGLE),
            parse(config::SHORTCUT_ANSWER),
            parse(config::SHORTCUT_SCREENSHOT),
            parse(config::SHORTCUT_CHAT),
            parse(config::SHORTCUT_OPEN),
        );
        let acts_on = if cfg!(target_os = "linux") { ShortcutState::Released } else { ShortcutState::Pressed };
        builder = builder.plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    if *shortcut == answer && event.state == ShortcutState::Pressed {
                        let _ = app.emit_to("overlay", "overlay:command", "answer");
                    }
                    if event.state != acts_on {
                        return;
                    }
                    if *shortcut == toggle {
                        toggle_overlay(app);
                    } else if *shortcut == answer {
                        present_overlay(app, false);
                    } else if *shortcut == screenshot {
                        overlay_command(app, "screenshot");
                    } else if *shortcut == chat {
                        overlay_command(app, "chat");
                    } else if *shortcut == open {
                        show_main(app);
                    }
                })
                .build(),
        );
    }

    builder
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => on_close_requested(window, api),
            // Linux and macOS: the overlay was given the keyboard for Chat or Screenshot
            // (`focus_overlay`) and has now lost it, so it goes back to refusing focus.
            #[cfg(not(target_os = "windows"))]
            tauri::WindowEvent::Focused(false) if window.label() == "overlay" => {
                if let Some(w) = window.app_handle().get_webview_window("overlay") {
                    make_non_activating(&w);
                }
            }
            _ => {}
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            let http = reqwest::Client::builder()
                .user_agent(format!("Friday AI/{}", app.package_info().version))
                .connect_timeout(std::time::Duration::from_secs(5))
                .timeout(std::time::Duration::from_secs(15))
                .build()?;
            app.manage(Auth::new(http.clone(), store::SecureStore::new(&data_dir)));
            app.manage(Api::new(http, &data_dir));
            app.manage(Live::default());
            app.manage(Screenshots::default());
            app.manage(MainWindow::default());

            create_overlay(app.handle())?;

            #[cfg(desktop)]
            {
                use tauri_plugin_global_shortcut::GlobalShortcutExt;
                for key in [
                    config::SHORTCUT_TOGGLE,
                    config::SHORTCUT_ANSWER,
                    config::SHORTCUT_SCREENSHOT,
                    config::SHORTCUT_CHAT,
                    config::SHORTCUT_OPEN,
                ] {
                    if let Err(e) = app.global_shortcut().register(key) {
                        log::warn!("could not register {key}: {e}");
                    }
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            auth_get,
            auth_sign_in,
            auth_sign_out,
            api_me,
            api_health,
            profile_resume,
            profile_resume_upload,
            profile_resume_delete,
            profile_interview,
            profile_interview_save,
            profile_models,
            report_answer,
            live_connect,
            live_disconnect,
            live_ask,
            live_cancel,
            live_status,
            audio_status,
            audio_set,
            screenshot_capture,
            screen_share_protection,
            screenshot_discard,
            overlay_toggle,
            overlay_show,
            overlay_close,
            main_window_show,
            app_quit,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Friday AI")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                show_main(_app);
            }
        });
}
