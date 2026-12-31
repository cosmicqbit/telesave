# TeleSave architecture

TeleSave is a dependency-free Chrome Manifest V3 extension. There is no build
step: the files in this repository are exactly what Chrome loads.

## Contexts

| Context | File(s) | Job |
| --- | --- | --- |
| Content script | `content/content.js`, `shared/media-utils.js` | Runs in Telegram Web's isolated world. Finds media in the chat DOM and media viewer, injects the viewer button, opens pending messages in the viewer, and streams file bytes (via the page bridge for HTTP(S) URLs, directly for `blob:` URLs). |
| Page bridge | `content/page-bridge.js` | Runs in Telegram Web's `MAIN` world (`document_start`). Performs same-origin HTTP(S) media reads through Telegram's own page context (where its service worker intercepts `/stream/...` requests) and calls Telegram's chat navigator to jump to virtualized messages. |
| Service worker | `background/service-worker.js`, `shared/media-utils.js` | Owns the download queue (at most 2 running jobs), persists jobs in `chrome.storage.session`, shows the badge, talks to the offscreen document, calls `chrome.downloads`, and answers popup messages. |
| Offscreen document | `offscreen/offscreen.html`, `offscreen/offscreen.js` | Assembles received chunks into a `Blob` and returns a `blob:` URL that `chrome.downloads` can save. |
| Popup | `popup/popup.html`, `popup/popup.css`, `popup/popup.js` | The UI: connection status dot/tooltip, chat media list, selection, settings menu, per-card download buttons, progress/errors, and the inline-button setting. |
| Shared helpers | `shared/media-utils.js` | Pure functions used in every context: settings normalization, MIME/type detection, file naming and sanitizing, size/duration formatting, error messages. |

`popup/preview-loader.js` and `popup/preview-shim.js` are development helpers.
Outside the extension, `popup.html?preview=1` loads a fake `chrome.*` API so the
real popup can be opened from `file://` for visual QA and tests. Inside the
extension the loader sees `chrome.runtime.id` and does nothing.

## Data flow for a download

```
popup ──TELESAVE_ENQUEUE_DOWNLOADS──▶ service worker
                                         │  job queued (max 2 running)
                                         ▼
                                  TELESAVE_FETCH_MEDIA
                                         │
content script ◀─────────────────────────┘
  HTTP(S): window.postMessage → MAIN-world page bridge → fetch(url, {
    headers: { Range: bytes=offset-(offset+4MB-1) }, credentials: "include",
    cache: "no-store", redirect: "follow" })
  blob:    fetch(url) directly in the content script
       │  reads response body as a stream (bridge sends one chunk per pull)
       │  batches 512 KB, base64-encodes, waits for acknowledgement
       ▼
  TELESAVE_STREAM_META / TELESAVE_STREAM_CHUNK ──▶ service worker ──▶ offscreen document
                                                                       (chunks → Blob)
  ◀───────────── TELESAVE_FETCH_MEDIA result (bytes, total, mime) ─────┘
                                         │
popup ◀── job updates / TELESAVE_JOBS_UPDATED ── service worker
                                         │  OFFSCREEN_FINISH
                                         ▼
                                  blob: URL + final name/mime
                                         │
                                  chrome.downloads.download({
                                    filename: "TeleSave/<name>" | "<name>",
                                    conflictAction: "uniquify",
                                    saveAs: saveLocation === "ask"
                                  })
```

### Why the main-world page bridge fetches

Telegram Web K registers a page service worker that intercepts `/stream/...`
requests made by the page and synthesizes ranged `206` responses over the
page's MTProto connection. A content script's `fetch` runs outside that
worker's control, so a direct content-script request hits Telegram's web server
without the stream handler and receives an HTML error/redirect (`302`) instead
of file bytes. `content/page-bridge.js` runs in the page's `MAIN` world and
performs the request with `window.fetch`, so Telegram's service worker handles
it exactly like the page's own player.

The bridge is deliberately small: it validates that the URL is same-origin,
returns only the status and a few response headers over `window.postMessage`,
and then transfers body chunks one at a time (`PULL` → `CHUNK` → `DONE`) so
back-pressure and cancellation match a normal `fetch` stream. The content
script keeps using direct `fetch` for `blob:` URLs, because those URLs only
resolve inside the page's own origin and are never intercepted by the service
worker. A ping/pong handshake lets the content script fall back to direct fetch
if the bridge is missing (for example before the extension is reloaded on an
already-open tab). Redirects, 401/403/404 and HTML/JSON responses are mapped
to plain-language "reopen it in the viewer" errors.

