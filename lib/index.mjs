/**
 * dsh-credit-router：积分调度器。
 *
 * ## 做什么
 *
 * 把各条模型线的积分状态放在一起，按「流失速率 = 到期额度 ÷ 剩余时间」排出
 * 优先级，自动把消耗目标切到最浪费不起的那条线上：
 *
 * - **每日刷新 / 滚动重置**的线（AGY 配额）：不积累、不作废，只展示。
 * - **定期刷新 + 会到期**的线（CodeArts 体验版、WorkBuddy 裂变包、OfficeAce）：
 *   到期前没用完就作废——这些才是调度对象。
 * - **登录态到期**（Trae）：只提示，不参与调度。
 * - **免费网关**（dsh-model 免费池 / Our Free Model）：无到期积分、零紧迫度；
 *   所有积分线都不紧急或耗尽时兜底切过去，省下付费积分。
 * - **auto 代理模型**：注册 `credit-router/auto` 虚拟模型，始终转发到调度器
 *   当前目标线——会话固定用它就不用再管切换，调度器换线后下一条消息自动跟随。
 *
 * ## 怎么切
 *
 * 1. `agentDefaultModel.saveSelection`：改默认模型——新会话、子代理立刻烧目标线。
 * 2. `sessionController.selectModel`：把**空闲**会话也切过去。正在生成的会话
 *    （running）绝不打扰；1 小时内活跃过的会话先不动；用户手动换过模型的会话
 *    默认保护 4 小时。
 * 3. `agent/pre-step` 事件跟踪每个会话当前用的模型，用来识别「用户手动换模型」
 *    （和插件自己切的区分开）并记入保护期。
 *
 * ## 数据来源（全部只读）
 *
 * - WorkBuddy：~/.dsh/.workbuddy-pool.cn.json
 * - CodeArts：~/.dsh/.huawei-connect/codearts-credits-cache.json（+ 每日领取 .codearts-autoclaim.json）
 * - OfficeAce：~/.dsh/.huawei-connect/officeace-credits-cache.json
 * - Trae：~/.dsh/.trae-auth.cn.json
 * - AGY：~/.dsh/agy-accounts/pool.json
 * - DSH Web：~/.dsh/.dshw-usage.json
 * - dsh-model：~/.dsh/dsh-model/model-health.json（verified / broken）
 * - Our Free Model：~/.dsh/our-free-model/availability.json
 *
 * 这些文件由各自的连接插件维护，本插件只读 + fs.watch，缺了就显示「无数据」。
 *
 * @module dsh-credit-router
 */
