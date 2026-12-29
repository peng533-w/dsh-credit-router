/**
 * dsh-credit-router 自检（100% 隔离临时目录，不读写宿主真实 ~/.dsh）。
 * 运行：node test/smoke.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { __test, apply, name, inject, PROXY_ROUTE, PROXY_MODEL } from '../lib/index.mjs'

const {
  collectLinesFrom,
  decide,
  computeLineMetrics,
  measuredBurnRate,
  recordBurnSamples,
  pickBurnModel,
  pickGatewayModel,
  DEFAULTS,
  createProxyAdapter,
  isAuthError,
  lineDownProviders,
  workbuddyProbeDown,
  parseCodeartsCredits,
  gatewayFamily,
} = __test

const now = Date.now()
const fakeHome = mkdtempSync(join(tmpdir(), 'credit-router-smoke-'))
try {
  // 写入隔离的合成测试数据
  mkdirSync(join(fakeHome, '.huawei-connect'), { recursive: true })
  writeFileSync(join(fakeHome, '.workbuddy-pool.cn.json'), JSON.stringify({
    credits: {
      a1: {
        atMs: now - 1000,
        credits: {
          packages: [
            { remain: 120, expiresAtMs: now + 6 * 3600_000 },
            { remain: 50, expiresAtMs: now - 3600_000 }, // 已过期，必须被过滤
          ],
        },
      },
    },
    probes: { a1: { outcome: 'ok', atMs: now - 1000 } },
  }))
  writeFileSync(join(fakeHome, '.huawei-connect', 'codearts-credits-cache.json'), JSON.stringify({
    cachedAt: new Date(now - 5000).toISOString(),
    credits: {
      planName: '体验版',
      total: { remain: 1000, expiring: 400 },
      periodEnd: new Date(now + 48 * 3600_000).toISOString(), // 全 ISO 格式
    },
  }))
  writeFileSync(join(fakeHome, '.huawei-connect', 'officeace-credits-cache.json'), JSON.stringify({
    cachedAt: new Date(now - 5000).toISOString(),
    credits: {
      planName: '基础包',
      remain: 300,
      expiresAt: new Date(now + 72 * 3600_000).toISOString(),
    },
  }))
  writeFileSync(join(fakeHome, 'dsh-model', 'model-health.json'), JSON.stringify({ verified: {}, broken: {} }))
} catch {
  mkdirSync(join(fakeHome, 'dsh-model'), { recursive: true })
  writeFileSync(join(fakeHome, 'dsh-model', 'model-health.json'), JSON.stringify({ verified: {}, broken: {} }))
}
mkdirSync(join(fakeHome, 'dsh-model'), { recursive: true })
writeFileSync(join(fakeHome, 'dsh-model', 'model-health.json'), JSON.stringify({
  verified: { 'siliconflow/Qwen/Qwen2.5-7B-Instruct': true, 'siliconflow/deepseek-ai/DeepSeek-V3': true },
  broken: { 'siliconflow/x/broken-model': true },
}))
mkdirSync(join(fakeHome, 'our-free-model'), { recursive: true })
writeFileSync(join(fakeHome, 'our-free-model', 'availability.json'), JSON.stringify({
  results: {
    'big-pickle': { state: 'available', at: now - 1000 },
    'deepseek-v4.1-flash-free': { state: 'available', at: now - 1000 },
    'muse-ember-1.1-free': { state: 'region-blocked', at: now - 1000 },
  },
}))

const mockCatalog = {
  providers: ['workbuddy', 'codearts', 'officeace', 'dsh-model-free', 'dsh-model-siliconflow', 'our-free-model', 'our-free-model-region'],
  providerLabels: {
    'dsh-model-free': 'dsh-model 免费池',
    'dsh-model-siliconflow': '硅基流动 SiliconFlow',
    'our-free-model': 'Our Free Model',
    'our-free-model-region': 'Our Free Model · region-limited',
  },
  modelsByProvider: {
    workbuddy: ['hy4flash'],
    codearts: ['glm-5.3'],
    officeace: ['oa-mini'],
    'dsh-model-free': ['free/smart'],
    'dsh-model-siliconflow': ['siliconflow/Qwen/Qwen2.5-7B-Instruct', 'siliconflow/deepseek-ai/DeepSeek-V3'],
    'our-free-model': ['big-pickle', 'deepseek-v4.1-flash-free', 'beam-free'],
    'our-free-model-region': ['muse-ember-1.1-free'],
  },
  default: null,
}

try {
  // 1. 收集器（纯隔离）
  const lines = collectLinesFrom(now, mockCatalog, { dshHome: fakeHome, knownProviders: new Set(mockCatalog.providers) })
  const wb = lines.find((l) => l.key === 'workbuddy')
  assert.equal(wb.credits, 120, 'workbuddy 必须过滤已过期的 50 分包')
  assert.equal(wb.buckets.length, 1)
  const ca = lines.find((l) => l.key === 'codearts')
  assert.ok(ca && ca.buckets.some((b) => b.expiresAt), 'codearts 全 ISO periodEnd 应解析成功')
  const gateways = lines.filter((l) => l.kind === 'gateway')
  assert.deepEqual(gateways.map((g) => g.key), ['dsh-model-free', 'dsh-model-siliconflow', 'our-free-model', 'our-free-model-region'])

  // 2. 策略与免费兜底
  const config = { ...DEFAULTS }
  const decision = decide(lines, config, { pins: {} }, now)
  assert.equal(decision.target?.provider, 'workbuddy', 'workbuddy 6h 120 分缺口最高')
  const pinned = decide(lines, config, { pins: { codearts: now + 3600_000 } }, now)
  assert.equal(pinned.target?.provider, 'codearts', '手动固定生效')

  // 3. 健康与探针
  assert.ok(isAuthError(new Error('HTTP 401 Authorization Required')))
  assert.ok(!isAuthError(new Error('HTTP 500 Internal Server Error')))
  const poolDown = { credits: { a1: { atMs: now } }, probes: { a1: { outcome: 'failed', atMs: now - 1000 } } }
  const poolOk = { credits: { a1: { atMs: now } }, probes: { a1: { outcome: 'ok', atMs: now - 1000 } } }
  assert.ok(workbuddyProbeDown(now, poolDown))
  assert.ok(!workbuddyProbeDown(now, poolOk))
  assert.ok(lineDownProviders({ downUntil: { codearts: now + 3600_000 } }, now, poolDown).workbuddy)

  // 4. CodeArts 实时积分 JSON 解析
  const parsed = parseCodeartsCredits({
    package: { package_name_cn: '体验版', status: 'normal' },
    start_date: '2026-12-01',
    end_date: '2027-01-02',
    metrics: [
      { name: 'usageTotalPackageCredit', package_credit_amount: 27600, package_credit_used: 9862.17, package_credit_remain: 17737.83, package_credit_expiring_amount: 3237.83 },
    ],
  })
  assert.equal(parsed.planName, '体验版')
  assert.equal(parsed.periodEnd, '2027-01-02')

  // 5. 模型选择启发式
  assert.equal(pickBurnModel(['glm-5.3', 'deepseek-v4.1-flash', 'kimi-k3-pro']), 'deepseek-v4.1-flash')
  assert.equal(
    pickGatewayModel('dsh-model', ['siliconflow/x/broken-model', 'siliconflow/Qwen/Qwen3-8B', 'siliconflow/deepseek-ai/DeepSeek-V4-Flash'], {
      verified: ['siliconflow/Qwen/Qwen3-8B', 'siliconflow/deepseek-ai/DeepSeek-V4-Flash'],
      broken: ['siliconflow/x/broken-model'],
    }),
    'siliconflow/deepseek-ai/DeepSeek-V4-Flash',
  )
  assert.equal(gatewayFamily('dsh-model-siliconflow'), 'dsh-model')

  // 6. 分层压力 + 燃烧速率
  const layered = {
    key: 'layered', provider: 'workbuddy', title: '分层测试', kind: 'expiring', credits: 300, unit: '分',
    buckets: [
      { amount: 100, expiresAt: now + 10 * 3600_000 },
      { amount: 100, expiresAt: now + 100 * 3600_000 },
      { amount: 100, expiresAt: now + 1000 * 3600_000 },
    ],
  }
  computeLineMetrics(layered, now, { burnRates: {} }, { burnSamples: {} })
  assert.equal(layered.pressure, 10)
  assert.equal(layered.atRisk, 300)
  const st = { lastTarget: 'workbuddy', burnSamples: {} }
  const wbLine = { key: 'workbuddy', provider: 'workbuddy', kind: 'expiring', displayOnly: false, credits: 1000 }
  recordBurnSamples(now, [wbLine], st)
  wbLine.credits = 900
  recordBurnSamples(now + 5 * 60_000, [wbLine], st)
  assert.ok(Math.abs(measuredBurnRate('workbuddy', st, now + 5 * 60_000) - 1200) < 0.01)

  // 7. apply() 与代理适配器（纯隔离 HOME）
  const calls = []
  const disposers = []
  const llmCalls = []
  const fakeLlm = {
    registerAdapter(routes, adapter) {
      for (const provider of routes) {
        assert.equal(adapter.providerInfo(provider).id, provider)
        adapter.providerRetryPolicy(provider)
        adapter.imageRequestPricing(provider, 'auto')
        adapter.imageRequestTarget(provider, 'auto', { width: 1, height: 1, bytes: 4 })
      }
      llmCalls.push({ kind: 'register', routes })
      return { replace(next) { llmCalls.push({ kind: 'replace', routes: next }) } }
    },
    async resolveModelInfo(provider, model) {
      return { provider, id: model, name: model, inputModalities: ['text', 'image'], context: { contextWindow: 65536 }, defaultMaxTokens: 4096 }
    },
    async *stream(options) {
      llmCalls.push({ kind: 'stream', options })
      yield { type: 'text-delta', text: `echo:${options.provider}/${options.model}` }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const handlers = {}
  const ctx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    llm: fakeLlm,
    on(evt, fn) { (handlers[evt] ??= []).push(fn) },
    get timer() { throw new Error('must not access ctx.timer') },
    get setTimeout() { throw new Error('must not access ctx.setTimeout') },
    get setInterval() { throw new Error('must not access ctx.setInterval') },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return () => d?.() },
    inject(deps, cb) {
      if (deps.includes('modelController')) {
        cb({
          modelController: { catalog: async () => ({ groups: [{ provider: 'workbuddy', models: [{ id: 'hy4flash' }] }] }) },
          agentDefaultModel: { saveSelection: async (sel) => calls.push({ kind: 'saveSelection', sel }) },
          sessionController: { list: async () => ({ items: [] }), selectModel: async () => {} },
        })
      }
      if (deps.includes('webServer')) {
        cb({ webServer: { register: ({ path, handler }) => { calls.push({ kind: 'route', path, handler }); return () => {} } } })
      }
    },
  }
  apply(ctx, { dshHome: fakeHome, statePath: join(fakeHome, '.credit-router.json') })
  assert.equal(name, 'dsh-credit-router')
  assert.deepEqual(inject, ['llm'])
  assert.ok(!inject.includes('timer'))
  assert.ok(llmCalls.some((c) => c.kind === 'register' && c.routes[0] === PROXY_ROUTE))
  const routePaths = calls.filter((c) => c.kind === 'route').map((c) => c.path)
  assert.ok(routePaths.includes('/api/credit-router/reset-cooldown'))
  assert.ok(routePaths.includes('/api/credit-router/refresh'))
  const switchHandler = calls.find((c) => c.kind === 'route' && c.path === '/api/credit-router/switch-now').handler
  const mockReq = new EventEmitter()
  mockReq.method = 'POST'
  let switchStatus = 0
  let switchBody = ''
  const mockRes = {
    writeHead: (s) => { switchStatus = s },
    end: (b) => { switchBody = String(b || '') },
  }
  const switchPromise = switchHandler(mockReq, mockRes)
  mockReq.emit('data', Buffer.from('{}'))
  mockReq.emit('end')
  await switchPromise
  assert.equal(switchStatus, 200)
  assert.equal(JSON.parse(switchBody).ok, true)
  const sentinel = { kind: 'enter' }
  assert.deepEqual(handlers['agent/pre-step'][0]({ agent: { sessionId: 's1' }, modelSelection: { provider: 'workbuddy', model: 'hy4flash' } }, () => sentinel), sentinel)
  // 验证卸载 disposer 全部可执行且不抛错
  for (const d of disposers) d()

  // 8. auto 代理适配器
  const adapter = createProxyAdapter({ getConfig: () => ({ proxyRoute: true }), resolveTarget: () => ({ provider: 'workbuddy', model: 'hy4flash' }), llm: fakeLlm })
  const prep = await adapter.prepareCall(PROXY_ROUTE, PROXY_MODEL)
  const out = []
  for await (const c of prep.stream({ messages: [] })) out.push(c.text ?? c.type)
  assert.deepEqual(out, ['echo:workbuddy/hy4flash', 'finish'])

  console.log('ALL SMOKE TESTS PASSED')
} finally {
  rmSync(fakeHome, { recursive: true, force: true })
}
