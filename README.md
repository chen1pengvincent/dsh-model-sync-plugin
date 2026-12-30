# dsh-model-sync-plugin

**DeepSeek Harness (DSH) 模型目录自动同步、参数校准与下拉框显示管理插件。**  
*Auto-discover upstream LLM catalogs, calibrate model metadata (`contextWindow`, `maxTokens`, multimodal inputs, reasoning efforts), and curate which models appear in your DSH chat selector.*

[![Version](https://img.shields.io/badge/version-5.0.1-blue.svg)](./package.json)
[![DSH Engine](https://img.shields.io/badge/DSH-0.3.x%20%7C%200.4.x-0f172a.svg)](./package.json)
[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-green.svg)](./LICENSE)

> **版本与兼容性**　5.0.1 同时支持 DSH 0.3.x 与 0.4.x（`engines.dsh: ^0.3.0-rc.1 || ^0.4.0-alpha.1`，0.3.0-rc.1 起、0.5.0 之前）。5.0.0 已在 **DSH 0.4.0-alpha.1** 上使用其自带 Node 24.22.3 完成全量回归和真实宿主验证：从宿主内置目录读取 32 个 `opencode-go` 模型、写入 `modelOverrides` 临时修正、隐藏模型并从模型目录投影中移除；5.0.1 继承该兼容性，并在 **DSH 0.4.0-rc.2** 上通过宿主契约预检（`engines.dsh`、`models/catalog → modelController`、选择器刷新事件）。5.0.1 修复了 OpenCode / OpenCode Go 上游目录中 `chat-completions`、`responses`、`messages`、`generate-content` 等 API 键被误判为不可核对协议的问题，并把 `anthropic-messages` 的镜像地址归一化到 SDK 期望的根地址；插件路由显式声明必需的鉴权。测试使用本地模拟供应商，不消耗真实账户额度。
>
> **npm 包名是 `dsh-model-sync-plugin`。** npm 上的 `dsh-model-sync` 是其他维护者的无关包，不能用于本插件。升级只更换包名与安装来源：数据目录 `<profile>/model-sync/`、HTTP 前缀 `/model-sync`、账本 v2 和既有模型配置都保留。
>
> **按内核选择固定版本 / Choose the release pinned to your kernel：**
>
> | DSH 内核 / Kernel | 插件版本 / Plugin | 固定安装包 / Pinned tarball |
> | :--- | :--- | :--- |
> | **0.3.0-rc.1 ≤ DSH < 0.5.0**（含 0.3.x、0.4.0-alpha.1 与 0.4.x） | **v5.0.1** | [dsh-model-sync-plugin-5.0.1.tgz](https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/download/v5.0.1/dsh-model-sync-plugin-5.0.1.tgz) |
> | **0.2.2-rc.1 ≤ DSH < 0.3.0-0**（旧 0.2.x 内核） | **v3.3.0** | [dsh-model-sync-3.3.0.tgz](https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/download/v3.3.0/dsh-model-sync-3.3.0.tgz) |
>
> 手动安装 tarball 时使用表中的**固定 tgz 地址**（DSH 0.3.x / 0.4.x 也可通过 npm 安装 `dsh-model-sync-plugin@5.0.1`；若 npm 尚未显示 5.0.1，请使用表中的固定 tgz）。GitHub `releases/latest`、`main` 和无版本 Git 地址不会按 DSH 内核自动选择插件版本；旧内核不要使用这些入口安装 4.x/5.x。两个版本的发布包都带有上述 `engines.dsh` 边界，选错版本时由 DSH 拒绝安装或启用。**DSH 0.3.0-rc.0 不在两个版本的支持范围内**，请先升级到 RC4 或更高版本再安装 v5.0.1。
>
> **Version compatibility / routing:** Use **v5.0.1** for `0.3.0-rc.1 <= DSH < 0.5.0` (including 0.3.x, 0.4.0-alpha.1 and 0.4.x) and **v3.3.0** for `0.2.2-rc.1 <= DSH < 0.3.0-0`. Version 5.0.0 was verified on DSH 0.4.0-alpha.1's real host; version 5.0.1 carries that base forward and was verified against DSH 0.4.0-rc.2's host contract. For manual tarball installs, always use the pinned tarball URL below (the same version is also available from npm as `dsh-model-sync-plugin@5.0.1`; use the pinned tarball if npm does not serve 5.0.1 yet). GitHub Latest, `main`, and unversioned Git specs do not perform kernel-aware version selection; DSH enforces each package's `engines.dsh` at installation and activation. DSH 0.3.0-rc.0 is unsupported by both releases. The npm package is **`dsh-model-sync-plugin`**; `dsh-model-sync` on npm belongs to an unrelated maintainer.

---

## 安装 / Install

**固定 tarball 安装（v5.0.1 当前可用）**：在 **插件（Plugins）→ 添加插件** 粘贴固定地址，或使用 CLI：

```bash
dsh plugin --profile <profile> add https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/download/v5.0.1/dsh-model-sync-plugin-5.0.1.tgz
```

> 把 `<profile>` 替换成你的 profile 名（例如 `desktop`）；桌面端优先使用插件页安装。

**npm 注册表（npm 发布 5.0.1 后可安装并可在 DSH 插件详情页一键更新）**：在 DSH 侧边栏打开 **插件（Plugins）→ 添加插件**，输入 `dsh-model-sync-plugin@5.0.1`（发布未满 24 小时时请带版本号，避免 pnpm 最短发布时间策略跳过最新版）；非 desktop profile 可用 CLI：

```bash
dsh plugin --profile <profile> add dsh-model-sync-plugin@5.0.1
```

若 npm 上的 `dsh-model-sync-plugin` 最新版仍是 5.0.0，请先使用上面的固定 tarball。npm 5.0.1 发布后，在 DSH 插件详情页即可一键更新。

**旧 0.2.x 内核（0.2.2-rc.1 ≤ DSH < 0.3.0-0）**：使用 **v3.3.0** 固定安装包，不要安装 4.x / 5.x：

```bash
dsh plugin --profile <profile> add https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/download/v3.3.0/dsh-model-sync-3.3.0.tgz
```

从旧包名 `dsh-model-sync` 或旧 tarball 升级：请在 DSH 插件管理中先移除旧条目，再按上方固定 tarball 或 npm 方式安装一次（数据目录、账本和模型配置保留）。

---

## 🔍 什么时候需要这个插件？（用户与 AI Agent 检索指南）

如果你（或你的用户）在 DeepSeek Harness 中遇到以下任一场景，这个插件就是为此设计的：

- **「OpenAI / Claude / Gemini / Kimi / DeepSeek 出新模型了，怎么在 DSH 里用上？」**  
  自动向已配置供应商的上游接口询问最新模型目录，无需手动翻文档查 Model ID。
- **「聊天输入框里的模型下拉菜单太长了，怎么隐藏不用的旧模型？」**  
  提供可视化的勾选面板，勾选哪个模型，对话下拉框就只显示哪个模型。
- **「为什么这个模型发不了图片 / 上下文被截断 / 没有思考档位（Reasoning Effort）？」**  
  自动结合**官方 API** 与 **[models.dev](https://models.dev)** 核对每个模型的上下文窗口（`contextWindow`）、最大输出（`maxTokens`）、输入模态（DSH 0.3 支持文本/图片）与推理档位（`low`/`medium`/`high` 等）。
- **「海外模型（OpenAI / Claude / Gemini）需要走系统代理，国内模型直连，怎么配？」**  
  内置**系统代理智能分流开关**，按目标读取当前系统代理与绕过规则。支持的 HTTP/SSE 聊天可以独立使用这项能力。
- **「供应商只支持某种特定协议（如 OpenAI Responses / Google Gemini / Anthropic），DSH 调用报错怎么办？」**  
  内置**本机回环协议转换网关**（`127.0.0.1`），在本地自动完成协议适配与模型参数注入。

> **🤖 Keywords for AI Agent Discovery (`plugin_market` / Search)**  
> `dsh-model-sync-plugin`, `dsh-model-sync`, `model catalog sync`, `update model list`, `hide models in selector`, `filter model dropdown`, `contextWindow`, `maxTokens`, `reasoningEfforts`, `multimodal input`, `models.dev`, `system proxy routing`, `local protocol gateway`, `模型同步`, `模型管理`, `更新模型列表`, `隐藏下拉框模型`, `上下文窗口配置`, `系统代理分流`, `协议转换网关`.

---

## 💡 它解决什么痛点？（小白也能看懂的对比）

| 常见痛点 | 没有插件时的传统做法 | 安装 `dsh-model-sync-plugin` 后的体验 |
| :--- | :--- | :--- |
| **新模型上线慢** | 手动去官网翻 API 文档、复制一长串模型 ID、手改配置文件，改错一个标点就报错 | 点击 **「检查更新」**（或每天定时自动检查），新模型自动出现在列表中，按需启用 |
| **下拉菜单太臃肿** | 一个厂商动辄三四十个历史快照模型，全挤在聊天选择框里，找常用模型像大海捞针 | 在 **「模型管理」** 里像列购物清单一样打勾——只把你常用的主力模型留在对话下拉框 |
| **模型参数拿不准** | 不知道新模型最大支持多少 Token、能不能看图、支持哪些推理档位，只能盲填 | 自动比对**官方接口**与 **models.dev**，发现参数冲突或缺漏时在 **「模型管理」** 高亮提醒，一键采用候选值 |
| **网络与协议折腾** | 海外接口直连超时，或者厂商接口协议与宿主默认协议不一致导致无法对话 | 一键开启 **「模型请求跟随系统代理」**，配合本地回环网关自动搞定协议转换 |
| **怕改坏本地配置** | 手改 `config.yml` 怕把原有的 API Key 或其他配置冲掉 | **安全铁律**：只更新已配置供应商下的模型清单，**绝不擅自新增供应商键**；每次写入前自动保存脱敏配置快照（保留最近 20 份），便于人工比对与恢复 |

---

## 面板使用示例

下图使用示例数据，模型参数以实际供应商为准。

### 1. 模型选择

展开供应商，在按厂商分组的双列卡片中勾选已接入的模型。搜索、已显示及未显示筛选只影响当前视图。保存只改变对话菜单中的可见性：隐藏只过滤 `groups` 与 `routableProviders`；`default`、`failures`、`auxiliarySlots` 与 `auxiliaryAutomatic` 原样保留。隐藏模型仍可被默认选择或辅助模型 Automatic 选中，因为辅助模型实际解析读取的是未过滤的适配器目录。

![按厂商分组的模型选择](./docs/ui-manage.jpg)

### 2. 模型管理

在左侧按供应商、厂商和模型定位条目。右侧每一行都列出当前值、参考来源和人工设置。选中「修改」可编辑字段，选中「对照来源」可同时核对各来源给出的值。已接入模型的地址和协议收在「调用配置」里。

![模型管理与逐项核对](./docs/ui-review.jpg)

### 3. 同步历史

从详情进入相关记录时，只显示同一供应商和完整调用 ID 的事件。清除限定后可按名称、供应商或事件类型搜索。

![按供应商和事件筛选同步历史](./docs/ui-history.jpg)

---

## ✨ 核心特性与安全边界

1. **绝不越界修改供应商配置**：
   - 插件只读取你已经在 DSH 中配好的 `providers.<route>`，只在该供应商下维护模型目录与可见性，**永远不会偷偷新增未授权的 `providers.*` 条目**。
   - 你从未交给插件托管的供应商，它的 `models` 字段保持原样不动。
2. **字段来源与人工锁定**
   - A 表示所支持的字段均由上游提供。B 表示需 DSH 内置目录补齐。C 表示还用到了 models.dev 中精确匹配的模型。D 表示仍有资料缺失，包括可选的推理档位。
   - 人工设置单独展示。分级只说明资料完整性和来源，调用权限、剩余额度和实际效果需要另行核实。
3. **本机协议转换网关（`127.0.0.1`）**：
   - 针对需要 `openai-responses`、`google-generative-ai` 等原生协议或特定推理档位参数的路由，在本地回环端口自动完成协议适配，不经过任何第三方中转服务器，API Key 始终只发往你配置的官方/上游地址。
4. **写前快照保护**：
   - 每次写回宿主配置前，自动在 `<profile>/model-sync/snapshots/`（例如 `~/.dsh/profiles/desktop/model-sync/snapshots/`）保存变更前的脱敏配置快照，保留最近 20 份，权限 0600。快照用于人工比对与恢复；**当前面板不提供一键恢复按钮**，如遇上游目录异常，请对照快照 JSON 在 DSH「设置 → 模型」中手工恢复，或先备份整个 profile 再操作。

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

### 安装方式（DSH 0.3.x / 0.4.x）

5.0.1 同时支持 **0.3.0-rc.1 ≤ DSH < 0.5.0**（`engines.dsh: ^0.3.0-rc.1 || ^0.4.0-alpha.1`）；旧 0.2.x 内核请按上表使用 v3.3.0 固定安装包。安装使用 DSH 自带的插件管理，不再写 `pnpm.overrides` / `dsh.desktop.generationProjection`。

> **npm 发布状态**：v5.0.1 的 GitHub 固定 tarball 已发布；npm 上的 `dsh-model-sync-plugin@5.0.1` 由维护者另行发布。如果 `npm view dsh-model-sync-plugin version` 仍是 5.0.0，请直接使用下面的方式二（固定 tarball）。npm 5.0.1 可用后，方式一仍可在 DSH 插件页一键更新。

#### 方式一：npm 注册表与 DSH 插件页一键更新（5.0.1 在 npm 发布后推荐）

在 DSH 侧边栏打开 **插件（Plugins）→ 添加插件**，输入包名：

```
dsh-model-sync-plugin@5.0.1
```

首次安装也可只填 `dsh-model-sync-plugin`。**不要输入 `dsh-model-sync`**（npm 上同名包属于其他维护者）。从 npm 安装后，插件详情页会检查 npm 上的新版本并直接提供 **「更新」** 按钮：以后发布新版本时，在 DSH 里点一下即可，不需要另开对话、下载 tgz 或手工替换文件。

非 desktop 的自建 profile 也可用 CLI：

```bash
dsh plugin --profile <profile> add dsh-model-sync-plugin@5.0.1
```

**从旧版（GitHub tarball 安装的 4.x 及更早版本）升级**：旧安装源不会被宿主自动改成 npm。请在 DSH 插件管理中移除旧的 `dsh-model-sync` 安装，再按上面或方式二安装 `dsh-model-sync-plugin@5.0.1`；数据目录、账本和模型配置保留。之后即可使用插件页一键更新。

#### 方式二：GitHub Release tarball（手动安装）

在 DSH 侧边栏打开 **插件（Plugins）→ 添加插件**，粘贴 GitHub Release 的 tgz 地址：

```
https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/download/v5.0.1/dsh-model-sync-plugin-5.0.1.tgz
```

宿主工具等价调用：`plugin_manager action=install_bundle target=<上面的 tgz 地址>`。安装后按提示重启或刷新 DSH，使 Host 与客户端代码生效。

> GitHub tarball / Git / 本地目录安装不属于 npm 注册表来源，DSH 插件页不会为它们显示版本更新列表；若希望以后在插件页一键更新，请在 npm 5.0.1 发布后改用上面的 npm 安装方式。

#### 旧内核安装（0.2.2-rc.1 ≤ DSH < 0.3.0-0）

旧 0.2.x 内核请使用 **v3.3.0 固定地址**，不要安装 4.x，也不要用 `latest`、`main` 或无版本 Git 地址代替：

```
https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/download/v3.3.0/dsh-model-sync-3.3.0.tgz
```

#### 方式三：源码/本地开发安装（仅源码仓库）

以下命令仅在检出本仓库时可用（`scripts/dev/` 不随发布 tarball 分发），并默认面向 macOS 上安装的 DSH Desktop 应用（其他平台请先设置 `DSH_APP` 等环境变量）。

```bash
# 1. 打包（使用 DSH 自带的 Node/pnpm，产物写入 .local-builds/tgz/）
node scripts/dev/pack.mjs

# 2. 由 root agent / 宿主执行工具调用（脚本只打印，不改 profile）
plugin_manager action=install_bundle target=/abs/path/.local-builds/tgz/dsh-model-sync-plugin-5.0.1-local.<stamp>.tgz
#    重试同一 tarball 时先：plugin_manager action=remove_bundle target=dsh-model-sync-plugin

# 3. 重启 DSH 后核对
node scripts/dev/verify-local.mjs --live
```

安装/回滚前先 `node scripts/dev/snapshot-profile.mjs` 记录基线；回滚路径用 `node scripts/dev/rollback-local.mjs` 查看。完整脚本清单见 [docs/architecture.md](./docs/architecture.md) 与 [docs/DETAIL.md](./docs/DETAIL.md)。从旧版升级请查阅[升级说明](./docs/upgrading-from-0.x.md)。

Release 安装后，插件目录只含运行所需文件，不含 `scripts/`、`test/` 或 `scripts/dev/`；开发与验收脚本请在源码仓库中运行。

### 三步上手

1. 打开 **设置 → 模型管理**，按需开启系统代理。在「模型管理」中点 **检查上游** 读取最新目录。手动检查和自查不会把模型参数写回 DSH。
2. 在 **模型管理** 里选择模型。可直接接入、补齐资料、临时接入，或在支持的供应商下手动新增、复制后修改。将更改加入草稿，预览并确认保存。不同模型的草稿各自保留，关闭面板后未保存的草稿会丢弃。
3. 新接入的模型默认隐藏。进入 **模型选择** 勾选并保存，随后即可在对话菜单里找到。系统代理、连接设置、自查和原有「检查更新」集中在「模型选择」。

### 检查和更新

| 在「模型管理」操作 | 结果 |
|---|---|
| **检查上游** | 刷新供应商目录和参考资料，供逐项核对。与「模型选择」里的「检查更新」一样，保留现有配置。 |
| **一键应用所有上游更新** | 先重新获取全部供应商的目录，再更新已接入模型的可跟随字段。当前搜索和筛选不限制范围。展开结果可按供应商核对更新、保留、跳过和失败情况。 |
| **自动检查并应用** | 默认关闭，升级保留原开关。开启后每天按本机时间执行相同的安全更新。错过整点时下次启动补查一次。修改时间或首次开启从下一次整点计划开始生效。 |

手动批量和自动更新仅使用本次查到的上游资料。上游没提供的字段、人工锁定、在 DSH 中手动修改的值和归属不明的旧值都会保留。目录不完整、ID 重复、调用路径变化或参数与上下文限制冲突时，跳过相关供应商或字段。新模型仍需手动接入。批量与自动更新不改变调用 ID、地址、协议或对话显隐，也不发送推理请求。「同步历史」中可以按「应用上游更新」筛选结果。

### 调用配置和人工设置

- **同一供应商、同一调用 ID** 的显示名从 1017 变为 1214 时，可只更新名称。名称变更不会改写调用 ID、地址、协议或历史会话。不同 ID 分开处理。上游没有披露底层版本时，插件不能判断实际运行的是哪个版本。
- **锁定单个字段**。例如，上游最大输出原为 512K，你保存了 200K，此后上游变为 1500K。当前配置仍为 200K。选择「保留我的值」后同一差异不再提醒。「仅采用这次」使用新值并锁定。「采用并跟随上游」解除该项锁定。保存时会检查上下文窗口能否容纳新的最大输出。
- 「模型选择 → 连接设置」中的定时检查与「模型管理 → 自动检查并应用」共用一套开关和时间。
- **输入能力** 支持文本、图像、多选，至少一项。DSH 0.3.0-rc.4 不能把音频、视频、PDF 写成独立输入类型。实际发送能力取决于模型和宿主。推理档位可多选，也可全部关闭。宿主仅允许供应商统一配置的参数会显示为只读。

### 临时接入和调用测试

当上游提供了新 ID（例如 `deepseek-v4.1-flash-fast`），而内置目录尚未支持时，在 **模型管理** 检查调用协议和同源地址，选择「预览临时接入」并确认。插件会为该模型写入独立入口，沿用原供应商的凭证引用。普通接入继续使用原供应商。账号托管、网关转发或缺少合适凭证引用的路由可能无法创建临时入口。

保存只检查配置。只有确认「调用测试」时才会发送一次真实推理请求，可能产生费用。测试遇到 429、额度不足或网络故障时，已保存的设置保留。仅图像模型无法进行文本测试。

当 DSH 目录正式支持同一模型，插件在启动核对时可将临时入口隐藏为兼容别名。确认旧会话不再需要它后，可在详情中清理。清理前会核对归属、外部修改和配置引用。对已安装模型的临时修正也可按字段撤销。

### 模型请求跟随系统代理

打开开关后，受支持的聊天在每次生成时建立独立连接。用户切换同端口节点时，由本机代理处理下一条新连接。更换系统代理端口、关闭代理或修改绕过规则后，下一条请求会重新读取配置。已开始的流使用原连接收尾。代理软件若主动断开旧连接，DSH 会收到传输错误。

macOS 读取系统代理，Windows 读取当前用户的 Internet Settings，其他平台读取标准代理环境变量。回环、内网地址与适用的绕过项走直连。已声明的代理连接失败或遇到无法解析的策略，受管请求会报错。「网络出口详情」显示最近一次可观察到的聊天传输归属。目录分页和重试也按页重新选择出口。新安装的每日目录检查由用户在面板开启。

普通聊天无需安装 bili 或配置协议网关。bili 已接手聊天时，插件可与经过核验的本机实例协作，保留原始域名与请求内容。若两个活跃 profile 共享同一条 bili 路由，改端口后的首条请求可能提示等待对方确认。通常在下一次 20 秒心跳后即可重新发送。WebSocket、自管连接和独立进程各有自己的传输边界。完整覆盖表、故障条件和隔离验证见[架构说明](./docs/architecture.md#聊天出站与覆盖边界)。

---

## 🏗️ 架构说明与本地开发

首次维护建议使用 Node.js 24、npm 和命令行 OpenSSL。检出源码后执行以下命令。测试会创建临时 profile 和本地服务器，普通套件可以在没有 DSH、bili 和模型凭证的机器上运行。

聊天出站只使用 Undici 的公共 API（`Agent`/`ProxyAgent`/`Pool`/`Dispatcher1Wrapper`），**同时支持并测试 Undici 7 与 8**（矩阵入口 `node scripts/dev/matrix.mjs --undici 7.30.1,8.12.4`，用例在 `test/transport.test.mjs`）。宿主缺少兼容副本时：直连/回环请求降级为宿主 fetch（`delegated`），需要代理的请求以 `transport-unavailable` 失败，绝不静默回退直连。

```bash
npm ci
npm test
```

| 想修改的行为 | 从这里读起 | 先运行的回归 |
| --- | --- | --- |
| 模型目录、分页、字段来源与可见性 | [controller.js](./lib/controller.js)、[discovery.js](./lib/discovery.js)、[catalog/model-metadata.js](./lib/catalog/model-metadata.js)、[visibility.js](./lib/visibility.js) | `node --test test/check.test.mjs test/controller.test.mjs` |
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

`verify` 加上 `--url http://127.0.0.1:<宿主端口>` 可检查运行中的面板和供应商。宿主的目录投影契约可用 `node scripts/contract-preflight.mjs`（或 `npm run contract`）在升级 DSH 后先跑一遍：它校验 `engines.dsh`、`models/catalog → modelController` 描述符与官方选择器的刷新事件。本地打包与传输矩阵分别用 `node scripts/dev/pack.mjs` 和 `node scripts/dev/matrix.mjs`（矩阵需要读取 app.asar 中的 undici 8 副本，请用 Electron-as-node 运行，脚本会自动切换到兼容环境）。原生 bili 测试在安装相应版本时启动隔离实例。验收时可从测试输出看到因缺少宿主或本机服务而跳过的项目。协议覆盖表、并发归属、持久化文件和恢复路径见[架构说明](./docs/architecture.md)。

---

## 🌐 English Summary

**`dsh-model-sync-plugin`** keeps your configured DeepSeek Harness (DSH) model providers in sync with their upstream model catalogs while giving you full control over selector visibility and model metadata:

- **Pain-free Model Discovery**: Polls `/models` across OpenAI, Anthropic, Google Gemini, DeepSeek, Moonshot Kimi, xAI Grok, Qwen, Zhipu, MiniMax, OpenCode, and Ollama without ever adding unauthorized `providers.*` keys.
- **Clean Chat Model Selector**: Check or uncheck models per provider to keep your chat model dropdown clean and focused.
- **Temporary adoption** creates a dedicated route only after confirmation. Saving never runs inference. An optional, separate test may consume quota.
- **Model management** compares provider, installed catalog and exact models.dev evidence per field. Manual locks have a separate column. Keep a local value, adopt an update once or follow future changes.
- **Smart System Proxy & Local Protocol Gateway**: Applies the active proxy and bypass rules to supported model requests. Protocol translation is available through an optional loopback gateway.
