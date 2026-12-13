# Arbiter icons (placeholder)

No branded icon files are committed here yet, and no desktop binary was built.
Tauri expects these files for a release bundle:

- `32x32.png`
- `128x128.png`
- `128x128@2x.png`
- `icon.icns` (macOS)
- `icon.ico` (Windows)

Generate them from a 1024x1024 source with:

```powershell
cargo tauri icon path\to\arbiter-icon.png
```

Then set `bundle.icon` in `../tauri.conf.json` to the generated paths. The JSON
currently uses `"icon": []` on purpose so it does not reference files that do
not exist. `src/lib.rs` only attaches a tray icon when the app has a default
window icon, so the scaffold still builds without icons.
