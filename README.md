<div align="center">
  <img src="public/logo.png" alt="ScrapBox Logo" width="84" height="84" />
  <h1>ScrapBox</h1>
  <p>
    <strong>简体中文</strong> · <a href="README_EN.md">English</a> · <a href="https://jnie49964-dotcom.github.io/ScrapBox/">在线主页 / Official Website</a>
  </p>
  <p>
    <a href="https://github.com/jnie49964-dotcom/ScrapBox/releases/latest/download/ScrapBox-Setup-v0.5.4.exe"><img src="https://img.shields.io/badge/Windows_x64-下载安装包_v0.5.4-e05a2b?style=for-the-badge&logo=windows" alt="Download Installer" /></a>
    <a href="https://github.com/jnie49964-dotcom/ScrapBox/releases/latest"><img src="https://img.shields.io/badge/Release-v0.5.4-22262e?style=for-the-badge&logo=github" alt="Release v0.5.4" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-PolyForm_Noncommercial_1.0.0-3b4252?style=for-the-badge" alt="License" /></a>
  </p>
</div>

---

## 概述

**ScrapBox** 是一款基于 Rust 与 WebView2 构建的《Rust》轻量原生桌面端辅助套件。客户端将 **无状态 Rust+ 配对与连接中继**、**无感置顶原版画风小地图**、**本机/云端混合神经网络翻译（支持 ScrapBox-MT v6.0）**、**游戏内频道双向互译与小队指令播报**、**75 首热歌乐器自动弹奏（内置 loopMIDI）** 以及 **玩家战绩五维曲线与战局归档** 集成于单个原生程序中，仅通过官方 Rust+ 协议通信，不注入游戏进程、不读写游戏内存。

---

## 核心能力

| 模块 | 技术说明 |
| :--- | :--- |
| **无状态 Rust+ 连接与多服管理** | 支持受限网络环境下的云端 SSE 配对监听与 WebSocket 自动降级中继；支持 Chrome 扩展一键配对、客户端启动自动重连、指数退避恢复与多服务器凭据独立隔离存储。 |
| **无感置顶原版画风小地图** | 基于纯 Win32 `UpdateLayeredWindow` 原生透明分层窗口（鼠标穿透、零进程注入、零内存读取），支持 1.0x–12.0x 无级缩放、3 种外观形态（圆 / 羽化方 / 原版清晰方）、1.5s 高频定位 + 30FPS 平滑插值、Per-Monitor-V2 DPI 自适应及 `F7` 隐身 / `Alt+M` 开关 / 按住 `G` 自动瞬隐。 |
| **三档双向实时翻译与 v6.0 离线模型** | 内置 Rust 专属术语库、颜色前缀剥离回填、西里尔坐标归一与 Smart Context Gate；支持 **独立本地**（可选 `v6.0 Lite+ 28L 1.59 GB` 或 `v6.0 Pro 34L 2.33 GB`，提供全 GPU / 均衡半卸载 / 核显 Vulkan / 纯 CPU + 空闲自动释显存 4 档算力模式）、**DS API 智能路由** 与 **自定义 OpenAI 兼容 API**（DPAPI 加密存储）。 |
| **小队动态、9 宫格阵亡播报与玩家查询** | 实时追踪小队成员在线、离线、阵亡（9 宫格精细方位）及挂机（`!gj` 统计）动态，支持中 / 英 / 双语自动播报与服况昼夜指令；重构的「查询」页支持战队/队伍成员直列、五维曲线图、历史改名追踪与本地战局归档。 |
| **Rust 乐器自动演奏与全息模型台** | 内置 `loopMIDI` 虚拟 MIDI 驱动与 **75 首热门分类曲库**，支持音轨开关、移调与变速；新增 3D 全息模型核心展示台、6 步聚光灯操作引导及 **中 / 英 / 俄** 系统语言自动适配。 |

---

## 快速安装

1. 下载最新安装包 **[ScrapBox-Setup-v0.5.4.exe](https://github.com/jnie49964-dotcom/ScrapBox/releases/latest/download/ScrapBox-Setup-v0.5.4.exe)**（Windows 10 / 11 64 位，`11.75 MB`）。
2. 运行安装向导完成安装（应用数据、战局归档与模型独立存储于 `%LOCALAPPDATA%\ScrapBox`，版本升级或卸载不会清除既有配置）。
3. 启动客户端完成一次 Steam 登录授权，进入游戏服务器点击「配对」即可自动连接；如需离线翻译，可在「模型」页一键部署 `v6.0 Lite+` 或 `v6.0 Pro` 本机模型。

**安装包校验（SHA-256）**
```text
283b0f4a8495297a762ff094d7c57e3733dbedaf390ea5b5deee1a7d0351987b  ScrapBox-Setup-v0.5.4.exe
```

---

## 从源码构建

### 环境依赖
- Windows 10 / 11 (x64)
- Node.js >= 20
- Rust stable 工具链 (`cargo`, `rustc`)
- Inno Setup 6（可选，用于生成 Setup 安装向导包）

### 构建命令

```powershell
# 安装前端依赖并执行类型检查与单元测试
npm install
npm run check
npm run test:ext
npm run test:engine
npm run test:rustplus

# 运行桌面端与网关单元测试
cargo test --manifest-path desktop/Cargo.toml
cd gateway && npm test && cd ..

# 构建单文件可执行程序与 Windows 安装包
npm run build:exe
npm run build:installer
```

> 如需在自建发行版中预置自定义网关地址，可在仓库根目录创建 `.env.release`（已列入 `.gitignore`）并配置 `SCRAPBOX_DEFAULT_GATEWAY_URL=https://your-gateway.example.com` 后执行构建。

### 自建无状态网关（可选）

`gateway/` 目录提供零第三方依赖的 Node.js 无状态中继服务，负责云端翻译转发、Rust+ FCM 配对流中继与 Facepunch WebSocket 白名单隧道：

```bash
cd gateway
cp .env.example .env
npm test
node src/server.js
```

反向代理与守护进程模板详见 `gateway/deploy/Caddyfile.snippet` 与 `gateway/deploy/scrapbox-gateway.service`。

---

## 许可证声明

本项目基于 **[PolyForm Noncommercial License 1.0.0](LICENSE)** 开放源代码（仅限非商业用途）：

- **允许**：个人免费使用、学术与技术研究、源代码审查、修改编译及贡献代码。
- **禁止**：任何商业化行为，包括但不限于直接或间接出售、付费合集捆绑、商业再分发及商业托管服务。