Chat navigation uses the same bridge. When the popup asks to open a pending
item that Telegram has virtualized out of the DOM, the bridge calls
`window.appImManager.chats[0].setPeer({ peerId, lastMsgId })`. `lastMsgId` is
the same field Telegram's deep-link router uses, so repeated jumps work even
though `setMessageId` is throttled. The content script then waits for the
bubble to mount and dispatches the click on the element actually under the
click point (Telegram attaches its viewer handler to the inner media element,
not only the attachment box).

### Ranged streaming

Telegram's stream endpoint caps a single response (commonly 2 MB) even when a
larger range is asked for. For each request TeleSave sends
`Range: bytes=<offset>-<offset+4194303>`, reads the `Content-Range` header,
validates that the response starts at `offset`, counts the bytes actually
delivered, and repeats from the new offset until the total is reached. Status
401/403/404 becomes a clear "reopen it in the viewer" message. A 30-second idle
timeout and response-size checks guard against stalled or inconsistent
responses. Each chunk is acknowledged by the offscreen document before the
next one is sent, so memory use stays bounded by the network and disk speed
rather than by buffering the whole file in the content script.

Cancellation aborts the in-flight fetch, waits for the content script's fetch
session to unwind, and discards the offscreen buffer. Retrying starts from
byte 0 as a fresh job under the same job id.

## Media discovery

The content script scans on mutation, on a light interval, and when the popup
asks for page state.

- **Resolved media** come from the open Telegram media viewer: `<video>`
  sources with stream URLs, photo images with `blob:` URLs, and document
  wrappers with direct `a[href]` file links. Resolved records persist in memory
  per chat (the chat key is derived from `location.hash`) so media opened
  earlier stays available in the popup.
- **Pending media** are chat bubbles that look like media (video/photo
  bubbles, attachments, document bubbles) but whose downloadable source is not
  available until the viewer opens them. They are shown in the popup with an
  "Open" tag and "Open in viewer to load" meta text. Telegram Web K
  virtualizes long chats, mounting only the dozen or so bubbles near the
  viewport, so scanning merges newly found bubbles into the retained pending
  map instead of rebuilding it from the current DOM. Pending items discovered
  earlier stay in the list (up to 2,000) and retain their cached poster/preview.
  The popup preserves the chat's actual top-to-bottom order for both pending
  and resolved items: scans record each bubble's DOM position and timestamp,
  with the Telegram message id as a stable fallback for virtualized items.
  Resolving an item in the viewer updates its existing chat card in place,
  matching by bubble mid, poster, or retained pending record even when the
  viewer uses a different thumbnail URL.
  Clicking one sends `TELESAVE_OPEN_PENDING`; mounted bubbles are clicked
  directly, unmounted ones are jumped to through the page bridge, and the popup
  polls until the item resolves. The popup tracks an in-flight loading state
  per pending item, shows an animated bar along the card's bottom edge, and
  ignores repeat clicks on that card until it resolves or the 20-second
  timeout expires.
- **Viewer loading guard**: the video player mounts its poster `<img>` before
  the `<video>` receives a stream `src`. The scanner treats the player as
  video/audio as soon as the player shell exists and never resolves its poster
  as a photo while the real source is loading. Reopening an item with a fresh
  stream URL (Telegram rotates `file_reference`s) updates the existing card in
  place by matching the poster or item, rather than creating a duplicate
  `viewer-*` entry.
- **Viewer buttons** are injected into Telegram's topbar and video controls
  as round Telegram-blue buttons when "Viewer download button" is enabled. They enqueue the current viewer
  media straight from the page. When the viewer exposes no direct source (for
  example a document preview with only a thumbnail), TeleSave clicks
  Telegram's own download control and shows a toast saying so.

Media ids are stable hash-based ids derived from the chat and message/url, so
popup selection survives re-scans. Merging prefers resolved entries over
pending ones for the same message.

## File naming and save locations

`shared/media-utils.js` builds names in this order:

1. explicit file name on the media record,
2. `fileName` inside Telegram's stream URL metadata,
3. the last path segment of an http(s) file URL,
4. a generated fallback such as `Telegram_video_<id>.<ext>`.

Names are sanitized for Windows/macOS/Linux (forbidden characters, reserved
device names, trailing dots/spaces, control characters) and truncated to 170
characters while keeping a short extension. The MIME type is authoritative
for the extension, so a file named `clip.mp4` delivered as `video/x-matroska`
is saved as `clip.mkv`.

| Save location | `chrome.downloads` `filename` | `saveAs` |
| --- | --- | --- |
| Downloads | `<name>` | `false` |
| TeleSave folder | `TeleSave/<name>` | `false` |
| Ask every time | `<name>` | `true` |

`conflictAction: "uniquify"` makes Chrome append `(1)`, `(2)`, … instead of
overwriting existing files.

## Original bytes

Files are always saved exactly as Telegram sends them. `normalizeSettings()`
pins `originalQuality` to `true`, the popup has no quality control, and no
WebP conversion is requested on the download path. The offscreen document
still contains the older optional conversion branch for protocol
compatibility, but the extension never enables it.

