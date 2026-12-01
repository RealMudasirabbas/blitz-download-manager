# Blitz: a fast download manager for Windows

[![tests](https://github.com/RealMudasirabbas/blitz-download-manager/actions/workflows/test.yml/badge.svg)](https://github.com/RealMudasirabbas/blitz-download-manager/actions/workflows/test.yml)

<img src="build/icon.png" width="96" align="right" alt="Blitz icon" />

An IDM-style download manager: a desktop app that lives in the tray, a progress window for each download, a speed limiter, a scheduler, file categories, a video grabber for the browser, and a command-line tool. The engine is plain Node.js with no runtime dependencies. The desktop app uses Electron.

The icon is a lightning bolt split into four coloured segments: one download split into parallel connections.

## Why it's fast
- **Multi-connection downloads:** each file is split into parts (8 by default, up to 32) that download in parallel with HTTP Range requests, written straight into a preallocated file. Test: 200 MB from a server that limits each connection to ~1.5 MB/s downloaded at **10.8 MB/s** with 8 connections.
- **Dynamic segmentation:** when a connection finishes its part, it takes half of the largest part still downloading, so no connection sits idle at the end.
- **Robust:** each connection retries with backoff, connections that go silent time out after 30s, and the tool checks that the file on the server hasn't changed.

## Features
| | |
|---|---|
| **Runs in the background** | Starts hidden in the tray when Windows starts; closing the window keeps downloads running |
| **Downloads hidden in the tray** | Hide a progress window (or turn off progress windows) and the download keeps going. The tray icon shows a live progress bar, hovering shows each download's progress, and right-click lists downloads so you can reopen one |
| **Progress window** | IDM-style: transfer rate, time left, a per-connection map and list, **Speed limiter** and **Options on completion** tabs |
| **Speed limiter** | For each download, and a total limit for all downloads |
| **Scheduler** | "Download later" + a start time, an optional stop time (windows can cross midnight) and chosen days |
| **Categories** | Video, Music, Documents, Compressed, Programs, Images; files are saved into matching sub-folders |
| **When done** | Open the file or show it in its folder; after all downloads: sleep or shut down (60 seconds to cancel) |
| **Video streams** | HLS (.m3u8) and DASH (.mpd). Pick the quality (2160p / 1080p / 720p…) from the in-page button. Separate video and audio tracks are downloaded and joined into one MP4 with FFmpeg (no re-encoding) |
| **Clipboard watching** | Copy a download link anywhere and Blitz offers to download it (toggle in the tray menu) |
| **Batch downloads** | `photo[001-120].jpg`, `ep[1-10:2].mp4`, `part-[a-e].zip`; the Add dialog shows how many links a pattern makes |
| **Checksum verification** | Paste the SHA-256 / SHA-1 / MD5 a site publishes; Blitz checks the file after downloading (or later from the details panel) |
| **Pause / resume** | Including after a reboot. On resume, `If-Range` makes sure the file on the server hasn't changed, so old and new versions are never mixed |
| **Refresh link** | When a temporary link expires mid-download, open the website and click download again: Blitz catches the new link and continues where it stopped (or paste a new link). The new link must give the **same file**: same size, and a piece already downloaded is re-fetched and compared byte for byte |
| **Browser extension** | Captures browser downloads before Chrome's "Save as" dialog, adds a "Download this video" button on videos, right-click "Download with Blitz". Forwards cookies and the referrer, so downloads that need a login work |

### What the video grabber will not do
- **YouTube is not supported.** Its streams are deliberately protected and downloading them breaks YouTube's terms.
- **DRM / encrypted streams** (Netflix, Prime, encrypted HLS) are detected and refused.
- **Live streams** are not supported.
- **DASH** streams download through FFmpeg on one connection and restart if paused (HLS uses several connections and resumes).

## Install
Run `release/Blitz-Setup-<version>.exe`. It installs for the current user (no admin prompt) and adds Start-menu and desktop shortcuts. Uninstall it from Windows Settings, Apps.

Then add the browser extension (Chrome / Edge):
1. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
2. Click **Load unpacked** and select the `extension` folder (in the installed copy: `resources\extension` inside the install folder).

## Develop

```bash
npm install
npm run app        # run the desktop app from source
npm run installer  # build release/Blitz-Setup-<version>.exe
npm run dist       # unpacked build to try without installing: release/win-unpacked/Blitz.exe
npm start          # no desktop app: the UI opens in your normal browser
npm test           # 30 tests: engine, speed limiter, HLS/DASH + FFmpeg joining, queue, categories, scheduler, batch, checksums, link refresh
node src/cli.js <url> [-o folder] [-c connections] [-n filename]   # command line
```

Icons are drawn in code: `node scripts/preview-icons.js` renders all designs to `build/icon-options.png`, and `node scripts/make-icon.js [design]` builds the app icon.

## Third-party software
Blitz bundles **FFmpeg** (via the `ffmpeg-static` package) as a separate program for joining video and audio tracks. FFmpeg is licensed under the GPL; its licence ships next to it as `ffmpeg.exe.LICENSE`, and its source is available at https://ffmpeg.org. Blitz's own code is MIT.

## Security
The local API listens only on `127.0.0.1:9615`. It rejects requests whose Host header isn't local (DNS rebinding) and changes requested from other websites (only the app, its UI and the extension are allowed). Request headers such as cookies are never sent to the UI.

## Layout
```
src/downloader.js   engine: probing, segmentation, workers, pause/resume
src/hls.js          HLS playlist parser + stream downloader
src/limiter.js      token-bucket speed limiter
src/dash.js         DASH downloads through FFmpeg
src/ffmpeg.js       FFmpeg helpers: join tracks, probe streams
src/batch.js        batch patterns: photo[001-120].jpg
src/checksum.js     checksum parsing + file hashing
src/scheduler.js    scheduler rules (pure, testable with any clock)
src/categories.js   file type -> category
src/manager.js      queue, persistence, settings, scheduler, events
src/app-server.js   HTTP API + live updates (SSE) + static UI
src/server.js       headless mode (npm start)
src/cli.js          terminal downloader
electron/           desktop app: window, tray, notifications, progress windows, autostart
public/             UI (main window + progress window)
extension/          Chrome/Edge extension: download capture + video grabber
scripts/            icon designs and generator
test/               tests against local test servers
```
