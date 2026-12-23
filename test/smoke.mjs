/**
 * dsh-credit-router 自检：
 * 1. 收集器读真实状态文件（只读），打印每条线的积分/流失速率；
 * 2. decide() 排出目标线，验证「按剩余时间」策略；
 * 3. mock ctx 跑一遍 apply()，验证服务注入流程与 pre-step 跟踪不崩。
 * 运行：node test/smoke.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { __test, apply, name, inject, PROXY_ROUTE, PROXY_MODEL } from '../lib/index.mjs'

const {
  collectLines,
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
  setKnownProviders,
  gatewayFamily,
} = __test

// ---- 1. 收集器（真实文件，只读） ----
const now = Date.now()
const mockCatalog = {
  providers: ['workbuddy', 'dsh-model-free', 'dsh-model-siliconflow', 'our-free-model', 'our-free-model-region'],
  providerLabels: {
    'dsh-model-free': 'dsh-model 免费池',
    'dsh-model-siliconflow': '硅基流动 SiliconFlow',
    'our-free-model': 'Our Free Model',
    'our-free-model-region': 'Our Free Model · region-limited',
  },
  modelsByProvider: {
    workbuddy: ['hy4flash'],
    'dsh-model-free': ['free/smart'],
    'dsh-model-siliconflow': ['siliconflow/Qwen/Qwen2.5-7B-Instruct', 'siliconflow/deepseek-ai/DeepSeek-V3'],
    'our-free-model': ['big-pickle', 'deepseek-v4.1-flash-free', 'beam-free'],
    'our-free-model-region': ['muse-ember-1.1-free'],
  },
  default: null,
}
const lines = collectLines(now, mockCatalog)
console.log('== 收集到', lines.length, '条线')
for (const line of lines) {
  console.log(
    `  [${line.key}] ${line.title} kind=${line.kind}` +
      ` credits=${line.credits ?? '-'}${line.unit ? line.unit : ''}` +
      ` urgency=${line.urgency} displayOnly=${!!line.displayOnly}` +
      ` pressure=${line.pressure} burn=${line.burnRate}(${line.burnRateSource}) atRisk=${line.atRisk} deficit=${line.deficit}` +
      ` detail=${line.detail}`,
  )
}
assert.ok(lines.length >= 3, '至少应读到 workbuddy/codearts/officeace 三条线')
const wb = lines.find((l) => l.key === 'workbuddy')
assert.ok(wb && wb.credits > 0 && wb.buckets.length > 0, 'workbuddy 应有裂变包桶')
const ca = lines.find((l) => l.key === 'codearts')
assert.ok(ca && ca.buckets.some((b) => b.expiresAt), 'codearts 应有到期桶')
const gateways = lines.filter((l) => l.kind === 'gateway')
console.log('== 免费网关线', gateways.map((g) => `${g.key}（${g.detail}）`).join('、') || '（未安装）')
assert.equal(gateways.length, 4, 'dsh-model 与 our-free-model 的子 provider 应各成一条免费网关线')
assert.deepEqual(gateways.map((g) => g.key), ['dsh-model-free', 'dsh-model-siliconflow', 'our-free-model', 'our-free-model-region'])

// ---- 2. 策略 ----
const state = { pins: {} }
const config = { ...DEFAULTS }
const decision = decide(lines, config, state, now)
console.log('== 目标：', decision.target?.key, '理由：', decision.reason)
assert.ok(decision.target, '应选出目标线')
assert.ok(!decision.target.displayOnly, '目标不能是展示线')
for (const l of decision.ranked) console.log(`  排名 ${l.key} urgency=${l.urgency}`)

// 固定测试
const state2 = { pins: { [decision.ranked.at(-1).provider]: now + 3600_000 } }
const decision2 = decide(lines, config, state2, now)
assert.equal(decision2.target.provider, decision.ranked.at(-1).provider, '固定应生效')

// ---- 2b. 免费网关兜底 ----
// 探针池样本（2c 健康过滤也用）：ok 池让 decide 不受真实 workbuddy 池状态影响
const fakePoolOk = {
  credits: { a1: { atMs: now, credits: { total: 10 } } },
  probes: { a1: { outcome: 'ok', atMs: now - 1000 } },
}
const gwDsh = {
  key: 'dsh-model', provider: 'dsh-model', title: 'dsh-model 免费池', kind: 'gateway',
  credits: 0, unit: '免费', buckets: [], urgency: 0, displayOnly: false,
  gateway: { broken: ['siliconflow/x/broken-model'], verified: ['siliconflow/Qwen/Qwen3-8B', 'siliconflow/deepseek-ai/DeepSeek-V4-Flash'] },
}
const gwOfm = {
  key: 'our-free-model', provider: 'our-free-model', title: 'Our Free Model', kind: 'gateway',
  credits: 0, unit: '免费', buckets: [], urgency: 0, displayOnly: false,
  gateway: { available: ['big-pickle', 'deepseek-v4.1-flash-free'] },
}
// 无紧急积分线 → 兜底到 fallbackLines 里第一条网关
const fb = decide([gwDsh, gwOfm], config, { pins: {} }, now)
assert.equal(fb.target?.provider, 'dsh-model', '积分线均不紧急时应兜底到免费网关')
assert.ok(fb.fallback, '兜底决策应带 fallback 标记')
// 有紧急积分线 → 积分线优先
const urgent = { key: 'wb', provider: 'workbuddy', title: 'WorkBuddy', kind: 'expiring', credits: 100, unit: '分', buckets: [{ amount: 100, expiresAt: now + 3600_000 }], urgency: 100, displayOnly: false }
assert.equal(
  decide([urgent, gwDsh], config, { pins: {} }, now, fakePoolOk).target?.provider,
  'workbuddy',
  '紧急积分线优先于免费兜底',
)
// 关闭兜底
assert.equal(decide([gwDsh], { ...config, freeFallback: false }, { pins: {} }, now).target, null, 'freeFallback=false 时不兜底')
// 固定免费网关
assert.equal(decide([urgent, gwDsh], config, { pins: { 'dsh-model': now + 3600_000 } }, now).target?.provider, 'dsh-model', '固定免费网关应生效')
// 拆分级别的兜底：子 provider 各成一条线路，按各自健康模型数排序
const gwSplit = [
  { key: 'dsh-model-free', provider: 'dsh-model-free', title: 'dsh-model 免费池', kind: 'gateway', credits: 0, unit: '免费', buckets: [], urgency: 0, displayOnly: false, gateway: { verified: ['free/smart'], broken: [] } },
  { key: 'dsh-model-siliconflow', provider: 'dsh-model-siliconflow', title: '硅基流动 SiliconFlow', kind: 'gateway', credits: 0, unit: '免费', buckets: [], urgency: 0, displayOnly: false, gateway: { verified: ['siliconflow/a', 'siliconflow/b'], broken: [] } },
  { key: 'our-free-model', provider: 'our-free-model', title: 'Our Free Model', kind: 'gateway', credits: 0, unit: '免费', buckets: [], urgency: 0, displayOnly: false, gateway: { available: ['x', 'y'] } },
  { key: 'our-free-model-region', provider: 'our-free-model-region', title: 'Our Free Model · region-limited', kind: 'gateway', credits: 0, unit: '免费', buckets: [], urgency: 0, displayOnly: false, gateway: { available: [] } },
]
const splitDec = decide(gwSplit, config, { pins: {} }, now)
assert.equal(splitDec.target?.provider, 'dsh-model-siliconflow', '健康模型数最多的子 provider 优先兜底')
assert.ok(splitDec.reason.includes('2 个可用模型'), '兜底理由应体现子 provider 的可用模型数')
const familyDec = decide(gwSplit, { ...config, fallbackLines: ['our-free-model'] }, { pins: {} }, now)
assert.equal(familyDec.target?.provider, 'our-free-model', '旧家族名应展开到子 provider')
const exactDec = decide(gwSplit, { ...config, fallbackLines: ['our-free-model-region'] }, { pins: {} }, now)
assert.equal(exactDec.target?.provider, 'our-free-model-region', '可按子 provider 精确配置兜底')
const pinDec = decide(gwSplit, config, { pins: { 'our-free-model-region': now + 3600_000 } }, now)
assert.equal(pinDec.target?.provider, 'our-free-model-region', '固定子 provider 应生效')
console.log('== 免费网关兜底策略 OK')

// ---- 2c. 线路健康：认证冷却 / workbuddy 探针失败不参与调度 ----
assert.ok(isAuthError(new Error('HTTP 401 Authorization Required')))
assert.ok(isAuthError(new Error('API 密钥无效 AUTH')))
assert.ok(isAuthError(new Error('{"code":"invalid_api_key"}')))
assert.ok(!isAuthError(new Error('HTTP 500 Internal Server Error')))
assert.ok(!isAuthError(new Error('model not found')))
const fakePoolDown = {
  credits: { a1: { atMs: now, credits: { total: 10 } } },
  probes: { a1: { outcome: 'failed', atMs: now - 1000 } },
}
const fakePoolStale = {
  credits: { a1: { atMs: now, credits: { total: 10 } } },
  probes: { a1: { outcome: 'failed', atMs: now - 25 * 3600_000 } },
}
const fakePoolMixed = {
  credits: { a1: { atMs: now, credits: { total: 10 } }, a2: { atMs: now, credits: { total: 5 } } },
  probes: { a1: { outcome: 'failed', atMs: now }, a2: { outcome: 'ok', atMs: now } },
}
assert.ok(workbuddyProbeDown(now, fakePoolDown), '唯一账号探针失败 → 线不可用')
assert.ok(!workbuddyProbeDown(now, fakePoolOk), '探针正常 → 线可用')
assert.ok(!workbuddyProbeDown(now, fakePoolStale), '超过 24h 的旧探针不算')
assert.ok(!workbuddyProbeDown(now, fakePoolMixed), '还有账号活着 → 线可用')
const downMap = lineDownProviders({ downUntil: { codearts: now + 3600_000 } }, now, fakePoolDown)
assert.ok(downMap.codearts && downMap.workbuddy, '冷却 + 探针失败都应标记')
assert.ok(!('officeace' in downMap), '没信号的线不标记')
// 冷却中的线被 decide 跳过，兜底到免费网关
const downDecision = decide(
  [urgent, gwDsh],
  config,
  { pins: {}, downUntil: { workbuddy: now + 3600_000 } },
  now,
  fakePoolOk,
)
assert.equal(downDecision.target?.provider, 'dsh-model', '认证冷却中的线应被跳过')
assert.ok(downDecision.down?.workbuddy, '决策应携带 down 信息')
// 探针失败的线同样被跳过（lineDownProviders 从池文件读出）
console.log('== 线路健康过滤 OK')

// ---- 2d. CodeArts 实时积分解析 + 未启用线路 ----
{
  const parsed = parseCodeartsCredits({
    package: { package_name_cn: '体验版', status: 'normal' },
    start_date: '2026-12-01',
    end_date: '2027-01-02',
    metrics: [
      { name: 'usageTotalPackageCredit', package_credit_amount: 27600, package_credit_used: 9862.17, package_credit_remain: 17737.83, package_credit_expiring_amount: 3237.83 },
      { name: 'usageBasicPackageCredit', package_credit_amount: 500, package_credit_used: 0, package_credit_remain: 500 },
    ],
  })
  assert.equal(parsed.planName, '体验版')
  assert.deepEqual(parsed.total, { total: 27600, used: 9862.17, remain: 17737.83, expiring: 3237.83 })
  assert.equal(parsed.periodEnd, '2027-01-02')
  assert.equal(parseCodeartsCredits({ metrics: [] }), null, '缺积分指标应返回 null')

  // 未启用（模型目录里没有该 provider）的线路不参与调度
  const fakeOfficeAce = {
    key: 'officeace', provider: 'officeace', title: 'OfficeAce', kind: 'expiring',
    credits: 500, unit: '分', buckets: [{ amount: 500, expiresAt: now + 3600_000 }], urgency: 500,
    displayOnly: false, providerAvailable: false,
  }
  assert.equal(decide([urgent, fakeOfficeAce], config, { pins: {} }, now).target?.provider, 'workbuddy', '未启用线路不应参与调度')

  setKnownProviders(['workbuddy', 'codearts'])
  const gatedLines = collectLines(now)
  assert.equal(gatedLines.find((l) => l.key === 'officeace')?.providerAvailable, false, '目录里没有 officeace → 未启用')
  assert.equal(gatedLines.find((l) => l.key === 'agy')?.providerAvailable, false, '目录里没有 agy → 未启用')
  assert.equal(gatedLines.find((l) => l.key === 'codearts')?.providerAvailable, true, '目录里有 codearts → 可用')
  setKnownProviders(null)
}
console.log('== CodeArts 积分解析 / 未启用线路 OK')

// ---- 3. 烧钱模型启发式 ----
assert.equal(pickBurnModel(['glm-5.3', 'deepseek-v4.1-flash', 'kimi-k3-pro']), 'deepseek-v4.1-flash')
assert.equal(pickBurnModel(['hy4flash', 'hy4max']), 'hy4flash')
assert.equal(pickBurnModel([]), null)
console.log('== 烧钱模型启发式 OK')

// ---- 3b. 网关模型选择：健康优先，再便宜档 ----
assert.equal(
  pickGatewayModel('dsh-model', ['siliconflow/x/broken-model', 'siliconflow/Qwen/Qwen3-8B', 'siliconflow/deepseek-ai/DeepSeek-V4-Flash'], gwDsh.gateway),
  'siliconflow/deepseek-ai/DeepSeek-V4-Flash',
  'dsh-model 应在已验证模型里选便宜档，剔除损坏（localeCompare 大小写不敏感）',
)
assert.equal(
  pickGatewayModel('our-free-model', ['beam-free', 'big-pickle', 'deepseek-v4.1-flash-free'], gwOfm.gateway),
  'deepseek-v4.1-flash-free',
  'OFM 应在可用模型里选便宜档',
)
assert.equal(
  pickGatewayModel('our-free-model', ['dsh-model/anything-else'], gwOfm.gateway),
  'dsh-model/anything-else',
  '无健康匹配时回退全量目录',
)
assert.equal(pickGatewayModel('dsh-model', [], gwDsh.gateway), null, '空目录应返回 null')
console.log('== 网关模型选择 OK')

// ---- 3c. 免费网关按子 provider 拆分：每个子供应商单独成线、独立统计 ----
{
  const gws = lines.filter((l) => l.kind === 'gateway')
  const keys = gws.map((g) => g.key)
  assert.equal(new Set(keys).size, keys.length, '子 provider 线路不应重名')
  assert.ok(keys.includes('dsh-model-free') && keys.includes('dsh-model-siliconflow') && keys.includes('our-free-model') && keys.includes('our-free-model-region'))
  assert.ok(!keys.includes('dsh-model') && !keys.includes('workbuddy'), '不应再产生合并网关线或无关线路')
  const sf = gws.find((g) => g.key === 'dsh-model-siliconflow')
  assert.deepEqual(sf.gateway.verified, ['siliconflow/Qwen/Qwen2.5-7B-Instruct', 'siliconflow/deepseek-ai/DeepSeek-V3'], 'dsh-model 健康数据只统计本子供应商目录内的模型')
  assert.equal(sf.title, '硅基流动 SiliconFlow', '标题取模型目录 provider group name')
  const main = gws.find((g) => g.key === 'our-free-model')
  const region = gws.find((g) => g.key === 'our-free-model-region')
  assert.ok(main.detail.includes('/3 个可用'), 'OFM 主线路独立统计自己的模型')
  assert.ok(region.detail.includes('区域受限 1/1'), 'OFM 区域线路独立统计')
  assert.equal(gatewayFamily('dsh-model-siliconflow'), 'dsh-model')
  assert.equal(gatewayFamily('dsh-model'), 'dsh-model')
  assert.equal(gatewayFamily('our-free-model-region'), 'our-free-model')
  assert.equal(gatewayFamily('workbuddy'), null)
}
console.log('== 网关子供应商拆分 OK')

// ---- 3d. 分层到期压力（A）+ 实际燃烧速率风险（B） ----
{
  const t = now
  const layered = {
    key: 'layered', provider: 'workbuddy', title: '分层测试', kind: 'expiring',
    credits: 300, unit: '分', displayOnly: false,
    buckets: [
      { amount: 100, expiresAt: t + 10 * 3600_000 },
      { amount: 100, expiresAt: t + 100 * 3600_000 },
      { amount: 100, expiresAt: t + 1000 * 3600_000 },
    ],
  }
  computeLineMetrics(layered, t, { burnRates: {} }, { burnSamples: {} })
  assert.equal(layered.pressure, 10, '分层压力 = max(100/10, 200/100, 300/1000)=10')
  assert.equal(layered.urgency, 11.1, '旧 urgency 仅作兼容展示（10+1+0.1）')
  assert.equal(layered.atRisk, 300, '无燃烧速率时可作废额度 = 全部到期额度')
  assert.equal(layered.deficit, 10)
  computeLineMetrics(layered, t, { burnRates: { layered: 15 } }, {})
  assert.equal(layered.burnRate, 15)
  assert.equal(layered.burnRateSource, 'config')
  assert.equal(layered.atRisk, 0, '燃烧速率 15 > 压力 10 → 可按期烧完，无风险')
  assert.equal(layered.deficit, 0)
  // 实测燃烧速率：只统计连续活跃（调度目标）区间
  const sampleState = {
    lastTarget: 'workbuddy',
    burnSamples: {
      workbuddy: [
        { t: t - 3 * 3600_000, c: 1200, a: 1 },
        { t: t - 2 * 3600_000, c: 1000, a: 0 },
        { t: t - 1 * 3600_000, c: 800, a: 1 },
        { t, c: 600, a: 1 },
      ],
    },
  }
  assert.ok(Math.abs(measuredBurnRate('workbuddy', sampleState, t) - 200) < 0.01, '活跃 1h 消耗 200 → 200 分/时')
  // 采样器：基线/活跃标记/5 分钟后的真实消耗估算
  const st = { lastTarget: 'workbuddy', burnSamples: {} }
  const wbLine = { key: 'workbuddy', provider: 'workbuddy', kind: 'expiring', displayOnly: false, credits: 1000 }
  assert.equal(recordBurnSamples(t, [wbLine], st), true)
  assert.equal(st.burnSamples.workbuddy[0].a, 1)
  wbLine.credits = 900
  recordBurnSamples(t + 5 * 60_000, [wbLine], st)
  assert.ok(Math.abs(measuredBurnRate('workbuddy', st, t + 5 * 60_000) - 1200) < 0.01, '5 分钟耗 100 → 1200 分/时')
  st.lastTarget = 'codearts'
  recordBurnSamples(t + 5 * 60_000 + 1000, [wbLine], st)
  assert.equal(st.burnSamples.workbuddy.at(-1).a, 0, '切换目标后旧线立即打回非活跃')
  // decide：按缺口排序；缺口接近才轮换；全无风险时保留当前线（不切免费兜底）
  const risky = {
    key: 'workbuddy', provider: 'workbuddy', title: '工作线', kind: 'expiring', credits: 100, unit: '分', displayOnly: false,
    buckets: [{ amount: 100, expiresAt: t + 3600_000 }],
  }
  const far = {
    key: 'codearts', provider: 'codearts', title: '远期线', kind: 'expiring', credits: 1000, unit: '分', displayOnly: false,
    buckets: [{ amount: 1000, expiresAt: t + 100 * 3600_000 }],
  }
  const ranked = decide([risky, far], { ...DEFAULTS, burnRates: {} }, { pins: {} }, t)
  assert.equal(ranked.target.provider, 'workbuddy', '缺口 100 分/时 > 10 分/时，按缺口优先而不是总额')
  const safe = decide(
    [risky, far],
    { ...DEFAULTS, burnRates: { workbuddy: 200, codearts: 20 } },
    { pins: {}, lastTarget: 'codearts' },
    t,
  )
  assert.equal(safe.target.provider, 'codearts', '两条线均无到期风险时保持当前线，不切免费网关')
  assert.ok(safe.target.atRisk === 0 && safe.target.deficit === 0)
  const measuredState = {
    pins: {},
    lastTarget: 'workbuddy',
    burnSamples: {
      workbuddy: [
        { t: t - 2 * 3600_000, c: 300, a: 1 },
        { t: t - 1 * 3600_000, c: 250, a: 1 },
      ],
    },
  }
  const measuredDecision = decide([risky, far], { ...DEFAULTS }, measuredState, t)
  assert.equal(measuredDecision.target.provider, 'workbuddy', '使用实测燃烧速率参与风险计算')
  assert.equal(measuredDecision.target.burnRate, 50, '实测燃烧速率 50 分/时')
  console.log('== 到期压力 + 燃烧速率风险 OK')
}

// ---- 4. mock ctx 跑 apply（临时 HOME，不碰真实状态文件） ----
const fakeHome = mkdtempSync(join(tmpdir(), 'credit-router-test-'))
const prevHome = process.env.USERPROFILE
process.env.USERPROFILE = fakeHome
// os.homedir() 在 Windows 读 USERPROFILE；重新 import 才生效，这里只验证不崩。

const calls = []
// 假 llm 服务：记录 registerAdapter/replace，resolveModelInfo 返回固定能力，
// stream 记录收到的 options 并产出可断言的 chunk 序列
const llmCalls = []
const fakeLlm = {
  registerAdapter(routes, adapter) {
    // 复刻宿主 prepareRoutes 的无条件调用面（_llmhost/index.js prepareRoutes + 计量路径）：
    // 适配器缺 providerRetryPolicy/imageRequestPricing/imageRequestTarget 任一方法，插件加载即崩
    for (const provider of routes) {
      const info = adapter.providerInfo(provider)
      if (info.id !== provider || typeof info.name !== 'string' || info.name.length === 0) {
        throw new Error(`bad providerInfo for "${provider}"`)
      }
      adapter.providerRetryPolicy(provider)
      adapter.imageRequestPricing(provider, 'auto')
      adapter.imageRequestTarget(provider, 'auto', { width: 1, height: 1, bytes: 4 })
    }
    llmCalls.push({ kind: 'register', routes })
    return { replace(next) { llmCalls.push({ kind: 'replace', routes: next }) } }
  },
  async resolveModelInfo(provider, model) {
    return {
      provider, id: model, name: model,
      inputModalities: ['text', 'image'],
      context: { contextWindow: 65536 },
      defaultMaxTokens: 4096,
      reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
    }
  },
  async *stream(options) {
    llmCalls.push({ kind: 'stream', options })
    yield { type: 'text-delta', text: `echo:${options.provider}/${options.model}` }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}
const makeCtx = () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {} },
  llm: fakeLlm,
  handlers: {},
  on(evt, fn) { (this.handlers[evt] ??= []).push(fn) },
  setInterval() { return () => {} },
  setTimeout(fn, ms) { calls.push({ kind: 'boot', fn, ms }); return () => {} },
  effect(fn) { const disposer = fn(); return () => disposer?.() },
  inject(deps, cb) {
    calls.push({ kind: 'inject', deps })
    if (deps.includes('modelController')) {
      cb({
        modelController: { catalog: async () => ({ groups: [{ provider: 'workbuddy', models: [{ id: 'hy4flash' }] }] }) },
        agentDefaultModel: { saveSelection: async (sel) => calls.push({ kind: 'saveSelection', sel }) },
        sessionController: {
          list: async () => ({ items: [{ sessionId: 's1', running: false, blank: false, updatedAt: now - 3 * 3600_000 }] }),
          selectModel: async (req) => calls.push({ kind: 'selectModel', req }),
        },
      })
    }
    if (deps.includes('webServer')) {
      cb({
        webServer: {
          register: ({ path, handler }) => {
            calls.push({ kind: 'route', path })
            return () => {}
          },
        },
      })
    }
  },
})
const ctx = makeCtx()
apply(ctx, {})
assert.equal(name, 'dsh-credit-router')
assert.deepEqual(inject, ['llm', 'timer'])
const boot = calls.find((c) => c.kind === 'boot')
assert.ok(boot, '服务注入后应安排启动 reconcile')
// auto 代理路由应已注册
assert.ok(
  llmCalls.some((c) => c.kind === 'register' && c.routes.length === 1 && c.routes[0] === PROXY_ROUTE),
  'apply() 应向 llm 服务注册 credit-router 路由',
)
// 手动触发 boot → reconcile（临时 HOME 下没有数据文件，应安全返回）
await boot.fn()
// pre-step 跟踪
const preStep = ctx.handlers['agent/pre-step']?.[0]
assert.ok(preStep, '应注册 agent/pre-step 监听')
preStep({ agent: { sessionId: 's1' }, modelSelection: { provider: 'workbuddy', model: 'hy4flash' } })
preStep({ agent: { sessionId: 's1' }, modelSelection: { provider: 'codearts', model: 'glm-5.3' } })
// cordis waterfall 语义：监听器必须把 next() 的返回值传播出去，否则整条链返回 undefined
{
  const sentinel = { kind: 'enter' }
  const returned = preStep({ agent: { sessionId: 's1' }, modelSelection: { provider: 'codearts', model: 'glm-5.3' } }, () => sentinel)
  assert.deepEqual(returned, sentinel, 'pre-step 监听器必须 return next() 的返回值')
}
console.log('== mock apply 流程 OK，路由：', calls.filter((c) => c.kind === 'route').map((c) => c.path))

// ---- 5. auto 代理适配器（stub resolveTarget，确定性） ----
{
  const adapter = createProxyAdapter({
    getConfig: () => ({ proxyRoute: true }),
    resolveTarget: () => ({ provider: 'workbuddy', model: 'hy4flash' }),
    llm: fakeLlm,
  })
  // providerInfo / listModels 形状
  assert.equal(adapter.providerInfo(PROXY_ROUTE).id, PROXY_ROUTE)
  const models = await adapter.listModels(PROXY_ROUTE)
  assert.equal(models.length, 1)
  assert.equal(models[0].id, PROXY_MODEL)
  assert.equal(models[0].provider, PROXY_ROUTE)
  // 关闭开关 → 目录为空
  const off = createProxyAdapter({ getConfig: () => ({ proxyRoute: false }), resolveTarget: () => null, llm: fakeLlm })
  assert.deepEqual(await off.listModels(PROXY_ROUTE), [])
  // prepareCall 镜像目标线能力并绑定流
  const prepared = await adapter.prepareCall(PROXY_ROUTE, PROXY_MODEL)
  assert.equal(prepared.model.id, PROXY_MODEL)
  assert.equal(prepared.model.provider, PROXY_ROUTE)
  assert.equal(prepared.model.context.contextWindow, 65536, '上下文窗口应镜像目标线')
  assert.equal(prepared.model.defaultMaxTokens, 4096)
  assert.ok(prepared.model.reasoning?.efforts?.length, '推理档位应镜像目标线')
  // resolveModel 返回同一份元数据
  const info = await adapter.resolveModel(PROXY_ROUTE, PROXY_MODEL)
  assert.equal(info.id, PROXY_MODEL)
  // 流转发：provider/model 改写成目标线，chunk 原样中继
  const chunks = []
  for await (const chunk of prepared.stream({ provider: PROXY_ROUTE, model: PROXY_MODEL, messages: [] })) chunks.push(chunk)
  const relayed = llmCalls.find((c) => c.kind === 'stream')
  assert.ok(relayed, '应调用 llm.stream')
  assert.equal(relayed.options.provider, 'workbuddy')
  assert.equal(relayed.options.model, 'hy4flash')
  assert.deepEqual(chunks.map((c) => c.text ?? c.type), ['echo:workbuddy/hy4flash', 'finish'])
  // 非法模型 / 无目标 / 递归目标 → 抛错
  await assert.rejects(adapter.prepareCall(PROXY_ROUTE, 'other-model'))
  const noTarget = createProxyAdapter({ getConfig: () => ({}), resolveTarget: () => null, llm: fakeLlm })
  await assert.rejects(noTarget.prepareCall(PROXY_ROUTE, PROXY_MODEL))
  const recurse = createProxyAdapter({ getConfig: () => ({}), resolveTarget: () => ({ provider: PROXY_ROUTE, model: PROXY_MODEL }), llm: fakeLlm })
  await assert.rejects(recurse.prepareCall(PROXY_ROUTE, PROXY_MODEL))
  // 镜像失败 → 保守默认能力
  const badLlm = { ...fakeLlm, resolveModelInfo: async () => { throw new Error('nope') } }
  const fallbackAdapter = createProxyAdapter({ getConfig: () => ({}), resolveTarget: () => ({ provider: 'x', model: 'm' }), llm: badLlm })
  const fb = await fallbackAdapter.prepareCall(PROXY_ROUTE, PROXY_MODEL)
  assert.equal(fb.model.context.contextWindow, 131072)
  assert.ok(!fb.model.reasoning, '镜像失败时不声明推理档位')

  // 认证失败自动换线：第一条线 401 → 冷却标记 + 换第二条线重试成功
  const failLlm = {
    resolveModelInfo: async () => ({ inputModalities: ['text'], context: { contextWindow: 8192 } }),
    stream: async function* (options) {
      if (options.provider === 'dead-line') throw new Error('HTTP 401 Authorization Required')
      yield { type: 'text', text: 'from:' + options.provider }
    },
  }
  const downCalls = []
  let resolveCount = 0
  const failAdapter = createProxyAdapter({
    getConfig: () => ({}),
    resolveTarget: () =>
      resolveCount++ === 0 ? { provider: 'dead-line', model: 'm1' } : { provider: 'good-line', model: 'm2' },
    llm: failLlm,
    markDown: (p) => downCalls.push(p),
  })
  const fp = await failAdapter.prepareCall(PROXY_ROUTE, PROXY_MODEL)
  const fchunks = []
  for await (const c of fp.stream({ messages: [] })) fchunks.push(c)
  assert.deepEqual(downCalls, ['dead-line'], '认证失败应标记冷却')
  assert.deepEqual(fchunks.map((c) => c.text), ['from:good-line'], '应自动换线拿到输出')

  // 非认证错误原样抛出，不换线
  const errLlm = {
    resolveModelInfo: async () => ({}),
    stream: async function* () {
      throw new Error('HTTP 500 Internal Server Error')
    },
  }
  const errAdapter = createProxyAdapter({
    getConfig: () => ({}),
    resolveTarget: () => ({ provider: 'x', model: 'm' }),
    llm: errLlm,
    markDown: (p) => downCalls.push(p),
  })
  const ep = await errAdapter.prepareCall(PROXY_ROUTE, PROXY_MODEL)
  await assert.rejects(async () => {
    for await (const c of ep.stream({ messages: [] })) void c
  }, /500/)
  assert.deepEqual(downCalls, ['dead-line'], '非认证错误不触发冷却')

  // 已产出 chunk 后认证失败：冷却但不换线（避免重复输出）
  const midLlm = {
    resolveModelInfo: async () => ({}),
    stream: async function* () {
      yield { type: 'text', text: 'partial' }
      throw new Error('401 invalid_api_key')
    },
  }
  const midAdapter = createProxyAdapter({
    getConfig: () => ({}),
    resolveTarget: () => ({ provider: 'mid-line', model: 'm' }),
    llm: midLlm,
    markDown: (p) => downCalls.push(p),
  })
  const mp = await midAdapter.prepareCall(PROXY_ROUTE, PROXY_MODEL)
  const midChunks = []
  await assert.rejects(
    async () => {
      for await (const c of mp.stream({ messages: [] })) midChunks.push(c)
    },
    /积分路由/,
    '中途认证失败应抛带上下文的错误',
  )
  assert.deepEqual(midChunks.map((c) => c.text), ['partial'])
  assert.deepEqual(downCalls, ['dead-line', 'mid-line'], '中途失败也冷却该线')
  console.log('== auto 代理适配器 OK')
}

process.env.USERPROFILE = prevHome
try { rmSync(join(fakeHome, '.credit-router.json')) } catch {}
try { rmSync(fakeHome, { recursive: true }) } catch {}

console.log('\nALL SMOKE TESTS PASSED')
// apply() 对真实 HOME 挂了 fs.watch 保活事件循环；测试到此为止，显式退出
process.exit(0)
