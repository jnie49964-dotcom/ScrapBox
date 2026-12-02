# ScrapBox

> 面向 **Rust（腐蚀）** 玩家的轻量级桌面伴侣客户端：支持一键 Rust+ 配对与云端中继、中/英/俄自动跟随系统语言、中↔英双向游戏内聊天实时翻译、队友与地图事件播报、玩家资料查询与本机离线 LLM 推理引擎。

---

## 核心特性

- **Rust+ 一键配对与多服记忆**
  - 内置无状态云端配对与 WebSocket 中继支持，解决特殊网络环境下 Google FCM 推送超时导致无法配对的问题，支持多用户并发隔离；
  - 启动自动连接最近使用的服务器，意外断线自动指数退避重连；
  - 游戏内进服监测与 Steam 认证缓存，切换服务器自动清理旧服字段防止串连。
- **游戏内聊天翻译 & 战局提醒**
  - 支持 **中 ↔ 英双向自动翻译**（译文不超长、不循环回声、自动保留游戏网格坐标与术语）；
  - 实时监测货船、武装直升机、空投、锁定箱、指定物品售卖机上架与队友上下线/阵亡/挂机状态；
  - 支持自定义指令前缀与频道发送（队伍 / 战队 / 自动跟随）。
- **本机 / 云端混合翻译引擎**
  - 支持本机部署量化小模型（通过 `llama-server` 运行，支持 **GPU 加速 / 仅 CPU 零显存占用** 切换）与云端 API 混合路由；
  - 实时监测 CPU、GPU 显卡、可用内存与推理进程内存占用。
- **桌面体验优化**
  - **中文 / English / Русский** 三语界面自动跟随 Windows 系统语言；
  - 支持托盘右键一键启动/关闭本机模型，点击关闭支持弹窗选择最小化到托盘或彻底退出并记住偏好。

---

## 下载与安装（普通玩家）

1. 前往本仓库右侧的 **[Releases](../../releases/latest)** 页面；
2. 下载最新的单文件安装包 **`ScrapBox-Setup-v0.3.0.exe`**（或免安装绿色单文件 `ScrapBox.exe`）；
3. 双击运行按向导安装即可（所有本机下载的模型与账号凭据保存在 `%LOCALAPPDATA%\ScrapBox`，升级或卸载均不丢失）。

---

## 从源码构建（开发者）

### 环境要求
- **Windows 10 / 11 (x64)**
- Node.js >= 20
- Rust stable 工具链 (`cargo`, `rustc`)
- （可选）Inno Setup 6（用于打包 `ScrapBox-Setup-*.exe`）

### 构建步骤

```powershell
# 1. 安装前端依赖并检查类型
npm install
npm run check

# 2. 构建单文件桌面客户端 (ScrapBox.exe)
npm run build:exe

# 3. （可选）打包 Windows 安装向导包 (release/ScrapBox-Setup-*.exe)
npm run build:installer
```

> 如需在自建发行包中预置你自己的中转网关地址，可在项目根目录创建 `.env.release`（已被 `.gitignore` 忽略）并写入：
> ```env
> SCRAPBOX_DEFAULT_GATEWAY_URL=https://your-gateway-domain.example
> ```
> 然后执行 `npm run build:exe` 与 `npm run build:installer` 即可注入构建期默认地址。

### 自建无状态网关（可选）

`gateway/` 目录下提供了零外部依赖的 Node.js 隐私中继网关（支持云端翻译兜底、Rust+ FCM SSE 配对中继与 WebSocket 白名单隧道）：

```bash
cd gateway
cp .env.example .env
# 编辑 .env 填入必要的上游 API Key 与 PUBLIC_BASE_URL
npm test
node src/server.js
```

建议配合 `gateway/deploy/Caddyfile.snippet` 与 `gateway/deploy/scrapbox-gateway.service` 部署在具备公网 HTTPS 的节点上。

---

## 开源许可协议（非商用限制）

本项目采用 **[PolyForm Noncommercial License 1.0.0](LICENSE)** 开源（Source-Available · Noncommercial Only）：

- **允许**：个人用户免费下载使用、学习研究源代码、自行修改编译以及提交 Pull Request；
- **禁止**：**任何形式的商业用途**（包括但不限于直接或变相收费售卖、打包进收费辅助/工具箱、商业再分发或商业托管运营等）。

详见仓库根目录 [LICENSE](LICENSE)。
