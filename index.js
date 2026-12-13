/**
 * Host half of dsh-inkstone-usage（端砚墨点用量）.
 *
 * One job: keep a local, durable mirror of 书生·端砚（Intern InkStone）墨点用量
 * that the browser can read cheaply and that stays correct even when the same
 * account is used from other machines.
 *
 * Why a mirror instead of reading the local DSH usage ledger:
 *
 *   - 墨点 is charged server-side against the account, not per installation.
 *     A session log in this DSH knows only what this DSH did, so it cannot
 *     answer "how much of my 5h / 7d window is left".
 *   - The platform's own numbers are the authority. This plugin therefore
 *     polls the platform on a timer, merges every answer into one local state
 *     file, and serves that file to the UI. The merge is the product.
 *
 * Data sources (same origin as the web console, Bearer uaa-token):
 *
 *   GET /api/tokenplan/v1/credits/balance             余额 + 5h/7d 窗口
 *   GET /api/tokenplan/v1/credits/packages            墨点包
 *   GET /api/tokenplan/v1/usage/summary?start_date&end_date   用量汇总
 *   GET /api/tokenplan/v1/usage/logs?...              最近请求明细
 *
 * These are the console's internal endpoints. They are not a documented public
 * API: shapes may change, and every read here is written to degrade instead of
 * throwing, so a changed field surfaces as "unknown" in the UI rather than a
 * broken plugin.
 *
 * The token is never written into configuration. It is read from the DSH
 * credential store (an environment-variable-shaped reference) on every request,
 * so rotating it takes effect on the next poll without a restart.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Route prefix owned by this plugin. Registered as one HTTP prefix route. */
const ROUTE_PREFIX = '/dsh-inkstone-usage'

/** Console origin that serves both the web UI and the token-plan API. */
const DEFAULT_BASE_URL = 'https://discovery.intern-ai.org.cn'

/** Credential reference (environment-variable shaped) holding the uaa-token. */
const DEFAULT_TOKEN_REF = 'INKSTONE_UAA_TOKEN'

/**
 * Local state schema version. Bump it when the fold semantics change; a state
 * file written by another version is discarded instead of misread.
 */
const STATE_VERSION = 1

/** Milliseconds the platform HTTP calls may take before we give up. */
const DEFAULT_TIMEOUT_MS = 12000

/** Upper bound on remembered balance observations (sparkline history). */
const MAX_HISTORY = 720

/** Upper bound on remembered request-log rows. */
const MAX_LOGS = 60

/** Days of history requested in the one range summary (fills the day chart). */
const DEFAULT_HISTORY_DAYS = 14

/** Window keys the platform reports usage for. */
const WINDOW_KEYS = ['5h', '7d']

/**
 * Normalize the loader row's config, filling every default and clamping every
 * number into a sane range.
 * @param {unknown} raw - the row config as written in the patch.
 * @returns {{baseUrl: string, tokenRef: string, refreshMs: number, summaryRefreshMs: number, historyDays: number, dataDir: string, timeoutMs: number, enabled: boolean}} resolved config.
 */
function resolveConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const text = (value) => (typeof value === 'string' ? value.trim() : '')
  const positive = (value, fallback, min, max) => {
    const number = Number(value)
    if (!Number.isFinite(number)) return fallback
    return Math.min(max, Math.max(min, Math.round(number)))
  }

  const baseRaw = text(source.baseUrl) || DEFAULT_BASE_URL
  const baseUrl = baseRaw.replace(/\/+$/, '')
  const dataDirRaw = text(source.dataDir)
  const dshHome = text(process.env.DSH_HOME) || join(homedir(), '.dsh')

  return {
    baseUrl: /^https?:\/\//i.test(baseUrl) ? baseUrl : DEFAULT_BASE_URL,
    tokenRef: text(source.tokenRef) || DEFAULT_TOKEN_REF,
    refreshMs: positive(source.refreshMs, 60000, 10000, 3600000),
    summaryRefreshMs: positive(source.summaryRefreshMs, 300000, 60000, 86400000),
    historyDays: positive(source.historyDays, DEFAULT_HISTORY_DAYS, 7, 31),
    dataDir: dataDirRaw === '' ? join(dshHome, 'inkstone-usage') : dataDirRaw,
    timeoutMs: positive(source.timeoutMs, DEFAULT_TIMEOUT_MS, 1000, 120000),
    enabled: source.enabled !== false,
  }
}

/**
 * A failure with a machine-readable kind, so the UI can say "token 过期"
 * instead of "请求失败".
 */
