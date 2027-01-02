/**
 * Sync engine for dsh-inkstone-usage: the part that talks to 端砚 and merges
 * every answer into one local state file.
 *
 * Both halves of the plugin use this module — the Host plugin (in-process
 * timers, HTTP routes for the page) and `bin/sync.mjs` (one-shot run driven by
 * system cron). Keeping one implementation is the point: whichever process
 * writes state.json, the merge rules are identical.
 *
 * Nothing here knows about Cordis. The caller supplies two capabilities:
 *   tokenOf()            → the uaa-token, or undefined
 *   describeCredential() → { configured, source?, writable? } for the UI
 */

import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createLogStore, dayKeyOf } from './store.mjs'
import { DEFAULT_BROWSER_APP, DEFAULT_CHROME_SERVER_MODULE, expandHome } from './browser.mjs'

/** Local state schema version; a file from another version is discarded. */
export const STATE_VERSION = 1

/** Console origin that serves both the web UI and the token-plan API. */
export const DEFAULT_BASE_URL = 'https://discovery.intern-ai.org.cn'

/** Credential reference (environment-variable shaped) holding the uaa-token. */
export const DEFAULT_TOKEN_REF = 'INKSTONE_UAA_TOKEN'

/** Milliseconds the platform HTTP calls may take before we give up. */
const DEFAULT_TIMEOUT_MS = 12000

/** Upper bound on remembered balance observations (sparkline history). */
const MAX_HISTORY = 720

/** Upper bound on remembered request-log rows. */
const MAX_LOGS = 60

/** Upper bound on remembered sync runs (the dashboard's 同步历史). */
const MAX_SYNC_HISTORY = 50

/** Days of history requested in the one range summary (fills the day chart). */
const DEFAULT_HISTORY_DAYS = 14

/** Window keys the platform reports usage for. */
export const WINDOW_KEYS = ['5h', '7d']

/** The platform rejects other page sizes on `usage/logs`. */
const LOG_PAGE_SIZE = 20

/**
 * Normalize raw config, filling every default and clamping every number.
 * @param {unknown} raw - loader row config (or CLI options).
 * @returns {{baseUrl: string, tokenRef: string, refreshMs: number, summaryRefreshMs: number, historyDays: number, dataDir: string, timeoutMs: number, enabled: boolean, schedule: 'host'|'cron', chromeServerModule: string, browserApp: string}} resolved config.
 */
export function resolveConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const text = (value) => (typeof value === 'string' ? value.trim() : '')
  const positive = (value, fallback, min, max) => {
    const number = Number(value)
    if (!Number.isFinite(number)) return fallback
    return Math.min(max, Math.max(min, Math.round(number)))
  }

  const baseRaw = text(source.baseUrl) || DEFAULT_BASE_URL
  const dataDirRaw = text(source.dataDir)
  const dshHome = text(process.env.DSH_HOME) || join(homedir(), '.dsh')

  return {
    baseUrl: /^https?:\/\//i.test(baseRaw) ? baseRaw.replace(/\/+$/, '') : DEFAULT_BASE_URL,
    tokenRef: text(source.tokenRef) || DEFAULT_TOKEN_REF,
    refreshMs: positive(source.refreshMs, 60000, 10000, 3600000),
    summaryRefreshMs: positive(source.summaryRefreshMs, 300000, 60000, 86400000),
    historyDays: positive(source.historyDays, DEFAULT_HISTORY_DAYS, 7, 31),
    dataDir: dataDirRaw === '' ? join(dshHome, 'inkstone-usage') : dataDirRaw,
    timeoutMs: positive(source.timeoutMs, DEFAULT_TIMEOUT_MS, 1000, 120000),
    enabled: source.enabled !== false,
    // 'cron' (default) leaves scheduling to the system: one writer per machine,
    // so several DSH instances share the mirror instead of each polling on its
    // own. 'host' keeps the in-process timers and is only correct when exactly
    // one instance runs against this data directory.
    schedule: source.schedule === 'host' ? 'host' : 'cron',
    chromeServerModule: expandHome(text(source.chromeServerModule) || DEFAULT_CHROME_SERVER_MODULE),
    browserApp: text(source.browserApp) || DEFAULT_BROWSER_APP,
  }
}

/** A failure with a machine-readable kind, so the UI can say "token 过期". */
export class InkstoneError extends Error {
  /**
   * @param {'no-credential'|'auth'|'http'|'envelope'|'network'|'timeout'} kind - failure class.
   * @param {string} message - human-readable detail.
   * @param {number} [status] - HTTP status when there was one.
   */
  constructor(kind, message, status) {
    super(message)
    this.name = 'InkstoneError'
    this.kind = kind
    this.status = status
  }
}

