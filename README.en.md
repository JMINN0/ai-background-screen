# AI Virtual Screen — let an AI use another screen while your phone stays yours

Let an AI **operate the phone in the background without taking your screen**.

Three packages: a display you cannot see (runs any app), a browser controller (drives pages without touching the screen), and a capsule that lets you peek at what the AI is doing.

English ｜ [中文](README.md)

> **Status: experimental (v0.9.6).** The core pipeline works and has been measured, but the known issues at the bottom are still open. **Not recommended for general use yet.**

---

## 0.9.6 fixes and single-player 3D check (2026-12-25)

- **Six fixes from `30804d7` (0.9.6 release prep)**: MCP `initialize.serverInfo.version` now reads `package.json` dynamically (fallback `0.0.0`); the hidden-overlay hint no longer suggests `com.android.settings` and uses `com.android.calculator2` / `com.android.calendar`; `hwc` descriptions and the stale `ProbeActivity` comment now state that the current build does not write global `debug.sf.enable_hwc_vds`; `vdisplay_open` additionally allows only the exact literal `about:blank` (still rejects `file://`, `javascript:`, `content:`); `vdisplay_launch` supports validated+escaped `extras`; `overlay/build.sh --install` exits on install failure without automatically uninstalling `com.dsh.overlay`.
- **Measured on RedMagic NX809J / Android 16 (single-player, L0)**: `com.mojang.minecraftpe` rendered its 3D title screen directly on a landscape `1592×720` virtual display with `debug.sf.enable_hwc_vds=0` default composition: about **60.2 FPS** (ANGLE / Vulkan 1.4.295, **0** EGL/Vulkan errors), cold start about **10.31s**, screenshot about **56ms**.
- **Limits**: this is one device's measurement; other 3D / OpenGL / Vulkan games still depend on the ROM's default composition and are not guaranteed. Online games with anti-cheat libraries such as `libanogs` / `libnesec` / `libtersafe` are **still not recommended** on the virtual display because virtual-display/ADB traits are exposed and account risk is real.

## 0.9.5 quick facts (measured on RedMagic NX809J, Android 16 / API 36)

- **Tool surface**: **49 tool specs**, of which the MCP server exposes **47** (it hides `vdisplay_stream` and `vdisplay_stream_stop`). `VD_TOOL_PROFILE=core` exposes only **13** core tools and cuts the schema by about **53%**; the default `full` profile exposes 47. `vdisplay doctor` is a local CLI command, **not** an extra MCP tool.
- **Read-only doctor**: `DSH_ADB_TARGET=127.0.0.1:5555 node screen/bin/vdisplay.mjs doctor` (or `vdisplay doctor` after install; `--json` supported). It checks Node >=22.19 or >=24, adb + target, SDK >=31, `ADD_TRUSTED_DISPLAY`, ffmpeg / ffprobe / ImageMagick `convert` / python3 + OCR module, the five bundled asset files and their byte sizes, installed `com.dsh.overlay` version, leftover `/sdcard/dsh-*.png` / `vd-timeline-*.png`, and `VD_TOOL_PROFILE`. Missing optional tools are reported as warnings with degraded features and fix commands, never as crashes. It never starts the daemon, deletes files, or changes the device.
- **Empty screen stays empty**: `vdisplay_start` without `pkg` does **not** auto-restore or randomly launch an app; pass `pkg` or call `vdisplay_launch` explicitly. `vdisplay_stop` no longer saves an app-restore list.
- **Shots are isolated**: host-side files live under `~/.dsh/plugin-screen/shots/` (`frames/`, `bursts/`), or `VD_SHOTS_DIR` (never `/`, `/sdcard`, `/storage/emulated`). Device-side temporary files live only under `/data/local/tmp/dsh-shots/` and are deleted in `finally`. Auto-cleanup keeps frames for 24h / 200 files / 80MB and bursts for 7 days / 300 sets / 200MB; `pinned:true` opts a shot/burst out of automatic cleanup.
- **Humanization modes**: `vdisplay_input` accepts `human: "auto" | "on" | "off"`. `auto` = fast L0/L1 and automatic humanization for L2+; `on` = force humanization even on L0/L1; `off` = disable humanization rhythm only and **never** bypasses L3/L4 `forbid` / `readOnly` blocks. **Android injection boundary**: app-level code can shape timing, trajectory, pressure and duration, but it cannot forge system-owned `isTrusted` flags, touch area/real device properties, or `deviceId`; high-risk apps still need real-device human confirmation. Batch 1 short waits apply only to L0/L1 + `human:auto/off` + no explicit `settleMs`; **L2+ humanization timing is not compressed**.
- **Overlay (new)**: unified 14dp corners / 2dp inset / 2.5dp stroke; collapsed state uses 2-character status words (待机/操作/等待/完成/异常/重连) that fit 117px without ellipsis; working uses a brighter cyan comet-flow edge; handle is a subtle bottom-right arc; startup/port Toast notifications are removed.
- **Bundled binaries**: `screen/assets/` ships `displayhost.dex`, `framesrv.dex`, `scrcpy-server.jar`, `overlay/ai-overlay.apk`, `risk.json`; no build is required at runtime. Overlay builds require `DSH_OVERLAY_STORE_PASS` (no hardcoded default; the script errors without it and never prints the value).
- **ADB target env**: unified precedence is **`DSH_ADB_TARGET` > `ADB_TARGET` > state port from `$DSH_HOME/plugin-adb/state.json` > `127.0.0.1:5555`**.
- **Batch 1 performance (CLI/daemon end-to-end, calculator2 only, L0)**:

