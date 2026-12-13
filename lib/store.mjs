/**
 * Local request-log store for dsh-inkstone-usage.
 *
 * The dashboard must answer "last 14 days, this model, page 3" without touching
 * the platform: every page it opens would otherwise cost a burst of upstream
 * requests, fail while the token is expired, and count against `rpm_limit`.
 * So the sync pass writes request rows here, and every read is a query on this
 * file.
 *
 * Design notes:
 *   - Append-only JSONL, deduplicated by `request_id`. Rows are tiny (~250 B),
 *     and a 31-day window on a busy account stays in the low megabytes, so the
 *     whole file is held in memory between queries.
 *   - Writes are tmp + rename so a crash cannot truncate the file, and a
 *     concurrent writer (system cron vs. the Host plugin) can only lose one
 *     increment — which the next sync re-reads.
 *   - Retention is a day cut-off, matching what the dashboard can display.
 */

import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Local log store schema version. */
const STORE_VERSION = 1

/**
 * Local calendar date as `YYYY-MM-DD` in the process's time zone.
 * @param {number} epochMs - instant to format.
 * @returns {string} the date key.
 */
export function dayKeyOf(epochMs) {
  const date = new Date(epochMs)
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * Open (or create) a log store rooted at one directory.
 * @param {{dataDir: string}} options - where the file lives.
 */
export function createLogStore({ dataDir }) {
  const file = join(dataDir, 'logs.jsonl')
  /** @type {Map<string, object>} request_id → row */
  let rows = new Map()
  let loaded = false
  /** File mtime of the last load/save, used to notice an external writer. */
  let knownMtime = 0

  /** Stable key for a row: the request id, else a timestamp+model fallback. */
  const keyOf = (row) => row.id ?? `${row.createdAt}:${row.model}:${row.consumedCredits}`

  /** Read the store from disk, keeping the newest row per key. */
  async function load() {
    rows = new Map()
    let text = ''
    try {
      text = await readFile(file, 'utf8')
    } catch {
      text = ''
    }
    // A single `JSON.stringify({version, rows})` document is simpler to write
    // atomically than appended lines and stays diff-friendly.
    if (text !== '') {
      try {
        const parsed = JSON.parse(text)
        if (parsed !== null && typeof parsed === 'object' && parsed.version === STORE_VERSION
          && Array.isArray(parsed.rows)) {
          for (const row of parsed.rows) {
            if (row !== null && typeof row === 'object' && row.createdAt !== null) rows.set(keyOf(row), row)
          }
        }
      } catch {
        // A corrupted file is dropped rather than half-read; the next sync refills it.
        rows = new Map()
      }
    }
    try {
      knownMtime = (await stat(file)).mtimeMs
    } catch {
      knownMtime = 0
    }
    loaded = true
    return rows.size
  }

  /** Ensure the store is in memory before a read. */
  async function ensure() {
    if (!loaded) await load()
  }

  /**
   * Re-read when another process (cron) wrote the file.
   * @returns {Promise<boolean>} whether anything was reloaded.
   */
  async function reloadIfChanged() {
    if (!loaded) {
      await load()
      return true
    }
    let mtime = 0
    try {
      mtime = (await stat(file)).mtimeMs
    } catch {
      return false
    }
    if (mtime <= knownMtime) return false
    await load()
    return true
  }

  /**
   * Merge fetched rows in and optionally drop anything older than a day.
   * @param {object[]} incoming - normalised rows from the platform.
   * @param {{keepFrom?: string}} [options] - `YYYY-MM-DD` retention cut-off.
   * @returns {Promise<{added: number, total: number, pruned: number}>} merge outcome.
   */
  async function merge(incoming, options = {}) {
    await ensure()
    let added = 0
    for (const row of incoming) {
      if (row === null || typeof row !== 'object' || row.createdAt === null) continue
      const key = keyOf(row)
      if (!rows.has(key)) added += 1
      rows.set(key, row)
    }
    let pruned = 0
    if (typeof options.keepFrom === 'string' && options.keepFrom !== '') {
      for (const [key, row] of rows) {
        if (dayKeyOf(row.createdAt) < options.keepFrom) {
          rows.delete(key)
          pruned += 1
        }
      }
    }
    if (added > 0 || pruned > 0) await save()
    return { added, total: rows.size, pruned }
  }

  /** Write the whole store atomically. */
  async function save() {
    const body = {
      version: STORE_VERSION,
      updatedAt: Date.now(),
      rows: [...rows.values()].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)),
    }
    await mkdir(dataDir, { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(body), 'utf8')
    await rename(tmp, file)
    try {
      knownMtime = (await stat(file)).mtimeMs
    } catch {
      knownMtime = 0
    }
  }

  /**
   * Window filter shared by every query.
   * @param {object} row - stored row.
   * @param {{fromMs?: number, toMs?: number}} window - inclusive epoch bounds.
   * @returns {boolean} whether the row belongs to the window.
   */
  function inWindow(row, window) {
    if (row.createdAt === null) return false
    if (window.fromMs !== undefined && row.createdAt < window.fromMs) return false
    if (window.toMs !== undefined && row.createdAt > window.toMs) return false
    return true
  }

  /**
   * One filtered, paginated page — the dashboard's 用量明细.
   * @param {{fromMs?: number, toMs?: number, model?: string, status?: string, page?: number, pageSize?: number}} query - filter and page.
   * @returns {Promise<{rows: object[], total: number, page: number, pageSize: number, models: string[]}>} one page plus the filter options.
   */
  async function query(query = {}) {
    await ensure()
    const page = Math.max(1, Math.round(Number(query.page) || 1))
    const pageSize = Math.max(1, Math.min(100, Math.round(Number(query.pageSize) || 20)))
    const models = new Set()
    const matched = []
    for (const row of rows.values()) {
      if (!inWindow(row, query)) continue
      if (row.model !== null) models.add(row.model)
      if (query.model !== undefined && row.model !== query.model) continue
      if (query.status !== undefined && row.status !== query.status) continue
      matched.push(row)
    }
    matched.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    return {
      rows: matched.slice((page - 1) * pageSize, page * pageSize),
      total: matched.length,
      page,
      pageSize,
      models: [...models].sort(),
    }
  }

  /**
   * Per-model aggregates over a window — 模型用量分布.
   * @param {{fromMs: number, toMs: number}} window - inclusive epoch bounds.
   * @returns {Promise<Array<{model: string, requestCount: number, recordedCount: number, timedCount: number, inputTokens: number, outputTokens: number, cacheTokens: number, credits: number, avgDurationMs: number|null, tokensPerSecond: number|null}>>} per model.
   */
  async function byModel(window) {
    await ensure()
    const buckets = new Map()
    for (const row of rows.values()) {
      if (!inWindow(row, window) || row.model === null) continue
      let bucket = buckets.get(row.model)
      if (bucket === undefined) {
        bucket = {
          model: row.model,
          recordedCount: 0,
          succeededCount: 0,
          timedCount: 0,
          totalMs: 0,
          timedOutput: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheTokens: 0,
          credits: 0,
        }
        buckets.set(row.model, bucket)
      }
      bucket.recordedCount += 1
      if (row.status === 'SUCCEEDED') bucket.succeededCount += 1
      bucket.inputTokens += row.promptTokens ?? 0
      bucket.outputTokens += row.outputTokens ?? 0
      bucket.cacheTokens += row.cacheTokens ?? 0
      bucket.credits += row.consumedCredits ?? 0
      if (typeof row.durationMs === 'number' && row.durationMs > 0) {
        bucket.timedCount += 1
        bucket.totalMs += row.durationMs
        bucket.timedOutput += row.outputTokens ?? 0
      }
    }
    return [...buckets.values()]
      .map((bucket) => ({
        model: bucket.model,
        // 平台口径的成功请求数；recordedCount 含失败
        requestCount: bucket.succeededCount,
        recordedCount: bucket.recordedCount,
        timedCount: bucket.timedCount,
        inputTokens: bucket.inputTokens,
        outputTokens: bucket.outputTokens,
        cacheTokens: bucket.cacheTokens,
        credits: Math.round(bucket.credits * 1000) / 1000,
        avgDurationMs: bucket.timedCount > 0 ? bucket.totalMs / bucket.timedCount : null,
        tokensPerSecond: bucket.timedCount > 0 && bucket.totalMs > 0
          ? bucket.timedOutput / (bucket.totalMs / 1000)
          : null,
      }))
      .sort((a, b) => b.credits - a.credits)
  }

  /**
   * Per-day or per-hour series, grouped by model — 模型墨点趋势.
   * @param {{fromMs: number, toMs: number, granularity?: 'day'|'hour'}} window - bounds and bucket size.
   * @returns {Promise<{labels: string[], series: Array<{model: string, values: number[]}>}>} the series.
   */
  async function timeline(window) {
    await ensure()
    const hourly = window.granularity === 'hour'
    const buckets = []
    const index = new Map()
    if (hourly) {
      const cursor = new Date(window.fromMs)
      cursor.setMinutes(0, 0, 0)
      while (cursor.getTime() <= window.toMs) {
        const key = String(cursor.getHours()).padStart(2, '0')
        index.set(key, buckets.length)
        buckets.push(key)
        cursor.setHours(cursor.getHours() + 1)
      }
    } else {
      const cursor = new Date(window.fromMs)
      cursor.setHours(0, 0, 0, 0)
      while (cursor.getTime() <= window.toMs) {
        const key = dayKeyOf(cursor.getTime())
        index.set(key, buckets.length)
        buckets.push(key)
        cursor.setDate(cursor.getDate() + 1)
      }
    }

    const seriesMap = new Map()
    for (const row of rows.values()) {
      if (!inWindow(row, window) || row.model === null) continue
      const bucketKey = hourly ? String(new Date(row.createdAt).getHours()).padStart(2, '0') : dayKeyOf(row.createdAt)
      const slot = index.get(bucketKey)
      if (slot === undefined) continue
      let values = seriesMap.get(row.model)
      if (values === undefined) {
        values = new Array(buckets.length).fill(0)
        seriesMap.set(row.model, values)
      }
      values[slot] += row.consumedCredits ?? 0
    }

    const series = [...seriesMap.entries()]
      .map(([model, values]) => ({ model, values }))
      .sort((a, b) => b.values.reduce((x, y) => x + y, 0) - a.values.reduce((x, y) => x + y, 0))
    return { labels: buckets, series }
  }

  /**
   * Newest rows, for the composer chip's short list.
   * @param {number} count - how many.
   * @returns {Promise<object[]>} newest rows.
   */
  async function recent(count) {
    await ensure()
    return [...rows.values()]
      .filter((row) => row.createdAt !== null)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, Math.max(1, Math.round(Number(count) || 4)))
  }

  /**
   * Keep every row of one day — the incremental cursor used by the sync pass.
   * @param {number} fromMs - start of the day.
   * @returns {Promise<Set<string>>} request ids already stored that day.
   */
  async function idsSince(fromMs) {
    await ensure()
    const ids = new Set()
    for (const row of rows.values()) {
      if (row.createdAt !== null && row.createdAt >= fromMs && row.id !== null) ids.add(row.id)
    }
    return ids
  }

  return {
    file,
    load,
    reloadIfChanged,
    merge,
    save,
    query,
    byModel,
    timeline,
    recent,
    idsSince,
    get size() {
      return rows.size
    },
  }
}