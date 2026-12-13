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

/** Models drawn in the timeline; the rest are folded into 「其他」. */
const MAX_SERIES = 8

/** Page sizes the platform accepts on `usage/logs`. */
const LOG_PAGE_SIZES = [20, 50, 100]

/** Days of history requested in the one range summary (fills the day chart). */
const DEFAULT_HISTORY_DAYS = 14

/** Window keys the platform reports usage for. */
export const WINDOW_KEYS = ['5h', '7d']

/** The platform rejects other page sizes on `usage/logs`. */
const LOG_PAGE_SIZE = 20

/**
 * Normalize raw config, filling every default and clamping every number.
 * @param {unknown} raw - loader row config (or CLI options).
 * @returns {{baseUrl: string, tokenRef: string, refreshMs: number, summaryRefreshMs: number, historyDays: number, dataDir: string, timeoutMs: number, enabled: boolean, schedule: 'host'|'cron'}} resolved config.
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
    // 'host' keeps the in-process timers; 'cron' leaves scheduling to the
    // system (bin/sync.mjs every N minutes) and only syncs once on activation.
    schedule: source.schedule === 'cron' ? 'cron' : 'host',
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
    logsTotal: null,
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
 * @param {(message: string) => void} [options.log] - optional progress sink (the CLI uses it).
 */
