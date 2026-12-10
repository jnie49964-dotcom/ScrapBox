<div align="center">
  <img src="public/logo.png" alt="ScrapBox Logo" width="84" height="84" />
  <h1>ScrapBox</h1>
  <p>
    <a href="README.md">简体中文</a> · <strong>English</strong> · <a href="https://jnie49964-dotcom.github.io/ScrapBox/">Official Website</a>
  </p>
  <p>
    <a href="https://github.com/jnie49964-dotcom/ScrapBox/releases/latest/download/ScrapBox-Setup-v0.5.4.exe"><img src="https://img.shields.io/badge/Windows_x64-Download_Setup_v0.5.4-e05a2b?style=for-the-badge&logo=windows" alt="Download Installer" /></a>
    <a href="https://github.com/jnie49964-dotcom/ScrapBox/releases/latest"><img src="https://img.shields.io/badge/Release-v0.5.4-22262e?style=for-the-badge&logo=github" alt="Release v0.5.4" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-PolyForm_Noncommercial_1.0.0-3b4252?style=for-the-badge" alt="License" /></a>
  </p>
</div>

---

## Overview

**ScrapBox** is a native Windows companion client for *Rust* built on Rust and WebView2. It consolidates **stateless Rust+ pairing and WebSocket relay**, a **non-intrusive Win32 native minimap overlay**, **hybrid local/cloud neural translation (powered by ScrapBox-MT v6.0)**, **bidirectional in-game chat translation & squad telemetry**, a **75-song built-in Rust instrument MIDI player**, and **player 5-axis telemetry charts & match archives** into one standalone binary—operating strictly via official Rust+ protocols without touching game memory or processes.

---

## Key Capabilities

| Module | Technical Summary |
| :--- | :--- |
| **Stateless Rust+ Relay & Multi-Server Vault** | Provides cloud SSE pairing relay, one-click Chrome extension pairing, and automatic WebSocket fallback for restricted networks, paired with startup auto-connect, exponential-backoff reconnect, and isolated per-server credential storage. |
| **Non-Intrusive Native Minimap Overlay** | Pure Win32 `UpdateLayeredWindow` click-through overlay (zero injection, zero memory reading) with 1.0x–12.0x zoom, 3 map frames (borderless circle / feathered square / vanilla sharp), 1.5s coordinate polling + 30FPS smoothing, Per-Monitor-V2 DPI scaling, and hotkeys (`F7` hide / `Alt+M` toggle / hold `G` instant hide). |
| **Three-Tier Translation & ScrapBox-MT v6.0** | Built-in Rust glossary, color-prefix preservation, Cyrillic grid normalization, and Smart Context Gate across **Local Offline** (`v6.0 Lite+ 28L 1.59 GB` or `v6.0 Pro 34L 2.33 GB` with Full GPU / Balanced / iGPU Vulkan / CPU-Only + idle VRAM unload profiles), **DeepSeek API Smart Router**, and **Custom OpenAI-compatible API** (DPAPI-encrypted BYOK). |
| **Squad Telemetry, 9-Sector Death Alerts & Player Charts** | Real-time tracking of teammate online/offline, 9-sector death locations, and AFK status (`!gj`) with ZH / EN / bilingual broadcasts, plus a revamped Player Lookup view with squad/clan roster, 5-axis charts, name history, and local wipe archives. |
| **Built-in Instrument Player & Holographic Model Stage** | Ships with integrated `loopMIDI` virtual MIDI support and **75 curated songs** (track toggles, transpose, tempo), a 3D holographic model stage, a 6-step spotlight onboarding guide, and automatic **ZH / EN / RU** UI localization. |

---

## Quick Start

1. Download **[ScrapBox-Setup-v0.5.4.exe](https://github.com/jnie49964-dotcom/ScrapBox/releases/latest/download/ScrapBox-Setup-v0.5.4.exe)** (Windows 10 / 11 x64, `11.75 MB`).
2. Complete the setup wizard (models, archives, and user data reside under `%LOCALAPPDATA%\ScrapBox` and remain intact across updates).
3. Sign in once via Steam OpenID, then click **Pair with Server** in-game to connect automatically. Optional offline translation weights (`v6.0 Lite+` / `v6.0 Pro`) can be deployed with one click under the **Models** tab.

**Installer Checksum (SHA-256)**
```text
283b0f4a8495297a762ff094d7c57e3733dbedaf390ea5b5deee1a7d0351987b  ScrapBox-Setup-v0.5.4.exe
```

---

## Building from Source

### Prerequisites
- Windows 10 / 11 (x64)
- Node.js >= 20
- Rust stable toolchain (`cargo`, `rustc`)
- Inno Setup 6 (optional, for compiling the Windows installer)

### Commands

```powershell
# Install frontend dependencies, type-check, and run unit tests
npm install
npm run check
npm run test:ext
npm run test:engine
npm run test:rustplus

# Run Rust desktop & Node gateway test suites
cargo test --manifest-path desktop/Cargo.toml
cd gateway && npm test && cd ..

# Build standalone executable and Windows installer
npm run build:exe
npm run build:installer
```

> To bake a custom default gateway URL into your own release build, create an untracked `.env.release` file in the repository root with `SCRAPBOX_DEFAULT_GATEWAY_URL=https://your-gateway.example.com` prior to building.

### Self-Hosting the Stateless Gateway (Optional)

The `gateway/` directory contains a zero-dependency Node.js service providing cloud translation proxy, FCM pairing stream relay, and allowlisted Facepunch WebSocket tunneling:

```bash
cd gateway
cp .env.example .env
npm test
node src/server.js
```

Deployment templates for Caddy and systemd are provided in `gateway/deploy/`.

---

## License

Released under the **[PolyForm Noncommercial License 1.0.0](LICENSE)** (Source-Available · Noncommercial Use Only):

- **Permitted**: Personal use, research, security auditing, local modification, and community contributions.
- **Prohibited**: Any commercial use, paid redistribution, commercial bundling, resale, or monetized hosting.
