/**
 * Shared client loader for headless-chrome-server.
 *
 * The browser service owns the Chrome profile and login state; the plugin and
 * the cron sync only talk to its local HTTP interface. No cookie or token is
 * read, stored, or exported by this module.
 */

import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** Default path of the headless-chrome-server ESM client. */
export const DEFAULT_CHROME_SERVER_MODULE = '~/.local/lib/headless-chrome-server/client.mjs'

/** Default headless-chrome-server app name for the Inkstone console. */
export const DEFAULT_BROWSER_APP = 'inkstone'

/** @param {unknown} value - configured path, possibly starting with ~. @returns {string} expanded path. */
export function expandHome(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return ''
  if (text === '~') return homedir()
  if (text.startsWith('~/')) return path.join(homedir(), text.slice(2))
  return text
}

const clients = new Map()

/**
 * Load the headless-chrome-server client module once per path.
 * @param {string} [modulePath] - path to client.mjs (supports ~).
 * @returns {Promise<object>} client instance.
 */
export async function loadChromeServerClient(modulePath = DEFAULT_CHROME_SERVER_MODULE) {
  const abs = expandHome(modulePath || DEFAULT_CHROME_SERVER_MODULE)
  if (!clients.has(abs)) {
    const promise = import(pathToFileURL(abs).href)
      .then((mod) => mod.client ?? mod.createClient?.() ?? mod.default)
      .then((client) => {
        if (client === null || client === undefined) {
          throw new Error(`模块没有导出 headless-chrome-server 客户端：${abs}`)
        }
        return client
      })
      .catch((error) => {
        clients.delete(abs)
        throw new Error(`无法加载 headless-chrome-server 客户端（${abs}）：${error?.message ?? error}`)
      })
    clients.set(abs, promise)
  }
  return clients.get(abs)
}
