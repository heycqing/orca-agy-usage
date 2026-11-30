import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { buildStatusBarPayload, isUsageSnapshot, parseAgyUsageOutput } from './parser'
import type { DisplayMode, UsageSnapshot, UsageState } from './protocol'

const STORAGE_KEY = 'agyUsage.snapshot.v1'
const DISPLAY_MODE_KEY = 'agyUsage.displayMode.v1'
const STATUS_BAR_ID = 'agy-usage'
const COMMAND_REFRESH_ID = 'agyUsage.refresh'
const QUERY_TIMEOUT_MS = 18_000
const MAX_OUTPUT_BYTES = 512 * 1024

export interface WorkerDeps {
  fetchUsage?: (signal?: AbortSignal) => Promise<UsageSnapshot>
  autoFetchOnActivate?: boolean
}

function getExtraBinDirs(): string[] {
  const home = os.homedir()
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    return [
      path.join(localAppData, 'agy', 'bin'),
      path.join(home, '.gemini', 'antigravity-cli', 'bin'),
      path.join(home, '.local', 'bin')
    ]
  }
  return [
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.gemini', 'antigravity-cli', 'bin')
  ]
}

function parseRegValues(output: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const rawLine of output.split(/\r?\n/)) {
    const match = /^\s+([^\s]+)\s+REG_[A-Z_]+\s+(.+?)\s*$/.exec(rawLine)
    if (match) {
      result[match[1]] = match[2]
    }
  }
  return result
}

function readWindowsProxyVars(): Partial<Record<'HTTP_PROXY' | 'HTTPS_PROXY' | 'ALL_PROXY' | 'NO_PROXY', string>> {
  const found: Partial<Record<'HTTP_PROXY' | 'HTTPS_PROXY' | 'ALL_PROXY' | 'NO_PROXY', string>> = {}
  try {
    const envOut = execFileSync('reg', ['query', 'HKCU\\Environment'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 1500
    })
    const reg = parseRegValues(envOut)
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const) {
      const val = reg[key] || reg[key.toLowerCase()]
      if (val) found[key] = val
    }
  } catch {
    // ignore registry read failures
  }

  if (found.HTTP_PROXY || found.HTTPS_PROXY || found.ALL_PROXY) {
    return found
  }

  try {
    const inetOut = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 1500 }
    )
    const reg = parseRegValues(inetOut)
    if (reg.ProxyEnable === '0x1' && reg.ProxyServer) {
      const raw = reg.ProxyServer.trim()
      const url = /^https?:\/\/|^socks/i.test(raw) ? raw : `http://${raw}`
      found.HTTP_PROXY = url
      found.HTTPS_PROXY = url
    }
  } catch {
    // ignore registry read failures
  }
  return found
}

function readMacProxyVars(): Partial<Record<'HTTP_PROXY' | 'HTTPS_PROXY' | 'ALL_PROXY', string>> {
  const found: Partial<Record<'HTTP_PROXY' | 'HTTPS_PROXY' | 'ALL_PROXY', string>> = {}
  try {
    const out = execFileSync('scutil', ['--proxy'], {
      encoding: 'utf8',
      timeout: 1500
    })
    const map: Record<string, string> = {}
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/.exec(line)
      if (m) map[m[1]] = m[2]
    }
    if (map.HTTPEnable === '1' && map.HTTPProxy && map.HTTPPort) {
      found.HTTP_PROXY = `http://${map.HTTPProxy}:${map.HTTPPort}`
    }
    if (map.HTTPSEnable === '1' && map.HTTPSProxy && map.HTTPSPort) {
      found.HTTPS_PROXY = `http://${map.HTTPSProxy}:${map.HTTPSPort}`
    }
    if (map.SOCKSEnable === '1' && map.SOCKSProxy && map.SOCKSPort) {
      found.ALL_PROXY = `socks5://${map.SOCKSProxy}:${map.SOCKSPort}`
    }
  } catch {
    // ignore scutil errors
  }
  return found
}

