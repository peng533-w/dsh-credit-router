/**
 * lib/metrics.mjs — 到期压力、实测燃烧速率与风险缺口纯数学计算。
 */
import { asRecord } from './storage.mjs'

export const HOUR = 3600_000
export const BURN_SAMPLE_WINDOW_MS = 24 * HOUR
export const BURN_SAMPLE_MIN_INTERVAL_MS = 30_000
export const BURN_SAMPLE_MAX_GAP_MS = 6 * HOUR
export const BURN_MIN_OBSERVED_MS = 60_000

/**
 * 解析日期/时间戳：
 * - 纯日期 `YYYY-MM-DD` 视为东八区当天结束 `23:59:59+08:00`；
 * - 已含时间的 ISO 字符串或数值时间戳按原值解析；
 * - 无法解析返回 NaN。
 */
export function parseExpiryMs(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : NaN
  if (typeof raw !== 'string') return NaN
  const s = raw.trim()
  if (!s) return NaN
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(`${s}T23:59:59+08:00`)
  const parsed = Date.parse(s)
  return Number.isFinite(parsed) ? parsed : NaN
}

export function fmtHours(ms) {
  const safe = Math.max(0, Number(ms) || 0)
  const h = safe / HOUR
  if (h < 1) return `${Math.max(1, Math.round(safe / 60_000))} 分钟`
  if (h < 48) return `${h.toFixed(1)} 小时`
  return `${(h / 24).toFixed(1)} 天`
}

export function measuredBurnRate(key, state, now = Date.now()) {
  const list = asRecord(asRecord(state).burnSamples)[key]
  if (!Array.isArray(list) || list.length < 2) return 0
  const recent = list
    .filter((s) => s && Number.isFinite(Number(s.t)) && Number.isFinite(Number(s.c)) && now - Number(s.t) <= BURN_SAMPLE_WINDOW_MS)
    .map((s) => ({ t: Number(s.t), c: Number(s.c), a: !!s.a }))
    .sort((a, b) => a.t - b.t)

  let used = 0
  let observedMs = 0
  for (let i = 1; i < recent.length; i++) {
    const prev = recent[i - 1]
    const cur = recent[i]
    if (!prev.a || !cur.a) continue
    const dt = cur.t - prev.t
    if (dt <= 0 || dt > BURN_SAMPLE_MAX_GAP_MS) continue
    const drop = prev.c - cur.c
    if (drop < -0.01) continue // 充值或重置，跳过该区间
    if (drop > 0) used += drop
    observedMs += dt
  }
  if (observedMs < BURN_MIN_OBSERVED_MS || used <= 0) return 0
  return used / (observedMs / HOUR)
}

export function burnRateFor(line, now, config, state) {
  const overrides = asRecord(asRecord(config).burnRates)
  const raw = overrides[line.key] !== undefined ? overrides[line.key] : overrides[line.provider]
  if (raw !== undefined && raw !== null && raw !== '') {
    const num = Number(raw)
    if (Number.isFinite(num) && num >= 0) return { value: num, source: 'config' }
  }
  if (state) {
    const measured = measuredBurnRate(line.key, state, now)
    if (measured > 0) return { value: measured, source: 'measured' }
  }
  return { value: 0, source: 'none' }
}

/**
 * 计算分层到期压力 P、实际燃烧速率 B、到期风险 atRisk 与速度缺口 deficit。
 * 已过期的到期桶（expiresAt <= now）直接剔除，不再误算为高紧迫度。
 */
export function computeLineMetrics(line, now = Date.now(), config = null, state = null) {
  if (!line) return line
  const buckets = Array.isArray(line.buckets) ? line.buckets : []
  const expiring = buckets
    .filter((b) => b && b.expiresAt && Number(b.amount) > 0)
    .map((b) => ({
      amount: Number(b.amount),
      expiresAt: Number(b.expiresAt),
    }))
    .filter((b) => Number.isFinite(b.expiresAt) && b.expiresAt > now && Number.isFinite(b.amount) && b.amount > 0)
    .map((b) => ({
      amount: b.amount,
      expiresAt: b.expiresAt,
      hours: Math.max((b.expiresAt - now) / HOUR, 0.5),
    }))
    .sort((a, b) => a.expiresAt - b.expiresAt)

  let urgency = 0
  let pressure = 0
  let pressureAt = null
  let cumulative = 0
  for (const b of expiring) {
    urgency += b.amount / b.hours
    cumulative += b.amount
    const p = cumulative / b.hours
    if (p > pressure) {
      pressure = p
      pressureAt = b.expiresAt
    }
  }

  let burnRate = 0
  let burnRateSource = 'none'
  if (line.kind === 'expiring') {
    const rate = burnRateFor(line, now, config, state)
    burnRate = rate.value
    burnRateSource = rate.source
  }

  let atRisk = 0
  let atRiskAt = null
  cumulative = 0
  for (const b of expiring) {
    cumulative += b.amount
    const risk = Math.max(cumulative - burnRate * b.hours, 0)
    if (risk > atRisk) {
      atRisk = risk
      atRiskAt = b.expiresAt
    }
  }

  line.urgency = Number(urgency.toFixed(2))
  line.pressure = Number(pressure.toFixed(2))
  line.pressureAt = pressureAt
  line.burnRate = Number(burnRate.toFixed(2))
  line.burnRateSource = burnRateSource
  line.deficit = Number(Math.max(pressure - burnRate, 0).toFixed(2))
  line.atRisk = Number(atRisk.toFixed(2))
  line.atRiskAt = atRiskAt
  return line
}

function sameLineId(active, line) {
  if (!active || !line) return false
  if (active === line.key || active === line.provider) return true
  const baseActive = active.replace(/-global$/, '')
  // 仅当目标不带 -global 区域或与线路同名时对齐，避免将 cn/global 误混为同一条线
  if (active === `${line.provider}-global`) return true
  return baseActive === active && baseActive === line.provider
}

/**
 * 记录每条到期线的积分样本；仅当该线是当前调度目标时标为活跃。
 */
export function recordBurnSamples(now, lines, state) {
  if (!state) return false
  const samples = { ...asRecord(state.burnSamples) }
  const active = String(asRecord(state).lastTarget ?? '')
  let dirty = false

  for (const line of Array.isArray(lines) ? lines : []) {
    if (!line || line.kind !== 'expiring' || line.displayOnly) continue
    if (typeof line.credits !== 'number' || !Number.isFinite(line.credits)) continue
    const key = line.key
    const isActive = sameLineId(active, line)
    const list = (Array.isArray(samples[key]) ? samples[key] : [])
      .filter((s) => s && Number.isFinite(Number(s.t)) && Number.isFinite(Number(s.c)) && now - Number(s.t) <= BURN_SAMPLE_WINDOW_MS)
      .map((s) => ({ t: Number(s.t), c: Number(s.c), a: s.a ? 1 : 0 }))
    const last = list[list.length - 1]
    const credit = Number(line.credits.toFixed(2))
    if (last && now - last.t < BURN_SAMPLE_MIN_INTERVAL_MS) {
      if (last.a !== (isActive ? 1 : 0) || Math.abs(last.c - credit) >= 0.01) {
        last.a = isActive ? 1 : 0
        last.c = credit
        last.t = now
        dirty = true
      }
      samples[key] = list
      continue
    }
    list.push({ t: now, c: credit, a: isActive ? 1 : 0 })
    samples[key] = list.slice(-400)
    dirty = true
  }

  if (dirty) state.burnSamples = samples
  return dirty
}