| Scenario | Before | After Batch 1 |
|---|---:|---:|
| `vdisplay_shot` default 540 JPEG | 1464.5ms | **94.5ms** (framesrv `/frame.jpg`; strict `displayId` check; PNG/region/crop/mismatch fall back to screencap) |
| `vdisplay_input` tap, no burst | 1697.3ms | **600.8ms** (warm consecutive 453.0ms) |
| `vdisplay_input` tap, auto 9-grid | 3105.7ms | **1447.0ms** |
| `vdisplay_text` first / warm / same-frame | 2845.9 / 1310.7 / 1879.2ms | **1931.0 / 1073.3 / 395.6ms** (OCR still uses PNG: 720 JPEG was 12 lines vs 17 PNG, so not enabled) |
| `vdisplay_start` cold start (overlay / headless) | 13990.3ms* / 11881.9ms | **11455.4ms / 9325.9ms** |

> *The overlay baseline run hit a self-check false negative (`Surface: shown=false`) and is not a clean control. Cold starts vary with DisplayHost `/create` (~5–6.5s) and device state. The Batch 1 numbers are local measurements on the test device, not a guarantee for other models.

---

## 1. What this is

The usual approach is "screenshot → look at it → compute coordinates → tap the screen". Slow, easy to miss, and it interrupts whatever you were doing.

This project creates a **virtual display that is never drawn on the physical screen**, launches apps onto it, and lets the AI operate there.

| | The screen you see | This screen |
|---|---|---|
| Visible to the user | yes | **no** (never drawn on the physical panel) |
| Steals focus | yes | **no** (`FLAG_OWN_FOCUS`) |
| Steals the keyboard | yes | **no** (IME focus stays on your main screen) |
| Which apps | — | any app (WeChat, Xiaohongshu, games, Settings…) |
| When you want to watch | — | tap the capsule to see the live frames |

Measured: the AI browsed Xiaohongshu, read comments and paged through notes on the virtual display while the main screen stayed yours, and the keyboard was never taken away.

---

## 2. Three packages, one job each

Packages are split by **which subsystem they run in**:

| Package | Type | Does | Installed into |
|---|---|---|---|
| `screen/` | Cordis plugin | creates the virtual display that the user does not see, launches apps, taps, screenshots, streams | the profile (registers tools) |
| `web/` | Cordis plugin | drives the browser over CDP: read the DOM, click, fill, screenshot | the profile (same) |
| `watch/` | dsh-go native plugin | the capsule above the composer and the frame panel | `$DSH_HOME/dsh-go/plugins/` (draws app UI) |

**What they share**: all three let the AI work in the background without interrupting what you are doing.