/** Build child env with augmented PATH and normalized proxy variables for GUI-launched workers. */
export function buildChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH'
  const currentPath = env[pathKey] ?? ''
  const sep = path.delimiter
  const existing = currentPath.split(sep).filter(Boolean)
  const existingSet = new Set(
    existing.map((entry) => (process.platform === 'win32' ? entry.toLowerCase() : entry))
  )

  const additions: string[] = []
  for (const dir of getExtraBinDirs()) {
    const normalized = process.platform === 'win32' ? dir.toLowerCase() : dir
    if (!existingSet.has(normalized)) {
      existingSet.add(normalized)
      additions.push(dir)
    }
  }
  if (additions.length > 0) {
    env[pathKey] = [...additions, ...existing].join(sep)
  }

  const hasProxyInEnv = Boolean(
    env.HTTP_PROXY || env.http_proxy || env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy
  )
  if (!hasProxyInEnv) {
    const discovered =
      process.platform === 'win32'
        ? readWindowsProxyVars()
        : process.platform === 'darwin'
          ? readMacProxyVars()
          : {}
    for (const [k, v] of Object.entries(discovered)) {
      if (v && !env[k]) env[k] = v
    }
  }

  for (const upper of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'] as const) {
    const lower = upper.toLowerCase()
    const val = env[upper] || env[lower]
    if (val) {
      env[upper] = val
      env[lower] = val
    }
  }
  return env
}

/** Prefer direct `agy.exe` / `agy` binary path to avoid shell wrapper overhead or stdin waits. */
export function resolveAgyExecutable(): string {
  const home = os.homedir()
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'),
          path.join(home, '.gemini', 'antigravity-cli', 'bin', 'agy.exe')
        ]
      : [
          path.join(home, '.local', 'bin', 'agy'),
          '/opt/homebrew/bin/agy',
          '/usr/local/bin/agy'
        ]

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return 'agy'
}

function killChildTree(child: ChildProcess): void {
  try {
    child.kill('SIGTERM')
  } catch {
    // ignore
  }
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        detached: true
      })
      killer.unref()
    } catch {
      // ignore
    }
  }
}

function runAgyCli(signal?: AbortSignal): Promise<UsageSnapshot> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('查询已取消'))
      return
    }

    const executable = resolveAgyExecutable()
    const child = spawn(executable, ['-p', '/usage', '--output-format', 'json'], {
      cwd: os.homedir(),
      env: buildChildEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })

    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false

    const finish = (err: Error | null, snapshot?: UsageSnapshot) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve(snapshot!)
    }

    const onAbort = () => {
      killChildTree(child)
      finish(new Error('查询已取消'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      killChildTree(child)
      finish(new Error(`agy 查询超时 (${Math.round(QUERY_TIMEOUT_MS / 1000)}s)`))
    }, QUERY_TIMEOUT_MS)

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString()
      }
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString()
      }
    })

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        finish(new Error(`未找到 agy 可执行文件 (${executable})`))
      } else {
        finish(new Error(`启动 agy 失败: ${err.message}`))
      }
    })

    child.on('close', (code) => {
      if (settled || timedOut) return
      if (code !== 0) {
        const detail = stderr.trim() || stdout.trim() || `exit code ${code}`
        finish(new Error(`agy 执行失败 (${code}): ${detail.slice(0, 160)}`))
        return
      }
      try {
        finish(null, parseAgyUsageOutput(stdout, Date.now()))
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)))
      }
    })
  })
}

let activeController: AbortController | null = null