## Job lifecycle and UI

Job statuses: `queued` → `fetching` → `saving` → `completed`, with `cancelled`
and `failed` as terminal states. Jobs are kept in `chrome.storage.session` so
the queue survives service-worker restarts; channels are not serializable, so
an in-flight job found active after a restart is failed with a retry action.
Terminal jobs are pruned to the most recent 30. A queue slot stays occupied
from `fetching` through the browser's save hand-off, so at most two jobs are
ever active at the same time and a queued job only starts after a previous save
has reached `completed`, `cancelled` or `failed`.

The action badge shows the number of unfinished jobs (queued, fetching,
saving), or `!` when nothing is active but a job has failed, and is empty
otherwise.

The popup never requires being open for downloads to continue: the service
worker drives the job and the popup just observes. Progress arrives through
`chrome.runtime.onMessage` broadcasts plus refreshes after popup actions.

There is no separate downloads list. Each job is shown inside the media card
with the matching `media.id`: an active job wins over terminal jobs, otherwise
the newest job for that file is shown. Ready cards without a job expose a quick
download button beside the file type tag. The card footer shows the progress
bar, percentage, status text, and actions (Cancel while active; Retry and
Dismiss after cancellation or failure; Show in folder and Dismiss after
success). "Clear finished" in the selection row dismisses every terminal job.
Card footers are keyed by job id and updated in place, and action buttons stay
disabled while their request is in flight, so progress broadcasts cannot
replace a Cancel button between mousedown and mouseup. Cancellation marks the
job `cancelled` immediately, aborts the in-flight fetch or Chrome download, and
discards the offscreen buffer; late chunks are rejected and never reach disk.

## Permissions and privacy

| Permission | Why it is needed |
| --- | --- |
| `downloads` | Save the assembled file and show it in the folder. |
| `storage` | `local`: user preferences. `session`: job queue state. |
| `offscreen` | A hidden extension page that can build Blobs/object URLs and decode images. |
| Host permissions for the three `telegram.org` Web hosts | Let the content script run on Telegram Web and inject the viewer button. |

There is no analytics, no remote code, no third-party server, and no `tabs`
permission. Everything runs locally, and the only network requests are the
browser's own requests to Telegram Web.

## Firefox port notes

Chrome was the first target; everything outside the small browser-API layer is
plain JavaScript and should carry over.

- **Offscreen document**: Firefox has no `chrome.offscreen`. Move Blob assembly
  into a background page (or a hidden extension page opened with
  `windows.create`) and keep the same message protocol.
- **Background context**: use `background.scripts` (event page) or adapt the
  service worker; `importScripts` is worker-only. `chrome.storage.session` is
  available in Firefox 115+.
- **Downloads**: `browser.downloads.download` exists, but subfolder paths,
  `saveAs` and `conflictAction` handling differ slightly; verify the
  `TeleSave/` path and the `ask` flow. `downloads.show` is not supported on all
  platforms.
- **Content script and page bridge**: `browser.runtime.sendMessage` returns
  promises, so the callback/`sendResponse` code paths need the usual
  promise-based shim or a tiny `chrome` → `browser` wrapper. Firefox does not
  use the `world: "MAIN"` manifest key; inject the page bridge with a script
  element or `wrappedJSObject`/`cloneInto` messaging. Blob URL fetching works
  the same.
- **Manifest**: Firefox MV3 uses `browser_specific_settings.gecko.id` and
  optional `optional_host_permissions`; the content-script matches and host
  permissions stay the same.

## Tests

- `tests/unit/media-utils.test.mjs` — Node's built-in test runner over every
  shared helper.
- `tests/e2e/extension.spec.js` — Playwright loads the real unpacked extension,
  serves `tests/fixtures/telegram-mock.html` under the real
  `https://web.telegram.org` origin via request routing, and emulates Telegram's
  capped ranged stream endpoint. Covers discovery, selection, range streaming
  with byte-for-byte checks, original photo bytes, per-card download
  states, save folders, inline viewer buttons, native fallback,
  cancellation/retry, failures and dismissal, the two-job concurrency limit,
  the disconnected state, virtualized
  bubble retention and reopening unmounted items through the page bridge,
  delayed video sources not resolving as photos, refreshed stream URLs, and
  HTML/redirect stream errors.
- `tests/e2e/preview.spec.js` — exercises the preview shim states (connected,
  pending, empty, unreachable, no tab, other site, sample jobs) and popup
  keyboard/settings behaviour without loading the extension.

The harness switches Chromium back to its native download handling with
`Browser.setDownloadBehavior: { behavior: "default" }` after launch, because
Playwright's default test download mode renames downloaded files to GUIDs and
would hide the real file name and `TeleSave/` subfolder.
