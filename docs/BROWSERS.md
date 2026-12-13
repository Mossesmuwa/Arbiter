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

## Venice AI and ChatGPT

These notes were confirmed on 13 Dec 2026 against the unpacked `dist\chromium`
build in Brave, signed out (guest) where a site allows it. They record where
Arbiter looks, not a completed round trip; the acceptance status is tracked in
[ACCEPTANCE.md](ACCEPTANCE.md).

**Venice AI**

- The live chat is at `/chat/agent/<id>`. Messages render under
  `.minds-chat-scroll` and `.minds-chat-container`.
- Composer: `textarea[name='prompt-textarea']`. Send:
  `[data-testid='minds-chat-send-button']`.
- A `[data-testid='virtuoso-item-list']` node exists even when no messages are
  rendered, so it can be an empty shell. Container selection therefore prefers
  `.minds-chat-scroll`; do not read the presence of the virtuoso list as proof
  that a reply is on screen.
- Code blocks are plain `<pre><code>` with a sibling `.code-block-header` whose
  span text is the language label (for example `arbiter`). Because the label
  sits outside `<pre>`, detection walks up to four wrapper ancestors looking for
  a header/language/title element, stops at an ancestor that holds more than one
  `<pre>`, ignores a header that contains the block, and also accepts an exact
  leaf label of `arbiter` or `arbiter-tool` (which covers ChatGPT-style header
  spans). Rendered header text can collapse to `arbiterCopy code` when the copy
  control is inline; the exact leaf-span label is checked first, and a label
  glued to capitalised UI text is also accepted.

**ChatGPT (guest)**

- Guest chat works; the logged-out "Log in to get answers based on saved chats"
  line is an upsell, not a gate.
- The usual composer is `#prompt-textarea`. A narrow window may serve
  `textarea#mobile-composer-prompt` (`name="prompt"`) instead.
- If an adapter's message container matches nothing, block collection falls back
  to `document.body`, so a stale container selector does not silently disable
  detection.

Agent mode follows the browser tab, not the exact conversation URL. Both sites
create a conversation id only after the first message, so enabling agent mode and
then sending the Teach message would otherwise navigate and switch it off. The
toggle stays armed across that navigation for the tab.

**Manual round-trip check**

1. Load `dist\chromium` unpacked as above, open the site, start a new chat, and
   stay signed out for a guest check.
2. Click the Arbiter HUD and enable **Agent mode**. Leave the **Access** selector on
   **Ask each** (the default) so the check exercises the approval card; the
   selector is only visible while Agent mode is on.
3. Ask the AI for exactly one tagged block, for example: *Reply with a single
   fenced block whose language line is `arbiter` that runs
   `Write-Output "browser-check"`.*
4. Confirm an approval card appears for that block only; a plain PowerShell
   fence must not execute.
5. Approve it, then confirm real stdout and a result card in the page.

Repeat on the other site and record the outcome in
[ACCEPTANCE.md](ACCEPTANCE.md).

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
