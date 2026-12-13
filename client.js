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
.ink-rank-name{width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}
.ink-rank-track{flex:1 1 auto;height:8px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.ink-rank-fill{height:100%;border-radius:4px;background:var(--dsw-alias-brand-primary);opacity:.75}
.ink-rank-val{width:96px;text-align:right;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}
.ink-status-ok{color:var(--dsw-alias-state-success-primary)}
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

    /** Full-page dashboard, opened from the left sidebar above the workspace list. */
    function Dashboard() {
      const view = useSnapshot()
      const snapshot = view.snapshot
      const state = snapshot?.state
      const health = healthOf(snapshot)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)

      const credential = state?.credential ?? { configured: false }
      const packages = Array.isArray(state?.packages) ? state.packages : []
      const today = state?.today
      const range = state?.range
      const logs = Array.isArray(state?.logs) ? state.logs : []
      const days = state?.days ?? {}
      const rank = Array.isArray(range?.modelRank) ? range.modelRank : []
      const rankTotal = rank.reduce((sum, row) => sum + (row.credits ?? 0), 0)
      const hasWindow = ['5h', '7d'].some((key) => state?.windows?.[key]?.enabled === true)

      const todayKey = dayKey()
      const trendDays = []
      for (let index = 13; index >= 0; index -= 1) trendDays.push(shiftDay(todayKey, -index))
      const trendValues = trendDays.map((key) => ({
        key,
        value: Number.isFinite(days[key]?.consumedCredits) ? days[key].consumedCredits : 0,
      }))
      const trendMax = Math.max(1, ...trendValues.map((item) => item.value))
      const trendTotal = trendValues.reduce((sum, item) => sum + item.value, 0)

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

      const statusLabel = (status) => {
        if (status === 'available') return '可用'
        if (status === 'unused') return '未使用'
        if (status === 'used_up') return '已用完'
        return status ?? '—'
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

      const rankRows = rank.slice(0, 8).map((row, index) => {
        const share = rankTotal > 0 ? ((row.credits ?? 0) / rankTotal) * 100 : 0
        return h('div', { className: 'ink-rank-row', key: row.model ?? index },
          h('span', { className: 'ink-rank-name', title: row.model }, row.model),
          h('span', { className: 'ink-rank-track' },
            h('span', { className: 'ink-rank-fill', style: { display: 'block', width: share + '%' } })),
          h('span', { className: 'ink-rank-val' }, fmt(row.credits) + ' · ' + share.toFixed(1) + '%'),
        )
      })

      const logRows = logs.map((row, index) => h('tr', { key: row.id ?? index },
        h('td', { className: 'ink-num' },
          row.createdAt
            ? new Date(row.createdAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
            : '—'),
        h('td', null, row.model ?? '—'),
        h('td', { className: 'ink-num' }, fmt(row.consumedCredits)),
        h('td', { className: 'ink-num' }, fmt(row.totalTokens)),
        h('td', { className: 'ink-num' },
          row.durationMs === null || row.durationMs === undefined ? '—' : (row.durationMs / 1000).toFixed(1) + 's'),
        h('td', { className: row.status === 'SUCCEEDED' ? 'ink-status-ok' : 'ink-status-bad' },
          row.status === 'SUCCEEDED' ? '成功' : (row.status ?? '—')),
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
            h('div', { className: 'ink-dash-h' }, '限速窗口'),
            hasWindow
              ? h('div', null,
                h(WindowRow, { label: '5 小时窗口', window: state?.windows?.['5h'] ?? null, now: Date.now() }),
                h(WindowRow, { label: '7 天窗口', window: state?.windows?.['7d'] ?? null, now: Date.now() }))
              : h('div', { className: 'ink-dash-meta' }, '该账号没有 5 小时 / 7 天限速窗口'),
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
            h('div', { className: 'ink-dash-h' }, '近 14 天墨点',
              h('span', { className: 'ink-dash-hint' }, '合计 ' + fmt(trendTotal))),
            h('div', { className: 'ink-dash-trend' }, trendBars),
          ),

          rank.length === 0
            ? null
            : h('div', { className: 'ink-dash-section' },
              h('div', { className: 'ink-dash-h' }, '模型分布',
                h('span', { className: 'ink-dash-hint' }, '近 ' + (state?.config?.historyDays ?? 14) + ' 天')),
              h('div', { className: 'ink-rank' }, rankRows)),

          h('div', { className: 'ink-dash-section' },
            h('div', { className: 'ink-dash-h' }, '最近请求',
              h('span', { className: 'ink-dash-hint' },
                state?.logsTotal ? '共 ' + state.logsTotal + ' 条，显示最近 ' + logs.length + ' 条' : '')),
            logs.length === 0
              ? h('div', { className: 'ink-dash-meta' }, '—')
              : h('table', { className: 'ink-table' },
                h('thead', null, h('tr', null,
                  h('th', null, '时间'),
                  h('th', null, '模型'),
                  h('th', { style: { textAlign: 'right' } }, '墨点'),
                  h('th', { style: { textAlign: 'right' } }, 'Token'),
                  h('th', { style: { textAlign: 'right' } }, '耗时'),
                  h('th', null, '状态'))),
                h('tbody', null, logRows)),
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