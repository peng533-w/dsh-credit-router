/**
 * lib/storage.mjs — 原子 JSON 读写、防抖串行状态落盘与过期状态清理。
 * 零外部依赖；POSIX 上强制 0o600，使用唯一临时文件防止并发 rename 竞态。
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

let tmpSeq = 0

export function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

export function readJsonSync(file, fallback = null) {
  try {
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

export function writeJsonAtomicSync(file, data, { mode = 0o600 } = {}) {
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${++tmpSeq}`
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode })
    renameSync(tmp, file)
    try { chmodSync(file, mode) } catch { /* Windows 无 POSIX 权限位 */ }
    return true
  } catch {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    return false
  }
}

export async function writeJsonAtomic(file, data, { mode = 0o600 } = {}) {
  const dir = dirname(file)
  await mkdir(dir, { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${++tmpSeq}`
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode })
    await rename(tmp, file)
    await chmod(file, mode).catch(() => {})
    return true
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

export function createDefaultState(saved = null) {
  const data = asRecord(saved)
  return {
    pins: { ...asRecord(data.pins) },
    manualOverrides: { ...asRecord(data.manualOverrides) },
    pluginSwitches: { ...asRecord(data.pluginSwitches) },
    sessionModels: { ...asRecord(data.sessionModels) },
    history: Array.isArray(data.history) ? data.history.slice(-100) : [],
    burnSamples: { ...asRecord(data.burnSamples) },
    configOverrides: { ...asRecord(data.configOverrides) },
    downUntil: { ...asRecord(data.downUntil) },
    lastTarget: typeof data.lastTarget === 'string' ? data.lastTarget : null,
    lastModel: typeof data.lastModel === 'string' ? data.lastModel : null,
  }
}

/**
 * 创建带防抖 + 异步串行队列 + 卸载同步刷盘的状态持久化器。
 */
export function createStatePersister(statePath, getState, { delayMs = 1500, logger = console } = {}) {
  let timer = null
  let dirty = false
  let chain = Promise.resolve()
  let disposed = false

  function runAsyncWrite() {
    if (!dirty) return chain
    dirty = false
    let snapshot
    try {
      snapshot = JSON.parse(JSON.stringify(getState()))
    } catch (e) {
      logger.warn?.('[credit-router] 状态序列化失败：', e?.message ?? e)
      return chain
    }
    chain = chain
      .then(() => writeJsonAtomic(statePath, snapshot))
      .catch((e) => logger.warn?.('[credit-router] 状态写入失败：', e?.message ?? e))
    return chain
  }

  function schedule() {
    dirty = true
    if (disposed || timer) return
    timer = setTimeout(() => {
      timer = null
      void runAsyncWrite()
    }, delayMs)
    timer.unref?.()
  }

  function flushSync() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (!dirty) return
    dirty = false
    const ok = writeJsonAtomicSync(statePath, getState())
    if (!ok) logger.warn?.('[credit-router] 状态同步落盘失败')
  }

  async function flush() {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    await runAsyncWrite()
    await chain
  }

  function dispose() {
    disposed = true
    flushSync()
  }

  return { schedule, flush, flushSync, dispose }
}

/**
 * 清理过期会话记录、手动保护期、认证冷却与超窗燃烧样本，避免状态文件无限膨胀。
 */
export function pruneStateData(state, { now = Date.now(), staleSessionDays = 7, burnWindowMs = 24 * 3600_000 } = {}) {
  const staleMs = Math.max(1, Number(staleSessionDays) || 7) * 24 * 3600_000
  let dirty = false

  const sessionModels = asRecord(state.sessionModels)
  for (const sid of Object.keys(sessionModels)) {
    const rec = asRecord(sessionModels[sid])
    if (!rec.at || now - Number(rec.at) > staleMs) {
      delete sessionModels[sid]
      dirty = true
    }
  }

  const manualOverrides = asRecord(state.manualOverrides)
  for (const sid of Object.keys(manualOverrides)) {
    if (!(Number(manualOverrides[sid]) > now)) {
      delete manualOverrides[sid]
      dirty = true
    }
  }

  const pins = asRecord(state.pins)
  for (const provider of Object.keys(pins)) {
    if (!(Number(pins[provider]) > now)) {
      delete pins[provider]
      dirty = true
    }
  }

  const downUntil = asRecord(state.downUntil)
  for (const provider of Object.keys(downUntil)) {
    if (!(Number(downUntil[provider]) > now)) {
      delete downUntil[provider]
      dirty = true
    }
  }

  const pluginSwitches = asRecord(state.pluginSwitches)
  for (const sid of Object.keys(pluginSwitches)) {
    if (sid === '*default') continue
    const rec = asRecord(pluginSwitches[sid])
    if (!rec.at || now - Number(rec.at) > staleMs) {
      delete pluginSwitches[sid]
      dirty = true
    }
  }

  const burnSamples = asRecord(state.burnSamples)
  for (const key of Object.keys(burnSamples)) {
    const list = burnSamples[key]
    const kept = Array.isArray(list)
      ? list.filter((s) => s && Number.isFinite(Number(s.t)) && Number.isFinite(Number(s.c)) && now - Number(s.t) <= burnWindowMs)
      : []
    if (!kept.length) {
      delete burnSamples[key]
      dirty = true
    } else if (kept.length !== list.length) {
      burnSamples[key] = kept
      dirty = true
    }
  }

  return dirty
}
