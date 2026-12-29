/**
 * dsh-credit-router：积分调度器（宿主入口）。
 *
 * 架构拆分：
 * - lib/storage.mjs    — 原子 JSON 读写、串行防抖状态持久化与过期清理
 * - lib/metrics.mjs    — 分层到期压力、实测燃烧速率、到期风险与缺口计算
 * - lib/collectors.mjs — 只读收集各渠道积分/健康/探针与 CodeArts 实时积分
 * - lib/scheduler.mjs  — 配置校验、调度决策、模型挑选与 auto 代理适配器
 * - lib/index.mjs      — 宿主依赖注入、监听/定时生命周期与 HTTP API
 *
 * @module dsh-credit-router
 */
import { watch } from 'node:fs'
import { join } from 'node:path'
import {
  asRecord,
  createDefaultState,
  createStatePersister,
  pruneStateData,
  readJsonSync,
} from './storage.mjs'
import {
  BURN_SAMPLE_WINDOW_MS,
  HOUR,
  computeLineMetrics,
  measuredBurnRate,
  recordBurnSamples,
} from './metrics.mjs'
import {
  DEFAULT_DSH_HOME,
  collectLinesFrom,
  createCodeartsLiveClient,
  gatewayFamily,
  idMatches,
  isAuthError,
  lineDownProviders,
  parseCodeartsCredits,
  watchTargetsFor,
  workbuddyProbeDown,
} from './collectors.mjs'
import {
  DEFAULTS,
  PROXY_MODEL,
  PROXY_ROUTE,
  createProxyAdapter,
  decide,
  pickBurnModel,
  pickGatewayModel,
  sanitizeConfigPatch,
} from './scheduler.mjs'

export const inject = ['llm']
export const name = 'dsh-credit-router'
export { PROXY_ROUTE, PROXY_MODEL }

const MAX_BODY_BYTES = 64 * 1024
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,119}$/i

// 模块级测试钩子（仅供 smoke/unit 测试直接调用纯函数；运行时实例使用隔离局部状态）
let testKnownProviders = null
const defaultCodeartsClient = createCodeartsLiveClient({ dshHome: DEFAULT_DSH_HOME })

function collectLines(now = Date.now(), catalog = null) {
  return collectLinesFrom(now, catalog, {
    dshHome: DEFAULT_DSH_HOME,
    knownProviders: testKnownProviders,
    codeartsLive: defaultCodeartsClient.getCurrent(),
  })
}

