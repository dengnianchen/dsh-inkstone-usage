/**
 * Local request-log store for dsh-inkstone-usage.
 *
 * The dashboard must answer "this model, page 3, last month" without touching
 * the platform: every page it opens would otherwise cost a burst of upstream
 * requests, fail while the token is expired, and count against `rpm_limit`.
 * So the sync pass writes request rows here, and every read is a query on this
 * file.
 *
 * Design notes:
 *   - **No retention limit.** The platform discards request rows after a few
 *     days; this file is the long-term record, exactly like the SQLite table the
 *     original token-usage-viewer kept. A busy account grows ~35k rows/month
 *     (~9 MB), which is why the write path matters:
 *   - **Append, don't rewrite.** A sync appends only the rows it has not seen,
 *     so steady-state cost is a few hundred bytes rather than the whole corpus.
 *     Every append is one line of JSON; a line is far below the size where
 *     concurrent appends can interleave, so the Host plugin and system cron can
 *     both write safely.
 *   - **Compact occasionally.** Duplicate lines ({@link merge} rewrites a row
 *     when the platform corrected it) and deleted days are folded away by
 *     `compact()`, which rewrites the file atomically (tmp + rename).
 *   - The whole file is held in memory between queries; a year of history is
 *     tens of megabytes, and every dashboard view is a linear scan over it.
 */

import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Local log store schema version (of the compacted document form). */
const STORE_VERSION = 1

/** Compact once the file holds this many times more lines than distinct rows. */
const COMPACT_RATIO = 1.5

