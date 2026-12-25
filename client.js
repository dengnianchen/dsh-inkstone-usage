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
    /** Compact western units for the ring centre (3.8M / 950K), where 万 would not fit. */
    function fmtCompact(value) {
      if (value === null || value === undefined || !Number.isFinite(value)) return '—'
      const abs = Math.abs(value)
      const trim = (text) => text.replace(/\.0+$/, '')
      if (abs >= 1e6) return trim((value / 1e6).toFixed(1)) + 'M'
      if (abs >= 1e3) return trim((value / 1e3).toFixed(1)) + 'K'
      if (Number.isInteger(value)) return value.toLocaleString('zh-CN')
      return value.toFixed(1)
    }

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

    /** 账号注册表变更后让所有已挂载的 snapshot/侧栏组件立刻重新拉取。 */
    const snapshotRefresh = {
      subs: new Set(),
      emit() {
        for (const listener of this.subs) listener()
      },
      subscribe(listener) {
        this.subs.add(listener)
        return () => this.subs.delete(listener)
      },
    }

    /** Append the selected account to an API path (omitted = Host default account). */
    function apiPath(path, account) {
      if (account === undefined || account === null || account === '') return path
      return path + (path.includes('?') ? '&' : '?') + 'account=' + encodeURIComponent(account)
    }

    /**
     * Subscribe the component to one account's Host mirror.
     * @param {string} [account] - account id; omitted lets the Host pick its default.
     * @returns {{snapshot: any, loading: boolean, error: string|null, refresh: (full?: boolean) => Promise<void>}} view model.
     */
    function useSnapshot(account) {
      const [snapshot, setSnapshot] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [loading, setLoading] = React.useState(true)

      const load = React.useCallback(async () => {
        try {
          const body = await getJson(apiPath('/state', account))
          setSnapshot(body)
          setError(null)
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : String(problem))
        } finally {
          setLoading(false)
        }
      }, [account])

      React.useEffect(() => {
        let disposed = false
        void load()
        const timer = setInterval(() => {
          if (!disposed) void load()
        }, POLL_MS)
        const unsubscribe = snapshotRefresh.subscribe(() => {
          if (!disposed) void load()
        })
        return () => {
          disposed = true
          clearInterval(timer)
          unsubscribe()
        }
      }, [load])

      const refresh = React.useCallback(
        async (full = true) => {
          try {
            setLoading(true)
            // The sync response only carries the state; reload the full `/state`
            // snapshot so config/accounts do not disappear after a manual sync.
            if (full) await sendJson(apiPath('/sync', account), 'POST')
            await load()
          } catch (problem) {
            setError(problem instanceof Error ? problem.message : String(problem))
          } finally {
            setLoading(false)
          }
        },
        [load, account],
      )

      return { snapshot, loading, error, refresh }
    }

    /** localStorage key holding the dashboard's last-used view options. */
    const UI_STATE_KEY = 'dsh-inkstone-usage:ui'

    /** Read the persisted view options; tolerate private mode or corrupt JSON. */
    function readUiState() {
      try {
        const raw = window.localStorage.getItem(UI_STATE_KEY)
        const parsed = raw === null ? null : JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object' ? parsed : {}
      } catch {
        return {}
      }
    }

    /**
     * React.useState whose value survives a reload, scoped to this browser.
     *
     * View choices (time span, TPM/RPM window, table filters and page) are user
     * preferences rather than usage data, so they live in localStorage: the
     * Host mirror stays the single source of truth for numbers.
     * @param {string} key - field inside the persisted object.
     * @param {any} fallback - default when nothing is stored or the stored value is invalid.
     * @param {(value: any) => any} [sanitize] - returns the safe value for an untrusted stored entry.
     * @returns {[any, (next: any) => void]} value and setter (accepts an updater function).
     */
    function usePersistedState(key, fallback, sanitize) {
      const [value, setValue] = React.useState(() => {
        const stored = readUiState()[key]
        if (stored === undefined) return fallback
        return sanitize === undefined ? stored : sanitize(stored)
      })
      const update = React.useCallback((next) => {
        setValue((previous) => {
          const resolved = typeof next === 'function' ? next(previous) : next
          try {
            const all = readUiState()
            all[key] = resolved
            window.localStorage.setItem(UI_STATE_KEY, JSON.stringify(all))
          } catch {
            // Storage may be unavailable (private mode, quota); the value still works in memory.
          }
          return resolved
        })
      }, [key])
      return [value, update]
    }

    /** 主面板当前查看的账号；侧栏、看板与设置共用，存 localStorage。 */
    const activeAccount = {
      subs: new Set(),
      get() {
        const stored = readUiState().account
        return typeof stored === 'string' ? stored : ''
      },
      set(id) {
        const all = readUiState()
        all.account = id
        try {
          window.localStorage.setItem(UI_STATE_KEY, JSON.stringify(all))
        } catch {
          // Storage may be unavailable; other components still hear the change.
        }
        for (const listener of this.subs) listener(id)
      },
      subscribe(listener) {
        this.subs.add(listener)
        return () => this.subs.delete(listener)
      },
    }

    /** React binding for the shared active-account choice. */
    function useActiveAccount() {
      const [id, setId] = React.useState(() => activeAccount.get())
      React.useEffect(() => activeAccount.subscribe(setId), [])
      const pick = React.useCallback((next) => activeAccount.set(next), [])
      return [id, pick]
    }

    /** The chosen account if it still exists, otherwise the first one. */
    function resolveAccount(accounts, wanted) {
      if (!Array.isArray(accounts) || accounts.length === 0) return wanted ?? ''
      return accounts.some((row) => row.id === wanted) ? wanted : accounts[0].id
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
      // Cron-driven installs have no in-process timer, so a mirror that stopped
      // advancing is the only symptom of a broken schedule — surface it.
      const config = snapshot?.config
      if (config?.schedule === 'cron') {
        const staleAfter = Math.max(2 * (config.summaryRefreshMs ?? 300000), 600000)
        if (Date.now() - sync.at > staleAfter) {
          return { tone: 'warn', label: since(sync.at) + '未同步' }
        }
      }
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
.ink-logs{display:flex;flex-direction:column;gap:2px;margin-top:6px}
.ink-log{display:flex;align-items:baseline;gap:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.ink-log-model{color:var(--dsw-alias-label-primary);max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ink-log-credit{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.ink-foot{display:flex;align-items:center;gap:8px;margin-top:12px;padding-top:10px;border-top:.5px solid var(--dsw-alias-border-l1)}
.ink-btn{padding:4px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;cursor:pointer}
.ink-btn:hover{background:var(--dsw-alias-bg-layer-2)}
.ink-btn:disabled{opacity:.5;cursor:default}
.ink-btn-primary{border-color:transparent;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base)}
.ink-btn-primary:hover{opacity:.88}
.ink-input{box-sizing:border-box;width:100%;padding:6px 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px}
.ink-key-field{display:flex;align-items:center;gap:8px;min-height:36px;width:100%}
.ink-acct{padding:16px 0 12px;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.ink-acct-head{display:flex;align-items:center;gap:6px}
.ink-acct-expired{margin-top:3px;font-size:11px;line-height:16px;color:var(--dsw-alias-state-error-primary)}
.ink-acct-head .ink-row-title{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:20px;font-weight:500}
.ink-add-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;width:100%;min-width:180px;height:44px;margin-top:12px;padding:0 14px;border:1px dashed var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-xl,12px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;cursor:pointer}
.ink-add-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.ink-tip-anchor{display:inline-flex;align-items:center;flex:0 0 auto}
.ink-tip-pop{position:fixed;z-index:100;box-sizing:border-box;transform:translateY(-50%);max-width:min(50vw,calc(100vw - 24px));padding:3px 7px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-tooltip-bg,#2a3040);color:var(--dsw-alias-tooltip-label,#fff);font-size:13px;line-height:20px;white-space:pre-line;overflow-wrap:break-word;pointer-events:none}
.ink-tip-pop[data-side=left]{transform:translate(-100%,-50%)}
.ink-help-btn{border:.5px solid var(--dsw-alias-border-l3);box-sizing:border-box;width:16px;height:16px;padding:0;border-radius:50%;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11px;line-height:15px;text-align:center;cursor:help}
.ink-help-btn:hover,.ink-help-btn:focus-visible{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-label-tertiary)}
.ink-key-mask{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}
.ink-key-icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));cursor:pointer}
.ink-key-icon:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary)}
.ink-key-block{display:flex;flex-direction:column;gap:6px;width:100%}
.ink-key-input-wrap{position:relative;flex:1 1 220px;min-width:0;display:flex}
.ink-key-input{box-sizing:border-box;width:100%;height:36px;padding:0 38px 0 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px}
.ink-key-input::placeholder{color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary))}
.ink-key-input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-border-l3))}
.ink-key-eye{position:absolute;right:1px;top:1px;bottom:1px;display:inline-flex;align-items:center;justify-content:center;width:32px;padding:0;border:none;border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.ink-key-eye:hover{color:var(--dsw-alias-label-primary)}
.ink-note{margin-top:6px;font-size:11px;color:var(--dsw-alias-label-secondary)}
.ink-err{color:var(--dsw-alias-state-error-primary)}
.ink-empty{display:flex;flex-direction:column;gap:8px;margin-top:6px}
.ink-steps{margin:0;padding-left:16px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.ink-dash{box-sizing:border-box;width:100%;height:100%;overflow:auto;padding:0 32px 48px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit}
.ink-dash-inner{max-width:940px;margin:0 auto;display:flex;flex-direction:column;gap:20px}
.ink-dash-head{position:sticky;top:0;z-index:3;display:flex;align-items:center;gap:10px;padding:28px 0 10px;margin:0 0 -10px;background:var(--dsw-alias-bg-base);border-bottom:.5px solid transparent;transition:border-color .15s ease,box-shadow .15s ease}
.ink-dash-head-stuck{border-bottom-color:var(--dsw-alias-border-l2);box-shadow:0 8px 16px -6px rgba(0,0,0,.55)}
.ink-dash-head-stuck::after{content:'';position:absolute;left:0;right:0;top:100%;height:14px;background:linear-gradient(to bottom,rgba(0,0,0,.35),rgba(0,0,0,0));pointer-events:none}
.ink-dash-title{font-size:18px;font-weight:660;letter-spacing:-.01em}
.ink-dash-meta{font-size:12px;color:var(--dsw-alias-label-secondary)}
.ink-dash-cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}
@media (max-width:720px){.ink-dash{padding:0 18px 18px}.ink-dash-head{padding-top:18px}.ink-dash-cards{grid-template-columns:repeat(2,1fr)}}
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
.ink-time{font-variant-numeric:tabular-nums;text-align:left}
.ink-rank{display:flex;flex-direction:column;gap:8px}
.ink-rank-row{display:flex;align-items:center;gap:10px;font-size:12px}
.ink-settings{display:flex;flex-direction:column;width:100%;color:var(--dsw-alias-label-primary);font:inherit}
.ink-set-section{display:flex;flex-direction:column;width:100%;padding-bottom:8px}
.ink-set-head{display:flex;align-items:baseline;gap:8px;padding:16px 0 8px}
.ink-row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.ink-row-last{border-bottom:none}
.ink-row-text{display:flex;flex-direction:column;gap:4px;flex:1;min-width:0;padding-right:48px}
/* 不用遮罩：抽屉打开时主界面保持可交互，点另一行即切换内容。
   改为把内容区让出右侧宽度，既不遮挡表格也不会误触。 */
.ink-dash-with-drawer{padding-right:448px;transition:padding-right .18s ease}
@media (max-width:900px){.ink-dash-with-drawer{padding-right:32px}}
.ink-drawer{position:fixed;top:0;right:0;bottom:0;z-index:71;box-sizing:border-box;width:min(420px,92vw);display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);border-left:.5px solid var(--dsw-alias-border-l2);box-shadow:-8px 0 24px rgba(0,0,0,.12);animation:ink-slide .18s ease;color:var(--dsw-alias-label-primary)}
@keyframes ink-slide{from{transform:translateX(16px);opacity:.6}to{transform:translateX(0);opacity:1}}
@media (prefers-reduced-motion:reduce){.ink-drawer{animation:none}.ink-dash-with-drawer{transition:none}}
.ink-drawer-head{display:flex;align-items:center;gap:8px;padding:16px 18px 12px;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.ink-drawer-title{font-size:14px;font-weight:600;line-height:22px}
.ink-drawer-body{flex:1;overflow-y:auto;padding:4px 18px 24px}
.ink-drawer-group{padding:14px 0 4px;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.ink-drawer-group:last-child{border-bottom:none}
.ink-drawer-group-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);margin-bottom:8px}
.ink-drawer-row{display:flex;align-items:baseline;justify-content:space-between;gap:16px;padding:5px 0}
.ink-drawer-label{font-size:12px;color:var(--dsw-alias-label-secondary);flex:0 0 auto}
.ink-drawer-value{font-size:12px;color:var(--dsw-alias-label-primary);text-align:right;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.ink-drawer-value-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px}
.ink-drawer-id{display:flex;align-items:center;gap:6px;justify-content:flex-end;min-width:0}
.ink-drawer-copy{border:none;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;padding:2px 4px;border-radius:4px;font:inherit;font-size:11px;flex:0 0 auto}
.ink-drawer-copy:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.ink-drawer-tag{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;line-height:18px;border:.5px solid var(--dsw-alias-border-l2)}
.ink-drawer-tag-ok{color:var(--dsw-alias-state-success-primary)}
.ink-drawer-tag-bad{color:var(--dsw-alias-state-error-primary)}
.ink-clickable{cursor:pointer}
.ink-clickable:hover td{background:var(--dsw-alias-bg-layer-2)}
/* 标记只加在首格：写在 td 上会让每个单元格都长出一条左边线 */
.ink-clickable-active td{background:var(--dsw-alias-bg-layer-2)}
.ink-clickable-active td:first-child{box-shadow:inset 2px 0 0 var(--dsw-alias-label-primary)}
.ink-drawer-busy{font-size:11px;color:var(--dsw-alias-label-secondary)}
.ink-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;margin-left:4px;border:none;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));cursor:pointer;font:inherit}
.ink-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary)}
.ink-icon-btn:disabled{opacity:.45;cursor:default}
.ink-icon-btn-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-state-error-primary)}
.ink-icon-btn-busy svg{animation:ink-spin .9s linear infinite}
@keyframes ink-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.ink-icon-btn-busy svg{animation:none}}
.ink-row-title{color:var(--dsw-alias-label-primary);font-size:14px;font-weight:400;line-height:22px}
.ink-row-desc{color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:400;line-height:18px;overflow-wrap:anywhere}
.ink-row-control{display:flex;align-items:center;gap:8px;flex:none;max-width:52%}
.ink-row-value{color:var(--dsw-alias-label-secondary);font-size:14px;line-height:22px;text-align:right;overflow-wrap:anywhere}
.ink-set-btn{box-sizing:border-box;height:36px;padding:0 14px;border:none;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;line-height:22px;cursor:pointer;display:inline-flex;align-items:center;gap:8px}
.ink-set-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.ink-set-btn:disabled{opacity:.45;cursor:default}
.ink-set-form{padding:0 0 16px;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.ink-set-code{margin:0 0 4px}
.ink-set-code code{display:block;padding:10px 12px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:18px;overflow-x:auto;white-space:pre}
.ink-set-foot{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;padding-bottom:12px}
.ink-set-table{width:100%;border-collapse:collapse;font-size:13px}
.ink-set-table th{text-align:left;color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:400;line-height:18px;padding:8px 8px 8px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.ink-set-table td{padding:10px 8px 10px 0;border-bottom:.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);vertical-align:top}
.ink-set-table tr:last-child td{border-bottom:none}
.ink-side{box-sizing:border-box;width:100%;padding:8px 10px;border-top:.5px solid var(--dsw-alias-border-l1)}
.ink-side-head{display:flex;align-items:center;gap:6px;width:100%;padding:0 0 5px}
.ink-side-headmain{display:flex;align-items:center;gap:6px;flex:1 1 auto;min-width:0;padding:0;color:var(--dsw-alias-label-primary);font-size:11.5px}
.ink-side-tools{display:flex;align-items:center;gap:2px;flex:0 0 auto}
.ink-side-tool{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;border:none;border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.ink-side-tool:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.ink-side-tool:disabled{opacity:.45;cursor:default}
.ink-side-tool-busy svg{animation:ink-spin .9s linear infinite}
.ink-side-main{display:flex;align-items:center;gap:10px}
.ink-ring{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:0;flex:0 0 58px;width:58px;padding:0;border:none;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);cursor:pointer}
.ink-ring svg{display:block}
.ink-ring:hover .ink-ring-num{fill:var(--dsw-alias-brand-primary)}
.ink-ring-num{font-family:inherit;font-size:13px;font-weight:670;letter-spacing:-.02em}
.ink-ring-name{max-width:58px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:9.5px;line-height:12px;color:var(--dsw-alias-label-secondary)}
.ink-side-main+.ink-side-main{margin-top:8px}
.ink-side-expired{display:flex;flex-direction:column;gap:6px;padding:4px 0}
.ink-side-expired-title{font-size:11px;font-weight:600;color:var(--dsw-alias-label-primary)}
.ink-side-full-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:100%;height:30px;padding:0 10px;border:none;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-module-platform,var(--dsw-alias-bg-layer-2));color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;line-height:16px;cursor:pointer}
.ink-side-full-btn:hover{background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2))}
.ink-rail-dot-error{background:var(--dsw-alias-state-error-primary)}
.ink-side-chart-btn{display:block;flex:1 1 auto;min-width:0;padding:0;border:none;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;border-radius:6px}
.ink-side-chart-btn:hover .ink-side-legend{color:var(--dsw-alias-label-primary)}
.ink-side-title{font-weight:640}
.ink-side-status{font-size:10.5px;color:var(--dsw-alias-label-secondary)}
.ink-side-note{font-size:10.5px;color:var(--dsw-alias-label-secondary);line-height:1.5}
.ink-side-chart-wrap{margin-top:2px}
.ink-side-chart{display:block;width:100%;color:var(--dsw-alias-label-secondary)}
.ink-side-legend{display:flex;align-items:center;flex-wrap:wrap;gap:2px 8px;margin-top:2px;font-size:10px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.ink-rail{display:flex;flex-direction:column;align-items:center;gap:2px;width:100%;padding:6px 0;border:none;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:9.5px;cursor:pointer}
.ink-rail:hover{background:var(--dsw-alias-bg-layer-2)}
.ink-rail-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-success-primary)}
.ink-rail-dot-hot{background:var(--dsw-alias-state-warn-primary)}
.ink-rail-num{font-variant-numeric:tabular-nums}
.ink-rate-head{display:flex;align-items:baseline;gap:8px;margin-bottom:2px}
.ink-rate-title{font-size:11.5px;color:var(--dsw-alias-label-primary);font-weight:600}
.ink-rate-peak{font-size:11px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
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
.ink-legend-center{justify-content:center;gap:24px;margin-top:10px}
.ink-legend-line{display:inline-flex;align-items:center;position:relative;width:18px;height:8px;flex:0 0 auto}
.ink-legend-line-bar{position:absolute;left:0;right:0;top:50%;height:0;border-top:1.6px solid currentColor;transform:translateY(-50%)}
.ink-legend-line-dot{position:absolute;left:50%;top:50%;width:5px;height:5px;border-radius:50%;background:currentColor;transform:translate(-50%,-50%)}
.ink-legend-dash{display:inline-block;width:14px;height:0;border-top:1.5px dashed currentColor;vertical-align:middle;opacity:.6;margin-right:2px}
.ink-legend-item{display:inline-flex;align-items:center;gap:5px}
.ink-hot{color:var(--dsw-alias-state-error-primary);font-weight:600}
.ink-warm{color:var(--dsw-alias-state-warn-primary);font-weight:600}
.ink-legend-dot{width:8px;height:8px;border-radius:2px;flex:0 0 auto}
.ink-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.ink-seg{display:inline-flex;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;overflow:hidden}
.ink-seg button{padding:4px 11px;border:none;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;cursor:pointer}
.ink-seg button+button{border-left:.5px solid var(--dsw-alias-border-l1)}
.ink-seg button:hover{background:var(--dsw-alias-bg-layer-2)}
.ink-seg button[data-on=true]{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base);font-weight:600}
.ink-sel{padding:4px 8px;border:.5px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px}
.ink-pager{display:flex;align-items:center;gap:8px;margin-top:10px;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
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

    /** Form that adds a new account: display name plus its uaa-token. */
    function AddAccountForm({ onSaved }) {
      const [name, setName] = React.useState('')
      const [token, setToken] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)

      const submit = async () => {
        const trimmedName = name.trim()
        const trimmedToken = token.trim()
        if (trimmedName === '' || trimmedToken === '') return
        setBusy(true)
        setError(null)
        try {
          await sendJson('/accounts', 'POST', { name: trimmedName, token: trimmedToken })
          setName('')
          setToken('')
          await onSaved()
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : String(problem))
        } finally {
          setBusy(false)
        }
      }

      return h('div', { className: 'ink-empty' },
        h('div', { className: 'ink-sub' }, '账号名称只用于显示；每个账号的 token 分开保存在本机 DSH 凭据库。'),
        h('input', {
          className: 'ink-input',
          type: 'text',
          autoComplete: 'off',
          spellCheck: false,
          placeholder: '账号名称',
          value: name,
          onChange: (event) => setName(event.target.value),
        }),
        h('input', {
          className: 'ink-input',
          type: 'password',
          autoComplete: 'off',
          spellCheck: false,
          placeholder: '输入 uaa-token',
          value: token,
          onChange: (event) => setToken(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter') void submit()
          },
        }),
        h('div', { style: { display: 'flex', gap: '8px' } },
          h('button', {
            className: 'ink-btn ink-btn-primary', type: 'button',
            disabled: busy || name.trim() === '' || token.trim() === '',
            onClick: submit,
          }, busy ? '保存中…' : '添加并同步'),
        ),
        error === null ? null : h('div', { className: 'ink-sub ink-err' }, error),
      )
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

    /** DSH 全局图标雪碧图里的一枚图标（与模型设置的密钥字段同一套图标）。 */
    function dshIcon(id, size) {
      return h('svg', { width: size, height: size, 'data-icon': id, 'aria-hidden': true },
        h('use', { href: '#' + id }))
    }

    /**
     * 悬停提示，视觉与 DSH 的 Tooltip 一致（tooltip 背景/文字色、13px/20px、
     * 3px 7px 内边距、radius-sm），默认放在锚点右侧，空间不够时改到左侧。
     */
    function HoverTip({ tip, children, side = 'right' }) {
      const [at, setAt] = React.useState(null)
      const show = (event) => {
        const rect = event.currentTarget.getBoundingClientRect()
        const right = side === 'right' && rect.right + 200 <= window.innerWidth
        setAt({
          left: right ? rect.right + 8 : rect.left - 8,
          top: rect.top + rect.height / 2,
          side: right ? 'right' : 'left',
        })
      }
      const hide = () => setAt(null)
      return h('span', {
        className: 'ink-tip-anchor',
        onMouseEnter: show, onMouseLeave: hide, onFocus: show, onBlur: hide,
      },
        children,
        at === null
          ? null
          : h('span', {
            className: 'ink-tip-pop', role: 'tooltip', 'data-side': at.side,
            style: { left: at.left + 'px', top: at.top + 'px' },
          }, tip))
    }

    /**
     * uaa-token 字段：和 DSH 模型设置的 API 密钥字段一样——已配置时只显示一段
     * 掩码（`eyJ0eXBl••••zIIA`）加一个编辑图标；点图标变成输入框（占位「输入新的
     * uaa-token」），没有保存/取消按钮：回车或失焦保存（空内容失焦即取消），Esc
     * 取消；输入时右侧显示/隐藏眼睛。未配置时直接显示输入框。
     */
    function KeyField({ account, credential, onSaved }) {
      const configured = credential?.configured === true
      const [editing, setEditing] = React.useState(false)
      const [token, setToken] = React.useState('')
      const [revealed, setRevealed] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)

      const showInput = editing || !configured

      const save = async () => {
        const value = token.trim()
        if (value === '' || busy) return
        setBusy(true)
        setError(null)
        try {
          await sendJson(apiPath('/credential', account), 'PUT', { token: value })
          setToken('')
          setRevealed(false)
          setEditing(false)
          await onSaved()
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : String(problem))
        } finally {
          setBusy(false)
        }
      }
      const cancel = () => {
        setEditing(false)
        setToken('')
        setRevealed(false)
        setError(null)
      }

      if (!showInput) {
        return h('div', { className: 'ink-key-field' },
          h('span', { className: 'ink-key-mask' }, credential.masked || '••••••••'),
          h(HoverTip, { tip: '更换 uaa-token' },
            h('button', {
              className: 'ink-key-icon', type: 'button',
              'aria-label': '更换 uaa-token',
              onClick: () => setEditing(true),
            }, dshIcon('dsw-icon-edit-outline-regular', 14))),
        )
      }

      return h('div', { className: 'ink-key-block' },
        h('div', {
          className: 'ink-key-field',
          onBlur: (event) => {
            if (busy) return
            if (event.currentTarget.contains(event.relatedTarget)) return
            if (token.trim() !== '') void save()
            else cancel()
          },
        },
          h('div', { className: 'ink-key-input-wrap' },
            h('input', {
              className: 'ink-key-input',
              type: revealed ? 'text' : 'password',
              autoComplete: 'new-password',
              autoFocus: editing,
              spellCheck: false,
              placeholder: configured ? '输入新的 uaa-token' : '输入 uaa-token',
              value: token,
              onChange: (event) => setToken(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  event.stopPropagation()
                  void save()
                }
                if (event.key === 'Escape') {
                  // 不让 Esc 冒泡到设置弹窗（否则会把整个设置关掉）。
                  event.stopPropagation()
                  cancel()
                }
              },
            }),
            token === ''
              ? null
              : h('button', {
                className: 'ink-key-eye', type: 'button',
                title: revealed ? '隐藏密钥' : '显示密钥',
                'aria-label': revealed ? '隐藏密钥' : '显示密钥',
                'aria-pressed': revealed,
                onMouseDown: (event) => event.preventDefault(),
                onClick: () => setRevealed((value) => !value),
              }, dshIcon(revealed ? 'dsw-icon-eye-off-outline-regular' : 'dsw-icon-eye-outline-regular', 16)),
          ),
        ),
        busy ? h('div', { className: 'ink-sub' }, '保存中…') : null,
        configured
          ? null
          : h('div', { className: 'ink-sub' },
            '登录 discovery.intern-ai.org.cn 后，DevTools → Application → Local Storage，复制键 uaa-token 的值；只存在本机 DSH 凭据库。'),
        error === null ? null : h('div', { className: 'ink-sub ink-err' }, error),
      )
    }

    /**
     * Stacked area chart drawn as plain SVG.
     *
     * Stacking (not overlapping lines) matches the console's own trend chart and
     * makes the day total readable at a glance: the top edge is the sum.
     * @param {{dates: string[], series: Array<{model: string, values: number[]}>, total: number}} data - timeline.
     */
    function AreaChart({ data, colors: modelColors }) {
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

      // 标签选择：按“像素间距”避让，而不是按索引间隔。
      // 索引间隔在 24/48 小时视图里会失效——日界那一格换成日期（更长），
      // 它左边的「23时」仍按索引规则被画出来，两者就叠在一起了。
      const hourly = data.hourly === true
      const dayStarts = new Set(data.dayStarts ?? [])
      const dayLabels = data.dayLabels ?? []
      const last = dates.length - 1
      const MIN_GAP_PX = 44
      const picked = []
      const tooClose = (index) => picked.some((kept) => Math.abs(x(kept) - x(index)) < MIN_GAP_PX)
      // 优先级：日界 > 末尾 > 均匀间隔。先占位的不会被后者挤掉。
      for (const index of [...dayStarts].sort((a, b) => a - b)) {
        if (!tooClose(index)) picked.push(index)
      }
      if (!tooClose(last)) picked.push(last)
      const labelEvery = Math.max(1, Math.ceil(dates.length / 8))
      for (let index = 0; index < dates.length; index += labelEvery) {
        if (index !== last && !tooClose(index)) picked.push(index)
      }
      const chosen = new Set(picked)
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
      const colors = ordered.map((row, index) => colorOf(modelColors, row.model, index))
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
     * @param {{items: Array<{model: string, credits: number}>, colors?: Map<string, string>}} props - ranked rows and the shared model palette.
     */
    function Donut({ items, colors: modelColors }) {
      const total = items.reduce((sum, row) => sum + (row.credits ?? 0), 0)
      if (total <= 0) return h('div', { className: 'ink-empty-hint' }, '暂无数据')
      const threshold = total * 0.02
      const main = items.filter((row) => (row.credits ?? 0) >= threshold)
      const rest = items.filter((row) => (row.credits ?? 0) < threshold)
      const slices = [
        ...main.map((row) => ({ label: row.model, value: row.credits ?? 0, color: colorOf(modelColors, row.model, items.indexOf(row)) })),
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
     * TPM and RPM on one time axis: TPM as bars (left axis), RPM as a line
     * (right axis), each with its own dashed limit.
     *
     * They cannot share one axis — tokens per minute run in the millions while
     * requests per minute run in the tens — so each series gets the scale it
     * needs and the two limit lines stay individually readable. Hovering any
     * minute reports both numbers plus their own percentages.
     * @param {{buckets: Array<object>, tpmLimit: number|null, rpmLimit: number|null, bucketMinutes: number}} props - series and limits.
     */
    /** 取一个"好看"的刻度步长（1/2/2.5/5 × 10^n），让轴上是 2M、1.6M 这类整数。 */
    function niceStep(raw) {
      if (!Number.isFinite(raw) || raw <= 0) return 1
      const magnitude = 10 ** Math.floor(Math.log10(raw))
      const unit = raw / magnitude
      const pick = unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 2.5 ? 2.5 : unit <= 5 ? 5 : 10
      return pick * magnitude
    }

    function RateCombo({ buckets, tpmLimit, rpmLimit, bucketMinutes, bucketDays }) {
      if (buckets.length === 0) return h('div', { className: 'ink-empty-hint' }, '没有数据')

      const W = 720
      const H = 220
      // top 留 26：轴名画在绘图区上方，最顶端刻度要与之错开
      const PAD = { left: 54, right: 52, top: 26, bottom: 24 }
      const innerW = W - PAD.left - PAD.right
      const innerH = H - PAD.top - PAD.bottom

      // 官方口径：加权后的 TPM 消耗（输入类 ×5%，输出 ×100%）
      const tpm = buckets.map((bucket) => bucket.weighted ?? 0)
      const rpm = buckets.map((bucket) => bucket.requests ?? 0)
      const peakTpm = Math.max(0, ...tpm)
      const peakRpm = Math.max(0, ...rpm)

      // 两轴都用 5 等分刻度：轴上得到 2M / 1.6M / 1.2M… 与 50 / 40 / 30… 这样的整数，
      // 且两条轴的网格线能对齐。
      const tpmStep = niceStep(Math.max(peakTpm, tpmLimit ?? 0, 1) * 1.05 / 5)
      const rpmStep = niceStep(Math.max(peakRpm, rpmLimit ?? 0, 1) * 1.05 / 5)
      const tpmTop = tpmStep * 5
      const rpmTop = rpmStep * 5

      const x = (index) => PAD.left + (buckets.length === 1
        ? innerW / 2
        : (index / (buckets.length - 1)) * innerW)
      const yTpm = (value) => PAD.top + innerH - (value / tpmTop) * innerH
      const yRpm = (value) => PAD.top + innerH - (value / rpmTop) * innerH
      const barW = Math.max(1.4, Math.min(10, (innerW / buckets.length) * 0.62))

      const timeOf = (at) => {
        const date = new Date(at)
        const pad = (value) => String(value).padStart(2, '0')
        // 按天分桶时坐标是日期；按分钟/15分钟分桶时是时刻。
        if (bucketDays === true) return pad(date.getMonth() + 1) + '-' + pad(date.getDate())
        return pad(date.getHours()) + ':' + pad(date.getMinutes())
      }

      const bars = buckets.map((bucket, index) => {
        const value = tpm[index]
        if (value <= 0) return null
        // 与下方图例同一个颜色，便于把柱子和图例对应起来
        const color = SERIES_COLORS[0]
        return h('rect', {
          key: 'b' + bucket.at,
          x: x(index) - barW / 2, y: yTpm(value),
          width: barW, height: Math.max(0.8, yTpm(0) - yTpm(value)),
          fill: color, 'fill-opacity': 0.7, rx: 1,
        })
      })

      const linePath = rpm
        .map((value, index) => `${index === 0 ? 'M' : 'L'}${x(index).toFixed(1)},${yRpm(value).toFixed(1)}`)
        .join(' ')
      const dots = rpm.map((value, index) => h('circle', {
        key: 'd' + buckets[index].at,
        cx: x(index), cy: yRpm(value), r: 1.8,
        fill: SERIES_COLORS[1], 'vector-effect': 'non-scaling-stroke',
      }))

      // 限额虚线：两条轴的顶端都按「上限 ×1.25」留白，通常两条限额落在同一高度，
      // 画两条会完全重叠、只剩一个视觉噪声。因此默认只画 TPM 那条；只有当两条
      // 的高度真的分开（某一侧峰值超过了自己的限额）时，才补画 RPM 那条。
      const limitY = (limit, scale, yOf) => (limit === null || limit <= 0 ? null : yOf(limit))
      const tpmLimitY = limitY(tpmLimit, tpmTop, yTpm)
      const rpmLimitY = limitY(rpmLimit, rpmTop, yRpm)
      const sameLine = tpmLimitY !== null && rpmLimitY !== null
        && Math.abs(tpmLimitY - rpmLimitY) < 4

      const guides = []
      if (tpmLimitY !== null) {
        guides.push(h('line', {
          key: 'tpm-limit', x1: PAD.left, x2: W - PAD.right,
          y1: tpmLimitY, y2: tpmLimitY,
          // 用默认前景色：浅色主题下是深色、深色主题下是浅色
          stroke: 'currentColor', 'stroke-width': 1.2, 'stroke-dasharray': '5 3', opacity: 0.55,
        }))
      }
      if (rpmLimitY !== null && !sameLine) {
        guides.push(h('line', {
          key: 'rpm-limit', x1: PAD.left, x2: W - PAD.right,
          y1: rpmLimitY, y2: rpmLimitY,
          stroke: 'currentColor', 'stroke-width': 1.2, 'stroke-dasharray': '5 3', opacity: 0.55,
        }))
      }

      const grid = []
      for (let k = 0; k <= 5; k += 1) {
        const y = yTpm((tpmTop * k) / 5)
        grid.push(h('line', {
          key: 'g' + k, x1: PAD.left, x2: W - PAD.right, y1: y, y2: y,
          stroke: 'currentColor', 'stroke-width': 1, opacity: k === 0 ? 0.32 : 0.12,
        }))
        grid.push(h('text', {
          key: 'gl' + k, x: PAD.left - 8, y: y + 3.5, 'text-anchor': 'end',
          'font-size': 10, fill: 'currentColor', opacity: 0.6,
        }, fmt((tpmTop * k) / 5)))
        grid.push(h('text', {
          key: 'gr' + k, x: W - PAD.right + 6, y: y + 3.5,
          'font-size': 10, fill: 'currentColor', opacity: 0.6,
        }, fmt((rpmTop * k) / 5)))
      }

      // 轴名与限额线：两条线各自按自己的轴定位，天然不会重合
      const axisNames = [
        h('text', { key: 'n-tpm', x: PAD.left - 8, y: 11, 'text-anchor': 'end', 'font-size': 10, fill: 'currentColor', opacity: 0.75 }, 'TPM'),
        h('text', { key: 'n-rpm', x: W - PAD.right + 6, y: 11, 'font-size': 10, fill: 'currentColor', opacity: 0.75 }, 'RPM'),
      ]

      const labelEvery = Math.max(1, Math.ceil(buckets.length / 8))
      const xLabels = buckets.map((bucket, index) => (index % labelEvery === 0 || index === buckets.length - 1
        ? h('text', {
          key: 'x' + bucket.at, x: x(index), y: H - 6, 'text-anchor': 'middle',
          'font-size': 9.5, fill: 'currentColor', opacity: 0.55,
        }, timeOf(bucket.at))
        : null))

      // 每格一块透明热区，一次 tooltip 同时给出 TPM 与 RPM
      const hotspots = buckets.map((bucket, index) => {
        const width = innerW / Math.max(1, buckets.length - 1)
        const pct = (value, limit) => (limit !== null && limit > 0 ? ' · ' + ((value / limit) * 100).toFixed(0) + '%' : '')
        return h('rect', {
          key: 'h' + bucket.at,
          x: x(index) - width / 2, y: PAD.top, width, height: innerH,
          fill: 'transparent',
        }, h('title', null,
          timeOf(bucket.at)
          + ' · TPM ' + fmt(tpm[index]) + pct(tpm[index], tpmLimit)
          + ' · RPM ' + fmt(rpm[index]) + pct(rpm[index], rpmLimit)
          + (bucket.tokens === undefined ? '' : ' · 含缓存总量 ' + fmt(bucket.tokens))))
      })

      const legendItems = [
        h('span', { className: 'ink-legend-item', key: 'tpm' },
          h('span', { className: 'ink-legend-dot', style: { background: SERIES_COLORS[0] } }),
          'TPM 左轴＝(未命中输入 + 缓存读取 + 缓存写入)/20 + 输出'),
        h('span', { className: 'ink-legend-item', key: 'rpm' },
          h('span', { className: 'ink-legend-line', style: { color: SERIES_COLORS[1] } },
            h('span', { className: 'ink-legend-line-bar' }),
            h('span', { className: 'ink-legend-line-dot' })),
          'RPM 右轴＝滑动 60 秒内的请求数'),
        h('span', { className: 'ink-legend-item', key: 'limit' },
          h('span', { className: 'ink-legend-dash' }),
          '限额：TPM ' + fmt(tpmLimit) + ' / RPM ' + fmt(rpmLimit)),
        bucketDays === true
          ? h('span', { className: 'ink-legend-item', key: 'minute' }, '每天取最忙的一分钟')
          : bucketMinutes > 1
            ? h('span', { className: 'ink-legend-item', key: 'minute' }, '每 ' + bucketMinutes + ' 分钟取最忙的一分钟')
            : null,
      ]

      return h('div', null,
        h('div', { className: 'ink-rate-head' },
          h('span', { className: 'ink-rate-peak' },
            '峰值 TPM ' + fmt(peakTpm) + (tpmLimit ? ' · ' + ((peakTpm / tpmLimit) * 100).toFixed(0) + '%' : '')
            + ' ／ 峰值 RPM ' + fmt(peakRpm) + (rpmLimit ? ' · ' + ((peakRpm / rpmLimit) * 100).toFixed(0) + '%' : '')),
        ),
        h('div', { className: 'ink-line-wrap' },
          h('svg', {
            className: 'ink-line-svg', viewBox: `0 0 ${W} ${H}`, role: 'img',
            'aria-label': '每分钟 TPM 与 RPM，含平台限额',
            style: { color: 'var(--dsw-alias-label-secondary)' },
          },
            h('line', {
              x1: PAD.left, x2: W - PAD.right, y1: yTpm(0), y2: yTpm(0),
              stroke: 'currentColor', 'stroke-width': 1, opacity: 0.3,
            }),
            ...grid,
            ...guides,
            ...bars,
            h('path', {
              d: linePath, fill: 'none', stroke: SERIES_COLORS[1], 'stroke-width': 1.6,
              'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke',
            }),
            ...dots,
            ...axisNames,
            ...xLabels,
            ...hotspots,
          )),
        h('div', { className: 'ink-legend ink-legend-center' }, ...legendItems),
      )
    }

    /**
     * Horizontal bars ranking models by throughput (输出 token / 耗时).
     *
     * Mirrors the console's second chart beside the pie: the pie answers "who
     * spent the most", this answers "who answered the fastest".
     * @param {{items: Array<{model: string, tokensPerSecond: number|null}>, colors?: Map<string, string>}} props - model aggregates and the shared model palette.
     */
    function ThroughputBars({ items, colors: modelColors }) {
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
              style: { background: colorOf(modelColors, row.model, items.indexOf(row)), flex: '0 0 auto' },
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
                background: colorOf(modelColors, row.model, items.indexOf(row)),
              },
            })),
        )),
        missing.length === 0
          ? null
          : h('div', { className: 'ink-dash-meta' },
            `另有 ${missing.length} 个模型没有可用的耗时数据（窗口内无计时记录）`),
      )
    }

    /** Series palette: readable on both themes, no theme token needed. */
    const SERIES_COLORS = ['#2f6fb2', '#e0851f', '#2f9e6f', '#8b5cf6', '#d94a4a', '#0f9fae', '#b8860b', '#c1568a']

    /**
     * 同一个模型在所有图里一个颜色：以「模型用量分布」表（按墨点从高到低）的
     * 顺序为基准，趋势图、环形图、吞吐量条和表格都查这张表；表里没有的模型
     * 才按各自的出现顺序取下一个没用过的颜色。
     */
    function colorOf(colors, model, index) {
      const known = colors?.get?.(model)
      if (known !== undefined) return known
      return SERIES_COLORS[((colors?.size ?? 0) + index) % SERIES_COLORS.length]
    }

    /** Sidebar entry glyph: the ink drop inside a usage ring, 16px. */
    /** 齿轮图标，用于打开设置。 */
    function gearIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': true, focusable: 'false',
      },
        h('path', {
          d: 'M8 10.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4Z',
          stroke: 'currentColor', 'stroke-width': 1.4,
        }),
        h('path', {
          d: 'M13.1 9.6a1.1 1.1 0 0 0 .22 1.21l.04.04a1.33 1.33 0 1 1-1.88 1.88l-.04-.04a1.1 1.1 0 0 0-1.21-.22 1.1 1.1 0 0 0-.67 1.01v.11a1.33 1.33 0 1 1-2.66 0v-.06a1.1 1.1 0 0 0-.72-1.01 1.1 1.1 0 0 0-1.21.22l-.04.04a1.33 1.33 0 1 1-1.88-1.88l.04-.04a1.1 1.1 0 0 0 .22-1.21 1.1 1.1 0 0 0-1.01-.67h-.11a1.33 1.33 0 1 1 0-2.66h.06a1.1 1.1 0 0 0 1.01-.72 1.1 1.1 0 0 0-.22-1.21l-.04-.04a1.33 1.33 0 1 1 1.88-1.88l.04.04a1.1 1.1 0 0 0 1.21.22h.05a1.1 1.1 0 0 0 .67-1.01v-.11a1.33 1.33 0 1 1 2.66 0v.06a1.1 1.1 0 0 0 .67 1.01 1.1 1.1 0 0 0 1.21-.22l.04-.04a1.33 1.33 0 1 1 1.88 1.88l-.04.04a1.1 1.1 0 0 0-.22 1.21v.05a1.1 1.1 0 0 0 1.01.67h.11a1.33 1.33 0 1 1 0 2.66h-.06a1.1 1.1 0 0 0-1.01.67Z',
          stroke: 'currentColor', 'stroke-width': 1.2, 'stroke-linejoin': 'round',
        }),
      )
    }

    /**
     * 打开 shell 的设置弹窗并切到本插件分区。
     *
     * shell 只把 openSettings 给了 `sidebar.settings` 的占用者，`sidebar.footer.action`
     * 的 owner props 只有 `wide`，所以这里点它自己的设置触发器；找不到就退回合成
     * 设置快捷键（web 预设 Ctrl+Alt+,）。
     */
    /**
     * 打开 shell 的设置弹窗并切到「端砚墨点」分区。
     *
     * 首选：设置面板的 store 句柄挂在 `sidebar.settings` 这个 slot 的注册条目上
     * （entry.store），从 slot ledger 取出实例后调 `actions.openSection(本插件分区
     * id)` 一步到位——不经过账号菜单、不触发快捷键，也就没有闪一下的问题。
     * 拿不到句柄时退回：shortcuts 服务 → 独立设置按钮 → 账号菜单 → 旧快捷键，
     * 再轮询分区标签出现。
     */
    function openSettingsDialog() {
      try {
        const slots = settingsSlotsOf?.()
        for (const entry of slots?.entriesOfSlot?.('sidebar.settings') ?? []) {
          // ledger 把注册时的 store 留在 entry 上；options 里是 JSON 化简版，没有句柄。
          const declaration = entry?.store ?? entry?.options?.store
          if (declaration === undefined) continue
          const handle = typeof declaration === 'function' ? declaration() : declaration
          const instance = typeof handle?.create === 'function' ? handle.create() : handle
          const actions = instance?.actions
          if (actions === undefined) continue
          if (typeof actions.openSection === 'function') {
            actions.openSection(PANEL_ID)
            return
          }
          if (typeof actions.open === 'function') {
            actions.open()
            return
          }
        }
      } catch {
        // 拿不到 shell 的 store 句柄时走下面的回退路径。
      }

      const labelOf = (el) => (el.getAttribute('aria-label') || el.textContent || '').trim()
      const isSettings = (el) => /^(设置|設定|Settings|Configuración|Paramètres|Einstellungen)$/i.test(labelOf(el))
      const findTab = () => [...document.querySelectorAll('[role="dialog"] button, [role="dialog"] [role="tab"]')]
        .find((el) => (el.textContent || '').trim() === '端砚墨点')

      // 设置已经开着：直接切分区，别再触发 shortcut（modal 为 settings 时那条命令会把它关掉）。
      const existing = findTab()
      if (existing !== undefined) {
        existing.click()
        return
      }

      // 弹窗是异步渲染的：轮询等待出现后再切到本插件分区。
      const pickSection = (onMissing) => {
        let tries = 0
        const tick = () => {
          const tab = findTab()
          if (tab !== undefined) {
            tab.click()
            return
          }
          tries += 1
          if (tries < 30) {
            window.setTimeout(tick, 60)
            return
          }
          if (onMissing !== undefined) onMissing()
        }
        window.setTimeout(tick, 100)
      }
      const keyboardFallback = () => {
        document.dispatchEvent(new KeyboardEvent('keydown', {
          key: ',', code: 'Comma', ctrlKey: true, altKey: true, bubbles: true,
        }))
        pickSection()
      }
      const tryMenu = () => {
        const menu = [...document.querySelectorAll('button')]
          .find((el) => /账号菜单|Account menu/.test(labelOf(el)))
        if (menu === undefined) {
          keyboardFallback()
          return
        }
        menu.click()
        let tries = 0
        const clickItem = () => {
          const item = [...document.querySelectorAll('[role="menuitem"], [role="menu"] button, [role="menu"] a')]
            .find(isSettings)
          if (item !== undefined) {
            item.click()
            pickSection()
            return
          }
          tries += 1
          if (tries < 20) window.setTimeout(clickItem, 60)
          else keyboardFallback()
        }
        window.setTimeout(clickItem, 60)
      }
      const tryDomTrigger = () => {
        const trigger = [...document.querySelectorAll('button[aria-haspopup="dialog"], button[aria-haspopup="menu"]')]
          .find(isSettings)
        if (trigger !== undefined) {
          trigger.click()
          pickSection(tryMenu)
          return
        }
        tryMenu()
      }

      // 1) 首选：shortcuts 服务执行 settings.open 命令。
      let shortcuts
      try {
        shortcuts = settingsShortcutsOf?.()
      } catch {
        shortcuts = undefined
      }
      if (shortcuts !== undefined && shortcuts !== null && typeof shortcuts.invoke === 'function') {
        try {
          shortcuts.invoke('settings.open', { modal: null })
        } catch {
          tryDomTrigger()
          return
        }
        // 命令被拦截（例如别的弹窗开着）时不会打开：稍等没有分区标签就退回 DOM。
        let tries = 0
        const check = () => {
          const tab = findTab()
          if (tab !== undefined) {
            tab.click()
            return
          }
          tries += 1
          if (tries < 8) {
            window.setTimeout(check, 60)
            return
          }
          tryDomTrigger()
        }
        window.setTimeout(check, 80)
        return
      }
      tryDomTrigger()
    }

    /** 旋转箭头图标，用于"立即同步"；busy 时整体旋转。 */
    function syncIcon(busy) {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': true, focusable: 'false',
      },
        h('path', {
          d: 'M13.5 8a5.5 5.5 0 1 1-1.9-4.16',
          stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round',
        }),
        h('path', {
          d: 'M13.6 1.9v3.1h-3.1',
          stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        }),
      )
    }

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

      const key = `${query.page}|${query.pageSize}|${query.model ?? ''}|${query.status ?? ''}|${query.span ?? ''}|${query.reload ?? 0}|${query.account ?? ''}`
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
        if (query.account) params.set('account', String(query.account))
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
    function useSeries(span, reload, account) {
      const [data, setData] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)

      React.useEffect(() => {
        let disposed = false
        setLoading(true)
        getJson(apiPath(`/series?span=${span}`, account))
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
      }, [span, reload, account])

      return { data, loading, error }
    }

    /** Per-minute TPM / RPM over the recent past (or a dashboard span). */
    function useRates(query, reload, account) {
      const [data, setData] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)

      React.useEffect(() => {
        let disposed = false
        const load = (quiet) => {
          if (!quiet) setLoading(true)
          getJson(apiPath(`/rates?${query}`, account))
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
        }
        load(false)
        // Both the sidebar and the panel mount at different times, so a
        // fetch-on-mount-only view freezes at whatever it saw then — that is
        // exactly how one surface showed a curve while the other showed zeros.
        const timer = setInterval(() => load(true), 30000)
        return () => {
          disposed = true
          clearInterval(timer)
        }
      }, [query, reload, account])

      return { data, loading, error }
    }

    /** Per-model aggregates for the same span. */
    function useModelStats(span, reload, account) {
      const [data, setData] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)

      React.useEffect(() => {
        let disposed = false
        setLoading(true)
        getJson(apiPath(`/models?span=${span}`, account))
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
      }, [span, reload, account])

      return { data, loading, error }
    }

    /**
     * Miniature TPM / RPM line chart for the sidebar foot.
     *
     * Both series are normalised to their own limit, so one 0–100 % axis can show
     * "am I near the ceiling" for two quantities that differ by four orders of
     * magnitude. The dashed line is 100 % — the platform limit.
     */
    function MiniRates({ data, width = 236, height = 46 }) {
      const buckets = data?.buckets ?? []
      if (buckets.length < 2 || (data?.tpmLimit === null && data?.rpmLimit === null)) {
        return h('div', { className: 'ink-side-note' }, '限额未知')
      }
      const PAD = 2
      const innerW = width - PAD * 2
      const innerH = height - PAD * 2
      const pct = (value, limit) => (limit !== null && limit > 0 ? (value / limit) * 100 : 0)
      const tpm = buckets.map((bucket) => pct(bucket.weighted, data.tpmLimit))
      const rpm = buckets.map((bucket) => pct(bucket.requests, data.rpmLimit))
      const peak = Math.max(100, ...tpm, ...rpm)
      const x = (index) => PAD + (index / (buckets.length - 1)) * innerW
      const y = (value) => PAD + innerH - (value / peak) * innerH
      const path = (values) => values
        .map((value, index) => `${index === 0 ? 'M' : 'L'}${x(index).toFixed(1)},${y(value).toFixed(1)}`)
        .join(' ')

      return h('svg', {
        className: 'ink-side-chart', width: '100%', height, viewBox: `0 0 ${width} ${height}`,
        preserveAspectRatio: 'none', role: 'img', 'aria-label': '近 1 小时 TPM / RPM 占限额比例',
      },
        h('line', {
          x1: PAD, x2: width - PAD, y1: y(100), y2: y(100),
          stroke: 'currentColor', 'stroke-width': 1, 'stroke-dasharray': '3 3', opacity: 0.45,
          'vector-effect': 'non-scaling-stroke',
        }),
        h('path', {
          d: path(tpm), fill: 'none', stroke: SERIES_COLORS[0], 'stroke-width': 1.4,
          'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke',
        }),
        h('path', {
          d: path(rpm), fill: 'none', stroke: SERIES_COLORS[1], 'stroke-width': 1.4,
          'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke',
        }),
      )
    }

    /**
     * Ring gauge for the remaining credit share, with the amount in the middle.
     *
     * A 270° arc with the gap at the bottom (same shape as the reference design);
     * the arc length is the remaining share, so a shrinking arc means spending.
     * @param {{ratio: number|null, label: string, tone: string}} props - remaining percent, centre text, tone suffix.
     */
    function CreditRing({ ratio, label, tone, size = 60 }) {
      const R = 25
      const CIRCLE = 100 // pathLength normalises the circumference
      const ARC = 75 // 270° of the ring
      const filled = ratio === null ? 0 : Math.max(0, Math.min(100, ratio)) / 100 * ARC
      const stroke = tone === '-error' ? 'var(--dsw-alias-state-error-primary)'
        : tone === '-warn' ? 'var(--dsw-alias-state-warn-primary)'
          : 'var(--dsw-alias-brand-primary)'
      return h('svg', {
        // 裁剪掉上下多余的留白（缺口在正下方，原本 svg 底部空了一大截），
        // 这样环和下方账号名之间可以贴得更近。
        width: size, height: Math.round(size * 54 / 64), viewBox: '0 2 64 54', role: 'img',
        'aria-label': '剩余墨点占比 ' + (ratio === null ? '未知' : ratio.toFixed(0) + '%'),
        style: { color: 'var(--dsw-alias-label-secondary)' },
      },
        h('circle', {
          cx: 32, cy: 32, r: R, fill: 'none', pathLength: CIRCLE,
          stroke: 'currentColor', opacity: 0.18, 'stroke-width': 6.5, 'stroke-linecap': 'round',
          'stroke-dasharray': ARC + ' ' + CIRCLE, transform: 'rotate(135 32 32)',
        }),
        filled > 0
          ? h('circle', {
            cx: 32, cy: 32, r: R, fill: 'none', pathLength: CIRCLE,
            stroke, 'stroke-width': 6.5, 'stroke-linecap': 'round',
            'stroke-dasharray': filled.toFixed(2) + ' ' + CIRCLE, transform: 'rotate(135 32 32)',
          })
          : null,
        h('text', {
          x: 32, y: 32, className: 'ink-ring-num', 'text-anchor': 'middle',
          'dominant-baseline': 'central', fill: 'currentColor',
          style: { fontSize: Math.round(size * 0.24) + 'px' },
        }, label),
      )
    }

    /**
     * Sidebar data for a set of accounts: `/state` and the recent TPM/RPM series
     * keyed by account id. Hooks cannot be called in a loop, so one effect fetches
     * every account at once.
     * @param {string[]} ids - visible account ids.
     * @returns {Record<string, any>} state response by account id.
     */
    function useAccountStates(ids) {
      const key = ids.join(',')
      const [byId, setById] = React.useState({})
      React.useEffect(() => {
        let disposed = false
        const load = async () => {
          const list = key === '' ? [] : key.split(',')
          const entries = await Promise.all(list.map(async (id) => {
            try {
              return [id, await getJson(apiPath('/state', id))]
            } catch {
              return [id, null]
            }
          }))
          if (!disposed) setById(Object.fromEntries(entries))
        }
        void load()
        const timer = setInterval(() => { if (!disposed) void load() }, POLL_MS)
        const unsubscribe = snapshotRefresh.subscribe(() => { if (!disposed) void load() })
        return () => {
          disposed = true
          clearInterval(timer)
          unsubscribe()
        }
      }, [key])
      return byId
    }

    /** 同上，取每个账号近 1 小时的 TPM/RPM（侧栏迷你折线用）。 */
    function useAccountRates(ids) {
      const key = ids.join(',')
      const [byId, setById] = React.useState({})
      React.useEffect(() => {
        let disposed = false
        const load = async () => {
          const list = key === '' ? [] : key.split(',')
          const entries = await Promise.all(list.map(async (id) => {
            try {
              const body = await getJson(apiPath('/rates?minutes=60', id))
              return [id, body?.rates ?? null]
            } catch {
              return [id, null]
            }
          }))
          if (!disposed) setById(Object.fromEntries(entries))
        }
        void load()
        const timer = setInterval(() => { if (!disposed) void load() }, 30000)
        const unsubscribe = snapshotRefresh.subscribe(() => { if (!disposed) void load() })
        return () => {
          disposed = true
          clearInterval(timer)
          unsubscribe()
        }
      }, [key])
      return byId
    }

    /** 侧栏里一个账号的一行：左边是（缩小后的）余额环和环下的账号名，右边是迷你折线。 */
    function SidebarAccountRow({ account, snapshot, ratesData, wide, onPick, onOpen }) {
      const state = snapshot?.state
      const credential = state?.credential ?? { configured: false }
      const remaining = state?.balance?.remainingCredits ?? null
      const packages = Array.isArray(state?.packages) ? state.packages : []
      const total = packages.reduce((sum, pkg) => sum + (pkg.totalCredits ?? 0), 0) || null
      // 进度条表示「还剩多少」，所以宽度用剩余占比；颜色仍按已用占比判断
      // ——剩得越少越该报警，而不是占得越多。
      const remainingRatio = percentOf(remaining, total)
      const usedRatio = remainingRatio === null ? null : 100 - remainingRatio

      const tpmPct = (data) => {
        const buckets = data?.buckets ?? []
        if (buckets.length === 0 || data?.tpmLimit === null) return null
        return Math.max(...buckets.map((bucket) => ((bucket.weighted ?? 0) / data.tpmLimit) * 100))
      }
      const rpmPct = (data) => {
        const buckets = data?.buckets ?? []
        if (buckets.length === 0 || data?.rpmLimit === null) return null
        return Math.max(...buckets.map((bucket) => (bucket.requests / data.rpmLimit) * 100))
      }
      const tpmPeak = tpmPct(ratesData)
      const rpmPeak = rpmPct(ratesData)
      const nearLimit = Math.max(tpmPeak ?? 0, rpmPeak ?? 0) >= 70

      // 从侧栏打开看板/卡片时，先把这个账号切成主面板当前账号。
      const open = (section) => {
        onPick()
        onOpen(section)
      }
      const expired = credential.expired === true
      const missing = credential.configured !== true

      if (!wide) {
        // Collapsed rail: one glyph per visible account, tooltip carries the number.
        const problem = expired ? '登录态失效' : missing ? '墨点未配置' : ''
        return h('button', {
          className: 'ink-rail', type: 'button', onClick: () => open('top'),
          title: account.name + ' · ' + (problem !== '' ? problem : '剩余墨点 ' + fmt(remaining)),
        },
          h('span', { className: 'ink-rail-dot ' + (expired ? 'ink-rail-dot-error' : nearLimit ? 'ink-rail-dot-hot' : '') }),
          h('span', { className: 'ink-rail-num' }, missing ? '—' : fmt(remaining)),
        )
      }

      // 登录态失效 / 未配置时，主体不再是余额与折线，换成提示 + 全宽按钮直达设置页。
      if (expired || missing) {
        return h('div', { className: 'ink-side-expired' },
          h('div', { className: 'ink-side-expired-title' }, account.name),
          h('div', { className: 'ink-side-note' },
            expired
              ? '端砚登录态已失效，请重新登录后更新 uaa-token。'
              : '还没有配置 uaa-token。'),
          h('button', {
            className: 'ink-side-full-btn', type: 'button',
            onClick: () => {
              onPick()
              openSettingsDialog()
            },
          }, expired ? '去设置更新 uaa-token' : '去设置填写 uaa-token'),
        )
      }

      return h('div', { className: 'ink-side-main' },
        h('button', {
          className: 'ink-ring', type: 'button', onClick: () => open('top'),
          title: account.name + (credential.configured === true
            ? ' · 剩余墨点 ' + fmt(remaining) + (total === null ? '' : ' / ' + fmt(total))
            : ' · 墨点未配置') + ' · 打开看板',
        },
          h(CreditRing, { ratio: remainingRatio, label: fmtCompact(remaining), tone: toneOf(usedRatio), size: 54 }),
          h('span', { className: 'ink-ring-name', title: account.name }, account.name),
        ),
        credential.configured !== true
          ? h('div', { className: 'ink-side-note' }, '在「设置 → 端砚墨点」里填 token')
          : h('button', {
            className: 'ink-side-chart-btn', type: 'button', onClick: () => open('rates'),
            title: '近 1 小时 TPM / RPM · 点击打开看板并定位到该图表',
          },
            h('div', { className: 'ink-side-chart-wrap' },
              h(MiniRates, { data: ratesData, height: 42 }),
              h('div', { className: 'ink-side-legend' },
                h('span', { className: 'ink-legend-item' + (tpmPeak !== null && tpmPeak >= 90 ? ' ink-hot' : tpmPeak !== null && tpmPeak >= 70 ? ' ink-warm' : '') },
                  h('span', { className: 'ink-legend-dot', style: { background: SERIES_COLORS[0] } }),
                  'TPM ' + (tpmPeak === null ? '—' : tpmPeak.toFixed(0) + '%')),
                h('span', { className: 'ink-legend-item' + (rpmPeak !== null && rpmPeak >= 90 ? ' ink-hot' : rpmPeak !== null && rpmPeak >= 70 ? ' ink-warm' : '') },
                  h('span', { className: 'ink-legend-dot', style: { background: SERIES_COLORS[1] } }),
                  'RPM ' + (rpmPeak === null ? '—' : rpmPeak.toFixed(0) + '%')),
              )),
          ),
      )
    }

    /** 健康度取最差的那个：error > warn > idle > ok。 */
    const TONE_RANK = { ok: 0, idle: 1, warn: 2, error: 3 }

    /**
     * Sidebar-foot summary: credit balance plus the recent TPM / RPM shape for
     * every account the settings page shows here. One 「端砚墨点」 header is
     * shared; each account is a row with its ring (account name beneath it) and
     * mini chart.
     * @param {{wide: boolean, onOpen: (section?: string) => void}} props - owner row state and the panel opener.
     */
    function SidebarSummary({ wide, onOpen }) {
      const [accountChoice, pickAccount] = useActiveAccount()
      const view = useSnapshot(accountChoice)
      const snapshot = view.snapshot
      const accounts = snapshot?.accounts ?? []
      const visible = accounts.filter((account) => account.sidebar !== false)
      const states = useAccountStates(visible.map((account) => account.id))
      const rates = useAccountRates(visible.map((account) => account.id))

      if (visible.length === 0) {
        if (!wide) {
          return h('button', { className: 'ink-rail', type: 'button', onClick: () => onOpen() },
            h('span', { className: 'ink-rail-num' }, '—'))
        }
        return h('div', { className: 'ink-side' },
          h('style', null, CSS),
          h('div', { className: 'ink-side-head' },
            h('div', { className: 'ink-side-headmain' },
              h('span', { className: 'ink-dot' }),
              h('span', { className: 'ink-side-title' }, '端砚墨点'),
              h('span', { className: 'ink-grow' }),
              h('span', { className: 'ink-side-status' }, snapshot === null ? '读取中' : '没有账号'))))
      }

      if (!wide) {
        return h(React.Fragment, null,
          ...visible.map((account) => h(SidebarAccountRow, {
            key: account.id,
            account,
            snapshot: states[account.id],
            ratesData: rates[account.id],
            wide: false,
            onPick: () => pickAccount(account.id),
            onOpen,
          })))
      }

      // 头部只出现一次：健康度取所有可见账号里最差的，同步时间取最旧的一次。
      const health = visible
        .map((account) => healthOf(states[account.id]))
        .reduce((left, right) => (TONE_RANK[left.tone] ?? 0) >= (TONE_RANK[right.tone] ?? 0) ? left : right,
          { tone: 'ok', label: '已同步' })
      const syncTimes = visible
        .map((account) => states[account.id]?.state?.lastSync?.at)
        .filter((at) => typeof at === 'number')
      const syncedAt = syncTimes.length === 0 ? null : Math.min(...syncTimes)
      const clockOf = (at) => {
        const date = new Date(at)
        return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0')
      }
      // 小圆点的悬停提示：逐个账号给出状态；失败时带上平台/接口的原始原因。
      const statusTip = visible.map((account) => {
        const snapshot = states[account.id]
        const accountHealth = healthOf(snapshot)
        const sync = snapshot?.state?.lastSync
        const reason = sync?.ok === false ? (sync.message ?? sync.kind) : null
        return account.name + '：' + accountHealth.label + (reason === null || reason === undefined ? '' : '（' + reason + '）')
      }).join('\n')

      return h('div', { className: 'ink-side' },
        h('style', null, CSS),
        h('div', { className: 'ink-side-head' },
          h('div', { className: 'ink-side-headmain' },
            h(HoverTip, { tip: statusTip },
              h('span', { className: 'ink-dot ink-dot-' + health.tone, 'aria-label': statusTip })),
            h('span', { className: 'ink-side-title' }, '端砚墨点'),
            h('span', { className: 'ink-grow' }),
            h('span', { className: 'ink-side-status' },
              syncedAt === null ? health.label : '同步于 ' + clockOf(syncedAt)),
          ),
          h('div', { className: 'ink-side-tools' },
            h('button', {
              className: 'ink-side-tool', type: 'button',
              title: '设置', 'aria-label': '端砚墨点设置',
              onClick: openSettingsDialog,
            }, gearIcon()),
          ),
        ),
        ...visible.map((account) => h(SidebarAccountRow, {
          key: account.id,
          account,
          snapshot: states[account.id],
          ratesData: rates[account.id],
          wide: true,
          onPick: () => pickAccount(account.id),
          onOpen,
        })),
      )
    }

    /**
     * One settings row, matching the shell's own rows: 16px vertical padding, a
     * hairline separator, a 14/22 title with a 12/18 description, and the control
     * on the right. Copied from `dsh-client-ui-settings-general` rather than
     * invented, so this tab does not look foreign next to 通用设置.
     */
    function SettingRow({ title, description, children, last = false }) {
      return h('div', { className: 'ink-row' + (last ? ' ink-row-last' : '') },
        h('div', { className: 'ink-row-text' },
          h('div', { className: 'ink-row-title' }, title),
          description === undefined || description === null
            ? null
            : h('div', { className: 'ink-row-desc' }, description),
        ),
        children === undefined ? null : h('div', { className: 'ink-row-control' }, children),
      )
    }

    /**
     * Settings page: credential, sync facts and the recent runs.
     *
     * Typography and spacing follow the shell's General section — same row
     * height, same hairline separators, same title/description sizes — so this
     * tab reads as part of Settings rather than a page bolted onto it.
     */
    function SettingsPanel() {
      const [accountChoice, pickAccount] = useActiveAccount()
      const view = useSnapshot(accountChoice)
      const snapshot = view.snapshot
      const accounts = snapshot?.accounts ?? []
      const accountStates = useAccountStates(accounts.map((account) => account.id))
      const activeId = resolveAccount(accounts, accountChoice)
      const state = snapshot?.state
      const health = healthOf(snapshot)
      const config = snapshot?.config
      const credential = state?.credential ?? { configured: false }
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [adding, setAdding] = React.useState(false)

      const history = Array.isArray(state?.syncHistory) ? [...state.syncHistory].reverse() : []

      // 从相邻两次同步的间隔反推 cron 的频率（取最近 10 次的中位数，避开手动同步）。
      const observedCadence = (() => {
        const recent = (state?.syncHistory ?? []).slice(-12)
        const gaps = []
        for (let index = 1; index < recent.length; index += 1) {
          const gap = (recent[index].at - recent[index - 1].at) / 1000
          if (gap > 5 && gap < 3600) gaps.push(gap)
        }
        if (gaps.length < 2) return { text: '—', hint: '同步记录还不够，无法估算' }
        gaps.sort((a, b) => a - b)
        const median = gaps[Math.floor(gaps.length / 2)]
        const fulls = recent.filter((row) => row.full === true)
        const fullGap = fulls.length >= 2
          ? Math.round((fulls.at(-1).at - fulls.at(-2).at) / 1000)
          : null
        const rounded = median >= 120 ? Math.round(median / 60) + ' 分钟' : Math.round(median) + ' 秒'
        return {
          text: rounded,
          hint: '每 ' + rounded + ' 一次'
            + (fullGap === null ? '' : '；全量间隔约 ' + Math.round(fullGap / 60) + ' 分钟'),
        }
      })()

      // First paint happens before /state answers; reading config here would throw.
      if (view.snapshot === null) {
        return h('div', { className: 'ink-settings' },
          h('style', null, CSS),
          h('div', { className: 'ink-row-desc', style: { padding: '16px 0' } }, '读取中…'))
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

      const rows = history.slice(0, 20).map((row, index) => h('tr', { key: row.at ?? index },
        h('td', { className: 'ink-num' },
          new Date(row.at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })),
        h('td', { className: row.ok ? 'ink-status-ok' : 'ink-status-bad' }, row.ok ? '成功' : '失败'),
        h('td', { className: 'ink-num' }, (row.ms ?? 0) + ' ms'),
        h('td', null, row.full ? '全量' : '增量'),
        h('td', null,
          row.trigger === 'watchdog' ? '宿主兜底'
            : row.trigger === 'cron' ? 'cron'
              : row.trigger === 'manual' ? '手动'
                : '宿主定时'),
        h('td', null, row.ok
          ? Object.keys(row.report ?? {}).filter((key) => row.report[key] === 'ok').join(' · ')
          : (row.message ?? row.kind ?? '')),
      ))

      const cronDead = state?.syncHistory?.at(-1)?.trigger === 'watchdog'

      const refreshAccounts = async () => {
        await view.refresh(false)
        snapshotRefresh.emit()
      }
      const toggleSidebar = async (account) => {
        setError(null)
        try {
          await sendJson('/accounts/' + encodeURIComponent(account.id), 'POST', { sidebar: account.sidebar === false })
          await refreshAccounts()
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : String(problem))
        }
      }
      const removeAccount = async (account) => {
        setError(null)
        try {
          await sendJson('/accounts/' + encodeURIComponent(account.id), 'DELETE')
          await refreshAccounts()
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : String(problem))
        }
      }

      return h('div', { className: 'ink-settings' },
        h('style', null, CSS),

        h('div', { className: 'ink-set-section' },
          h('div', { className: 'ink-set-head' },
            h('span', { className: 'ink-row-title' }, '账号'),
            h('span', { className: 'ink-row-desc' },
              accounts.length + ' 个 · 左侧栏显示 ' + accounts.filter((account) => account.sidebar !== false).length + ' 个')),
          ...accounts.map((account) => h('div', { key: account.id, className: 'ink-acct' },
            h('div', { className: 'ink-acct-head' },
              h('span', { className: 'ink-row-title' }, account.name + (account.id === activeId ? ' · 当前' : '')),
              h(HoverTip, {
                tip: '凭据引用 · ' + account.tokenRef
                  + (account.configured === true ? ' · 来源：' + (account.source ?? '未知') : ' · 未配置'),
              }, h('button', { className: 'ink-help-btn', type: 'button', 'aria-label': '账号凭据信息' }, '?')),
              h('span', { className: 'ink-grow' }),
              h(HoverTip, {
                tip: account.sidebar !== false ? '左侧栏显示中 · 点击隐藏' : '左侧栏已隐藏 · 点击显示',
              }, h('button', {
                className: 'ink-icon-btn', type: 'button',
                'aria-label': account.sidebar !== false ? '在左侧栏隐藏此账号' : '在左侧栏显示此账号',
                'aria-pressed': account.sidebar !== false,
                onClick: () => void toggleSidebar(account),
              }, dshIcon(account.sidebar !== false ? 'dsw-icon-eye-outline-regular' : 'dsw-icon-eye-off-outline-regular', 16))),
              account.id === 'default'
                ? null
                : h(HoverTip, { tip: '删除账号' }, h('button', {
                  className: 'ink-icon-btn ink-icon-btn-danger', type: 'button',
                  'aria-label': '删除账号',
                  onClick: () => void removeAccount(account),
                }, dshIcon('dsw-icon-trash-outline-regular', 14))),
            ),
            h(KeyField, {
              key: account.tokenRef + '|' + (account.configured === true ? '1' : '0') + '|' + (account.masked ?? ''),
              account: account.id,
              credential: account,
              onSaved: async () => { await refreshAccounts() },
            }),
            accountStates[account.id]?.state?.credential?.expired === true
              || (account.id === activeId && state?.credential?.expired === true)
              ? h('div', { className: 'ink-acct-expired', role: 'status' }, '登录态失效')
              : null,
          )),
          adding
            ? h('div', { className: 'ink-set-form' },
              h(AddAccountForm, {
                onSaved: async () => {
                  setAdding(false)
                  await refreshAccounts()
                },
              }))
            : h('button', {
              className: 'ink-add-btn', type: 'button',
              onClick: () => setAdding(true),
            }, dshIcon('dsw-icon-plus-outline-regular', 16), '添加账号'),
        ),

        h('div', { className: 'ink-set-section' },
          h(SettingRow, {
            title: '调度',
            description: config?.schedule === 'cron'
              ? '系统 cron 驱动；宿主只在启动时同步，并在数据超过 1.5 个周期未更新时兜底'
              : '宿主自轮询（仅在只跑一个实例时正确）',
          }, h('div', { className: 'ink-row-value' },
            config?.schedule === 'cron' ? '系统 cron' : '宿主自轮询')),
          config?.schedule === 'cron'
            ? h(SettingRow, {
              title: '实测频率',
              // cron 的条目写在用户自己的 crontab 里，插件看不到；只能从同步记录
              // 反推。这决定了 auto 模式多久做一次全量，所以值得显示。
              description: observedCadence.hint,
            }, h('div', { className: 'ink-row-value' }, observedCadence.text))
            : null,
          config === undefined || config.schedule === 'cron'
            ? null
            : h(SettingRow, {
              title: '同步间隔',
              description: '增量只取余额与窗口；全量额外抓汇总并把请求记录落库',
            }, h('div', { className: 'ink-row-value' },
              ((config.refreshMs ?? 0) / 1000) + ' 秒 / ' + ((config.summaryRefreshMs ?? 0) / 1000) + ' 秒')),
          h(SettingRow, {
            title: '上次同步',
            description: health.label,
          }, h('div', { className: 'ink-row-value' },
            state?.lastSync ? since(state.lastSync.at) + ' · ' + (state.lastSync.ms ?? 0) + ' ms' : '从未')),
          h(SettingRow, { title: '接口地址' }, h('div', { className: 'ink-row-value' }, config?.baseUrl ?? '—')),
          h(SettingRow, { title: '凭据引用' }, h('div', { className: 'ink-row-value' }, config?.tokenRef ?? '—')),
          h(SettingRow, {
            title: '本地记录',
            description: config?.dataDir ? config.dataDir + '/logs.jsonl' : undefined,
            last: true,
          }, h('div', { className: 'ink-row-value' }, (state?.storeRows ?? 0) + ' 条')),
        ),

        config?.schedule === 'cron'
          ? h('div', { className: 'ink-set-section' },
            h(SettingRow, {
              title: '定时任务',
              description: cronDead
                ? '最近一次是宿主兜底同步——说明 cron 没在跑。装上下面的条目后兜底会自动退出。'
                : '同机只应有一个写入者，多实例共用这份镜像',
              last: true,
            }),
            h('div', { className: 'ink-set-code' },
              h('code', null, 'sh ' + (config.packageDir ?? '<插件目录>') + '/bin/install-cron.sh')),
            h('div', { className: 'ink-set-foot' },
              '每 5 分钟一条；可重复执行不会叠加，加 --remove 可移除。'),
          )
          : null,

        h('div', { className: 'ink-set-section' },
          h('div', { className: 'ink-set-head' },
            h('span', { className: 'ink-row-title' }, '最近同步记录'),
            h('span', { className: 'ink-row-desc' }, '最近 ' + Math.min(20, history.length) + ' 次'),
            h('span', { className: 'ink-grow' }),
            h('button', {
              className: 'ink-set-btn', type: 'button',
              disabled: busy || credential.configured !== true,
              onClick: sync,
            }, busy ? '同步中…' : '立即同步'),
          ),
          history.length === 0
            ? h('div', { className: 'ink-row-desc', style: { padding: '12px 0' } }, '还没有同步记录')
            : h('table', { className: 'ink-set-table' },
              h('thead', null, h('tr', null,
                h('th', null, '时间'), h('th', null, '结果'),
                h('th', { style: { textAlign: 'right' } }, '耗时'),
                h('th', null, '范围'), h('th', null, '触发'), h('th', null, '明细'))),
              h('tbody', null, rows)),
        ),

        state?.lastSync?.ok === false
          ? h('div', { className: 'ink-row-desc ink-err' },
            '上次同步失败：' + (state.lastSync.message ?? state.lastSync.kind ?? '未知原因'))
          : null,
        error === null ? null : h('div', { className: 'ink-row-desc ink-err' }, error),
      )
    }

    /**
     * Right-hand drawer with one request's detail, mirroring the console's
     * 「调用详情」.
     *
     * Local values paint immediately; TTFT and 供应商 exist only on the platform's
     * detail endpoint, so they arrive a moment later (or not at all, when the
     * token is expired) — the drawer says so rather than showing a blank.
     * @param {{id: string, account?: string, onClose: () => void}} props - request id, account and closer.
     */
    function RequestDrawer({ id, account, onClose }) {
      const [detail, setDetail] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)
      const [copied, setCopied] = React.useState(false)

      React.useEffect(() => {
        let disposed = false
        setLoading(true)
        getJson(apiPath('/request?id=' + encodeURIComponent(id), account))
          .then((body) => {
            if (disposed) return
            setDetail(body?.detail ?? null)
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
      }, [id, account])

      React.useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape') onClose() }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [onClose])

      const row = detail?.row ?? null
      const extra = detail?.extra ?? null
      const remote = detail?.remote === true

      const copyId = () => {
        try {
          void navigator.clipboard.writeText(id)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch {
          // Clipboard may be unavailable; the id stays selectable.
        }
      }

      const line = (label, value) => h('div', { className: 'ink-drawer-row', key: label },
        h('span', { className: 'ink-drawer-label' }, label),
        h('span', { className: 'ink-drawer-value' }, value))

      const seconds = (ms) => (Number.isFinite(ms) ? (ms / 1000).toFixed(3) + ' 秒' : '—')
      const createdAt = row?.createdAt ?? extra?.createdAt ?? null

      return createPortal(h(React.Fragment, null,
        h('style', null, CSS),

        h('aside', { className: 'ink-drawer', role: 'dialog', 'aria-label': '调用详情' },
          h('div', { className: 'ink-drawer-head' },
            h('span', { className: 'ink-drawer-title' }, '调用详情'),
            loading ? h('span', { className: 'ink-drawer-busy' }, '读取中…') : null,
            h('span', { className: 'ink-grow' }),
            h('button', { className: 'ink-drawer-copy', type: 'button', onClick: onClose, 'aria-label': '关闭' }, '✕'),
          ),
          h('div', { className: 'ink-drawer-body' },
            error !== null
              ? h('div', { className: 'ink-row-desc ink-err', style: { padding: '12px 0' } }, error)
              : null,
            loading && row === null
              ? h('div', { className: 'ink-row-desc', style: { padding: '12px 0' } }, '读取中…')
              : null,

            h('div', { className: 'ink-drawer-group' },
              h('div', { className: 'ink-drawer-group-title' }, '基础信息'),
              line('调用时间', createdAt ? new Date(createdAt).toLocaleString('zh-CN') : '—'),
              line('调用模型', row?.model ?? extra?.model ?? '—'),
              line('API Key', row?.keyName ?? extra?.apiKeyMasked ?? '—'),
              line('总耗时', seconds(row?.durationMs ?? extra?.durationMs)),
              line('TTFT', Number.isFinite(extra?.ttftSeconds) ? extra.ttftSeconds + ' 秒' : (remote ? '—' : '需联网获取')),
              line('调用方式', (row?.stream ?? extra?.isStream) ? '流式' : '非流式'),
              h('div', { className: 'ink-drawer-row' },
                h('span', { className: 'ink-drawer-label' }, 'request_id'),
                h('span', { className: 'ink-drawer-id' },
                  h('span', { className: 'ink-drawer-value ink-drawer-value-mono' }, id),
                  h('button', { className: 'ink-drawer-copy', type: 'button', onClick: copyId }, copied ? '已复制' : '复制'),
                ),
              ),
              h('div', { className: 'ink-drawer-row' },
                h('span', { className: 'ink-drawer-label' }, '状态'),
                h('span', {
                  className: 'ink-drawer-tag ' + (row?.status === 'SUCCEEDED' ? 'ink-drawer-tag-ok' : 'ink-drawer-tag-bad'),
                }, row?.status === 'SUCCEEDED' ? '成功' : (row?.status ?? '—')),
              ),
              extra?.errorMessage
                ? h('div', { className: 'ink-drawer-row' },
                  h('span', { className: 'ink-drawer-label' }, '错误'),
                  h('span', { className: 'ink-drawer-value ink-err' }, extra.errorMessage))
                : null,
            ),

            h('div', { className: 'ink-drawer-group' },
              h('div', { className: 'ink-drawer-group-title' }, 'Token 消耗'),
              line('总 Token', fmt(row?.totalTokens ?? extra?.totalTokens ?? null)),
              Number.isFinite(row?.promptTokens) ? line('输入 Token', fmt(row.promptTokens)) : null,
              Number.isFinite(row?.cacheTokens) ? line('其中缓存命中', fmt(row.cacheTokens)) : null,
              Number.isFinite(row?.outputTokens) ? line('输出 Token', fmt(row.outputTokens)) : null,
            ),

            h('div', { className: 'ink-drawer-group' },
              h('div', { className: 'ink-drawer-group-title' }, '墨点消耗'),
              line('总墨点', fmt(row?.consumedCredits ?? extra?.deductedCredits ?? null)),
            ),

            h('div', { className: 'ink-drawer-group' },
              h('div', { className: 'ink-drawer-group-title' }, '供应商'),
              line('供应商', extra?.suppliers?.length ? extra.suppliers.join(' · ') : (remote ? '—' : '需联网获取')),
            ),

            remote
              ? null
              : h('div', { className: 'ink-row-desc', style: { paddingTop: '12px' } },
                'TTFT 与供应商只在平台详情接口里有，本次未取到（离线或登录态失效）。'),
          ),
        ),
      ), document.body)
    }

    /** Full-page dashboard, opened from the left sidebar above the workspace list. */
    function Dashboard() {
      const [accountChoice, pickAccount] = useActiveAccount()
      const view = useSnapshot(accountChoice)
      const snapshot = view.snapshot
      const accounts = snapshot?.accounts ?? []
      const activeId = resolveAccount(accounts, accountChoice)
      const state = snapshot?.state
      const health = healthOf(snapshot)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [span, setSpan] = usePersistedState('span', '14d',
        (value) => ['24h', '48h', '7d', '14d', '30d', 'all'].includes(value) ? value : '14d')
      const [reload, setReload] = React.useState(0)
      const [page, setPage] = usePersistedState('page', 1,
        (value) => Number.isInteger(value) && value >= 1 ? value : 1)
      const [pageSize] = React.useState(20)
      const [model, setModel] = usePersistedState('model', '',
        (value) => typeof value === 'string' ? value : '')
      const [status, setStatus] = usePersistedState('status', '',
        (value) => ['', 'SUCCEEDED', 'FAILED'].includes(value) ? value : '')

      const credential = state?.credential ?? { configured: false }
      const packages = Array.isArray(state?.packages) ? state.packages : []
      const today = state?.today
      const range = state?.range
      const hasWindow = ['5h', '7d'].some((key) => state?.windows?.[key]?.enabled === true)

      // The day chart is local (already mirrored); the model timeline and the
      // log table are server-side reads, so they follow the chosen span/filter.
      const timeline = useSeries(span, reload, activeId)
      const modelStats = useModelStats(span, reload, activeId)
      // 模型颜色按「模型用量分布」表的顺序分配一次，各图表共用，避免吞吐量条按
      // 自己的排名上色导致同一个模型换个位置就换了颜色。
      const modelColors = React.useMemo(() => {
        const map = new Map()
        for (const row of modelStats.data?.models ?? []) {
          if (row.model === null || row.model === undefined || map.has(row.model)) continue
          map.set(row.model, SERIES_COLORS[map.size % SERIES_COLORS.length])
        }
        return map
      }, [modelStats.data])
      const [detailId, setDetailId] = React.useState(null)
      const [dashScrolled, setDashScrolled] = React.useState(false)
      // TPM/RPM 跟随大时间窗口与它的分辨率，不再有独立的时间窗开关。
      const rates = useRates('span=' + span, snapshot?.state?.lastSync?.at ?? reload, activeId)
      const logs = useLogs({ page, pageSize, model, status, span, reload, account: activeId })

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

      const logRows = (logs.data?.rows ?? []).map((row, index) => h('tr', {
        key: row.id ?? index,
        className: row.id === null || row.id === undefined
          ? undefined
          : 'ink-clickable' + (row.id === detailId ? ' ink-clickable-active' : ''),
        title: row.id ?? undefined,
        onClick: row.id === null || row.id === undefined
          ? undefined
          : () => setDetailId(row.id),
      },
        h('td', { className: 'ink-time' },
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

      return h('div', {
        className: 'ink-dash' + (detailId === null ? '' : ' ink-dash-with-drawer'),
        onScroll: (event) => {
          const next = event.currentTarget.scrollTop > 0
          setDashScrolled((current) => (current === next ? current : next))
        },
      },
        h('style', null, CSS),
        h('div', { className: 'ink-dash-inner' },
          h('div', { className: 'ink-dash-head' + (dashScrolled ? ' ink-dash-head-stuck' : '') },
            h('span', { className: ('ink-dot ink-dot-' + health.tone).replace('ink-dot-idle', 'ink-dot') }),
            h('span', { className: 'ink-dash-title' }, '端砚墨点'),
            accounts.length > 1
              ? h('select', {
                className: 'ink-sel', title: '切换账号', value: activeId,
                onChange: (event) => pickAccount(event.target.value),
              }, ...accounts.map((account) => h('option', { key: account.id, value: account.id }, account.name)))
              : null,
            h('span', { className: 'ink-dash-meta' },
              state?.lastSync ? '同步于 ' + since(state.lastSync.at) : '尚未同步'),
            h('span', { className: 'ink-grow' }),
            h('div', { className: 'ink-seg' },
              ...[
                ['24h', '24 小时'], ['48h', '48 小时'],
                ['7d', '7 天'], ['14d', '14 天'], ['30d', '30 天'], ['all', '全部'],
              ].map(([value, label]) => h('button', {
                key: value, type: 'button', 'data-on': span === value,
                onClick: () => { setSpan(value); setPage(1) },
              }, label))),
            h('button', {
              className: 'ink-icon-btn' + (busy ? ' ink-icon-btn-busy' : ''), type: 'button',
              title: busy ? '同步中…' : '立即同步',
              'aria-label': busy ? '同步中' : '立即同步',
              disabled: busy || credential.configured !== true,
              onClick: sync,
            }, syncIcon(busy)),
          ),

          credential.configured !== true
            ? h('div', { className: 'ink-dash-meta' },
              '还没有配置 token，请到「设置 → 端砚墨点」里填写。')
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
            ),
            timeline.loading
              ? h('div', { className: 'ink-empty-hint' }, '载入中…')
              : timeline.error
                ? h('div', { className: 'ink-empty-hint ink-err' }, timeline.error)
                : h(AreaChart, { data: timeline.data ?? { dates: [], series: [] }, colors: modelColors }),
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
                      h(Donut, { items: modelStats.data.models, colors: modelColors }),
                      h('div', null,
                        h('div', { className: 'ink-dash-meta', style: { marginBottom: '10px' } }, '吞吐量（输出 token / 耗时）'),
                        h(ThroughputBars, { items: modelStats.data.models, colors: modelColors }),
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
                                  background: colorOf(modelColors, row.model, index),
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

          // 账号没有 5 小时 / 7 天窗口时整段不渲染（之前会留一行说明，白占版面）
          hasWindow
            ? h('div', { className: 'ink-dash-section' },
              h('div', { className: 'ink-dash-h' }, '限速窗口'),
              h('div', null,
                h(WindowRow, { label: '5 小时窗口', window: state?.windows?.['5h'] ?? null, now: Date.now() }),
                h(WindowRow, { label: '7 天窗口', window: state?.windows?.['7d'] ?? null, now: Date.now() })))
            : null,

          h('div', { className: 'ink-dash-section ink-dash-rates' },
            h('div', { className: 'ink-toolbar' },
              h('div', { className: 'ink-dash-h' }, 'TPM / RPM'),
              h('span', { className: 'ink-grow' }),
            ),
            rates.loading && rates.data === null
              ? h('div', { className: 'ink-empty-hint' }, '载入中…')
              : rates.error
                ? h('div', { className: 'ink-empty-hint ink-err' }, rates.error)
                : h('div', null,
                    h(RateCombo, {
                      buckets: rates.data.buckets,
                      tpmLimit: rates.data.tpmLimit,
                      rpmLimit: rates.data.rpmLimit,
                      bucketMinutes: rates.data.bucketMinutes ?? 1,
                      bucketDays: rates.data.bucketDays === true,
                    }),
                    (rates.data.buckets ?? []).every((bucket) => bucket.requests === 0)
                      ? h('div', { className: 'ink-dash-meta' }, '所选时间段没有请求，虚线是限额位置')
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
            h('div', { className: 'ink-toolbar' },
              h('div', { className: 'ink-dash-h' }, '用量明细',
              h('span', { className: 'ink-dash-hint' }, '点击任意一行查看调用详情'),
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

          state?.lastSync?.ok === false
            ? h('div', { className: 'ink-dash-meta ink-err' },
              '上次同步失败：' + (state.lastSync.message ?? state.lastSync.kind ?? '未知原因'))
            : null,
          error === null ? null : h('div', { className: 'ink-dash-meta ink-err' }, error),
        ),
        detailId === null
          ? null
          : h(RequestDrawer, { id: detailId, account: activeId, onClose: () => setDetailId(null) }),
      )
    }

    /** shell 的 shortcuts 服务（apply 时绑定）：openSettingsDialog 的回退路径用。 */
    let settingsShortcutsOf = null
    /** shell 的 slots 服务（apply 时绑定）：从中读设置面板的 store 句柄。 */
    let settingsSlotsOf = null

    /** The chip under the composer. */
    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        settingsShortcutsOf = () => ctx.get('shortcuts')
        settingsSlotsOf = () => ctx.slots
        /** Open the dashboard as the shell's main panel. */
        const openDashboard = (section) => {
          const layout = ctx.get('layout')
          if (layout !== undefined) layout.selectPanel(PANEL_ID)
          if (section === 'rates' || section === 'top') {
            // 面板要等 /state 返回才渲染出内容，先轮询到目标出现；
            // 滚到位后 1 秒内再确认几次，因为数据陆续加载时的重渲染会把滚动位置复位。
            let tries = 0
            let asserts = 0
            const tick = () => {
              if (section === 'rates') {
                const el = document.querySelector('.ink-dash-rates')
                if (el !== null && el.getBoundingClientRect().height > 0) {
                  el.scrollIntoView({ block: 'start', behavior: asserts === 0 ? 'smooth' : 'auto' })
                  asserts += 1
                  if (asserts < 5) window.setTimeout(tick, 250)
                  return
                }
              } else {
                const dash = document.querySelector('.ink-dash')
                if (dash !== null && dash.clientHeight > 0) {
                  dash.scrollTop = 0
                  asserts += 1
                  if (asserts < 5) window.setTimeout(tick, 250)
                  return
                }
              }
              tries += 1
              if (tries < 200) window.setTimeout(tick, 50)
            }
            window.setTimeout(tick, 0)
          }
        }

        // Sidebar foot: account-level credits and rate-limit headroom, visible
        // from every Session. This replaces the old composer chip, which was
        // scoped to one conversation even though the numbers are account-wide.
        ctx.effect(() => ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: PANEL_ID,
          order: 20,
        }, (owner) => h(SidebarSummary, {
          wide: owner?.wide !== false,
          onOpen: openDashboard,
        }))), 'inkstone-usage: sidebar summary')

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

        // Credential entry and sync history live in Settings, not in the
        // dashboard: they are configuration and health, not usage data.
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: PANEL_ID,
          order: 30,
          label: '端砚墨点',
        }, SettingsPanel)), 'inkstone-usage: settings page')

        ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: PANEL_ID,
          order: 30,
        }, PanelIcon)), 'inkstone-usage: settings icon')
      },
    }
  },
})
