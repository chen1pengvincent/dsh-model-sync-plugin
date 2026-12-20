# dsh-model-sync (`dsh-model-sync-plugin`)

**DeepSeek Harness (DSH) 模型目录自动同步、参数校准与下拉框显示管理插件。**  
*Auto-discover upstream LLM catalogs, calibrate model metadata (`contextWindow`, `maxTokens`, multimodal inputs, reasoning efforts), and curate which models appear in your DSH chat selector.*

[![Version](https://img.shields.io/badge/version-3.3.0-blue.svg)](./package.json)
[![DSH Engine](https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.1-0f172a.svg)](./package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

> **内核兼容 / Kernel routing** — 本版本 **v3.3.0** 只支持 **旧内核 DSH 0.2.2-rc.1 ≤ DSH < 0.3.0-0**（`engines.dsh: >=0.2.2-rc.1 <0.3.0-0`）。DSH 0.3.x 请使用 [v4.1.0](https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/download/v4.1.0/dsh-model-sync-4.1.0.tgz) 固定安装包；旧内核固定安装包：[dsh-model-sync-3.3.0.tgz](https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/download/v3.3.0/dsh-model-sync-3.3.0.tgz)。GitHub `latest`/`main` 不会按内核选择版本，请使用上面的固定地址。

---

## 🔍 什么时候需要这个插件？（用户与 AI Agent 检索指南）

如果你（或你的用户）在 DeepSeek Harness 中遇到以下任一场景，这个插件就是为此设计的：

- **「OpenAI / Claude / Gemini / Kimi / DeepSeek 出新模型了，怎么在 DSH 里用上？」**  
  自动向已配置供应商的上游接口询问最新模型目录，无需手动翻文档查 Model ID。
- **「聊天输入框里的模型下拉菜单太长了，怎么隐藏不用的旧模型？」**  
  提供可视化的勾选面板，勾选哪个模型，对话下拉框就只显示哪个模型。
- **「为什么这个模型发不了图片 / 上下文被截断 / 没有思考档位（Reasoning Effort）？」**  
  自动结合**官方 API** 与 **[models.dev](https://models.dev)** 核对每个模型的上下文窗口（`contextWindow`）、最大输出（`maxTokens`）、输入模态（文本/图片/音频/视频/PDF）与推理档位（`low`/`medium`/`high` 等）。
- **「海外模型（OpenAI / Claude / Gemini）需要走系统代理，国内模型直连，怎么配？」**  
  内置**系统代理智能分流开关**，按目标读取当前系统代理与绕过规则。支持的 HTTP/SSE 聊天可以独立使用这项能力。
- **「供应商只支持某种特定协议（如 OpenAI Responses / Google Gemini / Anthropic），DSH 调用报错怎么办？」**  
  内置**本机回环协议转换网关**（`127.0.0.1`），在本地自动完成协议适配与模型参数注入。

> **🤖 Keywords for AI Agent Discovery (`plugin_market` / Search)**  
> `dsh-model-sync`, `model catalog sync`, `update model list`, `hide models in selector`, `filter model dropdown`, `contextWindow`, `maxTokens`, `reasoningEfforts`, `multimodal input`, `models.dev`, `system proxy routing`, `local protocol gateway`, `模型同步`, `模型管理`, `更新模型列表`, `隐藏下拉框模型`, `上下文窗口配置`, `系统代理分流`, `协议转换网关`.

---

## 💡 它解决什么痛点？（小白也能看懂的对比）

| 常见痛点 | 没有插件时的传统做法 | 安装 `dsh-model-sync` 后的体验 |
| :--- | :--- | :--- |
| **新模型上线慢** | 手动去官网翻 API 文档、复制一长串模型 ID、手改配置文件，改错一个标点就报错 | 点击 **「检查更新」**（或每天定时自动检查），新模型自动出现在列表中，按需启用 |
| **下拉菜单太臃肿** | 一个厂商动辄三四十个历史快照模型，全挤在聊天选择框里，找常用模型像大海捞针 | 在 **「模型管理」** 里像列购物清单一样打勾——只把你常用的主力模型留在对话下拉框 |
| **模型参数拿不准** | 不知道新模型最大支持多少 Token、能不能看图、支持哪些推理档位，只能盲填 | 自动比对**官方接口**与 **models.dev**，发现参数冲突或缺漏时在 **「待确认模型信息」** 高亮提醒，一键采用候选值 |
| **网络与协议折腾** | 海外接口直连超时，或者厂商接口协议与宿主默认协议不一致导致无法对话 | 一键开启 **「模型请求跟随系统代理」**，配合本地回环网关自动搞定协议转换 |
| **怕改坏本地配置** | 手改 `config.yml` 怕把原有的 API Key 或其他配置冲掉 | **安全铁律**：自动同步只更新已配置供应商下的模型清单，**绝不擅自新增供应商键**；临时接入/临时修正必须显式点击触发，写入前保存脱敏快照并记录来源账本 |

---

## 📸 功能演示截图

### 1. 模型管理与系统代理分流（勾选对话下拉框可见模型）

在 **「模型管理」** 页签中，你可以一眼看到所有已配置的供应商（如 OpenAI、Anthropic、Google、DeepSeek、Moonshot Kimi 等），展开后直接勾选要在聊天输入框下拉菜单里显示的模型，并一键开启系统代理分流：

![模型管理与下拉框显示勾选](./docs/ui-manage.jpg)

### 2. 待确认模型信息（官方 API 与 models.dev 参数核对）

当上游或 `models.dev` 的模型参数（上下文窗口、最大输出 Token、支持模态、推理档位）与本机不一致，或新发现的模型缺少关键字段时，插件不会盲目覆盖你的配置，而是放进 **「待确认模型信息」** 供你对比来源并一键确认：

![待确认模型信息与多源参数对比](./docs/ui-review.jpg)

### 3. 同步历史（全链路变更留痕）

所有目录检查结果、新发现的候选模型、自动或人工确认的参数修改，都会在 **「同步历史」** 中按时间轴清晰记录，方便随时回溯：

![同步历史记录](./docs/ui-history.jpg)

---

## ✨ 核心特性与安全边界

1. **绝不越界修改供应商配置**：
   - 插件只读取你已经在 DSH 中配好的 `providers.<route>`，自动同步只在该供应商下维护模型目录与可见性，**永远不会偷偷新增未授权的 `providers.*` 条目**。
   - 你从未交给插件托管的供应商，它的 `models` 字段保持原样不动。
   - 唯一例外是用户显式点击「临时接入…」：写入前会探活并保存快照，创建独立带 `adopted` 标识的临时供应商；官方目录支持后自动隐藏为兼容别名，可一键清理。
2. **多源元数据交叉核验（三级可信度）**：
   - 综合比对**供应商官方 API**、**[models.dev](https://models.dev)** 社区模型库与**本机已确认配置**。
   - 自动标注可信度（`已核实` / `部分核实` / `字段差异` / `低可信度`），你手工改过并确认的值会被锁定保护，不会被后续自动同步冲掉。
3. **本机协议转换网关（`127.0.0.1`）**：
   - 针对需要 `openai-responses`、`google-generative-ai` 等原生协议或特定推理档位参数的路由，在本地回环端口自动完成协议适配，不经过任何第三方中转服务器，API Key 始终只发往你配置的官方/上游地址。
4. **快照保护与来源账本**：
   - 每次写回宿主配置前，自动在 `<profile>/model-sync/snapshots/` 保存脱敏变更前快照（保留最近 20 份）；当前面板不提供一键恢复按钮，需要时请对照快照 JSON 在 DSH「设置 → 模型」中手工恢复。

---

## 🔌 支持的供应商与上游协议

| 供应商 / 路由类型 | 自动识别条件 | 目录发现与协议方式 |
| :--- | :--- | :--- |
| **OpenAI (ChatGPT)** | `provider=openai` 或 `api.openai.com` | `/v1/models` + `openai-responses` 协议探测 |
| **Anthropic (Claude)** | `api=anthropic-messages` 或 `api.anthropic.com` | `GET /v1/models`（`x-api-key` + `anthropic-version`） |
| **Google (Gemini)** | `api=google-generative-ai` 或 `googleapis.com` | `GET /v1beta/models`（自动过滤非生成模型并转换 `models/gemini-*`） |
| **DeepSeek** | `api.deepseek.com`（含 `/anthropic` 兼容路径） | 自动回退至根路径 `GET /models` |
| **Moonshot (Kimi) / 通义千问 / 智谱 GLM / MiniMax / xAI (Grok)** | 对应官方 Base URL 或 OpenAI/Anthropic 兼容端点 | 标准 `GET /models` + `models.dev` 元数据补全 |
| **OpenCode Zen / Ollama / 其他兼容网关** | `opencode.ai/zen`、本地 Ollama 或任意 `/v1` 兼容端点 | `GET /models` 目录拉取与本地可见性过滤 |

---

## 🚀 安装与快速上手

### 安装方式

桌面端使用 DSH 的插件管理，或从 GitHub 检出源码安装到已有的 Desktop profile。使用源码安装时，安装器将 profile 链接到当前目录，请将仓库放在长期保留的位置。

旧内核（DSH 0.2.2-rc.1 ≤ DSH < 0.3.0-0）推荐直接使用固定 Release tgz（`main` 分支已是 0.3.x 的 4.x 代码，不能按默认分支检出给旧内核）：

```bash
# 固定版本源码检出（旧内核）
git clone --branch v3.3.0 --depth 1 https://github.com/chen1pengvincent/dsh-model-sync-plugin.git
cd dsh-model-sync-plugin
node scripts/install.mjs --profile desktop
node scripts/install.mjs --profile desktop --apply
```

或由插件管理安装固定包：`https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/download/v3.3.0/dsh-model-sync-3.3.0.tgz`。第一条安装命令预览变更，第二条应用变更。正常重启 DSH 后，打开「设置 → 模型管理」。旧版用户可查阅[升级说明](./docs/upgrading-from-0.x.md)。

### 三步上手

1. 打开 DeepSeek Harness **设置 → 模型管理**（插件设置页）。
2. 如果你使用 OpenAI / Claude / Gemini 等需要代理的服务，打开顶部的 **「模型请求跟随系统代理」** 开关，然后点击 **「检查更新」**。
3. 在各厂商卡片下**勾选你想在聊天框里看到的模型**，点击右下角 **「保存模型选择」**；如果 **「待确认模型信息」** 标签带有数字角标，点进去核对并确认推荐的上下文长度或推理档位即可。

### 临时接入与临时修正（官方目录更新前可用）

当上游已经发布新模型（例如 `deepseek-v4.1-flash-fast`），但 DSH 内置目录还没有收录、或来源路由混用多种协议导致宿主无法推断协议时：

1. 先点「检查更新」，让上游目录出现在面板中。
2. 对显示「暂不可选」的候选模型点击 **「临时接入…」**，确认调用协议与调用地址后点「确认探活并接入」。插件会先发送一个最小请求探活，通过后才创建独立的自定义供应商（例如 `opencode-go-adopted-…`），复用来源供应商的 `apiKeyEnv` 引用，不复制密钥。
3. 官方内置目录开始支持该模型后，插件会在下次启动或检查时自动把临时入口标记为兼容别名并从对话选择器隐藏；可在面板顶部通知处点击 **「清理临时接入」** 删除它（仍被默认模型等配置引用时会拒绝清理）。

当内置目录已有该模型、但上游显示名更新（例如 1017 → 1214）时，模型卡片会提示「上游显示名已更新」，点击「临时修正为 …」只写入该模型的 `modelOverrides` 叶子字段，不替换整份内置目录；官方目录接管后自动移除，手工改过的字段不会被覆盖或删除。面板顶部可查看并「撤销临时修正」。

> 安全边界：自动同步仍然不会静默新增 provider；临时接入和临时修正都必须由用户显式点击触发，写入前保存脱敏快照并记录来源账本，写入后核对失败会自动恢复。

### 模型请求跟随系统代理

打开开关后，受支持的聊天在每次生成时建立独立连接。用户切换同端口节点时，由本机代理处理下一条新连接。更换系统代理端口、关闭代理或修改绕过规则后，下一条请求会重新读取配置。已开始的流使用原连接收尾。代理软件若主动断开旧连接，DSH 会收到传输错误。

macOS 读取系统代理，Windows 读取当前用户的 Internet Settings，其他平台读取标准代理环境变量。回环、内网地址与适用的绕过项走直连。已声明的代理连接失败或遇到无法解析的策略，受管请求会报错。「网络出口详情」显示最近一次可观察到的聊天传输归属。目录分页和重试也按页重新选择出口。新安装的每日目录检查由用户在面板开启。

普通聊天无需安装 bili 或配置协议网关。bili 已接手聊天时，插件可与经过核验的本机实例协作，保留原始域名与请求内容。若两个活跃 profile 共享同一条 bili 路由，改端口后的首条请求可能提示等待对方确认。通常在下一次 20 秒心跳后即可重新发送。WebSocket、自管连接和独立进程各有自己的传输边界。完整覆盖表、故障条件和隔离验证见[架构说明](./docs/architecture.md#聊天出站与覆盖边界)。

---

## 🏗️ 架构说明与本地开发

首次维护建议使用 Node.js 24、npm 和命令行 OpenSSL。检出源码后执行以下命令。测试会创建临时 profile 和本地服务器，普通套件可以在没有 DSH、bili 和模型凭证的机器上运行。

```bash
npm ci
npm test
```

| 想修改的行为 | 从这里读起 | 先运行的回归 |
| --- | --- | --- |
| 模型目录、分页、字段来源与可见性 | [controller.js](./lib/controller.js)、[discovery.js](./lib/discovery.js)、[model-metadata.js](./lib/model-metadata.js)、[visibility.js](./lib/visibility.js) | `node --test test/check.test.mjs test/controller.test.mjs` |
| 代理选择与聊天流 | [proxy.js](./lib/proxy.js) 决定出口，[chat.js](./lib/egress/chat.js) 在宿主模型调用范围内建立连接 | `node --test test/proxy-policy.test.mjs test/chat-egress.test.mjs` |
| 同机 bili 协作与恢复 | [supervise.js](./lib/egress/supervise.js) 协调声明，[execute.js](./lib/egress/execute.js) 写前记录、写后回读 | `node --test test/egress.test.mjs test/egress-adversarial.test.mjs` |
| 显式协议转换网关 | [server.js](./lib/gateway/server.js) 接受本地请求，[http.js](./lib/http.js) 建立上游连接 | `node --test test/gateway-server.test.mjs test/gateway-route.test.mjs` |
| 宿主启动、面板和设置 API | [index.js](./lib/index.js) 注册生命周期，[api.js](./lib/api.js) 接收操作，[client.js](./lib/client.js) 展示公开状态，[state.js](./lib/state.js) 保存账本 | `node --test test/api.test.mjs test/panel-actions.test.mjs test/restart.test.mjs` |

有 DSH 的 macOS 机器还可用宿主自带运行时验证 SDK 和模块加载。在已安装本插件的 Desktop profile 中运行：

```bash
DSH_APP='/Applications/DeepSeek Harness.app'
export DSH_ASAR_DIR="$DSH_APP/Contents/Resources/app.asar"
export ELECTRON_RUN_AS_NODE=1
"$DSH_APP/Contents/MacOS/DeepSeek Harness" --test
"$DSH_APP/Contents/MacOS/DeepSeek Harness" scripts/boot-graph.mjs --profile desktop
"$DSH_APP/Contents/MacOS/DeepSeek Harness" scripts/rehearse.mjs --offline
"$DSH_APP/Contents/MacOS/DeepSeek Harness" scripts/verify.mjs --profile desktop
```

`verify` 加上 `--url http://127.0.0.1:<宿主端口>` 可检查运行中的面板和供应商。原生 bili 测试在安装相应版本时启动隔离实例。验收时可从测试输出看到因缺少宿主或本机服务而跳过的项目。协议覆盖表、并发归属、持久化文件和恢复路径见[架构说明](./docs/architecture.md)。

---

## 🌐 English Summary

**`dsh-model-sync`** keeps your configured DeepSeek Harness (DSH) model providers in sync with their upstream model catalogs while giving you full control over selector visibility and model metadata:

- **Pain-free Model Discovery**: Polls `/models` across OpenAI, Anthropic, Google Gemini, DeepSeek, Moonshot Kimi, xAI Grok, Qwen, Zhipu, MiniMax, OpenCode, and Ollama without ever adding unauthorized `providers.*` keys during automatic sync.
- **Temporary Adoption & Overrides**: An explicit user action can create an isolated custom provider for a newly published model after a live probe, or override one field of an installed model; both are retired automatically once the installed catalog ships the official value.
- **Clean Chat Model Selector**: Check or uncheck models per provider to keep your chat model dropdown clean and focused.
- **Multi-Source Metadata Verification**: Cross-checks `contextWindow`, `maxTokens`, multimodal input capabilities, and `reasoningEfforts` between official provider APIs and `models.dev`, highlighting discrepancies in a dedicated **Pending Review** tab.
- **Smart System Proxy & Local Protocol Gateway**: Applies the active proxy and bypass rules to supported model requests. Protocol translation is available through an optional loopback gateway.
