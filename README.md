<p align="center"><img src="page/icon.png" width="96" alt="Copilot 网页版"></p>

# Copilot 网页版 (`copilot-web`)

<p align="center">
  <a href="https://github.com/ThindoX/copilot-web"><img src="https://img.shields.io/badge/Version-v0.2.3-blue?style=for-the-badge" alt="Version 0.2.3"></a>
  <a href="https://github.com/yetone/magpie"><img src="https://img.shields.io/badge/Magpie-Plugin-orange?style=for-the-badge" alt="Magpie Plugin"></a>
  <a href="https://github.com/ThindoX/copilot-web/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-green?style=for-the-badge" alt="MIT License"></a>
</p>

非官方 [Magpie（喜鹊）](https://github.com/yetone/magpie) 插件，将 **Microsoft 365 Copilot 网页版**（`https://copilot.cloud.microsoft`）通过 Chromium CDP 桥接为本地 OpenAI / Anthropic 兼容的 API 供应商，并内置本地工作区 MCP 服务（Coding Tools 风格）与 Cloudflare 穿透隧道。

> 📌 **项目说明**：本项目基于原作者 [DaBin (@DaBinBinah)](https://github.com/DaBinBinah/Copilot-MCP-bridge) 的 `Copilot-MCP-bridge` 进行深度重构与架构升级，重构了底层响应监听协议（SignalR 网络流解析）、实现了随宿主自动托管的生命周期、无感后台运行模式以及全新 Copilot 界面自适应，由 [@ThindoX](https://github.com/ThindoX/copilot-web) 维护。

> ⚠️ **免责声明**：非官方开源插件，与 Microsoft 无关，账号风险自负。所有对话经由本机浏览器与微软官方端点通信，插件本身绝不会抓取、上传或存储您的微软 Cookie 与敏感凭证。

---

## ✨ 核心特性（v0.2.x）

### 1. ⚡ 毫秒级 SignalR 网络流解析（端到端延迟低至 ~7s）
- **告别脆弱的 DOM 轮询**：彻底淘汰了旧版基于 DOM 变化检测（需等待多轮稳定状态，常需 30~60 秒甚至超时）的机制。
- **协议级流式输出**：直接在 CDP 层监听底层 WebSocket（Microsoft Chathub），实时解析 SignalR JSON Hub 协议中的 `writeAtCursor` 文本增量块、`isLastUpdate` 状态及 Type 3 Completion 信号。
- **极致低延迟**：实现毫秒级打字机流式推送，单次响应平均耗时由 30~60 秒**降至 7~8 秒**，准确率 100%。

### 2. 🛡️ 随 Magpie 自动托管生命周期（Watchdog 守护进程）
- **免手动启动**：启动 Magpie 时，插件可自动拉起专用的独立 Profile Chromium/Edge 浏览器并进行后台预热，发起对话时立即可用。
- **宿主联动优雅退出**：内置独立的外部 Watchdog 守护进程（`browser-watchdog.mjs`），实时追踪宿主进程 PID；当 Magpie 关闭或退出时，看门狗自动触发浏览器安全关闭与资源回收，**绝不遗留僵尸进程**。
- **热重载平滑交接**：基于进程所有权令牌（Ownership Token）机制，在 Magpie 插件热重载或服务重启时平滑转移浏览器接管权，不产生误杀。

### 3. 👻 无感后台静默运行（Minimized Background Mode）
- **静默不打扰**：支持后台最小化启动（`--start-minimized` + 防后台休眠参数），结合 CDP 窗口控制实现真正的无感静默运行，绝不抢占前台焦点或弹出窗口打扰工作。
- **一键前台/后台切换**：在 Magpie 侧边栏控制台中提供直观的运行状态展示与「收起到后台 / 唤出前台」快捷按钮，排查登录态或调试时可随时切至前台。

### 4. 🎯 全面适配 Copilot 全新界面
- 完美自适应新版 `https://copilot.cloud.microsoft/home` 与 `/chat/` 双路由界面，解决新版主页下 contenteditable 富文本输入与发送按钮的时序和激活问题。

### 5. 🔌 完整的 API 协议与模型档位切换
- 本地网关默认监听 `127.0.0.1:14332`，完整兼容：
  - OpenAI Chat Completions（`/v1/chat/completions`）
  - OpenAI Responses（`/v1/responses`）
  - Anthropic Messages（`/v1/messages`）
- 支持流式 SSE 与工具调用桥接（Tool Call Bridge）。
- 支持按模型 ID 自动映射 Copilot 网页端档位：
  - `copilot-web-auto`（默认自动档）
  - `copilot-gpt-quick`（快速回复）
  - `copilot-gpt-deep`（深度思考）
  - `copilot-claude-sonnet`（Claude Sonnet 档位，需账号支持）
  - `copilot-claude-opus`（Claude Opus 档位，需账号支持）

### 6. 🧰 工作区 Coding Tools MCP 服务与公网隧道（可选）
- 在 `127.0.0.1:14331` 提供可选的 Streamable HTTP MCP 服务（默认关闭）。
- 包含 16 个本地工作区编码工具（文件读写、检索、打补丁、git 操作、终端命令执行等），支持 `Safe`（只读）与 `Trusted`（读写执行）沙箱限制。
- 支持 Cloudflare Quick Tunnel（`*.trycloudflare.com`）与自定义域名穿透，提供 URL Token、Path Token、Bearer、Basic 四种安全认证方式。

---

## 🏗️ 架构与工作原理

```text
Magpie / 第三方客户端 (Cherry Studio, Claude Code, Codex, Cursor...)
                        │
                        ▼ (OpenAI / Anthropic API)
         ┌──────────────────────────────────────┐
         │     copilot-web 本地网关 (14332)      │
         └──────────────────┬───────────────────┘
                            │ CDP (29230)
                            ▼
 ┌─────────────────────────────────────────────────────────────┐
 │  Chromium / Edge 独立浏览器实例 (后台最小化运行，独立 Profile)   │
 │                                                             │
 │  • 页面驱动: 自动聚焦 /home 或 /chat/ 渲染并注入提示词         │
 │  • 网络监听: 拦截 wss://substrate.office.com/.../Chathub     │
 └──────────────────────────┬──────────────────────────────────┘
                            │ WebSocket SignalR 帧流
                            ▼
 ┌─────────────────────────────────────────────────────────────┐
 │  ChatStreamTracker (lib/chathub-stream.mjs)                 │
 │                                                             │
 │  • 解析 Type 1 (writeAtCursor 增量文字) -> 实时 SSE 推送      │
 │  • 捕获 Type 3 (Completion 完成信号)    -> 毫秒级结束响应      │
 └─────────────────────────────────────────────────────────────┘
                            ▲
 ┌──────────────────────────┴──────────────────────────────────┐
 │  Watchdog 看门狗进程 (随 Magpie 退出自动清理浏览器，防僵尸进程)   │
 └─────────────────────────────────────────────────────────────┘
```

---

## 🚀 3 步快速开始

### 1. 安装插件
在终端中执行（或通过 Magpie 插件市场安装）：
```bash
# 从 GitHub 仓库添加
magpie plugin add https://github.com/ThindoX/copilot-web

# 或从本地克隆目录添加
magpie plugin add G:/GitHub/copilot-web

# 登录授权（输入 local 即可）
magpie plugin login copilot-web
```

### 2. 首次登录 Copilot 网页端
1. 启动 Magpie，在左侧导航栏打开 **Copilot 网页版** 控制台。
2. 点击 **「打开 Copilot 网页 / 前台显示」**，在弹出的独立浏览器窗口中登录您的 Microsoft 365 账号（`https://copilot.cloud.microsoft`）。
3. 登录完毕并确认可以正常对话后，回到控制台点击 **「收起到后台」**，浏览器将自动以最小化状态在后台待命。

### 3. 开始使用
- **在 Magpie 中直接使用**：在模型列表中直接选择 `copilot-web/copilot-gpt-deep` 或 `copilot-web-auto` 等模型发起对话。
- **在第三方客户端中使用**：
  - **OpenAI 兼容端点**：`http://127.0.0.1:14332/v1`
  - **Anthropic 兼容端点**：`http://127.0.0.1:14332`
  - **API Key**：填入控制台中显示的 `cw_...` 本地访问密钥。

---

## ⚙️ 控制台与配置项说明

打开 Magpie 侧边栏的 **Copilot 网页版** 控制台，可以对以下选项进行配置：

| 配置项 | 默认值 | 说明 |
|---|---|---|
| **自动拉起浏览器 (`autoLaunchBrowser`)** | `true` | 当收到聊天请求且检测到浏览器未就绪时，自动启动 Edge/Chrome。 |
| **随插件启动预热 (`browserAutostart`)** | `true` | Magpie 启动后立即拉起浏览器并在后台预热，避免首次对话冷启动延迟。 |
| **浏览器模式 (`browserMode`)** | `minimized` | 可选 `minimized`（后台最小化，推荐）或 `normal`（前台正常窗口显示）。 |
| **本地网关端口** | `14332` | OpenAI / Anthropic 协议本地代理网关端口。 |
| **MCP 服务端口** | `14331` | 工作区 Coding Tools MCP 服务端口（默认关闭）。 |
| **CDP 调试端口** | `29230` | 驱动独立浏览器的 Chromium DevTools 远程调试端口。 |

---

## 🔒 安全与隐私

- **本地严格隔离**：本地网关仅监听 `127.0.0.1`，严格校验 `Host` 与 `Origin` 头，防止任何来自浏览器网页的跨站请求伪造（CSRF）。
- **零凭证存储**：不接管、不重放、不导出微软身份认证凭证，所有 Web 请求均由原生浏览器环境自身的 Cookie 容器安全处理。
- **独立环境**：使用专用独立的用户目录（`~/.config/copilot-web/chrome-profile`），不污染日常使用的主浏览器数据。
- **敏感信息过滤**：`/health` 等接口不输出任何公网地址或密钥，控制台接口具备一次一密的 UI Token 保护。

---

## 📝 更新日志

### v0.2.3 (2026-12-30)
- **修复深度思考 / 模型档位切换失效**：适配新版 Microsoft 365 Copilot 网页版 Fluent UI 菜单选择器（`button[aria-haspopup="menu"]`、`data-testid="gptSubMenuModelTrigger-*"`）并保留旧版 `#gptModeSwitcher` 兼容，避免误匹配消息重试按钮。
- **切换状态校验与显式报错**：支持水合重试与切换后按钮状态校验；当请求非 `auto` 档位（如 `copilot-gpt-deep`）但切换失败时抛出 `503 model_switch_failed`，不再静默退回默认档位。
- **版本与测试完善**：对齐 `PACKAGE_VERSION` 与 `package.json` 版本号，补充 Fluent UI 模型选择器自动化测试。

### v0.2.2 (2026-12-30)
- 递增补丁版本号以同步发布动态 `mcp_port` 配置修复。

### v0.2.1 (2026-12-30)
- **MCP 端口可配置**：在 Magpie 插件配置项中暴露 `mcp_port`（默认 `14331`）并动态传入服务启动逻辑，避免与既有服务端口冲突。
- **优化停机连接清理**：增强 `server.mjs` 关闭时的连接销毁与空闲连接回收，减少 Windows 下重启触发 `EADDRINUSE` 端口残留。

### v0.2.0
- 重构 SignalR Chathub 网络流解析、Watchdog 生命周期托管、后台最小化静默模式，并适配新版 Copilot `/home` 与 `/chat/` 界面。

---

## 🧪 开发与测试

运行内置自动化测试套件：

```bash
# 运行单元测试与集成测试
npm test
```

---

## 🤝 致谢与开源协议

- **原始作者**：感谢 **[DaBin (@DaBinBinah)](https://github.com/DaBinBinah)** 创建了优秀的 [Copilot-MCP-bridge](https://github.com/DaBinBinah/Copilot-MCP-bridge) 原型，为本项目奠定了坚实的基础。
  - GitHub: [@DaBinBinah](https://github.com/DaBinBinah)
  - X (Twitter): [@yedabinbinah](https://x.com/yedabinbinah)
- **维护者**：[@ThindoX](https://github.com/ThindoX/copilot-web)
- **协议**：本项目采用 [MIT License](LICENSE) 开源协议。
