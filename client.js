/**
 * Client half of dsh-inkstone-usage（端砚墨点用量）.
 *
 * One surface: a compact chip under the composer that always shows the live
 * 墨点 state, which expands into a panel with the details the console hides in
 * a second tab (5h / 7d windows, today's spend, the week's shape, recent calls).
 *
 * The Host half owns every network call and the durable local mirror; this file
 * only reads `GET /dsh-inkstone-usage/state` and posts user actions. Nothing
 * here talks to the platform directly — the console sends no CORS headers, so a
 * browser-side request would be blocked anyway.
 *
 * String literals are Chinese per this workspace's convention; the localized
 * fields in `locale/*.json` are the Plugin Manager inventory copy.
 */

window.__ModuleLoader__.load({
  id: '@dyapple/dsh-inkstone-usage',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement

    /** Host route prefix registered by index.js. */
    const ROUTE = '/dsh-inkstone-usage'
    /** How often the surfaces re-read the Host's mirror (the Host polls the platform). */
    const POLL_MS = 20000
    /** Global panel id: the left sidebar row and the `main` slot body share it. */
    const PANEL_ID = 'inkstone-usage'

    // ── formatting ──────────────────────────────────────────────────────────

    /**
     * Format a credit/token count for display.
     * @param {number|null|undefined} value - raw count.
     * @returns {string} localized-ish compact text, or `—`.
     */
    function fmt(value) {
      if (value === null || value === undefined || !Number.isFinite(value)) return '—'
      const abs = Math.abs(value)
      if (abs >= 1e8) return `${(value / 1e8).toFixed(2)} 亿`
      if (abs >= 1e4) return `${(value / 1e4).toFixed(abs >= 1e6 ? 0 : 1)} 万`
      if (Number.isInteger(value)) return value.toLocaleString('zh-CN')
      return value.toFixed(2)
    }

    /**
     * Percentage of a limit that has been used.
     * @param {number|null} used - used amount.
     * @param {number|null} limit - limit amount.
     * @returns {number|null} 0-100, or null when unknown.
     */
    function percentOf(used, limit) {
      if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return null
      return Math.max(0, Math.min(100, (used / limit) * 100))
    }

    /**
     * Human "time since" for a timestamp.
     * @param {number|null|undefined} at - epoch milliseconds.
     * @returns {string} compact Chinese relative time.
     */
    function since(at) {
      if (!Number.isFinite(at) || at <= 0) return '从未'
      const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
      if (seconds < 60) return `${seconds} 秒前`
      if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`
      if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时前`
      return `${Math.round(seconds / 86400)} 天前`
    }

    /**
     * Countdown to a window reset.
     * @param {number|null|undefined} at - epoch milliseconds.
     * @param {number} now - current epoch milliseconds (drives re-render).
     * @returns {string} Chinese countdown, or empty when unknown.
     */
    function countdown(at, now) {
      if (!Number.isFinite(at) || at <= 0) return ''
      const left = at - now
      if (left <= 0) return '即将重置'
      const minutes = Math.floor(left / 60000)
      if (minutes < 60) return `${minutes} 分后重置`
      const hours = Math.floor(minutes / 60)
      const restMinutes = minutes % 60
      if (hours < 24) return restMinutes === 0 ? `${hours} 小时后重置` : `${hours} 小时 ${restMinutes} 分后重置`
      return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时后重置`
    }

    /** Local `HH:mm` for a timestamp. */
    function clock(at) {
      if (!Number.isFinite(at) || at <= 0) return ''
      const date = new Date(at)
      const pad = (value) => String(value).padStart(2, '0')
      return `${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /** Local `YYYY-MM-DD`. */
    function dayKey(date = new Date()) {
      const pad = (value) => String(value).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    }

    /**
     * Step a day key by whole days.
     * @param {string} key - `YYYY-MM-DD`.
     * @param {number} delta - days to add.
     * @returns {string} shifted key.
     */
    function shiftDay(key, delta) {
      const [year, month, day] = key.split('-').map(Number)
      const date = new Date(year, month - 1, day)
      date.setDate(date.getDate() + delta)
      return dayKey(date)
    }

    // ── host reads ──────────────────────────────────────────────────────────

    /**
     * GET one Host route as JSON.
     * @param {string} path - path below ROUTE.
     * @returns {Promise<any>} parsed body.
     */
    async function getJson(path) {
      const response = await fetch(`${ROUTE}${path}`, {
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`接口 ${path} 返回 HTTP ${response.status}`)
      return text === '' ? null : JSON.parse(text)
    }

    /**
     * Send one JSON body to a Host route.
     * @param {string} path - path below ROUTE.
     * @param {'POST'|'PUT'|'DELETE'} method - HTTP method.
     * @param {object} [body] - JSON body.
     * @returns {Promise<any>} parsed body.
     */
    async function sendJson(path, method, body) {
      const response = await fetch(`${ROUTE}${path}`, {
        method,
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      const text = await response.text()
      const parsed = text === '' ? null : JSON.parse(text)
      if (!response.ok || parsed?.ok === false) {
        throw new Error(parsed?.message ?? `接口 ${path} 返回 HTTP ${response.status}`)
      }
      return parsed
    }

    /**
     * Subscribe the component to the Host mirror.
     * @returns {{snapshot: any, loading: boolean, error: string|null, refresh: (full?: boolean) => Promise<void>}} view model.
     */
    function useSnapshot() {
      const [snapshot, setSnapshot] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [loading, setLoading] = React.useState(true)

      const load = React.useCallback(async () => {
        try {
          const body = await getJson('/state')
          setSnapshot(body)
          setError(null)
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : String(problem))
        } finally {
          setLoading(false)
        }
      }, [])

      React.useEffect(() => {
        let disposed = false
        void load()
        const timer = setInterval(() => {
          if (!disposed) void load()
        }, POLL_MS)
        return () => {
          disposed = true
          clearInterval(timer)
        }
      }, [load])

      const refresh = React.useCallback(
        async (full = true) => {
          try {
            setLoading(true)
            const body = full ? await sendJson('/sync', 'POST') : null
            if (body !== null) setSnapshot(body)
            else await load()
            setError(null)
          } catch (problem) {
            setError(problem instanceof Error ? problem.message : String(problem))
          } finally {
            setLoading(false)
          }
        },
        [load],
      )

      return { snapshot, loading, error, refresh }
    }

    /**
     * Health of the mirror, for the chip dot and the panel header.
     * @param {any} snapshot - state response body.
     * @returns {{tone: 'ok'|'warn'|'error'|'idle', label: string}} health.
     */
    function healthOf(snapshot) {
      const state = snapshot?.state
      if (state === undefined || state === null) return { tone: 'idle', label: '读取中' }
      if (state.credential?.configured !== true) return { tone: 'idle', label: '未配置' }
      if (state.credential?.expired === true) return { tone: 'error', label: '登录态失效' }
      const sync = state.lastSync
      if (sync === null || sync === undefined) return { tone: 'idle', label: '等待同步' }
      if (sync.ok !== true) return { tone: 'warn', label: '同步失败' }
      return { tone: 'ok', label: '已同步' }
    }

    // ── styles ──────────────────────────────────────────────────────────────

    const CSS = `
.ink-chip{display:inline-flex;align-items:center;gap:10px;max-width:100%;padding:5px 10px;border:.5px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:1;cursor:pointer;transition:background .15s,border-color .15s}
.ink-chip:hover{background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l2)}
.ink-chip:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.ink-dot{width:6px;height:6px;border-radius:50%;flex:0 0 auto;background:var(--dsw-alias-state-idle-primary)}
.ink-dot-ok{background:var(--dsw-alias-state-success-primary)}
.ink-dot-warn{background:var(--dsw-alias-state-warn-primary)}
.ink-dot-error{background:var(--dsw-alias-state-error-primary)}
.ink-chip-strong{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums;font-weight:600}
.ink-sep{width:.5px;height:10px;background:var(--dsw-alias-border-l1)}
.ink-chip-pct{font-variant-numeric:tabular-nums}
.ink-chip-warn{color:var(--dsw-alias-state-warn-primary);font-variant-numeric:tabular-nums}
.ink-chip-error{color:var(--dsw-alias-state-error-primary);font-variant-numeric:tabular-nums}

.ink-panel{position:fixed;z-index:60;box-sizing:border-box;width:344px;max-height:min(70vh,540px);overflow:auto;padding:14px;border:.5px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-base,var(--dsw-alias-bg-overlay));color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;line-height:1.6;box-shadow:0 8px 26px rgba(0,0,0,.10)}
.ink-head{display:flex;align-items:center;gap:8px;margin-bottom:10px}
.ink-title{font-size:13px;font-weight:650;color:var(--dsw-alias-label-primary)}
.ink-sub{color:var(--dsw-alias-label-secondary);font-size:11.5px}
.ink-grow{flex:1 1 auto}
.ink-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font:inherit;font-size:14px;line-height:1}
.ink-icon-btn:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.ink-hero{display:flex;align-items:baseline;gap:6px;margin:2px 0 10px}
.ink-hero-num{font-size:26px;font-weight:680;letter-spacing:-.02em;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.ink-hero-unit{font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.ink-win{margin-bottom:8px}
.ink-win-row{display:flex;align-items:baseline;gap:6px;margin-bottom:3px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.ink-win-name{color:var(--dsw-alias-label-primary);font-weight:600}
.ink-win-val{font-variant-numeric:tabular-nums}
.ink-bar{position:relative;height:6px;border-radius:3px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.ink-bar-fill{position:absolute;inset:0 auto 0 0;border-radius:3px;background:var(--dsw-alias-brand-primary);transition:width .3s ease}
.ink-bar-fill-warn{background:var(--dsw-alias-state-warn-primary)}
.ink-bar-fill-error{background:var(--dsw-alias-state-error-primary)}
.ink-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:12px 0 4px}
.ink-cell{padding:7px 8px;border-radius:9px;background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l1)}
.ink-cell-label{font-size:10.5px;color:var(--dsw-alias-label-secondary);margin-bottom:2px}
.ink-cell-value{font-size:13px;font-weight:640;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.ink-section{margin-top:12px;display:flex;align-items:baseline;gap:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary);font-weight:600}
.ink-days{display:flex;align-items:flex-end;gap:4px;height:44px;margin-top:6px}
.ink-day{flex:1 1 0;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:3px;height:100%}
.ink-day-bar{width:100%;border-radius:3px 3px 0 0;background:var(--dsw-alias-brand-primary);opacity:.75;min-height:2px}
.ink-day-bar-today{opacity:1}
.ink-day-label{font-size:9.5px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.ink-logs{display:flex;flex-direction:column;gap:2px;margin-top:6px}
.ink-log{display:flex;align-items:baseline;gap:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.ink-log-model{color:var(--dsw-alias-label-primary);max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ink-log-credit{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.ink-foot{display:flex;align-items:center;gap:8px;margin-top:12px;padding-top:10px;border-top:.5px solid var(--dsw-alias-border-l1)}
.ink-btn{padding:4px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;cursor:pointer}
.ink-btn:hover{background:var(--dsw-alias-bg-layer-2)}
.ink-btn:disabled{opacity:.5;cursor:default}
.ink-btn-primary{border-color:transparent;background:var(--dsw-alias-brand-primary);color:#fff}
.ink-input{box-sizing:border-box;width:100%;padding:6px 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px}
.ink-note{margin-top:6px;font-size:11px;color:var(--dsw-alias-label-secondary)}
.ink-err{color:var(--dsw-alias-state-error-primary)}
.ink-empty{display:flex;flex-direction:column;gap:8px;margin-top:6px}
.ink-steps{margin:0;padding-left:16px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.ink-dash{box-sizing:border-box;width:100%;height:100%;overflow:auto;padding:28px 32px 48px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit}
.ink-dash-inner{max-width:940px;margin:0 auto;display:flex;flex-direction:column;gap:20px}
.ink-dash-head{display:flex;align-items:center;gap:10px}
.ink-dash-title{font-size:18px;font-weight:660;letter-spacing:-.01em}
.ink-dash-meta{font-size:12px;color:var(--dsw-alias-label-secondary)}
.ink-dash-cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}
@media (max-width:720px){.ink-dash{padding:18px}.ink-dash-cards{grid-template-columns:repeat(2,1fr)}}
.ink-dash-card{padding:14px 16px;border:.5px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.ink-dash-card-label{font-size:11.5px;color:var(--dsw-alias-label-secondary);margin-bottom:6px}
.ink-dash-card-value{font-size:22px;font-weight:670;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.ink-dash-card-unit{font-size:11.5px;color:var(--dsw-alias-label-secondary);margin-left:4px;font-weight:400}
.ink-dash-section{display:flex;flex-direction:column;gap:10px}
.ink-dash-h{font-size:13px;font-weight:640;color:var(--dsw-alias-label-primary)}
.ink-dash-hint{font-size:11.5px;color:var(--dsw-alias-label-secondary);margin-left:8px;font-weight:400}
.ink-table{width:100%;border-collapse:collapse;font-size:12px}
.ink-table th{text-align:left;font-weight:600;color:var(--dsw-alias-label-secondary);font-size:11px;padding:6px 8px;border-bottom:.5px solid var(--dsw-alias-border-l1);white-space:nowrap}
.ink-table td{padding:7px 8px;border-bottom:.5px solid var(--dsw-alias-border-l1);vertical-align:middle}
.ink-table tr:last-child td{border-bottom:none}
.ink-num{font-variant-numeric:tabular-nums;text-align:right}
.ink-dash-trend{display:flex;align-items:flex-end;gap:6px;height:120px;padding-top:6px}
.ink-dash-day{flex:1 1 0;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:4px;height:100%}
.ink-dash-bar{width:100%;border-radius:4px 4px 0 0;background:var(--dsw-alias-brand-primary);opacity:.8;min-height:2px}
.ink-dash-bar-today{opacity:1}
.ink-dash-day-label{font-size:10px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.ink-rank{display:flex;flex-direction:column;gap:8px}
.ink-rank-row{display:flex;align-items:center;gap:10px;font-size:12px}
.ink-rate-head{display:flex;align-items:baseline;gap:8px;margin-bottom:2px}
.ink-rate-title{font-size:11.5px;color:var(--dsw-alias-label-primary);font-weight:600}
.ink-rate-peak{font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.ink-rate-stack{display:flex;flex-direction:column;gap:14px}
.ink-dash-2col{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:24px;align-items:center}
@media (max-width:760px){.ink-dash-2col{grid-template-columns:minmax(0,1fr)}}
.ink-bars{display:flex;flex-direction:column;gap:14px;min-width:0}
.ink-bars-row{display:flex;flex-direction:column;gap:4px;min-width:0}
.ink-bars-head{display:flex;align-items:baseline;gap:8px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.ink-bars-name{color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ink-bars-val{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);font-weight:600}
.ink-bars-track{height:10px;border-radius:5px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.ink-bars-fill{height:100%;border-radius:5px;opacity:.8}
.ink-rank-name{width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}
.ink-rank-track{flex:1 1 auto;height:8px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.ink-rank-fill{height:100%;border-radius:4px;background:var(--dsw-alias-brand-primary);opacity:.75}
.ink-rank-val{width:96px;text-align:right;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}
.ink-status-ok{color:var(--dsw-alias-state-success-primary)}
.ink-line-wrap{position:relative;width:100%;overflow:hidden}
.ink-line-svg{display:block;width:100%;height:auto}
.ink-legend{display:flex;flex-wrap:wrap;gap:12px;margin-top:8px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.ink-legend-item{display:inline-flex;align-items:center;gap:5px}
.ink-legend-dot{width:8px;height:8px;border-radius:2px;flex:0 0 auto}
.ink-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.ink-seg{display:inline-flex;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;overflow:hidden}
.ink-seg button{padding:4px 11px;border:none;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;cursor:pointer}
.ink-seg button+button{border-left:.5px solid var(--dsw-alias-border-l1)}
.ink-seg button:hover{background:var(--dsw-alias-bg-layer-2)}
.ink-seg button[data-on=true]{background:var(--dsw-alias-brand-primary);color:#fff}
.ink-sel{padding:4px 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px}
.ink-pager{display:flex;align-items:center;gap:8px;margin-top:10px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.ink-synclog{display:flex;flex-direction:column;gap:2px;font-size:11.5px}
.ink-syncrow{display:flex;align-items:baseline;gap:10px;padding:3px 0;border-bottom:.5px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary)}
.ink-syncrow:last-child{border-bottom:none}
.ink-empty-hint{font-size:11.5px;color:var(--dsw-alias-label-secondary);padding:12px 0}
.ink-status-bad{color:var(--dsw-alias-state-error-primary)}
`

    // ── pieces ──────────────────────────────────────────────────────────────

    /** Tone suffix for bars/dots. */
    function toneOf(percent) {
      if (percent === null) return ''
      if (percent >= 90) return '-error'
      if (percent >= 70) return '-warn'
      return ''
    }

    /** One 5h / 7d window row. */
    function WindowRow({ label, window: win, now }) {
      // A window the account does not have reports enabled:false with zeroed
      // limits — that is "no rate limit here", not "0 of 0 used".
      if (win === null || win === undefined || win.enabled === false) {
        return h('div', { className: 'ink-win' },
          h('div', { className: 'ink-win-row' },
            h('span', { className: 'ink-win-name' }, label),
            h('span', { className: 'ink-grow' }),
            h('span', { className: 'ink-win-val' }, win === null || win === undefined ? '不可读' : '未启用限速'),
          ))
      }
      const percent = percentOf(win.used, win.limit) ?? (Number.isFinite(win.ratio) ? (1 - win.ratio) * 100 : null)
      const tone = toneOf(percent)
      const reset = countdown(win.nextRecoverAt, now)
      return h('div', { className: 'ink-win' },
        h('div', { className: 'ink-win-row' },
          h('span', { className: 'ink-win-name' }, label),
          h('span', { className: 'ink-win-val' }, `${fmt(win.used)} / ${fmt(win.limit)}`),
          h('span', { className: 'ink-grow' }),
          h('span', { className: 'ink-win-val' }, percent === null ? '' : `${percent.toFixed(0)}%`),
        ),
        h('div', { className: 'ink-bar' },
          h('div', {
            className: `ink-bar-fill ${tone === '' ? '' : `ink-bar-fill${tone}`}`.trim(),
            style: { width: `${percent === null ? 0 : percent}%` },
          })),
        reset === '' ? null : h('div', { className: 'ink-sub', style: { marginTop: '2px' } }, reset),
      )
    }

    /** Seven-day column chart built from the locally mirrored day series. */
    function WeekBars({ days }) {
      const today = dayKey()
      const keys = []
      for (let index = 6; index >= 0; index -= 1) keys.push(shiftDay(today, -index))
      const values = keys.map((key) => {
        const row = days?.[key]
        return { key, value: Number.isFinite(row?.consumedCredits) ? row.consumedCredits : 0 }
      })
      const max = Math.max(1, ...values.map((item) => item.value))
      return h('div', { className: 'ink-days' },
        ...values.map((item) => h('div', { className: 'ink-day', key: item.key, title: `${item.key} · ${fmt(item.value)} 墨点` },
          h('div', {
            className: `ink-day-bar ${item.key === today ? 'ink-day-bar-today' : ''}`.trim(),
            style: { height: `${Math.max(3, (item.value / max) * 100)}%` },
          }),
          h('div', { className: 'ink-day-label' }, item.key.slice(8)),
        )))
    }

    /** Token input used when no credential is configured. */
    function TokenForm({ onSaved }) {
      const [token, setToken] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)

      const submit = async () => {
        const value = token.trim()
        if (value === '') return
        setBusy(true)
        setError(null)
        try {
          await sendJson('/credential', 'PUT', { token: value })
          setToken('')
          await onSaved()
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : String(problem))
        } finally {
          setBusy(false)
        }
      }

      return h('div', { className: 'ink-empty' },
        h('div', { className: 'ink-sub' }, '把端砚登录态里的 uaa-token 填进来，只存在本机 DSH 凭据库。'),
        h('ol', { className: 'ink-steps' },
          h('li', null, '打开 discovery.intern-ai.org.cn 并登录'),
          h('li', null, 'DevTools → Application → Local Storage'),
          h('li', null, '复制键 uaa-token 的值'),
        ),
        h('input', {
          className: 'ink-input',
          type: 'password',
          autoComplete: 'off',
          spellCheck: false,
          placeholder: 'uaa-token',
          value: token,
          onChange: (event) => setToken(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter') void submit()
          },
        }),
        h('div', { style: { display: 'flex', gap: '8px' } },
          h('button', { className: 'ink-btn ink-btn-primary', type: 'button', disabled: busy || token.trim() === '', onClick: submit },
            busy ? '保存中…' : '保存并同步'),
        ),
        error === null ? null : h('div', { className: 'ink-sub ink-err' }, error),
      )
    }

    /** The expanded panel. */
    function Panel({ view, onClose, anchor }) {
      const snapshot = view.snapshot
      const state = snapshot?.state
      const health = healthOf(snapshot)
      const [now, setNow] = React.useState(() => Date.now())
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [editing, setEditing] = React.useState(false)
      const box = React.useRef(null)

      // A 5s tick keeps the reset countdown honest without re-rendering the
      // whole popover (and its accessibility subtree) every second.
      React.useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 5000)
        return () => clearInterval(timer)
      }, [])

      React.useEffect(() => {
        const onPointerDown = (event) => {
          const chip = anchor.current
          if (box.current?.contains(event.target)) return
          if (chip?.contains(event.target)) return
          onClose()
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') onClose()
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [onClose, anchor])

      const rect = anchor.current?.getBoundingClientRect()
      const style = {
        left: `${Math.max(8, Math.min(rect ? rect.left : 16, window.innerWidth - 352))}px`,
        bottom: `${Math.max(8, window.innerHeight - (rect ? rect.top : window.innerHeight) + 8)}px`,
      }

      const sync = async () => {
        setBusy(true)
        setError(null)
        try {
          await view.refresh(true)
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : String(problem))
        } finally {
          setBusy(false)
        }
      }

      const credential = state?.credential ?? { configured: false }
      const windowsEnabled = ['5h', '7d'].some((key) => state?.windows?.[key]?.enabled === true)
      const balance = state?.balance
      const packages = Array.isArray(state?.packages) ? state.packages : []
      const today = state?.today
      const remaining = balance?.remainingCredits ?? null

      const body = credential.configured !== true || editing
        ? h(TokenForm, { onSaved: async () => { setEditing(false); await view.refresh(true) } })
        : h(React.Fragment, null,
          h('div', { className: 'ink-hero' },
            h('span', { className: 'ink-hero-num' }, fmt(remaining)),
            h('span', { className: 'ink-hero-unit' }, '剩余墨点'),
            packages.length === 0 ? null : h('span', { className: 'ink-grow' }),
            packages.length === 0
              ? null
              : h('span', { className: 'ink-hero-unit' }, `${packages.length} 个墨点包`),
          ),
          windowsEnabled
            ? h(React.Fragment, null,
              h(WindowRow, { label: '5 小时窗口', window: state?.windows?.['5h'] ?? null, now }),
              h(WindowRow, { label: '7 天窗口', window: state?.windows?.['7d'] ?? null, now }))
            : h('div', { className: 'ink-sub', style: { margin: '2px 0 8px' } }, '该账号没有 5 小时 / 7 天限速窗口'),
          h('div', { className: 'ink-grid' },
            h('div', { className: 'ink-cell' },
              h('div', { className: 'ink-cell-label' }, '今日墨点'),
              h('div', { className: 'ink-cell-value' }, fmt(today?.consumedCredits ?? null))),
            h('div', { className: 'ink-cell' },
              h('div', { className: 'ink-cell-label' }, '今日请求'),
              h('div', { className: 'ink-cell-value' }, fmt(today?.requestCount ?? null))),
            h('div', { className: 'ink-cell' },
              h('div', { className: 'ink-cell-label' }, '今日 Token'),
              h('div', { className: 'ink-cell-value' }, fmt(today?.totalTokens ?? null))),
          ),
          packages.length === 0
            ? null
            : h(React.Fragment, null,
              h('div', { className: 'ink-section' }, '墨点包'),
              h('div', { className: 'ink-logs' },
                ...packages.slice(0, 4).map((pkg, index) => h('div', { className: 'ink-log', key: pkg.id ?? index },
                  h('span', { className: 'ink-log-model', title: pkg.name ?? '' }, pkg.name ?? '墨点包'),
                  h('span', { className: 'ink-grow' }),
                  h('span', { className: 'ink-log-credit' }, `${fmt(pkg.remainingCredits)} / ${fmt(pkg.totalCredits)}`),
                ))))
          ,
          h('div', { className: 'ink-section' }, '近 7 天墨点'),
          h(WeekBars, { days: state?.days ?? {} }),
          Array.isArray(state?.logs) && state.logs.length > 0
            ? h(React.Fragment, null,
              h('div', { className: 'ink-section' }, '最近请求'),
              h('div', { className: 'ink-logs' },
                ...state.logs.slice(0, 4).map((row, index) => h('div', { className: 'ink-log', key: `${row.id ?? index}` },
                  h('span', { className: 'ink-log-model' }, row.model ?? '未知模型'),
                  h('span', { className: 'ink-grow' }),
                  h('span', { className: 'ink-log-credit' }, fmt(row.consumedCredits)),
                  h('span', null, clock(row.createdAt)),
                ))))
            : null,
          state?.lastSync?.ok === false
            ? h('div', { className: 'ink-note ink-err' }, `同步失败：${state.lastSync.message ?? state.lastSync.kind ?? '未知原因'}`)
            : null,
        )

      return createPortal(h('div', { className: 'ink-panel', style, ref: box, role: 'dialog', 'aria-label': '端砚墨点用量' },
        h('style', null, CSS),
        h('div', { className: 'ink-head' },
          h('span', { className: `ink-dot ink-dot-${health.tone}`.replace('ink-dot-idle', 'ink-dot') }),
          h('span', { className: 'ink-title' }, '端砚墨点'),
          h('span', { className: 'ink-sub' }, health.label),
          h('span', { className: 'ink-grow' }),
          credential.configured === true && editing === false
            ? h('button', { className: 'ink-icon-btn', type: 'button', title: '更换 token', onClick: () => setEditing(true) }, '⚙')
            : null,
          h('button', { className: 'ink-icon-btn', type: 'button', title: '关闭', onClick: onClose, 'aria-label': '关闭' }, '×'),
        ),
        body,
        h('div', { className: 'ink-foot' },
          h('span', { className: 'ink-sub' }, state?.lastSync ? `更新于 ${since(state.lastSync.at)}` : '尚未同步'),
          h('span', { className: 'ink-grow' }),
          h('button', { className: 'ink-btn', type: 'button', disabled: busy || credential.configured !== true, onClick: sync },
            busy ? '同步中…' : '立即同步'),
        ),
        error === null ? null : h('div', { className: 'ink-note ink-err' }, error),
      ), document.body)
    }

    /** One `5h 32%` tag in the chip; colour follows the same thresholds as the bars. */
    function PercentTag({ label, percent }) {
      const tone = toneOf(percent)
      const className = tone === '' ? 'ink-chip-pct' : `ink-chip-${tone.slice(1)}`
      return h(React.Fragment, null,
        h('span', { className: 'ink-sep' }),
        h('span', { className: className, title: `${label} 窗口已用 ${percent.toFixed(0)}%` }, `${label} ${percent.toFixed(0)}%`),
      )
    }

    /** Series palette: readable on both themes, no theme token needed. */
    const SERIES_COLORS = ['#2f6fb2', '#e0851f', '#2f9e6f', '#8b5cf6', '#d94a4a', '#0f9fae', '#b8860b', '#c1568a']

    /**
     * Stacked area chart drawn as plain SVG.
     *
     * Stacking (not overlapping lines) matches the console's own trend chart and
     * makes the day total readable at a glance: the top edge is the sum.
     * @param {{dates: string[], series: Array<{model: string, values: number[]}>, total: number}} data - timeline.
     */
    function AreaChart({ data }) {
      const dates = data.dates ?? []
      const series = data.series ?? []
      if (dates.length === 0 || series.length === 0) {
        return h('div', { className: 'ink-empty-hint' }, '所选时间段没有用量数据')
      }
      const W = 720
      const H = 220
      const PAD = { left: 46, right: 12, top: 12, bottom: 26 }
      const innerW = W - PAD.left - PAD.right
      const innerH = H - PAD.top - PAD.bottom

      // 大的画在下面，堆叠后轮廓更稳
      const ordered = [...series].sort(
        (a, b) => b.values.reduce((x, y) => x + y, 0) - a.values.reduce((x, y) => x + y, 0),
      )
      const totals = ordered.map((row) => row.values.reduce((x, y) => x + y, 0))
      const max = Math.max(1, ...dates.map((_, index) => ordered.reduce((sum, row) => sum + (row.values[index] ?? 0), 0)))

      const step = (() => {
        const raw = max / 4
        const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, raw)))
        const unit = raw / magnitude
        const pick = unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10
        return pick * magnitude
      })()
      const top = Math.max(step, Math.ceil(max / step) * step)
      const x = (index) => PAD.left + (dates.length === 1 ? innerW / 2 : (index / (dates.length - 1)) * innerW)
      const y = (value) => PAD.top + innerH - (value / top) * innerH

      const gridLines = []
      for (let value = 0; value <= top + 1e-9; value += step) {
        gridLines.push(h('g', { key: `g${value}` },
          h('line', {
            x1: PAD.left, x2: W - PAD.right, y1: y(value), y2: y(value),
            stroke: 'currentColor', 'stroke-width': 1, opacity: value === 0 ? 0.32 : 0.12,
          }),
          h('text', {
            x: PAD.left - 8, y: y(value) + 3.5, 'text-anchor': 'end',
            'font-size': 10, fill: 'currentColor', opacity: 0.6,
          }, fmt(value)),
        ))
      }

      // 标签太密时隔几个画一个；日界与最后一个一定画。小时桶跨天时，日界那
      // 一格改显示日期，否则「20 时」会在同一张图里出现两次。
      const hourly = data.hourly === true
      const dayStarts = new Set(data.dayStarts ?? [])
      const dayLabels = data.dayLabels ?? []
      const labelEvery = Math.max(1, Math.ceil(dates.length / 8))
      const chosen = new Set()
      for (let index = 0; index < dates.length; index += labelEvery) chosen.add(index)
      for (const index of dayStarts) chosen.add(index)
      const last = dates.length - 1
      chosen.add(last)
      for (const index of [...chosen]) {
        if (index !== last && last - index < labelEvery && !dayStarts.has(index)) chosen.delete(index)
      }
      const labelOf = (index) => {
        if (!hourly) return dates[index].slice(5)
        if (dayStarts.has(index)) return (dayLabels[index] ?? '').slice(5)
        return dates[index] + '时'
      }
      const xLabels = dates.map((date, index) => (chosen.has(index)
        ? h('text', {
          key: `x${index}-${date}`, x: x(index), y: H - 8, 'text-anchor': 'middle',
          'font-size': 10, fill: 'currentColor', opacity: 0.6,
        }, labelOf(index))
        : null))

      // 累计高度：第 i 层画在 cum[i] 与 cum[i+1] 之间
      const colors = ordered.map((_, index) => SERIES_COLORS[index % SERIES_COLORS.length])
      const cumulative = new Array(dates.length).fill(0)
      const layers = []
      const strokes = []
      for (let s = 0; s < ordered.length; s += 1) {
        const row = ordered[s]
        const lower = [...cumulative]
        for (let i = 0; i < dates.length; i += 1) cumulative[i] += row.values[i] ?? 0
        const upper = [...cumulative]
        const forward = upper.map((value, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(value).toFixed(1)}`).join(' ')
        const backward = lower.map((value, i) => `L${x(dates.length - 1 - i).toFixed(1)},${y(lower[dates.length - 1 - i]).toFixed(1)}`).join(' ')
        layers.push(h('path', {
          key: `a${row.model}`,
          d: `${forward} ${backward} Z`,
          fill: colors[s],
          'fill-opacity': 0.55,
          stroke: 'none',
        }))
        strokes.push(h('path', {
          key: `l${row.model}`,
          d: forward,
          fill: 'none',
          stroke: colors[s],
          'stroke-width': 1.6,
          'stroke-linejoin': 'round',
          'vector-effect': 'non-scaling-stroke',
        }))
      }

      return h('div', null,
        h('div', { className: 'ink-line-wrap' },
          h('svg', {
            className: 'ink-line-svg', viewBox: `0 0 ${W} ${H}`,
            role: 'img', 'aria-label': '模型墨点用量趋势',
            style: { color: 'var(--dsw-alias-label-secondary)' },
          },
            ...gridLines,
            ...layers,
            ...strokes,
            ...xLabels,
          )),
        h('div', { className: 'ink-legend' },
          ...ordered.map((row, index) => h('span', { className: 'ink-legend-item', key: row.model },
            h('span', {
              className: 'ink-legend-dot',
              style: { background: colors[index] },
            }),
            row.model,
            h('span', { style: { opacity: 0.7 } }, ' ' + fmt(totals[index])),
          )),
          data.restCount > 0
            ? h('span', { className: 'ink-legend-item' },
              `另有 ${data.restCount} 个模型合计 ${fmt(data.restCredits)} 墨点`)
            : null,
          data.truncated === true
            ? h('span', { className: 'ink-legend-item' },
              `仅统计最近 ${data.sampleCount} 条请求`)
            : null,
        ),
      )
    }

    /**
     * Donut chart for the model mix, with the sub-2% tail folded into 其他.
     * @param {{items: Array<{model: string, credits: number}>}} props - ranked rows.
     */
    function Donut({ items }) {
      const total = items.reduce((sum, row) => sum + (row.credits ?? 0), 0)
      if (total <= 0) return h('div', { className: 'ink-empty-hint' }, '暂无数据')
      const threshold = total * 0.02
      const main = items.filter((row) => (row.credits ?? 0) >= threshold)
      const rest = items.filter((row) => (row.credits ?? 0) < threshold)
      const slices = [
        ...main.map((row, index) => ({ label: row.model, value: row.credits ?? 0, color: SERIES_COLORS[index % SERIES_COLORS.length] })),
        ...(rest.length === 0
          ? []
          : [{ label: '其他', value: rest.reduce((sum, row) => sum + (row.credits ?? 0), 0), color: '#9aa4b2' }]),
      ]

      const SIZE = 180
      const R = 82
      const r = 50
      const cx = SIZE / 2
      const cy = SIZE / 2
      // A single slice spans the full circle, where start and end coincide and an
      // arc path degenerates; a stroked ring is the exact equivalent.
      if (slices.length === 1) {
        return h('div', { style: { display: 'flex', alignItems: 'center', gap: '18px', flexWrap: 'wrap' } },
          h('svg', { width: SIZE, height: SIZE, viewBox: `0 0 ${SIZE} ${SIZE}`, role: 'img', 'aria-label': '模型墨点占比' },
            h('circle', {
              cx, cy, r: (R + r) / 2,
              fill: 'none', stroke: slices[0].color, 'stroke-width': R - r,
            }),
            h('text', { x: cx, y: cy - 4, 'text-anchor': 'middle', 'font-size': 11, fill: 'currentColor', opacity: 0.6 }, '合计'),
            h('text', { x: cx, y: cy + 14, 'text-anchor': 'middle', 'font-size': 13, 'font-weight': 640, fill: 'currentColor' }, fmt(total)),
          ),
          h('div', { className: 'ink-legend', style: { flexDirection: 'column', alignItems: 'flex-start', gap: '6px', maxWidth: '260px' } },
            h('span', { className: 'ink-legend-item' },
              h('span', { className: 'ink-legend-dot', style: { background: slices[0].color } }),
              h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '170px' } }, slices[0].label),
              h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '100%'),
            )),
        )
      }

      let angle = -Math.PI / 2
      const arcs = slices.map((slice, index) => {
        const span = (slice.value / total) * Math.PI * 2
        const start = angle
        const end = angle + span
        angle = end
        const large = span > Math.PI ? 1 : 0
        const p = (radius, theta) => [cx + radius * Math.cos(theta), cy + radius * Math.sin(theta)]
        const [x0, y0] = p(R, start)
        const [x1, y1] = p(R, end)
        const [x2, y2] = p(r, end)
        const [x3, y3] = p(r, start)
        const d = `M${x0.toFixed(2)},${y0.toFixed(2)} A${R},${R} 0 ${large} 1 ${x1.toFixed(2)},${y1.toFixed(2)} L${x2.toFixed(2)},${y2.toFixed(2)} A${r},${r} 0 ${large} 0 ${x3.toFixed(2)},${y3.toFixed(2)} Z`
        return h('path', { key: `${slice.label}-${index}`, d, fill: slice.color },
          h('title', null, `${slice.label} · ${fmt(slice.value)} 墨点 · ${((slice.value / total) * 100).toFixed(1)}%`))
      })

      return h('div', { style: { display: 'flex', alignItems: 'center', gap: '18px', flexWrap: 'wrap' } },
        h('svg', { width: SIZE, height: SIZE, viewBox: `0 0 ${SIZE} ${SIZE}`, role: 'img', 'aria-label': '模型墨点占比' },
          ...arcs,
          h('text', { x: cx, y: cy - 4, 'text-anchor': 'middle', 'font-size': 11, fill: 'currentColor', opacity: 0.6 }, '合计'),
          h('text', { x: cx, y: cy + 14, 'text-anchor': 'middle', 'font-size': 13, 'font-weight': 640, fill: 'currentColor' }, fmt(total)),
        ),
        h('div', { className: 'ink-legend', style: { flexDirection: 'column', alignItems: 'flex-start', gap: '6px', maxWidth: '260px' } },
          ...slices.map((slice, index) => h('span', { className: 'ink-legend-item', key: `${slice.label}-${index}` },
            h('span', { className: 'ink-legend-dot', style: { background: slice.color } }),
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '170px' } }, slice.label),
            h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, ((slice.value / total) * 100).toFixed(1) + '%'),
          ))),
      )
    }

    /**
     * One rate-limit chart: per-minute bars plus a dashed line at the account's
     * limit. The limit line is the whole point — it turns "how much did I use"
     * into "how close am I to the ceiling".
     * @param {{title: string, buckets: Array<{at: number, tokens: number, requests: number}>, limit: number|null, pick: (bucket: object) => number, unit: string}} props - chart inputs.
     */
    function RateChart({ title, buckets, limit, pick, unit, perMinute = 1 }) {
      if (buckets.length === 0) return h('div', { className: 'ink-empty-hint' }, '没有数据')
      const W = 720
      const H = 108
      const PAD = { left: 52, right: 74, top: 10, bottom: 18 }
      const innerW = W - PAD.left - PAD.right
      const innerH = H - PAD.top - PAD.bottom

      // 每个桶的值已经是"该区间内最忙一分钟"的速率，可直接与每分钟限额比较。
      const values = buckets.map(pick)
      const peak = Math.max(...values, 0)
      // The axis must contain both the data and the limit, otherwise the limit
      // line would float above the plot or squash the bars.
      const ceiling = Math.max(peak, limit ?? 0, 1) * 1.08
      const x = (index) => PAD.left + (index + 0.5) * (innerW / buckets.length)
      const y = (value) => PAD.top + innerH - (value / ceiling) * innerH
      const barW = Math.max(1.6, Math.min(12, (innerW / buckets.length) * 0.72))

      const bars = buckets.map((bucket, index) => {
        const value = values[index]
        if (value <= 0) return null
        const ratio = limit !== null && limit > 0 ? value / limit : 0
        const color = ratio >= 0.9 ? 'var(--dsw-alias-state-error-primary)'
          : ratio >= 0.7 ? 'var(--dsw-alias-state-warn-primary)'
            : 'var(--dsw-alias-brand-primary)'
        const time = new Date(bucket.at)
        const hhmm = String(time.getHours()).padStart(2, '0') + ':' + String(time.getMinutes()).padStart(2, '0')
        return h('rect', {
          key: bucket.at, x: x(index) - barW / 2, y: y(value),
          width: barW, height: Math.max(0.8, y(0) - y(value)),
          fill: color, 'fill-opacity': 0.85, rx: 1,
        }, h('title', null, `${hhmm} · ${fmt(value)} ${unit}${limit === null ? '' : ' · ' + ((value / limit) * 100).toFixed(0) + '%'}`))
      })

      // Three horizontal guides: the limit itself, and its 70% / 90% thresholds.
      const guides = []
      if (limit !== null && limit > 0) {
        for (const [ratio, label, dash] of [[1, '限额', '4 3'], [0.9, '90%', '2 4'], [0.7, '70%', '2 4']]) {
          const value = limit * ratio
          if (value > ceiling) continue
          guides.push(h('line', {
            key: `g${ratio}`, x1: PAD.left, x2: W - PAD.right, y1: y(value), y2: y(value),
            stroke: ratio === 1 ? 'currentColor' : 'currentColor',
            'stroke-width': ratio === 1 ? 1.4 : 1,
            'stroke-dasharray': dash,
            opacity: ratio === 1 ? 0.75 : 0.3,
          }))
          if (ratio === 1) {
            guides.push(h('text', {
              key: 'gl', x: W - PAD.right + 5, y: y(value) + 3.5,
              'font-size': 9.5, fill: 'currentColor', opacity: 0.8,
            }, '限额 ' + fmt(limit)))
          }
        }
      }

      const xLabels = [0, Math.floor(buckets.length / 2), buckets.length - 1].map((index) => {
        const time = new Date(buckets[index].at)
        return h('text', {
          key: `l${index}`, x: x(index), y: H - 4, 'text-anchor': 'middle',
          'font-size': 9.5, fill: 'currentColor', opacity: 0.55,
        }, String(time.getHours()).padStart(2, '0') + ':' + String(time.getMinutes()).padStart(2, '0'))
      })

      return h('div', null,
        h('div', { className: 'ink-rate-head' },
          h('span', { className: 'ink-rate-title' }, title),
          h('span', { className: 'ink-rate-peak' },
            '峰值 ' + fmt(peak) + (limit === null || limit <= 0 ? '' : ' · ' + ((peak / limit) * 100).toFixed(0) + '%')),
        ),
        h('div', { className: 'ink-line-wrap' },
          h('svg', {
            className: 'ink-line-svg', viewBox: `0 0 ${W} ${H}`, role: 'img',
            'aria-label': title, style: { color: 'var(--dsw-alias-label-secondary)' },
          },
            h('line', {
              x1: PAD.left, x2: W - PAD.right, y1: y(0), y2: y(0),
              stroke: 'currentColor', 'stroke-width': 1, opacity: 0.3,
            }),
            ...guides,
            ...bars,
            ...xLabels,
          )),
      )
    }

    /**
     * Horizontal bars ranking models by throughput (输出 token / 耗时).
     *
     * Mirrors the console's second chart beside the pie: the pie answers "who
     * spent the most", this answers "who answered the fastest".
     * @param {{items: Array<{model: string, tokensPerSecond: number|null}>}} props - model aggregates.
     */
    function ThroughputBars({ items }) {
      const rows = [...items]
        .filter((row) => Number.isFinite(row.tokensPerSecond))
        .sort((a, b) => b.tokensPerSecond - a.tokensPerSecond)
      const missing = items.filter((row) => !Number.isFinite(row.tokensPerSecond))
      if (rows.length === 0) {
        return h('div', { className: 'ink-empty-hint' },
          '暂无吞吐量样本', missing.length > 0 ? `（${missing.length} 个模型不在抽样范围内）` : '')
      }
      const max = Math.max(...rows.map((row) => row.tokensPerSecond))
      return h('div', { className: 'ink-bars' },
        ...rows.map((row, index) => h('div', { className: 'ink-bars-row', key: row.model },
          h('div', { className: 'ink-bars-head' },
            h('span', {
              className: 'ink-legend-dot',
              style: { background: SERIES_COLORS[index % SERIES_COLORS.length], flex: '0 0 auto' },
            }),
            h('span', { className: 'ink-bars-name', title: row.model }, row.model),
            h('span', { className: 'ink-grow' }),
            h('span', { className: 'ink-bars-val' }, row.tokensPerSecond.toFixed(1)),
            h('span', null, 'tokens/s'),
          ),
          h('div', { className: 'ink-bars-track' },
            h('div', {
              className: 'ink-bars-fill',
              style: {
                width: Math.max(2, (row.tokensPerSecond / max) * 100) + '%',
                background: SERIES_COLORS[index % SERIES_COLORS.length],
              },
            })),
        )),
        missing.length === 0
          ? null
          : h('div', { className: 'ink-dash-meta' },
            `另有 ${missing.length} 个模型没有可用的耗时数据（窗口内无计时记录）`),
      )
    }

    /** Sidebar entry glyph: the ink drop inside a usage ring, 16px. */
    function PanelIcon() {
      return h('svg', { width: 16, height: 16, viewBox: '0 0 36 36', fill: 'none', 'aria-hidden': true },
        h('circle', { cx: 18, cy: 18, r: 14.5, stroke: 'currentColor', 'stroke-width': 3.2, opacity: 0.28 }),
        h('circle', {
          cx: 18, cy: 18, r: 14.5, stroke: 'currentColor', 'stroke-width': 3.2, 'stroke-linecap': 'round',
          'stroke-dasharray': '59 92', transform: 'rotate(-90 18 18)',
        }),
        h('path', { d: 'M18 11.4c0 0-4.7 5.5-4.7 9.2a4.7 4.7 0 0 0 9.4 0c0-3.7-4.7-9.2-4.7-9.2Z', fill: 'currentColor' }),
      )
    }

    /** One page of request logs, refetched whenever the filter or page changes. */
    function useLogs(query) {
      const [data, setData] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)

      const key = `${query.page}|${query.pageSize}|${query.model ?? ''}|${query.status ?? ''}|${query.span ?? ''}|${query.reload ?? 0}`
      React.useEffect(() => {
        let disposed = false
        setLoading(true)
        const params = new URLSearchParams({
          page: String(query.page),
          pageSize: String(query.pageSize),
        })
        if (query.model) params.set('model', query.model)
        if (query.status) params.set('status', query.status)
        if (query.span) params.set('span', String(query.span))
        getJson('/logs?' + params.toString())
          .then((body) => {
            if (disposed) return
            setData(body?.logs ?? null)
            setError(null)
          })
          .catch((problem) => {
            if (disposed) return
            setError(problem instanceof Error ? problem.message : String(problem))
          })
          .finally(() => {
            if (!disposed) setLoading(false)
          })
        return () => { disposed = true }
      }, [key])

      return { data, loading, error }
    }

    /** One range of the per-model timeline. */
    function useSeries(span, reload) {
      const [data, setData] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)

      React.useEffect(() => {
        let disposed = false
        setLoading(true)
        getJson(`/series?span=${span}`)
          .then((body) => {
            if (disposed) return
            setData(body?.series ?? null)
            setError(null)
          })
          .catch((problem) => {
            if (disposed) return
            setError(problem instanceof Error ? problem.message : String(problem))
          })
          .finally(() => {
            if (!disposed) setLoading(false)
          })
        return () => { disposed = true }
      }, [span, reload])

      return { data, loading, error }
    }

    /** Per-minute TPM / RPM over the recent past. */
    function useRates(minutes, reload) {
      const [data, setData] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)

      React.useEffect(() => {
        let disposed = false
        setLoading(true)
        getJson(`/rates?minutes=${minutes}`)
          .then((body) => {
            if (disposed) return
            setData(body?.rates ?? null)
            setError(null)
          })
          .catch((problem) => {
            if (disposed) return
            setError(problem instanceof Error ? problem.message : String(problem))
          })
          .finally(() => {
            if (!disposed) setLoading(false)
          })
        return () => { disposed = true }
      }, [minutes, reload])

      return { data, loading, error }
    }

    /** Per-model aggregates for the same span. */
    function useModelStats(span, reload) {
      const [data, setData] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)

      React.useEffect(() => {
        let disposed = false
        setLoading(true)
        getJson(`/models?span=${span}`)
          .then((body) => {
            if (disposed) return
            setData(body?.stats ?? null)
            setError(null)
          })
          .catch((problem) => {
            if (disposed) return
            setError(problem instanceof Error ? problem.message : String(problem))
          })
          .finally(() => {
            if (!disposed) setLoading(false)
          })
        return () => { disposed = true }
      }, [span, reload])

      return { data, loading, error }
    }

    /** Full-page dashboard, opened from the left sidebar above the workspace list. */
    function Dashboard() {
      const view = useSnapshot()
      const snapshot = view.snapshot
      const state = snapshot?.state
      const health = healthOf(snapshot)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [span, setSpan] = React.useState('14d')
      const [reload, setReload] = React.useState(0)
      const [page, setPage] = React.useState(1)
      const [pageSize] = React.useState(20)
      const [model, setModel] = React.useState('')
      const [status, setStatus] = React.useState('')

      const credential = state?.credential ?? { configured: false }
      const packages = Array.isArray(state?.packages) ? state.packages : []
      const today = state?.today
      const range = state?.range
      const days_ = state?.days ?? {}
      const hasWindow = ['5h', '7d'].some((key) => state?.windows?.[key]?.enabled === true)
      const syncHistory = Array.isArray(state?.syncHistory) ? [...state.syncHistory].reverse() : []

      // The day chart is local (already mirrored); the model timeline and the
      // log table are server-side reads, so they follow the chosen span/filter.
      const timeline = useSeries(span, reload)
      const modelStats = useModelStats(span, reload)
      const [rateMinutes, setRateMinutes] = React.useState(60)
      const rates = useRates(rateMinutes, reload)
      const logs = useLogs({ page, pageSize, model, status, span, reload })

      const todayKey = dayKey()
      const trendDays = []
      for (let index = 13; index >= 0; index -= 1) trendDays.push(shiftDay(todayKey, -index))
      const trendValues = trendDays.map((key) => ({
        key,
        value: Number.isFinite(days_[key]?.consumedCredits) ? days_[key].consumedCredits : 0,
      }))
      const trendMax = Math.max(1, ...trendValues.map((item) => item.value))
      const trendTotal = trendValues.reduce((sum, item) => sum + item.value, 0)

      const modelOptions = (range?.modelRank ?? []).map((row) => row.model).filter(Boolean)
      const totalPages = logs.data ? Math.max(1, Math.ceil(logs.data.total / logs.data.pageSize)) : 1

      const sync = async () => {
        setBusy(true)
        setError(null)
        try {
          await view.refresh(true)
          setReload((value) => value + 1)
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : String(problem))
        } finally {
          setBusy(false)
        }
      }

      const statusLabel = (value) => {
        if (value === 'available') return '可用'
        if (value === 'unused') return '未使用'
        if (value === 'used_up') return '已用完'
        return value ?? '—'
      }
      const cycleLabel = (cycle) => {
        if (cycle === 'monthly') return '按月'
        if (cycle === 'once') return '一次性'
        return cycle ?? '—'
      }

      const packageRows = packages.map((pkg, index) => h('tr', { key: pkg.id ?? index },
        h('td', null, pkg.name ?? '—'),
        h('td', null, cycleLabel(pkg.cycleType)),
        h('td', { className: 'ink-num' }, fmt(pkg.remainingCredits) + ' / ' + fmt(pkg.totalCredits)),
        h('td', null, pkg.cycleEnd ? new Date(pkg.cycleEnd).toLocaleDateString('zh-CN') : '—'),
        h('td', null, statusLabel(pkg.status)),
      ))

      const trendBars = trendValues.map((item) => h('div', {
        className: 'ink-dash-day', key: item.key,
        title: item.key + ' · ' + fmt(item.value) + ' 墨点',
      },
        h('div', {
          className: ('ink-dash-bar ' + (item.key === todayKey ? 'ink-dash-bar-today' : '')).trim(),
          style: { height: Math.max(2, (item.value / trendMax) * 100) + '%' },
        }),
        h('div', { className: 'ink-dash-day-label' }, item.key.slice(5)),
      ))

      const logRows = (logs.data?.rows ?? []).map((row, index) => h('tr', { key: row.id ?? index },
        h('td', { className: 'ink-num' },
          row.createdAt
            ? new Date(row.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
            : '—'),
        h('td', null, row.model ?? '—'),
        h('td', null, row.keyName ?? '—'),
        h('td', { className: 'ink-num' }, fmt(row.promptTokens)),
        h('td', { className: 'ink-num' }, fmt(row.outputTokens)),
        h('td', { className: 'ink-num' }, fmt(row.cacheTokens)),
        h('td', { className: 'ink-num' }, fmt(row.consumedCredits)),
        h('td', { className: 'ink-num' },
          row.durationMs === null || row.durationMs === undefined ? '—' : (row.durationMs / 1000).toFixed(1) + 's'),
        h('td', { className: row.status === 'SUCCEEDED' ? 'ink-status-ok' : 'ink-status-bad' },
          row.status === 'SUCCEEDED' ? '成功' : (row.status ?? '—')),
      ))

      const syncRows = syncHistory.slice(0, 8).map((row, index) => h('div', { className: 'ink-syncrow', key: row.at ?? index },
        h('span', { style: { width: '128px', flex: '0 0 auto' } },
          new Date(row.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })),
        h('span', { className: row.ok ? 'ink-status-ok' : 'ink-status-bad', style: { width: '42px', flex: '0 0 auto' } },
          row.ok ? '成功' : '失败'),
        h('span', { style: { width: '58px', flex: '0 0 auto' } }, (row.ms ?? 0) + 'ms'),
        h('span', { style: { width: '36px', flex: '0 0 auto' } }, row.full ? '全量' : '增量'),
        h('span', { className: 'ink-grow', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          row.ok ? Object.keys(row.report ?? {}).filter((key) => row.report[key] === 'ok').join(' · ') : (row.message ?? row.kind ?? '')),
      ))

      return h('div', { className: 'ink-dash' },
        h('style', null, CSS),
        h('div', { className: 'ink-dash-inner' },
          h('div', { className: 'ink-dash-head' },
            h('span', { className: ('ink-dot ink-dot-' + health.tone).replace('ink-dot-idle', 'ink-dot') }),
            h('span', { className: 'ink-dash-title' }, '端砚墨点'),
            h('span', { className: 'ink-dash-meta' }, health.label),
            h('span', { className: 'ink-grow' }),
            h('span', { className: 'ink-dash-meta' },
              state?.lastSync ? '更新于 ' + since(state.lastSync.at) : '尚未同步'),
            h('button', {
              className: 'ink-btn', type: 'button',
              disabled: busy || credential.configured !== true,
              onClick: sync,
            }, busy ? '同步中…' : '立即同步'),
          ),

          credential.configured !== true
            ? h(TokenForm, { onSaved: async () => { await view.refresh(true) } })
            : null,

          h('div', { className: 'ink-dash-cards' },
            h('div', { className: 'ink-dash-card' },
              h('div', { className: 'ink-dash-card-label' }, '剩余墨点'),
              h('div', { className: 'ink-dash-card-value' }, fmt(state?.balance?.remainingCredits ?? null))),
            h('div', { className: 'ink-dash-card' },
              h('div', { className: 'ink-dash-card-label' }, '今日墨点'),
              h('div', { className: 'ink-dash-card-value' }, fmt(today?.consumedCredits ?? null))),
            h('div', { className: 'ink-dash-card' },
              h('div', { className: 'ink-dash-card-label' }, '今日请求'),
              h('div', { className: 'ink-dash-card-value' }, fmt(today?.requestCount ?? null),
                h('span', { className: 'ink-dash-card-unit' }, '次'))),
            h('div', { className: 'ink-dash-card' },
              h('div', { className: 'ink-dash-card-label' }, '今日 Token'),
              h('div', { className: 'ink-dash-card-value' }, fmt(today?.totalTokens ?? null))),
          ),

          h('div', { className: 'ink-dash-section' },
            h('div', { className: 'ink-toolbar' },
              h('div', { className: 'ink-dash-h' }, timeline.data?.hourly === true ? '模型墨点趋势（按小时）' : '模型墨点趋势'),
              h('span', { className: 'ink-grow' }),
              h('div', { className: 'ink-seg' },
                ...[
                  ['today', '今天'], ['24h', '24 小时'], ['48h', '48 小时'],
                  ['7d', '7 天'], ['14d', '14 天'], ['30d', '30 天'],
                ].map(([value, label]) => h('button', {
                  key: value, type: 'button', 'data-on': span === value,
                  onClick: () => { setSpan(value); setPage(1) },
                }, label))),
            ),
            timeline.loading
              ? h('div', { className: 'ink-empty-hint' }, '载入中…')
              : timeline.error
                ? h('div', { className: 'ink-empty-hint ink-err' }, timeline.error)
                : h(AreaChart, { data: timeline.data ?? { dates: [], series: [] } }),
          ),

          h('div', { className: 'ink-dash-section' },
            h('div', { className: 'ink-dash-h' }, '模型用量分布',
              h('span', { className: 'ink-dash-hint' },
                modelStats.data
                  ? (modelStats.data.spanLabel ?? '')
                    + (modelStats.data.sampleCount > 0
                      ? ' · 耗时基于窗口内 ' + modelStats.data.sampleCount + ' 条请求'
                      : '')
                    + (modelStats.data.truncated === true ? '（条数超出上限，仅统计部分）' : '')
                  : '')),
            modelStats.loading
              ? h('div', { className: 'ink-empty-hint' }, '载入中…')
              : modelStats.error
                ? h('div', { className: 'ink-empty-hint ink-err' }, modelStats.error)
                : (modelStats.data?.models?.length ?? 0) === 0
                  ? h('div', { className: 'ink-empty-hint' }, '暂无数据')
                  : h('div', null,
                    h('div', { className: 'ink-dash-2col' },
                      h(Donut, { items: modelStats.data.models }),
                      h('div', null,
                        h('div', { className: 'ink-dash-meta', style: { marginBottom: '10px' } }, '吞吐量（输出 token / 耗时）'),
                        h(ThroughputBars, { items: modelStats.data.models }),
                      ),
                    ),
                    h('table', { className: 'ink-table', style: { marginTop: '14px' } },
                      h('thead', null, h('tr', null,
                        h('th', null, '模型'),
                        h('th', { style: { textAlign: 'right' }, title: '按平台汇总口径统计，只含成功请求' }, '请求数'),
                        h('th', { style: { textAlign: 'right' } }, '输入 Token'),
                        h('th', { style: { textAlign: 'right' } }, '输出 Token'),
                        h('th', { style: { textAlign: 'right' } }, '墨点'),
                        h('th', { style: { textAlign: 'right' } }, '平均耗时'),
                        h('th', { style: { textAlign: 'right' } }, 'Tokens/s'),
                        h('th', { style: { textAlign: 'right' } }, '墨点/请求'))),
                      h('tbody', null,
                        ...modelStats.data.models.map((row, index) => {
                          const perRequest = row.requestCount > 0 ? (row.credits ?? 0) / row.requestCount : null
                          return h('tr', { key: row.model ?? index },
                            h('td', null,
                              h('span', {
                                className: 'ink-legend-dot',
                                style: {
                                  display: 'inline-block', marginRight: '6px',
                                  background: SERIES_COLORS[index % SERIES_COLORS.length],
                                },
                              }),
                              row.model),
                            h('td', {
                              className: 'ink-num',
                              title: `平台汇总口径：成功 ${row.requestCount ?? 0} 条；窗口内共 ${row.sampleCount} 条记录（其余为失败请求）`,
                            }, fmt(row.requestCount)),
                            h('td', { className: 'ink-num' }, fmt(row.inputTokens)),
                            h('td', { className: 'ink-num' }, fmt(row.outputTokens)),
                            h('td', { className: 'ink-num' }, fmt(row.credits)),
                            h('td', { className: 'ink-num' },
                              row.avgDurationMs === null ? '—' : (row.avgDurationMs / 1000).toFixed(1) + 's'),
                            h('td', { className: 'ink-num' },
                              row.tokensPerSecond === null ? '—' : row.tokensPerSecond.toFixed(1)),
                            h('td', { className: 'ink-num' }, perRequest === null ? '—' : perRequest.toFixed(2)),
                          )
                        }),
                        h('tr', null,
                          h('td', { style: { fontWeight: 600 } }, '总计'),
                          h('td', { className: 'ink-num', style: { fontWeight: 600 } },
                            fmt(modelStats.data.models.reduce((sum, row) => sum + (row.requestCount ?? 0), 0))),
                          h('td', { className: 'ink-num', style: { fontWeight: 600 } },
                            fmt(modelStats.data.models.reduce((sum, row) => sum + (row.inputTokens ?? 0), 0))),
                          h('td', { className: 'ink-num', style: { fontWeight: 600 } },
                            fmt(modelStats.data.models.reduce((sum, row) => sum + (row.outputTokens ?? 0), 0))),
                          h('td', { className: 'ink-num', style: { fontWeight: 600 } },
                            fmt(modelStats.data.models.reduce((sum, row) => sum + (row.credits ?? 0), 0))),
                          h('td', { className: 'ink-num' }, '—'),
                          h('td', { className: 'ink-num' }, '—'),
                          h('td', { className: 'ink-num' }, '—'),
                        ),
                      )),
                  ),
          ),

          h('div', { className: 'ink-dash-section' },
            h('div', { className: 'ink-dash-h' }, '限速窗口'),
            hasWindow
              ? h('div', null,
                h(WindowRow, { label: '5 小时窗口', window: state?.windows?.['5h'] ?? null, now: Date.now() }),
                h(WindowRow, { label: '7 天窗口', window: state?.windows?.['7d'] ?? null, now: Date.now() }))
              : h('div', { className: 'ink-dash-meta' }, '该账号没有 5 小时 / 7 天限速窗口'),
          ),

          h('div', { className: 'ink-dash-section' },
            h('div', { className: 'ink-toolbar' },
              h('div', { className: 'ink-dash-h' }, 'TPM / RPM',
                h('span', { className: 'ink-dash-hint' },
                  rates.data === null || (rates.data.bucketMinutes ?? 1) === 1
                    ? '每分钟一柱，虚线为平台限额'
                    : '每 ' + rates.data.bucketMinutes + ' 分钟取最忙的一分钟，虚线为平台限额')),
              h('span', { className: 'ink-grow' }),
              h('div', { className: 'ink-seg' },
                ...[[30, '30 分钟'], [60, '1 小时'], [360, '6 小时']].map(([value, label]) => h('button', {
                  key: value, type: 'button', 'data-on': rateMinutes === value,
                  onClick: () => setRateMinutes(value),
                }, label))),
            ),
            rates.loading && rates.data === null
              ? h('div', { className: 'ink-empty-hint' }, '载入中…')
              : rates.error
                ? h('div', { className: 'ink-empty-hint ink-err' }, rates.error)
                : h('div', { className: 'ink-rate-stack' },
                    h(RateChart, {
                      title: 'TPM（每分钟 Token）',
                      buckets: rates.data.buckets,
                      limit: rates.data.tpmLimit,
                      pick: (bucket) => bucket.tokens,
                      unit: 'token',
                      perMinute: rates.data.bucketMinutes ?? 1,
                    }),
                    h(RateChart, {
                      title: 'RPM（每分钟请求）',
                      buckets: rates.data.buckets,
                      limit: rates.data.rpmLimit,
                      pick: (bucket) => bucket.requests,
                      unit: '次',
                      perMinute: rates.data.bucketMinutes ?? 1,
                    }),
                    (rates.data.buckets ?? []).every((bucket) => bucket.requests === 0)
                      ? h('div', { className: 'ink-dash-meta' },
                        '最近 ' + rateMinutes + ' 分钟没有请求，虚线是限额位置')
                      : null,
                  ),
          ),

          h('div', { className: 'ink-dash-section' },
            h('div', { className: 'ink-dash-h' }, '墨点包',
              h('span', { className: 'ink-dash-hint' }, packages.length + ' 个')),
            packages.length === 0
              ? h('div', { className: 'ink-dash-meta' }, '—')
              : h('table', { className: 'ink-table' },
                h('thead', null, h('tr', null,
                  h('th', null, '业务场景'),
                  h('th', null, '周期'),
                  h('th', { style: { textAlign: 'right' } }, '剩余 / 总量'),
                  h('th', null, '到期'),
                  h('th', null, '状态'))),
                h('tbody', null, packageRows)),
          ),

          h('div', { className: 'ink-dash-section' },
            h('div', { className: 'ink-dash-h' }, '本地镜像 · 近 14 天总量',
              h('span', { className: 'ink-dash-hint' }, '合计 ' + fmt(trendTotal))),
            h('div', { className: 'ink-dash-trend' }, trendBars),
          ),

          h('div', { className: 'ink-dash-section' },
            h('div', { className: 'ink-toolbar' },
              h('div', { className: 'ink-dash-h' }, '用量明细',
                h('span', { className: 'ink-dash-hint' },
                  (logs.data?.spanLabel ?? '') + (logs.data ? ' · 共 ' + logs.data.total + ' 条' : ''))),
              h('span', { className: 'ink-grow' }),
              h('select', {
                className: 'ink-sel', value: model,
                onChange: (event) => { setModel(event.target.value); setPage(1) },
              },
                h('option', { value: '' }, '全部模型'),
                ...modelOptions.map((name) => h('option', { key: name, value: name }, name))),
              h('select', {
                className: 'ink-sel', value: status,
                onChange: (event) => { setStatus(event.target.value); setPage(1) },
              },
                h('option', { value: '' }, '全部状态'),
                h('option', { value: 'SUCCEEDED' }, '成功'),
                h('option', { value: 'FAILED' }, '失败')),
            ),
            logs.loading && logs.data === null
              ? h('div', { className: 'ink-empty-hint' }, '载入中…')
              : logs.error
                ? h('div', { className: 'ink-empty-hint ink-err' }, logs.error)
                : (logs.data?.rows?.length ?? 0) === 0
                  ? h('div', { className: 'ink-empty-hint' }, '没有符合条件的记录')
                  : h('table', { className: 'ink-table' },
                    h('thead', null, h('tr', null,
                      h('th', null, '时间'),
                      h('th', null, '模型'),
                      h('th', null, 'Key'),
                      h('th', { style: { textAlign: 'right' } }, '输入'),
                      h('th', { style: { textAlign: 'right' } }, '输出'),
                      h('th', { style: { textAlign: 'right' } }, '缓存'),
                      h('th', { style: { textAlign: 'right' } }, '墨点'),
                      h('th', { style: { textAlign: 'right' } }, '耗时'),
                      h('th', null, '状态'))),
                    h('tbody', null, logRows)),
            h('div', { className: 'ink-pager' },
              h('button', {
                className: 'ink-btn', type: 'button', disabled: page <= 1 || logs.loading,
                onClick: () => setPage((value) => Math.max(1, value - 1)),
              }, '上一页'),
              h('span', null, '第 ' + page + ' / ' + totalPages + ' 页'),
              h('button', {
                className: 'ink-btn', type: 'button', disabled: page >= totalPages || logs.loading,
                onClick: () => setPage((value) => Math.min(totalPages, value + 1)),
              }, '下一页'),
              logs.loading ? h('span', null, '载入中…') : null,
            ),
          ),

          h('div', { className: 'ink-dash-section' },
            h('div', { className: 'ink-dash-h' }, '同步历史',
              h('span', { className: 'ink-dash-hint' }, '最近 ' + syncRows.length + ' 次')),
            syncRows.length === 0
              ? h('div', { className: 'ink-dash-meta' }, '还没有同步记录')
              : h('div', { className: 'ink-synclog' }, syncRows),
          ),

          state?.lastSync?.ok === false
            ? h('div', { className: 'ink-dash-meta ink-err' },
              '上次同步失败：' + (state.lastSync.message ?? state.lastSync.kind ?? '未知原因'))
            : null,
          error === null ? null : h('div', { className: 'ink-dash-meta ink-err' }, error),
        ),
      )
    }

    /** The chip under the composer. */
    function Chip() {
      const view = useSnapshot()
      const [open, setOpen] = React.useState(false)
      const anchor = React.useRef(null)
      const state = view.snapshot?.state
      const health = healthOf(view.snapshot)
      const win5h = state?.windows?.['5h']
      const win7d = state?.windows?.['7d']
      const percent5h = win5h === undefined ? null : percentOf(win5h.used, win5h.limit)
      const percent7d = win7d === undefined ? null : percentOf(win7d.used, win7d.limit)

      const label = (() => {
        if (state?.credential?.configured !== true) return '墨点 · 未配置'
        const remaining = fmt(state?.balance?.remainingCredits ?? null)
        return `墨点 ${remaining}`
      })()

      return h(React.Fragment, null,
        h('style', null, CSS),
        h('button', {
          className: 'ink-chip',
          type: 'button',
          ref: anchor,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          title: `端砚墨点 · ${health.label}`,
          onClick: () => setOpen((value) => !value),
        },
          h('span', { className: `ink-dot ink-dot-${health.tone}`.replace('ink-dot-idle', 'ink-dot') }),
          h('span', { className: 'ink-chip-strong' }, label),
          percent5h === null ? null : h(PercentTag, { label: '5h', percent: percent5h }),
          percent7d === null ? null : h(PercentTag, { label: '7d', percent: percent7d }),
        ),
        open ? h(Panel, { view, onClose: () => setOpen(false), anchor }) : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // `inject` (not a bare `register`): the composer only declares the dock
        // while a Session is open, so the entry has to be installed when that
        // declaration appears and disposed when the composer collapses.
        ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'inkstone-usage',
          order: 40,
        }, Chip)), 'inkstone-usage: composer chip')

        // The dashboard is a global panel: one row in the left sidebar (above the
        // workspace list) plus the panel body the shell renders when it is picked.
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 20,
          label: '墨点用量',
        }, PanelIcon)), 'inkstone-usage: sidebar entry')

        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, Dashboard)), 'inkstone-usage: dashboard panel')
      },
    }
  },
})