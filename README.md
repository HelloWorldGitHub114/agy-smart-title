<p align="center">
  <img src="./assets/logo.svg" width="72" height="72" alt="Smart Title Logo" />
</p>

<h1 align="center">Smart Title · Antigravity 会话智能标题</h1>

<p align="center">
  为 Google Antigravity 提供自动、精准、多语言友好的会话标题生成与跟随更新插件。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.3.3-2563eb" alt="Version 0.3.3" />
  <img src="https://img.shields.io/badge/node-%3E%3D20.0.0-16a34a" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/dependencies-0-0f766e" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/license-MIT-475569" alt="MIT License" />
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="./README.en.md">English</a>
</p>

---

## 解决什么问题

- **首轮漏起标题**：首轮遇到网络波动或超时后，会话标题长期停留在完整的第一句用户输入。
- **多语言对话被起错语种标题**：中文或其他非英语对话，侧边栏常被默认起成英文标题。
- **长对话主题演进**：聊到后半段新增了重要内容，标题却仍停留在开头的话题。

## 三种生成引擎

可在侧边栏「引擎设置」中随时切换，所有修改自动保存：

| 引擎模式 | 原理与上下文 | 数据发送去向 | 是否需要外部 Key |
| :--- | :--- | :--- | :--- |
| **随主模型更新**（默认） | 冷却到期时向轨迹末尾追加轻量提醒，由当前主模型调用本地 MCP 工具 `set_conversation_title`（仅在本模式下暴露） | 仅随当前主对话走 Antigravity 本身，不额外发送到第三方接口 | 不需要 |
| **Google Gemini API** | 后台 `Stop` Hook 异步调用 Gemini 接口（`x-goog-api-key` 请求头），主对话零 Token 消耗 | 清洗后的对话摘录发送至配置的 Gemini 接口地址 | 需要（支持免费层模型） |
| **OpenAI 兼容 API** | 后台异步调用任意兼容 `/v1/chat/completions` 的服务端点 | 清洗后的对话摘录发送至配置的接口地址（本机 Ollama 仅留本机） | 需要（本机 Ollama 可免填） |

## 核心特性

- **100% 官方公开通道**：所有标题读写均通过 Antigravity 官方 `ConversationService`（`GetConversation` / `ListConversations` / `UpdateConversation`）完成。
- **KV Cache 友好**：`随主模型更新` 仅在轨迹末尾按冷却间隔追加提醒，保持前文前缀稳定；外部 API 模式完全在后台 Sidecar 独立执行，且不暴露 MCP 工具。
- **全语种适配与统一标题长度**：提示词自适应全语种及混排对话，仅补全模式下通过大模型单次核验覆盖任意语种纠偏；提供单一「标题长度」三档（简短 / 适中 / 偏长）与按完整字形簇计算的显示列宽兜底；管理面板默认中文并自动为非中文环境切换英文。
- **一键拉取模型与同 Key 备用回退**：支持从接口拉取可用模型列表并在可搜索下拉框中点选；可配置同 Key 下的可选备用模型，主模型遇 `429` 或 `5xx` 时自动切换；切换不同域名服务时自动清除旧 Key 继承。
- **安全与并发护栏**：远端端点禁止通过明文 HTTP 发送密钥并禁止自动跨源重定向；写回前复查最新会话标题与锁定状态，防止覆盖生成期间的手动改名；用户手动锁定的会话永久保留不被裁剪。
- **全自动代理路由**：自动识别进程环境变量（`HTTPS_PROXY` / `HTTP_PROXY`）与 Windows 系统代理（兼容常见代理客户端与 TUN 模式），同时固定直连 `127.0.0.1` 与 `localhost`。
- **绿色零依赖**：纯原生 Node.js ESM 实现，零第三方 npm 依赖；配置与状态统一存放在独立插件数据目录（类 Unix 系统以 `0600` / `0700` 权限保护）。

## 工作原理

### 链路 A：随主模型更新（默认）

1. 当主模型即将响应且距离上次更新超过设定冷却时间时，`hooks/pre-invocation-hook.mjs` 在轨迹末尾追加一条简短提醒。
2. 主模型在正常处理任务的同时，调用本地 stdio MCP 工具 `set_conversation_title`（`mcp/server.mjs`）。该工具仅在启用且处于本模式时暴露，并校验宿主提供的活动会话归属。
3. MCP 服务将新标题转发至 Sidecar 的 `/internal/set-title`，经开关、引擎模式、锁定状态、更新上限与极性感知相似度检查后，调用 `ConversationService/UpdateConversation` 写入标题。

### 链路 B：外部 API 后台更新

