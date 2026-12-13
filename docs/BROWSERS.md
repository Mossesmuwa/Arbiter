# Browser support (Brave / Chrome)

Firefox remains the primary target for Arbiter. The extension is also packaged
for Chromium browsers (Brave, Chrome, Edge) from the same source; the only
difference is the manifest and the service-worker entry point.

| Build | Artifact | Load it via |
| --- | --- | --- |
| Firefox | `dist/arbiter-extension.xpi` | `about:addons` → gear → Install Add-on From File (unsigned; release Firefox refuses it — see [INSTALL.md](INSTALL.md)) |
| Chromium (Brave, Chrome, Edge) | `dist/chromium/` (unpacked) + `dist/arbiter-chromium.zip` | `brave://extensions` → Developer mode → Load unpacked |

## Build

```powershell
npm run build:chromium      # stages dist\chromium\ and dist\arbiter-chromium.zip
npm run build:xpi           # Firefox XPI only
npm run build               # Firefox XPI + installer (run build:chromium separately)
```

## Load in Brave (unpacked)

1. Build: `npm run build:chromium`.
2. Open `brave://extensions` (Chrome: `chrome://extensions`).
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the absolute path to `dist\chromium`.
   Do not select the `dist\chromium\manifest.json` file itself — pick the folder.
5. The Arbiter card appears with an extension id and a "service worker" link.
   Opening that link shows the background service worker's console.
6. Start the local service (`npm start`), then open the popup to pair.

There is no Chromium equivalent of Firefox's temporary add-on: an unpacked load
is stored by path, so if you move or delete `dist\chromium` the extension shows
an error and must be reloaded from the new location. Re-running the build
replaces the folder in place, so after a rebuild press **Reload** on the
extension card.

## What differs from Firefox

- `manifest.chromium.json` → `background.service_worker` (`background.chromium.js`,
  which `importScripts("shims.js")` then `importScripts("background.js")`).
- `shims.js` is the first content script in every entry and defines
  `globalThis.browser` from `globalThis.chrome`, so the shared code keeps using
  `browser.*`.
- No `browser_specific_settings`, so there is no add-on id: the id is derived
  from the unpacked folder path (and changes if the folder moves).
- Requires Chromium 116 or newer (`minimum_chrome_version`).

## Background service worker suspension

Chromium aggressively suspends MV3 service workers (roughly every 30s idle).
Arbiter's 30s alarm and the long-lived `arbiter-hud` port wake it again, but
expect the WebSocket to the local service to be re-established after a pause.
Consequences worth knowing:

- Approval requests can arrive (and wait) while the popup is closed; open the
  popup or click the toolbar icon to see them.
- The HUD badge/notification may lag a moment behind the service after a wake.
- If the local service was restarted while the worker slept, the worker
  reconnects on its own; no manual reload of the extension is needed.
- Debugging: `brave://extensions` → the extension's **service worker** link opens
  devtools for the worker (it stays open only while the worker is alive).

## Known limitations

- Firefox-only APIs are not used, so no feature is lost, but this port is
  verified only by load-unpacked smoke checks in Brave — Firefox is still where
  full behaviour is tested.
- Packaging for the Chrome Web Store is out of scope for now; the zip exists
  only for convenience.
