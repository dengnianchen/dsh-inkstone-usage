#!/usr/bin/env node
/**
 * One-shot sync for dsh-inkstone-usage — the entry system cron calls.
 *
 * It syncs **every account** in the registry (`<dataDir>/accounts.json`, the
 * same file the settings page maintains) unless `--account` narrows it down.
 * With no registry yet, that is just the legacy single account using
 * `--token-ref` / `$DSH_HOME/inkstone-usage`.
 *
 * Run it every 5 minutes, for example:
 *
 *   # crontab -e  (as the user that runs DSH)
 *   *​/5 * * * * /usr/bin/env node <此行见下方命令> >> ~/.dsh/inkstone-usage/sync.log 2>&1
 *
 * Get the exact path of this script once the bundle is installed:
 *
 *   readlink -f ~/.dsh/profiles/web/node_modules/@dyapple/dsh-inkstone-usage
 *
 * This script is the same engine the Host plugin uses, so whichever process
 * writes `state.json`, the merge rules are identical. Each account's token is
 * read from the DSH credential store (`<DSH_HOME>/.credentials.yaml`, the
 * reference stored with the account) and falls back to that environment
 * variable.
 *
 * Exit codes: 0 synced, 1 at least one account failed (network / API),
 * 2 no account had a credential.
 *
 * Flags:
 *   --data-dir <dir>      mirror directory (default <DSH_HOME>/inkstone-usage)
 *   --base-url <url>      console origin override
 *   --chrome-server-module <path>  headless-chrome-server client module
 *   --browser-app <name>  headless-chrome-server app for browser-managed accounts
 *   --token-ref <name>    credential reference of the default account
 *                         (default INKSTONE_UAA_TOKEN)
 *   --history-days <n>    days in the range summary (7–31, default 14)
 *   --account <id>        sync only this account id (default: all)
 *   --mode <m>            auto (default) | full | incremental
 *                         `auto` runs the cheap sync (balance / windows /
 *                         packages) unless the last full sync is older than
 *                         `summaryRefreshMs`, so a 1-minute crontab costs two
 *                         requests a minute and still refreshes summaries and
 *                         request rows every five.
 *   --quiet               print nothing on success
 *   --json                print `[{id, name, state}]` as JSON
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createEngine, resolveConfig } from '../lib/sync.mjs'
import { accountConfigOf, readAccounts } from '../lib/accounts.mjs'
import { loadChromeServerClient } from '../lib/browser.mjs'

/** Parse `--flag value` pairs plus boolean switches. */
function parseArgs(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    if (key === 'quiet' || key === 'json') {
      out[key] = true
      continue
    }
    if (key === 'full' || key === 'incremental') {
      out.mode = key
      continue
    }
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) continue
    out[key] = value
    index += 1
  }
  return out
}

/**
 * Read one credential reference out of the DSH credential store.
 * The file is a small YAML document written by dsh-credentials; the `refs:`
 * block holds `NAME: value` pairs, optionally quoted.
 * @param {string} dshHome - the DSH home directory.
 * @param {string} ref - reference name to look up.
 * @returns {Promise<string|undefined>} the stored value.
 */
async function tokenFromStore(dshHome, ref) {
  let text
  try {
    text = await readFile(join(dshHome, '.credentials.yaml'), 'utf8')
  } catch {
    return undefined
  }
  const lines = text.split(/\r?\n/)
  let inRefs = false
  for (const raw of lines) {
    if (/^refs:\s*$/.test(raw)) {
      inRefs = true
      continue
    }
    if (inRefs && /^\S/.test(raw)) {
      // Left the refs block.
      inRefs = false
    }
    if (!inRefs) continue
    const match = raw.match(/^\s+([A-Za-z0-9_]+):\s*(.+?)\s*$/)
    if (match === null || match[1] !== ref) continue
    let value = match[2]
    if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
      value = value.slice(1, -1)
    }
    return value === '' ? undefined : value
  }
  return undefined
}

const args = parseArgs(process.argv.slice(2))
const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')

const baseConfig = resolveConfig({
  dataDir: args['data-dir'] ?? join(dshHome, 'inkstone-usage'),
  baseUrl: args['base-url'],
  tokenRef: args['token-ref'],
  historyDays: args['history-days'],
  chromeServerModule: args['chrome-server-module'],
  browserApp: args['browser-app'],
})