import { mkdirSync, readFileSync, renameSync, watch, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import os from 'node:os'

/** DSH 依赖注入：llm / timer 必在（ctx.setInterval/setTimeout 走 timer 服务，不注入则启动即抛 cannot get property "timer" without inject）；modelController / agentDefaultModel / sessionController / webServer 可选。 */
export const inject = ['llm', 'timer']
export const name = 'dsh-credit-router'

const DSH_HOME = join(os.homedir(), '.dsh')
const STATE_PATH = join(DSH_HOME, '.credit-router.json')
const HOUR = 3600_000

const DEFAULTS = {
  autoSwitch: true,
  switchIdleSessions: true,
  manualOverrideHours: 4,
  graceHours: 1,
  rotationHours: 6,
  minGapRatio: 1.5,
 staleSessionDays: 7,
 burnModels: {},
 enabledLines: ['workbuddy', 'codearts', 'officeace'],
 freeFallback: true,
 fallbackLines: ['dsh-model', 'our-free-model'],
 proxyRoute: true,
}

const WATCH_TARGETS = [
  join(DSH_HOME, '.workbuddy-pool.cn.json'),
  join(DSH_HOME, '.huawei-connect'),
  join(DSH_HOME, '.trae-auth.cn.json'),
  join(DSH_HOME, 'agy-accounts'),
  join(DSH_HOME, '.dshw-usage.json'),
  join(DSH_HOME, '.codearts-autoclaim.json'),
  join(DSH_HOME, 'dsh-model'),
  join(DSH_HOME, 'our-free-model'),
]

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function readJsonSync(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 线路健康：积分余额再紧急，token 失效也烧不出去。两层信号：
// 1) 运行时认证失败冷却（state.downUntil，由 auto 代理转发失败时写入）；
// 2) workbuddy 池子探针（.workbuddy-pool.cn.json probes，连接插件自测结果）。
// ---------------------------------------------------------------------------

const AUTH_ERROR_RE =
  /\b(401|403|AUTH)\b|invalid_api_key|authorization required|unauthorized|forbidden|authentication|api[ _-]?key|密钥无效|令牌失效|invalid.{0,16}token|token.{0,16}(invalid|expired)/i

function isAuthError(err) {
  return AUTH_ERROR_RE.test(String(err?.message ?? err ?? ''))
}

function latestProbe(probes, id) {
  const rec = probes[id]
  if (Array.isArray(rec)) {
    return rec.slice().sort((a, b) => (Number(b.atMs) || 0) - (Number(a.atMs) || 0))[0]
  }
  return rec
}

/** workbuddy 池内所有有积分的账号都在 24h 内探针失败 → 线不可用。 */
function workbuddyProbeDown(now, pool = readJsonSync(join(DSH_HOME, '.workbuddy-pool.cn.json'))) {
  const probes = asRecord(asRecord(pool).probes)
  const credits = asRecord(asRecord(pool).credits)
  const ids = Object.keys(credits)
  if (!ids.length) return false
  let dead = 0
  for (const id of ids) {
    const probe = asRecord(latestProbe(probes, id))
    if (probe.outcome === 'failed' && now - (Number(probe.atMs) || 0) < 24 * HOUR) dead++
  }
  return dead > 0 && dead === ids.length
}

/** 当前不可用的线 → { provider: 原因 }。 */
function lineDownProviders(state, now = Date.now(), pool) {
  const down = {}
  for (const [provider, until] of Object.entries(asRecord(asRecord(state).downUntil))) {
    if (Number(until) > now) down[provider] = `认证失败冷却中，剩 ${fmtHours(Number(until) - now)}`
  }
  if (workbuddyProbeDown(now, pool) && !down.workbuddy) {
    down.workbuddy = '池内账号 24h 内探针失败（401）'
  }
  return down
}

function fmtHours(ms) {
  const h = ms / HOUR
  if (h < 1) return `${Math.round(ms / 60000)} 分钟`
  if (h < 48) return `${h.toFixed(1)} 小时`
  return `${(h / 24).toFixed(1)} 天`
}

// ---------------------------------------------------------------------------
// 收集器：每条线 → { key, provider, title, kind, credits, unit, buckets, detail }
// kind: 'expiring'（会作废，参与调度）| 'rolling'（滚动重置，只展示）| 'info'
// buckets: [{ amount, expiresAt }] —— expiresAt 为 null 表示随订阅周期、不单独作废
// ---------------------------------------------------------------------------

function collectWorkbuddy(now) {
  const data = readJsonSync(join(DSH_HOME, '.workbuddy-pool.cn.json'))
  if (!asRecord(data).credits) return null
  let total = 0
  let updatedAt = 0
  const buckets = []
  for (const entry of Object.values(data.credits)) {
    updatedAt = Math.max(updatedAt, entry?.atMs ?? 0)
    for (const pkg of entry?.credits?.packages ?? []) {
      const remain = Number(pkg.remain) || 0
      if (remain <= 0) continue
      total += remain
      if (pkg.expiresAtMs) buckets.push({ amount: remain, expiresAt: pkg.expiresAtMs })
    }
  }
  buckets.sort((a, b) => a.expiresAt - b.expiresAt)
  const next = buckets[0]
  const stale = now - updatedAt > 24 * HOUR
  return {
    key: 'workbuddy',
    provider: 'workbuddy',
    title: 'WorkBuddy',
    kind: 'expiring',
    credits: total,
    unit: '分',
    buckets,
    updatedAt,
    stale,
    detail: `${buckets.length} 个裂变包` + (next ? `，最近一个 ${fmtHours(next.expiresAt - now)}后作废` : ''),
  }
}

function collectCodearts(now) {
  const data = readJsonSync(join(DSH_HOME, '.huawei-connect', 'codearts-credits-cache.json'))
  const credits = asRecord(data).credits
  if (!credits || !asRecord(credits.total)) return null
  const remain = Number(credits.total.remain) || 0
  const expiring = Number(credits.total.expiring) || 0
  const periodEnd = credits.periodEnd ? Date.parse(`${credits.periodEnd}T23:59:59+08:00`) : NaN
  const buckets = []
  if (expiring > 0 && Number.isFinite(periodEnd)) buckets.push({ amount: expiring, expiresAt: periodEnd })
  if (remain - expiring > 0) buckets.push({ amount: remain - expiring, expiresAt: null })
  const claim = readJsonSync(join(DSH_HOME, '.codearts-autoclaim.json'))
  const claimInfo = claim?.last?.claimed ? `，今日已领 ${claim.last.amount}` : ''
  const updatedAt = Date.parse(data.cachedAt ?? '') || Date.parse(credits.fetchedAt ?? '') || 0
  return {
    key: 'codearts',
    provider: 'codearts',
    title: 'CodeArts',
    kind: 'expiring',
    credits: remain,
    unit: '分',
    buckets,
    updatedAt,
    stale: now - updatedAt > 24 * HOUR,
    detail:
      `${credits.planName ?? ''}` +
      (Number.isFinite(periodEnd) ? ` · ${new Date(periodEnd).toLocaleDateString('zh-CN')} 到期 ${Math.round(expiring)} 分` : '') +
      claimInfo,
  }
}

function collectOfficeace(now) {
  const data = readJsonSync(join(DSH_HOME, '.huawei-connect', 'officeace-credits-cache.json'))
  const credits = asRecord(data).credits
  if (!credits) return null
  const remain = Number(credits.remain ?? credits.total) || 0
  const expiresAt = credits.expiresAt ? Date.parse(credits.expiresAt) : NaN
  const buckets = []
  if (remain > 0) buckets.push({ amount: remain, expiresAt: Number.isFinite(expiresAt) ? expiresAt : null })
  const updatedAt = Date.parse(data.cachedAt ?? '') || Date.parse(credits.fetchedAt ?? '') || 0
  return {
    key: 'officeace',
    provider: 'officeace',
    title: 'OfficeAce',
    kind: 'expiring',
    credits: remain,
    unit: '分',
    buckets,
    updatedAt,
    stale: now - updatedAt > 24 * HOUR,
    detail:
      (credits.planName ? `${credits.planName} · ` : '') +
      (remain <= 0 ? '已耗尽' : Number.isFinite(expiresAt) ? `${new Date(expiresAt).toLocaleDateString('zh-CN')} 到期` : ''),
  }
}

function collectTrae(now) {
  const data = readJsonSync(join(DSH_HOME, '.trae-auth.cn.json'))
  const creds = Array.isArray(data?.credentials) ? data.credentials : []
  if (!creds.length) return null
  const items = creds.map((c) => ({
    name: c.accountName || c.userId || '?',
    expiresAt: c.expiresAtMs || 0,
    dead: (c.expiresAtMs || 0) < now,
    refreshable: !!c.refreshToken,
  }))
  const alive = items.filter((i) => !i.dead)
  const soonest = alive.filter((i) => i.expiresAt).sort((a, b) => a.expiresAt - b.expiresAt)[0]
  return {
    key: 'trae',
    provider: 'trae',
    title: 'Trae',
    kind: 'info',
    credits: null,
    unit: '',
    buckets: [],
    displayOnly: true,
    updatedAt: now,
    stale: false,
    detail:
      `${alive.length}/${items.length} 个登录态有效` +
      (soonest ? `，最近一个 ${fmtHours(soonest.expiresAt - now)}后到期${soonest.refreshable ? '（可自动续）' : ''}` : '') +
      (items.some((i) => i.dead) ? '，有已失效的凭证' : ''),
  }
}

function collectAgy(now) {
  const data = readJsonSync(join(DSH_HOME, 'agy-accounts', 'pool.json'))
  const accounts = Array.isArray(data?.accounts) ? data.accounts : []
  if (!accounts.length) return null
  const enabled = accounts.filter((a) => a.enabled !== false)
  let frac = null
  let oldest = 0
  for (const a of enabled) {
    for (const q of Object.values(asRecord(a.quotas))) {
      if (typeof q.remainingFraction === 'number') {
        frac = frac === null ? q.remainingFraction : Math.min(frac, q.remainingFraction)
        oldest = Math.max(oldest, q.updatedAt ?? 0)
      }
    }
  }
  return {
    key: 'agy',
    provider: 'agy',
    title: 'AGY',
    kind: 'rolling',
    credits: null,
    unit: '',
    buckets: [],
    displayOnly: true,
    updatedAt: oldest,
    stale: now - oldest > 24 * HOUR,
    detail:
      `${enabled.length} 个账号 · 最低剩余 ${frac === null ? '?' : (frac * 100).toFixed(1)}%（滚动重置，不作废）`,
  }
}

function collectDshw(now) {
  const data = readJsonSync(join(DSH_HOME, '.dshw-usage.json'))
  if (!asRecord(data).lastBalance && data?.lastBalance !== 0) return null
  return {
    key: 'dshw',
    provider: 'dshw',
    title: 'DSH Web',
    kind: 'info',
    credits: Number(data.lastBalance),
    unit: '元',
    buckets: [],
    displayOnly: true,
    updatedAt: now,
    stale: false,
    detail: `今日已用 ${Number(data.todayUsage ?? 0).toFixed(2)} 元（按量付费，不作废）`,
  }
}

// ---------------------------------------------------------------------------
// 免费网关线：无到期积分，urgency 恒为 0；所有积分线都不紧急/耗尽时兜底。
// gateway: { verified, broken }（dsh-model）或 { available }（our-free-model）
// ---------------------------------------------------------------------------

function collectDshModel(now) {
  const health = readJsonSync(join(DSH_HOME, 'dsh-model', 'model-health.json'))
  const conf = readJsonSync(join(DSH_HOME, 'dsh-model', 'config.json'))
  if (!asRecord(health).verified && !asRecord(conf).freePool) return null
  const broken = Object.keys(asRecord(asRecord(health).broken))
  const verified = Object.keys(asRecord(asRecord(health).verified))
  return {
    key: 'dsh-model',
    provider: 'dsh-model',
    title: 'dsh-model 免费池',
    kind: 'gateway',
    credits: 0,
    unit: '免费',
    buckets: [],
    gateway: { broken, verified },
    updatedAt: now,
    stale: false,
    detail: `聚合免费网关 · ${verified.length} 个已验证模型` + (broken.length ? ` · ${broken.length} 个已知损坏` : ''),
  }
}

function collectOfm(now) {
  const avail = readJsonSync(join(DSH_HOME, 'our-free-model', 'availability.json'))
  const results = asRecord(asRecord(avail).results)
  if (!Object.keys(results).length) return null
  const available = []
  let unknown = 0
  for (const [id, rec] of Object.entries(results)) {
    if (asRecord(rec).state === 'available') available.push(id)
    else unknown++
  }
  return {
    key: 'our-free-model',
    provider: 'our-free-model',
    title: 'Our Free Model',
    kind: 'gateway',
    credits: 0,
    unit: '免费',
    buckets: [],
    gateway: { available },
    updatedAt: now,
    stale: false,
    detail: `本地免费网关 · ${available.length}/${available.length + unknown} 个模型可用`,
  }
}

function collectLines(now = Date.now()) {
  const lines = [
    collectWorkbuddy(now),
    collectCodearts(now),
    collectOfficeace(now),
    collectTrae(now),
    collectAgy(now),
    collectDshw(now),
    collectDshModel(now),
    collectOfm(now),
  ].filter(Boolean)
  for (const line of lines) {
    let urgency = 0
    for (const b of line.buckets ?? []) {
      if (!b.expiresAt || b.amount <= 0) continue
      const hours = Math.max((b.expiresAt - now) / HOUR, 0.5)
      urgency += b.amount / hours
    }
    line.urgency = Number(urgency.toFixed(2))
  }
  return lines
}

// ---------------------------------------------------------------------------
// 策略
// ---------------------------------------------------------------------------

function decide(lines, config, state, now = Date.now(), pool) {
  const enabled = Array.isArray(config.enabledLines) && config.enabledLines.length
    ? config.enabledLines
    : DEFAULTS.enabledLines
  // 认证冷却中/探针失败的线不参与调度：余额再紧急，token 失效也烧不出去
  const down = lineDownProviders(state, now, pool)
  const switchable = lines
    .filter((l) => !l.displayOnly && l.urgency > 0 && enabled.includes(l.provider) && !down[l.provider])
    .sort((a, b) => b.urgency - a.urgency)
  const fallbackList = Array.isArray(config.fallbackLines) && config.fallbackLines.length
    ? config.fallbackLines
    : DEFAULTS.fallbackLines
  const fallbacks = config.freeFallback === false
    ? []
    : lines.filter((l) => l.kind === 'gateway' && fallbackList.includes(l.provider) && !down[l.provider])

  // 手动固定优先（积分线或免费兜底线均可固定）
  const candidates = [...switchable, ...fallbacks]
  const pinEntry = Object.entries(asRecord(state.pins))
    .filter(([, until]) => Number(until) > now)
    .map(([provider, until]) => ({ provider, until: Number(until) }))
    .find((p) => candidates.some((l) => l.provider === p.provider))
  if (pinEntry) {
    const target = candidates.find((l) => l.provider === pinEntry.provider)
    return {
      target,
      reason: `手动固定，剩 ${fmtHours(pinEntry.until - now)}`,
      ranked: switchable,
      down,
    }
  }

  if (!switchable.length) {
    if (fallbacks.length) {
      return {
        target: fallbacks[0],
        reason: '积分线均不紧急/耗尽，兜底到免费网关',
        ranked: [],
        fallback: true,
        down,
      }
    }
    return { target: null, reason: '没有会到期的线', ranked: [], down }
  }

  let target = switchable[0]
  let reason = `流失速率最高：${target.urgency} 分/小时`

  // 前两名接近时轮换，两条线的到期额度都能烧到
  if (switchable.length > 1 && Number(config.rotationHours) > 0) {
    const [top, second] = switchable
    if (top.urgency / Math.max(second.urgency, 1e-9) < Number(config.minGapRatio)) {
      const slot = Math.floor(now / (Number(config.rotationHours) * HOUR)) % 2
      target = slot === 0 ? top : second
      reason = `前两名接近（${(top.urgency / Math.max(second.urgency, 1e-9)).toFixed(2)}×），每 ${config.rotationHours}h 轮换，当前第 ${slot + 1} 名`
    }
  }
  return { target, reason, ranked: switchable, down }
}

// ---------------------------------------------------------------------------
// 烧钱模型：配置覆盖 > 名称启发式（flash/lite/mini/turbo/air 便宜档优先）
// ---------------------------------------------------------------------------

const CHEAP = /flash|lite|mini|turbo|air|small|nano|hydrogen|swift|8b|14b|32b/i
const EXPENSIVE = /\bpro\b|max|large|ultra|premium|opus|thinking|reasoning|deepthink/i

function pickBurnModel(models) {
  if (!Array.isArray(models) || !models.length) return null
  const scored = models.map((id) => {
    const s = String(id)
    if (CHEAP.test(s) && !EXPENSIVE.test(s)) return { id: s, tier: 0 }
    if (EXPENSIVE.test(s)) return { id: s, tier: 2 }
    return { id: s, tier: 1 }
  })
  scored.sort((a, b) => a.tier - b.tier || a.id.localeCompare(b.id))
  return scored[0].id
}

// ---------------------------------------------------------------------------
// 免费网关模型：健康优先（dsh-model 用 verified/broken，OFM 用可用性探测），
// 再用烧钱模型启发式定序（免费池多为限额型，快模型吞吐更好）
// ---------------------------------------------------------------------------

function idMatches(route, key) {
  return route === key || route.endsWith(`/${key}`)
}

function pickGatewayModel(provider, models, gateway) {
  if (!Array.isArray(models) || !models.length) return null
  let pool = models
  if (provider === 'dsh-model') {
    const verified = gateway?.verified ?? []
    const broken = gateway?.broken ?? []
    if (verified.length) {
      const vs = pool.filter((m) => verified.some((k) => idMatches(m, k)))
      if (vs.length) pool = vs
    }
    if (broken.length) {
      const filtered = pool.filter((m) => !broken.some((k) => idMatches(m, k)))
      if (filtered.length) pool = filtered
    }
  } else if (provider === 'our-free-model') {
    const available = gateway?.available ?? []
    if (available.length) {
      const as = pool.filter((m) => available.some((k) => idMatches(m, k)))
      if (as.length) pool = as
    }
  }
  return pickBurnModel(pool)
}

// ---------------------------------------------------------------------------
// auto 代理路由：把「跟随调度器」注册成一个可选模型。
//
// provider 路由 `credit-router`，模型只有 `auto` 一项。每次调用在
// prepareCall 时解析一次当前目标线并绑定到本次流（满足 dsh-llm 的
// 「一代」契约：prepare 与 dispatch 之间设置变更不得混用两代能力），
// 调度器切换后下一条消息自动跟随，进行中的流不受影响。
//
// 能力元数据（上下文窗口 / 推理档位 / 输入模态）镜像自当前目标线，
// 镜像失败按保守默认（131072 上下文 + 文本/图片）。转发时 llm.stream
// 内部会按目标线真实能力再做一次投影与校验，所以乐观声明是安全的。
// ---------------------------------------------------------------------------

export const PROXY_ROUTE = 'credit-router'
export const PROXY_MODEL = 'auto'

export function createProxyAdapter({ getConfig, resolveTarget, llm, markDown }) {
  const describeTarget = (target) =>
    target
      ? `跟随积分调度器 · 当前目标：${target.provider}/${target.model}`
      : '积分调度器当前没有可路由的目标线'

  async function* proxyStream(options, target) {
    // 转发到真实目标线。llm.stream 会走完整的瀑布/投影/计量链路；
    // 产出的 chunk 不带 provider/model 身份字段，原样中继即可。
    // 认证失败且尚未产出任何 chunk 时：把该线标记冷却并自动换下一条
    // 候选线重试——单线 token 失效不该把 auto 整个卡死。
    let current = target
    for (let attempt = 0; ; attempt++) {
      let emitted = false
      try {
        for await (const chunk of llm.stream({ ...options, provider: current.provider, model: current.model })) {
          emitted = true
          yield chunk
        }
        return
      } catch (err) {
        const auth = isAuthError(err)
        if (!auth) throw err
        // 认证失败：无论能否换线都先冷却该线，下一条消息不再路由过去
        if (typeof markDown === 'function') markDown(current.provider)
        const next = !emitted && attempt < 2 ? resolveTarget() : null
        if (!next || next.provider === current.provider) {
          throw new Error(
            `积分路由：线 ${current.provider} 认证失败（${String(err?.message ?? err).slice(0, 200)}）。` +
              '该线已进入 6 小时冷却，调度器将绕开它',
          )
        }
        current = next
      }
    }
  }

  return {
    providerInfo(provider) {
      return { id: provider, name: 'Credit Router · 积分调度' }
    },
    // 宿主在注册时与计量/序列化路径会无条件调用这三个方法（LlmAdapter 基类默认实现），
    // 纯对象适配器必须自带，否则 registerAdapter 直接抛异常导致插件加载失败。
    providerRetryPolicy(_provider) {
      return undefined
    },
    imageRequestPricing(_provider, _model) {
      return undefined
    },
    imageRequestTarget(_provider, _model, image) {
      return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
    },
    async listModels(provider) {
      if (getConfig()?.proxyRoute === false) return []
      return [
        {
          provider,
          id: PROXY_MODEL,
          name: 'Auto · 积分路由',
          description: '始终跟随积分调度器当前目标线；调度器切换后下一条消息自动跟随',
          inputModalities: ['text', 'image'],
        },
      ]
    },
    async resolveModel(provider, model, signal) {
      const prepared = await this.prepareCall(provider, model, signal)
      return prepared.model
    },
    async prepareCall(provider, model, signal) {
      if (model !== PROXY_MODEL) throw new Error(`credit-router 只提供模型 "auto"（收到 "${model}"）`)
      const target = resolveTarget()
      if (!target) throw new Error('积分调度器当前没有可路由的目标线（等待宿主服务/积分数据就绪）')
      if (target.provider === PROXY_ROUTE) throw new Error('credit-router 的目标线解析到了自身（递归）')
      let mirrored = null
      try {
        mirrored = await llm.resolveModelInfo(target.provider, target.model, signal)
      } catch {
        /* 镜像失败按保守默认能力 */
      }
      const info = {
        provider,
        id: model,
        name: 'Auto · 积分路由',
        description: describeTarget(target),
        inputModalities:
          Array.isArray(mirrored?.inputModalities) && mirrored.inputModalities.length
            ? mirrored.inputModalities
            : ['text', 'image'],
        context: mirrored?.context ?? { contextWindow: 131072 },
      }
      if (mirrored?.defaultMaxTokens) info.defaultMaxTokens = mirrored.defaultMaxTokens
      if (mirrored?.reasoning?.efforts?.length) info.reasoning = mirrored.reasoning
      return { model: info, stream: (options) => proxyStream(options, target) }
    },
    async *stream(options) {
      // 兜底路径：正常调用都经 prepareCall 绑定目标；直接 stream 时现解析一次
      const target = resolveTarget()
      if (!target) throw new Error('积分调度器当前没有可路由的目标线')
      yield* proxyStream(options, target)
    },
  }
}

// ---------------------------------------------------------------------------
// 插件主体
// ---------------------------------------------------------------------------

export function apply(ctx, rawConfig) {
  const logger = ctx.logger ?? console
  const state = loadState()
  const sessionModels = asRecord(state.sessionModels)

  function currentConfig() {
    const cfg = typeof rawConfig === 'function' ? rawConfig() : rawConfig
    const merged = { ...DEFAULTS, ...asRecord(cfg), ...asRecord(state.configOverrides) }
    merged.burnModels = { ...asRecord(asRecord(cfg).burnModels), ...asRecord(asRecord(state.configOverrides).burnModels) }
    return merged
  }

  function loadState() {
    const data = readJsonSync(STATE_PATH)
    return {
      pins: {},
      manualOverrides: {},
      pluginSwitches: {},
      sessionModels: {},
      history: [],
      configOverrides: {},
      downUntil: {},
      lastTarget: null,
      lastModel: null,
      ...asRecord(data),
    }
  }

  // 运行时认证失败 → 冷却 6 小时（decide/lineDownProviders 会绕开冷却中的线）
  function markLineDown(provider) {
    const key = String(provider ?? '').replace(/-global$/, '')
    if (!key) return
    state.downUntil = { ...asRecord(state.downUntil), [key]: Date.now() + 6 * HOUR }
    persistState()
    logger.warn?.(`[credit-router] 线 ${provider} 认证失败，冷却 6 小时`)
  }

  let persistTimer = null
  let flushPersist = () => {}
  function persistState() {
    if (persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      flushPersist = null
      const tmp = `${STATE_PATH}.tmp`
      Promise.resolve()
        .then(() => mkdir(dirname(STATE_PATH), { recursive: true }))
        .then(() => writeFile(tmp, JSON.stringify(state, null, 2), 'utf8'))
        .then(() => rename(tmp, STATE_PATH))
        .catch((e) => logger.warn?.('[credit-router] 状态写入失败：', e?.message ?? e))
    }, 1500)
    flushPersist = () => {
      if (!persistTimer) return
      clearTimeout(persistTimer)
      persistTimer = null
      try {
        mkdirSync(dirname(STATE_PATH), { recursive: true })
        writeFileSync(`${STATE_PATH}.tmp`, JSON.stringify(state, null, 2), 'utf8')
        renameSync(`${STATE_PATH}.tmp`, STATE_PATH)
      } catch (e) {
        logger.warn?.('[credit-router] 状态落盘失败：', e?.message ?? e)
      }
    }
  }
  // M3 修复：插件卸载时冲刷未落盘的防抖状态
  ctx.effect(() => () => flushPersist?.())

  // ---- 运行时服务（可选注入，缺了也能展示） ----
  let actions = null
  let routing = { providers: [], modelsByProvider: {}, default: null }

  async function refreshCatalog() {
    if (!actions) return
    try {
      const catalog = await actions.modelController.catalog()
      const providers = []
      const modelsByProvider = {}
      for (const group of catalog?.groups ?? []) {
        const provider = group?.provider ?? group?.id ?? group?.name
        const models = (group?.models ?? group?.modelInfos ?? [])
          .map((m) => (typeof m === 'string' ? m : m?.id ?? m?.model ?? m?.name))
          .filter((m) => typeof m === 'string' && m)
        if (provider && models.length) {
          modelsByProvider[provider] = models
          providers.push(provider)
        }
      }
      routing = { providers, modelsByProvider, default: catalog?.default ?? null }
      logger.info?.(`[credit-router] 模型目录：${providers.join(', ')}`)
    } catch (e) {
      logger.warn?.('[credit-router] 读取模型目录失败：', e?.message ?? e)
    }
  }

  ctx.inject(['modelController', 'agentDefaultModel', 'sessionController'], (actx) => {
    actions = {
      modelController: actx.modelController,
      agentDefaultModel: actx.agentDefaultModel,
      sessionController: actx.sessionController,
    }
    void refreshCatalog()
    // 服务到位后先跑一次
    // ctx.setTimeout 是 cordis 混入：返回 disposer，随 fiber 自动清理，无需手动 clearTimeout
    ctx.setTimeout(() => void reconcile().catch(() => {}), 10_000)
  })

  // ---- 目标线解析（reconcile 与 auto 代理共用） ----
  // 决策目标 → 真实可路由的 provider/model：provider 不在目录里时试
  // `<provider>-global` 别名（workbuddy 池子挂在 workbuddy-global 路由上）；
  // model 取 burnModels 配置 > 网关健康过滤 > 烧钱模型启发式。
  function resolveTarget(now = Date.now(), pre = null) {
    const config = pre?.config ?? currentConfig()
    const decision = pre?.decision ?? decide(collectLines(now), config, state, now)
    if (!decision.target) return { decision, target: null }
    let provider = decision.target.provider
    if (!routing.providers.includes(provider)) {
      const alt = `${provider}-global`
      if (routing.providers.includes(alt)) provider = alt
    }
    let model = asRecord(config.burnModels)[provider] ?? asRecord(config.burnModels)[decision.target.provider]
    if (!model && decision.target.kind === 'gateway') {
      model = pickGatewayModel(provider, routing.modelsByProvider[provider] ?? [], decision.target.gateway)
    }
    if (!model) model = pickBurnModel(routing.modelsByProvider[provider] ?? [])
    if (!model) return { decision, target: null, error: `线 ${provider} 在模型目录里没有可用模型` }
    return { decision, target: { provider, model } }
  }

  // ---- 调度主循环 ----
  let reconciling = false
  async function reconcile({ force = false } = {}) {
    if (reconciling) return { skipped: 'busy' }
    reconciling = true
    try {
      const config = currentConfig()
      const now = Date.now()
      const lines = collectLines(now)
      const decision = decide(lines, config, state, now)
      const result = { now, lines, ...decision, switched: [], errors: [] }

      if (!actions) {
        result.errors.push('宿主服务未就绪（modelController/agentDefaultModel/sessionController）')
        return result
      }
      if (!decision.target) return result
      if (!config.autoSwitch && !force) {
        result.note = 'autoSwitch 关闭，仅展示'
        return result
      }

      const resolved = resolveTarget(now, { config, decision })
      if (!resolved.target) {
        result.errors.push(resolved.error ?? '目标线不可路由')
        return result
      }
      const { provider, model } = resolved.target
      result.burn = { provider, model }

      const changed = state.lastTarget !== provider || state.lastModel !== model
      if (!changed && !force) return result

      // 1) 默认模型：新会话 + 子代理直接烧目标线
      let defaultOk = true
      try {
        await actions.agentDefaultModel.saveSelection({ provider, model })
        state.pluginSwitches['*default'] = { provider, model, at: now }
        result.switched.push({ kind: 'default', provider, model })
      } catch (e) {
        defaultOk = false
        result.errors.push(`saveSelection: ${e?.message ?? e}`)
      }

      // 2) 空闲会话：绝不碰 running；1 小时内活跃的让子弹飞一会儿
      if (config.switchIdleSessions) {
        try {
          const list = await actions.sessionController.list({}, undefined)
          const items = Array.isArray(list?.items) ? list.items : []
          result.sessionCount = items.length
          const staleMs = Number(config.staleSessionDays) * 24 * HOUR
          const graceMs = Number(config.graceHours) * HOUR
          for (const s of items) {
            if (!s || s.running || s.blank || s.parentSessionId) continue
            if (s.agentAvailable === false) continue
            const updated = typeof s.updatedAt === 'number' ? s.updatedAt : Date.parse(s.updatedAt ?? '') || 0
            if (now - updated > staleMs || now - updated < graceMs) continue
            const until = Number(asRecord(state.manualOverrides)[s.sessionId]) || 0
            if (until > now) continue
            const known = asRecord(sessionModels)[s.sessionId]
            if (known && known.provider === provider) continue
            try {
              await actions.sessionController.selectModel({ sessionId: s.sessionId, provider, model })
              state.pluginSwitches[s.sessionId] = { provider, model, at: now }
              result.switched.push({ kind: 'session', sessionId: s.sessionId, provider, model })
            } catch (e) {
              result.errors.push(`selectModel(${s.sessionId?.slice?.(0, 8) ?? s.sessionId}): ${e?.message ?? e}`)
            }
          }
        } catch (e) {
          result.errors.push(`list sessions: ${e?.message ?? e}`)
        }
      }

      if (result.switched.length) {
        state.history.push({
          at: now,
          from: state.lastTarget,
          to: provider,
          model,
          count: result.switched.length,
          reason: decision.reason,
        })
        state.history = state.history.slice(-100)
      }
      // H3 修复：默认模型切换失败时不推进 lastTarget/lastModel，下轮 reconcile 重试
      if (defaultOk) {
        state.lastTarget = provider
        state.lastModel = model
      }
      persistState()
      return result
    } finally {
      reconciling = false
    }
  }

  // ---- auto 代理路由注册（proxyRoute 开关可随时增删路由） ----
  const proxyAdapter = createProxyAdapter({
    getConfig: currentConfig,
    resolveTarget: () => resolveTarget().target,
    llm: ctx.llm,
    markDown: markLineDown,
  })
  let proxyHandle = null
  const syncProxyRoute = () => {
    const want = currentConfig().proxyRoute !== false
    if (!proxyHandle) {
      if (want) proxyHandle = ctx.llm.registerAdapter([PROXY_ROUTE], proxyAdapter)
    } else {
      proxyHandle.replace(want ? [PROXY_ROUTE] : [])
    }
  }
  syncProxyRoute()

  // ---- 会话模型跟踪 + 手动换模型识别 ----
  function sameSel(a, sel) {
    return a && a.provider === sel.provider && a.model === sel.model
  }
  ctx.on('agent/pre-step', (payload, next) => {
    try {
      const agent = payload?.agent
      const sid =
        typeof agent === 'string'
          ? agent
          : agent?.sessionId ?? agent?.id ?? agent?.session?.sessionId
      const sel = payload?.modelSelection
      if (!sid || !sel?.provider) return
      const now = Date.now()
      const prev = asRecord(sessionModels)[sid]
      const mine = asRecord(state.pluginSwitches)[sid]
      const myDefault = asRecord(state.pluginSwitches)['*default']
      // M1 修复：默认线只归因给「首次见到（继承默认）」的会话；
      // 已有记录的会话后来切到与插件目标相同的模型，视为手动切换
      const attributed = sameSel(mine, sel) || (sameSel(myDefault, sel) && !prev)
      if (!attributed && prev && (prev.provider !== sel.provider || prev.model !== sel.model)) {
        state.manualOverrides[sid] = now + Number(currentConfig().manualOverrideHours) * HOUR
        persistState()
        logger.info?.(`[credit-router] 会话 ${String(sid).slice(0, 8)} 被手动换模型，保护 ${currentConfig().manualOverrideHours}h`)
      }
      if (!prev || prev.provider !== sel.provider || prev.model !== sel.model) {
        sessionModels[sid] = { provider: sel.provider, model: sel.model, at: now }
        state.sessionModels = sessionModels
        persistState()
      }
    } catch {
      /* 跟踪失败绝不影响正常执行 */
    } finally {
      // cordis waterfall：监听器必须 return next()，否则链路返回 undefined（内建行为丢失）
      if (typeof next === 'function') return next()
    }
  })

  // M4 修复：按 sessionId 累积的三张表定期清理过期项，防无限增长
  function pruneState() {
    const now = Date.now()
    const staleMs = Number(currentConfig().staleSessionDays) * 24 * HOUR
    let dirty = false
    for (const sid of Object.keys(asRecord(state.sessionModels))) {
      const rec = asRecord(state.sessionModels)[sid]
      if (!rec?.at || now - Number(rec.at) > staleMs) { delete state.sessionModels[sid]; dirty = true }
    }
    for (const sid of Object.keys(asRecord(state.manualOverrides))) {
      if (Number(asRecord(state.manualOverrides)[sid]) <= now) { delete state.manualOverrides[sid]; dirty = true }
    }
    for (const sid of Object.keys(asRecord(state.pluginSwitches))) {
      const rec = asRecord(state.pluginSwitches)[sid]
      if (sid !== '*default' && (!rec?.at || now - Number(rec.at) > staleMs)) { delete state.pluginSwitches[sid]; dirty = true }
    }
    if (dirty) persistState()
  }

  // ---- 定时 + 文件监听 ----
  let watchTimer = null
  const watchedTargets = new Set()
  const attachWatches = () => {
    for (const target of WATCH_TARGETS) {
      if (watchedTargets.has(target)) continue
      try {
        const stop = watch(target, () => {
          if (watchTimer) return
          watchTimer = setTimeout(() => {
            watchTimer = null
            void reconcile().catch(() => {})
          }, 5000)
        })
        watchedTargets.add(target)
        // cordis 无 'dispose' 事件；用 ctx.effect 注册清理器，随 fiber 卸载自动执行
        ctx.effect(() => stop)
      } catch {
        /* 文件不存在就跳过 */
      }
    }
  }
  // M2 修复：启动时目标文件可能还不存在；每轮定时顺带补挂缺失的 watch
  ctx.setInterval(() => {
    attachWatches()
    pruneState()
    void reconcile().catch(() => {})
  }, 5 * 60_000)
  attachWatches()

  // ---- HTTP 端点（卡片用） ----
  ctx.inject(['webServer'], (webCtx) => {
    const register = (path, handler) => {
      const dispose = webCtx.webServer.register({ kind: 'exact', path, handler })
      ctx.effect(() => dispose)
    }

    const statusSnapshot = async () => {
      const config = currentConfig()
      const now = Date.now()
      const lines = collectLines(now)
      const decision = decide(lines, config, state, now)
      const overrides = Object.entries(asRecord(state.manualOverrides))
        .filter(([, until]) => Number(until) > now)
        .map(([sid, until]) => ({ sessionId: sid, until }))
      const resolved = resolveTarget(now, { config, decision })
      return {
        now,
        config,
        lines,
        target: decision.target?.provider ?? null,
        targetTitle: decision.target?.title ?? null,
        reason: decision.reason,
        burn: { provider: state.lastTarget, model: state.lastModel },
        proxy: {
          route: PROXY_ROUTE,
          model: PROXY_MODEL,
          enabled: config.proxyRoute !== false,
          target: resolved.target,
        },
        catalog: routing,
        pins: state.pins,
        overrides,
        sessionsTracked: Object.keys(sessionModels).length,
        history: (state.history ?? []).slice(-20).reverse(),
      }
    }

    const writeJson = (response, status, body) => {
      const payload = JSON.stringify(body)
      response.writeHead(status, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      })
      response.end(payload)
    }
    const readBody = (request) =>
      new Promise((resolve, reject) => {
        const chunks = []
        request.on('data', (c) => chunks.push(c))
        request.on('end', () => resolve(Buffer.concat(chunks)))
        request.on('error', reject)
      })

    register('/api/credit-router/status', async (request, response) => {
      try {
        writeJson(response, 200, await statusSnapshot())
      } catch (e) {
        writeJson(response, 500, { error: String(e?.message ?? e) })
      }
    })

    register('/api/credit-router/config', async (request, response) => {
      if (request.method !== 'POST') return writeJson(response, 405, { error: 'method not allowed' })
      try {
        const body = asRecord(JSON.parse((await readBody(request)).toString('utf8') || '{}'))
        const allowed = ['autoSwitch', 'switchIdleSessions', 'manualOverrideHours', 'graceHours', 'rotationHours', 'minGapRatio', 'staleSessionDays', 'enabledLines', 'freeFallback', 'fallbackLines', 'proxyRoute']
        for (const key of allowed) if (key in body) state.configOverrides[key] = body[key]
        syncProxyRoute()
        persistState()
        const result = await reconcile({ force: body.autoSwitch === true })
        writeJson(response, 200, { ok: true, result, status: await statusSnapshot() })
      } catch (e) {
        writeJson(response, 500, { error: String(e?.message ?? e) })
      }
    })

    register('/api/credit-router/burn-model', async (request, response) => {
      if (request.method !== 'POST') return writeJson(response, 405, { error: 'method not allowed' })
      try {
        const body = asRecord(JSON.parse((await readBody(request)).toString('utf8') || '{}'))
        const provider = String(body.provider ?? '')
        const model = String(body.model ?? '')
        if (!provider || !model) return writeJson(response, 400, { error: 'provider/model required' })
        state.configOverrides.burnModels = { ...asRecord(state.configOverrides.burnModels), [provider]: model }
        persistState()
        const result = await reconcile({ force: true })
        writeJson(response, 200, { ok: true, result, status: await statusSnapshot() })
      } catch (e) {
        writeJson(response, 500, { error: String(e?.message ?? e) })
      }
    })

    register('/api/credit-router/pin', async (request, response) => {
      if (request.method !== 'POST') return writeJson(response, 405, { error: 'method not allowed' })
      try {
        const body = asRecord(JSON.parse((await readBody(request)).toString('utf8') || '{}'))
        const provider = String(body.provider ?? '')
        const hours = Number(body.hours ?? 4)
        if (!provider) return writeJson(response, 400, { error: 'provider required' })
        if (body.clear) delete state.pins[provider]
        else state.pins[provider] = Date.now() + hours * HOUR
        persistState()
        const result = await reconcile({ force: true })
        writeJson(response, 200, { ok: true, result, status: await statusSnapshot() })
      } catch (e) {
        writeJson(response, 500, { error: String(e?.message ?? e) })
      }
    })

    register('/api/credit-router/switch-now', async (request, response) => {
      if (request.method !== 'POST') return writeJson(response, 405, { error: 'method not allowed' })
      try {
        const result = await reconcile({ force: true })
        writeJson(response, 200, { ok: true, result, status: await statusSnapshot() })
      } catch (e) {
        writeJson(response, 500, { error: String(e?.message ?? e) })
      }
    })
  })

  logger.info?.('[credit-router] 积分调度器已加载（只读收集 + 自动切换）')
}

/** 仅供自检脚本使用：暴露纯函数，不参与运行时。 */
export const __test = {
  collectLines,
  decide,
  pickBurnModel,
  pickGatewayModel,
  idMatches,
  readJsonSync,
  DEFAULTS,
  createProxyAdapter,
  isAuthError,
  lineDownProviders,
  workbuddyProbeDown,
}