- `screen/` covers **native apps** (WeChat, Xiaohongshu, games) — they expose no debugging interface, so they have to be launched onto a virtual display
- `web/` covers **web pages** — Chromium has CDP built in, so reading the DOM beats guessing coordinates from screenshots
- `watch/` is **your window** — tap it when you want to see what the AI is up to

**Why `web/` lives here instead of its own repository**: browser automation is a very common need; a separate repo would just be another address with no independent value. It is the same kind of thing as `screen/` (background operation, no screen stealing), so it is easier to find here.

**Why `watch/` cannot merge into `screen/`**: the app only loads native plugins to draw UI, and the engine only loads Cordis plugins to register tools. "AI works in the background while you can watch" needs both.

**Choosing between `screen/` and `web/`**:

| What you need to operate | Use |
|---|---|
| web pages (log in, fill forms, click, read) | `web/` — faster and more accurate |
| native apps (WeChat, TikTok, Xiaohongshu, games) | `screen/` — launch onto the virtual display |
| just fetch page text (no clicking) | **neither**; the built-in `web_fetch` is enough |

> DSH ships `web_search` / `web_fetch`, which only fetch text — **no clicking, no forms, no login**. You need `web/` only when interaction is required.

## 3. Install

### Prerequisites

1. **adb must work** — hard dependency; `screen` uses it for everything.
   ```bash
   apt-get update && apt-get install -y android-tools-adb
   adb connect 127.0.0.1:5555
   adb -s 127.0.0.1:5555 shell echo ok   # must print ok
   ```
   If that fails, follow the pairing steps in [android-adb-direct](https://github.com/JMINN0/android-adb-direct).

2. **The phone needs `ADD_TRUSTED_DISPLAY`**
   ```bash
   adb shell dumpsys package com.android.shell | grep "ADD_TRUSTED_DISPLAY: granted=true"
   ```
   No output means this device cannot create the display (Pixel and some Android 15 builds lack it).

3. **`ffmpeg`** for the streaming transcode (and `ffprobe`, ImageMagick `convert`, `python3` + rapidocr for full functionality):
   ```bash
   apt-get update && apt-get install -y ffmpeg imagemagick python3
   pip install rapidocr-onnxruntime   # optional: OCR for vdisplay_text
   ```
   Run the read-only doctor before configuring the client:
   ```bash
   DSH_ADB_TARGET=127.0.0.1:5555 node screen/bin/vdisplay.mjs doctor
   ```
   Target env precedence is `DSH_ADB_TARGET` > `ADB_TARGET`; missing optional dependencies only degrade the related features.

### Install from npm (recommended)

```bash
dsh plugin --profile web add ai-background-screen   # the virtual display (current 0.9.6)
dsh plugin --profile web add android-adb-direct     # in-phone adb, optional (current 0.2.0)
```

> The npm package `ai-background-screen` **is** this repo's `screen/` package — no clone needed.
> The old package name `offscreen-android` (0.1.2) is deprecated: "renamed to ai-background-screen".
> `web/` and `watch/` are not on npm yet, so install those from a local clone (below).
>
> **Do not install the repository root.** Its `package.json` is `offscreen-android@0.1.0`
> with `"private": true` — it is only the pnpm workspace root and is never published.
> The real published package is `ai-background-screen` (= `screen/`, 0.9.6).

### Install `screen/` from a local clone

```bash
git clone https://github.com/JMINN0/ai-background-screen.git
cd ai-background-screen
dsh plugin --profile web add ./screen
```

### Install `web/` (browser control, optional)

```bash
dsh plugin --profile web add ./web
```

**Only install it if you need to operate web pages.** It requires the browser to already be running (it never launches the browser itself, so it cannot interrupt you).

### Install `watch/`

```bash
# It must live in the dsh-go plugin directory, otherwise the capsule never appears.
# Putting it in the wrong place does not error -- it just does nothing.
mkdir -p "$HOME/.dsh/dsh-go/plugins"
cp -r "$(pwd)/watch" "$HOME/.dsh/dsh-go/plugins/local-screen-watch"
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-screen-watch
```

### Restart the engine

In the app: **Settings → Engine → Restart engine**.

### Verify

```bash
python3 -c "
import json
d=json.load(open('$HOME/.dsh/profiles/web/package.json'))
b=d['dsh']['profile']['bundles']
print('screen:', 'ai-background-screen' in b)
print('web   :', 'dsh-go-plugin-web' in b)   # only if you installed web
print('watch :', 'local-screen-watch' in b)"

grep -i "apply failed" "$HOME/.dsh/dsh-app/diagnostics.md" | grep -E "screen|watch" || echo "no load errors ✅"
```

Then ask the agent to run `vdisplay_status`. A capsule reading "AI 未操作" should appear above the composer.

---

## 4. For an AI installing this (read this section)

This repository contains **three packages**. If you dropped them in the wrong place, use this table:

| Package | How to recognise it | Correct location |
|---|---|---|
| `screen/` | `package.json` has a `dsh.bundle.patch` field | `dsh plugin --profile web add ./screen` |
| `web/` | `package.json` has a `dsh.bundle.patch` field | `dsh plugin --profile web add ./web` |
| `watch/` | `package.json` has a `dshGo` field | **must** go into `$DSH_HOME/dsh-go/plugins/<name>/`, then `dsh plugin add` that path |

**The test**: look for `dshGo` in `package.json`.
- present → native plugin (draws UI); **do not `add` it straight from the repo**, copy it into `dsh-go/plugins/` first
- absent → Cordis plugin; `add` the directory directly

**Symptom of a wrong install**: no error, but either the capsule never appears (native half not loaded) or the agent reports no `vdisplay_*` tools (Cordis half not loaded).

---

## 5. Tools

> **This table is a subset: the 10 most-used of the 49 tool specs** in `screen/`; MCP exposes **47** of them, and `VD_TOOL_PROFILE=core` exposes **13** core tools (~53% smaller schema).
> The complete list (all 49, with parameters) is in the [Chinese README](README.md), section 6.

| Tool | Purpose |
|---|---|
| `screen_modes` | lists the available approaches with their costs |
| `vdisplay_start` | create a private virtual display |
| `vdisplay_launch` | launch an app onto it; default `mode:"move"` does not force-stop, `mode:"fresh"` restarts; rejects when the app is the main-screen foreground |
| `vdisplay_input` | inject tap / swipe / text / key into the display |
| `vdisplay_shot` | screenshot the display, returns a local file path |
| `screen_shot_main` | screenshot the main display (read-only) to check you did not disturb the user |
| `vdisplay_status` | display state, what is running on it, main-screen focus |
| `vdisplay_stop` | destroy the display |
| `vdisplay_stream` | push frames as 2fps JPEG to the capsule (about 0.30 core) |
| `vdisplay_stream_stop` | stop streaming |

### `web/` provides ten tools (browser control)

| Tool | Purpose |
|---|---|
| `web_browser` | view or switch the target browser (Edge / Chrome / Nubia, Edge by default) |
| `web_ensure` | check and repair the CDP channel; does **not** launch the browser by default |
| `web_open` | open a tab, returns `targetId` |
| `web_attach` | take over a tab the user already has open (**no navigation, no reload** — keeps the login state) |
| `web_tabs` | list every tab and mark which ones the plugin opened |
| `web_read` | read page text from the DOM (no image tokens) |
| `web_click` | click by CSS selector or visible text |
| `web_fill` | fill a field with per-character `dispatchKeyEvent` (Shift pairs included), so React/Vue see the keys |
| `web_shot` | screenshot |
| `web_close` | close only the tabs it opened |

> The browser must already be running. The plugin **never** launches it — you may have just closed it, and waking it would interrupt you and overwrite the browser's session-restore record (this actually happened).

---

## 6. Typical usage

```
1. vdisplay_start {}                                  → displayId=81
2. vdisplay_launch { pkg: "com.xingin.xhs", activity: ".index.v2.IndexActivityV2" }
3. vdisplay_shot {}                                   → ~/.dsh/plugin-screen/shots/frames/…_shot.jpg, open with read_image
4. vdisplay_input { kind: "tap", x: 360, y: 1042 }
5. vdisplay_input { kind: "key", key: "KEYCODE_BACK" }
6. vdisplay_stop {}
```

**To watch live**: `vdisplay_stream { fps: 2, width: 360 }`, then tap the capsule above the composer.

**Operating a web page** (use `web/`, far faster than the virtual display):

```
1. web_ensure {}                                          → channel ready
2. web_open { url: "https://example.com" }                → targetId: "ABC123"
3. web_read { targetId: "ABC123" }                        → page text
4. web_click { targetId: "ABC123", text: "Sign in" }
5. web_fill { targetId: "ABC123", selector: "#user", text: "xxx" }
6. web_close {}
```

---

## 7. Known issues (why this is still experimental)

| Issue | Current state | Impact |
|---|---|---|
| **Typing works only in some apps** | `input text` works in Settings and standard fields; custom-drawn search boxes (e.g. JD) ignore it | use `vdisplay_input { kind: "paste", text: "…" }` (clipboard + `KEYCODE_PASTE`, works with Chinese) |
| **Clipboard paste works** | `vdisplay_input { kind: "paste" }` writes the clipboard and sends `KEYCODE_PASTE`; it also does not raise the IME | this is the preferred way to type Chinese; very few self-drawn fields still ignore it |
| **Deep links are unreliable** | both attempts on Xiaohongshu were rejected (`SecurityException: not exported`) | luck, not a strategy |
| **A CLI call creates its own display** | each node process builds a display and it dies when the process exits | must be driven from a resident process or from inside the plugin |
| **Reading the screen is now fast, but OCR/model first load is not** | after 0.9.5: `vdisplay_shot` 94.5ms, `vdisplay_input` 453–601ms without burst / 1.45s with 9-grid, cold start 9.33–11.46s on the test device; first OCR call loads the Python model | rapid interaction is feasible after startup; L2+ humanization timing is intentionally not compressed |
| **Each screenshot costs ~1.1k tokens** | and stays in context permanently | long tasks fill the context |
| **Coordinate taps can silently fail** | post-action verification added (returns `ok:false` when nothing changed). An earlier figure for the failure rate was withdrawn as unsound and is not restated here | read the return value |
| **Verified on one device only** | nubia NX809J / Android 16 | other models untested |

---

## 8. Known limits (by design)

| Limit | Reason |
|---|---|
| needs `ADD_TRUSTED_DISPLAY` | some models lack it, and the display cannot be created |
| no soft keyboard on the virtual display | `display_ime_policy=hide`, so your keyboard is never taken |
| cannot forge system input attributes | `human` changes rhythm/trajectory/pressure but `isTrusted`, touch area/real device properties, and `deviceId` are system-owned |
| the display dies with its process | by design, nothing is left behind |
| cannot read other apps' `/data/data` | SELinux, no root |
| idling display costs ~0.28 core | 2fps streaming adds ~0.02 core |
| `web/` cannot create a tab while the browser is backgrounded | Android restriction; the plugin never opens a window behind your back, it returns `needsUserConfirm` |
| `web/` cannot drive two Chromium browsers at once | they contend for the same `chrome_devtools_remote` socket |

---

## 9. How it works

```
screen/ (Cordis plugin, inside the engine)
  ↓ drives scrcpy-server's new_display
DisplayManager.createNewVirtualDisplay(OWN_CONTENT_ONLY | OWN_FOCUS | TRUSTED)
  ↓ never drawn on the physical panel, never takes focus
virtual display (dynamic displayId)
  ↓ am start --display, input -d, screencap -d
target app

watch/ (native plugin, inside the app)
  ← fetches one frame every 500ms from screen's loopback HTTP endpoint
  → draws the capsule / panel above the composer
```

`web/` is an independent path:

```
web/ (Cordis plugin)
  ↓ adb forward tcp:<random port> localabstract:chrome_devtools_remote
the browser's DevTools socket
  ↓ speaks CDP over WebSocket
read/write the DOM, click, fill, screenshot -- the screen is never touched
```

`screen/` uses neither accessibility nor a public overlay display (that one covers the screen, eats touches and takes the IME).

---

## License

MIT. See [LICENSE](LICENSE).