class InkstoneError extends Error {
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

/**
 * Local calendar date as `YYYY-MM-DD` (the platform's date parameter format).
 * @param {Date} [date] - instant to format; defaults to now.
 * @returns {string} the date key.
 */
function dayKey(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * Shift a day key by whole days.
 * @param {string} key - `YYYY-MM-DD`.
 * @param {number} delta - days to add (negative goes back).
 * @returns {string} the shifted day key.
 */
function shiftDay(key, delta) {
  const [year, month, day] = key.split('-').map(Number)
  const date = new Date(year, month - 1, day)
  date.setDate(date.getDate() + delta)
  return dayKey(date)
}

/**
 * Parse an epoch or ISO timestamp into epoch milliseconds.
 * @param {unknown} value - epoch seconds, epoch milliseconds, or an ISO string.
 * @returns {number|null} epoch milliseconds, or null when unreadable.
 */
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

/** Numbers arrive as numbers, numeric strings, or null. @returns {number|null} finite number or null. */
function num(value) {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** First defined finite number among the candidates. @returns {number|null} the value. */
function pickNum(...candidates) {
  for (const candidate of candidates) {
    const value = num(candidate)
    if (value !== null) return value
  }
  return null
}

/** First non-empty string among the candidates. @returns {string|null} the value. */
function pickText(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return null
}

/** The list inside a payload that may be an array or wrapped in items/list/rows/records. */
function listOf(payload) {
  if (Array.isArray(payload)) return payload
  if (payload !== null && typeof payload === 'object') {
    for (const field of ['items', 'list', 'rows', 'records', 'packages', 'logs', 'data']) {
      if (Array.isArray(payload[field])) return payload[field]
    }
  }
  return []
}

/** Keys of a payload, for the debug panel that reveals a server-side shape change. */
function keysOf(payload) {
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload)
    ? Object.keys(payload).slice(0, 40)
    : []
}

/** Empty state file body. */
function emptyState() {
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
    history: [],
    lastSync: null,
    debug: {},
  }
}

/**
 * Host half factory.
 * @param {import('@deepseek-ai/dsh').Context} ctx - plugin context.
 * @param {unknown} rawConfig - loader row config.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const stateFile = join(config.dataDir, 'state.json')

  /** @type {ReturnType<typeof emptyState>} */
  let state = emptyState()
  /** Resolved once at activation so the UI can render before the first poll. */
  let ready = false
  /** Current in-flight synchronisation; concurrent callers join it. */
  let inFlight = null
  /** Timers installed by this plugin. */
  const timers = []

  // ── persistence ───────────────────────────────────────────────────────────

