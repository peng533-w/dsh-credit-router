# dsh-credit-router

> v1.2.4 · 把每日刷新、定期刷新、会到期的模型供应商放在一起，按「分层到期压力 − 实测燃烧速率」的缺口自动切换消耗目标，减少积分浪费；积分线都无到期风险或耗尽时自动兜底到免费网关。

## 功能

- **聚合线路**：自动发现 WorkBuddy / CodeArts / OfficeAce / Trae / agy 等供应商的积分与到期信息，读取各插件落盘的状态：
  - CodeArts 改用 `dsh-codearts` 的持久化凭证每 5 分钟只读拉取实时积分，拉不到时回退旧 `.huawei-connect` 缓存；
  - 模型目录里真实存在 provider 路由的线路才可用；插件未安装/未启用时标为「插件未启用」，不参与调度；
  - 旧缓存超过 24 小时标为「数据过期」，仅作提示；DSH Web（按量付费，花 DeepSeek 余额）已移除，不展示、不参与调度；
  - Trae / agy 是展示线（`displayOnly`），不参与自动切换：Trae 显示登录态与到期时间，agy 显示账号池滚动额度。
- **到期压力 + 实际燃烧速率调度（v1.2.4）**：把默认模型与空闲会话自动切到最该消耗的线路。每条到期线的到期桶按 `expiresAt` 升序分层计算：
  - **分层到期压力** `P = max_k ( (a1+…+ak) / t_k )`（分/小时）：第 k 个到期点前必须清掉累计额度的平均速度；旧版简单求和 `Σ a_i/t_i` 仅保留在 `urgency` 字段兼容展示。
  - **实际燃烧速率** `B`（分/小时）：优先 `burnRates` 配置覆盖；否则用最近 24 小时内该线作为调度目标时的实测均值（积分下降量 ÷ 经过小时，每 30 秒起采样，充值/重置区间跳过；插件启动后从当前线开始累积，约 1 分钟后有值；都没测到时为 0）。
  - **到期风险 / 缺口**：`atRisk = max_k ( (a1+…+ak) − B·t_k )^+` 分（按当前燃烧速度仍会作废的额度），`deficit = max(P − B, 0)` 分/时（还需补的速度）。按 `deficit` 降序选目标，**缺口接近**（比值 < `minGapRatio`，默认 1.5×）时只在有到期风险的线之间按 `rotationHours`（默认 6 小时）轮换；所有线都无到期风险（`deficit=0`）时保持当前线，不切免费网关。
  - 卡片每行展示「到期风险 / 压力 / 燃烧速率 / 缺口」；冲刺的线再也不会因为远期大额余额被错算成高优先。
- **auto 代理模型**：模型选择器里多一组 `Credit Router · 积分调度`，选它的 `Auto · 积分路由` 即可把会话固定在「跟随调度器」——每次调用转发到调度器当前目标线，调度器换线后下一条消息自动跟随，进行中的回合不受影响。上下文窗口/推理档位等能力元数据镜像自当前目标线；镜像失败时用保守默认（131072 上下文、文本/图片）。
- **免费兜底**：dsh-model 与 Our Free Model 是零紧迫度兜底线——所有积分线都无到期风险或耗尽时，自动切到免费网关（避开已知损坏/不可用模型），省下付费积分；积分线一出现到期缺口立刻切回。
  - 两个插件内部的**子供应商各自成线、单独计算**：`dsh-model-free` / `dsh-model-auto` / `dsh-model-siliconflow` 等，以及 `our-free-model` 与 `our-free-model-region`。每行单独统计自己的模型数、健康模型/可用模型数、单独参与排序与固定；
  - 模型目录按子 provider 分别提供，卡片里每行只显示并可选该子供应商自己的模型，烧钱模型配置也按子 provider 记录；
  - 兜底时按健康模型数（已验证 + 可用）降序选择；`fallbackLines` 里写旧家族的 `dsh-model` / `our-free-model` 仍会展开到该插件的全部子 provider，也可以写具体子 provider id 精确控制；
  - dsh-model 的健康度来自 `model-health.json`（按本供应商目录内模型过滤 verified/broken）；Our Free Model 来自 `availability.json`（available / region-blocked；stale 行按插件语义视为未确认）。
- **认证失败自愈**：转发中遇到 401/密钥无效等认证错误时，该线自动进入 6 小时冷却并立即换线重试（未产出内容的调用）；WorkBuddy 探针失败的线不再参与调度，烧积分不再打到死号上。
- **绝不打断**：运行中的回合、1 小时内活跃的会话、父会话、手动切换过模型的会话一律不动（手动覆盖保留 `manualOverrideHours`，默认 4 小时）。
- **状态卡片**：设置页显示各线路的积分、到期时间、紧迫度排名、可用模型数、切换历史与配置；支持单独固定某条线（含子供应商）、为每条线选择烧钱模型、立即切换、开关自动调度/免费兜底/auto 代理，以及直接编辑 `fallbackLines`、`burnModels` 等参数。

## 工作方式

插件启动后每 5 分钟轮询一次各线路状态（监听积分文件时实时触发），重新计算压力/风险/缺口排名，并记录每条到期线最近 24 小时的积分样本；排名变化时通过 `agentDefaultModel` / `sessionController` 切换默认模型与空闲会话。auto 代理通过 dsh-llm 的适配器接口注册虚拟路由 `credit-router`，转发走完整的宿主调用链（投影/校验/计量），用量按中性估价记在 `credit-router/auto` 名下。所有状态落盘在 `~/.dsh/.credit-router.json`，重启后恢复（`burnSamples` 最多保留 24 小时）；模型目录在启动后从宿主 `modelController.catalog()` 读取，并随轮询刷新。

## 配置

开箱即用，无需手动配置；以下字段可在设置卡片或 `~/.dsh/.credit-router.json` 的 `configOverrides` 中覆盖：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `autoSwitch` | `true` | 是否自动切换默认模型与空闲会话 |
| `switchIdleSessions` | `true` | 是否切换空闲会话（不碰运行中/活跃会话） |
| `freeFallback` | `true` | 积分线均无到期风险/耗尽时是否兜底到免费网关 |
| `fallbackLines` | `['dsh-model', 'our-free-model']` | 免费兜底范围；家族名自动展开到子 provider，也可写具体子 provider id |
| `enabledLines` | `['workbuddy', 'codearts', 'officeace']` | 参与调度的积分线（免费网关由 `freeFallback` 控制） |
| `burnModels` | `{}` | 每条线路/子 provider 手选的烧钱模型 |
| `burnRates` | `{}` | 可选：手动指定每条线的实际燃烧速率（分/小时，如 `{ "workbuddy": 25 }`）；覆盖自动实测 |
| `proxyRoute` | `true` | 是否注册 `credit-router/auto` 代理路由 |
| `rotationHours` / `minGapRatio` | `6` / `1.5` | 有到期缺口的前两名接近（deficit 比值 < 阈值）时的轮换周期与阈值 |
| `graceHours` / `staleSessionDays` | `1` / `7` | 活跃会话保护窗口 / 失活会话判定 |
| `manualOverrideHours` | `4` | 手动切换过模型的会话保护时长 |

## 文件

- `lib/index.mjs` — 宿主端：收集器、策略决策、模型目录/健康统计、auto 代理适配器、HTTP 路由（`/api/credit-router/*`）；
- `lib/client/index.js` — 设置页状态卡片；
- `test/smoke.mjs` — 自检（`node test/smoke.mjs`）；
- 状态：`~/.dsh/.credit-router.json`（pins、切换历史、配置覆盖、`burnSamples` 采样等）。
