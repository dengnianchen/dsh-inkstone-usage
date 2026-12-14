#!/usr/bin/env node
/**
 * One-shot sync for dsh-inkstone-usage — the entry system cron calls.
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
 * writes `state.json`, the merge rules are identical. It reads the token from
 * the DSH credential store (`<DSH_HOME>/.credentials.yaml`, the reference named
 * by `--token-ref`) and falls back to that environment variable.
 *
 * Exit codes: 0 synced, 1 sync failed (network / API), 2 no credential.
 *
 * Flags:
 *   --data-dir <dir>      mirror directory (default <DSH_HOME>/inkstone-usage)
 *   --base-url <url>      console origin override
 *   --token-ref <name>    credential reference (default INKSTONE_UAA_TOKEN)
 *   --history-days <n>    days in the range summary (7–31, default 14)
 *   --mode <m>            auto (default) | full | incremental
 *                         `auto` runs the cheap sync (balance / windows /
 *                         packages) unless the last full sync is older than
 *                         `summaryRefreshMs`, so a 1-minute crontab costs two
 *                         requests a minute and still refreshes summaries and
 *                         request rows every five.
 *   --quiet               print nothing on success
 *   --json                print the resulting state as JSON
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createEngine, InkstoneError, resolveConfig } from '../lib/sync.mjs'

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

const config = resolveConfig({
  dataDir: args['data-dir'] ?? join(dshHome, 'inkstone-usage'),
  baseUrl: args['base-url'],
  tokenRef: args['token-ref'],
  historyDays: args['history-days'],
})

const tokenOf = async () => {
  const stored = await tokenFromStore(dshHome, config.tokenRef)
  if (stored !== undefined) return stored
  const ambient = process.env[config.tokenRef]
  return typeof ambient === 'string' && ambient !== '' ? ambient : undefined
}

const engine = createEngine({
  config,
  tokenOf,
  describeCredential: async () => {
    const stored = await tokenFromStore(dshHome, config.tokenRef)
    if (stored !== undefined) return { configured: true, source: 'file', writable: true }
    return { configured: process.env[config.tokenRef] !== undefined, source: 'environment', writable: false }
  },
  log: args.quiet === true ? undefined : (message) => process.stdout.write(`[inkstone] ${message}\n`),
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

if (args.json === true) {
  process.stdout.write(`${JSON.stringify(state)}\n`)
} else if (args.quiet !== true) {
  const balance = state.balance?.remainingCredits
  process.stdout.write(
    `[inkstone] ${full ? '全量' : '增量'}同步 · 剩余 ${balance === null || balance === undefined ? '—' : balance} 墨点`
    + `，今日 ${state.today?.consumedCredits ?? '—'}，请求 ${state.today?.requestCount ?? '—'}，`
    + `同步于 ${new Date(state.lastSync?.at ?? Date.now()).toLocaleString('zh-CN')}\n`,
  )
}

if (state.lastSync?.kind === 'no-credential') {
  // The token lives in the credential store of ONE DSH home. A cron entry that
  // points at a different DSH_HOME finds nothing, so name the exact place to
  // look instead of only reporting the symptom.
  process.stderr.write(
    `[inkstone] 在 ${dshHome} 里没有找到凭据 ${config.tokenRef}\n`
    + `  1) 打开使用这个 DSH_HOME 的 DSH 页面 → 设置 → 端砚墨点 → 填入 uaa-token\n`
    + `  2) 或临时：export ${config.tokenRef}=...\n`
    + `  当前查询的凭据文件：${join(dshHome, '.credentials.yaml')}\n`
    + `  注意：INKSTONE_API_KEY 之类是模型调用用的 sk- key，不能当这里的 token。\n`,
  )
  process.exit(2)
}
if (state.lastSync?.ok !== true) {
  process.stderr.write(`[inkstone] 同步失败：${state.lastSync?.message ?? '未知原因'}\n`)
  process.exit(1)
}
process.exit(0)