/** Local calendar date as `YYYY-MM-DD` (the platform's date parameter format). */
export function dayKey(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Shift a day key by whole days. */
export function shiftDay(key, delta) {
  const [year, month, day] = key.split('-').map(Number)
  const date = new Date(year, month - 1, day)
  date.setDate(date.getDate() + delta)
  return dayKey(date)
}

/** Parse an epoch or ISO timestamp into epoch milliseconds. */
function timeOf(...candidates) {
  for (const value of candidates) {
    if (typeof value === 'string' && value !== '') {
      const parsed = Date.parse(value)
      if (Number.isFinite(parsed)) return parsed
    }
    const epoch = num(value)
    if (epoch !== null && epoch > 0) return epoch > 1e12 ? epoch : epoch * 1000
  }
  return null
}

/** Numbers arrive as numbers, numeric strings, or null. */
function num(value) {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** First defined finite number among the candidates. */
function pickNum(...candidates) {
  for (const candidate of candidates) {
    const value = num(candidate)
    if (value !== null) return value
  }
  return null
}

/**
 * Sum the candidate fields, treating a missing one as 0.
 * @param {...unknown} candidates - numeric candidates.
 * @returns {number|null} the sum, or null when every candidate is unreadable.
 */
function pickSum(...candidates) {
  let total = null
  for (const candidate of candidates) {
    const value = num(candidate)
    if (value === null) continue
    total = (total ?? 0) + value
  }
  return total
}

/** First non-empty string among the candidates. */
function pickText(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return null
}

/** The list inside a payload, under any of the platform's wrapper keys. */
function listOf(payload) {
  if (Array.isArray(payload)) return payload
  if (payload !== null && typeof payload === 'object') {
    for (const field of ['items', 'list', 'rows', 'records', 'packages', 'logs', 'data']) {
      if (Array.isArray(payload[field])) return payload[field]
    }
  }
  return []
}

/** Keys of a payload, kept for diagnosing a server-side shape change. */
function keysOf(payload) {
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? Object.keys(payload).slice(0, 40)
    : []
}

/** Empty state file body. */
export function emptyState() {
  return {
    version: STATE_VERSION,
    updatedAt: 0,
    credential: { configured: false },
    balance: null,
    windows: {},
    packages: [],
    today: null,
    range: null,
    days: {},
    logs: [],
    storeRows: null,
    history: [],
    syncHistory: [],
    series: null,
    lastSync: null,
    debug: {},
  }
}

/** Path of the state file for one config. */
export function stateFileOf(config) {
  return join(config.dataDir, 'state.json')
}

/**
 * Build the engine.
 * @param {object} options - wiring.
 * @param {ReturnType<typeof resolveConfig>} options.config - resolved config.
 * @param {() => Promise<string|undefined>} options.tokenOf - resolves the token per call.
 * @param {() => Promise<{configured: boolean, source?: string, writable?: boolean}>} [options.describeCredential] - UI-safe credential status.
 * @param {() => Promise<object>} [options.browserClient] - headless-chrome-server client for browser-managed accounts.
 * @param {(message: string) => void} [options.log] - optional progress sink (the CLI uses it).
 */
export function createEngine({ config, tokenOf, describeCredential, browserClient, log }) {
  const stateFile = stateFileOf(config)
  const say = typeof log === 'function' ? log : () => {}
  const browserMode = typeof browserClient === 'function'

  /** @type {ReturnType<typeof emptyState>} */
  let state = emptyState()
  let ready = false
  let inFlight = null
  /** File mtime of the last load/save, used to notice an external writer. */
  let knownMtime = 0
  /** Durable request-log store: the only read source for the dashboard. */
  const logStore = createLogStore({ dataDir: config.dataDir })

  /** Load the previous state file, discarding anything with another schema. */
  async function load() {
    try {
      const text = await readFile(stateFile, 'utf8')
      const parsed = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object' && parsed.version === STATE_VERSION) {
        state = { ...emptyState(), ...parsed }
      }
    } catch {
      // Missing or unreadable: start empty, the first sync fills it.
    }
    try {
      knownMtime = (await stat(stateFile)).mtimeMs
    } catch {
      knownMtime = 0
    }
    ready = true
    await logStore.load()
    return state
  }

  /**
   * Re-read the state file when another process (system cron) wrote it.
   * @returns {Promise<boolean>} whether the in-memory state changed.
   */
  async function reloadIfChanged() {
    let mtime = 0
    try {
      mtime = (await stat(stateFile)).mtimeMs
    } catch {
      return false
    }
    const storeChanged = await logStore.reloadIfChanged()
    if (mtime <= knownMtime) return storeChanged
    const before = state.updatedAt
    await load()
    return state.updatedAt !== before || storeChanged
  }

  /** Write the state file atomically (tmp + rename). */
  async function save() {
    state.updatedAt = Date.now()
    await mkdir(config.dataDir, { recursive: true })
    const tmp = `${stateFile}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(state), 'utf8')
    await rename(tmp, stateFile)
    try {
      knownMtime = (await stat(stateFile)).mtimeMs
    } catch {
      knownMtime = 0
    }
  }

  // ── platform calls ────────────────────────────────────────────────────────

  const authMessage = () => browserMode
    ? '登录态已失效，请通过浏览器重新登录墨点账号'
    : '登录态已失效，请更新墨点 token'

  /** Validate the gateway envelope and unwrap `data`. */
  function unwrapPayload(payload, status, path) {
    // Two failure envelopes exist at the gateway:
    //   {code, msg}                              — unauthenticated / route errors
    //   {traceId, msgCode, msg, data, success}   — token rejected (A0202)
    // Success answers {code: 0, msg: 'success', trace_id, data}.
    if (payload !== null && typeof payload === 'object') {
      if (pickText(payload.msgCode) === 'A0202' || payload.code === -10002) {
        throw new InkstoneError('auth', authMessage(), status)
      }
      if (payload.success === false) {
        throw new InkstoneError('envelope', pickText(payload.msg) ?? '接口返回失败', status)
      }
      if (typeof payload.code === 'number' && payload.code !== 0) {
        if (payload.code === 9999) return null
        throw new InkstoneError('envelope', pickText(payload.msg) ?? `接口错误码 ${payload.code}`, status)
      }
    }
    if (status === 401 || status === 403) {
      throw new InkstoneError('auth', authMessage(), status)
    }
    return payload !== null && typeof payload === 'object' && 'data' in payload ? payload.data : payload
  }

  /**
   * One authenticated GET against the token-plan API, unwrapped to `data`.
   * Browser-managed accounts route through headless-chrome-server, which reads
   * `uaa-token` from the page's localStorage and injects it without exposing it.
   * @returns {Promise<unknown>} the payload's `data`.
   */
  async function apiGet(token, path, params = {}) {
    const url = new URL(config.baseUrl + path)
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
    }
    if (browserMode) {
      let result
      try {
        const client = await browserClient()
        result = await client.fetchJson(url.toString(), {
          method: 'GET',
          headers: { accept: 'application/json', 'accept-language': 'zh-CN' },
          timeoutMs: config.timeoutMs,
        })
      } catch (error) {
        const code = error?.code ? ` [${error.code}]` : ''
        throw new InkstoneError(
          'network',
          `无法连接端砚（headless-chrome-server${code}）：${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (result?.needLogin === true) throw new InkstoneError('auth', authMessage(), result?.status ?? 401)
      if (result?.error) throw new InkstoneError('network', `无法连接端砚：${result.error}`)
      if (result?.json === null || result?.json === undefined) {
        if (result?.status === 401 || result?.status === 403) {
          throw new InkstoneError('auth', authMessage(), result.status)
        }
        throw new InkstoneError('http', `接口返回了非 JSON 内容（HTTP ${result?.status}）：${path}`, result?.status)
      }
      return unwrapPayload(result.json, result.status, path)
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), config.timeoutMs)
    let response
    try {
      response = await fetch(url, {
        method: 'GET',
        signal: controller.signal,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          'accept-language': 'zh-CN',
        },
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new InkstoneError('timeout', `请求超时（${config.timeoutMs}ms）：${path}`)
      }
      throw new InkstoneError('network', `无法连接端砚：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      clearTimeout(timer)
    }

    const text = await response.text()
    let payload
    try {
      payload = text === '' ? null : JSON.parse(text)
    } catch {
      if (response.status === 401 || response.status === 403) {
        throw new InkstoneError('auth', authMessage(), response.status)
      }
      throw new InkstoneError('http', `接口返回了非 JSON 内容（HTTP ${response.status}）：${path}`, response.status)
    }
    return unwrapPayload(payload, response.status, path)
  }

  /** One normalised 5h/7d window row, or null when the platform omits it. */
  function windowOf(raw, key) {
    if (raw === null || typeof raw !== 'object') return null
    const limit = pickNum(raw.limit_credits, raw.limit)
    const used = pickNum(raw.used_credits, raw.used)
    const remaining = pickNum(raw.remaining_credits, raw.remaining)
    const ratio = pickNum(raw.remaining_ratio)
    const nextRecoverAt = timeOf(raw.next_recover_at, raw.next_recover_time)
    if (limit === null && used === null && remaining === null) return null
    return { key, enabled: raw.enabled !== false, limit, used, remaining, ratio, nextRecoverAt }
  }

  /** Normalised summary block from `usage/summary.data`. */
  function summaryOf(raw, startDate, endDate) {
    const source = raw !== null && typeof raw === 'object' ? raw : {}
    // { sso_uid, model, start_date, end_date, data_updated_at,
    //   summary: {...totals}, daily_usage: [...per day] }
    const totals = source.summary !== null && typeof source.summary === 'object' ? source.summary : source
    const daily = Array.isArray(source.daily_usage) ? source.daily_usage : []
    const rank = Array.isArray(totals.model_credit_rank) ? totals.model_credit_rank : []
    return {
      startDate,
      endDate,
      consumedCredits: pickNum(totals.consumed_credits, totals.credits),
      totalTokens: pickNum(totals.total_tokens),
      requestCount: pickNum(totals.request_count, totals.requests),
      breakdown: {
        inputCached: pickNum(totals.input_cached_tokens),
        inputUncached: pickNum(totals.input_uncached_tokens),
        cacheWrite: pickNum(totals.cache_write_tokens),
        output: pickNum(totals.output_tokens),
      },
      modelRank: rank
        .map((row) => {
          const item = row !== null && typeof row === 'object' ? row : {}
          return { model: pickText(item.model), credits: pickNum(item.credits) }
        })
        .filter((row) => row.model !== null),
      daily: daily
        .map((row) => {
          const item = row !== null && typeof row === 'object' ? row : {}
          return {
            date: pickText(item.date),
            consumedCredits: pickNum(item.consumed_credits),
            totalTokens: pickNum(item.total_tokens),
            requestCount: pickNum(item.request_count),
          }
        })
        .filter((row) => row.date !== null),
      keys: keysOf(source),
    }
  }

  /** Normalised request-log row. */
  function logOf(raw) {
    const source = raw !== null && typeof raw === 'object' ? raw : {}
    return {
      id: pickText(source.request_id, source.id, source.log_id),
      createdAt: timeOf(source.created_at, source.createdAt),
      model: pickText(source.model, source.model_name),
      keyName: pickText(source.key_name),
      consumedCredits: pickNum(source.deducted_credits, source.consumed_credits, source.credits, source.quota),
      totalTokens: pickNum(source.total_tokens),
      promptTokens: pickSum(source.input_cached_tokens, source.input_uncached_tokens),
      uncachedTokens: pickNum(source.input_uncached_tokens),
      outputTokens: pickNum(source.output_tokens),
      cacheTokens: pickNum(source.input_cached_tokens),
      cacheWriteTokens: pickNum(source.cache_write_tokens),
      // 列表接口就带 error_message，存下来才能事后判断哪些失败是限流
      errorMessage: pickText(source.error_message),
      status: pickText(source.status),
      stream: source.stream === true || source.is_stream === true,
      durationMs: pickNum(source.duration_ms),
    }
  }

  // ── dashboard reads (local store only) ────────────────────────────────────
  //
  // Every function below answers from `logs.jsonl`. Nothing here performs a
  // network call: the platform is contacted only by `synchronize()`. That is
  // what makes the dashboard instant, survive an expired token, and keep the
  // account's `rpm_limit` free.

  /**
   * Resolve a dashboard span into epoch bounds and a bucket size.
   *
   * `24h` / `48h` are rolling windows over the local store — the platform has no
   * hourly series at all, but every stored row carries a timestamp, so the local
   * record can answer them exactly.
   * @param {string|number} span - `today` | `24h` | `48h` | `7d` | `14d` | `30d`, or a day count.
   * @returns {{fromMs: number, toMs: number, granularity: 'hour'|'day', label: string, startDate: string, endDate: string}} window.
   */
  function windowOf(span) {
    const text = String(span ?? '').trim().toLowerCase()
    const now = Date.now()
    const make = (fromMs, toMs, granularity, label) => ({
      fromMs,
      toMs,
      granularity,
      label,
      startDate: dayKey(new Date(fromMs)),
      endDate: dayKey(new Date(toMs)),
    })

    if (text === 'today') {
      const start = new Date()
      start.setHours(0, 0, 0, 0)
      const end = new Date()
      end.setHours(23, 59, 59, 999)
      return make(start.getTime(), end.getTime(), 'hour', '今天')
    }
    if (text === '24h') return make(now - 24 * 3600 * 1000, now, 'hour', '近 24 小时')
    if (text === '48h') return make(now - 48 * 3600 * 1000, now, 'hour', '近 48 小时')

    const matched = /^(\d+)d$/.exec(text)
    const days = matched !== null ? Number(matched[1]) : Number(span)
    const count = Math.max(1, Math.min(31, Math.round(Number.isFinite(days) ? days : config.historyDays)))
    if (count === 1) return windowOf('today')
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    start.setDate(start.getDate() - (count - 1))
    const end = new Date()
    end.setHours(23, 59, 59, 999)
    return make(start.getTime(), end.getTime(), 'day', `近 ${count} 天`)
  }

  /**
   * Whether the next sync should be the full one.
   *
   * Both the cron entry and the Host watchdog use this, so the two-interval
   * behaviour survives whichever process happens to be running.
   * @returns {boolean} true when the last full sync is old enough.
   */
  function autoDepth() {
    const lastFull = (state.syncHistory ?? []).filter((row) => row.full === true).at(-1)
    return Date.now() - (lastFull?.at ?? 0) >= config.summaryRefreshMs * 0.9
  }

  /**
   * Age of the newest data in the mirror.
   * @returns {number} milliseconds since the last sync, or Infinity when never.
   */
  function staleness() {
    const at = state.lastSync?.at
    return typeof at === 'number' && at > 0 ? Date.now() - at : Number.POSITIVE_INFINITY
  }

  /**
   * How stale the mirror may get before the Host takes over from a schedule that
   * is not running.
   *
   * 1.5 full cycles: a healthy 5-minute cron syncs every 5 minutes and never
   * trips it, while a missing crontab is detected within ~7.5 minutes instead of
   * freezing the mirror indefinitely.
   * @returns {number} milliseconds.
   */
  function staleAfter() {
    return Math.max(Math.round(config.summaryRefreshMs * 1.5), 3 * config.refreshMs, 120000)
  }

  /**
   * Try to become the single writer for one sync.
   *
   * Several DSH instances can be alive at once; when a cron-driven mirror goes
   * stale they would all wake up together, so the lock narrows that to one.
   * A lock older than two minutes is considered abandoned (crash or kill).
   * @returns {Promise<boolean>} whether this process may sync.
   */
  async function claimSync() {
    const lockFile = join(config.dataDir, 'sync.lock')
    await mkdir(config.dataDir, { recursive: true })
    const mine = JSON.stringify({ pid: process.pid, at: Date.now() })
    try {
      await writeFile(lockFile, mine, { encoding: 'utf8', flag: 'wx' })
      return true
    } catch {
      // Lock exists: take it over only if it looks abandoned.
    }
    try {
      const existing = JSON.parse(await readFile(lockFile, 'utf8'))
      const age = Date.now() - Number(existing?.at ?? 0)
      if (age < 120000 && existing?.pid !== process.pid) return false
    } catch {
      // Unreadable lock is as good as stale.
    }
    try {
      await writeFile(lockFile, mine, 'utf8')
      return true
    } catch {
      return false
    }
  }

  /**
   * Resolve a dashboard span, including the open-ended `all`.
   *
   * `all` has no fixed length: the window starts at the oldest row the local
   * store holds, which is exactly what "everything I have" means here.
   * @param {string|number} span - `all` | `24h` | `48h` | `7d` | `14d` | `30d` | `today` | day count.
   * @returns {Promise<{fromMs: number, toMs: number, granularity: 'hour'|'day', label: string, startDate: string, endDate: string}>} window.
   */
  async function windowOfSpan(span) {
    if (String(span ?? '').trim().toLowerCase() !== 'all') return windowOf(span)
    const coverage = await logStore.info()
    const toMs = Date.now()
    const fromMs = coverage.oldestAt ?? toMs - 7 * 24 * 3600 * 1000
    return {
      fromMs,
      toMs,
      granularity: 'day',
      label: '全部',
      startDate: dayKey(new Date(fromMs)),
      endDate: dayKey(new Date(toMs)),
    }
  }

  /**
   * Timeline of 墨点 per model per bucket, straight from the local store.
   * @param {number} days - day span; 1 switches to hourly buckets.
   * @returns {Promise<object>} timeline shaped for the chart.
   */
  async function fetchSeries(span) {
    const window = await windowOfSpan(span)
    const hourly = window.granularity === 'hour'
    const { labels, hours, dayLabels, dayStarts, series } = await logStore.timeline({
      fromMs: window.fromMs,
      toMs: window.toMs,
      granularity: window.granularity,
    })
    return {
      dates: labels,
      hours,
      dayLabels,
      dayStarts,
      fromMs: window.fromMs,
      toMs: window.toMs,
      spanLabel: window.label,
      series,
      hourly,
      total: series.reduce((sum, row) => sum + row.values.reduce((x, y) => x + y, 0), 0),
      restCredits: 0,
      restCount: 0,
      sampleCount: await logStore.size,
      truncated: false,
      at: Date.now(),
    }
  }

  /**
   * One page of the 用量明细 table, filtered and paginated locally.
   * @param {{page?: number, pageSize?: number, model?: string, status?: string, days?: number}} [query] - filters.
   * @returns {Promise<object>} one page plus the model options.
   */
  async function fetchLogs(query = {}) {
    const window = await windowOfSpan(query.span ?? query.days)
    const page = Math.max(1, Math.round(Number(query.page) || 1))
    const pageSize = Math.max(1, Math.min(100, Math.round(Number(query.pageSize) || 20)))
    const result = await logStore.query({
      fromMs: window.fromMs,
      toMs: window.toMs,
      model: typeof query.model === 'string' && query.model.trim() !== '' ? query.model.trim() : undefined,
      status: typeof query.status === 'string' && query.status.trim() !== '' ? query.status.trim() : undefined,
      page,
      pageSize,
    })
    return { ...result, spanLabel: window.label, startDate: window.startDate, endDate: window.endDate }
  }

  /**
   * Per-model aggregates for 模型用量分布, computed locally.
   * @param {number} days - day span.
   * @returns {Promise<object>} aggregates.
   */
  async function fetchModelStats(span) {
    const window = await windowOfSpan(span)
    const models = await logStore.byModel({ fromMs: window.fromMs, toMs: window.toMs })
    return {
      models,
      spanLabel: window.label,
      startDate: window.startDate,
      endDate: window.endDate,
      sampleCount: models.reduce((sum, row) => sum + row.recordedCount, 0),
      truncated: false,
      at: Date.now(),
    }
  }

  /**
   * Per-minute tokens / requests over the recent past, with the account's limits.
   *
   * The limits come from the last balance sync; the buckets come from the local
   * store, so this view works offline like every other dashboard read.
   * @param {{minutes?: number, bucketMinutes?: number}} [options] - window shape.
   * @returns {Promise<{buckets: Array<{at: number, tokens: number, requests: number}>, tpmLimit: number|null, rpmLimit: number|null, bucketMs: number}>} rates.
   */
  /**
   * Rate series for the dashboard's big span, or for a recent N-minute window.
   *
   * When `span` is given (24h/48h/7d/14d/30d/all) the series follows that span
   * at a coarser resolution: 24h → 15 minutes, 48h → 30 minutes, anything longer
   * → one point per calendar day. Each point is the busiest minute inside its
   * bucket (never an average), so peaks stay comparable with the per-minute
   * limit lines.
   * @param {{span?: string, minutes?: number|string, bucketMinutes?: number|string}} options - span or recent window.
   * @returns {Promise<object>} buckets plus the resolution actually used.
   */
  async function fetchRates(options = {}) {
    const span = typeof options.span === 'string' && options.span.trim() !== '' ? options.span.trim() : null

    let window
    let groupMinutes = 0
    let bucketMinutes
    if (span !== null) {
      window = await windowOfSpan(span)
      const text = span.toLowerCase()
      groupMinutes = text === '24h' ? 15 : text === '48h' ? 30 : 0
      bucketMinutes = groupMinutes > 0 ? groupMinutes : 1440
      if (groupMinutes > 0) {
        // Align the left edge to the resolution so bars sit on clock boundaries.
        const bucketMs = groupMinutes * 60_000
        window = { ...window, fromMs: Math.floor(window.fromMs / bucketMs) * bucketMs }
      } else {
        // Day resolution: start at local midnight so one bucket = one calendar day.
        const day = new Date(window.fromMs)
        day.setHours(0, 0, 0, 0)
        window = { ...window, fromMs: day.getTime() }
      }
    } else {
      const minutes = Math.max(5, Math.min(1440, Math.round(Number(options.minutes) || 60)))
      const toMs = Date.now()
      groupMinutes = Math.max(1, Math.min(60, Math.round(Number(options.bucketMinutes) || Math.ceil(minutes / 60))))
      bucketMinutes = groupMinutes
      window = { fromMs: toMs - minutes * 60_000, toMs }
    }

    // Always sample per minute: a rate limit is enforced on a clock minute, so a
    // wider bucket must report the busiest minute inside it, never the average
    // — averaging would hide the very moment a limit was nearly hit.
    const minuteBuckets = await logStore.rates({ fromMs: window.fromMs, toMs: window.toMs, bucketMs: 60_000 })

    const combine = (slice) => ({
      at: slice[0].at,
      tokens: Math.max(...slice.map((bucket) => bucket.tokens)),
      fresh: Math.max(...slice.map((bucket) => bucket.fresh)),
      weighted: Math.max(...slice.map((bucket) => bucket.weighted ?? 0)),
      requests: Math.max(...slice.map((bucket) => bucket.requests)),
    })

    const buckets = []
    if (groupMinutes > 0) {
      for (let index = 0; index < minuteBuckets.length; index += groupMinutes) {
        const slice = minuteBuckets.slice(index, index + groupMinutes)
        if (slice.length > 0) buckets.push(combine(slice))
      }
    } else {
      // One point per local calendar day (the busiest minute of that day).
      let key = null
      let slice = []
      for (const bucket of minuteBuckets) {
        const day = dayKeyOf(bucket.at)
        if (day !== key && slice.length > 0) {
          buckets.push(combine(slice))
          slice = []
        }
        key = day
        slice.push(bucket)
      }
      if (slice.length > 0) {
        // Anchor the point at local midnight so labels format as that day.
        const at = new Date(slice[0].at)
        at.setHours(0, 0, 0, 0)
        const combined = combine(slice)
        combined.at = at.getTime()
        buckets.push(combined)
      }
    }

    return {
      buckets,
      bucketMs: bucketMinutes * 60_000,
      bucketMinutes,
      bucketDays: bucketMinutes >= 1440,
      tpmLimit: state.balance?.tpmLimit ?? null,
      rpmLimit: state.balance?.rpmLimit ?? null,
      windowMinutes: Math.round((window.toMs - window.fromMs) / 60_000),
      span,
      at: Date.now(),
    }
  }

  /**
   * One request's detail.
   *
   * The list endpoint carries no TTFT and no supplier; only `usage/logs/{id}`
   * does. So the local row is returned immediately and the platform answer is
   * merged on top when it is reachable — the drawer still opens offline, it just
   * lacks those two fields.
   * @param {string} id - request id.
   * @returns {Promise<{row: object|null, extra: object|null, remote: boolean}>} detail.
   */
  async function fetchRequestDetail(id) {
    const wanted = typeof id === 'string' ? id.trim() : ''
    if (wanted === '') throw new InkstoneError('http', '缺少 request_id')
    await logStore.ensure()

    const local = (await logStore.query({ page: 1, pageSize: 1, id: wanted })).rows[0]
      ?? null

    let extra = null
    let remote = false
    try {
      const token = browserMode ? 'browser' : await tokenOf()
      if (browserMode || token !== undefined) {
        const data = await apiGet(token, `/api/tokenplan/v1/usage/logs/${encodeURIComponent(wanted)}`)
        const source = data !== null && typeof data === 'object' ? data : {}
        extra = {
          ttftSeconds: pickNum(source.ttft_seconds),
          suppliers: Array.isArray(source.supplier_chain)
            ? source.supplier_chain.filter((item) => typeof item === 'string' && item !== '')
            : [],
          errorMessage: pickText(source.error_message),
          apiKeyMasked: pickText(source.api_key),
          totalTokens: pickNum(source.total_tokens),
          deductedCredits: pickNum(source.deducted_credits),
          durationMs: pickNum(source.duration_ms),
          isStream: source.is_stream === true,
          createdAt: timeOf(source.created_at),
        }
        remote = true
      }
    } catch {
      // Offline, expired token, or a request the platform no longer keeps.
      remote = false
    }
    return { row: local, extra, remote }
  }

  /**
   * Store coverage, so the dashboard can say how much history is local.
   * @returns {Promise<{rows: number, file: string}>} store facts.
   */
  async function storeInfo() {
    await logStore.load()
    return { rows: logStore.size, file: logStore.file }
  }

  // ── synchronisation ───────────────────────────────────────────────────────

  async function syncBalance(token, report) {
    const data = await apiGet(token, '/api/tokenplan/v1/credits/balance')
    const source = data !== null && typeof data === 'object' ? data : {}
    const windows = {}
    const rawWindows = source.usage_windows !== null && typeof source.usage_windows === 'object' ? source.usage_windows : {}
    for (const key of WINDOW_KEYS) {
      const row = windowOf(rawWindows[key], key)
      if (row !== null) windows[key] = row
    }
    state.balance = {
      at: Date.now(),
      // `available_credits` is what the console shows as 我的墨点. Never fall
      // back to summing packages: a stale package list would become a silently
      // wrong balance.
      remainingCredits: pickNum(source.available_credits, source.remaining_credits, source.balance),
      calculatedAt: timeOf(source.calculated_at),
      activePackageCount: pickNum(source.active_package_count),
      rpmLimit: pickNum(source.rpm_limit),
      tpmLimit: pickNum(source.tpm_limit),
      decisionRpmLimit: pickNum(source.decision_rpm_limit),
      accessStatus: pickNum(source.access_status),
      keys: keysOf(source),
    }
    state.windows = windows
    const anchor = state.windows['7d'] ?? state.windows['5h']
    state.history.push({
      t: Date.now(),
      remaining: state.balance.remainingCredits,
      used5h: state.windows['5h']?.used ?? null,
      used7d: anchor?.used ?? null,
    })
    if (state.history.length > MAX_HISTORY) state.history.splice(0, state.history.length - MAX_HISTORY)
    report.balance = 'ok'
  }

  async function syncPackages(token, report) {
    const data = await apiGet(token, '/api/tokenplan/v1/credits/packages', {
      status: 'all',
      page: 1,
      page_size: 50,
    })
    const rows = listOf(data).map((raw) => {
      const source = raw !== null && typeof raw === 'object' ? raw : {}
      return {
        id: pickText(source.pkg_id, source.id, source.code),
        // `remark` is the business label the console shows; the type name is
        // the same "平台发放" for every package.
        name: pickText(source.remark, source.income_expense_type_name, source.name, source.title),
        remainingCredits: pickNum(source.remaining_credits),
        totalCredits: pickNum(source.total_credits),
        status: pickText(source.status),
        cycleType: pickText(source.cycle_type),
        cycleStart: timeOf(source.current_cycle?.start_at, source.effective_at),
        cycleEnd: timeOf(source.current_cycle?.end_at, source.expire_at),
        issuedAt: timeOf(source.issued_at),
      }
    })
    if (rows.length > 0) state.packages = rows
    report.packages = 'ok'
  }

  async function syncSummary(token, startDate, endDate, report, slot) {
    const data = await apiGet(token, '/api/tokenplan/v1/usage/summary', { start_date: startDate, end_date: endDate })
    const summary = summaryOf(data, startDate, endDate)
    if (slot === 'today') {
      state.today = summary
      if (summary.consumedCredits !== null || summary.totalTokens !== null) {
        state.days[startDate] = {
          date: startDate,
          consumedCredits: summary.consumedCredits,
          totalTokens: summary.totalTokens,
          requestCount: summary.requestCount,
          observedAt: Date.now(),
          source: 'poll',
        }
      }
    } else {
      state.range = summary
      const seen = new Set()
      for (const row of summary.daily) {
        seen.add(row.date)
        state.days[row.date] = {
          date: row.date,
          consumedCredits: row.consumedCredits,
          totalTokens: row.totalTokens,
          requestCount: row.requestCount,
          observedAt: Date.now(),
          source: 'remote',
        }
      }
      // Days inside the window the platform left out had no usage at all;
      // an older observation there would inflate the chart.
      for (let day = summary.startDate; day <= summary.endDate; day = shiftDay(day, 1)) {
        if (seen.has(day)) continue
        state.days[day] = {
          date: day,
          consumedCredits: 0,
          totalTokens: 0,
          requestCount: 0,
          observedAt: Date.now(),
          source: 'remote',
        }
      }
      // Day totals are kept indefinitely too: they are ~100 B per day, and the
      // local request store is the authoritative long-term record either way.
    }
    report[slot] = 'ok'
  }

  /**
   * Pull request rows into the local store, stopping once it catches up.
   *
   * The first run walks the whole window (an 18-page account takes ~3s); later
   * runs stop after the first page that contributes nothing new, so a five
   * minute cron costs one request.
   * @param {string} token - uaa-token.
   * @param {{fromDate: string, toDate: string, maxPages?: number}} request - window.
   * @param {object} report - per-endpoint outcome accumulator.
   */
  async function syncLogs(token, request, report) {
    const pageSize = 100
    // Keep walking backwards while the local store lacks older rows: the window
    // starts one day before the oldest stored row, or a year back on first run.
    // Omitting `start_date` entirely is NOT equivalent — the platform then
    // answers with only its most recent slice (267 rows instead of 1702 here).
    const coverage = await logStore.info()
    const floor = coverage.oldestAt === null
      ? dayKeyOf(Date.now() - 365 * 24 * 3600 * 1000)
      : dayKeyOf(coverage.oldestAt - 24 * 3600 * 1000)
    // A first run walks everything the platform still serves; later runs stop at
    // the first fully-known page, so the cap only guards a pathological account.
    const maxPages = Math.max(1, Math.min(200, Math.round(Number(request.maxPages ?? 100))))
    // "Already known" spans the whole store: a page is caught up when every row
    // on it exists locally, regardless of which day it belongs to.
    const known = await logStore.idsSince(0)
    let added = 0
    let fetched = 0
    let pages = 0
    let truncated = false
    const batch = []

    for (let page = 1; page <= maxPages; page += 1) {
      let rows = []
      try {
        rows = listOf(await apiGet(token, '/api/tokenplan/v1/usage/logs', {
          page,
          page_size: pageSize,
          start_date: floor,
          end_date: request.toDate,
          sort_field: 'created_at',
          sort_order: 'desc',
        })).map(logOf)
      } catch (error) {
        if (page === 1) throw error
        // A later page failing leaves a gap the next run will refill.
        truncated = true
        break
      }
      pages += 1
      if (rows.length === 0) break
      fetched += rows.length
      batch.push(...rows)
      // Every row on this page is already known: we have caught up.
      const fresh = rows.filter((row) => row.id === null || !known.has(row.id)).length
      if (fresh === 0) break
      if (rows.length < pageSize) break
      if (page === maxPages) truncated = true
    }

    // No retention cut-off: this store is the long-term record, and the platform
    // forgets request rows after a few days.
    const merged = await logStore.merge(batch)
    added = merged.added
    state.storeRows = logStore.size
    state.logs = await logStore.recent(MAX_LOGS)
    report.logs = 'ok'
    report.logPages = pages
    report.logsAdded = added
    report.logsFetched = fetched
    if (truncated) report.logsTruncated = true
  }

  /**
   * One synchronisation. Concurrent callers share the running attempt.
   * @param {{full?: boolean}} [options] - `full` also refreshes summary and logs.
   */
  function synchronize(options = {}) {
    if (inFlight !== null) return inFlight
    inFlight = (async () => {
      const started = Date.now()
      const report = {}
      const token = browserMode ? 'browser' : await tokenOf()
      state.credential = typeof describeCredential === 'function'
        ? await describeCredential()
        : { configured: token !== undefined }
      if (!browserMode && token === undefined) {
        state.lastSync = { at: started, ms: 0, ok: false, kind: 'no-credential', message: '未配置墨点 token', report }
        state.syncHistory.push({ at: started, ms: 0, ok: false, full: options.full === true, kind: 'no-credential', message: '未配置墨点 token', report })
        if (state.syncHistory.length > MAX_SYNC_HISTORY) {
          state.syncHistory.splice(0, state.syncHistory.length - MAX_SYNC_HISTORY)
        }
        await save()
        return state
      }
      const today = dayKey()
      let failure = null
      try {
        await syncBalance(token, report)
      } catch (error) {
        failure = error
        report.balance = error instanceof InkstoneError ? error.kind : 'error'
        if (error instanceof InkstoneError && error.kind === 'auth') {
          state.credential = { ...state.credential, configured: true, expired: true }
          state.lastSync = { at: started, ms: Date.now() - started, ok: false, kind: 'auth', message: error.message, report }
          state.syncHistory.push({ at: started, ms: state.lastSync.ms, ok: false, full: options.full === true, kind: 'auth', message: error.message, report })
          if (state.syncHistory.length > MAX_SYNC_HISTORY) {
            state.syncHistory.splice(0, state.syncHistory.length - MAX_SYNC_HISTORY)
          }
          say(`auth failed: ${error.message}`)
          await save()
          return state
        }
      }
      try {
        await syncPackages(token, report)
      } catch (error) {
        report.packages = error instanceof InkstoneError ? error.kind : 'error'
        failure ??= error
      }
      if (options.full === true) {
        for (const [slot, start] of [['today', today], ['range', shiftDay(today, -(config.historyDays - 1))]]) {
          try {
            await syncSummary(token, start, today, report, slot)
          } catch (error) {
            report[slot] = error instanceof InkstoneError ? error.kind : 'error'
            failure ??= error
          }
        }
        try {
          // The store keeps everything the platform still has; the dashboard's
          // day span only selects a view over it.
          await syncLogs(token, { toDate: today }, report)
        } catch (error) {
          report.logs = error instanceof InkstoneError ? error.kind : 'error'
          failure ??= error
        }
      }
      const ok = failure === null
      state.lastSync = {
        at: started,
        ms: Date.now() - started,
        ok,
        ...(ok
          ? {}
          : {
            kind: failure instanceof InkstoneError ? failure.kind : 'error',
            message: failure instanceof Error ? failure.message : String(failure),
          }),
        report,
      }
      if (ok) state.credential = { ...state.credential, expired: false }
      state.syncHistory.push({
        at: started,
        ms: state.lastSync.ms,
        ok,
        full: options.full === true,
        ...(options.trigger === undefined ? {} : { trigger: options.trigger }),
        ...(ok ? {} : { kind: state.lastSync.kind, message: state.lastSync.message }),
        report,
      })
      if (state.syncHistory.length > MAX_SYNC_HISTORY) {
        state.syncHistory.splice(0, state.syncHistory.length - MAX_SYNC_HISTORY)
      }
      say(ok ? `sync ok in ${Date.now() - started}ms` : `sync failed: ${state.lastSync.message}`)
      await save()
      return state
    })().finally(() => {
      inFlight = null
    })
    return inFlight
  }

  return {
    config,
    get state() {
      return state
    },
    get ready() {
      return ready
    },
    load,
    reloadIfChanged,
    save,
    autoDepth,
    staleness,
    staleAfter,
    claimSync,
    synchronize,
    fetchSeries,
    fetchLogs,
    fetchModelStats,
    fetchRates,
    fetchRequestDetail,
    storeInfo,
    stateFile,
  }
}
