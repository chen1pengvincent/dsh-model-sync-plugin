# 架构与设计沿革

模型管理要回答三个独立的问题：供应商现在提供哪些模型，用户希望在对话中看到哪些模型，各字段的值有什么依据。供应商目录、DSH 的实际配置、用户选择分别保存。上游少返回一个 ID 可以触发提示，不能据此删除已配置的模型。一次目录检查可以按来源规则补全字段，模型的显示和隐藏由用户保存。

## 接手时先定位实际连接

新增兼容厂商时，先看已配置模型选用的协议、实际 URL，以及哪个进程建立最终连接。走相同 fetch/HTTP 生成路径的兼容厂商可直接复用已有路由测试。若换成新的传输协议，先用宿主适配器和本地上游证明钩子能看到真正的发包，再更新文末覆盖表。

- `lib/index.js` 的 `apply` 创建一个 profile 的控制器。聊天、目录检查、可选协议网关分别拥有自己的连接。系统代理判定只通过 `ProxyWatcher.routeFor(url)` 进入，界面用的代理摘要不能用于发包。
- 聊天测试要观察真实上游收到几次 POST、哪台服务器收到请求、旧流是否收到尾包，以及连接能否自然关闭。目录的 GET 可以按既定规则重试。修改传输时同时检查这两个入口。
- `settings` API 只接收可编辑偏好。bili 的所有权凭据、写前快照和执行回执用于恢复；浏览器只读取投影后的公开状态。跨进程的改动要覆盖首次写入中断、其他 profile 在线和原持有者重启。
- 对宿主或 Undici 升级，先跑普通 Node 套件，再用目标 Electron 跑真实 SDK 的回环测试、`boot-graph` 和离线 `rehearse`。安装新版本后再用带 `--url` 的 `verify` 检查实际服务。[环境与命令](../README.md)

## 设计沿革

