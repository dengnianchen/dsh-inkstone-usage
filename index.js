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
 * Multi-account: the registry in `dataDir/accounts.json` (see lib/accounts.mjs)
 * lists every watched account; each gets its own sync engine, mirror directory
 * and credential reference. The original single account is `default` and keeps
 * using `dataDir` itself. Every route accepts `?account=<id>` (default: the
 * first account) and `/accounts` manages the registry.
 *
 * Two scheduling modes (`config.schedule`):
 *   host  — in-process timers (default): 60s balance, 5min summary/logs.
 *   cron  — one sync on activation, then the system cron runs
 *           `node bin/sync.mjs` every N minutes. `/state` notices the newer
 *           file and reloads, so both writers stay consistent.
 */

import { fileURLToPath } from 'node:url'
import { createEngine, InkstoneError, resolveConfig } from './lib/sync.mjs'
import { loadChromeServerClient } from './lib/browser.mjs'
import {
  DEFAULT_ACCOUNT_ID,
  accountConfigOf,
  newAccountId,
  nextTokenRef,
  readAccounts,
  writeAccounts,
} from './lib/accounts.mjs'

/** Route prefix owned by this plugin. Registered as one HTTP prefix route. */
const ROUTE_PREFIX = '/dsh-inkstone-usage'

