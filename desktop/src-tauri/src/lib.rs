//! Arbiter desktop shell.
//!
//! The window loads a tiny local splash page (`desktop/ui/index.html`) that
//! retries the local control panel and then navigates to
//! `http://127.0.0.1:17373/`. The Rust side only manages the tray menu and the
//! service process; it deliberately avoids Tauri plugins beyond
//! single-instance so the scaffold stays easy to compile.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, WindowEvent};

/// Default control panel address. Keep in sync with the service.
const CONTROL_URL: &str = "http://127.0.0.1:17373/";
const HEALTH_ADDR: &str = "127.0.0.1:17373";

/// Hidden console flag for child processes on Windows.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Locate the installed application root.
///
/// Order:
///   1. `ARBITER_INSTALL_DIR` (useful during development),
///   2. `%LOCALAPPDATA%\Programs\Arbiter` when `src\index.js` exists,
///   3. the folder containing the desktop executable.
fn install_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("ARBITER_INSTALL_DIR") {
        if !dir.trim().is_empty() {
            return PathBuf::from(dir);
        }
    }

    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let candidate = PathBuf::from(local).join("Programs").join("Arbiter");
        if candidate.join("src").join("index.js").exists() {
            return candidate;
        }
    }

    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."))
}

fn data_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("ARBITER_HOME") {
        if !dir.trim().is_empty() {
            return PathBuf::from(dir);
        }
    }
    let profile = std::env::var("USERPROFILE").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(profile).join(".arbiter")
}

/// Minimal HTTP probe of `/health`. A raw TCP request avoids pulling in an
/// HTTP client dependency for one call.
fn service_is_up() -> bool {
    let Ok(addr) = HEALTH_ADDR.parse::<SocketAddr>() else {
        return false;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(700)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(900)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(900)));

    let request = format!(
        "GET /health HTTP/1.1\r\nHost: {HEALTH_ADDR}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }

    let mut buffer = [0_u8; 256];
    match stream.read(&mut buffer) {
        Ok(read) if read > 0 => {
            let head = String::from_utf8_lossy(&buffer[..read]);
            head.contains(" 200 ") || head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
        }
        _ => false,
    }
}

fn start_service() -> Result<String, String> {
    if service_is_up() {
        return Ok("Arbiter is already running.".to_string());
    }

    let dir = install_dir();
    let entry = dir.join("src").join("index.js");
    if !entry.exists() {
        return Err(format!(
            "Could not find {}. Install Arbiter first, or set ARBITER_INSTALL_DIR.",
            entry.display()
        ));
    }

    // The service understands --background and detaches itself.
    let mut command = Command::new("node");
    command.arg(&entry).arg("--background").current_dir(&dir);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let child = command
        .spawn()
        .map_err(|error| format!("Failed to start node: {error}"))?;
    Ok(format!("Starting Arbiter (pid {}).", child.id()))
}

/// Read the PID file written by the service.
///
/// The service may write a bare number, JSON, or a small text file, so accept
/// all three shapes without adding a JSON dependency.
fn read_pid() -> Option<u32> {
    let path = data_dir().join("arbiter.pid");
    let text = std::fs::read_to_string(path).ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Ok(pid) = trimmed.parse::<u32>() {
        return Some(pid);
    }

    if let Some(index) = trimmed.find("\"pid\"") {
        let rest = &trimmed[index + 5..];
        let digits: String = rest
            .chars()
            .skip_while(|character| !character.is_ascii_digit())
            .take_while(|character| character.is_ascii_digit())
            .collect();
        if let Ok(pid) = digits.parse::<u32>() {
            return Some(pid);
        }
    }

    let digits: String = trimmed
        .chars()
        .skip_while(|character| !character.is_ascii_digit())
        .take_while(|character| character.is_ascii_digit())
        .collect();
    digits.parse::<u32>().ok()
}

fn taskkill() -> PathBuf {
    std::env::var("SystemRoot")
        .map(|root| PathBuf::from(root).join("System32").join("taskkill.exe"))
        .unwrap_or_else(|_| PathBuf::from("taskkill.exe"))
}

/// Stop the verified PID from the service's PID file. `taskkill /T` also kills
/// the service's child processes, which makes this suitable for the tray's
/// "Emergency Stop" action as well as a normal stop.
fn stop_service(emergency: bool) -> Result<String, String> {
    let Some(pid) = read_pid() else {
        return Ok("No Arbiter PID file was found; the service may already be stopped.".to_string());
    };

    let mut command = Command::new(taskkill());
    command
        .arg("/PID")
        .arg(pid.to_string())
        .arg("/T")
        .arg("/F");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let status = command
        .status()
        .map_err(|error| format!("Failed to run taskkill: {error}"))?;
    if status.success() {
        if emergency {
            Ok(format!("Emergency stop: killed process tree {pid}."))
        } else {
            Ok(format!("Stopped Arbiter (pid {pid})."))
        }
    } else {
        Err(format!("taskkill exited with {status} for pid {pid}."))
    }
}

fn open_control_panel() -> Result<(), String> {
    let mut command = Command::new("cmd");
    command.args(["/C", "start", "", CONTROL_URL]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("Could not open the control panel: {error}"))
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open Control Panel", true, None::<&str>)?;
    let start = MenuItem::with_id(app, "start", "Start Service", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", "Stop Service", true, None::<&str>)?;
    let emergency = MenuItem::with_id(app, "emergency", "Emergency Stop", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

    let menu = Menu::with_items(app, &[&open, &start, &stop, &emergency, &quit])?;

    let mut builder = TrayIconBuilder::with_id("arbiter-tray")
        .tooltip("Arbiter - Human-approved execution for AI")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => {
                if let Err(error) = open_control_panel() {
                    eprintln!("{error}");
                }
            }
            "start" => {
                if let Err(error) = start_service() {
                    eprintln!("{error}");
                }
            }
            "stop" => {
                if let Err(error) = stop_service(false) {
                    eprintln!("{error}");
                }
            }
            "emergency" => {
                // Killing the service and its process tree is the strongest
                // action available from the shell. The in-memory emergency
                // flag is reset by the restart, so the user should leave the
                // service stopped after an emergency stop.
                if let Err(error) = stop_service(true) {
                    eprintln!("{error}");
                }
            }
            "quit" => app.exit(0),
            _ => {}
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .setup(|app| {
            build_tray(app.handle())?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Closing the window hides it; quit from the tray menu.
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Arbiter desktop");
}
