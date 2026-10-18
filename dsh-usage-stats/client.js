/**
 * Usage statistics: the Client half.
 *
 * Two registrations into shipped slots: a global panel icon in
 * `sidebar.panellist` (each list id addresses the matching `main` panel) and the
 * panel body itself in the keyed `main` slot. Every number comes from the Host
 * half's read-only route; the panel folds nothing itself.
 *
 * Styling is hand-written against `--dsw-alias-*` theme tokens only, so it
 * follows light/dark switching and never depends on a Harness Client package.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-usage-stats',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'usage-stats'
    const ROUTE = '/plugin-usage-stats/summary'
    const PANEL_KEY = 'usage-stats'
    const WINDOWS = [
      { days: 1, key: 'range.day' },
      { days: 7, key: 'range.week' },
      { days: 30, key: 'range.month' },
      { days: 0, key: 'range.all' },
    ]

    const MESSAGES = {
      en: {
        'nav.label': 'Usage',
        'panel.title': 'Usage statistics',
        'panel.subtitle': 'Token consumption folded from this profile’s session logs.',
        'range.day': '24 hours',
        'range.week': '7 days',
        'range.month': '30 days',
        'range.all': 'All time',
        'action.refresh': 'Refresh',
        'state.loading': 'Reading session logs…',
        'state.error': 'Could not read usage: {message}',
        'state.unavailable': 'Usage data is unavailable: {reason}',
        'state.empty': 'No model usage in this period yet.',
        'card.total': 'Total tokens',
        'card.input': 'Input tokens',
        'card.output': 'Output tokens',
        'card.cacheRead': 'Cache read',
        'card.reasoning': 'Reasoning',
        'card.requests': 'Requests',
        'card.sessions': '{count} sessions',
        'card.share': '{share} of total',
        'section.models': 'By model',
        'section.daily': 'By day',
        'section.sessions': 'By session',
        'col.model': 'Model',
        'col.requests': 'Requests',
        'col.input': 'Input',
        'col.output': 'Output',
        'col.cache': 'Cache read',
        'col.total': 'Total',
        'col.session': 'Session',
        'col.day': 'Day',
        'unknown.model': 'Unknown model',
        'unknown.session': 'Untitled session',
        'note.truncated': 'Only the newest {count} sessions were scanned.',
        'note.skipped': '{count} session logs could not be read.',
        'note.generated': 'Updated {time}',
      },
      zh: {
        'nav.label': '用量',
        'panel.title': '用量统计',
        'panel.subtitle': '依据本配置档的会话日志汇总的 Token 消耗。',
        'range.day': '近 24 小时',
        'range.week': '近 7 天',
        'range.month': '近 30 天',
        'range.all': '全部',
        'action.refresh': '刷新',
        'state.loading': '正在读取会话日志…',
        'state.error': '无法读取用量：{message}',
        'state.unavailable': '用量数据不可用：{reason}',
        'state.empty': '该时间段内还没有模型用量。',
        'card.total': '总 Token',
        'card.input': '输入 Token',
        'card.output': '输出 Token',
        'card.cacheRead': '缓存读取',
        'card.reasoning': '推理 Token',
        'card.requests': '请求数',
        'card.sessions': '{count} 个会话',
        'card.share': '占总量 {share}',
        'section.models': '按模型',
        'section.daily': '按日期',
        'section.sessions': '按会话',
        'col.model': '模型',
        'col.requests': '请求',
        'col.input': '输入',
        'col.output': '输出',
        'col.cache': '缓存读',
        'col.total': '总计',
        'col.session': '会话',
        'col.day': '日期',
        'unknown.model': '未知模型',
        'unknown.session': '未命名会话',
        'note.truncated': '仅统计了最新的 {count} 个会话。',
        'note.skipped': '有 {count} 个会话日志读取失败。',
        'note.generated': '更新于 {time}',
      },
    }

    const STYLES = `
.dsu-root{height:100%;min-height:100%;overflow-y:auto;box-sizing:border-box;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
.dsu-page{max-width:980px;margin:0 auto;padding:26px 32px 56px;box-sizing:border-box}
.dsu-head{display:flex;align-items:flex-end;gap:18px;flex-wrap:wrap;margin-bottom:22px}
.dsu-headText{min-width:220px}
.dsu-title{margin:0;font-size:19px;font-weight:600;letter-spacing:.01em;line-height:1.3}
.dsu-sub{margin:5px 0 0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary)}
.dsu-spacer{flex:1 1 auto}
.dsu-seg{display:inline-flex;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;overflow:hidden;background:var(--dsw-alias-bg-layer-1)}
.dsu-seg>button{appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:1;padding:8px 12px;cursor:pointer;white-space:nowrap}
.dsu-seg>button+button{border-left:1px solid var(--dsw-alias-border-l1)}
.dsu-seg>button:hover{color:var(--dsw-alias-label-primary)}
.dsu-seg>button[aria-pressed="true"]{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-weight:600}
.dsu-ghost{appearance:none;font:inherit;font-size:12px;line-height:1;padding:8px 12px;border-radius:8px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary)}
.dsu-ghost:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.dsu-ghost[disabled]{opacity:.55;cursor:default}
.dsu-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:26px}
.dsu-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:14px 16px}
.dsu-cardK{font-size:11px;letter-spacing:.05em;text-transform:uppercase;color:var(--dsw-alias-label-secondary)}
.dsu-cardV{margin-top:7px;font-size:21px;font-weight:600;line-height:1.2;font-variant-numeric:tabular-nums}
.dsu-cardN{margin-top:4px;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dsu-section{margin-bottom:26px}
.dsu-h2{margin:0 0 10px;font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-secondary)}
.dsu-table{width:100%;border-collapse:collapse;font-size:13px}
.dsu-table th{text-align:right;font-weight:500;font-size:11px;color:var(--dsw-alias-label-secondary);padding:0 0 8px;border-bottom:1px solid var(--dsw-alias-border-l1);white-space:nowrap}
.dsu-table th:first-child{text-align:left}
.dsu-table td{text-align:right;padding:9px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font-variant-numeric:tabular-nums;white-space:nowrap}
.dsu-table td:first-child{text-align:left;white-space:normal}
.dsu-table tr:last-child td{border-bottom:0}
.dsu-name{display:block;max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsu-dim{color:var(--dsw-alias-label-secondary);font-size:11px}
.dsu-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}
.dsu-track{height:6px;border-radius:3px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;min-width:72px}
.dsu-fill{height:100%;border-radius:3px;background:var(--dsw-alias-brand-primary);transition:width .2s ease}
.dsu-days{display:grid;grid-template-columns:64px 1fr 92px;gap:10px;align-items:center;font-size:12px}
.dsu-days>span:first-child{color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dsu-days>span:last-child{text-align:right;font-variant-numeric:tabular-nums}
.dsu-note{margin:10px 0 0;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dsu-box{padding:34px 22px;text-align:center;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-secondary);border:1px dashed var(--dsw-alias-border-l1);border-radius:10px}
.dsu-boxError{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
`

    let localeApi = null
    let translate = null
    let subscribed = false

    /** Active-locale dictionary used only when the locale service has no answer. */
    function fallbackDict() {
      const id = localeApi && typeof localeApi.getLocale === 'function' ? localeApi.getLocale().active : 'en'
      return MESSAGES[id] || MESSAGES.en
    }

    /** Translate through the locale service, falling back to the bundled dictionary. */
    function tr(key, params) {
      let text
      if (translate) {
        try {
          const value = translate(key)
          if (typeof value === 'string' && value !== key && value !== '') text = value
        } catch {
          text = undefined
        }
      }
      if (text === undefined) text = fallbackDict()[key] || key
      if (!params) return text
      return text.replace(/\{(\w+)\}/g, (match, name) =>
        Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
      )
    }

    /** Re-render whenever the locale snapshot changes. */
    function useLocaleTick() {
      const [, setTick] = React.useState(0)
      React.useEffect(() => {
        if (!localeApi || typeof localeApi.subscribe !== 'function') return undefined
        return localeApi.subscribe(() => setTick((value) => value + 1))
      }, [])
      return undefined
    }

    /** Compact token count: exact digits below 1000, then K/M/B with one decimal. */
    function compact(value) {
      const n = Number.isFinite(value) ? value : 0
      const abs = Math.abs(n)
      if (abs < 1000) return String(n)
      if (abs < 1e6) return `${(n / 1e3).toFixed(abs < 1e4 ? 1 : 0)}K`
      if (abs < 1e9) return `${(n / 1e6).toFixed(abs < 1e7 ? 2 : 1)}M`
      return `${(n / 1e9).toFixed(2)}B`
    }

    /** Full digit string for tooltips. */
    function exact(value) {
      const n = Number.isFinite(value) ? value : 0
      return n.toLocaleString()
    }

    /** Share of the largest value in a list, as a CSS width percentage. */
    function shareWidth(value, max) {
      if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) return '0%'
      return `${Math.max(2, Math.min(100, (value / max) * 100)).toFixed(1)}%`
    }

    /** Last path segment of a workspace directory. */
    function baseName(path) {
      if (typeof path !== 'string' || path === '') return ''
      const parts = path.split(/[\\/]+/).filter(Boolean)
      return parts.length > 0 ? parts[parts.length - 1] : path
    }

    /** Short, unambiguous prefix of a session id, skipping the shared `session-` prefix. */
    function shortId(id) {
      const text = String(id || '')
      const head = text.slice(0, 8) === 'session-' ? text.slice(8) : text
      return head.length > 10 ? head.slice(0, 8) : head
    }

    /** `YYYY-MM-DD` to a compact `MM-DD` label. */
    function dayLabel(date) {
      return typeof date === 'string' && date.length === 10 ? date.slice(5) : String(date || '')
    }

    /** One key/value card. */
    function Card(props) {
      return h(
        'div',
        { className: 'dsu-card' },
        h('div', { className: 'dsu-cardK' }, props.label),
        h('div', { className: 'dsu-cardV', title: props.exact }, props.value),
        props.note ? h('div', { className: 'dsu-cardN' }, props.note) : null,
      )
    }

    /** The panel body registered into `main`. */
    function UsagePanel() {
      useLocaleTick()
      const [days, setDays] = React.useState(7)
      const [refreshKey, setRefreshKey] = React.useState(0)
      const [state, setState] = React.useState({ status: 'loading', data: null, error: '' })

      React.useEffect(() => {
        let cancelled = false
        const controller = typeof AbortController === 'function' ? new AbortController() : undefined
        setState((current) => ({ status: 'loading', data: current.data, error: '' }))
        let url
        try {
          url = new URL(ROUTE, `${window.location.origin}/`)
        } catch {
          url = new URL(ROUTE, 'http://127.0.0.1/')
        }
        url.searchParams.set('days', String(days))
        if (refreshKey > 0) url.searchParams.set('refresh', '1')
        const init = { headers: { accept: 'application/json' } }
        if (controller) init.signal = controller.signal
        fetch(url.toString(), init)
          .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
          .then((data) => {
            if (cancelled) return
            setState({ status: 'ready', data, error: '' })
          })
          .catch((error) => {
            if (cancelled) return
            if (error && error.name === 'AbortError') return
            setState({ status: 'error', data: null, error: (error && error.message) || String(error) })
          })
        return () => {
          cancelled = true
          if (controller) controller.abort()
        }
      }, [days, refreshKey])

      const data = state.data
      const loading = state.status === 'loading'

      const header = h(
        'div',
        { className: 'dsu-head' },
        h(
          'div',
          { className: 'dsu-headText' },
          h('h1', { className: 'dsu-title' }, tr('panel.title')),
          h('p', { className: 'dsu-sub' }, tr('panel.subtitle')),
        ),
        h('div', { className: 'dsu-spacer' }),
        h(
          'div',
          { className: 'dsu-seg', role: 'group' },
          WINDOWS.map((item) =>
            h(
              'button',
              {
                key: item.days,
                type: 'button',
                'aria-pressed': item.days === days ? 'true' : 'false',
                onClick: () => setDays(item.days),
              },
              tr(item.key),
            ),
          ),
        ),
        h(
          'button',
          {
            className: 'dsu-ghost',
            type: 'button',
            disabled: loading,
            onClick: () => setRefreshKey((value) => value + 1),
          },
          tr('action.refresh'),
        ),
      )

      let body
      if (state.status === 'error') {
        body = h('div', { className: 'dsu-box dsu-boxError' }, tr('state.error', { message: state.error }))
      } else if (!data && loading) {
        body = h('div', { className: 'dsu-box' }, tr('state.loading'))
      } else if (data && data.available === false) {
        body = h('div', { className: 'dsu-box dsu-boxError' }, tr('state.unavailable', { reason: data.reason || 'unknown' }))
      } else if (data && data.totals && data.totals.requests === 0) {
        body = h('div', { className: 'dsu-box' }, tr('state.empty'))
      } else if (data) {
        const totals = data.totals || {}
        const total = Number(totals.total) || 0
        const models = Array.isArray(data.byModel) ? data.byModel : []
        const daily = Array.isArray(data.byDay) ? data.byDay : []
        const sessions = Array.isArray(data.sessions) ? data.sessions : []
        const maxModel = models.reduce((max, row) => Math.max(max, Number(row.total) || 0), 0)
        const maxDay = daily.reduce((max, row) => Math.max(max, Number(row.total) || 0), 0)
        const scanned = data.scanned || {}

        const cards = h(
          'div',
          { className: 'dsu-grid' },
          h(Card, {
            label: tr('card.total'),
            value: compact(total),
            exact: exact(total),
            note: tr('card.sessions', { count: Number(totals.sessions) || 0 }),
          }),
          h(Card, {
            label: tr('card.input'),
            value: compact(totals.input),
            exact: exact(totals.input),
            note: total > 0 ? tr('card.share', { share: `${Math.round(((Number(totals.input) || 0) / total) * 100)}%` }) : '',
          }),
          h(Card, {
            label: tr('card.output'),
            value: compact(totals.output),
            exact: exact(totals.output),
            note: total > 0 ? tr('card.share', { share: `${Math.round(((Number(totals.output) || 0) / total) * 100)}%` }) : '',
          }),
          h(Card, {
            label: tr('card.cacheRead'),
            value: compact(totals.cacheRead),
            exact: exact(totals.cacheRead),
            note: '',
          }),
          h(Card, {
            label: tr('card.reasoning'),
            value: compact(totals.reasoning),
            exact: exact(totals.reasoning),
            note: '',
          }),
          h(Card, {
            label: tr('card.requests'),
            value: exact(totals.requests),
            exact: exact(totals.requests),
            note: '',
          }),
        )

        const modelTable = h(
          'div',
          { className: 'dsu-section' },
          h('h2', { className: 'dsu-h2' }, tr('section.models')),
          h(
            'table',
            { className: 'dsu-table' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                h('th', null, tr('col.model')),
                h('th', null, tr('col.requests')),
                h('th', null, tr('col.input')),
                h('th', null, tr('col.output')),
                h('th', null, tr('col.cache')),
                h('th', null, tr('col.total')),
                h('th', { 'aria-hidden': 'true' }, ''),
              ),
            ),
            h(
              'tbody',
              null,
              models.map((row) =>
                h(
                  'tr',
                  { key: `${row.provider}/${row.model}` },
                  h(
                    'td',
                    null,
                    h('span', { className: 'dsu-name dsu-mono' }, row.model || tr('unknown.model')),
                    row.provider ? h('span', { className: 'dsu-dim' }, row.provider) : null,
                  ),
                  h('td', null, exact(row.requests)),
                  h('td', null, compact(row.input)),
                  h('td', null, compact(row.output)),
                  h('td', null, compact(row.cacheRead)),
                  h('td', { title: exact(row.total) }, compact(row.total)),
                  h(
                    'td',
                    { 'aria-hidden': 'true' },
                    h('div', { className: 'dsu-track' }, h('div', { className: 'dsu-fill', style: { width: shareWidth(row.total, maxModel) } })),
                  ),
                ),
              ),
            ),
          ),
        )

        const dailyList = h(
          'div',
          { className: 'dsu-section' },
          h('h2', { className: 'dsu-h2' }, tr('section.daily')),
          daily.length === 0
            ? h('div', { className: 'dsu-box' }, tr('state.empty'))
            : h(
                'div',
                { className: 'dsu-days' },
                daily.map((row) =>
                  h(
                    React.Fragment,
                    { key: row.date },
                    h('span', { title: row.date }, dayLabel(row.date)),
                    h(
                      'div',
                      { className: 'dsu-track' },
                      h('div', { className: 'dsu-fill', style: { width: shareWidth(row.total, maxDay) } }),
                    ),
                    h('span', { title: exact(row.total) }, compact(row.total)),
                  ),
                ),
              ),
        )

        const sessionTable = h(
          'div',
          { className: 'dsu-section' },
          h('h2', { className: 'dsu-h2' }, tr('section.sessions')),
          h(
            'table',
            { className: 'dsu-table' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                h('th', null, tr('col.session')),
                h('th', null, tr('col.requests')),
                h('th', null, tr('col.output')),
                h('th', null, tr('col.total')),
              ),
            ),
            h(
              'tbody',
              null,
              sessions.map((row) =>
                h(
                  'tr',
                  { key: row.id },
                  h(
                    'td',
                    null,
                    h('span', { className: 'dsu-name' }, row.title || tr('unknown.session')),
                    h(
                      'span',
                      { className: 'dsu-dim dsu-mono' },
                      `${shortId(row.id)}${row.cwd ? ` · ${baseName(row.cwd)}` : ''}`,
                    ),
                  ),
                  h('td', null, exact(row.requests)),
                  h('td', null, compact(row.output)),
                  h('td', { title: exact(row.total) }, compact(row.total)),
                ),
              ),
            ),
          ),
        )

        const notes = []
        if (scanned.truncated) {
          notes.push(tr('note.truncated', { count: Number(scanned.limit) || Number(scanned.listed) || 0 }))
        }
        if (scanned.skipped) notes.push(tr('note.skipped', { count: scanned.skipped }))
        if (data.generatedAt) {
          notes.push(tr('note.generated', { time: new Date(data.generatedAt).toLocaleTimeString() }))
        }

        body = h(
          'div',
          null,
          cards,
          modelTable,
          dailyList,
          sessionTable,
          notes.length > 0 ? h('p', { className: 'dsu-note' }, notes.join(' · ')) : null,
        )
      } else {
        body = h('div', { className: 'dsu-box' }, tr('state.loading'))
      }

      return h('div', { className: 'dsu-root' }, h('style', null, STYLES), h('div', { className: 'dsu-page' }, header, body))
    }

    /** The sidebar button glyph; the host shell owns the button itself. */
    function UsageIcon(props) {
      const size = Number(props && props.size) > 0 ? Number(props.size) : 18
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          xmlns: 'http://www.w3.org/2000/svg',
          'aria-hidden': 'true',
          focusable: 'false',
          style: { display: 'block' },
        },
        h('path', { d: 'M4.2 19.4h15.6', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', opacity: 0.9 }),
        h('rect', { x: 5, y: 12.4, width: 3.4, height: 5.2, rx: 1.2, fill: 'currentColor', opacity: 0.5 }),
        h('rect', { x: 10.3, y: 8.4, width: 3.4, height: 9.2, rx: 1.2, fill: 'currentColor', opacity: 0.75 }),
        h('rect', { x: 15.6, y: 4.6, width: 3.4, height: 13, rx: 1.2, fill: 'currentColor' }),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        localeApi = ctx.get('locale') || null
        if (!localeApi) {
          try {
            localeApi = ctx.locale || null
          } catch {
            localeApi = null
          }
        }
        if (localeApi && typeof localeApi.register === 'function') {
          for (const locale of Object.keys(MESSAGES)) {
            ctx.effect(() => localeApi.register(NS, locale, MESSAGES[locale]))
          }
        }
        if (localeApi && typeof localeApi.bind === 'function') {
          try {
            translate = localeApi.bind(NS)
          } catch {
            translate = null
          }
        }

        try {
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              {
                name: 'sidebar.panellist',
                id: PANEL_KEY,
                order: 20,
                label: () => tr('nav.label'),
              },
              UsageIcon,
            ),
          )
        } catch (error) {
          console.error('[usage-stats] sidebar panel registration failed', error)
        }

        try {
          ctx.slots.inject('main', () =>
            ctx.slots.register(
              {
                name: 'main',
                key: PANEL_KEY,
              },
              UsagePanel,
            ),
          )
        } catch (error) {
          console.error('[usage-stats] main panel registration failed', error)
        }
      },
    }
  },
})
