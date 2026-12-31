# TeleSave

[![Star TeleSave](https://img.shields.io/github/stars/cosmicqbit/telesave?style=for-the-badge&logo=github&label=Star%20TeleSave&color=1f883d)](https://github.com/cosmicqbit/telesave)

![TeleSave](docs/header.png)

TeleSave is a free, open source Chrome extension (Manifest V3) for saving photos, videos, and restricted media from Telegram Web. It saves the original bytes, including media you can view in Telegram's media viewer but cannot normally download.

If TeleSave is useful to you, please **[star the repo](https://github.com/cosmicqbit/telesave)**. It helps others find it.

## Features

- Lists media in the current chat in chat order, with thumbnails, sizes, types, durations, and multi-select.
- Opens pending items in Telegram's viewer and resolves them into downloadable files.
- Adds TeleSave buttons to Telegram's media viewer. This can be disabled in settings.
- Fetches files from Telegram's own endpoints and saves them without re-encoding.
- Runs up to two downloads at once, with progress, cancel, retry, dismiss, and show in folder actions on each row.
- Saves to Downloads, a TeleSave folder, or a location chosen each time.
- Runs locally. No analytics, no external servers, and no remote code.

## Install

Requires Chrome 116 or newer.

1. Download the latest zip from [Releases](https://github.com/cosmicqbit/telesave/releases/latest) and unzip it.
2. Open `chrome://extensions`.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the unzipped folder containing `manifest.json`.
5. Pin **TeleSave** to the toolbar.

No Chrome Web Store listing is needed. You can also clone the repository and load the repository folder directly, or build a zip with `npm run package`.

## Usage

1. Open [Telegram Web](https://web.telegram.org/) and sign in.
2. Open a chat and click the **TeleSave** toolbar icon.
3. Rows marked **Open** do not have a source yet. Click one to open it in Telegram's media viewer. TeleSave then picks up its real name, size, and download URL.
4. Select files, choose a save location in the gear menu if needed, then click **Download selected**. You can also use the download button on a single row.
5. Progress, errors, and actions appear on each file's row. You can close the popup while downloads continue.

### Settings

Open the gear menu to change the save location or hide the inline viewer button. Files are always saved exactly as Telegram sends them.

## Permissions

| Permission | Purpose |
| --- | --- |
| `downloads` | Save files and show them in the folder. |
| `storage` | Store preferences and the temporary download queue. |
| `offscreen` | Assemble downloaded chunks into a Blob before saving. |
| Host access to `web.telegram.org`, `webk.telegram.org`, `webz.telegram.org` | Discover media and download from Telegram Web. |

TeleSave does not request tabs, history, cookies, or access to any other site.

## Privacy and limitations

Everything runs locally in your browser. Settings and the download queue stay in Chrome storage, and TeleSave only contacts Telegram Web. No data is sent anywhere else.

TeleSave only saves media your signed-in Telegram session can already view. It does not bypass passwords, decrypt protected content, or unlock media you cannot access. Telegram Web is not an official API, so future Telegram redesigns may require updates. Save only media you are permitted to access.

TeleSave is not affiliated with or endorsed by Telegram.

## Development

Requires Node.js 20+, npm, and Playwright Chromium.

```sh
npm install
npx playwright install chromium
npm test
npm run check
npm run package
npm run screenshot
```

Runtime code has no dependencies and no build step. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design and [docs/screenshot-popup.png](docs/screenshot-popup.png) or [docs/screenshot-downloads.png](docs/screenshot-downloads.png) for larger screenshots.

Open `popup/popup.html?preview=1` to view the popup without loading the extension. The preview shim is development only and stays inert inside the extension.

## Star history

[![Star History Chart](https://api.star-history.com/svg?repos=cosmicqbit/telesave&type=Date&v=2)](https://star-history.com/#cosmicqbit/telesave&Date)

## License

MIT. See [LICENSE](LICENSE).