export function activateWithDeps(orca: OrcaWorkerApi, deps: WorkerDeps = {}): void {
  const fetchUsage = deps.fetchUsage ?? runAgyCli
  const autoFetchOnActivate =
    deps.autoFetchOnActivate ?? !process.env.ORCA_PLUGIN_TEST_ROOT

  let state: UsageState = {
    loading: false,
    snapshot: null,
    lastAttemptAt: null,
    error: null,
    displayMode: 'remaining'
  }
  let inFlight: Promise<UsageState> | null = null

  async function syncUi(next: UsageState): Promise<void> {
    state = next
    const bar = buildStatusBarPayload(next)
    if (orca.host.has('statusBar.update')) {
      try {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ID,
          text: bar.text,
          icon: bar.icon,
          tone: bar.tone,
          tooltip: bar.tooltip
        })
      } catch (err) {
        orca.log(`statusBar.update failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    orca.panels.post('usage.updated', next)
  }

  async function refreshUsage(trigger: 'startup' | 'command' | 'panel'): Promise<UsageState> {
    // Re-entrancy guard: ignore duplicate clicks while a query is already in flight.
    if (inFlight) {
      orca.log(`refresh ignored (${trigger}): query already in flight`)
      return inFlight
    }

    const controller = new AbortController()
    activeController = controller
    const attemptAt = Date.now()

    inFlight = (async () => {
      await syncUi({
        ...state,
        loading: true,
        lastAttemptAt: attemptAt,
        error: null
      })

      try {
        const snapshot = await fetchUsage(controller.signal)
        try {
          await orca.storage.set(STORAGE_KEY, snapshot as unknown as Parameters<typeof orca.storage.set>[1])
        } catch (err) {
          orca.log(`storage.set warning: ${err instanceof Error ? err.message : String(err)}`)
        }
        const okState: UsageState = {
          loading: false,
          snapshot,
          lastAttemptAt: attemptAt,
          error: null,
          displayMode: state.displayMode
        }
        await syncUi(okState)
        orca.log(`usage refreshed via ${trigger}`)
        return okState
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const errState: UsageState = {
          loading: false,
          snapshot: state.snapshot,
          lastAttemptAt: attemptAt,
          error: message,
          displayMode: state.displayMode
        }
        await syncUi(errState)
        orca.log(`usage refresh error (${trigger}): ${message}`)
        return errState
      } finally {
        if (activeController === controller) {
          activeController = null
        }
        inFlight = null
      }
    })()

    return inFlight
  }

  orca.commands.register(COMMAND_REFRESH_ID, async () => {
    const next = await refreshUsage('command')
    return buildStatusBarPayload(next).text
  })

  orca.panels.handle('usage.get', async () => state)
  orca.panels.handle('usage.refresh', async () => refreshUsage('panel'))
  orca.panels.handle('usage.setDisplayMode', async (input) => {
    const mode: DisplayMode = input?.mode === 'used' ? 'used' : 'remaining'
    try {
      await orca.storage.set(DISPLAY_MODE_KEY, mode)
    } catch {
      // ignore storage errors
    }
    const next: UsageState = { ...state, displayMode: mode }
    await syncUi(next)
    return next
  })

  void (async () => {
    let savedMode: DisplayMode = 'remaining'
    try {
      const modeVal = await orca.storage.get(DISPLAY_MODE_KEY)
      if (modeVal === 'used' || modeVal === 'remaining') {
        savedMode = modeVal
      }
    } catch {
      // ignore
    }

    try {
      const cached = await orca.storage.get(STORAGE_KEY)
      if (isUsageSnapshot(cached) && !state.snapshot && !inFlight) {
        await syncUi({
          loading: false,
          snapshot: cached,
          lastAttemptAt: cached.fetchedAt,
          error: null,
          displayMode: savedMode
        })
      } else if (savedMode !== state.displayMode) {
        await syncUi({ ...state, displayMode: savedMode })
      }
    } catch {
      // ignore cache read errors
    }

    if (autoFetchOnActivate) {
      void refreshUsage('startup')
    }
  })()
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWithDeps(orca)
}

export function deactivate(): void {
  activeController?.abort()
  activeController = null
}
