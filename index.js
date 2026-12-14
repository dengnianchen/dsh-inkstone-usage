/**
 * Host half of dsh-inkstone-usage（端砚墨点用量）.
 *
 * This file is the *servant*: it exposes the mirror to the page, resolves the
 * credential, and decides who runs the clock. The actual polling and merging
 * lives in `lib/sync.mjs`, which `bin/sync.mjs` also runs for system cron.
 *
 * Why a local mirror at all: 墨点 is charged server-side against the account, so
 * this DSH's own session ledger cannot answer "how much of my window is left" —
 * and the same account is used from other machines. The mirror is fed by the
 * platform and shared by every reader.
 *
 * Two scheduling modes (`config.schedule`):
 *   host  — in-process timers (default): 60s balance, 5min summary/logs.
 *   cron  — one sync on activation, then the system cron runs
 *           `node bin/sync.mjs` every N minutes. `/state` notices the newer
 *           file and reloads, so both writers stay consistent.
 */

import { fileURLToPath } from 'node:url'
import { createEngine, InkstoneError, resolveConfig } from './lib/sync.mjs'

/** Route prefix owned by this plugin. Registered as one HTTP prefix route. */
const ROUTE_PREFIX = '/dsh-inkstone-usage'

/**
 * Host half factory.
 * @param {import('@deepseek-ai/dsh').Context} ctx - plugin context.
 * @param {unknown} rawConfig - loader row config.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)

  /**
   * Resolve the uaa-token through the DSH credential store, falling back to the
   * environment variable of the same name. Resolution is per request, so a
   * rotated token applies to the next poll without a restart.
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
        // A half-loaded store throws; the environment may still answer.
      }
    }
    const ambient = process.env[config.tokenRef]
    return typeof ambient === 'string' && ambient !== '' ? ambient : undefined
  }

  /**
   * Describe the credential for the page without exposing it.
   * `credentials.describe()` also returns a `masked` preview that is a real
   * slice of the token, so only the boolean facts are forwarded.
   */
  async function describeCredential() {
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      try {
        const info = await credentials.describe(config.tokenRef)
        return {
          configured: info.configured === true,
          ...(info.source === undefined ? {} : { source: info.source }),
          writable: info.writable === true,
        }
      } catch {
        // Fall through to the environment probe.
      }
    }
    const ambient = await tokenOf()
    return { configured: ambient !== undefined, source: ambient === undefined ? undefined : 'environment', writable: false }
  }

  const engine = createEngine({ config, tokenOf, describeCredential })

  // ── HTTP routes ───────────────────────────────────────────────────────────

  function sendJson(res, status, body) {
    const text = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(text)
  }

  /** Apply the browser-trust fence; true when the request was already answered. */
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

  // Resolved once: the settings page shows the cron helper's real path, which
  // lives beside this module rather than under the data directory.
  const packageDir = fileURLToPath(new URL('.', import.meta.url)).replace(/\/+$/, '')

  const publicConfig = () => ({
    baseUrl: config.baseUrl,
    packageDir,
    refreshMs: config.refreshMs,
    summaryRefreshMs: config.summaryRefreshMs,
    historyDays: config.historyDays,
    enabled: config.enabled,
    schedule: config.schedule,
    tokenRef: config.tokenRef,
    dataDir: config.dataDir,
  })

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (req, res) => {
      if (rejected(req, res)) return
      const url = new URL(req.url ?? '/', 'http://dsh.invalid')
      const action = url.pathname.slice(ROUTE_PREFIX.length).replace(/^\//, '')

      try {
        if (action === 'state' && (req.method === 'GET' || req.method === 'HEAD')) {
          // System cron may have written a newer mirror than this process has.
          await engine.reloadIfChanged()
          sendJson(res, 200, { ok: true, ready: engine.ready, config: publicConfig(), state: engine.state })
          return
        }
        if (action === 'sync' && req.method === 'POST') {
          const next = await engine.synchronize({ full: true })
          sendJson(res, 200, { ok: true, state: next })
          return
        }
        // Dashboard reads that must not be precomputed: the day span and the
        // log filters are chosen by whoever is looking at the page.
        // Dashboard reads hit the local mirror only; `synchronize()` owns the network.
        if (action === 'series' && (req.method === 'GET' || req.method === 'HEAD')) {
          const span = url.searchParams.get('span') ?? url.searchParams.get('days') ?? String(config.historyDays)
          const series = await engine.fetchSeries(span)
          sendJson(res, 200, { ok: true, series })
          return
        }
        if (action === 'models' && (req.method === 'GET' || req.method === 'HEAD')) {
          const span = url.searchParams.get('span') ?? url.searchParams.get('days') ?? String(config.historyDays)
          const stats = await engine.fetchModelStats(span)
          sendJson(res, 200, { ok: true, stats })
          return
        }
        if (action === 'request' && (req.method === 'GET' || req.method === 'HEAD')) {
          const detail = await engine.fetchRequestDetail(url.searchParams.get('id') ?? '')
          sendJson(res, 200, { ok: true, detail })
          return
        }
        if (action === 'rates' && (req.method === 'GET' || req.method === 'HEAD')) {
          const rates = await engine.fetchRates({
            minutes: url.searchParams.get('minutes') ?? undefined,
            bucketMinutes: url.searchParams.get('bucketMinutes') ?? undefined,
          })
          sendJson(res, 200, { ok: true, rates })
          return
        }
        if (action === 'logs' && (req.method === 'GET' || req.method === 'HEAD')) {
          const logs = await engine.fetchLogs({
            page: url.searchParams.get('page') ?? undefined,
            pageSize: url.searchParams.get('pageSize') ?? undefined,
            model: url.searchParams.get('model') ?? undefined,
            status: url.searchParams.get('status') ?? undefined,
            span: url.searchParams.get('span') ?? url.searchParams.get('days') ?? undefined,
          })
          sendJson(res, 200, { ok: true, logs })
          return
        }
        if (action === 'credential') {
          const credentials = ctx.get('credentials')
          if (req.method === 'GET' || req.method === 'HEAD') {
            sendJson(res, 200, { ok: true, credential: await describeCredential() })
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
            const next = await engine.synchronize({ full: true })
            sendJson(res, 200, { ok: true, credential: await describeCredential(), state: next })
            return
          }
          if (req.method === 'DELETE') {
            await credentials.unset(config.tokenRef)
            engine.state.credential = await describeCredential()
            await engine.save()
            sendJson(res, 200, { ok: true, credential: engine.state.credential })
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
    let started = false
    const timers = []

    void (async () => {
      await engine.load()
      if (disposed || !config.enabled) return
      if (started) return
      started = true
      await engine.synchronize({ full: true })
      if (disposed) return
      // The credential store can still be loading when this plugin activates,
      // and a describe() against a half-loaded store throws — which would leave
      // a false "未配置" in the mirror. Re-check before trusting it.
      for (const delay of [3000, 9000]) {
        if (engine.state.credential.configured === true) break
        await new Promise((resolve) => setTimeout(resolve, delay))
        if (disposed) return
        await engine.synchronize({ full: true })
        if (disposed) return
      }
      if (config.schedule === 'host') {
        // One writer by construction: only correct when this is the only instance.
        timers.push(
          setInterval(() => {
            void engine.synchronize({ full: false }).catch(() => {})
          }, config.refreshMs),
          setInterval(() => {
            void engine.synchronize({ full: true }).catch(() => {})
          }, config.summaryRefreshMs),
        )
        return
      }

      // cron mode: the system owns the clock. But a missing or broken crontab
      // must not leave the mirror frozen, so watch it and take over when the
      // data goes stale — with a lock so several instances still sync once.
      timers.push(setInterval(() => {
        void (async () => {
          await engine.reloadIfChanged()
          if (engine.staleness() < engine.staleAfter()) return
          if (engine.state.credential?.configured !== true) return
          if (!(await engine.claimSync())) return
          await engine.synchronize({ full: engine.autoDepth(), trigger: 'watchdog' }).catch(() => {})
        })().catch(() => {})
      }, 30000))
    })()

    return () => {
      disposed = true
      for (const timer of timers.splice(0)) clearInterval(timer)
    }
  }, 'inkstone-usage: poll loop')
}

/** Hard dependencies: the HTTP carrier. */
export const inject = ['webServer']