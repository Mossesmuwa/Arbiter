# Arbiter Desktop

Tauri v2 shell for **Arbiter** - *Human-approved execution for AI.*

The window loads a small local splash (`ui/index.html`) that polls
`http://127.0.0.1:17373/health` and then navigates to the Arbiter control panel.
A tray icon offers Open Control Panel, Start Service, Stop Service, Emergency
Stop and Quit.

> **Build status:** this scaffold was **not compiled** in the environment where
> it was generated. Rust (`rustc`/`cargo`) and the MSVC Build Tools were not
> installed there, so no desktop binary is included or claimed. The source is
> intentionally small and uses only `tauri` and `tauri-plugin-single-instance`.

## Prerequisites

- **Rust** (stable, 1.77.2 or newer) via [rustup](https://rustup.rs/).
  On Windows install the `x86_64-pc-windows-msvc` toolchain.
- **Microsoft C++ Build Tools** with the *Desktop development with C++*
  workload ([Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/)).
- **WebView2 Runtime** - included with Windows 11 and current Windows 10;
  otherwise install the Evergreen runtime from Microsoft.
- **Tauri CLI v2**:
  ```powershell
  cargo install tauri-cli --version "^2" --locked
  ```
- A working Arbiter service (`scripts\install.ps1`) or a checkout with
  `src\index.js`, so the control panel can answer on port 17373.

## Commands

Run from this `desktop\` folder:

```powershell
cargo tauri dev
cargo tauri build
```

`cargo tauri build` reads `src-tauri\tauri.conf.json` and produces NSIS and MSI
bundles under `src-tauri\target\release\bundle\`.

If `cargo-tauri` is not installed, the equivalent lower-level commands are:

```powershell
cargo build --manifest-path src-tauri\Cargo.toml
cargo run --manifest-path src-tauri\Cargo.toml
```

## How it finds the service

1. `ARBITER_INSTALL_DIR`, if set.
2. `%LOCALAPPDATA%\Programs\Arbiter`, if it contains `src\index.js`.
3. The folder containing the desktop executable.

The PID file is `%USERPROFILE%\.arbiter\arbiter.pid` (or `ARBITER_HOME`).
"Start Service" runs `node "<install>\src\index.js" --background` with
`CREATE_NO_WINDOW`; "Stop Service" and "Emergency Stop" run
`taskkill /PID <pid> /T /F`.

## Icons

`src-tauri\icons\` contains only a placeholder note. Before a release build,
add the standard Tauri icon set:

```text
src-tauri\icons\32x32.png
src-tauri\icons\128x128.png
src-tauri\icons\128x128@2x.png
src-tauri\icons\icon.icns
src-tauri\icons\icon.ico
```

Then list them in `src-tauri\tauri.conf.json` under `bundle.icon`. The current
file deliberately uses an empty icon array so the scaffold does not pretend a
branded icon exists. The tray code falls back gracefully when the app has no
default window icon.

## Layout

```text
desktop/
  README.md
  ui/index.html                 splash + retry, then control panel
  ui/main.js                    health polling and navigation
  src-tauri/
    Cargo.toml
    build.rs
    tauri.conf.json             productName Arbiter, ai.arbiter.desktop
    capabilities/default.json
    icons/README.md
    src/main.rs
    src/lib.rs                  tray, service start/stop, single instance
```

## Notes

- Product name: **Arbiter**; identifier: `ai.arbiter.desktop`; version `0.1.0`.
- Bundle targets: `nsis` and `msi`; publisher `Arbiter`.
- Closing the window hides it to the tray. Use **Quit** in the tray menu to exit.
- Single-instance behavior is provided by `tauri-plugin-single-instance`: a
  second launch focuses the existing window.