  /** Load the previous state file, discarding anything with another schema. */
  async function loadState() {
    try {
      const text = await readFile(stateFile, 'utf8')
      const parsed = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object' && parsed.version === STATE_VERSION) {
        state = { ...emptyState(), ...parsed }
      }
    } catch {
      // Missing or unreadable file: start from empty state, the first sync fills it.
    }
    ready = true
  }

  /** Write the state file atomically (tmp + rename) so a crash cannot truncate it. */
  async function saveState() {
    state.updatedAt = Date.now()
    await mkdir(config.dataDir, { recursive: true })
    const tmp = `${stateFile}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(state), 'utf8')
    await rename(tmp, stateFile)
  }

  // ── credentials ───────────────────────────────────────────────────────────

  /**
   * Resolve the uaa-token through the DSH credential store.
   * Resolution happens per request, so a rotated token applies immediately.
   * @returns {Promise<string|undefined>} the token, or undefined while unset.
   */
  async function tokenOf() {
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      try {
        const resolved = await credentials.resolve(config.tokenRef)
        if (resolved !== undefined && typeof resolved.value === 'string' && resolved.value !== '') {
          return resolved.value
        }
      } catch {
        // Fall through to the environment: a missing store is not a hard error.
      }
    }
    const ambient = process.env[config.tokenRef]
    return typeof ambient === 'string' && ambient !== '' ? ambient : undefined
  }

  /**
   * Describe the configured credential without exposing it.
   * @returns {Promise<{configured: boolean, source?: string, masked?: string, writable?: boolean}>} description.
   */
  async function credentialInfo() {
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      try {
        const info = await credentials.describe(config.tokenRef)
        // `info.masked` carries a real prefix/suffix slice of the token; it is
        // deliberately NOT copied into this state, which is written to disk and
        // served to the browser.
        return {
          configured: info.configured === true,
          ...(info.source === undefined ? {} : { source: info.source }),
          writable: info.writable === true,
        }
      } catch {
        // Fall through to the environment probe below.
      }
    }
    const ambient = await tokenOf()
    return { configured: ambient !== undefined, source: ambient === undefined ? undefined : 'environment', writable: false }
  }

  // ── platform calls ────────────────────────────────────────────────────────

  /**
   * One authenticated GET against the token-plan API, unwrapped to `data`.
   * @param {string} token - uaa-token.
   * @param {string} path - path below the console origin.
   * @param {Record<string, string|number|undefined>} [params] - query parameters; undefined entries are dropped.
   * @returns {Promise<unknown>} the payload's `data`.
   */
  async function apiGet(token, path, params = {}) {
    const url = new URL(config.baseUrl + path)
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value))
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
        throw new InkstoneError('auth', '登录态已失效，请更新墨点 token', response.status)
      }
      throw new InkstoneError('http', `接口返回了非 JSON 内容（HTTP ${response.status}）：${path}`, response.status)
    }

    // The gateway answers with two envelopes depending on how far a request got:
    //   {code, msg}                              — unauthenticated / route errors
    //   {traceId, msgCode, msg, data, success}   — token rejected (A0202)
    // A successful call answers {code: 0, msg: 'success', trace_id, data}.
    if (payload !== null && typeof payload === 'object') {
      const msgCode = pickText(payload.msgCode)
      if (msgCode === 'A0202' || payload.code === -10002) {
        throw new InkstoneError('auth', '登录态已失效，请更新墨点 token', response.status)
      }
      if (payload.success === false) {
        throw new InkstoneError('envelope', pickText(payload.msg) ?? '接口返回失败', response.status)
      }
      if (typeof payload.code === 'number' && payload.code !== 0) {
        // 9999 is the console's own "silently do nothing" code: treat it as empty data.
        if (payload.code === 9999) return null
        throw new InkstoneError('envelope', pickText(payload.msg) ?? `接口错误码 ${payload.code}`, response.status)
      }
    }
    if (response.status === 401 || response.status === 403) {
      throw new InkstoneError('auth', '登录态已失效，请更新墨点 token', response.status)
    }
    return payload !== null && typeof payload === 'object' && 'data' in payload ? payload.data : payload
  }

  /** One normalised 5h/7d window row, or null when the platform omits it. */
  function windowOf(raw, key) {
    if (raw === null || typeof raw !== 'object') return null
    const limit = pickNum(raw.limit_credits, raw.limit)
    const used = pickNum(raw.used_credits, raw.used)
    const remaining = pickNum(raw.remaining_credits, raw.remaining)
    const ratio = pickNum(raw.remaining_ratio)
    const nextRecoverAt = pickNum(raw.next_recover_at, raw.next_recover_time)
    if (limit === null && used === null && remaining === null) return null
    return {
      key,
      enabled: raw.enabled !== false,
      limit,
      used,
      remaining,
      ratio,
      nextRecoverAt: nextRecoverAt === null ? null : nextRecoverAt > 1e12 ? nextRecoverAt : nextRecoverAt * 1000,
    }
  }

  /** Normalised summary block from `usage/summary.data`. */
  function summaryOf(raw, startDate, endDate) {
    const source = raw !== null && typeof raw === 'object' ? raw : {}
    // The platform nests the totals one level down and returns the per-day
    // series beside them:
    //   { sso_uid, model, start_date, end_date, data_updated_at,
    //     summary: {...}, daily_usage: [...] }
    const totals = source.summary !== null && typeof source.summary === 'object' ? source.summary : source
    const daily = Array.isArray(source.daily_usage) ? source.daily_usage : []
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
    // `created_at` arrives as an ISO string ("2026-12-13T12:29:20+08:00");
    // older shapes may use epoch seconds or milliseconds.
    const createdRaw = source.created_at ?? source.createdAt
    let createdAt = null
    if (typeof createdRaw === 'string' && createdRaw !== '') {
      const parsed = Date.parse(createdRaw)
      createdAt = Number.isFinite(parsed) ? parsed : null
    } else {
      const epoch = num(createdRaw)
      if (epoch !== null) createdAt = epoch > 1e12 ? epoch : epoch * 1000
    }
    return {
      id: pickText(source.request_id, source.id, source.log_id),
      createdAt,
      model: pickText(source.model, source.model_name),
      consumedCredits: pickNum(source.deducted_credits, source.consumed_credits, source.credits, source.quota),
      totalTokens: pickNum(source.total_tokens),
      status: pickText(source.status),
      stream: source.stream === true || source.is_stream === true,
      durationMs: pickNum(source.duration_ms),
    }
  }

  // ── synchronisation ───────────────────────────────────────────────────────

  /**
   * Merge one platform answer into the local state.
   * Every branch is independent: a failing endpoint must not erase the numbers a
   * previous poll already established.
   * @param {object} report - per-endpoint outcome accumulator.
   */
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
      // `available_credits` is a numeric string and is what the console shows
      // as 我的墨点. Never fall back to summing packages: a stale package list
      // would silently become a wrong balance.
      remainingCredits: pickNum(source.available_credits, source.remaining_credits, source.balance),
      calculatedAt: (() => {
        const raw = source.calculated_at
        if (typeof raw === 'string' && raw !== '') {
          const parsed = Date.parse(raw)
          return Number.isFinite(parsed) ? parsed : null
        }
        return pickNum(raw)
      })(),
      totalCredits: pickNum(source.total_credits),
      activePackageCount: pickNum(source.active_package_count),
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
        name: pickText(source.remark, source.income_expense_type_name, source.name, source.title),
        remainingCredits: pickNum(source.remaining_credits),
        totalCredits: pickNum(source.total_credits),
        status: pickText(source.status),
        cycleType: pickText(source.cycle_type),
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
      // Keep a locally observed day series: the platform is authoritative for a
      // closed day, but between polls the newest observation is the best we have.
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
      // `daily_usage` is the platform's own per-day series for this window, so
      // one request keeps the whole chart in sync with the account.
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
      // Days inside the window that the platform left out had no usage at all;
      // leaving an older observation there would inflate the chart.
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
      const oldest = shiftDay(dayKey(), -Math.max(config.historyDays, 7) - 1)
      for (const date of Object.keys(state.days)) {
        if (date < oldest) delete state.days[date]
      }
    }
    report[slot] = 'ok'
  }

  async function syncLogs(token, startDate, endDate, report) {
    const data = await apiGet(token, '/api/tokenplan/v1/usage/logs', {
      start_date: startDate,
      end_date: endDate,
      sort_field: 'created_at',
      sort_order: 'desc',
      page: 1,
      page_size: 20,
    })
    const raw = listOf(data)
    const rows = raw.map(logOf).filter((row) => row.id !== null || row.createdAt !== null)
    // The first page IS the newest N requests, so it replaces the list: keeping
    // old rows around would let a stale entry survive a shape change forever.
    if (rows.length > 0) {
      state.logs = rows
        .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
        .slice(0, MAX_LOGS)
      state.logsTotal = pickNum(data?.total) ?? null
    }
    report.logs = 'ok'
  }

  /**
   * Pull the last few closed days once, so the local series is complete on a
   * fresh install rather than starting at today.
   */
  /**
   * One full synchronisation. Concurrent callers share the running attempt.
   * @param {{full?: boolean}} [options] - `full` also refreshes summary and request logs.
   * @returns {Promise<object>} the state after merging.
   */
  function synchronize(options = {}) {
    if (inFlight !== null) return inFlight
    inFlight = (async () => {
      const started = Date.now()
      const report = {}
      const token = await tokenOf()
      state.credential = await credentialInfo()
      if (token === undefined) {
        state.lastSync = { at: started, ms: 0, ok: false, kind: 'no-credential', message: '未配置墨点 token', report }
        await saveState()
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
          // An expired session fails every endpoint; do not burn the rest.
          state.credential = { ...state.credential, configured: true, expired: true }
          state.lastSync = { at: started, ms: Date.now() - started, ok: false, kind: 'auth', message: error.message, report }
          await saveState()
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
        try {
          await syncSummary(token, today, today, report, 'today')
        } catch (error) {
          report.today = error instanceof InkstoneError ? error.kind : 'error'
          failure ??= error
        }
        try {
          await syncSummary(token, shiftDay(today, -(config.historyDays - 1)), today, report, 'range')
        } catch (error) {
          report.range = error instanceof InkstoneError ? error.kind : 'error'
          failure ??= error
        }
        try {
          await syncLogs(token, shiftDay(today, -1), today, report)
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
        ...(ok ? {} : { kind: failure instanceof InkstoneError ? failure.kind : 'error', message: failure instanceof Error ? failure.message : String(failure) }),
        report,
      }
      if (ok) state.credential = { ...state.credential, expired: false }
      await saveState()
      return state
    })().finally(() => {
      inFlight = null
    })
    return inFlight
  }

  // ── HTTP routes ───────────────────────────────────────────────────────────

  /** Send one JSON response. */
  function sendJson(res, status, body) {
    const text = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(text)
  }

  /**
   * Apply the browser-trust fence; true when the request was already answered.
   * @returns {boolean} whether the request was rejected.
   */
  function rejected(req, res) {
    const connection = ctx.get('connection')
    if (connection === undefined) {
      sendJson(res, 403, { ok: false, error: 'no-trust-service' })
      return true
    }
    const rejection = connection.requestRejection({ headers: req.headers })
    if (rejection === undefined) return false
    sendJson(res, rejection, { ok: false, error: 'untrusted' })
    return true
  }

  /** Read a JSON request body with a small size ceiling. */
  async function readJson(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 65536) throw new InkstoneError('http', '请求体过大')
      chunks.push(chunk)
    }
    if (size === 0) return {}
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      return parsed !== null && typeof parsed === 'object' ? parsed : {}
    } catch {
      throw new InkstoneError('http', '请求体不是合法 JSON')
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (req, res) => {
      if (rejected(req, res)) return
      const url = new URL(req.url ?? '/', 'http://dsh.invalid')
      const action = url.pathname.slice(ROUTE_PREFIX.length).replace(/^\//, '')

      try {
        if (action === 'state' && (req.method === 'GET' || req.method === 'HEAD')) {
          sendJson(res, 200, {
            ok: true,
            ready,
            config: {
              baseUrl: config.baseUrl,
              refreshMs: config.refreshMs,
              summaryRefreshMs: config.summaryRefreshMs,
              historyDays: config.historyDays,
              enabled: config.enabled,
              tokenRef: config.tokenRef,
            },
            state,
          })
          return
        }
        if (action === 'sync' && req.method === 'POST') {
          const next = await synchronize({ full: true })
          sendJson(res, 200, { ok: true, state: next })
          return
        }
        if (action === 'credential') {
          const credentials = ctx.get('credentials')
          if (req.method === 'GET' || req.method === 'HEAD') {
            sendJson(res, 200, { ok: true, credential: await credentialInfo() })
            return
          }
          if (credentials === undefined) {
            sendJson(res, 501, { ok: false, error: 'no-credential-service', message: '当前部署没有凭据服务，请改用环境变量 ' + config.tokenRef })
            return
          }
          if (req.method === 'PUT') {
            const body = await readJson(req)
            const token = typeof body.token === 'string' ? body.token.trim() : ''
            if (token === '') {
              sendJson(res, 400, { ok: false, error: 'empty-token', message: 'token 不能为空' })
              return
            }
            await credentials.set(config.tokenRef, token)
            const next = await synchronize({ full: true })
            sendJson(res, 200, { ok: true, credential: await credentialInfo(), state: next })
            return
          }
          if (req.method === 'DELETE') {
            await credentials.unset(config.tokenRef)
            state.credential = await credentialInfo()
            await saveState()
            sendJson(res, 200, { ok: true, credential: state.credential })
            return
          }
        }
        sendJson(res, 404, { ok: false, error: 'not-found', message: `未知接口 ${action}` })
      } catch (error) {
        const kind = error instanceof InkstoneError ? error.kind : 'error'
        sendJson(res, 500, { ok: false, error: kind, message: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'inkstone-usage: http route')

  // ── lifecycle ─────────────────────────────────────────────────────────────

  ctx.effect(() => {
    let disposed = false
    void (async () => {
      await loadState()
      if (disposed || !config.enabled) return
      await synchronize({ full: true })
      if (disposed) return
      // The credential store can still be loading when this plugin activates, and
      // a describe() against a half-loaded store throws — which would leave a false
      // "未配置" in the mirror. Re-check a couple of times before trusting it.
      for (const delay of [3000, 9000]) {
        if (state.credential.configured === true) break
        await new Promise((resolve) => setTimeout(resolve, delay))
        if (disposed) return
        await synchronize({ full: true })
        if (disposed) return
      }
      const fast = setInterval(() => {
        void synchronize({ full: false }).catch(() => {})
      }, config.refreshMs)
      const slow = setInterval(() => {
        void synchronize({ full: true }).catch(() => {})
      }, config.summaryRefreshMs)
      timers.push(fast, slow)
    })()
    return () => {
      disposed = true
      for (const timer of timers.splice(0)) clearInterval(timer)
    }
  }, 'inkstone-usage: poll loop')
}

/** Hard dependencies: the HTTP carrier and the browser-trust fence provider. */
export const inject = ['webServer']