# dsh-credit-router

> **v1.3.1** · DeepSeek Harness 积分调度器：聚合每日刷新、定期刷新与临期失效的模型供应商积分，按「分层到期压力 − 实测燃烧速率」的缺口自动切换消耗目标，减少积分浪费；积分线均无到期风险或耗尽时自动兜底到免费网关，并提供 `credit-router/auto` 虚拟代理模型与故障转移。

## 安装

插件无构建步骤、无原生依赖，可直接从 GitHub 源码安装：

```bash
dsh plugin add github:peng533-w/dsh-credit-router
```

也可指定版本标签：

```bash
dsh plugin add github:peng533-w/dsh-credit-router#v1.3.1
```

兼容性：

- DeepSeek Harness：`0.1.7` / `0.2.x` / `0.3.x` / `0.4.x`（`>=0.1.7-rc.1 <0.2.0 || >=0.2.0-rc.1 <0.3.0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`）
- Node.js：`^22.19.0 || >=24.0.0`

## 核心功能

- **多渠道只读聚合**：自动读取各供应商连接插件落盘的积分与到期状态（不接触明文密钥写入）：
  - **WorkBuddy**（国内/国际独立冷却键）、**OfficeAce**、**CodeArts**（通过 `dsh-codearts` 凭证每 5 分钟只读拉取实时积分，失败时回退旧 `.huawei-connect` 缓存）；自动跳过已过期的积分包与周期。
  - **Trae / agy** 作为展示线（`displayOnly`），不参与自动切换：Trae 显示登录态与到期时间，agy 显示账号池滚动额度。
  - 仅真实存在于宿主模型目录中的 provider 路由参与调度；旧缓存超过 24 小时标记为「数据过期」。
- **分层到期压力与实测燃烧速率调度**：每条到期线的积分桶按 `expiresAt` 升序分层累计：
  - **分层到期压力**：`P = max_k((a1 + … + ak) / t_k)`（分/小时），衡量第 `k` 个到期点前必须清完的累计速率（兼容保留旧字段 `urgency`）。
  - **实测燃烧速率**：`B`（分/小时），优先读取 `burnRates` 手动覆写；否则根据最近 24 小时内该线作为目标时的积分采样自动计算均值（跳过充值/重置区间，每 30 秒起采样）。
  - **到期风险与缺口**：`atRisk = max_k((a1 + … + ak) − B·t_k)^+`、`deficit = max(P − B, 0)`。按 `deficit` 降序选线；前两名缺口接近（比值 `< minGapRatio`）时仅在有到期风险的线之间按 `rotationHours` 轮换；全部线无到期风险时保持当前线，不切免费网关。
- **`credit-router/auto` 虚拟代理路由**：在模型选择器中注册 `credit-router` 路由及其 `auto` 模型。每次调用绑定调度器当前目标线并镜像能力元数据；遇到 401/403 等认证错误时自动冷却当前线，使用 `attempted` 去重并支持最多 **4 跳**故障转移重试。
- **免费网关按子供应商兜底**：积分线均无到期风险或耗尽时，自动切至 `dsh-model-*` / `our-free-model*` 等免费网关各独立子 provider（按健康/可用模型数降序选择，避开已知损坏模型）。`fallbackLines` 中填写家族名（`dsh-model`、`our-free-model`）会自动展开到全部子供应商，也可填写具体子 provider ID。
- **精确冷却与一键恢复**：按精确 provider 键记录认证冷却（默认 6 小时），`workbuddy-global` 失败不会误伤国内 `workbuddy`；WorkBuddy 探针失败的线自动剔除调度。可在设置页查看冷却/不可用原因并一键重置单条或全部冷却。
- **绝不打断**：运行中的回合、1 小时内活跃的会话、父会话及手动切换过模型的会话一律跳过（手动覆盖默认保护 `4` 小时）。
- **设置页状态卡片**：支持受控参数编辑与「未保存 / 保存中 / 已保存」状态提示、请求序号防竞态、卸载保护、冷却徽标与重置、手动刷新、超过 20 个模型时的搜索过滤、手动燃烧速率覆写与完整中英文切换。

## 工作方式

插件启动后每 5 分钟轮询一次各线路状态（同时监听相关积分文件变化实时触发），从宿主 `modelController.catalog()` 刷新模型目录并更新 `burnSamples`（最多保留 24 小时），按缺口排名通过 `agentDefaultModel` / `sessionController` 切换默认模型与空闲会话。

所有运行时状态以唯一临时文件 + `0o600` 权限串行防抖原子写入 `~/.dsh/.credit-router.json`（退出时同步刷盘，自动清理过期 `pins`、`downUntil` 与 `burnSamples`）。

## 配置

开箱即用，可在设置卡片或 `~/.dsh/.credit-router.json` 的 `configOverrides` 中覆盖：

