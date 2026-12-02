# ByeBot Extension

> **Say goodbye to AI slop on YouTube.** Community-driven labels and filtering for YouTube videos, Shorts, and channels across desktop (`www.youtube.com`) and mobile (`m.youtube.com`).

This repository contains the **open-source browser extension** (Manifest V3) for Chrome, Brave, Edge, and Firefox. It connects to the hosted ByeBot API (`https://byebot-backend.ronaldzav.workers.dev`) and sign-in portal (`https://byebot.org/login`).

---

## Features

- **Anonymous Browsing & Filtering:** No account is required to hide or mark flagged AI videos and channels.
- **Flexible Display Modes:**
  - **Regular videos:** *Hide videos* (removes flagged cards cleanly from feeds), *Mark only* (shows thumbnail badges: `IA`, `!`, or `✓`), or *Off*.
  - **YouTube Shorts:** *Skip AI Shorts* (automatically advances past flagged Shorts), *Mark only*, or *Do nothing*.
- **Community Reporting & Voting:** Optional Google Sign-In lets you report AI-generated videos with specific reasons (`ai_video`, `ai_voice`, `ai_thumbnail`, `ai_script`, `ai_images`, `mass_produced`, `other`) or vote a video as human-made.
- **Train YouTube's Algorithm:** When reporting a video as AI, ByeBot can automatically trigger YouTube's native **"Don't recommend channel"** menu action on supported views.
- **Clear Attribution:** Distinguishes between community-reported statistics and channels manually classified by the ByeBot team for automated/AI content patterns.
- **Desktop & Mobile YouTube:** Supports `www.youtube.com` and `m.youtube.com` across Home feeds, search results, watch pages, channel headers, three-dot menus, and Shorts.
- **Multi-Language UI:** Automatically follows YouTube's interface language (`en`, `es`, `pt`, `hi`, `fr`).

---

## Privacy

- **Zero watch-history tracking:** When browsing YouTube, the extension only sends public channel handles/IDs and video IDs visible on the current page to look up labels.
- **Optional authentication:** Signing in via `https://byebot.org/login` is only needed to submit or manage votes. The extension stores only the session token returned by the auth bridge in `storage.local`.
- **Account deletion:** You can delete your ByeBot account and all submitted votes anytime from the extension popup.
- Read the full policy at [byebot.org/privacy](https://byebot.org/privacy).

---

## Build & Load Locally

ByeBot is written in plain JavaScript, CSS, and HTML—no bundler, transpiler, or minifier is used. Node.js is only used by [`scripts/build.mjs`](scripts/build.mjs) to copy files and generate browser-specific `manifest.json` files (Chrome uses `background.service_worker`, while Firefox uses `background.scripts` and `browser_specific_settings`).

```bash
node scripts/build.mjs
```

This generates two ready-to-load folders:

- **Chrome / Brave / Edge:**
  1. Open `chrome://extensions` and enable **Developer mode**.
  2. Click **Load unpacked** and select `dist/chrome` (or the repository root, whose `manifest.json` is Chrome-compatible).
- **Firefox (140+ Desktop / 142+ Android):**
  1. Open `about:debugging` → **This Firefox**.
  2. Click **Load Temporary Add-on…** and select `dist/firefox/manifest.json`.
  *(Temporary add-ons stay loaded until Firefox restarts; permanent installation requires signing through addons.mozilla.org.)*

---

## Project Structure

```text
extension/
├── manifest.json          # Base MV3 manifest (Chrome-compatible)
├── icons/                 # Extension icons (16, 32, 48, 128)
├── scripts/
│   └── build.mjs          # Generates dist/chrome and dist/firefox
└── src/
    ├── background.js      # Service worker / background script & API client
    ├── youtube.js         # YouTube DOM scanner, badges, Shorts & report UI
    ├── youtube.css        # Extension styles injected into YouTube
    ├── i18n.js            # Translations (en, es, pt, hi, fr)
    ├── popup.html/css/js  # Toolbar popup settings & account controls
    └── login-bridge.js    # Relays session token from byebot.org/login
```

---

## CI & Releases

[`.github/workflows/build.yml`](.github/workflows/build.yml) runs syntax checks (`node --check`) and builds `byebot-chrome-<version>.zip` and `byebot-firefox-<version>.zip` on every push and pull request. Pushing a Git tag matching `manifest.json`'s version (e.g. `v0.2.0`) automatically creates a GitHub Release with both packages attached.

---

## Support & Links

- Website: [byebot.org](https://byebot.org)
- Help & Appeals: [byebot.org/help](https://byebot.org/help)
- Privacy Policy: [byebot.org/privacy](https://byebot.org/privacy)
- Bug Reports: [GitHub Issues](https://github.com/byebot-org/extension/issues)
