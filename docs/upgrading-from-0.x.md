# 从旧版升级到 5.x（DSH 0.3.x / 0.4.x，含 5.0.1）

5.0.1 同时支持 **DSH 0.3.x 与 0.4.x**（`engines.dsh: ^0.3.0-rc.1 || ^0.4.0-alpha.1`，0.3.0-rc.1 起、0.5.0 之前），**不兼容旧内核（DSH < 0.3.0）**。5.0.1 在 DSH 0.4.0-rc.2 上通过宿主契约预检。仍在 DSH 0.2.x 或更早内核的用户请继续使用 [v3.3.0](https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/tag/v3.3.0)，不要安装 4.x/5.x：宿主会以 `incompatible-version` 拒绝加载。npm 包名自 5.0.0 起为 **`dsh-model-sync-plugin`**；npm 上的 `dsh-model-sync` 是其他维护者的无关包。升级保留 `<profile>/model-sync/` 数据目录、账本 v2 与既有模型配置。

## 一句话

**供应商配置不需要你动，面板仍在「设置 → 模型管理」；隐藏模型改为宿主侧目录投影，不再复制或改写官方模型选择器。**

- 4.1.2 的一键应用和定时任务只更新已接入模型的可跟随参数。地址、密钥、headers、模型 ID、显隐和受保护的人工值保持原样。只有确认临时接入才会新增独立的 `providers.*` 键。
- 账本在 `<profile>/model-sync/state.json`，4.x 使用 `version: 2`（含 4.1.0 的 `adoptions` 字段）；`version: 1` 会在首次启动时自动迁移并保留全部选择。无法识别或损坏的账本会被改名归档为同目录下的 `state.json.rejected-<时间>.json`，不会静默覆盖。
- 写前脱敏快照在 `<profile>/model-sync/snapshots/`（保留最近 20 份）；当前面板不提供一键恢复按钮，需要时请对照快照 JSON 在 DSH「设置 → 模型」中手工恢复。

## 升级步骤

### 1. 安装

V5.0.1 的 GitHub Release tgz 先提供安装；npm 上的 `dsh-model-sync-plugin@5.0.1` 由维护者另行发布。若 `npm view dsh-model-sync-plugin version` 仍是 5.0.0，请使用下面的固定 tgz。也可以粘贴 GitHub Release 的 tgz 地址：

```
https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/download/v5.0.1/dsh-model-sync-plugin-5.0.1.tgz
```

宿主工具等价调用：`plugin_manager action=install_bundle target=<上面的 tgz 地址>`。npm 5.0.1 发布后，也可在 **插件 → 添加插件** 输入 `dsh-model-sync-plugin@5.0.1`，之后在插件详情页直接点「更新」；若 npm 尚未列出 5.0.1，请仍用固定 tgz。安装后按提示重启或刷新 DSH。旧 GitHub tarball 安装不会自动变为 npm 来源，需要在插件管理中移除旧安装后按新包名安装一次，数据不受影响。

仅源码检出可使用本地开发流程（`scripts/dev/` 不随发布 tarball 分发）：

```sh
node scripts/dev/pack.mjs
# 由 root agent / 宿主执行：plugin_manager action=install_bundle target=<abs tgz>
```

不再需要 `link:` 依赖、`pnpm.overrides` 或 `dsh.desktop.generationProjection`；DSH 0.3.x 不读取后者。

### 2. 打开面板核对

打开 **设置 → 模型管理**：

- 顶部「检查更新」「自检」可用；隐藏模型是否生效由宿主侧目录投影决定，未生效时面板会在页头给出警告。
- 在「模型管理」接入模型、核对来源、修改参数。进入「模型选择」勾选对话菜单可见的模型并保存。「同步历史」记录检查与修改。
- 输入模态仅支持 DSH 0.3 能表达的 **文本 / 图片**；不再提供音频/视频/PDF 选项。

### 3. 核对旧路由（如适用）

面板把带协议后缀、且父路由仍存在的条目列为「待核对的旧版路由」。删除路由前，请在 DSH 官方模型设置确认归属、独有模型、默认值及会话引用。

### 4.（可选）系统代理与协议网关

- 网络出口按请求读取当前系统代理与绕过规则；回环、内网地址与适用的绕过项直连。已声明的代理连接失败时，受管请求会报错，绝不静默回退直连。
- 需要跨协议翻译的路由可显式「交给网关」；网关路由与恢复信息记录在账本中。若账本被归档/损坏，请先检查「设置 → 模型」里是否仍有指向 `http://127.0.0.1:<端口>/g/<route>` 的 `baseURL`，并按面板自检提示处理。

## 回滚

- **面板快照**：写前脱敏快照位于 `<profile>/model-sync/snapshots/`，可用于手工比对/恢复；插件不提供自动回滚按钮。
- **整 profile 备份**：源码检出可用 `scripts/dev/snapshot-profile.mjs` 记录基线、`scripts/dev/rollback-local.mjs` 查看恢复路径。
- **旧内核**：DSH < 0.3.0 请使用 [v3.3.0](https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/tag/v3.3.0)；DSH 0.3.x 上不要安装旧内核 3.x（`engines.dsh` 会拒绝加载）。

## 常见问题

**Q：升级后模型列表变短了？**
A：先在「模型选择」核对勾选状态，再到官方「设置 → 模型」核对配置和路由。

**Q：怎么重新显示 DeepSeek 官方模型？**
A：在「模型管理」刷新目录，切换到「模型选择」，展开 DeepSeek，勾选模型并保存。

**Q：`opencode` 显示「无法检查」？**
A：5.0.1 起，OpenCode 和 OpenCode Go 上游目录中 `chat-completions`、`responses`、`messages`、`generate-content` 等 API 键会按对应协议识别，不再被标成「上游模型的调用地址或协议无法核对」。如果网络、代理或上游授权导致目录接口仍不可达，卡片会说明原因。

**Q：我想让插件完全不碰代理配置？**
A：面板代理行的开关关掉即可；关闭时会把之前写过的键撤回原值。

**Q：旧内核（DSH 0.2.x）能用 4.x 吗？**
A：不能。4.x 不包含旧内核兼容代码，`engines.dsh` 会让旧内核直接拒绝加载；请使用 [v3.3.0](https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/tag/v3.3.0)。