/**
 * Host half factory.
 * @param {import('@deepseek-ai/dsh').Context} ctx - plugin context.
 * @param {unknown} rawConfig - loader row config.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  let browserLoginTask = null
  let browserLoginStartedAt = null
  let browserLoginResult = null

  /** Shared headless-chrome-server client; loaded lazily and cached by path. */
  const browserClient = () => loadChromeServerClient(config.chromeServerModule)

  const browserInfo = () => ({
    app: config.browserApp,
    login: {
      inProgress: browserLoginTask !== null,
      startedAt: browserLoginStartedAt,
      last: browserLoginResult,
    },
  })

  /**
   * Resolve a credential reference through the DSH credential store, falling
   * back to the environment variable of the same name. Resolution is per
   * request, so a rotated token applies to the next poll without a restart.
   */
  async function tokenOfRef(ref) {
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      try {
        const resolved = await credentials.resolve(ref)
        if (resolved !== undefined && typeof resolved.value === 'string' && resolved.value !== '') {
          return resolved.value
        }
      } catch {
        // A half-loaded store throws; the environment may still answer.
      }
    }
    const ambient = process.env[ref]
    return typeof ambient === 'string' && ambient !== '' ? ambient : undefined
  }

  /**
   * Masked preview shaped like the models settings page: first 8 characters,
   * bullets, and the last 4 characters. Never the full value.
   *
   * Deliberately not `credentials.describe().masked`: that preview keeps
   * everything up to the first `-`/`_` plus five characters, which is the
   * whole token when a JWT-style uaa-token has no dash near the front.
   */
  function maskOf(value) {
    const chars = Array.from(value)
    if (chars.length <= 12) return '•'.repeat(chars.length)
    const bullets = Math.min(32, Math.max(8, chars.length - 12))
    return `${chars.slice(0, 8).join('')}${'•'.repeat(bullets)}${chars.slice(-4).join('')}`
  }

  /**
   * Describe a credential for the page without exposing it. `masked` is built
   * here from the resolved value (same shape as the models settings page).
   */
  async function describeCredentialRef(ref) {
    const credentials = ctx.get('credentials')
    if (credentials !== undefined) {
      try {
        const info = await credentials.describe(ref)
        if (info.configured === true) {
          let masked
          try {
            const resolved = await credentials.resolve(ref)
            if (resolved !== undefined && typeof resolved.value === 'string' && resolved.value !== '') {
              masked = maskOf(resolved.value)
            }
          } catch {
            // A preview is optional; the field can still render its bullet fallback.
          }
          return {
            configured: true,
            ...(info.source === undefined ? {} : { source: info.source }),
            ...(masked === undefined ? {} : { masked }),
            writable: info.writable === true,
          }
        }
        return {
          configured: false,
          ...(info.source === undefined ? {} : { source: info.source }),
          writable: info.writable === true,
        }
      } catch {
        // Fall through to the environment probe.
      }
    }
    const ambient = await tokenOfRef(ref)
    return {
      configured: ambient !== undefined,
      ...(ambient === undefined ? {} : { source: 'environment', masked: maskOf(ambient) }),
      writable: false,
    }
  }

  /** account.id → { account, engine, loaded } */
  const engines = new Map()

  /** Create (once) and load the sync engine for one account. */
  async function engineOf(account) {
    let record = engines.get(account.id)
    if (record === undefined) {
      const isBrowser = account.auth === 'browser'
      const engine = createEngine({
        config: accountConfigOf(config, account),
        tokenOf: isBrowser ? undefined : () => tokenOfRef(account.tokenRef),
        describeCredential: isBrowser
          ? async () => ({ configured: true, source: 'browser', writable: false })
          : () => describeCredentialRef(account.tokenRef),
        ...(isBrowser ? { browserClient } : {}),
      })
      record = { account, engine, loaded: false }
      engines.set(account.id, record)
    } else {
      record.account = account
    }
    if (!record.loaded) {
      if (record.loading === undefined) {
        record.loading = record.engine.load()
          .then(() => { record.loaded = true })
          .finally(() => { record.loading = undefined })
      }
      await record.loading
    }
    return record
  }

  /** Account list for the page: registry facts plus credential status. */
  async function describeAccounts(accounts) {
    return Promise.all(accounts.map(async (account) => {
      if (account.auth === 'browser') {
        return {
          id: account.id,
          name: account.name,
          tokenRef: account.tokenRef,
          sidebar: account.sidebar,
          auth: 'browser',
          configured: true,
          source: 'browser',
          writable: false,
        }
      }
      return {
        id: account.id,
        name: account.name,
        tokenRef: account.tokenRef,
        sidebar: account.sidebar,
        auth: 'token',
        ...(await describeCredentialRef(account.tokenRef)),
      }
    }))
  }

  // ── HTTP routes ───────────────────────────────────────────────────────────

  function sendJson(res, status, body) {
    const text = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(text)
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

  const publicConfig = (account) => ({
    baseUrl: config.baseUrl,
    packageDir,
    auth: account.auth,
    browserApp: config.browserApp,
    chromeServerModule: config.chromeServerModule,
    refreshMs: config.refreshMs,
    summaryRefreshMs: config.summaryRefreshMs,
    historyDays: config.historyDays,
    enabled: config.enabled,
    schedule: config.schedule,
    tokenRef: account.tokenRef,
    dataDir: accountConfigOf(config, account).dataDir,
  })

  /** Account-scoped routes: everything that reads or writes one mirror. */
  const SCOPED = new Set(['state', 'sync', 'series', 'models', 'request', 'rates', 'logs', 'credential'])

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (req, res) => {
      // DSH 0.3 起，命名路由由 WebServer 自己走 webserver/authorize 鉴权
      // （connection 服务的 requestRejection 已移除），这里不再重复校验来源。
      const url = new URL(req.url ?? '/', 'http://dsh.invalid')
      const action = url.pathname.slice(ROUTE_PREFIX.length).replace(/^\//, '')
      const method = req.method ?? 'GET'

      try {
        // ── account registry ─────────────────────────────────────────────
        if (action === 'accounts' && (method === 'GET' || method === 'HEAD')) {
          const accounts = await readAccounts(config)
          sendJson(res, 200, { ok: true, accounts: await describeAccounts(accounts), browser: browserInfo() })
          return
        }
        if (action === 'browser-login' && method === 'POST') {
          if (browserLoginTask !== null) {
            sendJson(res, 200, {
              ok: true,
              started: false,
              running: true,
              startedAt: browserLoginStartedAt,
              browser: browserInfo(),
            })
            return
          }
          const accounts = await readAccounts(config)
          const target = accounts.find((account) => account.auth === 'browser') ?? accounts[0]
          browserLoginStartedAt = Date.now()
          browserLoginResult = null
          browserLoginTask = (async () => {
            try {
              const client = await browserClient()
              const result = await client.login({
                app: config.browserApp,
                timeoutMs: 10 * 60 * 1000,
              })
              browserLoginResult = {
                ok: result?.ok === true,
                state: result?.state ?? null,
                error: result?.error ?? null,
                finishedAt: Date.now(),
              }
              if (result?.ok === true) {
                const record = await engineOf(target)
                await record.engine.synchronize({ full: true }).catch(() => {})
              }
            } catch (error) {
              browserLoginResult = {
                ok: false,
                state: 'failed',
                error: String(error?.message ?? error),
                finishedAt: Date.now(),
              }
            } finally {
              browserLoginTask = null
              browserLoginStartedAt = null
            }
          })()
          sendJson(res, 200, {
            ok: true,
            started: true,
            running: false,
            startedAt: browserLoginStartedAt,
            browser: browserInfo(),
          })
          return
        }
        if (action === 'accounts' && method === 'POST') {
          const accounts = await readAccounts(config)
          const body = await readJson(req)
          const name = typeof body.name === 'string' ? body.name.trim() : ''
          const token = typeof body.token === 'string' ? body.token.trim() : ''
          if (name === '') throw new InkstoneError('http', '账号名称不能为空')
          if (token === '') throw new InkstoneError('http', 'token 不能为空')
          const credentials = ctx.get('credentials')
          if (credentials === undefined) {
            throw new InkstoneError('http', '当前部署没有凭据服务，无法保存 token')
          }
          const account = { id: newAccountId(), name, tokenRef: nextTokenRef(accounts), sidebar: true }
          await credentials.set(account.tokenRef, token)
          const next = [...accounts, account]
          await writeAccounts(config, next)
          const record = await engineOf(account)
          await record.engine.synchronize({ full: true }).catch(() => {})
          sendJson(res, 200, {
            ok: true,
            account: { id: account.id, name: account.name, tokenRef: account.tokenRef, sidebar: account.sidebar },
            accounts: await describeAccounts(next),
          })
          return
        }
        if (action.startsWith('accounts/')) {
          const id = decodeURIComponent(action.slice('accounts/'.length))
          const accounts = await readAccounts(config)
          const target = accounts.find((account) => account.id === id)
          if (target === undefined) {
            sendJson(res, 404, { ok: false, error: 'not-found', message: '账号不存在' })
            return
          }
          if (method === 'POST' || method === 'PATCH' || method === 'PUT') {
            const body = await readJson(req)
            const next = { ...target }
            if (typeof body.name === 'string' && body.name.trim() !== '') next.name = body.name.trim()
            if (typeof body.sidebar === 'boolean') next.sidebar = body.sidebar
            const updated = accounts.map((account) => (account.id === id ? next : account))
            await writeAccounts(config, updated)
            const record = engines.get(id)
            if (record !== undefined) record.account = next
            sendJson(res, 200, { ok: true, account: next, accounts: await describeAccounts(updated) })
            return
          }
          if (method === 'DELETE') {
            if (id === DEFAULT_ACCOUNT_ID) {
              sendJson(res, 400, { ok: false, error: 'http', message: '默认账号不能删除' })
              return
            }
            const updated = accounts.filter((account) => account.id !== id)
            await writeAccounts(config, updated)
            engines.delete(id)
            const credentials = ctx.get('credentials')
            if (credentials !== undefined) {
              try {
                await credentials.unset(target.tokenRef)
              } catch {
                // The token may live in the environment; nothing to clean up.
              }
            }
            sendJson(res, 200, { ok: true, accounts: await describeAccounts(updated) })
            return
          }
        }

        if (SCOPED.has(action)) {
          const accounts = await readAccounts(config)
          const wanted = url.searchParams.get('account') ?? ''
          const account = accounts.find((row) => row.id === wanted) ?? accounts[0]
          const record = await engineOf(account)
          const engine = record.engine
          if (action === 'state' && (method === 'GET' || method === 'HEAD')) {
            // System cron may have written a newer mirror than this process has.
            await engine.reloadIfChanged()
            sendJson(res, 200, {
              ok: true,
              ready: engine.ready,
              config: publicConfig(account),
              state: engine.state,
              account: account.id,
              accounts: await describeAccounts(accounts),
              browser: browserInfo(),
            })
            return
          }
          if (action === 'sync' && method === 'POST') {
            const next = await engine.synchronize({ full: true })
            sendJson(res, 200, { ok: true, state: next, account: account.id })
            return
          }
          // Dashboard reads that must not be precomputed: the day span and the
          // log filters are chosen by whoever is looking at the page.
          // Dashboard reads hit the local mirror only; `synchronize()` owns the network.
          if (action === 'series' && (method === 'GET' || method === 'HEAD')) {
            const span = url.searchParams.get('span') ?? url.searchParams.get('days') ?? String(config.historyDays)
            const series = await engine.fetchSeries(span)
            sendJson(res, 200, { ok: true, series, account: account.id })
            return
          }
          if (action === 'models' && (method === 'GET' || method === 'HEAD')) {
            const span = url.searchParams.get('span') ?? url.searchParams.get('days') ?? String(config.historyDays)
            const stats = await engine.fetchModelStats(span)
            sendJson(res, 200, { ok: true, stats, account: account.id })
            return
          }
          if (action === 'request' && (method === 'GET' || method === 'HEAD')) {
            const detail = await engine.fetchRequestDetail(url.searchParams.get('id') ?? '')
            sendJson(res, 200, { ok: true, detail, account: account.id })
            return
          }
          if (action === 'rates' && (method === 'GET' || method === 'HEAD')) {
            const rates = await engine.fetchRates({
              span: url.searchParams.get('span') ?? undefined,
              minutes: url.searchParams.get('minutes') ?? undefined,
              bucketMinutes: url.searchParams.get('bucketMinutes') ?? undefined,
            })
            sendJson(res, 200, { ok: true, rates, account: account.id })
            return
          }
          if (action === 'logs' && (method === 'GET' || method === 'HEAD')) {
            const logs = await engine.fetchLogs({
              page: url.searchParams.get('page') ?? undefined,
              pageSize: url.searchParams.get('pageSize') ?? undefined,
              model: url.searchParams.get('model') ?? undefined,
              status: url.searchParams.get('status') ?? undefined,
              span: url.searchParams.get('span') ?? url.searchParams.get('days') ?? undefined,
            })
            sendJson(res, 200, { ok: true, logs, account: account.id })
            return
          }
          if (action === 'credential') {
            if (account.auth === 'browser') {
              if (method === 'GET' || method === 'HEAD') {
                sendJson(res, 200, {
                  ok: true,
                  credential: {
                    configured: true,
                    source: 'browser',
                    writable: false,
                    ...(engine.state.credential?.expired === true ? { expired: true } : {}),
                  },
                  browser: true,
                  account: account.id,
                })
                return
              }
              sendJson(res, 400, {
                ok: false,
                error: 'browser-managed',
                message: '默认账号由 headless-chrome-server 浏览器登录管理，无需填写 token',
              })
              return
            }
            const credentials = ctx.get('credentials')
            if (method === 'GET' || method === 'HEAD') {
              sendJson(res, 200, { ok: true, credential: await describeCredentialRef(account.tokenRef), account: account.id })
              return
            }
            if (credentials === undefined) {
              sendJson(res, 501, { ok: false, error: 'no-credential-service', message: '当前部署没有凭据服务，请改用环境变量 ' + account.tokenRef })
              return
            }
            if (method === 'PUT') {
              const body = await readJson(req)
              const token = typeof body.token === 'string' ? body.token.trim() : ''
              if (token === '') {
                sendJson(res, 400, { ok: false, error: 'empty-token', message: 'token 不能为空' })
                return
              }
              await credentials.set(account.tokenRef, token)
              const next = await engine.synchronize({ full: true })
              sendJson(res, 200, {
                ok: true,
                credential: await describeCredentialRef(account.tokenRef),
                state: next,
                account: account.id,
              })
              return
            }
            if (method === 'DELETE') {
              await credentials.unset(account.tokenRef)
              engine.state.credential = await describeCredentialRef(account.tokenRef)
              await engine.save()
              sendJson(res, 200, { ok: true, credential: engine.state.credential, account: account.id })
              return
            }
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

    /** Run one sync pass over every configured account. */
    const syncAll = async (full, trigger) => {
      const accounts = await readAccounts(config)
      for (const account of accounts) {
        if (disposed) return
        const record = await engineOf(account)
        await record.engine.synchronize({ full, ...(trigger === undefined ? {} : { trigger }) }).catch(() => {})
      }
    }

    void (async () => {
      // Always load every account first so /state can answer even when polling
      // is disabled.
      const accounts = await readAccounts(config)
      await Promise.all(accounts.map((account) => engineOf(account)))
      if (disposed || !config.enabled) return
      if (started) return
      started = true

      await Promise.all(accounts.map(async (account) => {
        const record = await engineOf(account)
        await record.engine.synchronize({ full: true }).catch(() => {})
        if (disposed) return
        // The credential store can still be loading when this plugin activates,
        // and a describe() against a half-loaded store throws — which would leave
        // a false "未配置" in the mirror. Re-check before trusting it.
        for (const delay of [3000, 9000]) {
          if (record.engine.state.credential.configured === true) break
          await new Promise((resolve) => setTimeout(resolve, delay))
          if (disposed) return
          await record.engine.synchronize({ full: true }).catch(() => {})
          if (disposed) return
        }
      }))
      if (disposed) return

      if (config.schedule === 'host') {
        // One writer by construction: only correct when this is the only instance.
        timers.push(
          setInterval(() => {
            void syncAll(false).catch(() => {})
          }, config.refreshMs),
          setInterval(() => {
            void syncAll(true).catch(() => {})
          }, config.summaryRefreshMs),
        )
        return
      }

      // cron mode: the system owns the clock. But a missing or broken crontab
      // must not leave a mirror frozen, so watch every account and take over
      // when its data goes stale — with a lock so several instances still sync
      // once. Accounts are re-read each round so one added from the settings
      // page is watched without a restart.
      timers.push(setInterval(() => {
        void (async () => {
          const now = await readAccounts(config)
          for (const account of now) {
            const record = await engineOf(account)
            const engine = record.engine
            await engine.reloadIfChanged()
            if (engine.staleness() < engine.staleAfter()) continue
            if (engine.state.credential?.configured !== true) continue
            if (!(await engine.claimSync())) continue
            await engine.synchronize({ full: engine.autoDepth(), trigger: 'watchdog' }).catch(() => {})
          }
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
