/**
 * lib/collectors.mjs — 只读收集各模型线积分/到期/健康信息及 CodeArts 实时积分拉取。
 * 支持注入 dshHome 与 knownProviders，消除模块级隐藏状态，便于多实例与纯隔离测试。
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import { asRecord, readJsonSync, writeJsonAtomicSync } from './storage.mjs'
import { HOUR, computeLineMetrics, fmtHours, parseExpiryMs } from './metrics.mjs'

export const CODEARTS_LIVE_TTL_MS = 4 * 60_000
const CODEARTS_SNAPSHOT_URL = '/snap-manager/v1/statistics/plugin'

export const DEFAULT_DSH_HOME = join(os.homedir(), '.dsh')

const AUTH_ERROR_RE =
  /\b(401|403|AUTH)\b|invalid_api_key|authorization required|unauthorized|forbidden|authentication|api[ _-]?key|密钥无效|令牌失效|invalid.{0,16}token|token.{0,16}(invalid|expired)/i

export function isAuthError(err) {
  return AUTH_ERROR_RE.test(String(err?.message ?? err ?? ''))
}

export function idMatches(route, key) {
  return route === key || route.endsWith(`/${key}`)
}

export function gatewayFamily(provider) {
  if (typeof provider !== 'string') return null
  if (provider === 'dsh-model' || provider.startsWith('dsh-model-')) return 'dsh-model'
  if (provider === 'our-free-model' || provider === 'our-free-model-region') return 'our-free-model'
  return null
}

function firstNonEmpty(...values) {
  for (const value of values) if (typeof value === 'string' && value.trim() !== '') return value.trim()
  return ''
}

function nonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function creditCategory(metric) {
  if (!metric) return undefined
  const total = nonNegative(metric.package_credit_amount)
  const used = nonNegative(metric.package_credit_used)
  const remain = nonNegative(metric.package_credit_remain)
  if (total === undefined && used === undefined && remain === undefined) return undefined
  return {
    total: total ?? 0,
    used: used ?? 0,
    remain: remain ?? 0,
    expiring: nonNegative(metric.package_credit_expiring_amount) ?? 0,
  }
}

export function parseCodeartsCredits(raw) {
  const body = asRecord(raw)
  if (!Array.isArray(body.metrics)) return null
  const metric = (name) => body.metrics.find((m) => asRecord(m).name === name)
  const total = creditCategory(metric('usageTotalPackageCredit'))
  if (!total) return null
  const pkg = asRecord(body.package)
  const rawStatus = firstNonEmpty(pkg.status)
  return {
    planName: firstNonEmpty(pkg.package_name_cn, pkg.package_name_en),
    planStatus: rawStatus === 'normal' ? 'active' : rawStatus === 'closed' ? 'expired' : rawStatus === 'freeze' ? 'frozen' : 'unknown',
    total,
    ...(() => { const bonus = creditCategory(metric('usageBonusPackageCredit')); return bonus ? { bonus } : {} })(),
    ...(() => { const basic = creditCategory(metric('usageBasicPackageCredit')); return basic ? { basic } : {} })(),
    ...(() => { const onDemand = creditCategory(metric('usageOnDemandPackageCredit')); return onDemand ? { onDemand } : {} })(),
    ...(firstNonEmpty(body.start_date) ? { periodStart: firstNonEmpty(body.start_date) } : {}),
    ...(firstNonEmpty(body.end_date) ? { periodEnd: firstNonEmpty(body.end_date) } : {}),
    fetchedAt: Date.now(),
  }
}

function latestProbe(probes, id) {
  const rec = probes[id]
  if (Array.isArray(rec)) {
    return rec.slice().sort((a, b) => (Number(b?.atMs) || 0) - (Number(a?.atMs) || 0))[0]
  }
  return rec
}

export function workbuddyProbeDown(now, pool) {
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

export function lineDownProviders(state, now = Date.now(), pool = null) {
  const down = {}
  for (const [provider, until] of Object.entries(asRecord(asRecord(state).downUntil))) {
    const u = Number(until)
    if (u > now) down[provider] = `认证失败冷却中，剩 ${fmtHours(u - now)}`
  }
  if (pool && workbuddyProbeDown(now, pool) && !down.workbuddy) {
    down.workbuddy = '池内账号 24h 内探针失败（401）'
  }
  return down
}

export function isProviderDown(down, provider) {
  if (!down || !provider) return false
  return Boolean(down[provider])
}

function isKnown(knownProviders, provider) {
  if (!knownProviders) return true
  return knownProviders.has(provider) || knownProviders.has(`${provider}-global`)
}

export function watchTargetsFor(dshHome = DEFAULT_DSH_HOME) {
  return [
    join(dshHome, '.workbuddy-pool.cn.json'),
    join(dshHome, '.huawei-connect'),
    join(dshHome, '.trae-auth.cn.json'),
    join(dshHome, 'agy-accounts'),
    join(dshHome, '.codearts-autoclaim.json'),
    join(dshHome, 'dsh-model'),
    join(dshHome, 'our-free-model'),
  ]
}

export function createCodeartsLiveClient({ dshHome = DEFAULT_DSH_HOME, fetchUpstream } = {}) {
  const accountsPath = join(dshHome, '.codearts-accounts.json')
  const livePath = join(dshHome, '.credit-router-codearts.json')
  const saved = readJsonSync(livePath)
  let live = saved && Number.isFinite(saved.cachedAt) && saved.credits ? saved : null
  let upstream = undefined
  let lastError = null
  let inflight = null

  function findUpstreamFile() {
    let profiles = []
    try { profiles = readdirSync(join(dshHome, 'profiles')) } catch { return null }
    for (const profile of profiles) {
      const libDir = join(dshHome, 'profiles', profile, 'node_modules', 'dsh-codearts', 'lib')
      let files = []
      try { files = readdirSync(libDir) } catch { continue }
      const hit = files.find((f) => /^upstream-.*\.mjs$/.test(f))
      if (hit) return join(libDir, hit)
    }
    return null
  }

  async function loadUpstream() {
    if (fetchUpstream) return fetchUpstream()
    if (upstream !== undefined) return upstream
    const file = findUpstreamFile()
    if (!file) { upstream = null; return null }
    try {
      const mod = await import(pathToFileURL(file).href)
      upstream = typeof mod?.L === 'function' && typeof mod?.n === 'string'
        ? { signedGet: mod.L, snapHost: mod.n }
        : null
    } catch {
      upstream = null
    }
    return upstream
  }

  function storedCredentials(now = Date.now()) {
    const doc = asRecord(readJsonSync(accountsPath))
    const accounts = asRecord(doc.accounts)
    const order = Array.isArray(doc.order) ? doc.order : Object.keys(accounts)
    const out = []
    for (const id of order) {
      const acct = asRecord(accounts[id])
      if (acct.stale === true || !acct.token || !acct.accessKeyId || !acct.secretAccessKey) continue
      const expiresAt = Date.parse(acct.expiration ?? '')
      if (Number.isFinite(expiresAt) && expiresAt <= now) continue
      out.push({
        token: acct.token,
        accessKeyId: acct.accessKeyId,
        secretAccessKey: acct.secretAccessKey,
        securityToken: acct.token,
      })
    }
    return out
  }

  async function refresh({ force = false, now = Date.now() } = {}) {
    if (!force && live && now - live.cachedAt < CODEARTS_LIVE_TTL_MS) return live
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const up = await loadUpstream()
        if (!up) { lastError = '未找到 dsh-codearts'; return live }
        const creds = storedCredentials(now)
        if (!creds.length) { lastError = '没有可用的 CodeArts 凭证'; return live }
        let err = '拉取失败'
        for (const credential of creds) {
          try {
            const result = await up.signedGet(`${up.snapHost}${CODEARTS_SNAPSHOT_URL}`, credential, undefined, AbortSignal.timeout(8000))
            if (!result?.ok) { err = `HTTP ${result?.status ?? 0}`; continue }
            let body
            try { body = JSON.parse(result.text) } catch { err = '响应不是 JSON'; continue }
            const credits = parseCodeartsCredits(body)
            if (!credits) { err = '响应缺少积分数据'; continue }
            live = { cachedAt: Date.now(), credits }
            lastError = null
            writeJsonAtomicSync(livePath, live)
            return live
          } catch (error) {
            err = error instanceof Error ? error.message : String(error)
          }
        }
        lastError = err
        return live
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        return live
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  return {
    getCurrent: () => live,
    getError: () => lastError,
    refresh,
    setLive: (next) => { live = next },
  }
}

function collectWorkbuddy(now, dshHome, knownProviders) {
  const data = readJsonSync(join(dshHome, '.workbuddy-pool.cn.json'))
  if (!asRecord(data).credits) return null
  let total = 0
  let updatedAt = 0
  let expiredCount = 0
  const buckets = []
  for (const entry of Object.values(data.credits)) {
    updatedAt = Math.max(updatedAt, Number(entry?.atMs) || 0)
    for (const pkg of Array.isArray(entry?.credits?.packages) ? entry.credits.packages : []) {
      const remain = Number(pkg?.remain) || 0
      if (remain <= 0) continue
      const exp = Number(pkg?.expiresAtMs) || 0
      // 已过期积分包不再计入可用余额与到期压力
      if (exp > 0 && exp <= now) {
        expiredCount++
        continue
      }
      total += remain
      if (exp > 0) buckets.push({ amount: remain, expiresAt: exp })
    }
  }
  buckets.sort((a, b) => a.expiresAt - b.expiresAt)
  const next = buckets[0]
  const available = isKnown(knownProviders, 'workbuddy')
  const stale = available && now - updatedAt > 24 * HOUR
  return {
    key: 'workbuddy',
    provider: 'workbuddy',
    title: 'WorkBuddy',
    kind: 'expiring',
    credits: Number(total.toFixed(2)),
    unit: '分',
    buckets,
    updatedAt,
    providerAvailable: available,
    stale,
    detail: available
      ? `${buckets.length} 个有效裂变包` +
        (expiredCount ? `（已过滤 ${expiredCount} 个过期包）` : '') +
        (next ? `，最近一个 ${fmtHours(next.expiresAt - now)}后作废` : '')
      : '插件未启用（无 workbuddy 路由）',
  }
}

function collectCodearts(now, dshHome, knownProviders, codeartsLive) {
  const legacy = readJsonSync(join(dshHome, '.huawei-connect', 'codearts-credits-cache.json'))
  const legacyAt = Date.parse(asRecord(legacy).cachedAt ?? '') || Date.parse(asRecord(asRecord(legacy).credits).fetchedAt ?? '') || 0
  const live = codeartsLive && codeartsLive.cachedAt >= legacyAt ? codeartsLive : null
  const data = live ?? legacy
  const dataAt = live ? live.cachedAt : legacyAt
  const credits = asRecord(data).credits
  if (!credits || !asRecord(credits.total)) return null
  const remain = Number(credits.total.remain) || 0
  const expiring = Number(credits.total.expiring) || 0
  const periodEnd = parseExpiryMs(credits.periodEnd)
  const periodExpired = Number.isFinite(periodEnd) && periodEnd <= now
  const buckets = []
  if (expiring > 0 && Number.isFinite(periodEnd) && !periodExpired) {
    buckets.push({ amount: Math.min(expiring, remain > 0 ? remain : expiring), expiresAt: periodEnd })
  }
  const nonExpiring = Math.max(0, remain - (periodExpired ? 0 : expiring))
  if (nonExpiring > 0 && !periodExpired) buckets.push({ amount: nonExpiring, expiresAt: null })
  const claim = readJsonSync(join(dshHome, '.codearts-autoclaim.json'))
  const claimInfo = claim?.last?.claimed ? `，今日已领 ${claim.last.amount}` : ''
  const updatedAt = dataAt || parseExpiryMs(credits.fetchedAt) || 0
  const available = isKnown(knownProviders, 'codearts')
  return {
    key: 'codearts',
    provider: 'codearts',
    title: 'CodeArts',
    kind: 'expiring',
    credits: Number((periodExpired ? 0 : remain).toFixed(2)),
    unit: '分',
    buckets,
    updatedAt,
    providerAvailable: available,
    stale: available && now - updatedAt > 24 * HOUR,
    detail: available
      ? `${credits.planName ?? ''}` +
        (periodExpired ? ' · 周期已过期' : Number.isFinite(periodEnd) ? ` · ${new Date(periodEnd).toLocaleDateString('zh-CN')} 到期 ${Math.round(expiring)} 分` : '') +
        claimInfo
      : '插件未启用（无 codearts 路由）',
  }
}

function collectOfficeace(now, dshHome, knownProviders) {
  const data = readJsonSync(join(dshHome, '.huawei-connect', 'officeace-credits-cache.json'))
  const credits = asRecord(data).credits
  if (!credits) return null
  const rawRemain = Number(credits.remain ?? credits.total) || 0
  const expiresAt = parseExpiryMs(credits.expiresAt)
  const expired = Number.isFinite(expiresAt) && expiresAt <= now
  const remain = expired ? 0 : rawRemain
  const buckets = []
  if (remain > 0) buckets.push({ amount: remain, expiresAt: Number.isFinite(expiresAt) ? expiresAt : null })
  const updatedAt = Date.parse(data.cachedAt ?? '') || parseExpiryMs(credits.fetchedAt) || 0
  const available = isKnown(knownProviders, 'officeace')
  return {
    key: 'officeace',
    provider: 'officeace',
    title: 'OfficeAce',
    kind: 'expiring',
    credits: Number(remain.toFixed(2)),
    unit: '分',
    buckets,
    updatedAt,
    providerAvailable: available,
    stale: available && now - updatedAt > 24 * HOUR,
    detail: available
      ? (credits.planName ? `${credits.planName} · ` : '') +
        (expired ? '已过期' : remain <= 0 ? '已耗尽' : Number.isFinite(expiresAt) ? `${new Date(expiresAt).toLocaleDateString('zh-CN')} 到期` : '')
      : '插件未启用（无 officeace 路由）',
  }
}

function collectTrae(now, dshHome) {
  const data = readJsonSync(join(dshHome, '.trae-auth.cn.json'))
  const creds = Array.isArray(data?.credentials) ? data.credentials : []
  if (!creds.length) return null
  const items = creds.map((c) => ({
    name: c.accountName || c.userId || '?',
    expiresAt: Number(c.expiresAtMs) || 0,
    dead: (Number(c.expiresAtMs) || 0) < now,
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

function collectAgy(now, dshHome, knownProviders) {
  const data = readJsonSync(join(dshHome, 'agy-accounts', 'pool.json'))
  const accounts = Array.isArray(data?.accounts) ? data.accounts : []
  if (!accounts.length) return null
  const enabled = accounts.filter((a) => a.enabled !== false)
  let frac = null
  let oldest = 0
  for (const a of enabled) {
    for (const q of Object.values(asRecord(a.quotas))) {
      if (typeof q?.remainingFraction === 'number') {
        frac = frac === null ? q.remainingFraction : Math.min(frac, q.remainingFraction)
        oldest = Math.max(oldest, Number(q.updatedAt) || 0)
      }
    }
  }
  const available = isKnown(knownProviders, 'agy')
  return {
    key: 'agy',
    provider: 'agy',
    title: 'AGY',
    kind: 'rolling',
    credits: null,
    unit: '',
    buckets: [],
    displayOnly: true,
    providerAvailable: available,
    stale: available && now - oldest > 24 * HOUR,
    updatedAt: oldest,
    detail: available
      ? `${enabled.length} 个账号 · 最低剩余 ${frac === null ? '?' : (frac * 100).toFixed(1)}%（滚动重置，不作废）`
      : '插件未启用（无 agy 路由）',
  }
}

function collectDshModelLines(now, catalog, dshHome, knownProviders) {
  const providers = (catalog?.providers ?? []).filter((p) => gatewayFamily(p) === 'dsh-model')
  if (!providers.length) return []
  const health = readJsonSync(join(dshHome, 'dsh-model', 'model-health.json'))
  const verifiedAll = Object.keys(asRecord(asRecord(health).verified))
  const brokenAll = Object.keys(asRecord(asRecord(health).broken))
  const lines = []
  for (const provider of providers) {
    const models = catalog.modelsByProvider?.[provider] ?? []
    if (!models.length) continue
    const verified = verifiedAll.filter((k) => models.some((m) => idMatches(m, k)))
    const broken = brokenAll.filter((k) => models.some((m) => idMatches(m, k)))
    lines.push({
      key: provider,
      provider,
      title: catalog.providerLabels?.[provider] || 'dsh-model 免费池',
      kind: 'gateway',
      credits: 0,
      unit: '免费',
      buckets: [],
      gateway: { verified, broken },
      providerAvailable: isKnown(knownProviders, provider),
      updatedAt: now,
      stale: false,
      detail:
        `dsh-model · ${verified.length}/${models.length} 个已验证` +
        (broken.length ? ` · ${broken.length} 个已知损坏` : ''),
    })
  }
  return lines
}

function ofmVerdict(results, manual, id) {
  const probeRow = asRecord(results[id])
  const manualRow = asRecord(manual[id])
  const probe = probeRow.stale === true ? null : probeRow
  const manualEntry = manualRow.stale === true ? null : manualRow
  const probeAt = Number(probe?.startedAt ?? probe?.at) || 0
  const manualAt = Number(manualEntry?.at) || 0
  const measured = manualEntry && (!probe || manualAt >= probeAt) ? manualEntry : probe
  return typeof measured?.state === 'string' ? measured.state : 'unknown'
}

function collectOfmLines(now, catalog, dshHome, knownProviders) {
  const providers = (catalog?.providers ?? []).filter((p) => gatewayFamily(p) === 'our-free-model')
  if (!providers.length) return []
  const avail = readJsonSync(join(dshHome, 'our-free-model', 'availability.json'))
  const results = asRecord(asRecord(avail).results)
  const manual = asRecord(asRecord(avail).manualResults)
  const lines = []
  for (const provider of providers) {
    const models = catalog.modelsByProvider?.[provider] ?? []
    if (!models.length) continue
    const states = new Map(models.map((id) => [id, ofmVerdict(results, manual, id)]))
    const available = models.filter((id) => states.get(id) === 'available')
    const regionBlocked = models.filter((id) => states.get(id) === 'region-blocked')
    const unsettled = models.length - available.length - regionBlocked.length
    const isRegion = provider === 'our-free-model-region'
    lines.push({
      key: provider,
      provider,
      title: catalog.providerLabels?.[provider] || (isRegion ? 'Our Free Model · region-limited' : 'Our Free Model'),
      kind: 'gateway',
      credits: 0,
      unit: '免费',
      buckets: [],
      gateway: { available, regionBlocked },
      providerAvailable: isKnown(knownProviders, provider),
      updatedAt: now,
      stale: false,
      detail: isRegion
        ? `本地免费网关 · 区域受限 ${regionBlocked.length || models.length}/${models.length} 个模型`
        : `本地免费网关 · ${available.length}/${models.length} 个可用` + (unsettled ? ` · ${unsettled} 个未确认` : ''),
    })
  }
  return lines
}

export function collectLinesFrom(now = Date.now(), catalog = null, opts = {}) {
  const dshHome = opts.dshHome || DEFAULT_DSH_HOME
  const knownProviders = opts.knownProviders ?? null
  const codeartsLive = opts.codeartsLive ?? null
  const lines = [
    collectWorkbuddy(now, dshHome, knownProviders),
    collectCodearts(now, dshHome, knownProviders, codeartsLive),
    collectOfficeace(now, dshHome, knownProviders),
    collectTrae(now, dshHome),
    collectAgy(now, dshHome, knownProviders),
    ...collectDshModelLines(now, catalog, dshHome, knownProviders),
    ...collectOfmLines(now, catalog, dshHome, knownProviders),
  ].filter(Boolean)
  for (const line of lines) computeLineMetrics(line, now)
  return lines
}
