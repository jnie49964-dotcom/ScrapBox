<div align="center">
  <img src="public/logo.png" alt="ScrapBox Logo" width="84" height="84" />
  <h1>ScrapBox</h1>
  <p><strong>面向《Rust》的轻量级桌面战术伴侣与实时多语通信套件</strong></p>
  <p>
    <strong>简体中文</strong> · <a href="README_EN.md">English</a> · <a href="https://jnie49964-dotcom.github.io/ScrapBox/">在线主页 / Official Website</a>
  </p>
  <p>
    <a href="https://github.com/jnie49964-dotcom/ScrapBox/releases/latest/download/ScrapBox-Setup-v0.3.0.exe"><img src="https://img.shields.io/badge/Windows_x64-下载安装包_v0.3.0-e05a2b?style=for-the-badge&logo=windows" alt="Download Installer" /></a>
    <a href="https://github.com/jnie49964-dotcom/ScrapBox/releases/latest"><img src="https://img.shields.io/badge/Release-v0.3.0-22262e?style=for-the-badge" alt="Release v0.3.0" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-PolyForm_Noncommercial_1.0.0-3b4252?style=for-the-badge" alt="License" /></a>
  </p>
</div>

---

## 概述

**ScrapBox** 是一款基于 Rust 与 WebView2 构建的《Rust》桌面端辅助通信工具。客户端将 **无状态 Rust+ 配对与连接中继**、**本机/云端混合神经网络翻译**、**游戏内频道双向互译**、**世界事件与售卖机库存监控** 以及 **玩家档案查询** 集成于不足 7 MB 的原生程序中，不注入游戏进程、不读写游戏内存。

---

## 核心能力

| 模块 | 技术说明 |
| :--- | :--- |
| **无状态 Rust+ 连接与多服管理** | 支持受限网络环境下的云端 SSE 配对监听与 WebSocket 自动降级中继；具备客户端启动自动重连、意外断线指数退避恢复与多服务器凭据独立隔离存储。 |
| **混合架构双向实时翻译** | 默认启用 **中 ↔ 英双向自动识别互译**（兼顾俄语扩展），自动保留网格坐标与战术报点术语；支持本机 `1.8B Q5_K_M` 离线推理（可在 **GPU 加速** 与 **纯 CPU 零显存模式** 间切换）及云端智能回退。 |
| **战局事件与售卖机遥测** | 实时解析货船、巡逻直升机、CH47、空投、锁定箱刷新，追踪关注物品售卖机上架与小队成员在线、阵亡及挂机状态，支持自定义指令前缀与队伍/战队频道播报。 |
| **轻量原生与安全边界** | 安装包仅 `3.97 MB`；界面支持 **中 / 英 / 俄** 自动跟随 Windows 系统语言；本地 HTTP 服务内置跨站请求防护，子进程绑定 Windows Job Object 杜绝后台残留，云端中继零磁盘留存用户凭据。 |

---

## 快速安装

1. 下载最新安装包 **[ScrapBox-Setup-v0.3.0.exe](https://github.com/jnie49964-dotcom/ScrapBox/releases/latest/download/ScrapBox-Setup-v0.3.0.exe)**（Windows 10 / 11 64 位）。
2. 运行安装向导完成安装（应用数据与模型存储于 `%LOCALAPPDATA%\ScrapBox`，版本升级或卸载不会清除既有配置）。
3. 启动客户端完成一次 Steam 登录授权，进入游戏服务器点击「配对」即可自动连接；如需离线翻译，可在「模型升级」页一键拉取本机模型。

**安装包校验（SHA-256）**
```text
e4ef71f0abf56367b63ff7b67563b638ada311e9f337cf431295bfe518968674  ScrapBox-Setup-v0.3.0.exe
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