export function createEngine({ config, tokenOf, describeCredential, log }) {
  const stateFile = stateFileOf(config)
  const say = typeof log === 'function' ? log : () => {}

  /** @type {ReturnType<typeof emptyState>} */
  let state = emptyState()
  let ready = false
  let inFlight = null
  /** File mtime of the last load/save, used to notice an external writer. */
  let knownMtime = 0
  /** In-memory cache of the per-model timeline, keyed by day span. */
  let seriesCache = null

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
    if (mtime <= knownMtime) return false
    const before = state.updatedAt
    await load()
    return state.updatedAt !== before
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

  /**
   * One authenticated GET against the token-plan API, unwrapped to `data`.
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

    // Two failure envelopes exist at the gateway:
    //   {code, msg}                              — unauthenticated / route errors
    //   {traceId, msgCode, msg, data, success}   — token rejected (A0202)
    // Success answers {code: 0, msg: 'success', trace_id, data}.
    if (payload !== null && typeof payload === 'object') {
      if (pickText(payload.msgCode) === 'A0202' || payload.code === -10002) {
        throw new InkstoneError('auth', '登录态已失效，请更新墨点 token', response.status)
      }
      if (payload.success === false) {
        throw new InkstoneError('envelope', pickText(payload.msg) ?? '接口返回失败', response.status)
      }
      if (typeof payload.code === 'number' && payload.code !== 0) {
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
      outputTokens: pickNum(source.output_tokens),
      cacheTokens: pickNum(source.input_cached_tokens),
      status: pickText(source.status),
      stream: source.stream === true || source.is_stream === true,
      durationMs: pickNum(source.duration_ms),
    }
  }

  /**
   * Per-model aggregates for the dashboard's 模型用量分布.
   *
   * Three sources are combined because no single endpoint has all of it:
   *   - `model_credit_rank`      → which models, total credits each;
   *   - `summary` with `model=`  → request count, token breakdown per model;
   *   - recent `logs` pages      → average duration and throughput (the summary
   *                                endpoint reports no timing at all).
   *
   * @param {number} days - day span, clamped to 7–31.
   * @param {{samplePages?: number, force?: boolean}} [options] - log sampling depth.
   * @returns {Promise<{models: object[], startDate: string, endDate: string, sampleCount: number, at: number}>} aggregates.
   */
  async function fetchModelStats(days, options = {}) {
    // "Today" reuses the day-granular summary; only the trend chart is hourly.
    const span = Math.min(31, Math.max(1, Math.round(Number(days) || config.historyDays)))
    const cacheKey = `models:${span}`
    const cached = seriesCache?.stats?.[cacheKey]
    if (options.force !== true && cached !== undefined && Date.now() - cached.at < 5 * 60 * 1000) {
      return cached.value
    }
    const token = await tokenOf()
    if (token === undefined) throw new InkstoneError('no-credential', '未配置墨点 token')

    const today = dayKey()
    const start = shiftDay(today, -(span - 1))
    const overall = summaryOf(
      await apiGet(token, '/api/tokenplan/v1/usage/summary', { start_date: start, end_date: today }),
      start,
      today,
    )
    const rank = [...overall.modelRank].sort((a, b) => (b.credits ?? 0) - (a.credits ?? 0))

    // Average duration / throughput must come from request rows: sample the
    // newest pages rather than walking the whole window (which can be thousands).
    const pages = Math.max(0, Math.min(5, Math.round(Number(options.samplePages ?? 3))))
    const timing = new Map()
    let sampleCount = 0
    for (let page = 1; page <= pages; page += 1) {
      let rows = []
      try {
        rows = listOf(await apiGet(token, '/api/tokenplan/v1/usage/logs', {
          page,
          page_size: 100,
          start_date: start,
          end_date: today,
          sort_field: 'created_at',
          sort_order: 'desc',
        })).map(logOf)
      } catch {
        break
      }
      if (rows.length === 0) break
      for (const row of rows) {
        if (row.model === null) continue
        sampleCount += 1
        const bucket = timing.get(row.model) ?? { count: 0, totalMs: 0, outputTokens: 0 }
        bucket.count += 1
        bucket.totalMs += row.durationMs ?? 0
        bucket.outputTokens += row.outputTokens ?? 0
        timing.set(row.model, bucket)
      }
    }

    const models = []
    for (const row of rank) {
      let totals = null
      try {
        totals = summaryOf(
          await apiGet(token, '/api/tokenplan/v1/usage/summary', {
            start_date: start,
            end_date: today,
            model: row.model,
          }),
          start,
          today,
        )
      } catch {
        totals = null
      }
      const sample = timing.get(row.model)
      const avgMs = sample !== undefined && sample.count > 0 ? sample.totalMs / sample.count : null
      models.push({
        model: row.model,
        credits: row.credits ?? totals?.consumedCredits ?? null,
        requestCount: totals?.requestCount ?? null,
        inputTokens: totals === null ? null : pickSum(totals.breakdown.inputCached, totals.breakdown.inputUncached),
        outputTokens: totals?.breakdown.output ?? null,
        cacheTokens: totals?.breakdown.inputCached ?? null,
        totalTokens: totals?.totalTokens ?? null,
        avgDurationMs: avgMs,
        // 输出 token / 总耗时秒：只在有计时样本时给
        tokensPerSecond: avgMs !== null && avgMs > 0 && sample.outputTokens > 0
          ? sample.outputTokens / (sample.totalMs / 1000)
          : null,
        sampleCount: sample?.count ?? 0,
      })
    }

    const value = { models, startDate: start, endDate: today, sampleCount, at: Date.now() }
    seriesCache = {
      ...(seriesCache ?? {}),
      stats: { ...(seriesCache?.stats ?? {}), [cacheKey]: { at: value.at, value } },
    }
    return value
  }

  // ── on-demand reads (dashboard) ───────────────────────────────────────────

  /**
   * Timeline of 墨点 per model per day.
   *
   * The platform's `usage/summary` reports one `daily_usage` series at a time, so
   * the per-model breakdown is one request per model — the model list itself
   * comes from `model_credit_rank` on a single unfiltered request.
   *
   * @param {number} days - day span, clamped to 7–31.
   * @param {{force?: boolean}} [options] - bypass the in-memory cache.
   * @returns {Promise<{dates: string[], series: Array<{model: string, values: number[]}>, total: number, at: number}>} timeline.
   */
  async function fetchSeries(days, options = {}) {
    const requested = Math.round(Number(days) || config.historyDays)
    // span 1 is the "today" view: the platform has no hourly series, so it is
    // folded from today's request rows instead of a summary.
    if (requested <= 1) return fetchHourlySeries(options)
    const span = Math.min(31, Math.max(7, requested))
    const cacheKey = `series:${span}`
    const cached = seriesCache?.series?.[cacheKey]
    if (options.force !== true && cached !== undefined && Date.now() - cached.at < 5 * 60 * 1000) {
      return cached.value
    }
    const token = await tokenOf()
    if (token === undefined) throw new InkstoneError('no-credential', '未配置墨点 token')

    const today = dayKey()
    const start = shiftDay(today, -(span - 1))
    const dates = []
    for (let day = start; day <= today; day = shiftDay(day, 1)) dates.push(day)

    const overall = summaryOf(
      await apiGet(token, '/api/tokenplan/v1/usage/summary', { start_date: start, end_date: today }),
      start,
      today,
    )
    // Take the busiest models individually; everything else is summed into 其他.
    const ranked = [...overall.modelRank].filter((row) => row.model !== null)
      .sort((a, b) => (b.credits ?? 0) - (a.credits ?? 0))
    const named = ranked.slice(0, MAX_SERIES)
    const series = []

    for (const row of named) {
      let daily = []
      try {
        const filtered = summaryOf(
          await apiGet(token, '/api/tokenplan/v1/usage/summary', {
            start_date: start,
            end_date: today,
            model: row.model,
          }),
          start,
          today,
        )
        daily = filtered.daily
      } catch {
        // One model failing must not lose the whole chart.
        daily = []
      }
      const byDate = new Map(daily.map((item) => [item.date, item.consumedCredits ?? 0]))
      series.push({ model: row.model, values: dates.map((date) => byDate.get(date) ?? 0) })
    }

    // A model we did not chart cannot be placed on a per-day axis, so it is
    // reported as a remainder instead of being drawn as a flat zero line.
    const rest = ranked.slice(MAX_SERIES).reduce((sum, row) => sum + (row.credits ?? 0), 0)
    const value = {
      dates,
      series,
      total: overall.consumedCredits ?? 0,
      restCredits: rest,
      restCount: Math.max(0, ranked.length - named.length),
      at: Date.now(),
    }
    seriesCache = {
      ...(seriesCache ?? {}),
      series: { ...(seriesCache?.series ?? {}), [cacheKey]: { at: value.at, value } },
    }
    return value
  }

  /**
   * Today's 墨点 per model per hour, folded from the day's request rows.
   *
   * `usage/summary` is day-granular only (a `granularity` parameter is silently
   * ignored), so an hourly view can only come from `usage/logs`.
   * @param {{force?: boolean, maxPages?: number}} [options] - sampling depth.
   * @returns {Promise<object>} timeline shaped like the daily one, plus `hourly: true`.
   */
  async function fetchHourlySeries(options = {}) {
    const cacheKey = 'series:hours'
    const cached = seriesCache?.series?.[cacheKey]
    if (options.force !== true && cached !== undefined && Date.now() - cached.at < 60 * 1000) {
      return cached.value
    }
    const token = await tokenOf()
    if (token === undefined) throw new InkstoneError('no-credential', '未配置墨点 token')

    const today = dayKey()
    const pages = Math.max(1, Math.min(12, Math.round(Number(options.maxPages ?? 8))))
    const rows = []
    let truncated = false
    for (let page = 1; page <= pages; page += 1) {
      let batch = []
      try {
        batch = listOf(await apiGet(token, '/api/tokenplan/v1/usage/logs', {
          page,
          page_size: 100,
          start_date: today,
          end_date: today,
          sort_field: 'created_at',
          sort_order: 'desc',
        })).map(logOf)
      } catch {
        break
      }
      if (batch.length === 0) break
      rows.push(...batch)
      if (batch.length < 100) break
      // Ran out of budget with a full last page: the view is a lower bound.
      if (page === pages) truncated = true
    }

    const nowHour = new Date().getHours()
    const hours = []
    for (let hour = 0; hour <= nowHour; hour += 1) hours.push(String(hour).padStart(2, '0') + ':00')
    const labels = hours.map((value) => value.slice(0, 2))

    const byModel = new Map()
    for (const row of rows) {
      if (row.model === null || row.createdAt === null) continue
      const hour = new Date(row.createdAt).getHours()
      if (hour > nowHour) continue
      let bucket = byModel.get(row.model)
      if (bucket === undefined) {
        bucket = new Array(hours.length).fill(0)
        byModel.set(row.model, bucket)
      }
      bucket[hour] += row.consumedCredits ?? 0
    }

    const series = [...byModel.entries()]
      .map(([model, values]) => ({ model, values }))
      .sort((a, b) => b.values.reduce((x, y) => x + y, 0) - a.values.reduce((x, y) => x + y, 0))

    const value = {
      dates: labels,
      hourLabels: hours,
      series,
      hourly: true,
      total: rows.reduce((sum, row) => sum + (row.consumedCredits ?? 0), 0),
      restCredits: 0,
      restCount: 0,
      sampleCount: rows.length,
      truncated,
      at: Date.now(),
    }
    seriesCache = {
      ...(seriesCache ?? {}),
      series: { ...(seriesCache?.series ?? {}), [cacheKey]: { at: value.at, value } },
    }
    return value
  }

  /**
   * One page of request logs, filtered server-side.
   * @param {{page?: number, pageSize?: number, model?: string, status?: string, days?: number}} [query] - filters.
   * @returns {Promise<{rows: object[], total: number, page: number, pageSize: number, models: string[], startDate: string, endDate: string}>} one page.
   */
  async function fetchLogs(query = {}) {
    const token = await tokenOf()
    if (token === undefined) throw new InkstoneError('no-credential', '未配置墨点 token')
    const page = Math.max(1, Math.round(Number(query.page) || 1))
    const wanted = Math.round(Number(query.pageSize) || 20)
    // The platform only accepts 20/50/100 and says so in a -10002 envelope.
    const pageSize = LOG_PAGE_SIZES.reduce(
      (best, size) => (Math.abs(size - wanted) < Math.abs(best - wanted) ? size : best),
      LOG_PAGE_SIZES[0],
    )
    const model = typeof query.model === 'string' && query.model.trim() !== '' ? query.model.trim() : undefined
    const status = typeof query.status === 'string' && query.status.trim() !== '' ? query.status.trim() : undefined
    // The dashboard's span switch drives the log window too, so "最近 7 天"
    // means the same thing in the chart and in the table.
    const span = Number.isFinite(Number(query.days)) ? Math.min(31, Math.max(1, Math.round(Number(query.days)))) : null
    const endDate = dayKey()
    const startDate = span === null ? undefined : shiftDay(endDate, -(span - 1))

    const data = await apiGet(token, '/api/tokenplan/v1/usage/logs', {
      page,
      page_size: pageSize,
      ...(model === undefined ? {} : { model }),
      ...(status === undefined ? {} : { status }),
      ...(startDate === undefined ? {} : { start_date: startDate, end_date: endDate }),
      sort_field: 'created_at',
      sort_order: 'desc',
    })
    const rows = listOf(data).map(logOf)
    return {
      rows,
      total: pickNum(data?.total) ?? rows.length,
      page,
      pageSize,
      ...(startDate === undefined ? {} : { startDate, endDate }),
      // The dashboard's filter dropdown: models seen in the current window.
      models: (state.range?.modelRank ?? []).map((row) => row.model).filter((name) => name !== null),
    }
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
      page_size: LOG_PAGE_SIZE,
    })
    const rows = listOf(data)
      .map(logOf)
      .filter((row) => row.id !== null || row.createdAt !== null)
    // The first page IS the newest N requests, so it replaces the list: keeping
    // old rows would let a stale entry survive a shape change forever.
    if (rows.length > 0) {
      state.logs = rows.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).slice(0, MAX_LOGS)
      state.logsTotal = pickNum(data?.total)
    }
    report.logs = 'ok'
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
      const token = await tokenOf()
      state.credential = typeof describeCredential === 'function'
        ? await describeCredential()
        : { configured: token !== undefined }
      if (token === undefined) {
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
        ...(ok ? {} : { kind: state.lastSync.kind, message: state.lastSync.message }),
        report,
      })
      if (state.syncHistory.length > MAX_SYNC_HISTORY) {
        state.syncHistory.splice(0, state.syncHistory.length - MAX_SYNC_HISTORY)
      }
      // A fresh sync invalidates every cached on-demand read.
      seriesCache = null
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
    synchronize,
    fetchSeries,
    fetchLogs,
    fetchModelStats,
    stateFile,
  }
}