export function apply(ctx, rawConfig) {
  const logger = ctx.logger ?? console
  const opts = asRecord(typeof rawConfig === 'function' ? rawConfig() : rawConfig)
  const dshHome = typeof opts.dshHome === 'string' && opts.dshHome.trim() ? opts.dshHome.trim() : DEFAULT_DSH_HOME
  const statePath = typeof opts.statePath === 'string' && opts.statePath.trim() ? opts.statePath.trim() : join(dshHome, '.credit-router.json')
  const state = createDefaultState(readJsonSync(statePath))
  const persister = createStatePersister(statePath, () => state, { logger })
  const codeartsClient = createCodeartsLiveClient({ dshHome })
  let knownProviders = null

  function currentConfig() {
    const cfg = asRecord(typeof rawConfig === 'function' ? rawConfig() : rawConfig)
    const ov = asRecord(state.configOverrides)
    const merged = { ...DEFAULTS, ...cfg, ...ov }
    merged.burnModels = { ...asRecord(cfg.burnModels), ...asRecord(ov.burnModels) }
    merged.burnRates = { ...asRecord(cfg.burnRates), ...asRecord(ov.burnRates) }
    return merged
  }

  // 保留精确 provider 键（防止 workbuddy-global 认证失败误伤 workbuddy 国内站）
  function markLineDown(provider) {
    const key = String(provider ?? '').trim()
    if (!key) return
    state.downUntil = { ...asRecord(state.downUntil), [key]: Date.now() + 6 * HOUR }
    persister.schedule()
    logger.warn?.(`[credit-router] 线 ${key} 认证失败，冷却 6 小时`)
  }

  ctx.effect(() => () => persister.dispose())

  // 宿主 DSH 0.4.x 不注册 Cordis timer 服务：使用原生定时器并在卸载时统一清理
  let disposed = false
  const activeTimeouts = new Set()
  const activeIntervals = new Set()
  const scheduleTimeout = (fn, ms) => {
    if (disposed) return () => {}
    const id = setTimeout(() => {
      activeTimeouts.delete(id)
      if (!disposed) fn()
    }, ms)
    id.unref?.()
    activeTimeouts.add(id)
    return () => {
      clearTimeout(id)
      activeTimeouts.delete(id)
    }
  }
  const scheduleInterval = (fn, ms) => {
    if (disposed) return () => {}
    const id = setInterval(() => {
      if (!disposed) fn()
    }, ms)
    id.unref?.()
    activeIntervals.add(id)
    return () => {
      clearInterval(id)
      activeIntervals.delete(id)
    }
  }
  ctx.effect(() => () => {
    disposed = true
    for (const id of activeTimeouts) clearTimeout(id)
    activeTimeouts.clear()
    for (const id of activeIntervals) clearInterval(id)
    activeIntervals.clear()
  })

  // ---- 运行时服务（可选注入，缺了也能展示） ----
  let actions = null
  let routing = { providers: [], providerLabels: {}, modelsByProvider: {}, default: null }

  async function refreshCatalog() {
    if (!actions) return
    try {
      const catalog = await actions.modelController.catalog()
      const providers = []
      const providerLabels = {}
      const modelsByProvider = {}
      for (const group of catalog?.groups ?? []) {
        const provider = group?.provider ?? group?.id ?? group?.name
        const models = (group?.models ?? group?.modelInfos ?? [])
          .map((m) => (typeof m === 'string' ? m : m?.id ?? m?.model ?? m?.name))
          .filter((m) => typeof m === 'string' && m)
        if (provider && models.length) {
          modelsByProvider[provider] = models
          providers.push(provider)
          if (typeof group?.name === 'string' && group.name.trim()) providerLabels[provider] = group.name.trim()
        }
      }
      routing = { providers, providerLabels, modelsByProvider, default: catalog?.default ?? null }
      if (providers.length > 0) knownProviders = new Set(providers)
      logger.info?.(`[credit-router] 模型目录：${providers.join(', ')}`)
    } catch (e) {
      logger.warn?.('[credit-router] 读取模型目录失败：', e?.message ?? e)
    }
  }

  function snapshotLines(now = Date.now()) {
    return collectLinesFrom(now, routing, {
      dshHome,
      knownProviders,
      codeartsLive: codeartsClient.getCurrent(),
    })
  }

  function currentPool() {
    return readJsonSync(join(dshHome, '.workbuddy-pool.cn.json'))
  }

  ctx.inject(['modelController', 'agentDefaultModel', 'sessionController'], (actx) => {
    actions = {
      modelController: actx.modelController,
      agentDefaultModel: actx.agentDefaultModel,
      sessionController: actx.sessionController,
    }
    actx.effect?.(() => () => { actions = null })
    void refreshCatalog()
    scheduleTimeout(() => void reconcile().catch(() => {}), 10_000)
  })

  function resolveTarget(now = Date.now(), pre = null, excludeProviders = null) {
    const config = pre?.config ?? currentConfig()
    const pool = pre?.pool ?? currentPool()
    const effectiveState = excludeProviders && excludeProviders.size
      ? {
          ...state,
          downUntil: {
            ...asRecord(state.downUntil),
            ...Object.fromEntries([...excludeProviders].map((p) => [p, now + 6 * HOUR])),
          },
        }
      : state
    const lines = pre?.lines ?? snapshotLines(now)
    const decision = pre?.decision ?? decide(lines, config, effectiveState, now, pool)
    if (!decision.target) return { decision, target: null }

    const lineProvider = decision.target.provider
    let provider = lineProvider
    if (!routing.providers.includes(provider)) {
      const alt = `${provider}-global`
      if (routing.providers.includes(alt)) provider = alt
    }
    if (excludeProviders?.has(provider)) return { decision, target: null }

    let model = asRecord(config.burnModels)[provider] ?? asRecord(config.burnModels)[lineProvider]
    if (!model && decision.target.kind === 'gateway') {
      model = pickGatewayModel(lineProvider, routing.modelsByProvider[provider] ?? routing.modelsByProvider[lineProvider] ?? [], decision.target.gateway)
    }
    if (!model) {
      const routeModels = routing.modelsByProvider[provider] ?? []
      model = pickBurnModel(routeModels.length ? routeModels : (routing.modelsByProvider[lineProvider] ?? []))
    }
    if (!model) return { decision, target: null, error: `线 ${lineProvider} 在模型目录里没有可用模型` }
    return { decision, target: { provider, model } }
  }

  let reconciling = false
  async function reconcile({ force = false } = {}) {
    if (reconciling) return { skipped: 'busy' }
    reconciling = true
    try {
      const config = currentConfig()
      const now = Date.now()
      const pool = currentPool()
      const lines = snapshotLines(now)
      if (recordBurnSamples(now, lines, state)) persister.schedule()
      const decision = decide(lines, config, state, now, pool)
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

      const resolved = resolveTarget(now, { config, decision, lines, pool })
      if (!resolved.target) {
        result.errors.push(resolved.error ?? '目标线不可路由')
        return result
      }
      const { provider, model } = resolved.target
      result.burn = { provider, model }

      const changed = state.lastTarget !== provider || state.lastModel !== model
      if (!changed && !force) return result

      let defaultOk = true
      try {
        await actions.agentDefaultModel.saveSelection({ provider, model })
        state.pluginSwitches['*default'] = { provider, model, at: now }
        result.switched.push({ kind: 'default', provider, model })
      } catch (e) {
        defaultOk = false
        result.errors.push(`saveSelection: ${e?.message ?? e}`)
      }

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
            const known = asRecord(state.sessionModels)[s.sessionId]
            if (known && known.provider === provider && known.model === model) continue
            try {
              await actions.sessionController.selectModel({ sessionId: s.sessionId, provider, model })
              state.pluginSwitches[s.sessionId] = { provider, model, at: now }
              result.switched.push({ kind: 'session', sessionId: s.sessionId, provider, model })
            } catch (e) {
              result.errors.push(`selectModel(${String(s.sessionId ?? '').slice(0, 8)}): ${e?.message ?? e}`)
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
      if (defaultOk) {
        state.lastTarget = provider
        state.lastModel = model
        recordBurnSamples(now, lines, state)
      }
      persister.schedule()
      return result
    } finally {
      reconciling = false
    }
  }

  // ---- auto 代理路由 ----
  const proxyAdapter = createProxyAdapter({
    getConfig: currentConfig,
    resolveTarget: (exclude) => resolveTarget(Date.now(), null, exclude).target,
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
  ctx.effect(() => () => {
    try {
      if (typeof proxyHandle?.dispose === 'function') proxyHandle.dispose()
      else proxyHandle?.replace?.([])
    } catch { /* ignore */ }
    proxyHandle = null
  })

  // ---- 会话模型跟踪 + 手动换模型识别（干净 waterfall 传播） ----
  function sameSel(a, sel) {
    return a && a.provider === sel.provider && a.model === sel.model
  }
  ctx.on('agent/pre-step', (payload, next) => {
    try {
      const agent = payload?.agent
      const sid = typeof agent === 'string'
        ? agent
        : agent?.sessionId ?? agent?.id ?? agent?.session?.sessionId
      const sel = payload?.modelSelection
      if (sid && sel?.provider) {
        const now = Date.now()
        const sessionModels = asRecord(state.sessionModels)
        const prev = sessionModels[sid]
        const mine = asRecord(state.pluginSwitches)[sid]
        const myDefault = asRecord(state.pluginSwitches)['*default']
        const attributed = sameSel(mine, sel) || (sameSel(myDefault, sel) && !prev)
        if (!attributed && prev && (prev.provider !== sel.provider || prev.model !== sel.model)) {
          state.manualOverrides[sid] = now + Number(currentConfig().manualOverrideHours) * HOUR
          persister.schedule()
          logger.info?.(`[credit-router] 会话 ${String(sid).slice(0, 8)} 被手动换模型，保护 ${currentConfig().manualOverrideHours}h`)
        }
        if (!prev || prev.provider !== sel.provider || prev.model !== sel.model) {
          sessionModels[sid] = { provider: sel.provider, model: sel.model, at: now }
          state.sessionModels = sessionModels
          persister.schedule()
        }
      }
    } catch {
      /* 跟踪失败绝不影响正常执行 */
    }
    return typeof next === 'function' ? next() : undefined
  })

  // ---- 定时 + 文件监听（修复 FSWatcher 卸载泄漏与 watchTimer 泄漏） ----
  let watchTimer = null
  const watchedTargets = new Set()
  const attachWatches = () => {
    for (const target of watchTargetsFor(dshHome)) {
      if (watchedTargets.has(target)) continue
      try {
        const watcher = watch(target, () => {
          if (watchTimer) return
          watchTimer = setTimeout(() => {
            watchTimer = null
            void reconcile().catch(() => {})
          }, 5000)
          watchTimer.unref?.()
        })
        watchedTargets.add(target)
        ctx.effect(() => () => {
          watchedTargets.delete(target)
          try { watcher.close() } catch { /* ignore */ }
        })
      } catch {
        /* 目标文件/目录尚不存在 */
      }
    }
  }
  ctx.effect(() => () => {
    if (watchTimer) {
      clearTimeout(watchTimer)
      watchTimer = null
    }
  })

  scheduleInterval(() => {
    attachWatches()
    if (pruneStateData(state, { staleSessionDays: currentConfig().staleSessionDays, burnWindowMs: BURN_SAMPLE_WINDOW_MS })) {
      persister.schedule()
    }
    void refreshCatalog()
    void reconcile().catch(() => {})
  }, 5 * 60_000)
  attachWatches()

  let lastCodeartsWarn = null
  const syncCodeartsLive = () =>
    codeartsClient.refresh()
      .then(() => {
        const err = codeartsClient.getError()
        if (err) {
          if (err !== lastCodeartsWarn) {
            lastCodeartsWarn = err
            logger.warn?.(`[credit-router] CodeArts 实时积分暂不可用：${err}（继续沿用上次数据）`)
          }
        } else {
          lastCodeartsWarn = null
        }
      })
      .catch(() => {})
  scheduleTimeout(() => { void syncCodeartsLive() }, 3000)
  scheduleInterval(() => { void syncCodeartsLive() }, 5 * 60_000)

  // ---- HTTP 端点 ----
  ctx.inject(['webServer'], (webCtx) => {
    const register = (path, handler) => {
      const dispose = webCtx.webServer.register({ kind: 'exact', path, handler })
      ctx.effect(() => dispose)
    }

    const statusSnapshot = async () => {
      const config = currentConfig()
      const now = Date.now()
      const pool = currentPool()
      const lines = snapshotLines(now)
      const decision = decide(lines, config, state, now, pool)
      const overrides = Object.entries(asRecord(state.manualOverrides))
        .filter(([, until]) => Number(until) > now)
        .map(([sid, until]) => ({ sessionId: sid, until }))
      const resolved = resolveTarget(now, { config, decision, lines, pool })
      return {
        now,
        config,
        lines,
        down: decision.down ?? {},
        target: decision.target?.provider ?? null,
        targetTitle: decision.target?.title ?? null,
        reason: decision.reason,
        burn: { provider: state.lastTarget, model: state.lastModel },
        codeartsError: codeartsClient.getError(),
        proxy: {
          route: PROXY_ROUTE,
          model: PROXY_MODEL,
          enabled: config.proxyRoute !== false,
          target: resolved.target,
        },
        catalog: routing,
        pins: state.pins,
        overrides,
        sessionsTracked: Object.keys(asRecord(state.sessionModels)).length,
        history: (state.history ?? []).slice(-20).reverse(),
      }
    }

    const writeJson = (response, status, body) => {
      const payload = JSON.stringify(body)
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
        'Cache-Control': 'no-store',
      })
      response.end(payload)
    }

    const readJsonBody = (request) =>
      new Promise((resolve, reject) => {
        const chunks = []
        let total = 0
        let aborted = false
        request.on('data', (c) => {
          if (aborted) return
          total += c.length
          if (total > MAX_BODY_BYTES) {
            aborted = true
            const err = new Error('request body too large')
            err.statusCode = 413
            reject(err)
            return
          }
          chunks.push(c)
        })
        request.on('end', () => {
          if (aborted) return
          const text = Buffer.concat(chunks).toString('utf8').trim()
          if (!text) return resolve({})
          try {
            const parsed = JSON.parse(text)
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              const err = new Error('JSON body must be an object')
              err.statusCode = 400
              return reject(err)
            }
            resolve(parsed)
          } catch {
            const err = new Error('invalid JSON body')
            err.statusCode = 400
            reject(err)
          }
        })
        request.on('error', reject)
      })

    const handlePost = (fn) => async (request, response) => {
      if (request.method !== 'POST') return writeJson(response, 405, { error: 'method not allowed' })
      try {
        const body = await readJsonBody(request)
        await fn(body, response)
      } catch (e) {
        const code = e?.statusCode === 413 ? 413 : e?.statusCode === 400 ? 400 : 500
        writeJson(response, code, { error: String(e?.message ?? e) })
      }
    }

    register('/api/credit-router/status', async (request, response) => {
      if (request.method && request.method !== 'GET' && request.method !== 'HEAD') {
        return writeJson(response, 405, { error: 'method not allowed' })
      }
      try {
        writeJson(response, 200, await statusSnapshot())
      } catch (e) {
        writeJson(response, 500, { error: String(e?.message ?? e) })
      }
    })

    register('/api/credit-router/config', handlePost(async (body, response) => {
      const { patch, error } = sanitizeConfigPatch(body)
      if (error) return writeJson(response, 400, { error })
      state.configOverrides = { ...asRecord(state.configOverrides), ...patch }
      syncProxyRoute()
      persister.schedule()
      const result = await reconcile({ force: patch.autoSwitch === true })
      writeJson(response, 200, { ok: true, result, status: await statusSnapshot() })
    }))

    register('/api/credit-router/burn-model', handlePost(async (body, response) => {
      const provider = String(body.provider ?? '').trim()
      const model = String(body.model ?? '').trim()
      if (!PROVIDER_ID_RE.test(provider) || !model || model.length > 220) {
        return writeJson(response, 400, { error: 'valid provider and model required' })
      }
      state.configOverrides.burnModels = { ...asRecord(state.configOverrides.burnModels), [provider]: model }
      persister.schedule()
      const result = await reconcile({ force: true })
      writeJson(response, 200, { ok: true, result, status: await statusSnapshot() })
    }))

    register('/api/credit-router/pin', handlePost(async (body, response) => {
      const provider = String(body.provider ?? '').trim()
      if (!PROVIDER_ID_RE.test(provider)) return writeJson(response, 400, { error: 'valid provider required' })
      if (body.clear) {
        delete state.pins[provider]
      } else {
        const hours = Number(body.hours ?? 4)
        if (!Number.isFinite(hours) || hours <= 0 || hours > 720) {
          return writeJson(response, 400, { error: 'hours must be between 0 and 720' })
        }
        // 新固定替换旧固定，避免界面点「固定 4h」后仍被更早的固定抢占
        state.pins = { [provider]: Date.now() + hours * HOUR }
      }
      persister.schedule()
      const result = await reconcile({ force: true })
      writeJson(response, 200, { ok: true, result, status: await statusSnapshot() })
    }))

    register('/api/credit-router/reset-cooldown', handlePost(async (body, response) => {
      const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
      if (provider) {
        if (!PROVIDER_ID_RE.test(provider)) return writeJson(response, 400, { error: 'invalid provider' })
        delete state.downUntil[provider]
      } else {
        state.downUntil = {}
      }
      persister.schedule()
      const result = await reconcile({ force: false })
      writeJson(response, 200, { ok: true, result, status: await statusSnapshot() })
    }))

    register('/api/credit-router/refresh', handlePost(async (_body, response) => {
      await Promise.allSettled([refreshCatalog(), codeartsClient.refresh({ force: true })])
      const result = await reconcile({ force: false })
      writeJson(response, 200, { ok: true, result, status: await statusSnapshot() })
    }))

    register('/api/credit-router/switch-now', handlePost(async (_body, response) => {
      const result = await reconcile({ force: true })
      writeJson(response, 200, { ok: true, result, status: await statusSnapshot() })
    }))
  })

  logger.info?.('[credit-router] 积分调度器已加载（只读收集 + 自动切换）')
}

export const __test = {
  collectLines,
  collectLinesFrom,
  decide,
  computeLineMetrics,
  measuredBurnRate,
  recordBurnSamples,
  pickBurnModel,
  pickGatewayModel,
  idMatches,
  readJsonSync,
  sanitizeConfigPatch,
  pruneStateData,
  DEFAULTS,
  createProxyAdapter,
  isAuthError,
  lineDownProviders,
  workbuddyProbeDown,
  parseCodeartsCredits,
  createCodeartsLiveClient,
  refreshCodeartsLive: (opts) => defaultCodeartsClient.refresh(opts),
  currentCodeartsLive: () => defaultCodeartsClient.getCurrent(),
  setKnownProviders: (providers) => { testKnownProviders = providers ? new Set(providers) : null },
  gatewayFamily,
}
