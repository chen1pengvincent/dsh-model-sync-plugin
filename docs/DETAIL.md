# dsh-model-sync — 详情

**模型目录同步、参数校准、下拉框显示管理。** 4.0.0 起仅支持 **DSH 0.3.0+**（`engines.dsh: ^0.3.0-rc.1`）；DSH 0.2.x 用户请使用 3.2.0。

## 它是怎么工作的

1. **发现**：对已配置供应商的上游 `GET /models` 发起检查（OpenAI Chat/Responses、Anthropic Messages、Gemini、DeepSeek 官方目录）。解析 `modalities.input`、`capabilities.reasoning.effort`、`api.*.base_url`，并按 `type`/能力过滤非对话模型（嵌入、重排、图像生成）。
2. **计划**：把上游多出来的模型作为候选展示；只在你点击保存时，把选中的 id 追加进**已配置路由**的 `models` 数组。绝不新增供应商键。
3. **写入**：每次写前快照；写入前用 `llm.resolveModelInfo`/`llm.listModels` 预检，宿主无法解析的条目会被跳过并在面板原消息区列出；已知的宿主校验失败映射为可读的 409/400，不会变成 500。
4. **校准**：对比官方目录与 models.dev，把缺字段/冲突显示在「待确认模型信息」；仅「供应商自己的目录」算官方来源，本机内置目录标记为 `host`，内置目录不再列出某 id 时该条目标记为过期。
5. **显示管理**：隐藏的 `[供应商, 模型]` 对写入账本后，由宿主侧 `ctx.modelController.catalog()` 投影移除，对话下拉框与 `/model` 弹窗即刻生效。投影失败时聊天不受影响，面板就地说明原因。

## 命令

- 全量测试：`ELECTRON_RUN_AS_NODE=1 "<DSH>" --test`（本机 523 tests / 0 fail / 4 skipped）
- 传输矩阵：`test/transport.test.mjs`（Undici 7.30.1 与 8.12.4，CONNECT+TLS+SSE）
- 本地打包/验证：`node scripts/dev/pack.mjs`、`node scripts/dev/test-matrix.mjs`、`node scripts/dev/verify-local.mjs`
- 宿主契约预检：`node scripts/contract-preflight.mjs`

## 边界

- 不创建供应商、不改鉴权头/URL/请求体；不接管 WebSocket、Bedrock、独立进程。
- 调用方自带 dispatcher 时按文档视为外部传输（`delegated`）。
- 回环网关仅用于显式启用协议转换的路由。
