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

const { collectLines, decide, pickBurnModel, pickGatewayModel, DEFAULTS, createProxyAdapter } = __test

// ---- 1. 收集器（真实文件，只读） ----
const now = Date.now()
const lines = collectLines(now)
console.log('== 收集到', lines.length, '条线')
for (const line of lines) {
  console.log(
    `  [${line.key}] ${line.title} kind=${line.kind}` +
      ` credits=${line.credits ?? '-'}${line.unit ? line.unit : ''}` +
      ` urgency=${line.urgency} displayOnly=${!!line.displayOnly}` +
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
assert.ok(gateways.length >= 1, '本机装了 dsh-model / our-free-model，应读到免费网关线')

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
assert.equal(decide([urgent, gwDsh], config, { pins: {} }, now).target?.provider, 'workbuddy', '紧急积分线优先于免费兜底')
// 关闭兜底
assert.equal(decide([gwDsh], { ...config, freeFallback: false }, { pins: {} }, now).target, null, 'freeFallback=false 时不兜底')
// 固定免费网关
assert.equal(decide([urgent, gwDsh], config, { pins: { 'dsh-model': now + 3600_000 } }, now).target?.provider, 'dsh-model', '固定免费网关应生效')
console.log('== 免费网关兜底策略 OK')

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
  console.log('== auto 代理适配器 OK')
}

process.env.USERPROFILE = prevHome
try { rmSync(join(fakeHome, '.credit-router.json')) } catch {}
try { rmSync(fakeHome, { recursive: true }) } catch {}

console.log('\nALL SMOKE TESTS PASSED')
// apply() 对真实 HOME 挂了 fs.watch 保活事件循环；测试到此为止，显式退出
process.exit(0)