| 字段 | 默认值 | 校验范围 / 类型 | 说明 |
| --- | --- | --- | --- |
| `autoSwitch` | `true` | `boolean` | 是否自动切换默认模型与空闲会话 |
| `switchIdleSessions` | `true` | `boolean` | 是否切换空闲会话（跳过运行中/活跃/手动覆盖会话） |
| `freeFallback` | `true` | `boolean` | 积分线均无到期风险或耗尽时是否兜底到免费网关 |
| `fallbackLines` | `['dsh-model', 'our-free-model']` | `string[]`（上限 50） | 免费兜底范围；家族名自动展开到子 provider |
| `enabledLines` | `['workbuddy', 'codearts', 'officeace']` | `string[]`（上限 50） | 参与调度的积分线（免费网关由 `freeFallback` 控制） |
| `burnModels` | `{}` | `Record<string, string>` | 各线路/子 provider 指定的烧钱模型 |
| `burnRates` | `{}` | `Record<string, number>`（`0–1,000,000`） | 手动覆写某条线的燃烧速率（分/小时） |
| `proxyRoute` | `true` | `boolean` | 是否注册 `credit-router/auto` 虚拟代理路由 |
| `rotationHours` | `6` | `number`（`0–168`） | 前两名缺口接近时的轮换周期（小时） |
| `minGapRatio` | `1.5` | `number`（`1–100`） | 触发轮换的缺口比值阈值 |
| `graceHours` | `1` | `number`（`0–168`） | 活跃会话保护窗口（小时） |
| `staleSessionDays` | `7` | `number`（`1–365`） | 失活会话判定阈值（天） |
| `manualOverrideHours` | `4` | `number`（`0–720`） | 手动切换过模型的会话保护时长（小时） |

## HTTP API

所有接口返回 `Cache-Control: no-store`；`POST` 接口限制请求体为 `64 KB`（超限返回 `413`），非法 JSON、非对象体或非法参数返回 `400`。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/credit-router/status` | 获取线路、压力/风险/燃烧速率、`down`（冷却与探针原因）、`codeartsError`、历史与配置 |
| `POST /api/credit-router/config` | 校验并保存调度参数与 `burnRates` 覆写 |
| `POST /api/credit-router/burn-model` | 为指定 `provider` 设置烧钱 `model` |
| `POST /api/credit-router/pin` | 固定某条线（`hours` 需满足 `0 < hours ≤ 720`，默认 `4`，替换旧固定）或传 `clear: true` 清除 |
| `POST /api/credit-router/reset-cooldown` | 传入 `provider` 重置单条冷却，留空重置全部线路冷却 |
| `POST /api/credit-router/refresh` | 强制刷新模型目录与 CodeArts 实时积分并重新调度 |
| `POST /api/credit-router/switch-now` | 立即执行一次强制调度 |

## 模块结构

- `lib/storage.mjs` — `readJsonSync`（剥离 BOM）、唯一临时文件 + `0o600` 原子写、串行防抖 `createStatePersister`、过期状态清理 `pruneStateData`
- `lib/metrics.mjs` — `parseExpiryMs`、分层到期压力/风险/缺口计算 `computeLineMetrics`、实测燃烧速率采样 `recordBurnSamples`
- `lib/collectors.mjs` — 多渠道只读收集 `collectLinesFrom`、CodeArts 实时客户端 `createCodeartsLiveClient`、冷却/探针判定与文件监听目标
- `lib/scheduler.mjs` — 配置校验 `sanitizeConfigPatch`、决策 `decide`、模型挑选与最多 4 跳 failover 的 `createProxyAdapter`
- `lib/index.mjs` — 宿主入口（支持 `{ dshHome, statePath }` 注入隔离测试）、生命周期管理与 HTTP 路由
- `lib/client/index.js` — 设置页状态卡片（中英文界面）
- `test/smoke.mjs` — 临时目录全隔离冒烟测试
- `test/audit.mjs` — 13 项回归测试（HTTP `400`/`413`、pin 替换、冷却隔离、多跳 failover、过期桶过滤、串行持久化、前端 VM 渲染等）

## v1.3.1 主要变更

- **修复 DSH 0.4.x 启用失败**：移除对宿主 Cordis `timer` 服务的强依赖（`inject` 精简为 `['llm']`），改用带 `unref()` 与 `ctx.effect` 卸载统一清理的原生 `setTimeout` / `setInterval`，修复启用时报错 `pending (waiting for service: timer)`。
- **完善清理与回归测试**：补充卸载清理逻辑（`proxyHandle` 释放与 `actions` 置空），并在 `smoke.mjs` / `audit.mjs` 中加入禁访问 `ctx.timer` / `ctx.setTimeout` / `ctx.setInterval` 的回归断言。

## v1.3.0 主要变更

- **模块化重写**：将原单文件宿主逻辑拆分为 `storage`、`metrics`、`collectors`、`scheduler` 与 `index` 五个职责清晰的模块。
- **Bug 修复**：
  - 过滤 WorkBuddy / CodeArts / OfficeAce 已过期积分包与周期，修复完整 ISO `periodEnd` 解析失败导致的 `NaN`。
  - 保留精确 provider 冷却键，修复 `workbuddy-global` 冷却误伤国内 `workbuddy`；`auto` 代理使用 `attempted` 防环集合并支持最多 4 跳 failover。
  - 修复 `decide()` 在 `second.deficit === 0` 时除以 `1e-9` 触发误轮换的问题。
  - 修复 `POST /api/credit-router/pin` 新固定不覆盖旧固定的问题，补齐 `hours`（`0 < hours ≤ 720`）校验。
  - 修复 `FSWatcher` 未 `close()` 与 `watchTimer` 泄漏、清理 `agent/pre-step` waterfall 早期返回、修复并发写盘共用临时文件竞态。
  - HTTP 接口新增 `64 KB` 请求体上限（`413`）、严格 JSON/参数校验（`400`）、`Cache-Control: no-store`，新增 `reset-cooldown` 与 `refresh` 路由。
  - 前端修复 `style2: undefined` 与并发竞态，新增冷却徽标/重置、刷新、模型搜索过滤与燃烧速率覆写输入。
- **兼容性与测试**：支持 DSH `0.4.x`；测试全部迁移至隔离临时目录，不触碰真实 `~/.dsh`。

## 测试

```bash
node test/smoke.mjs
node test/audit.mjs
```

## 许可

[MIT](LICENSE)
