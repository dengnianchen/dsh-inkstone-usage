/**
 * Account registry for dsh-inkstone-usage.
 *
 * One DSH installation can watch several 端砚 accounts. Each account has its
 * own credential reference (tokenRef), its own mirror directory
 * (`dataDir/accounts/<id>` — except the original default account, which keeps
 * using `dataDir` itself so existing mirrors need no migration) and a
 * `sidebar` flag deciding whether it appears in the left summary widget.
 *
 * The registry lives next to the default account's state file and is written
 * only by the Host plugin (settings page); `bin/sync.mjs` reads it so cron
 * refreshes every configured account.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Registry schema version, stored so a future format change can migrate. */
export const ACCOUNTS_VERSION = 1

/** The original account: keeps the pre-multi-account data directory. */
export const DEFAULT_ACCOUNT_ID = 'default'

const ACCOUNTS_FILE = 'accounts.json'

/** Path of the registry file for one config. */
export function accountsFileOf(config) {
  return join(config.dataDir, ACCOUNTS_FILE)
}

/** The account that represents the single-account layout from before. */
export function defaultAccountOf(config) {
  // The default account is logged in through headless-chrome-server; it does
  // not use a manually pasted uaa-token. `tokenRef` is kept for compatibility
  // with older registries/mirrors.
  return { id: DEFAULT_ACCOUNT_ID, name: '主账号', tokenRef: config.tokenRef, sidebar: true, auth: 'browser' }
}

const text = (value) => (typeof value === 'string' ? value.trim() : '')

/**
 * Read the registry. A missing or malformed file means the legacy single
 * account, so existing installations keep working without any setup.
 * @param {ReturnType<import('./sync.mjs').resolveConfig>} config - resolved config.
 * @returns {Promise<Array<{id: string, name: string, tokenRef: string, sidebar: boolean, auth: 'browser'|'token'}>>} accounts, default first.
 */
export async function readAccounts(config) {
  let list = []
  try {
    const parsed = JSON.parse(await readFile(accountsFileOf(config), 'utf8'))
    if (Array.isArray(parsed?.accounts)) list = parsed.accounts
  } catch {
    // Missing or unreadable: the legacy single account.
  }

  const accounts = []
  const seen = new Set()
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object') continue
    const id = text(raw.id)
    const tokenRef = text(raw.tokenRef)
    if (id === '' || tokenRef === '' || seen.has(id) || seen.has(tokenRef)) continue
    seen.add(id)
    seen.add(tokenRef)
    accounts.push({
      id,
      name: text(raw.name) || tokenRef,
      tokenRef,
      sidebar: raw.sidebar !== false,
      auth: id === DEFAULT_ACCOUNT_ID ? 'browser' : 'token',
    })
  }

  const fallback = defaultAccountOf(config)
  const at = accounts.findIndex((account) => account.id === DEFAULT_ACCOUNT_ID)
  if (at === -1) {
    accounts.unshift(fallback)
  } else {
    // The default account always uses the configured tokenRef, so a profile
    // that renamed `config.tokenRef` is not stuck with the old reference.
    accounts[at] = { ...accounts[at], tokenRef: fallback.tokenRef, auth: 'browser' }
  }
  return accounts
}

/** Write the registry atomically (tmp + rename). */
export async function writeAccounts(config, accounts) {
  await mkdir(config.dataDir, { recursive: true })
  const file = accountsFileOf(config)
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify({ version: ACCOUNTS_VERSION, accounts }, null, 2), 'utf8')
  await rename(tmp, file)
}

/** Mirror directory of one account. */
export function accountDataDirOf(config, account) {
  return account.id === DEFAULT_ACCOUNT_ID
    ? config.dataDir
    : join(config.dataDir, 'accounts', account.id)
}

/** Engine config for one account (its own directory and credential reference). */
export function accountConfigOf(config, account) {
  return { ...config, tokenRef: account.tokenRef, dataDir: accountDataDirOf(config, account) }
}

/** A credential reference that is not taken by an existing account. */
export function nextTokenRef(accounts, base = 'INKSTONE_UAA_TOKEN') {
  const used = new Set(accounts.map((account) => account.tokenRef))
  if (!used.has(base)) return base
  for (let index = 2; ; index += 1) {
    const ref = `${base}_${index}`
    if (!used.has(ref)) return ref
  }
}

/** Opaque, URL-safe account id for a newly added account. */
export function newAccountId() {
  return `acc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}