const allAccounts = await readAccounts(baseConfig)
const accounts = args.account === undefined
  ? allAccounts
  : allAccounts.filter((account) => account.id === args.account)
if (accounts.length === 0) {
  process.stderr.write(`[inkstone] 没有这个账号：${args.account}\n`)
  process.exit(1)
}

/** Run one account with its own config, credential and mirror. */
async function syncAccount(account) {
  const config = accountConfigOf(baseConfig, account)
  const isBrowser = account.auth === 'browser'
  const client = isBrowser ? await loadChromeServerClient(config.chromeServerModule) : undefined
  const engine = createEngine({
    config,
    tokenOf: isBrowser
      ? undefined
      : async () => {
          const stored = await tokenFromStore(dshHome, account.tokenRef)
          if (stored !== undefined) return stored
          const ambient = process.env[account.tokenRef]
          return typeof ambient === 'string' && ambient !== '' ? ambient : undefined
        },
    describeCredential: isBrowser
      ? async () => ({ configured: true, source: 'browser', writable: false })
      : async () => {
          const stored = await tokenFromStore(dshHome, account.tokenRef)
          if (stored !== undefined) return { configured: true, source: 'file', writable: true }
          return { configured: process.env[account.tokenRef] !== undefined, source: 'environment', writable: false }
        },
    ...(isBrowser ? { browserClient: async () => client } : {}),
    log: args.quiet === true ? undefined : (message) => process.stdout.write(`[inkstone] ${account.name}: ${message}\n`),
  })
  await engine.load()

  // Decide the sync depth. `auto` keeps the Host's two-interval behaviour while
  // living inside a single crontab line: cheap runs in between, full ones on the
  // summary cadence.
  const requestedMode = args.mode ?? 'auto'
  const full = requestedMode === 'full'
    ? true
    : requestedMode === 'incremental'
      ? false
      : engine.autoDepth()
  const state = await engine.synchronize({ full, trigger: 'cron' })
  return { id: account.id, name: account.name, tokenRef: account.tokenRef, full, state }
}

const results = []
for (const account of accounts) {
  results.push(await syncAccount(account))
}

const missing = results.filter((result) => result.state.lastSync?.kind === 'no-credential')
const failed = results.filter((result) => result.state.lastSync?.ok !== true && result.state.lastSync?.kind !== 'no-credential')

if (args.json === true) {
  process.stdout.write(`${JSON.stringify(results)}\n`)
} else if (args.quiet !== true) {
  for (const result of results) {
    const state = result.state
    const balance = state.balance?.remainingCredits
    process.stdout.write(
      `[inkstone] ${result.name}${accounts.length > 1 && result.id !== undefined ? `（${result.id}）` : ''} · `
      + `${result.full ? '全量' : '增量'}同步 · 剩余 ${balance === null || balance === undefined ? '—' : balance} 墨点`
      + `，今日 ${state.today?.consumedCredits ?? '—'}，请求 ${state.today?.requestCount ?? '—'}，`
      + `同步于 ${new Date(state.lastSync?.at ?? Date.now()).toLocaleString('zh-CN')}\n`,
    )
  }
}

for (const result of missing) {
  // The token lives in the credential store of ONE DSH home. A cron entry that
  // points at a different DSH_HOME finds nothing, so name the exact place to
  // look instead of only reporting the symptom.
  process.stderr.write(
    `[inkstone] ${result.name}（${result.id}）没有找到凭据 ${result.tokenRef}\n`
    + `  1) 打开使用这个 DSH_HOME 的 DSH 页面 → 设置 → 端砚墨点 → 为该账号填入 uaa-token\n`
    + `  2) 或临时：export <tokenRef>=...\n`
    + `  当前查询的凭据文件：${join(dshHome, '.credentials.yaml')}\n`
    + `  注意：INKSTONE_API_KEY 之类是模型调用用的 sk- key，不能当这里的 token。\n`,
  )
}
for (const result of failed) {
  process.stderr.write(`[inkstone] ${result.name}（${result.id}）同步失败：${result.state.lastSync?.message ?? '未知原因'}\n`)
}

if (missing.length === results.length) process.exit(2)
if (failed.length > 0) process.exit(1)
process.exit(0)