截至 `b9b6a83`（v3.1.3），GitHub 主线有 54 次提交、16 个版本标签。仓库的全部状态 PR 列表为空。预览分支的 `c028dc3` 已在主线历史内。以下依据提交差异、提交说明和仍在使用的入口还原设计决策。[提交历史](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commits/b9b6a83/) · [全部 PR](https://api.github.com/repos/chen1pengvincent/dsh-model-sync-plugin/pulls?state=all)

| 阶段 | 当时的问题和选择 | 对当前实现的影响 |
| --- | --- | --- |
| 0.2–0.10 | 早期通过额外的协议子路由让同一服务商支持多个协议。子路由出现在官方卡片和选择器后，陆续加了隐藏卡片、嵌入原生列表和按组展示。[初版](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commit/4275f9c) · [协议子路由](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commit/38f21f4) · [嵌入官方列表](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commit/d324131) | 创建和遮蔽卡片的实现已随 v2 重写退出。旧 profile 仍可能有同名键，也可能由用户手工创建，因此保留只读提示和旧账本归档。 |
| 0.11–0.12 | 固定名单逐步改为从宿主发现已配置供应商。为让聊天使用系统代理，插件曾修改宿主全局 dispatcher，随后又需处理启动策略、凭证及卸载顺序。[动态发现](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commit/cbdc9a8) · [全局代理](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commit/150fdf3) · [卸载修复](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commit/ce931e6) | v2 重写记录了失效前提：实际聊天出口可以在另一个进程。当前目录请求自行选择出口，聊天所需声明通过 bili 单独对账。 |
| 2.0–2.0.1 | 不再创建供应商键。普通路由使用原协议，目录外模型确需转换时才启用回环网关。随后把“已登记”和“对话可见”拆开，恢复成单一勾选清单。[重写说明](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commit/acb81bf) · [可见性决策](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commit/3040461) · [统一清单](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commit/8cee92a) | 有意保留四种协议、原生选择器适配及会话使用量检查。隐藏模型可以保留历史会话使用的配置。 |
| 2.2–3.1.2 | models.dev 重新用于补参。精确的供应商和 ID 匹配能提供候选，相同家族只能提供展示信息。复核和历史随后加入逐字段来源、锁定、忽略和路由身份校验。[元数据预览](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commit/4c8096a) · [强制刷新](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commit/c028dc3) · [复核与同步历史](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commit/d265151) · [3.1.2](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commit/b35ee8f) | 保留主动刷新和失败时读取旧缓存的能力。保留用户拒绝过的字段记录，防止启动时重新补回。协议归属仍由协议探测决定。 |
| 3.1.3 | Desktop 和 Web 可以同时管理同一 bili 出口。跨进程锁、共享账本、探测及写后回读用于区分归属和识别失效代理。[出网修复](https://github.com/chen1pengvincent/dsh-model-sync-plugin/commit/b9b6a83) | 定时对账仍有职责。每次观察只需查受管主机；获取自身进程启动标识可以复用，判断其他进程是否仍拥有旧锁则需要实时查询。 |

## 运行路径

4.1.2 将模型资料写入集中到模型管理。模型选择仅提交 `visibility`。手动 `check` 仅刷新来源证据。`apply-upstream` 与每日任务共用写入流程，要求本次目录完整、模型 ID 唯一、路由相符和字段归属明确。批量操作保留显隐，不应用社区目录数据。每日任务用独立游标记录已尝试的时段，手动检查和应用不改变游标。普通新增和变更由 `lib/catalog/review-edits.js` 校验预览。临时接入由 `lib/adoption.js` 核对地址和协议，`lib/adoption-settings.js` 核对写入归属。独立的 `probe` 请求才会触发调用测试。

**目录检查。** `targets.js` 将宿主注册表与 `settings.describe({redactSecrets:true})` 的有效配置连接，再用 `llm.listModels(provider)` 确认可用模型。限定单一供应商时，其他供应商的目录和凭证都可以跳过。`discovery.listModels()` 依次尝试协议阶梯，成功即返回。网关需要知道每个模型的协议归属，才使用 `listAll()`。批量校验共享本次读取的宿主目录，下一次保存会重新读取。路由身份绑定端点及凭证信息的摘要，避免把旧供应商的证据当成本路由的依据。

**保存与撤销。** `controller.js` 编排写入，`plan.js` 生成模型列表的变更。提交前读取最新配置，带 revision 调用 `settings.mutate`，保留写前快照。隐藏模型由宿主侧 `ctx.modelController.catalog()` 投影移除（`catalog-visibility.js`）；4.0.0 已删除选择器覆盖层与全局可见性 ABI，不再复制或改写官方模型选择器。模型字段的复核要求路由、revision、候选来源和值仍与预览一致。账本落盘失败时，字段回滚先确认宿主版本和插件刚写入的内容。旧的 `prune` 请求返回 409；另一个 `cleanup` API 只接受显式指定且宿主注册表未识别的键，面板仅展示待核对项。

**面板与自查。** `lib/client.js` 只注册一个 `settings.section`。模型选择、字段复核分别使用草稿，第三页显示同步历史。`lib/catalog/model-metadata.js` 负责字段规则，以及从当前路由和账本生成复核行和历史。面板 API 保留原有 `metadata` 和 `review` 返回结构。自查共用诊断字段，单独获取最新供应商、网关和 bili 状态；启动等待供应商注册时只重读路由。打开面板或保存选择时，仍按需读取会话使用量。宿主挂载路由后，首次 API 请求等待本地账本加载，不必等待网络目录刷新。

**协议网关。** `lib/gateway/server.js` 在首次启动网关时加载。四种协议的名单由 `protocols.js` 提供；`protocol.js` 只在跨协议请求中加载。相同协议逐字节转发，跨协议请求才经过请求、事件和 SSE 编解码。共享中间表示涵盖消息、工具和流式事件；显式“关闭思考”与 Gemini `thinkingLevel` 双向保留，Responses 的截断/内容过滤按 `incomplete` 输出，并行工具调用按 id 缓冲参数。目标模型的 `maxTokens`、`reasoning`、`thinkingLevelMap` 与 5 个 compat 开关由宿主 route 的 `targetInfo(model)` 提供（来源：内置目录 + 路由 `compat` + 模型条目/`modelOverrides`）；翻译到 Anthropic 时据此 clamp `max_tokens`、选择 adaptive/budget 模式，并在工具轮缺少可重放签名时避免开启无法满足的 manual thinking。跨协议能力受目标协议限制，例如 Gemini 的工具结果按函数名关联。网关写回前重新核对供应商、端点及协议；路由在操作途中被删除时保留删除结果。撤销时恢复原本显式配置或继承的地址。还有依赖协议收拢的模型时，撤销路由会被拒绝。宿主卸载时关闭监听器，清理定时器；下游停读或断开时，向上游传递背压或取消。启动恢复对尚未就绪的 provider 路由做有界重试；账本丢失或归档后，若 provider 的 `baseURL` 仍指向本插件回环网关，会尝试用最新的 `before-gateway-route` 快照恢复原地址，无法恢复时在自检与面板中报 gateway failure，不会把死端口显示成正常。`check` 与 `gateway-route` 接受面板取消信号：客户端断开后服务端中止探测、释放 busy，且不写入半成品检查结果；分页未读全的目录不会被当作可安全收窄的依据。

**出网。** 目录和协议网关使用独立的 net/tls HTTP 客户端，聊天在宿主的模型调用范围内使用 fetch 的逐请求 dispatcher。二者共享目标 URL 的系统代理决策。bili 的配置归属和本地核验由监督器负责。

## 持久化与升级

| 位置 | 内容和约束 |
| --- | --- |
| `<profile>/model-sync/state.json` | 版本 2 账本，含检查结果、显示选择、字段来源、历史和自查结论。`version: 1` 在启动时自动迁移；无法识别或损坏的 JSON 会归档为 `state.json.rejected-<时间>.json` 并提示，从未安装过的 profile 直接使用空账本。写入串行化并以临时文件原子替换。 |
| `<profile>/model-sync/snapshots/` | 最近 20 份配置快照。宿主脱敏之外再遮蔽 header 值与 URL 内的 userinfo/query 凭据，以 0600 权限写入；不保存可直接回放的凭据。 |
| `<profile>/model-sync/models.dev.json` | 原始公共目录和获取时间。有效刷新成功后写入新缓存，刷新失败可继续显示旧数据的时间和状态。 |
| `<profile>/model-sync/last-runtime-error.txt` | 未预期的服务端错误（仅在出现时写入），供“查看 harness 日志”找不到日志时排查。 |
| `$DSH_HOME/model-sync/` | 同一 DSH home 下 Desktop 和 Web 共用的出网账本与锁。测试通过 `DSH_MODEL_SYNC_EGRESS_DIR` 指向临时目录。 |

安装/回滚改用宿主自带的打包与 plugin-manager 流程（`scripts/dev/pack.mjs`、`scripts/dev/install-local.mjs`、`scripts/dev/rollback-local.mjs`、`scripts/dev/snapshot-profile.mjs`）。旧的 link+generation 安装脚本（`scripts/install.mjs`/`scripts/rollback.mjs` 及 `dsh.desktop.generationProjection` 读写）已删除：DSH 0.3.0 不读取该字段，继续写入只会制造死配置。

## 本次重构的依据

已经移除三类遗留：没有仓内调用或包导出的旧方法（独立代理选择、元数据值标签、快照读取），只为读取首项却常驻整组对象的 canonical 索引，以及会按最新 revision 盲目覆盖模型列表的旧元数据回滚。它们所承载的现行职责分别由请求传输、字段投影、磁盘快照、首条展示候选和带版本的回滚路径承担。

以下计数来自相同离线输入，对照基线 `b9b6a83`。前四行使用 8 条路由、每条 100 个模型、20 个会话，其中一条路由匹配受管代理主机；两版的完整面板 JSON、受管主机列表和自查结论逐项相等。

| 操作及计数单位 | 基线 | 重构后 |
| --- | ---: | ---: |
| 打开面板，宿主模型目录读取 | 16 | 8 |
| 一次后台受管主机枚举，宿主目录读取 / 凭证解析 | 8 / 8 | 1 / 0 |
| 一次自查，宿主模型目录读取 | 104 | 32 |
| 一次自查，会话投影 / 快照列表读取 | 40 / 2 | 0 / 0 |
| 一条路由有 100 个新增候选、500 个宿主模型，单次检查读取宿主内置目录 | 101 | 1 |
| 5,000 条目录记录，强制刷新成功时读取旧缓存的字节数 | 5,356,731 | 0 |
| 2 MiB 目录按 128 段经本机 TCP 返回，Buffer.concat 累计分配字节数 | 132,431,820 | 2,097,152 |
| macOS 同一进程连续获得出网锁 12 次，启动 /bin/ps 的次数 | 12 | 1 |

这些数字度量指定操作。用户机器上的 CPU 占用和常驻内存还取决于目录规模、路由、会话数及网关流量。

## 验证入口

- `node --test` 覆盖状态升级、安装回滚、面板渲染与点击、跨协议事件、流读取、断线回收和两个 profile 共同对账。bili 对账的常规测试使用隔离 fixture。
- `test/targets.test.mjs`、`test/check.test.mjs` 和 `test/models-dev.test.mjs` 覆盖筛选、宿主目录读取次数、候选有效性及缓存回退。
- `test/controller.test.mjs`、`test/restart.test.mjs` 和 `test/gateway-route.test.mjs` 覆盖字段事务、并发修改、启动顺序和卸载。
- `test/boot-graph.test.mjs` 配合宿主载荷，验证宿主解析到当前源码的浏览器入口。真实 bili 的两项联测经 `DSH_MODEL_SYNC_TEST_LIVE_BILI=1` 单独启用，其中一项会写入运行中的实例。

在安装了 DSH 的 macOS 上，可以用应用自带的 Node 运行时直接读取 app.asar，验证当前 checkout 的面板入口。

```sh
DSH_APP="/Applications/DeepSeek Harness.app"
ELECTRON_RUN_AS_NODE=1 DSH_ASAR_DIR="$DSH_APP/Contents/Resources/app.asar" \
  "$DSH_APP/Contents/MacOS/DeepSeek Harness" --test test/boot-graph.test.mjs
```

## 聊天出站与覆盖边界

取证基线为 DSH Desktop 0.3.0-rc.2 的 `Contents/Resources/app.asar/dsh/node_modules`（0.3.0-rc.1 的同一组契约已先行核验）。`@deepseek-ai/dsh-llm/lib/index.js` 的 `LlmRuntime.stream` 把调用交给 `ctx.waterfall(this, "llm/stream", …)`，终点是该调用选中的 adapter。模型准备和鉴权可能早于 waterfall。模型协议、URL 和请求体由供应商适配器生成。插件通过 `ctx.on` 和 `ctx.effect` 绑定传输的作用域及卸载。 `dsh-settings` 的 `mutate` 会更新带修订号的持久配置，所以聊天开关完全绕开这条写入路径。

`dsh-llm-pi-ai/lib/index.js` 的 `PROTOCOLS` 允许手工指定 Chat Completions、Responses、Anthropic Messages、Google Generative AI 四种协议。内置目录另有 41 个聊天 provider ID、10 种协议。如下按实际模型的协议归类。同一供应商可出现在多行。

| 宿主聊天路径 | 插件可以接管的范围 | 证据与限制 |
| --- | --- | --- |
| DeepSeek 官方 API key、DeepSeek 账号 | 原生 Messages 生成 | `dsh-llm-deepseek/lib/index.js` 使用 fetch POST 到 `messagesApiRoot(...)/messages`。账号目录、文件上传、登录和续签有独立生命周期 |
| OpenAI Chat Completions、Responses、Azure OpenAI Responses、Anthropic Messages | SDK 通过同进程 fetch 发送的 POST/SSE | 包括采用相同协议的 Kimi、OpenRouter、Groq、GitHub Copilot、MiniMax、xAI 等模型。自定义兼容上游保留域名、路径前缀和鉴权头 |
| Google Generative AI、Google Vertex | `generateContent` 和 `streamGenerateContent` HTTP | 官方固定地址也能在发包时选择出口。Vertex 的应用默认凭证、OAuth 等独立鉴权请求不在这条生成路径里 |
| Mistral Conversations、pi-messages（Radius） | HTTP POST/SSE | `mistral-conversations.js` 调用 `v1/chat/completions`，`pi-messages.js` 调用 `/messages` |
| OpenAI Codex Responses | SSE 路径可接管 | 同一适配器的 WebSocket 传输拥有自己的连接和会话。宿主决定是否选用 SSE |
| Amazon Bedrock ConverseStream | 交给 AWS SDK | Smithy 传输和事件流没有经过上述 fetch 发送边界 |
| 外部 CLI、独立进程、已缓存旧 fetch 的第三方客户端、通过 fetch 第二参数指定 dispatcher 的 SDK | 由连接的实际所有者控制 | 旧 fetch 引用在热安装时可以绕开新钩子。宿主重启可让启动后创建的标准客户端获得当前入口。用户自管的 bili 路径和配置保留原有归属 |

Node 的 `fetch(url, { dispatcher })` 允许调用方显式持有传输，此时面板显示外部传输。若调用方仅把 dispatcher 存入预先构造的原生 `Request` 再调用 `fetch(request)`，Node 将其保存在私有字段；插件会对受支持的生成路径使用受管 dispatcher。需要保留自定义 mTLS/代理的调用方应将 dispatcher 同时放在 fetch 的第二参数。

### 传输实现：仅使用 Undici 公共 API

聊天出站只通过 `require('undici')` 的公共根导出取用 `Agent`、`ProxyAgent`、`Pool`，8.x 另取 `Dispatcher1Wrapper.wrapHandler`；不再引用 `undici/lib/**`，也不再改写 `pool.connect`。代理 CONNECT 池由公共 `ProxyAgent({ clientFactory })` 选项返回的 `Pool` 承担，CONNECT 响应头等待时间仍为 5 秒。插件支持 **Undici 7 与 8 两个主版本**，并在本地分别用 Undici 7.30.1（profile 副本）与 8.12.4（app.asar 副本）跑 CONNECT + TLS + SSE 矩阵；矩阵入口为 `node scripts/dev/matrix.mjs --undici 7.30.1,8.12.4`，用例在 `test/transport.test.mjs`。

加载根导出会在进程尚无全局 dispatcher 时装入该副本的 Agent。插件在 `require('undici')` 之前先让 Node 生成自己的惰性 Web 全局与 dispatcher（`ensureHostDispatcher()`），因此宿主与 SDK 已持有的全局 dispatcher 不变；`test/transport.test.mjs` 和 SDK 夹具都会断言这一点。

传输不可用时的降级是保守的：目标为直连/回环时交给宿主 fetch（`status: delegated`，语义相同）；目标需要代理时抛 `transport-unavailable`，**绝不回退直连**；消费者 handler 是更新一代而当前只有 7.x 副本无法适配时，派发前抛 `transport-incompatible`，同样记为 `blocked`。新原因码仍是短标识符。

SDK 在每次请求注入自己的 dispatcher（例如 `@google/genai` 的默认客户端）属于“调用方显式持有传输”，插件按既有约定显示 `delegated` 并且不读策略。宿主自带的 pi-ai Google 适配器显式传入 `fetch`，因此仍走受管连接；两种行为都有 SDK 夹具子测试覆盖。

普通模型出站只修改内存里的请求级 dispatcher，沿用 SDK 的 URL、鉴权头、body 和响应对象。每次非幂等生成独占一个上游连接。固定代理端口背后的选路没有标准通知，从客户端无法观测节点变更。复用既有隧道会把下一条请求留在旧出口，新 CONNECT 由代理按当时规则路由。HTTP/SSE 应用字节和回复尾事件可保持原样，TCP 分段由网络决定。若外部代理主动杀死旧隧道，客户端无法恢复已丢失的流；生成请求在本传输层不重播。上层 SDK 或宿主自行发起的新尝试属于独立调用。

本机回环实测使用 Node 24.22.3、Undici 7.30.2、同一 HTTP 代理和同一已验签 TLS 上游。上游立即发首个 SSE 事件。两种方式各预热 10 次，交替测量 64 对请求。独立建连的首事件 P50/P95 为 3.378/3.999 毫秒，复用为 0.541/1.132 毫秒。配对中位差 2.836 毫秒。公网 RTT、系统策略读取和模型推理均未计入。

| 配置或事件 | 下一次受管请求的行为 |
| --- | --- |
| 明确关闭系统代理，或命中本地/绕过名单 | 建立直连，由系统网络栈决定是否经过 TUN 或路由器 |
| 配置有效 HTTP 代理 | 新建到指定入口的连接，HTTPS 在隧道内验签 |
| 端口拒绝、代理拒绝 CONNECT、仅 SOCKS/PAC/WPAD 或无法可靠读取策略 | 报告失败，受管连接没有备用直连分支 |
| bili 热启停 | 根据真实发送目标识别本机转发，校验实例和路由归属。已归属的代理配置在本地锁下更新和回读。原生 bili 负责提示词、缓存和协议转换 |
| DSH 强退、端口重新分配、并行 Desktop/Web | 通用聊天开关始终保留持久的原始上游，重启后新建作用域并重新读策略。显式启用的旧版协议翻译网关有单独的恢复账本 |

从 3.1.6-local.1 删除 `lib/egress/verge.js`、控制套接字发现、按域名发起的后台 CONNECT、Gemini 专用前置等待和节点状态 UI。保留 bili 本地身份核验、所有权账本及健康/配置接口。系统策略和目录按实际目标读取。新安装默认只做本地启动自查，已保存的每日目录任务沿用用户配置。

已核验的 bili 原生配置只有一个按上游 origin 生效的路由位置。共享同一 origin 的 Desktop/Web 更换端口时，首个请求可能收到 `bili-peer-pending`。其余实例在下一次本机心跳（通常 20 秒）重读该目标的策略，确认一致后可再次发起请求；若确认互斥，返回 `bili-peer-policy-conflict`。插件不会重发生成请求。相同出口可以共享；最后一个持有者正常卸载时交还声明。强退后由共享账本、实例身份和租约进行核对。已验证的 0.1.218 原生测试运行在隔离进程内，测试域名的直连也映射到可计数的本地 TLS 上游。

自动化入口为 `node --test test/chat-egress.test.mjs test/proxy-policy.test.mjs test/bili-egress-native.test.mjs`。无 bili 环境会执行普通聊天传输和策略用例。安装受支持的 bili 时会额外启动原生夹具。 `scripts/rehearse.mjs --offline` 使用临时 profile、合成凭证和回环目录。宿主的原生登录、模型准备、后台服务和另行配置的重试各有独立的网络生命周期。
