/**
 * lib/scheduler.mjs — 调度策略、配置消毒、模型挑选与 auto 代理适配器。
 */
import { asRecord } from './storage.mjs'
import { HOUR, computeLineMetrics, fmtHours } from './metrics.mjs'
import { gatewayFamily, idMatches, isAuthError, lineDownProviders } from './collectors.mjs'

export const PROXY_ROUTE = 'credit-router'
export const PROXY_MODEL = 'auto'

export const DEFAULTS = Object.freeze({
  autoSwitch: true,
  switchIdleSessions: true,
  manualOverrideHours: 4,
  graceHours: 1,
  rotationHours: 6,
  minGapRatio: 1.5,
  staleSessionDays: 7,
  burnModels: {},
  burnRates: {},
  enabledLines: ['workbuddy', 'codearts', 'officeace'],
  freeFallback: true,
  fallbackLines: ['dsh-model', 'our-free-model'],
  proxyRoute: true,
})

function clampNum(val, min, max) {
  const n = Number(val)
  if (!Number.isFinite(n)) return undefined
  return Math.max(min, Math.min(max, n))
}

function cleanStringList(raw, maxItems = 50) {
  if (!Array.isArray(raw)) return undefined
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const s = item.trim().slice(0, 120)
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
    if (out.length >= maxItems) break
  }
  return out
}

/**
 * 校验并消毒 POST /api/credit-router/config 传入的配置补丁，拒绝非法类型与越界数值。
 */
export function sanitizeConfigPatch(raw) {
  const body = asRecord(raw)
  const patch = {}
  for (const key of ['autoSwitch', 'switchIdleSessions', 'freeFallback', 'proxyRoute']) {
    if (key in body) {
      if (typeof body[key] !== 'boolean') return { error: `${key} 必须是布尔值` }
      patch[key] = body[key]
    }
  }
  const bounds = {
    manualOverrideHours: [0, 720],
    graceHours: [0, 168],
    rotationHours: [0, 168],
    minGapRatio: [1, 100],
    staleSessionDays: [1, 365],
  }
  for (const [key, [min, max]] of Object.entries(bounds)) {
    if (key in body) {
      const n = clampNum(body[key], min, max)
      if (n === undefined) return { error: `${key} 必须是有效数字（${min}–${max}）` }
      patch[key] = n
    }
  }
  for (const key of ['enabledLines', 'fallbackLines']) {
    if (key in body) {
      const list = cleanStringList(body[key])
      if (list === undefined) return { error: `${key} 必须是字符串数组` }
      patch[key] = list
    }
  }
  if ('burnRates' in body) {
    if (!body.burnRates || typeof body.burnRates !== 'object' || Array.isArray(body.burnRates)) {
      return { error: 'burnRates 必须是对象' }
    }
    const cleaned = {}
    for (const [k, v] of Object.entries(body.burnRates)) {
      const id = String(k || '').trim().slice(0, 120)
      if (!id) continue
      if (v === null || v === '') continue
      const n = Number(v)
      if (!Number.isFinite(n) || n < 0 || n > 1_000_000) return { error: `burnRates.${id} 必须为非负有限数字` }
      cleaned[id] = n
    }
    patch.burnRates = cleaned
  }
  return { patch }
}

const CHEAP = /flash|lite|mini|turbo|air|small|nano|hydrogen|swift|8b|14b|32b/i
const EXPENSIVE = /\bpro\b|max|large|ultra|premium|opus|thinking|reasoning|deepthink/i

