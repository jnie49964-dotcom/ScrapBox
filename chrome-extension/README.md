# ScrapBox Rust+ 自动连接插件（Chrome MV3）

> 专用于 **免手动复制** 自动获取 Rust+ 登录令牌、接收游戏内「配对（Pair）」推送，并自动同步直连本地 **ScrapBox.exe**。

---

## 3 步安装

1. 打开 Chrome，地址栏输入 `chrome://extensions/` 回车；
2. 打开右上角 **「开发者模式」**；
3. 点击 **「加载已解压的扩展程序」**，选择本文件夹（`ScrapBox-v3/chrome-extension`）。

---

## 使用流程（全程无需手动复制）

1. 先打开本地桌面端 **ScrapBox.exe**；
2. 点击浏览器右上角 **ScrapBox Rust+** 插件图标 → 点 **「打开官方登录（自动获取）」**，在 Facepunch 页面完成 Steam 登录；
   - 登录完成瞬间，插件会自动获取 `SteamID + AuthToken` 并自动向 Chrome 推送与 Facepunch 注册配对监听通道；
3. 回到 Rust 游戏内，按 **ESC → Rust+ → 配对服务器（Pair）**：
   - 插件收到配对推送后会自动发往 `ScrapBox.exe` 并立即完成连接，桌面端界面会自动切换为已连接状态。

---

## 常见问题

- **为什么第 2 步显示「推送注册失败」？**
  - 插件需要访问 `exp.host` 与 `companion-rust.facepunch.com` 完成一次性通道注册，请确认当前网络/代理可正常访问这两个域名，然后点击弹窗中的 **「重试注册推送」**。
- **收到配对推送时忘了开 `ScrapBox.exe` 怎么办？**
  - 没关系，插件会先弹出系统通知并把配对记录保存下来；打开 `ScrapBox.exe` 后，打开一次插件弹窗或点「立即同步并连接」即可自动补连。