1. 每轮对话正常结束后，`hooks/stop-hook.mjs` 在数毫秒内向本地队列落盘一条事件并唤醒 Sidecar，随即返回 `{}`，不阻塞界面。
2. Sidecar（`sidecars/smart_title/main.mjs`）通过原子重命名认领队列任务，检查锁定、冷却、单会话更新上限与预占调用额度。
3. 从受信任的 `transcript.jsonl` 读取对话（默认不超过 16 MiB 完整解析，超长文件取头尾切片），按配置上限打包为结构化 JSON 发给标题引擎；写回前再次复查最新标题与锁定状态后更新标题。

## 安装、更新与卸载

环境要求：**Node.js 20+**。

### 方式一：通过 AGY Market 一键安装（推荐）

在 [AGY Market](https://github.com/azwosile/agy-market) 侧边栏点击顶栏 **「链接添加」** 粘贴本仓库地址，或直接运行：

```bash
npx --yes github:azwosile/agy-market add https://github.com/HelloWorldGitHub114/agy-smart-title
```

### 方式二：从源码本地安装与热重载

```bash
# 安装或同步最新代码到 ~/.gemini/config/plugins/agy-smart-title
# 采用实体目录同步以兼容 Windows Sidecar 发现，并通过带安全令牌的内部握手通知旧 Sidecar 退出由宿主拉起新版
npm run install:local

# 查看安装与运行状态（输出自动隐藏内部令牌）
npm run status

# 干净卸载（默认保留用户配置；如需连同配置与日志一并移除，追加 -- --purge-data）
npm run uninstall:local
```

安装完成后：
- 在 Antigravity 右侧辅助栏（Aux Pane）的「+」菜单中打开 **Smart Title** 即可进行可视化管理；
- 也可点击 [Smart Title](sidecar://agy-smart-title/smart_title/) 打开面板，或前往 [插件管理](customization://agy-smart-title) 启停插件。

## 配置与数据存储说明

- 面板内所有设置修改后自动保存（右上角状态胶囊短暂显示「已保存」），界面自动按系统语言展示中文或英文。
- 「标题长度」提供 **简短 / 适中 / 偏长** 三档；**上下文上限（字）**、**最大输出 Token**、**单会话更新上限** 均采用「留空即不限」设计。
- 持久化数据路径按优先级解析：`AGY_SMART_TITLE_DATA_DIR` > 宿主 `PLUGIN_DATA` > 默认目录：
  - Windows：`%USERPROFILE%\.gemini\antigravity\plugin_data\<插件目录名>\`
  - macOS / Linux：`~/.gemini/antigravity/plugin_data/<插件目录名>/`
- **API Key 存储方式**：你在面板中填写的 API Key 以本机明文 JSON 形式保存在上述目录的 `config.json` 中（macOS / Linux 自动设为 `0600` 仅当前用户可读，面板返回时脱敏展示）；如不希望密钥落盘，也可以留空密钥框，直接配置环境变量名（如 `GEMINI_API_KEY`）。

## 目录结构

```text
agy-smart-title/
├── assets/logo.svg               # 插件矢量 Logo 与面板小图标
├── hooks/
│   ├── pre-invocation-hook.mjs   # PreInvocation Hook（随主模型更新提醒）
│   └── stop-hook.mjs             # Stop Hook（外部 API 后台队列投递）
├── lib/
│   ├── config.mjs                # 配置加载、校验、按来源隔离凭据与预设
│   ├── conversation-api.mjs      # 官方 ConversationService 本地 RPC 客户端
│   ├── install-cli.mjs           # 跨平台安装 / 卸载 / 状态检查 CLI
│   ├── paths.mjs                 # 插件数据目录、路径归属校验与原子读写
│   ├── providers.mjs             # Gemini 与 OpenAI 兼容引擎实现
│   ├── proxy-fetch.mjs           # 代理自动识别、总超时与防跨源跳转请求封装
│   ├── state.mjs                 # 会话状态、永久用户锁与调用频控账本
│   ├── title-engine.mjs          # 标题调度、双检锁定保护与极性感知防抖
│   └── transcript.mjs            # 会话记录解析与严格预算打包
├── mcp/server.mjs                # 零依赖 stdio MCP Server（set_conversation_title）
├── sidecars/smart_title/
│   ├── main.mjs                  # Sidecar HTTP 服务与原子队列消费者
│   ├── sidecar.json              # Sidecar 声明与 Aux Pane 视图配置
│   └── ui.html                   # 中英自适应深浅色管理面板前端
├── skills/agy-smart-title/       # 内置助手 Skill
├── test/                         # Node.js 原生离线单测与集成测试
├── hooks.json                    # Hook 注册清单
├── mcp_config.json               # MCP Server 注册清单
└── plugin.json                   # 插件元数据清单
```

## 测试与校验

```bash
# 运行离线单测与集成测试（不消耗任何外部 API 额度）
npm test

# 使用官方 Antigravity CLI 做严格清单校验
agy plugin validate . --strict
```

## 开源协议

[MIT](./LICENSE)
