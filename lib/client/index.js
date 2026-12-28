/**
 * dsh-credit-router 客户端：设置 → 插件 状态卡片。
 *
 * 改进要点：
 * - 全部参数输入改为受控组件（与服务端配置保持同步），杜绝轮询后值陈旧；
 * - 引入请求序号守卫与卸载守卫，避免慢速轮询覆盖用户操作后的最新状态；
 * - 展示认证冷却 / 探针失败状态并提供「重置冷却」与「刷新数据」按钮；
 * - 支持大目录模型搜索过滤、烧钱模型占位提示及 burnRates 手动速率覆写；
 * - 中英文切换完整本地化（时间格式、历史记录、冷却状态）。
 *
 * @module dsh-credit-router/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-credit-router',
  factory(require) {
    const name = 'dsh-credit-router-client'
    const inject = ['slots', 'locale']

    const zh = {
      title: '积分调度器',
      subtitle: '按「分层到期压力 − 实际燃烧速率」的缺口自动切换消耗目标，减少积分浪费',
      loading: '读取积分状态…',
      error: '请求失败：{message}',
      target: '当前消耗目标',
      noTarget: '暂无调度目标（没有会到期的线）',
      burnModel: '烧钱模型',
      pickModel: '— 选择模型 —',
      filterModel: '筛选模型…',
      switchNow: '立即调度',
      switching: '调度中…',
      refresh: '刷新数据',
      refreshing: '刷新中…',
      autoSwitch: '自动调度',
      switchIdle: '切空闲会话',
      freeFallback: '免费兜底',
      proxyRoute: 'auto 代理模型',
      autoTarget: 'Auto 当前指向',
      line: '线路',
      credits: '剩余',
      urgency: '到期风险',
      riskValue: '风险 {value} {unit}',
      pressureLine: '压力 {pressure} · 燃烧 {burn} 分/时',
      pressureLineNoBurn: '压力 {pressure} · 燃烧未测得',
      deficitLine: '缺口 {deficit} 分/时',
      detail: '状态',
      actions: '操作',
      pin: '固定 4h',
      pinned: '已固定 {time}',
      unpin: '取消固定',
      cooldown: '冷却中',
      resetCooldown: '重置冷却',
      resetAllCooldown: '重置全部冷却',
      displayOnly: '展示',
      gateway: '免费兜底',
      targetBadge: '目标',
      stale: '数据过期',
      unavailable: '插件未启用',
      history: '切换历史',
      historyItem: '{time}：{from} → {to}（{model}，{count} 处）',
      config: '参数设置',
      rotationHours: '轮换周期(h)',
      minGapRatio: '轮换阈值(×)',
      graceHours: '活跃保护(h)',
      manualHours: '手动保护(h)',
      burnRateOverride: '手动燃烧速率(分/时)',
      burnRateAuto: '自动',
      save: '保存参数',
      saving: '保存中…',
      saved: '已保存',
      unsaved: '未保存',
      sessionsTracked: '跟踪 {count} 个会话',
      overrides: '{count} 个会话在手动保护期',
      empty: '还没有切换记录',
      codeartsWarn: 'CodeArts 实时积分暂不可用：{error}',
    }

    const en = {
      title: 'Credit Router',
      subtitle: 'Auto-switch burn target by deficit (layered expiry pressure − actual burn rate)',
      loading: 'Loading credit status…',
      error: 'Failed: {message}',
      target: 'Current target',
      noTarget: 'No target (nothing expiring)',
      burnModel: 'Burn model',
      pickModel: '— Select model —',
      filterModel: 'Filter models…',
      switchNow: 'Reconcile now',
      switching: 'Working…',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      autoSwitch: 'Auto switch',
      switchIdle: 'Switch idle sessions',
      freeFallback: 'Free fallback',
      proxyRoute: 'Auto proxy model',
      autoTarget: 'Auto points to',
      line: 'Line',
      credits: 'Remaining',
      urgency: 'Expiry risk',
      riskValue: 'Risk {value} {unit}',
      pressureLine: 'Pressure {pressure} · burn {burn} c/h',
      pressureLineNoBurn: 'Pressure {pressure} · burn unmeasured',
      deficitLine: 'Deficit {deficit} c/h',
      detail: 'Status',
      actions: 'Actions',
      pin: 'Pin 4h',
      pinned: 'Pinned {time}',
      unpin: 'Unpin',
      cooldown: 'Cooldown',
      resetCooldown: 'Reset',
      resetAllCooldown: 'Reset cooldowns',
      displayOnly: 'Info',
      gateway: 'Free fallback',
      targetBadge: 'Target',
      stale: 'Stale data',
      unavailable: 'Plugin not enabled',
      history: 'Switch history',
      historyItem: '{time}: {from} -> {to} ({model}, {count} updated)',
      config: 'Settings',
      rotationHours: 'Rotation (h)',
      minGapRatio: 'Rotation gap (×)',
      graceHours: 'Grace (h)',
      manualHours: 'Manual guard (h)',
      burnRateOverride: 'Burn rate override (c/h)',
      burnRateAuto: 'Auto',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      unsaved: 'Unsaved',
      sessionsTracked: 'Tracking {count} sessions',
      overrides: '{count} sessions under manual guard',
      empty: 'No switches yet',
      codeartsWarn: 'CodeArts live balance unavailable: {error}',
    }

    const style = {
      card: {
        border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.25))',
        borderRadius: 10,
        padding: '14px 16px',
        marginTop: 12,
        fontSize: 'var(--dsh-content-font-size-secondary, 13px)',
        lineHeight: 1.6,
      },
      titleRow: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      title: { fontWeight: 600, fontSize: 15, margin: 0 },
      subtitle: { color: 'var(--dsw-alias-label-tertiary, #888)', margin: '2px 0 10px' },
      banner: {
        display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10,
        padding: '8px 12px', marginBottom: 10, borderRadius: 8,
        background: 'var(--dsw-alias-fill-tertiary, rgba(128,128,128,.08))',
      },
      bannerTarget: { fontWeight: 600 },
      bannerReason: { color: 'var(--dsw-alias-label-tertiary, #888)' },
      warnBar: {
        padding: '6px 10px', marginBottom: 8, borderRadius: 6, fontSize: 12,
        background: 'rgba(200,140,40,.12)', color: 'var(--dsw-alias-label-primary, inherit)',
      },
      tableWrap: { width: '100%', overflowX: 'auto' },
      table: { width: '100%', borderCollapse: 'collapse' },
      th: { textAlign: 'left', padding: '4px 8px', borderBottom: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.25))', fontWeight: 500, whiteSpace: 'nowrap' },
      td: { padding: '5px 8px', verticalAlign: 'top' },
      badge: {
        display: 'inline-block', padding: '0 6px', borderRadius: 6, fontSize: 12,
        background: 'var(--dsw-alias-fill-secondary, rgba(128,128,128,.15))',
      },
      badgeTarget: { background: 'rgba(64,160,64,.18)', color: 'var(--dsw-alias-label-primary, inherit)', fontWeight: 600 },
      badgePin: { background: 'rgba(200,140,40,.18)' },
      badgeDown: { background: 'rgba(192,57,43,.16)', color: '#c0392b' },
      button: {
        padding: '2px 10px', borderRadius: 6, cursor: 'pointer', fontSize: 12,
        border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.4))',
        background: 'transparent', color: 'inherit',
      },
      buttonPrimary: { background: 'var(--dsw-alias-fill-tertiary, rgba(128,128,128,.15))' },
      select: { padding: '1px 4px', borderRadius: 6, fontSize: 12, maxWidth: 200 },
      input: { width: 58, padding: '1px 4px', borderRadius: 6, fontSize: 12 },
      searchInput: { width: 100, padding: '1px 5px', borderRadius: 6, fontSize: 12 },
      muted: { color: 'var(--dsw-alias-label-tertiary, #888)' },
      section: { marginTop: 12, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 },
      row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, marginTop: 6 },
      label: { display: 'inline-flex', alignItems: 'center', gap: 4 },
      historyItem: { color: 'var(--dsw-alias-label-secondary, inherit)', padding: '1px 0', fontSize: 12 },
      error: { color: '#c0392b' },
      ok: { color: '#2e7d32', fontSize: 12 },
      dirty: { color: '#b45309', fontSize: 12 },
    }

    function fmtTime(ts, isEn) {
      if (!ts) return '-'
      try {
        return new Date(ts).toLocaleString(isEn ? 'en-US' : 'zh-CN', { hour12: false })
      } catch {
        return String(ts)
      }
    }

    function CreditRouterCard({ React, t }) {
      const [status, setStatus] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState('')
      const [noteErr, setNoteErr] = React.useState(false)
      const [draft, setDraft] = React.useState(null)
      const [dirty, setDirty] = React.useState(false)
      const [filters, setFilters] = React.useState({})
      const seqRef = React.useRef(0)
      const aliveRef = React.useRef(true)

      const isEn = t('save') === 'Save'

      const syncDraftFrom = React.useCallback((cfg) => {
        if (!cfg) return
        setDraft({
          rotationHours: String(cfg.rotationHours ?? 6),
          minGapRatio: String(cfg.minGapRatio ?? 1.5),
          graceHours: String(cfg.graceHours ?? 1),
          manualOverrideHours: String(cfg.manualOverrideHours ?? 4),
        })
        setDirty(false)
      }, [])

      const load = React.useCallback(async () => {
        const mySeq = ++seqRef.current
        try {
          const response = await fetch('/api/credit-router/status')
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const data = await response.json()
          if (!aliveRef.current || mySeq !== seqRef.current) return
          setStatus(data)
          if (!dirty && data?.config) syncDraftFrom(data.config)
        } catch (error) {
          if (!aliveRef.current || mySeq !== seqRef.current) return
          setStatus((prev) => prev?.lines ? prev : { error: String(error?.message ?? error) })
          setNoteErr(true)
          setNote(t('error', { message: String(error?.message ?? error) }))
        }
      }, [dirty, syncDraftFrom, t])

      React.useEffect(() => {
        aliveRef.current = true
        void load()
        const timer = setInterval(() => { void load() }, 30_000)
        return () => {
          aliveRef.current = false
          clearInterval(timer)
        }
      }, [load])

      const post = React.useCallback(async (path, body, resetDraft = false) => {
        const mySeq = ++seqRef.current
        setBusy(true)
        setNote('')
        setNoteErr(false)
        try {
          const response = await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body ?? {}),
          })
          const data = await response.json().catch(() => ({}))
          if (!aliveRef.current || mySeq !== seqRef.current) return
          if (!response.ok || data.error) {
            setNoteErr(true)
            setNote(t('error', { message: data.error || `HTTP ${response.status}` }))
            return
          }
          if (data.status) {
            setStatus(data.status)
            if (resetDraft && data.status.config) syncDraftFrom(data.status.config)
          } else {
            void load()
          }
          if (data.result?.errors?.length) {
            setNoteErr(true)
            setNote(t('error', { message: data.result.errors[0] }))
          } else if (data.ok) {
            setNoteErr(false)
            setNote(t('saved'))
          }
        } catch (error) {
          if (!aliveRef.current || mySeq !== seqRef.current) return
          setNoteErr(true)
          setNote(t('error', { message: String(error?.message ?? error) }))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }, [load, syncDraftFrom, t])

      if (!status) return React.createElement('div', { style: style.card, role: 'status' }, t('loading'))
      if (status.error && !status.lines) {
        return React.createElement('div', { style: style.card, role: 'alert' },
          React.createElement('span', { style: style.error }, t('error', { message: status.error })),
        )
      }

      const config = status.config ?? {}
      const lines = status.lines ?? []
      const catalog = status.catalog ?? { providers: [], modelsByProvider: {} }
      const pins = status.pins ?? {}
      const down = status.down ?? {}
      const now = status.now ?? Date.now()
      const burnModels = { ...(config.burnModels ?? {}) }
      const burnRates = { ...(config.burnRates ?? {}) }
      const hasDown = Object.keys(down).length > 0

      const curDraft = draft ?? {
        rotationHours: String(config.rotationHours ?? 6),
        minGapRatio: String(config.minGapRatio ?? 1.5),
        graceHours: String(config.graceHours ?? 1),
        manualOverrideHours: String(config.manualOverrideHours ?? 4),
      }

      const toggle = (key) => post('/api/credit-router/config', { [key]: !config[key] })
      const setField = (key, value) => {
        setDraft((prev) => ({ ...(prev ?? curDraft), [key]: value }))
        setDirty(true)
      }
      const saveDraft = () => {
        const patch = {
          rotationHours: Number(curDraft.rotationHours),
          minGapRatio: Math.max(1, Number(curDraft.minGapRatio)),
          graceHours: Number(curDraft.graceHours),
          manualOverrideHours: Number(curDraft.manualOverrideHours),
        }
        if (Object.values(patch).some((v) => !Number.isFinite(v) || v < 0)) {
          setNoteErr(true)
          setNote(t('error', { message: 'invalid numeric config' }))
          return
        }
        void post('/api/credit-router/config', patch, true)
      }
      const saveBurnRate = (key, raw) => {
        const next = { ...burnRates }
        const trimmed = String(raw ?? '').trim()
        if (!trimmed) {
          delete next[key]
        } else {
          const num = Number(trimmed)
          if (!Number.isFinite(num) || num < 0) return
          next[key] = num
        }
        void post('/api/credit-router/config', { burnRates: next })
      }

      const header = React.createElement('div', { style: style.titleRow },
        React.createElement('div', null,
          React.createElement('h3', { style: style.title }, t('title')),
          React.createElement('div', { style: style.subtitle }, t('subtitle')),
        ),
        React.createElement('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
          hasDown ? React.createElement('button', {
            type: 'button',
            style: style.button,
            disabled: busy,
            onClick: () => post('/api/credit-router/reset-cooldown', {}),
          }, t('resetAllCooldown')) : null,
          React.createElement('button', {
            type: 'button',
            style: style.button,
            disabled: busy,
            onClick: () => post('/api/credit-router/refresh', {}),
          }, busy ? t('refreshing') : t('refresh')),
        ),
      )

      const banner = React.createElement('div', { style: style.banner },
        React.createElement('span', null, `${t('target')}：`),
        React.createElement('span', { style: style.bannerTarget }, status.targetTitle ?? t('noTarget')),
        status.reason ? React.createElement('span', { style: style.bannerReason }, `（${status.reason}）`) : null,
        status.burn?.model ? React.createElement('span', { style: style.bannerReason }, `${t('burnModel')}：${status.burn.provider}/${status.burn.model}`) : null,
        React.createElement('button', {
          type: 'button',
          style: { ...style.button, ...style.buttonPrimary },
          disabled: busy,
          onClick: () => post('/api/credit-router/switch-now'),
        }, busy ? t('switching') : t('switchNow')),
        React.createElement('label', { style: style.label },
          React.createElement('input', { type: 'checkbox', checked: !!config.autoSwitch, onChange: () => toggle('autoSwitch') }),
          t('autoSwitch'),
        ),
        React.createElement('label', { style: style.label },
          React.createElement('input', { type: 'checkbox', checked: !!config.switchIdleSessions, onChange: () => toggle('switchIdleSessions') }),
          t('switchIdle'),
        ),
        React.createElement('label', { style: style.label },
          React.createElement('input', { type: 'checkbox', checked: config.freeFallback !== false, onChange: () => toggle('freeFallback') }),
          t('freeFallback'),
        ),
        React.createElement('label', { style: style.label },
          React.createElement('input', { type: 'checkbox', checked: config.proxyRoute !== false, onChange: () => toggle('proxyRoute') }),
          t('proxyRoute'),
        ),
        status.proxy?.enabled && status.proxy?.target
          ? React.createElement('span', { style: style.muted }, `${t('autoTarget')}：${status.proxy.target.provider}/${status.proxy.target.model}`)
          : null,
        React.createElement('span', { style: style.muted }, t('sessionsTracked', { count: status.sessionsTracked ?? 0 })),
        status.overrides?.length ? React.createElement('span', { style: style.muted }, t('overrides', { count: status.overrides.length })) : null,
      )

      const warnBar = status.codeartsError
        ? React.createElement('div', { style: style.warnBar, role: 'status' }, t('codeartsWarn', { error: status.codeartsError }))
        : null

      const table = React.createElement('div', { style: style.tableWrap },
        React.createElement('table', { style: style.table },
          React.createElement('thead', null, React.createElement('tr', null,
            React.createElement('th', { style: style.th }, t('line')),
            React.createElement('th', { style: style.th }, t('credits')),
            React.createElement('th', { style: style.th }, t('urgency')),
            React.createElement('th', { style: style.th }, t('detail')),
            React.createElement('th', { style: style.th }, t('actions')),
          )),
          React.createElement('tbody', null, lines.map((line) => {
            const isTarget = status.target === line.provider
            const pinnedUntil = Number(pins[line.provider]) || 0
            const pinned = pinnedUntil > now
            const downReason = down[line.provider] || down[`${line.provider}-global`] || ''
            const models = catalog.modelsByProvider?.[line.provider] ?? catalog.modelsByProvider?.[`${line.provider}-global`] ?? []
            const currentBurn = burnModels[line.provider] ?? (isTarget ? status.burn?.model : '')
            const kw = String(filters[line.key] ?? '').trim().toLowerCase()
            const filtered = kw ? models.filter((m) => m.toLowerCase().includes(kw)) : models
            let shownModels = filtered.length > 300 ? filtered.slice(0, 300) : filtered
            if (currentBurn && models.includes(currentBurn) && !shownModels.includes(currentBurn)) {
              shownModels = [currentBurn, ...shownModels.slice(0, 299)]
            }
            return React.createElement('tr', { key: line.key },
              React.createElement('td', { style: style.td },
                React.createElement('strong', null, line.title), ' ',
                isTarget ? React.createElement('span', { style: { ...style.badge, ...style.badgeTarget } }, t('targetBadge')) : null,
                pinned ? React.createElement('span', { style: { ...style.badge, ...style.badgePin, marginLeft: 4 } }, t('pinned', { time: fmtTime(pinnedUntil, isEn) })) : null,
                downReason ? React.createElement('span', { style: { ...style.badge, ...style.badgeDown, marginLeft: 4 }, title: downReason }, t('cooldown')) : null,
              ),
              React.createElement('td', { style: { ...style.td, whiteSpace: 'nowrap' } },
                line.credits === null || line.credits === undefined ? '-' : `${Math.round(line.credits)} ${line.unit ?? ''}`,
              ),
              React.createElement('td', { style: style.td },
                line.kind === 'gateway'
                  ? React.createElement('span', { style: style.badge }, t('gateway'))
                  : line.displayOnly ? React.createElement('span', { style: style.muted }, t('displayOnly'))
                  : React.createElement('span', null,
                      React.createElement('div', { style: (line.atRisk ?? 0) > 0 ? null : style.muted },
                        t('riskValue', { value: Math.round(line.atRisk ?? 0), unit: line.unit ?? '' })),
                      React.createElement('div', { style: { ...style.muted, whiteSpace: 'nowrap' } },
                        line.burnRateSource === 'none'
                          ? t('pressureLineNoBurn', { pressure: line.pressure ?? line.urgency ?? 0 })
                          : t('pressureLine', { pressure: line.pressure ?? line.urgency ?? 0, burn: line.burnRate ?? 0 })),
                      (line.deficit ?? 0) > 0
                        ? React.createElement('div', { style: { ...style.muted, whiteSpace: 'nowrap' } }, t('deficitLine', { deficit: line.deficit ?? 0 }))
                        : null,
                      React.createElement('div', { style: { ...style.muted, marginTop: 2, fontSize: 11 } },
                        `${t('burnRateOverride')}: `,
                        React.createElement('input', {
                          style: { ...style.input, width: 48, fontSize: 11 },
                          type: 'number',
                          min: 0,
                          placeholder: t('burnRateAuto'),
                          defaultValue: burnRates[line.key] ?? burnRates[line.provider] ?? '',
                          onBlur: (e) => {
                            const prev = String(burnRates[line.key] ?? burnRates[line.provider] ?? '')
                            if (e.target.value !== prev) saveBurnRate(line.key, e.target.value)
                          },
                        }),
                      ),
                    ),
              ),
              React.createElement('td', { style: style.td },
                downReason
                  ? React.createElement('span', { style: style.error }, downReason)
                  : line.providerAvailable === false
                    ? React.createElement('span', { style: style.muted }, t('unavailable'))
                    : React.createElement('span', { style: line.stale ? style.error : null, title: line.updatedAt ? fmtTime(line.updatedAt, isEn) : '' }, line.stale ? t('stale') : (line.detail ?? '')),
              ),
              React.createElement('td', { style: style.td },
                line.displayOnly ? null : React.createElement('span', { style: { display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                  models.length > 20 ? React.createElement('input', {
                    style: style.searchInput,
                    type: 'search',
                    placeholder: t('filterModel'),
                    value: filters[line.key] ?? '',
                    onChange: (e) => setFilters((prev) => ({ ...prev, [line.key]: e.target.value })),
                  }) : null,
                  models.length ? React.createElement('select', {
                    style: style.select,
                    'aria-label': `${line.title} ${t('burnModel')}`,
                    value: currentBurn ?? '',
                    onChange: (event) => {
                      if (event.target.value) void post('/api/credit-router/burn-model', { provider: line.provider, model: event.target.value })
                    },
                  },
                  React.createElement('option', { value: '' }, t('pickModel')),
                  shownModels.map((m) => React.createElement('option', { key: m, value: m }, m))) : null,
                  React.createElement('button', {
                    type: 'button',
                    style: style.button,
                    disabled: busy,
                    onClick: () => post('/api/credit-router/pin', pinned ? { provider: line.provider, clear: true } : { provider: line.provider, hours: 4 }),
                  }, pinned ? t('unpin') : t('pin')),
                  down[line.provider] ? React.createElement('button', {
                    type: 'button',
                    style: style.button,
                    disabled: busy,
                    onClick: () => post('/api/credit-router/reset-cooldown', { provider: line.provider }),
                  }, t('resetCooldown')) : null,
                ),
              ),
            )
          })),
        ),
      )

      const configRow = React.createElement('div', null,
        React.createElement('div', { style: style.section },
          t('config'),
          busy ? React.createElement('span', { style: style.muted }, t('saving'))
            : dirty ? React.createElement('span', { style: style.dirty }, `● ${t('unsaved')}`)
            : null,
        ),
        React.createElement('div', { style: style.row },
          React.createElement('label', { style: style.label }, `${t('rotationHours')} `, React.createElement('input', {
            style: style.input, type: 'number', min: 0, max: 168, value: curDraft.rotationHours,
            onChange: (e) => setField('rotationHours', e.target.value),
          })),
          React.createElement('label', { style: style.label }, `${t('minGapRatio')} `, React.createElement('input', {
            style: style.input, type: 'number', min: 1, max: 100, step: 0.1, value: curDraft.minGapRatio,
            onChange: (e) => setField('minGapRatio', e.target.value),
          })),
          React.createElement('label', { style: style.label }, `${t('graceHours')} `, React.createElement('input', {
            style: style.input, type: 'number', min: 0, max: 168, value: curDraft.graceHours,
            onChange: (e) => setField('graceHours', e.target.value),
          })),
          React.createElement('label', { style: style.label }, `${t('manualHours')} `, React.createElement('input', {
            style: style.input, type: 'number', min: 0, max: 720, value: curDraft.manualOverrideHours,
            onChange: (e) => setField('manualOverrideHours', e.target.value),
          })),
          React.createElement('button', {
            type: 'button',
            style: { ...style.button, ...style.buttonPrimary },
            disabled: busy || !dirty,
            onClick: saveDraft,
          }, busy ? t('saving') : t('save')),
        ),
      )

      const history = React.createElement('div', null,
        React.createElement('div', { style: style.section }, t('history')),
        (status.history ?? []).length === 0
          ? React.createElement('div', { style: style.muted }, t('empty'))
          : (status.history ?? []).slice(0, 8).map((h, i) => React.createElement('div', { key: `${h.at}-${i}`, style: style.historyItem },
              t('historyItem', {
                time: fmtTime(h.at, isEn),
                from: h.from ?? '—',
                to: h.to,
                model: h.model,
                count: h.count,
              }),
            )),
      )

      return React.createElement('div', { style: style.card },
        header,
        banner,
        warnBar,
        note ? React.createElement('div', { style: noteErr ? style.error : style.ok, role: 'status' }, note) : null,
        table,
        configRow,
        history,
      )
    }

    function apply(ctx) {
      try {
        const namespace = 'settings.credit-router'
        ctx.effect(() => ctx.locale.register(namespace, { zh, en }), 'dsh-credit-router: settings copy')
        const t = ctx.locale.bind(namespace)
        const React = require('react')
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register({ name: 'plugins.bundle.config', key: 'dsh-credit-router', locale: namespace }, () =>
            React.createElement(CreditRouterCard, { React, t }),
          ),
        )
      } catch (error) {
        console.error('[dsh-credit-router] client card failed to load:', error)
      }
    }

    return { apply, inject, name }
  },
})
