# 从 0.x / 3.x 升级到 4.0（DSH 0.3.0）

2.0 是重写，不是迭代。先读这一页能省掉四个坑。

## 一句话

**配置不需要你动，面板换了一个，账本换了地址。**

- 你已有的 provider 配置（地址、密钥、headers）**2.0 一个字节都不改**。
- 账本在 `<profile>/model-sync/`（4.0.0 为 `version: 2`；v1 会在首次启动时自动迁移并保留全部选择）。旧版（0.x）的账本会被改名成 `model-sync.legacy-<时间>` 保留在原地。
- 面板从「另一个位置」搬到 **设置 → 模型管理**。检查上游后，勾选要显示的模型并保存。

## 四步

### 1. 装

```sh
node scripts/dev/pack.mjs                            # 打包到 .local-builds/tgz（不再使用 link 安装）
node scripts/dev/install-local.mjs --tarball <abs tgz>   # 打印 plugin_manager 调用
```

装完**重启 DSH**。不再有 link 依赖、`pnpm.overrides` 或 `dsh.desktop.generationProjection` 需要维护：tarball 是自包含快照，plugin-manager 负责依赖与 bundle 登记。

### 2. 看一眼面板

设置 → **模型更新**。首次打开时：

- 顶部会出现「最近一次自检通过 / 发现 N 个问题」；
- 每张卡第一次显示 `待检查`，点「立即检查」；
- 检查结果里 `可加入 DSH` 表示候选已经过插件的配置预检。

### 3. 核对上一版留下的路由

面板把带协议后缀、且父路由仍存在的条目列为「待核对的旧版路由」。删除路由前，请在 DSH 官方模型设置确认归属、独有模型、默认值及会话引用。可用 `node scripts/rehearse.mjs` 打印候选。

### 4.（可选）让需要代理的模型走代理

如果 0.x 时代你一直卡在「开了 Clash 但 Gemini 连不上」：0.x 的做法（在 harness 里装全局 dispatcher）原理上够不到模型请求的那一跳。2.0 改为往真正发请求的那个进程的策略表里写声明：

- 面板代理行的开关打开它；
- 「网络出口详情」里能看到逐域名的 `→ 代理 / 直连`；
- 只在**系统代理存在**时写，撤销只删自己写过的键。

## 0.x → 2.0 的行为差异

| 项 | 0.x | 2.0 |
| --- | --- | --- |
| 多协议路由上的新模型 | 造 `<base>-chat` 等子路由 | 目录内的模型照旧；目录外的用**协议网关**（默认关闭） |
| 让模型走代理 | 重装全局 HTTP dispatcher | 写那个进程的 `providers.<主机>.proxy` 声明 |
| 面板 | 卡片 + DOM 注入 | 卡片，**零 DOM 注入**，只占一个 `settings.section` |
| 下拉框显示 | 通过增减模型配置控制 | 按服务商和模型 ID 独立保存显示偏好 |
| 协议判定 | models.dev 缓存 + 猜测 | 真请求问一次，问不到就不猜 |
| 状态文件 | 无版本闸 | `version: 1`，跨版本拒绝读、损坏则归档 |
| 删除最后一个模型 | 写空数组 | 写 `unset`（否则内置目录会整张回来） |

## 回滚

```sh
node scripts/dev/rollback-local.mjs       # 打印回滚路径（快照/发布版）
node scripts/dev/snapshot-profile.mjs     # 必要时先记录当前基线
node scripts/dev/restart-app.sh           # 安装或回滚后重启 DSH
```

3.2.0 无法安装到 DSH 0.3.0-rc.1（`engines.dsh` 排除 0.3.x），所以 model-sync 从本地 tarball 回滚的保底路径是**冷恢复**：退出应用后用基线里的 `profile/` 整目录恢复，再重新打开。快速路径 `remove_bundle` + 重新 `install_bundle` 只适用于旧版本仍在当前 DSH 可安装范围内的插件；回滚前不要删除 `.local-builds/`（profile 里可能仍有指向它的 `file:` 依赖）。

## 常见问题

**Q：升级后模型列表变短了？**
A：先在「模型管理」核对勾选状态，再到官方「设置 → 模型」核对配置和路由。

**Q：怎么重新显示 DeepSeek 官方模型？**
A：在「模型管理」刷新目录，展开 DeepSeek，勾选模型并保存。

**Q：`opencode` 显示「无法检查」？**
A：它的地址写在每个模型上、路由本身没有 `baseURL`。2.0 自带一张地址表（`lib/endpoints.js`）去问；如果连这张表里的地址也不通，卡片会说明原因。

**Q：我想让 2.0 完全不碰代理配置？**
A：面板代理行的开关关掉即可；关掉时它会把之前写过的键撤回原值。