/** …or once it has this many stale lines, whichever comes first. */
const COMPACT_MIN_STALE = 2000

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
  /** Lines currently in the file, to decide when compacting pays off. */
  let lineCount = 0
  /** Byte offset already scanned, so a reload only reads what is new. */
  let fileSize = 0
  /** File mtime of the last load/append, used to notice an external writer. */
  let knownMtime = 0

  /** Stable key for a row: the request id, else a timestamp+model fallback. */
  const keyOf = (row) => row.id ?? `${row.createdAt}:${row.model}:${row.consumedCredits}`

  /**
   * Parse one line; a malformed line is skipped rather than failing the file.
   * @param {string} line - one JSONL line.
   * @returns {object|null} the row.
   */
  function parseLine(line) {
    const text = line.trim()
    if (text === '') return null
    try {
      const value = JSON.parse(text)
      // The compacted form is one document; tolerate it on the way in.
      if (value !== null && typeof value === 'object' && Array.isArray(value.rows)) return value.rows
      if (value !== null && typeof value === 'object' && 'createdAt' in value) return value
      return null
    } catch {
      return null
    }
  }

  /**
   * Fold parsed rows (or an array from a compacted document) into the map.
   * @param {object|object[]} value - one row or a batch.
   * @returns {number} how many rows were added.
   */
  function absorb(value) {
    const batch = Array.isArray(value) ? value : [value]
    let added = 0
    for (const row of batch) {
      if (row === null || typeof row !== 'object' || row.createdAt === null) continue
      const key = keyOf(row)
      if (!rows.has(key)) added += 1
      rows.set(key, row)
    }
    return added
  }

  /** Read the whole file into memory. */
  async function load() {
    rows = new Map()
    lineCount = 0
    let text = ''
    try {
      text = await readFile(file, 'utf8')
    } catch {
      text = ''
    }
    if (text !== '') {
      for (const line of text.split('\n')) {
        lineCount += 1
        const parsed = parseLine(line)
        if (parsed !== null) absorb(parsed)
      }
    }
    try {
      const info = await stat(file)
      fileSize = info.size
      knownMtime = info.mtimeMs
    } catch {
      fileSize = 0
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
   * Read only the bytes appended since the last load.
   * @returns {Promise<number>} how many new rows appeared.
   */
  async function tail() {
    let info
    try {
      info = await stat(file)
    } catch {
      return 0
    }
    if (info.size <= fileSize) {
      knownMtime = info.mtimeMs
      return 0
    }
    let chunk = ''
    try {
      const text = await readFile(file, 'utf8')
      chunk = text.slice(fileSize)
    } catch {
      return 0
    }
    const complete = chunk.lastIndexOf('\n')
    if (complete < 0) return 0
    let added = 0
    for (const line of chunk.slice(0, complete).split('\n')) {
      lineCount += 1
      const parsed = parseLine(line)
      if (parsed !== null) added += absorb(parsed)
    }
    fileSize += Buffer.byteLength(chunk.slice(0, complete + 1), 'utf8')
    knownMtime = info.mtimeMs
    return added
  }

  /**
   * Re-read when another process (cron) wrote the file.
   * @returns {Promise<boolean>} whether anything changed.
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
    // A shrink means someone compacted: start over rather than slice a gap.
    let size = 0
    try {
      size = (await stat(file)).size
    } catch {
      size = 0
    }
    if (size < fileSize) {
      await load()
      return true
    }
    return (await tail()) > 0
  }

  /** Rewrite the file as one row per line, sorted newest first. */
  async function compact() {
    await mkdir(dataDir, { recursive: true })
    const ordered = [...rows.values()].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    const body = ordered.length === 0
      ? ''
      : ordered.map((row) => JSON.stringify(row)).join('\n') + '\n'
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, body, 'utf8')
    await rename(tmp, file)
    lineCount = ordered.length
    try {
      const info = await stat(file)
      fileSize = info.size
      knownMtime = info.mtimeMs
    } catch {
      fileSize = 0
      knownMtime = 0
    }
  }

  /**
   * Append the rows not already stored.
   *
   * Repaired rows (same id, different payload) are written again; `compact()`
   * folds the duplicate later, and the newest occurrence wins on load.
   * @param {object[]} incoming - normalised rows from the platform.
   * @returns {Promise<{added: number, total: number, appended: number}>} merge outcome.
   */
  async function merge(incoming) {
    await ensure()
    const fresh = []
    let changed = 0
    for (const row of incoming) {
      if (row === null || typeof row !== 'object' || row.createdAt === null) continue
      const key = keyOf(row)
      const existing = rows.get(key)
      if (existing === undefined) {
        rows.set(key, row)
        fresh.push(row)
        changed += 1
        continue
      }
      // A settled FAILED row that later reports SUCCEEDED is a real correction.
      if (existing.status !== row.status) {
        rows.set(key, row)
        fresh.push(row)
        changed += 1
      }
    }
    if (fresh.length > 0) {
      await mkdir(dataDir, { recursive: true })
      // One append per sync keeps the write cost proportional to new data.
      const chunk = fresh.map((row) => JSON.stringify(row)).join('\n') + '\n'
      await appendFile(file, chunk, 'utf8')
      lineCount += fresh.length
      fileSize += Buffer.byteLength(chunk, 'utf8')
      try {
        knownMtime = (await stat(file)).mtimeMs
      } catch {
        knownMtime = 0
      }
    }
    // Fold duplicates once they outweigh the live rows, keeping the file from
    // growing without bound as corrections accumulate.
    const stale = lineCount - rows.size
    if (stale >= Math.max(COMPACT_MIN_STALE, Math.round(rows.size * (COMPACT_RATIO - 1)))) {
      await compact()
    }
    return { added: fresh.length, total: rows.size, appended: fresh.length, stale }
  }

  /** Write the whole store atomically (used after a bulk delete). */
  async function save() {
    await compact()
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
   * @param {{fromMs?: number, toMs?: number, id?: string, model?: string, status?: string, page?: number, pageSize?: number}} query - filter and page.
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
      if (query.id !== undefined && row.id !== query.id) continue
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
   * @returns {Promise<Array<object>>} per model.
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
   *
   * Hour buckets are keyed by their epoch hour, not by the hour number: a
   * rolling 24h/48h window crosses midnight, and `20` would otherwise collapse
   * yesterday's and today's 20:00 into one point.
   * @param {{fromMs: number, toMs: number, granularity?: 'day'|'hour'}} window - bounds and bucket size.
   * @returns {Promise<{labels: string[], hours: number[], dayStarts: number[], series: Array<{model: string, values: number[]}>}>} the series.
   */
  async function timeline(window) {
    await ensure()
    const hourly = window.granularity === 'hour'
    const labels = []
    const hours = []
    const dayLabels = []
    const dayStarts = []
    const index = new Map()

    if (hourly) {
      const cursor = new Date(window.fromMs)
      cursor.setMinutes(0, 0, 0)
      let lastDay = null
      while (cursor.getTime() <= window.toMs) {
        const slot = labels.length
        const day = dayKeyOf(cursor.getTime())
        if (day !== lastDay) {
          dayStarts.push(slot)
          lastDay = day
        }
        index.set(cursor.getTime(), slot)
        labels.push(String(cursor.getHours()).padStart(2, '0'))
        hours.push(cursor.getHours())
        dayLabels.push(day)
        cursor.setHours(cursor.getHours() + 1)
      }
    } else {
      const cursor = new Date(window.fromMs)
      cursor.setHours(0, 0, 0, 0)
      while (cursor.getTime() <= window.toMs) {
        const day = dayKeyOf(cursor.getTime())
        index.set(day, labels.length)
        labels.push(day)
        cursor.setDate(cursor.getDate() + 1)
      }
    }

    const seriesMap = new Map()
    for (const row of rows.values()) {
      if (!inWindow(row, window) || row.model === null) continue
      let slot
      if (hourly) {
        const bucket = new Date(row.createdAt)
        bucket.setMinutes(0, 0, 0)
        slot = index.get(bucket.getTime())
      } else {
        slot = index.get(dayKeyOf(row.createdAt))
      }
      if (slot === undefined) continue
      let values = seriesMap.get(row.model)
      if (values === undefined) {
        values = new Array(labels.length).fill(0)
        seriesMap.set(row.model, values)
      }
      values[slot] += row.consumedCredits ?? 0
    }

    const series = [...seriesMap.entries()]
      .map(([model, values]) => ({ model, values }))
      .sort((a, b) => b.values.reduce((x, y) => x + y, 0) - a.values.reduce((x, y) => x + y, 0))
    return { labels, hours, dayLabels, dayStarts, series }
  }

  /**
   * Per-minute tokens and requests — the TPM / RPM observability view.
   *
   * Rate limits are enforced per clock minute, so buckets are aligned to minute
   * boundaries rather than to "now minus N seconds": a bucket then corresponds
   * to exactly the window the platform counts.
   * @param {{fromMs: number, toMs: number, bucketMs?: number}} window - bounds and bucket width.
   * @returns {Promise<Array<{at: number, tokens: number, requests: number}>>} one entry per bucket, gaps included.
   */
  async function rates(window) {
    await ensure()
    const bucketMs = Math.max(60_000, Math.round(Number(window.bucketMs) || 60_000))
    const first = Math.floor(window.fromMs / bucketMs) * bucketMs
    const buckets = []
    const index = new Map()
    for (let at = first; at <= window.toMs; at += bucketMs) {
      index.set(at, buckets.length)
      buckets.push({ at, tokens: 0, fresh: 0, weighted: 0, requests: 0 })
    }

    /**
     * 把一段 token 按时间摊到它跨越的分钟里。
     *
     * 平台侧确认 TPM 统计包含缓存命中的全部 token，所以这里用总量；而"全部记到
     * 请求开始那一分钟"会把并发的长请求堆进同一格 —— 一次 17 秒的请求和一次 1 秒
     * 的请求同样计入同一分钟，显然比真实负载更尖。按处理时间摊开后，与平台看到的
     * 曲线形状更接近。
     *
     * 输入与输出不能同等对待：prefill（输入）在请求开始时一次性完成，是突发；只有
     * 输出 token 才是随流逐步产生。所以输入落在开始那一格，输出按持续时长摊开。
     *
     * @param {number} at - 请求开始时刻。
     * @param {number} spanMs - 请求持续时长。
     * @param {number} inputTokens - 输入总量（含缓存命中）。
     * @param {number} freshInput - 输入里未被缓存命中的部分（仅作参考展示）。
     * @param {number} outputTokens - 输出总量。
     */
    /**
     * 把一段 token 均匀摊到 [fromMs, fromMs+spanMs] 覆盖的每一分钟。
     *
     * 关键在于"摊"而不是"记在哪一格"：一个 840k 上下文的请求，prefill 本身就要
     * 十几二十秒（实测 22–25 秒），这段时间平台确实在持续吃 token。若把输入全压在
     * 发起的那一瞬间，二十个并发请求就会叠出一个 800 万 token 的假峰。
     *
     * @param {number} fromMs - 这段处理开始的时刻。
     * @param {number} spanMs - 这段处理持续的时长。
     * @param {number} amount - 要摊开的 token 数。
     * @param {'tokens'|'fresh'} field - 累加到哪个字段。
     */
    const spreadOver = (fromMs, spanMs, amount, field) => {
      if (!(amount > 0)) return
      const span = Math.max(0, Math.round(spanMs || 0))
      const firstSlot = index.get(Math.floor(fromMs / bucketMs) * bucketMs)
      if (span < 1000) {
        // 不足 1 秒的处理按点计
        if (firstSlot !== undefined) buckets[firstSlot][field] += amount
        return
      }
      const endAt = fromMs + span
      let cursor = fromMs
      let guard = 0
      while (cursor < endAt && guard < 1200) {
        const bucketStart = Math.floor(cursor / bucketMs) * bucketMs
        const sliceEnd = Math.min(endAt, bucketStart + bucketMs)
        const share = (sliceEnd - cursor) / span
        const slot = index.get(bucketStart)
        if (slot !== undefined) buckets[slot][field] += amount * share
        cursor = sliceEnd
        guard += 1
      }
    }

    for (const row of rows.values()) {
      if (!inWindow(row, window) || row.createdAt === null) continue
      const startSlot = index.get(Math.floor(row.createdAt / bucketMs) * bucketMs)
      if (startSlot === undefined) continue
      // RPM 数的是请求次数，自然落在发起请求的那一格。
      buckets[startSlot].requests += 1

      const output = row.outputTokens ?? 0
      const total = row.totalTokens ?? ((row.promptTokens ?? 0) + output)
      const input = Math.max(0, total - output)
      const freshInput = (row.uncachedTokens ?? Math.max(0, (row.promptTokens ?? 0) - (row.cacheTokens ?? 0)))
        + (row.cacheWriteTokens ?? 0)
      // 把总时长按输入/输出比例切成 prefill 窗口与生成窗口：输入占绝大多数时
      // 整个时长基本都是 prefill，输入才能真正摊开而不是压在发起的那一刻。
      const duration = Math.max(0, row.durationMs ?? 0)
      const share = input + output > 0 ? input / (input + output) : 1
      const prefillMs = duration * Math.min(1, Math.max(0.2, share))
      spreadOver(row.createdAt, prefillMs, input, 'tokens')
      spreadOver(row.createdAt, prefillMs, Math.min(freshInput, input), 'fresh')
      spreadOver(row.createdAt + prefillMs, duration - prefillMs, output, 'tokens')
      spreadOver(row.createdAt + prefillMs, duration - prefillMs, output, 'fresh')

      // 官方 TPM 口径（2026-12 平台确认）：
      //   TPM 消耗 = (未命中缓存输入 + 缓存读取 + 缓存写入) / 20 + 输出
      // 即输入类一律按 5% 计权、输出按 100%。输入仍是 prefill 期间摊开。
      const cachedRead = row.cacheTokens ?? 0
      const cacheWrite = row.cacheWriteTokens ?? 0
      const uncached = Math.max(0, input - cachedRead - cacheWrite)
      const weightedInput = (uncached + cachedRead + cacheWrite) / 20
      spreadOver(row.createdAt, prefillMs, weightedInput, 'weighted')
      spreadOver(row.createdAt + prefillMs, duration - prefillMs, output, 'weighted')
    }
    // ---- RPM：官方按滑动 60 秒窗口执行（实测 51 条仍成功、53 条开始被拒，限额 50）----
    // 自然分钟计数会低估：22:27 自然分钟只有 43 次，但滑动窗口内已到 58 次。
    // 因此给每格算"截止到该请求时刻、前 60 秒内的请求数"，再取该格最大值。
    const stamps = []
    for (const row of rows.values()) {
      if (!inWindow(row, window) || row.createdAt === null) continue
      stamps.push(row.createdAt)
    }
    stamps.sort((a, b) => a - b)
    const rollingPeak = new Map()
    let left = 0
    for (let right = 0; right < stamps.length; right += 1) {
      while (stamps[right] - stamps[left] >= 60000) left += 1
      const inside = right - left + 1
      const slot = Math.floor(stamps[right] / bucketMs) * bucketMs
      if ((rollingPeak.get(slot) ?? 0) < inside) rollingPeak.set(slot, inside)
    }

    return buckets.map((bucket) => ({
      ...bucket,
      // 滚动窗口峰值（与官方执行口径一致）
      requests: rollingPeak.get(bucket.at) ?? bucket.requests,
      // 摊分会产生小数；对外保留整数
      tokens: Math.round(bucket.tokens),
      fresh: Math.round(bucket.fresh),
      weighted: Math.round(bucket.weighted),
      bucketMs,
    }))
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
   * Request ids already stored at or after a moment — the catch-up cursor.
   * @param {number} fromMs - start of the day.
   * @returns {Promise<Set<string>>} stored request ids.
   */
  async function idsSince(fromMs) {
    await ensure()
    const ids = new Set()
    for (const row of rows.values()) {
      if (row.createdAt !== null && row.createdAt >= fromMs && row.id !== null) ids.add(row.id)
    }
    return ids
  }

  /**
   * Coverage facts, including the earliest row — the sync pass uses it to keep
   * walking further back instead of assuming a fixed window.
   * @returns {Promise<{rows: number, oldestAt: number|null, newestAt: number|null, file: string}>} facts.
   */
  async function info() {
    await ensure()
    let oldestAt = null
    let newestAt = null
    for (const row of rows.values()) {
      if (row.createdAt === null) continue
      if (oldestAt === null || row.createdAt < oldestAt) oldestAt = row.createdAt
      if (newestAt === null || row.createdAt > newestAt) newestAt = row.createdAt
    }
    return { rows: rows.size, oldestAt, newestAt, file }
  }

  return {
    file,
    load,
    ensure,
    reloadIfChanged,
    merge,
    compact,
    save,
    query,
    byModel,
    timeline,
    rates,
    recent,
    idsSince,
    info,
    get size() {
      return rows.size
    },
  }
}