export function pickBurnModel(models) {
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

export function pickGatewayModel(_provider, models, gateway) {
  if (!Array.isArray(models) || !models.length) return null
  let pool = models
  const verified = Array.isArray(gateway?.verified) ? gateway.verified : []
  if (verified.length) {
    const vs = pool.filter((m) => verified.some((k) => idMatches(m, k)))
    if (vs.length) pool = vs
  }
  const broken = Array.isArray(gateway?.broken) ? gateway.broken : []
  if (broken.length) {
    const filtered = pool.filter((m) => !broken.some((k) => idMatches(m, k)))
    if (filtered.length) pool = filtered
  }
  const available = Array.isArray(gateway?.available) ? gateway.available : []
  if (available.length) {
    const as = pool.filter((m) => available.some((k) => idMatches(m, k)))
    if (as.length) pool = as
  }
  return pickBurnModel(pool)
}

function isDownForLine(down, provider) {
  if (!down || !provider) return false
  return Boolean(down[provider])
}

/**
 * 决策函数：
 * 1. 手动固定优先（存在多条历史固定时按 pinnedAt 最新优先，兼容仅存时间戳的旧格式）；
 * 2. 有到期缺口/风险的积分线按 deficit ↓, atRisk ↓, pressure ↓ 排序；
 * 3. 前两名 deficit 接近（ratio < minGapRatio）且 second.deficit > 0 时按 rotationHours 轮换；
 * 4. 所有可用积分线按当前燃烧速度均无到期风险时保持当前线；
 * 5. 无可用积分线时按健康模型数降序兜底到免费网关。
 */
export function decide(lines, config, state, now = Date.now(), pool = null) {
  const cfg = config || DEFAULTS
  const enabled = Array.isArray(cfg.enabledLines) && cfg.enabledLines.length
    ? cfg.enabledLines
    : DEFAULTS.enabledLines
  const down = lineDownProviders(state, now, pool)
  for (const line of lines) computeLineMetrics(line, now, cfg, state)

  const switchable = lines
    .filter((l) => !l.displayOnly && l.providerAvailable !== false && l.pressure > 0 && enabled.includes(l.provider) && !isDownForLine(down, l.provider))
    .sort((a, b) => b.deficit - a.deficit || b.atRisk - a.atRisk || b.pressure - a.pressure)

  const fallbackList = Array.isArray(cfg.fallbackLines) && cfg.fallbackLines.length
    ? cfg.fallbackLines
    : DEFAULTS.fallbackLines
  const fallbackAllowed = (provider) =>
    fallbackList.includes(provider) || fallbackList.includes(gatewayFamily(provider))
  const fallbackHealth = (line) => {
    const g = asRecord(line.gateway)
    return (Array.isArray(g.verified) ? g.verified.length : 0) + (Array.isArray(g.available) ? g.available.length : 0)
  }
  const fallbacks = cfg.freeFallback === false
    ? []
    : lines
        .filter((l) => l.kind === 'gateway' && l.providerAvailable !== false && fallbackAllowed(l.provider) && !isDownForLine(down, l.provider))
        .sort((a, b) => fallbackHealth(b) - fallbackHealth(a))

  const candidates = [...switchable, ...fallbacks]
  const activePins = Object.entries(asRecord(state?.pins))
    .filter(([, until]) => Number(until) > now)
    .map(([provider, until]) => ({ provider, until: Number(until) }))
    .sort((a, b) => b.until - a.until)
  const pinEntry = activePins.find((p) => candidates.some((l) => l.provider === p.provider))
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
      const target = fallbacks[0]
      const healthy = fallbackHealth(target)
      return {
        target,
        reason: healthy > 0
          ? `积分线均不紧急/耗尽，兜底到免费网关（${target.title}，${healthy} 个可用模型）`
          : `积分线均不紧急/耗尽，兜底到免费网关（${target.title}）`,
        ranked: [],
        fallback: true,
        down,
      }
    }
    return { target: null, reason: '没有会到期的线', ranked: [], down }
  }

  const riskLines = switchable.filter((l) => l.deficit > 0 || l.atRisk > 0)
  let target
  let reason
  if (riskLines.length) {
    target = riskLines[0]
    const burnText =
      target.burnRateSource === 'measured' ? `实测燃烧 ${target.burnRate} 分/时`
      : target.burnRateSource === 'config' ? `配置燃烧 ${target.burnRate} 分/时`
      : '燃烧速率未测得'
    reason = `到期缺口最高：${target.deficit} 分/时（压力 ${target.pressure} 分/时，${burnText}，仍可能作废 ${target.atRisk} 分）`
    const rotHours = Number(cfg.rotationHours)
    const minGap = Number(cfg.minGapRatio) || DEFAULTS.minGapRatio
    if (riskLines.length > 1 && rotHours > 0 && riskLines[1].deficit > 0) {
      const [top, second] = riskLines
      const ratio = top.deficit / second.deficit
      if (ratio < minGap) {
        const slot = Math.floor(now / (rotHours * HOUR)) % 2
        target = slot === 0 ? top : second
        reason = `到期缺口接近（${ratio.toFixed(2)}×），每 ${rotHours}h 轮换，当前第 ${slot + 1} 名`
      }
    }
  } else {
    const currentKey = String(asRecord(state).lastTarget ?? '')
    const current = switchable.find((l) => l.key === currentKey || l.provider === currentKey || `${l.provider}-global` === currentKey)
    target = current ?? switchable[0]
    reason = current
      ? `按当前燃烧速率各线均无到期风险，保持当前线（${target.title}）`
      : `按当前燃烧速率各线均无到期风险，选压力最高的 ${target.title}（${target.pressure} 分/时）`
  }
  return { target, reason, ranked: switchable, down }
}

/**
 * auto 代理适配器：
 * - 单次调用绑定目标线，满足 dsh-llm prepare/dispatch 一代契约；
 * - 未产出 chunk 前遇 401/403 等认证错误，自动冷却该线并沿候选链 failover（使用 attempted 去重，绝不死循环）。
 */
export function createProxyAdapter({ getConfig, resolveTarget, llm, markDown, maxFailoverAttempts = 4 }) {
  const describeTarget = (target) =>
    target
      ? `跟随积分调度器 · 当前目标：${target.provider}/${target.model}`
      : '积分调度器当前没有可路由的目标线'

  async function* proxyStream(options, initialTarget) {
    let current = initialTarget
    const attempted = new Set()
    for (let attempt = 0; attempt < maxFailoverAttempts; attempt++) {
      attempted.add(current.provider)
      let emitted = false
      try {
        for await (const chunk of llm.stream({ ...options, provider: current.provider, model: current.model })) {
          emitted = true
          yield chunk
        }
        return
      } catch (err) {
        if (!isAuthError(err)) throw err
        if (typeof markDown === 'function') markDown(current.provider)
        const next = !emitted ? resolveTarget(attempted) : null
        if (!next || attempted.has(next.provider) || next.provider === PROXY_ROUTE) {
          throw new Error(
            `积分路由：线 ${current.provider} 认证失败（${String(err?.message ?? err).slice(0, 200)}）。` +
              '该线已进入 6 小时冷却，调度器将绕开它',
          )
        }
        current = next
      }
    }
    throw new Error(`积分路由：已尝试 ${maxFailoverAttempts} 条线路均因认证失败中止`)
  }

  return {
    providerInfo(provider) {
      return { id: provider, name: 'Credit Router · 积分调度' }
    },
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
      const target = resolveTarget()
      if (!target) throw new Error('积分调度器当前没有可路由的目标线')
      yield* proxyStream(options, target)
    },
  }
}
