<div align="center">
  <img src="public/logo.png" alt="ScrapBox Logo" width="84" height="84" />
  <h1>ScrapBox</h1>
  <p><strong>Lightweight Desktop Tactical Companion & Real-Time Translation Suite for Rust</strong></p>
  <p>
    <a href="README.md">简体中文</a> · <strong>English</strong> · <a href="https://jnie49964-dotcom.github.io/ScrapBox/">Official Website</a>
  </p>
  <p>
    <a href="https://github.com/jnie49964-dotcom/ScrapBox/releases/latest/download/ScrapBox-Setup-v0.3.0.exe"><img src="https://img.shields.io/badge/Windows_x64-Download_Setup_v0.3.0-e05a2b?style=for-the-badge&logo=windows" alt="Download Installer" /></a>
    <a href="https://github.com/jnie49964-dotcom/ScrapBox/releases/latest"><img src="https://img.shields.io/badge/Release-v0.3.0-22262e?style=for-the-badge" alt="Release v0.3.0" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-PolyForm_Noncommercial_1.0.0-3b4252?style=for-the-badge" alt="License" /></a>
  </p>
</div>

---

## Overview

**ScrapBox** is a native Windows companion client for *Rust* built on Rust and WebView2. It consolidates **stateless Rust+ pairing and WebSocket relay**, **hybrid local/cloud neural translation**, **bidirectional in-game chat translation**, **world event and vending telemetry**, and **player profile lookup** into a sub-7 MB standalone binary—operating strictly via official Rust+ protocols without touching game memory or processes.

---

## Key Capabilities

| Module | Technical Summary |
| :--- | :--- |
| **Stateless Rust+ Relay & Multi-Server Vault** | Provides cloud SSE pairing relay and automatic WebSocket fallback for restricted network environments, paired with startup auto-connect, exponential-backoff reconnect, and isolated per-server credential storage. |
| **Hybrid Bidirectional Translation** | Built-in **Chinese ↔ English automatic bidirectional detection** (with Russian support), preserving map grid coordinates and tactical callouts. Supports offline `1.8B Q5_K_M` inference (**GPU acceleration** or **0-VRAM CPU mode**) with cloud fallback. |
| **World Event & Vending Telemetry** | Tracks Cargo Ship, Patrol Helicopter, CH47, Supply Drop, and Locked Crate spawns, monitors watched items across map vending machines, and reports squad online/death/AFK transitions to Team or Clan chat. |
| **Minimal Native Footprint & Security** | `3.97 MB` installer; automatic **ZH / EN / RU** UI localization synced with Windows system language; strict CSRF/Host guards on local loopback APIs, Windows Job Object lifecycle binding, and zero server-side credential persistence. |

---

## Quick Start

1. Download **[ScrapBox-Setup-v0.3.0.exe](https://github.com/jnie49964-dotcom/ScrapBox/releases/latest/download/ScrapBox-Setup-v0.3.0.exe)** (Windows 10 / 11 x64).
2. Complete the setup wizard (models and user data reside under `%LOCALAPPDATA%\ScrapBox` and remain intact across updates).
3. Sign in once via Steam OpenID, then click **Pair with Server** in-game to connect automatically. Optional offline translation weights can be deployed with one click under the **Models** tab.

**Installer Checksum (SHA-256)**
```text
e4ef71f0abf56367b63ff7b67563b638ada311e9f337cf431295bfe518968674  ScrapBox-Setup-v0.3.0.exe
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
