# dsh-model-sync — 详情

**模型目录同步、参数校准、下拉框显示管理。** 5.0.0 起同时支持 **DSH 0.3.0 系列（0.3.x）与 DSH 0.4.0 系列（0.4.x）**（`engines.dsh: ^0.3.0-rc.1 || ^0.4.0-alpha.1`，0.3.0-rc.1 至 0.5.0 之前）；**不兼容旧内核（DSH < 0.3.0）**，旧内核用户请使用 [v3.3.0](https://github.com/chen1pengvincent/dsh-model-sync-plugin/releases/tag/v3.3.0)。npm 包名为 **`dsh-model-sync-plugin`**（npm 上的 `dsh-model-sync` 是其他维护者的无关包）；从 npm 安装后可在 DSH 插件详情页直接点「更新」。

## 它是怎么工作的

1. **模型选择** 按供应商、厂商分组，仅调整现有模型的对话可见性。每个 DeepSeek 账号至少保留一个可见模型。隐藏只过滤对话菜单的 `groups` 与 `routableProviders`，`default`、`failures`、`auxiliarySlots` 与 `auxiliaryAutomatic` 原样保留；隐藏模型不改变可用性，仍可被默认选择或辅助模型 Automatic 选中（辅助解析读取未过滤的适配器目录）。代理、连接设置和自查只在此页显示。
2. **模型管理** 支持按模型逐项核对、补充、编辑、复制新增与撤销。独立的人工设置列标记锁定项。上游、DSH、models.dev 精确匹配和仍有缺失依次标为 A、B、C、D。输入能力可选文本和图像，至少一项。
3. **临时接入** 需要明确确认。插件使用同源地址和已有凭证引用创建独立入口。新模型默认隐藏。保存不发起推理请求。「调用测试」独立确认，可能消耗额度。
4. **同步历史** 可查看检查结果、接入、修改、撤销和显示选择。可按供应商查看批量更新的结果。人工锁定项可保留、单次采用或解除锁定并跟随。
5. **上游更新** 在「模型管理」操作。「检查上游」只刷新资料。「一键应用所有上游更新」先检查所有供应商，再更新已接入模型中可安全跟随的字段。人工值和外部修改会保留。自动检查默认关闭，启用后每天按本机时间运行，错过时启动补查一次。
6. **同一模型** 按供应商与完整调用 ID 区分。只改显示名时不会迁移会话或更换调用 ID。已有 DSH 配置被外部修改后，旧预览须重新核对。

## 开发

发布 tarball 只包含运行所需文件（`lib/`、`locale/`、图标、文档、清单与 patch）；测试和开发/验收脚本只在源码仓库中。在源码检出中：

- `node scripts/contract-preflight.mjs` 对照当前安装的 DSH 校验 `engines.dsh`、`models/catalog → modelController` 绑定与选择器刷新事件。
- `node scripts/dev/verify-local.mjs --live` 与 `node scripts/verify.mjs` 是只读本机检查；`node scripts/dev/pack.mjs` 生成本地 tarball。
- undici 7/8 矩阵为 `node scripts/dev/matrix.mjs --undici 7.30.1,8.12.4`（需要读取 app.asar 副本时用 Electron 运行时执行）。

## 边界

- 只有明确确认的临时接入会创建独立供应商。代理不接管 WebSocket、Bedrock 或独立进程。
- 调用方自带 dispatcher 时按文档视为外部传输（`delegated`）。
- 回环网关仅用于显式启用协议转换的路由。
