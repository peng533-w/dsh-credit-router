/**
 * test/audit.mjs — 针对 v1.3.0 重写与全部 Bug 修复的深度回归套件（纯隔离临时目录）。
 * 运行：node test/audit.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import assert from 'node:assert/strict'

import { apply, PROXY_ROUTE, PROXY_MODEL } from '../lib/index.mjs'
import { parseExpiryMs, computeLineMetrics, fmtHours } from '../lib/metrics.mjs'
import { createStatePersister, pruneStateData, createDefaultState, readJsonSync } from '../lib/storage.mjs'
import { collectLinesFrom, lineDownProviders } from '../lib/collectors.mjs'
import { decide, sanitizeConfigPatch, createProxyAdapter, DEFAULTS } from '../lib/scheduler.mjs'

let pass = 0
function test(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass++; console.log('ok  ', name) })
}

const now = Date.now()

await test('parseExpiryMs 支持纯日期、全 ISO、时间戳并拒绝非法值', () => {
  assert.equal(parseExpiryMs('2027-01-02'), Date.parse('2027-01-02T23:59:59+08:00'))
  assert.equal(parseExpiryMs('2027-01-02T12:00:00Z'), Date.parse('2027-01-02T12:00:00Z'))
  assert.equal(parseExpiryMs(now + 1000), now + 1000)
  assert.ok(Number.isNaN(parseExpiryMs('')))
  assert.ok(Number.isNaN(parseExpiryMs('bad')))
  assert.ok(Number.isNaN(parseExpiryMs(0)))
})

await test('computeLineMetrics 过滤已过期到期桶', () => {
  const line = {
    key: 'wb', provider: 'workbuddy', kind: 'expiring', credits: 100,
    buckets: [
      { amount: 90, expiresAt: now - 10_000 }, // 已过期
      { amount: 10, expiresAt: now + 10 * 3600_000 },
    ],
  }
  computeLineMetrics(line, now)
  assert.equal(line.pressure, 1)
  assert.equal(line.atRisk, 10)
})

await test('decide 在 second.deficit === 0 时不触发除以 1e-9 的误轮换', () => {
  const l1 = { key: 'a', provider: 'workbuddy', title: 'A', kind: 'expiring', credits: 100, buckets: [{ amount: 100, expiresAt: now + 10 * 3600_000 }] }
  const l2 = { key: 'b', provider: 'codearts', title: 'B', kind: 'expiring', credits: 100, buckets: [{ amount: 100, expiresAt: now + 10 * 3600_000 }] }
  const d = decide([l1, l2], { ...DEFAULTS, burnRates: { workbuddy: 5, codearts: 10 } }, { pins: {} }, now)
  assert.equal(d.target.provider, 'workbuddy')
  assert.ok(!d.reason.includes('0.00×'))
})

await test('workbuddy-global 认证冷却不误伤 workbuddy 国内站', () => {
  const lCn = { key: 'workbuddy', provider: 'workbuddy', title: 'WB CN', kind: 'expiring', credits: 100, buckets: [{ amount: 100, expiresAt: now + 5 * 3600_000 }] }
  const d = decide([lCn], DEFAULTS, { pins: {}, downUntil: { 'workbuddy-global': now + 3600_000 } }, now)
  assert.equal(d.target?.provider, 'workbuddy')
  assert.ok(!d.down.workbuddy)
  assert.ok(d.down['workbuddy-global'])
})

await test('decide 多条历史 pin 时取到期最晚（最新设置）的一条', () => {
  const a = { key: 'workbuddy', provider: 'workbuddy', title: 'A', kind: 'expiring', credits: 50, buckets: [{ amount: 50, expiresAt: now + 10 * 3600_000 }] }
  const b = { key: 'codearts', provider: 'codearts', title: 'B', kind: 'expiring', credits: 50, buckets: [{ amount: 50, expiresAt: now + 10 * 3600_000 }] }
  const d = decide([a, b], DEFAULTS, { pins: { workbuddy: now + 3600_000, codearts: now + 7200_000 } }, now)
  assert.equal(d.target.provider, 'codearts')
})

await test('proxyStream 使用 attempted 去重防止死循环并支持 3 跳 failover', async () => {
  const seq = ['p1', 'p2', 'p3']
  const tried = []
  const marked = []
  const adapter = createProxyAdapter({
    getConfig: () => ({ proxyRoute: true }),
    resolveTarget: (exclude) => {
      const next = seq.find((p) => !exclude?.has(p))
      return next ? { provider: next, model: 'm' } : null
    },
    markDown: (p) => marked.push(p),
    llm: {
      resolveModelInfo: async () => ({ inputModalities: ['text'], context: { contextWindow: 8192 } }),
      stream: async function* (opts) {
        tried.push(opts.provider)
        if (opts.provider !== 'p3') throw new Error('HTTP 401 unauthorized')
        yield { type: 'text', text: 'ok-from-p3' }
      },
    },
  })
  const prep = await adapter.prepareCall(PROXY_ROUTE, PROXY_MODEL)
  const chunks = []
  for await (const c of prep.stream({ messages: [] })) chunks.push(c.text)
  assert.deepEqual(tried, ['p1', 'p2', 'p3'])
  assert.deepEqual(marked, ['p1', 'p2'])
  assert.deepEqual(chunks, ['ok-from-p3'])
})

await test('sanitizeConfigPatch 严格拒绝非法类型与越界数值', () => {
  assert.ok(sanitizeConfigPatch({ autoSwitch: 'yes' }).error)
  assert.ok(sanitizeConfigPatch({ rotationHours: -1 }).error === undefined && sanitizeConfigPatch({ rotationHours: -1 }).patch.rotationHours === 0)
  assert.ok(sanitizeConfigPatch({ minGapRatio: 0.5 }).patch.minGapRatio === 1)
  assert.ok(sanitizeConfigPatch({ rotationHours: 'abc' }).error)
  assert.ok(sanitizeConfigPatch({ enabledLines: 'oops' }).error)
  assert.ok(sanitizeConfigPatch({ burnRates: { workbuddy: -5 } }).error)
  assert.deepEqual(sanitizeConfigPatch({ burnRates: { workbuddy: 12.5, codearts: '' } }).patch.burnRates, { workbuddy: 12.5 })
})

await test('createStatePersister 并发串行原子写盘与 dispose 同步刷盘', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cr-audit-st-'))
  try {
    const file = join(dir, 'state.json')
    const st = createDefaultState()
    const p = createStatePersister(file, () => st, { delayMs: 20 })
    for (let i = 1; i <= 5; i++) {
      st.lastModel = `m${i}`
      p.schedule()
    }
    await p.flush()
    assert.equal(readJsonSync(file).lastModel, 'm5')
    st.lastModel = 'final-sync'
    p.schedule()
    p.dispose()
    assert.equal(readJsonSync(file).lastModel, 'final-sync')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('pruneStateData 清理过期 pins/downUntil/overrides/sessionModels/burnSamples', () => {
  const st = {
    pins: { old: now - 10, keep: now + 10_000 },
    downUntil: { old: now - 10, keep: now + 10_000 },
    manualOverrides: { s1: now - 10 },
    sessionModels: { s1: { provider: 'a', model: 'm', at: now - 10 * 86400_000 } },
    pluginSwitches: { '*default': { provider: 'a', model: 'm', at: 0 }, s1: { provider: 'a', model: 'm', at: now - 10 * 86400_000 } },
    burnSamples: { wb: [{ t: now - 30 * 3600_000, c: 100, a: 1 }] },
  }
  assert.equal(pruneStateData(st, { now, staleSessionDays: 7 }), true)
  assert.deepEqual(Object.keys(st.pins), ['keep'])
  assert.deepEqual(Object.keys(st.downUntil), ['keep'])
  assert.deepEqual(Object.keys(st.manualOverrides), [])
  assert.deepEqual(Object.keys(st.sessionModels), [])
  assert.deepEqual(Object.keys(st.pluginSwitches), ['*default'])
  assert.deepEqual(Object.keys(st.burnSamples), [])
})

await test('collectLinesFrom 过滤 CodeArts 与 OfficeAce 已过期余额', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cr-audit-col-'))
  try {
    mkdirSync(join(dir, '.huawei-connect'), { recursive: true })
    writeFileSync(join(dir, '.huawei-connect', 'codearts-credits-cache.json'), JSON.stringify({
      cachedAt: new Date(now).toISOString(),
      credits: { planName: '旧版', total: { remain: 999, expiring: 500 }, periodEnd: '2020-01-01' },
    }))
    writeFileSync(join(dir, '.huawei-connect', 'officeace-credits-cache.json'), JSON.stringify({
      cachedAt: new Date(now).toISOString(),
      credits: { planName: '旧版', remain: 500, expiresAt: '2020-01-01T00:00:00Z' },
    }))
    const lines = collectLinesFrom(now, null, { dshHome: dir })
    const ca = lines.find((l) => l.key === 'codearts')
    const oa = lines.find((l) => l.key === 'officeace')
    assert.equal(ca.credits, 0)
    assert.equal(ca.buckets.length, 0)
    assert.equal(oa.credits, 0)
    assert.equal(oa.buckets.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('HTTP 端点：400 非法 JSON、413 超大 body、pin 替换旧 pin、reset-cooldown 与 status.down', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cr-audit-http-'))
  const routes = new Map()
  const effects = []
  try {
    const ctx = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      llm: { registerAdapter: () => ({ replace: () => {} }), resolveModelInfo: async () => ({}), async *stream() {} },
      on: () => {},
      get timer() { throw new Error('must not access ctx.timer') },
      get setTimeout() { throw new Error('must not access ctx.setTimeout') },
      get setInterval() { throw new Error('must not access ctx.setInterval') },
      effect: (fn) => { const d = fn(); if (typeof d === 'function') effects.push(d); return () => d?.() },
      inject: (deps, cb) => {
        if (deps.includes('webServer')) {
          cb({ webServer: { register: ({ path, handler }) => { routes.set(path, handler); return () => {} } } })
        }
      },
    }
    apply(ctx, { dshHome: dir, statePath: join(dir, '.credit-router.json') })
    const call = async (path, method, raw) => {
      const req = new EventEmitter()
      req.method = method
      let status = 0
      let body = ''
      const res = {
        writeHead: (s) => { status = s },
        end: (b) => { body = String(b || '') },
      }
      const p = routes.get(path)(req, res)
      if (raw !== undefined) req.emit('data', Buffer.from(raw))
      req.emit('end')
      await p
      return { status, body: body ? JSON.parse(body) : null }
    }
    assert.equal((await call('/api/credit-router/config', 'POST', '{bad')).status, 400)
    assert.equal((await call('/api/credit-router/config', 'POST', 'x'.repeat(70 * 1024))).status, 413)
    assert.equal((await call('/api/credit-router/config', 'POST', JSON.stringify({ autoSwitch: 'nope' }))).status, 400)
    assert.equal((await call('/api/credit-router/pin', 'POST', JSON.stringify({ provider: 'workbuddy', hours: 4 }))).status, 200)
    const pin2 = await call('/api/credit-router/pin', 'POST', JSON.stringify({ provider: 'codearts', hours: 4 }))
    assert.equal(pin2.status, 200)
    assert.deepEqual(Object.keys(pin2.body.status.pins), ['codearts'], '新固定应替换旧固定')
    assert.equal((await call('/api/credit-router/pin', 'POST', JSON.stringify({ provider: 'codearts', hours: 999 }))).status, 400)
    assert.equal((await call('/api/credit-router/reset-cooldown', 'POST', '{}')).status, 200)
    assert.equal((await call('/api/credit-router/status', 'GET')).body.down !== undefined, true)
    for (const d of effects) d()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('lib/client/index.js 正常加载并在 VM 中渲染状态卡（zh / en）', () => {
  const clientPath = fileURLToPath(new URL('../lib/client/index.js', import.meta.url))
  const src = readFileSync(clientPath, 'utf8')
  let loaded = null
  let registered = null
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (init) => ({ current: init }),
  }
  const win = { __ModuleLoader__: { load: (m) => { loaded = m } } }
  runInNewContext(src, { window: win, console, fetch: async () => ({ ok: true, json: async () => ({}) }), setInterval: () => 1, clearInterval: () => {} })
  const mod = loaded.factory(() => react)
  mod.apply({
    effect: (fn) => fn(),
    locale: { register: () => () => {}, bind: () => (k) => k },
    slots: { inject: (_s, cb) => cb(), register: (_meta, render) => { registered = render } },
  })
  assert.ok(typeof registered === 'function')
  const el = registered()
  assert.ok(el && el.type)
  assert.ok(existsSync(clientPath))
})

await test('fmtHours 边界安全（零与负数）', () => {
  assert.equal(fmtHours(0), '1 分钟')
  assert.equal(fmtHours(-5000), '1 分钟')
  assert.equal(fmtHours(2 * 3600_000), '2.0 小时')
  assert.equal(fmtHours(72 * 3600_000), '3.0 天')
})

console.log(`\nAUDIT RESULT: pass ${pass} / fail 0`)
