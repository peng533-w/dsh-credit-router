/**
 * dsh-credit-router 客户端：设置 → 插件 里的状态卡片。
 *
 * 一张卡看全局：每条线的剩余积分、到期风险/压力/燃烧速率、下个到期点，当前烧的是哪条线、
 * 为什么，以及开关（自动调度、固定某线、烧钱模型、立即调度）。
 * 数据从宿主 HTTP 端点拿（/api/credit-router/*），30 秒轮询。
 *
 * @module dsh-credit-router/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-credit-router',
  factory(require) {
    const name = 'dsh-credit-router-client'
    const inject = ['slots', 'locale']
    // React 在 factory 顶层取一次：渲染期 require 会抛错。
    const ReactTop = require('react')

    const zh = {
      title: '积分调度器',
      subtitle: '把会到期的积分自动烧掉：按「分到期层压力 − 实际燃烧速率」的缺口选消耗目标',
      loading: '读取积分状态…',
      error: '读取失败：{message}',
      target: '当前消耗目标',
      noTarget: '暂无调度目标（没有会到期的线）',
      burnModel: '烧钱模型',
      switchNow: '立即调度',
      switching: '调度中…',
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
      perHour: '{value} 分/小时',
      pin: '固定 4h',
      pinned: '已固定 {time}',
      unpin: '取消固定',
      displayOnly: '展示',
      gateway: '免费兜底',
      targetBadge: '目标',
      stale: '数据过期',
      unavailable: '插件未启用',
      noData: '无数据',
      history: '切换历史',
      config: '参数',
      rotationHours: '轮换周期(h)',
      minGapRatio: '轮换阈值(×)',
      graceHours: '活跃保护(h)',
      manualHours: '手动保护(h)',
      save: '保存',
      saved: '已保存',
      sessionsTracked: '跟踪 {count} 个会话',
      overrides: '{count} 个会话在手动保护期',
      reason: '理由',
      empty: '还没有切换记录',
    }

    const en = {
      title: 'Credit Router',
      subtitle: 'Burn expiring credits first: target = largest deficit (layered expiry pressure − actual burn rate)',
      loading: 'Loading credit status…',
      error: 'Failed: {message}',
      target: 'Current burn target',
      noTarget: 'No target (nothing expiring)',
      burnModel: 'Burn model',
      switchNow: 'Reconcile now',
      switching: 'Working…',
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
      perHour: '{value} credits/h',
      pin: 'Pin 4h',
      pinned: 'Pinned {time}',
      unpin: 'Unpin',
      displayOnly: 'Info',
      gateway: 'Free fallback',
      targetBadge: 'Target',
      stale: 'Stale data',
      unavailable: 'Plugin not enabled',
      noData: 'No data',
      history: 'Switch history',
      config: 'Settings',
      rotationHours: 'Rotation (h)',
      minGapRatio: 'Rotation gap (×)',
      graceHours: 'Grace (h)',
      manualHours: 'Manual guard (h)',
      save: 'Save',
      saved: 'Saved',
      sessionsTracked: 'Tracking {count} sessions',
      overrides: '{count} sessions under manual guard',
      reason: 'Reason',
      empty: 'No switches yet',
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
      title: { fontWeight: 600, fontSize: 15, margin: 0 },
      subtitle: { color: 'var(--dsw-alias-label-tertiary, #888)', margin: '2px 0 10px' },
      banner: {
        display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10,
        padding: '8px 12px', marginBottom: 10, borderRadius: 8,
        background: 'var(--dsw-alias-fill-tertiary, rgba(128,128,128,.08))',
      },
      bannerTarget: { fontWeight: 600 },
      bannerReason: { color: 'var(--dsw-alias-label-tertiary, #888)' },
      table: { width: '100%', borderCollapse: 'collapse' },
      th: { textAlign: 'left', padding: '4px 8px', borderBottom: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.25))', fontWeight: 500 },
      td: { padding: '5px 8px', verticalAlign: 'top' },
      badge: {
        display: 'inline-block', padding: '0 6px', borderRadius: 6, fontSize: 12,
        background: 'var(--dsw-alias-fill-secondary, rgba(128,128,128,.15))',
      },
      badgeTarget: { background: 'rgba(64,160,64,.18)', color: 'var(--dsw-alias-label-primary, inherit)', fontWeight: 600 },
      badgePin: { background: 'rgba(200,140,40,.18)' },
      button: {
        padding: '2px 10px', borderRadius: 6, cursor: 'pointer', fontSize: 12,
        border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,.4))',
        background: 'transparent', color: 'inherit',
      },
      buttonPrimary: { background: 'var(--dsw-alias-fill-tertiary, rgba(128,128,128,.15))' },
      select: { padding: '1px 4px', borderRadius: 6, fontSize: 12, maxWidth: 200 },
      input: { width: 52, padding: '1px 4px', borderRadius: 6, fontSize: 12 },
      muted: { color: 'var(--dsw-alias-label-tertiary, #888)' },
      section: { marginTop: 10, fontWeight: 600 },
      row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 14, marginTop: 6 },
      label: { display: 'inline-flex', alignItems: 'center', gap: 4 },
      historyItem: { color: 'var(--dsw-alias-label-secondary, inherit)', padding: '1px 0' },
      error: { color: '#c0392b' },
    }

    function fmtTime(ts) {
      if (!ts) return '-'
      try { return new Date(ts).toLocaleString('zh-CN', { hour12: false }) } catch { return String(ts) }
    }

    function CreditRouterCard({ React, t }) {
      const [status, setStatus] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState('')

      const load = React.useCallback(async () => {
        try {
          const response = await fetch('/api/credit-router/status')
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          setStatus(await response.json())
        } catch (error) {
          setStatus({ error: String(error?.message ?? error) })
        }
      }, [])

      React.useEffect(() => {
        void load()
        const timer = setInterval(load, 30_000)
        return () => clearInterval(timer)
      }, [load])

      const post = React.useCallback(async (path, body) => {
        setBusy(true)
        setNote('')
        try {
          const response = await fetch(path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body ?? {}),
          })
          const data = await response.json().catch(() => ({}))
          if (data.status) setStatus(data.status)
          else void load()
          if (data.result?.errors?.length) setNote(t('error', { message: data.result.errors[0] }))
          else if (data.ok) setNote(t('saved'))
        } catch (error) {
          setNote(t('error', { message: String(error?.message ?? error) }))
        } finally {
          setBusy(false)
        }
      }, [load, t])

      if (!status) return React.createElement('div', { style: style.card }, t('loading'))
      if (status.error && !status.lines) {
        return React.createElement('div', { style: style.card }, React.createElement('span', { style: style.error }, t('error', { message: status.error })))
      }

      const config = status.config ?? {}
      const lines = status.lines ?? []
      const catalog = status.catalog ?? { providers: [], modelsByProvider: {} }
      const pins = status.pins ?? {}
      const now = status.now ?? Date.now()
      const burnModels = { ...(config.burnModels ?? {}) }

      const toggle = (key) => post('/api/credit-router/config', { [key]: !config[key] })
      const saveNumber = (key, value) => {
        const num = Number(value)
        if (Number.isFinite(num) && num >= 0) post('/api/credit-router/config', { [key]: num })
      }

      const header = React.createElement('div', null,
        React.createElement('h3', { style: style.title }, t('title')),
        React.createElement('div', { style: style.subtitle }, t('subtitle')),
      )

      const banner = React.createElement('div', { style: style.banner },
        React.createElement('span', null, `${t('target')}：`),
        React.createElement('span', { style: style.bannerTarget }, status.targetTitle ?? t('noTarget')),
        status.reason ? React.createElement('span', { style: style.bannerReason }, `（${status.reason}）`) : null,
        status.burn?.model ? React.createElement('span', { style: style.bannerReason }, `${t('burnModel')}：${status.burn.provider}/${status.burn.model}`) : null,
        React.createElement('button', {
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

      const table = React.createElement('table', { style: style.table },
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
          const models = catalog.modelsByProvider?.[line.provider] ?? catalog.modelsByProvider?.[`${line.provider}-global`] ?? []
          const currentBurn = burnModels[line.provider] ?? (isTarget ? status.burn?.model : null)
          // 大目录（如 dsh-model 3000+ 模型）截断渲染；当前烧钱模型保持在列
          let shownModels = models
          if (models.length > 500) {
            shownModels = models.slice(0, 500)
            if (currentBurn && !shownModels.includes(currentBurn)) shownModels = [currentBurn, ...shownModels.slice(0, 499)]
          }
          return React.createElement('tr', { key: line.key },
            React.createElement('td', { style: style.td },
              React.createElement('strong', null, line.title), ' ',
              isTarget ? React.createElement('span', { style: { ...style.badge, ...style.badgeTarget } }, t('targetBadge')) : null,
              ' ', pinned ? React.createElement('span', { style: { ...style.badge, ...style.badgePin } }, t('pinned', { time: fmtTime(pinnedUntil) })) : null,
            ),
            React.createElement('td', { style: style.td }, line.credits === null || line.credits === undefined ? '-' : `${Math.round(line.credits)} ${line.unit ?? ''}`),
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
                  ),
            ),
            React.createElement('td', { style: style.td },
              line.providerAvailable === false
                ? React.createElement('span', { style: style.muted }, t('unavailable'))
                : React.createElement('span', { style: line.stale ? style.error : null }, line.stale ? t('stale') : (line.detail ?? '')),
            ),
            React.createElement('td', { style: style.td },
              line.displayOnly ? null : React.createElement('span', { style: { display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                models.length ? React.createElement('select', {
                  style: style.select,
                  value: currentBurn ?? '',
                  onChange: (event) => post('/api/credit-router/burn-model', { provider: line.provider, model: event.target.value }),
                }, shownModels.map((m) => React.createElement('option', { key: m, value: m }, m))) : null,
                React.createElement('button', {
                  style: style.button,
                  disabled: busy,
                  onClick: () => post('/api/credit-router/pin', pinned ? { provider: line.provider, clear: true } : { provider: line.provider, hours: 4 }),
                }, pinned ? t('unpin') : t('pin')),
              ),
            ),
          )
        })),
      )

      const configRow = React.createElement('div', null,
        React.createElement('div', { style: style.section }, t('config')),
        React.createElement('div', { style: style.row },
          React.createElement('label', { style: style.label }, `${t('rotationHours')} `, React.createElement('input', {
            style: style.input, type: 'number', min: 0, defaultValue: config.rotationHours ?? 6,
            onBlur: (e) => saveNumber('rotationHours', e.target.value),
          })),
          React.createElement('label', { style: style.label }, `${t('minGapRatio')} `, React.createElement('input', {
            style: style.input, type: 'number', min: 1, step: 0.1, defaultValue: config.minGapRatio ?? 1.5,
            onBlur: (e) => saveNumber('minGapRatio', e.target.value),
          })),
          React.createElement('label', { style: style.label }, `${t('graceHours')} `, React.createElement('input', {
            style: style.input, type: 'number', min: 0, defaultValue: config.graceHours ?? 1,
            onBlur: (e) => saveNumber('graceHours', e.target.value),
          })),
          React.createElement('label', { style: style.label }, `${t('manualHours')} `, React.createElement('input', {
            style: style.input, type: 'number', min: 0, defaultValue: config.manualOverrideHours ?? 4,
            onBlur: (e) => saveNumber('manualOverrideHours', e.target.value),
          })),
        ),
      )

      const history = React.createElement('div', null,
        React.createElement('div', { style: style.section }, t('history')),
        (status.history ?? []).length === 0
          ? React.createElement('div', { style: style.muted }, t('empty'))
          : (status.history ?? []).slice(0, 8).map((h, i) => React.createElement('div', { key: i, style: style.historyItem },
              `${fmtTime(h.at)}：${h.from ?? '—'} → ${h.to}（${h.model}，${h.count} 处）`,
            )),
      )

      return React.createElement('div', { style: style.card },
        header,
        banner,
        note ? React.createElement('div', { style: style.muted }, note) : null,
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
