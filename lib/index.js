/**
 * dsh-power-menu — host half (Windows).
 *
 * Adds loopback-only HTTP routes used by the client-side power menu, and one
 * system-prompt section telling the model not to offer to restart the app:
 *
 *   POST /api/dsh-power-menu/shutdown        — quit the whole desktop app
 *   POST /api/dsh-power-menu/restart         — quit, then relaunch the app
 *   POST /api/dsh-power-menu/restart-delayed — quit now, relaunch in N minutes
 *   POST /api/dsh-power-menu/schedule        — {action, minutes}: act after N minutes
 *   POST /api/dsh-power-menu/cancel          — drop the waiting schedule
 *   GET  /api/dsh-power-menu/health          — whether this is the desktop build
 *   GET  /api/dsh-power-menu/plan            — target/refusal report, no side effects
 *   GET  /api/dsh-power-menu/config          — default minutes, config path, schedule
 *   GET  /api/dsh-power-menu/bundles         — per-plugin client bundle revisions
 *
 * The host process is a child of the Electron main process in the desktop
 * build, so it cannot call app.quit() / app.relaunch() itself. The handoff is
 * performed by a detached helper (lib/helper.cjs) which signals only the
 * Electron main process so the host runs its own graceful shutdown.
 */
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-power-menu'
export const inject = ['webServer', 'systemPrompt', 'agents']

const BASE = '/api/dsh-power-menu'
const HELPER = fileURLToPath(new URL('./helper.cjs', import.meta.url))
// Its own state directory: installing this alongside the original must not share logs/handoffs.
const STATE_DIR = join(homedir(), '.dsh', 'dsh-power-menu')
const LOG_PATH = join(STATE_DIR, 'power-menu.log')
const CONFIG_PATH = join(STATE_DIR, 'config.json')
const DEFAULT_DELAYED_RESTART_MINUTES = 10
const MAX_DELAYED_RESTART_MINUTES = 24 * 60
// Cap custom system-prompt text to avoid blowing the prompt budget.
const MAX_GUIDANCE_CHARS = 2000

const POWER_MENU_GUIDANCE = [
  'DSH 桌面应用的重启与关闭由用户自己通过界面右上角的电源菜单完成。',
  '不要询问用户是否需要重启或关闭 DSH，也不要主动提议这样做。',
].join('')

const LOOPBACK_REMOTE_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', '::1', '[::1]', 'localhost'])
const SHELL_IMAGES = new Set(['cmd.exe', 'powershell.exe', 'pwsh.exe', 'conhost.exe', 'node.exe', 'node'])

/** At-most-once latch: restart and shutdown both end this process. */
let pending = null
/** The helper that owns the current immediate transition latch. */
let pendingHelper = null
/** 已排定的定时动作（等待中的 helper）。宿主一死就没了，正好等于"定时作废"。 */
let scheduled = null
/** The waiting helper child process owning `scheduled`, kept separate from `pendingHelper`. */
let scheduledHelper = null
/** 最近一次 helper 自己写下的结果（成功 / 失败原因），给客户端回写状态用。 */
let lastResult = null

/** Cache of `dir -> { sig, name, rel }` so unchanged package.json files skip readFile + JSON.parse. */
const pkgMetaCache = new Map()
/** Coalesce concurrent /bundles scans so focus/visibility/interval/Ctrl+R share one disk walk. */
let inFlightBundleScan = null
/** Cache of parsed config.json keyed by `mtimeMs:ctimeMs:size`. */
let configCache = null

function statSig(info) {
  return `${String(info.mtimeMs)}:${String(info.ctimeMs)}:${String(info.size)}`
}

/** `exports["./client"]`, accepting the string and one-level conditional forms. */
function clientEntryOf(pkg) {
  const exportsField = pkg !== null && typeof pkg === 'object' ? pkg.exports : undefined
  if (exportsField === null || typeof exportsField !== 'object') return null
  const client = exportsField['./client']
  if (typeof client === 'string') return client
  if (client !== null && typeof client === 'object' && typeof client.default === 'string') return client.default
  return null
}

/**
 * Scan every installed plugin's client bundle revision (`mtimeMs:size`).
 *
 * Uses async fs + parallel scoped readdir + package.json metadata caching by
 * stat signature + in-flight scan coalescing so frequent /bundles checks do
 * not block the host event loop or re-read unchanged package manifests.
 *
 * Returns null when the profile's node_modules cannot be located.
 */
async function scanClientBundleRevisions() {
  const root = join(process.cwd(), 'node_modules')
  let top
  try {
    top = await readdir(root, { withFileTypes: true })
  } catch {
    return null
  }

  const dirs = []
  const scopedDirs = []
  for (const entry of top) {
    if (entry.name.startsWith('.')) continue
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const full = join(root, entry.name)
    if (entry.name.startsWith('@')) scopedDirs.push({ name: entry.name, full })
    else dirs.push(full)
  }

  const scopedLists = await Promise.all(scopedDirs.map(async ({ full }) => {
    try {
      const inner = await readdir(full, { withFileTypes: true })
      const out = []
      for (const entry of inner) {
        if (entry.isDirectory() || entry.isSymbolicLink()) out.push(join(full, entry.name))
      }
      return out
    } catch {
      return []
    }
  }))
  for (const list of scopedLists) dirs.push(...list)

  const seenDirs = new Set(dirs)
  for (const cachedDir of pkgMetaCache.keys()) {
    if (!seenDirs.has(cachedDir)) pkgMetaCache.delete(cachedDir)
  }

  const rows = await Promise.all(dirs.map(async (dir) => {
    try {
      const pkgPath = join(dir, 'package.json')
      const pkgInfo = await stat(pkgPath)
      const sig = statSig(pkgInfo)
      let meta = pkgMetaCache.get(dir)
      if (!meta || meta.sig !== sig) {
        const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
        meta = {
          sig,
          name: typeof pkg.name === 'string' ? pkg.name : basename(dir),
          rel: clientEntryOf(pkg),
        }
        pkgMetaCache.set(dir, meta)
      }
      if (meta.rel === null) return null
      const info = await stat(join(dir, meta.rel))
      return {
        name: meta.name,
        rev: `${String(info.mtimeMs)}:${String(info.size)}`,
      }
    } catch {
      pkgMetaCache.delete(dir)
      return null
    }
  }))

  const out = rows.filter((row) => row !== null)
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return out
}

function clientBundleRevisions() {
  if (inFlightBundleScan === null) {
    inFlightBundleScan = scanClientBundleRevisions().finally(() => {
      inFlightBundleScan = null
    })
  }
  return inFlightBundleScan
}

function note(line) {
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* diagnostics must never break the action */
  }
}

function json(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

function requireMethod(req, res, method) {
  if (req.method === method) return true
  json(res, 405, { ok: false, error: 'method not allowed' })
  return false
}

function requireTrusted(req, res, label) {
  if (trusted(req)) return true
  note(`forbidden: ${label} origin=${JSON.stringify(req.headers.origin ?? null)} host=${JSON.stringify(req.headers.host ?? null)} sec=${JSON.stringify(req.headers['sec-fetch-site'] ?? null)}`)
  json(res, 403, { ok: false, error: 'forbidden: untrusted power request' })
  return false
}

/**
 * Query a single WMI Win32_Process property of the parent (Electron main) process.
 * Returns null if the parent PID is invalid or PowerShell/WMI fails.
 */
function queryParentProcessProperty(property) {
  const mainPid = process.ppid
  if (!Number.isInteger(mainPid) || mainPid <= 1) return null
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${String(mainPid)}").${property}`,
      ],
      { encoding: 'utf8', timeout: 4000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim()
    return out === '' ? null : out
  } catch {
    return null
  }
}

/**
 * 判断父进程到底是不是桌面版主程序（纯函数，便于测试）。
 *
 * 判据按可靠性排序：
 *   1. 非 ELECTRON_RUN_AS_NODE=1 → 不是；
 *   2. 桌面版给子进程带了 `DSH_DESKTOP_NODE_EXECUTABLE` → 是；
 *   3. 父进程是 cmd/powershell/node 这类壳 → 不是；
 *   4. 父进程镜像与本进程 exe 同名 → 是；
 *   5. 镜像名不同 → 不是；
 *   6. 查不到（WMI 不可用）→ 保持现状，不因为查不到就废掉插件。
 */
export function parentIsDesktopApp(input = {}) {
  if (input.electronRunAsNode !== '1') return false
  if (typeof input.marker === 'string' && input.marker !== '') return true
  if (typeof input.parentImage !== 'string' || input.parentImage === '') return true
  const parent = basename(input.parentImage).toLowerCase()
  const self = basename(String(input.selfExe ?? '')).toLowerCase()
  if (SHELL_IMAGES.has(parent)) return false
  if (self === '') return true
  return parent === self
}

/** Evaluated once at module load: cheap env checks run before WMI fallback. */
const PARENT_IS_DESKTOP_APP = (() => {
  const electronRunAsNode = process.env.ELECTRON_RUN_AS_NODE
  if (electronRunAsNode !== '1') return false
  const marker = process.env.DSH_DESKTOP_NODE_EXECUTABLE
  if (typeof marker === 'string' && marker !== '') return true
  return parentIsDesktopApp({
    electronRunAsNode,
    marker,
    parentImage: queryParentProcessProperty('ExecutablePath'),
    selfExe: process.execPath,
  })
})()

/** Whether this host is the desktop build's child (Electron main as parent). */
function desktopTarget() {
  if (!PARENT_IS_DESKTOP_APP) return null
  const mainPid = process.ppid
  if (!Number.isInteger(mainPid) || mainPid <= 1) return null
  const exe = process.execPath
  if (typeof exe !== 'string' || exe === '') return null
  const base = basename(exe).toLowerCase()
  // A plugin-spawned node.exe inherits ELECTRON_RUN_AS_NODE=1; never mistake it for DSH.
  if (base === 'node.exe' || base === 'node') return null
  return { mainPid, exe, hostPid: process.pid }
}

/**
 * Split one Windows process command line into argv tokens, honouring double quotes.
 */
export function splitCommandLine(commandLine) {
  const text = String(commandLine ?? '')
  const tokens = []
  let buffer = ''
  let quoted = false
  for (const char of text) {
    if (char === '"') {
      quoted = !quoted
      continue
    }
    if (!quoted && (char === ' ' || char === '\t')) {
      if (buffer !== '') {
        tokens.push(buffer)
        buffer = ''
      }
      continue
    }
    buffer += char
  }
  if (buffer !== '') tokens.push(buffer)
  return tokens
}

/**
 * Extract only `--user-data-dir` from the main process command line so isolated
 * homes keep their own single-instance lock without replaying Chromium internals.
 */
export function userDataDirFrom(commandLine) {
  const tokens = splitCommandLine(commandLine)
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === '--user-data-dir') {
      const value = tokens[index + 1]
      if (typeof value === 'string' && value !== '' && !value.startsWith('--')) return value
      continue
    }
    if (/^--user-data-dir=/iu.test(token)) {
      const value = token.slice('--user-data-dir='.length)
      if (value !== '') return value
    }
  }
  return undefined
}

/**
 * Extra argv a relaunched instance must be given so it stays on the same home.
 */
export function relaunchArgsForThisHome() {
  const dir = userDataDirFrom(queryParentProcessProperty('CommandLine'))
  return dir === undefined ? [] : [`--user-data-dir=${dir}`]
}

function resolvePort(ctx) {
  try {
    const port = ctx.webServer?.port
    if (Number.isInteger(port) && port > 0) return port
  } catch {
    /* fall through */
  }
  try {
    const address = ctx.webServer?.server?.address?.()
    if (address !== null && typeof address === 'object' && Number.isInteger(address.port) && address.port > 0) {
      return address.port
    }
  } catch {
    /* fall through */
  }
  return null
}

/** Read a small JSON request body (default 4 KB limit). */
function readJsonBody(req, limit = 4096) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      resolve(value)
    }
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        finish(null)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) return finish({})
      try {
        finish(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        finish(null)
      }
    })
    req.on('error', () => finish(null))
    req.on('aborted', () => finish(null))
    req.on('close', () => finish(null))
  })
}

/**
 * Fence destructive routes to loopback socket + loopback Host + no cross-site
 * fetch + matching Origin host:port (allowing absent Origin and `dsh-app:`).
 */
function trusted(req) {
  if (!LOOPBACK_REMOTE_ADDRESSES.has(req.socket?.remoteAddress)) return false
  const { host, origin, 'sec-fetch-site': secFetchSite } = req.headers
  if (typeof host !== 'string') return false
  let hostUrl
  try {
    hostUrl = new URL(`http://${host}`)
  } catch {
    return false
  }
  if (!LOOPBACK_HOSTNAMES.has(hostUrl.hostname)) return false
  if (secFetchSite === 'cross-site') return false
  if (origin === undefined) return true
  if (typeof origin !== 'string' || origin === 'null') return false
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

function isValidMinutes(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_DELAYED_RESTART_MINUTES
}

function normalizeConfig(parsed) {
  const source = parsed !== null && typeof parsed === 'object' ? parsed : {}
  const delayedRestartMinutes = isValidMinutes(source.delayedRestartMinutes)
    ? source.delayedRestartMinutes
    : DEFAULT_DELAYED_RESTART_MINUTES
  const restartGuidance = source.restartGuidance !== false
  const rawText = typeof source.restartGuidanceText === 'string' ? source.restartGuidanceText.trim() : ''
  if (rawText.length > MAX_GUIDANCE_CHARS) {
    note(`config: restartGuidanceText truncated from ${String(rawText.length)} to ${String(MAX_GUIDANCE_CHARS)} chars`)
  }
  return {
    delayedRestartMinutes,
    restartGuidance,
    restartGuidanceText: rawText.slice(0, MAX_GUIDANCE_CHARS),
  }
}

function writeConfigFile(data) {
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(CONFIG_PATH, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  try {
    configCache = { sig: statSig(statSync(CONFIG_PATH)), value: normalizeConfig(data) }
  } catch {
    configCache = null
  }
}

/**
 * Read and normalize user config, caching by file stat signature so repeated
 * system-prompt renders avoid redundant disk reads and JSON parses.
 */
function readConfig() {
  try {
    const info = statSync(CONFIG_PATH)
    const sig = statSig(info)
    if (configCache !== null && configCache.sig === sig) return configCache.value
    let parsed = null
    try {
      parsed = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
    } catch {
      parsed = null
    }
    const value = normalizeConfig(parsed)
    configCache = { sig, value }
    return value
  } catch (error) {
    if (error?.code === 'ENOENT') {
      const defaults = {
        delayedRestartMinutes: DEFAULT_DELAYED_RESTART_MINUTES,
        restartGuidance: true,
        restartGuidanceText: '',
      }
      try {
        writeConfigFile(defaults)
        note(`config: wrote defaults to ${CONFIG_PATH}`)
      } catch (writeError) {
        note(`config: could not write defaults: ${String(writeError?.message ?? writeError)}`)
      }
      return defaults
    }
    return normalizeConfig(null)
  }
}

function guidanceText() {
  const config = readConfig()
  if (!config.restartGuidance) return ''
  if (desktopTarget() === null) return ''
  return config.restartGuidanceText === '' ? POWER_MENU_GUIDANCE : config.restartGuidanceText
}

/**
 * Write the handoff file and spawn the detached helper.
 * @param {'shutdown'|'restart'} mode
 * @param {object} ctx
 * @param {{relaunchDelayMs?: number, preDelayMs?: number, waitForIdle?: boolean, action?: string}} [options]
 */
function schedule(mode, ctx, options = {}) {
  if (pending !== null) {
    return { ok: false, status: 409, error: `power transition already in progress: ${pending}` }
  }
  const preDelayMs = Number.isFinite(options.preDelayMs) && options.preDelayMs > 0
    ? Math.round(options.preDelayMs)
    : 0
  if (scheduled !== null && preDelayMs > 0) {
    return { ok: false, status: 409, error: '已经有一条定时在等，先取消它' }
  }
  const target = desktopTarget()
  if (target === null) {
    return {
      ok: false,
      status: 409,
      error: '仅支持 DeepSeek Harness 桌面版（当前是 dsh web，请用终端里的进程管理方式）',
    }
  }
  if (!existsSync(HELPER)) return { ok: false, status: 500, error: `helper missing: ${HELPER}` }

  const isScheduledWait = preDelayMs > 0
  if (!isScheduledWait) {
    pending = mode
    lastResult = null
  }
  try {
    mkdirSync(STATE_DIR, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/gu, '-').slice(0, 23)
    const handoffPath = join(STATE_DIR, `handoff-${mode}-${stamp}.json`)
    const logPath = join(STATE_DIR, `helper-${mode}-${stamp}.log`)
    const relaunchDelayMs = mode === 'restart' && Number.isFinite(options.relaunchDelayMs) && options.relaunchDelayMs > 0
      ? Math.round(options.relaunchDelayMs)
      : 0
    const waitForIdle = isScheduledWait && options.waitForIdle === true
    // Capture launch switches NOW while the main process is still alive.
    const relaunchArgs = relaunchArgsForThisHome()
    const handoff = {
      mode,
      mainPid: target.mainPid,
      hostPid: target.hostPid,
      exe: target.exe,
      port: resolvePort(ctx),
      relaunchArgs,
      delayMs: 300,
      relaunchDelayMs,
      preDelayMs,
      waitForIdle,
      logPath,
      handoffPath,
      startedAt: new Date().toISOString(),
    }
    writeFileSync(handoffPath, JSON.stringify(handoff, null, 2), 'utf8')
    note(`${mode}: scheduled main=${String(target.mainPid)} host=${String(target.hostPid)} exe=${target.exe} port=${String(handoff.port)} relaunchDelayMs=${String(relaunchDelayMs)} waitForIdle=${String(waitForIdle)} relaunchArgs=${JSON.stringify(relaunchArgs)} log=${logPath}`)

    const helper = spawn(process.execPath, [HELPER, handoffPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: dirname(HELPER),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    helper.on('error', (error) => {
      note(`${mode}: helper spawn error: ${String(error?.message ?? error)}`)
      if (isScheduledWait) {
        if (scheduledHelper === helper) {
          scheduled = null
          scheduledHelper = null
        }
      } else if (pendingHelper === helper) {
        pending = null
        pendingHelper = null
      }
    })
    helper.unref()
    note(`${mode}: helper pid=${String(helper.pid)}`)

    if (isScheduledWait) {
      scheduledHelper = helper
      scheduled = {
        helperPid: typeof helper.pid === 'number' ? helper.pid : null,
        action: typeof options.action === 'string' ? options.action : mode,
        at: Date.now() + preDelayMs,
        minutes: Math.round(preDelayMs / 60000),
        waitForIdle,
      }
      note(`scheduled: ${scheduled.action} at ${new Date(scheduled.at).toISOString()}`)
      helper.once('exit', (code, signal) => {
        if (scheduledHelper !== helper) return
        scheduledHelper = null
        if (scheduled === null) return
        scheduled = null
        note(`scheduled: waiting helper exited (code=${String(code)} signal=${String(signal)}) before acting; dropping the schedule`)
      })
    } else {
      pendingHelper = helper
      let release = null
      const scheduleRelease = (delayMs, message) => {
        if (release !== null) clearTimeout(release)
        release = setTimeout(() => {
          if (pending !== mode || pendingHelper !== helper) return
          pending = null
          pendingHelper = null
          note(message)
        }, delayMs)
        release.unref?.()
      }
      helper.once('exit', (code, signal) => {
        if (release !== null) clearTimeout(release)
        if (pendingHelper !== helper) return
        let result = null
        try {
          result = JSON.parse(readFileSync(`${handoffPath}.result.json`, 'utf8'))
        } catch {
          /* no marker: treat as a failure below */
        }
        if (result !== null && result.ok === true) {
          lastResult = result
          note(`${mode}: helper exited after completing the transition; keeping the latch until this process exits`)
          scheduleRelease(60 * 1000, `${mode}: still alive 60s after a successful helper exit; releasing the latch`)
          return
        }
        if (pending !== mode) return
        pending = null
        pendingHelper = null
        lastResult = result ?? { ok: false, error: `helper exited (code=${String(code)} signal=${String(signal)}) without a result` }
        note(`${mode}: helper exited (code=${String(code)} signal=${String(signal)}) before the transition${result?.error ? `: ${String(result.error)}` : ''}; releasing the latch`)
      })
      scheduleRelease(5 * 60 * 1000, `${mode}: helper has not exited after 5min; releasing the latch as a last resort`)
    }
    return { ok: true, status: 202, mode, scheduled }
  } catch (error) {
    if (!isScheduledWait) {
      pending = null
      pendingHelper = null
    }
    const message = error instanceof Error ? error.message : String(error)
    note(`${mode}: failed to schedule: ${message}`)
    return { ok: false, status: 500, error: message }
  }
}

function handleHealth(req, res, ctx) {
  if (!requireMethod(req, res, 'GET')) return
  let runningAgents = null
  try {
    const list = ctx.agents.list()
    runningAgents = Array.isArray(list)
      ? list.filter((agent) => agent !== null && typeof agent === 'object' && agent.status === 'running').length
      : null
  } catch {
    runningAgents = null
  }
  json(res, 200, { ok: true, desktop: desktopTarget() !== null, pending, lastResult, runningAgents })
}

function handlePlan(req, res) {
  if (!requireMethod(req, res, 'GET')) return
  const target = desktopTarget()
  const reasons = []
  if (target === null) reasons.push('not a desktop host, or the executable looks like node')
  if (!existsSync(HELPER)) reasons.push(`helper missing: ${HELPER}`)
  if (target !== null && !existsSync(target.exe)) reasons.push(`executable missing: ${target.exe}`)
  json(res, 200, {
    ok: reasons.length === 0,
    desktop: target !== null,
    target,
    helper: HELPER,
    logPath: LOG_PATH,
    pending,
    reasons,
  })
}

async function handleBundles(req, res) {
  if (!requireMethod(req, res, 'GET')) return
  const bundles = await clientBundleRevisions()
  json(res, 200, { ok: true, supported: bundles !== null, bundles: bundles ?? [] })
}

async function handleConfig(req, res) {
  if (req.method === 'GET') {
    const config = readConfig()
    json(res, 200, {
      ok: true,
      ...config,
      defaultGuidanceText: POWER_MENU_GUIDANCE,
      configPath: CONFIG_PATH,
      scheduled,
    })
    return
  }
  if (!requireMethod(req, res, 'POST')) return
  if (!requireTrusted(req, res, 'config save')) return
  const body = await readJsonBody(req)
  if (body === null) return json(res, 400, { ok: false, error: 'body must be JSON' })
  const minutes = Number(body.delayedRestartMinutes)
  if (!isValidMinutes(minutes)) {
    return json(res, 400, {
      ok: false,
      error: `分钟数需要是 1–${String(MAX_DELAYED_RESTART_MINUTES)} 的整数`,
    })
  }
  const clipped = (typeof body.restartGuidanceText === 'string' ? body.restartGuidanceText.trim() : '')
    .slice(0, MAX_GUIDANCE_CHARS)
  const next = {
    delayedRestartMinutes: minutes,
    restartGuidance: body.restartGuidance !== false,
    // Store '' when identical to built-in default so users keep tracking default updates.
    restartGuidanceText: clipped === POWER_MENU_GUIDANCE ? '' : clipped,
  }
  try {
    writeConfigFile(next)
    note(`config: saved minutes=${String(minutes)} guidance=${String(next.restartGuidance)} textLen=${String(next.restartGuidanceText.length)}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    note(`config: save failed: ${message}`)
    return json(res, 500, { ok: false, error: `无法写入 ${CONFIG_PATH}: ${message}` })
  }
  json(res, 200, { ok: true, ...next, configPath: CONFIG_PATH })
}

async function handleSchedule(req, res, ctx) {
  if (!requireMethod(req, res, 'POST')) return
  if (!requireTrusted(req, res, 'schedule')) return
  const body = await readJsonBody(req)
  if (body === null) return json(res, 400, { ok: false, error: 'body must be JSON' })
  const action = typeof body.action === 'string' ? body.action : ''
  if (action === 'wait-shutdown' || action === 'wait-restart') {
    const mode = action === 'wait-shutdown' ? 'shutdown' : 'restart'
    const result = schedule(mode, ctx, { preDelayMs: 1, waitForIdle: true, action })
    return json(res, result.status ?? 202, result)
  }
  const minutes = Number(body.minutes)
  if (!isValidMinutes(minutes)) {
    return json(res, 400, {
      ok: false,
      error: `minutes must be an integer between 1 and ${String(MAX_DELAYED_RESTART_MINUTES)}`,
    })
  }
  const delayMs = minutes * 60000
  const waitForIdle = body.waitForIdle === true
  let result
  if (action === 'shutdown' || action === 'restart') {
    result = schedule(action, ctx, { preDelayMs: delayMs, action, waitForIdle })
  } else if (action === 'restart-delayed') {
    result = schedule('restart', ctx, { relaunchDelayMs: delayMs, action })
  } else {
    return json(res, 400, { ok: false, error: `unknown action ${JSON.stringify(action)}` })
  }
  json(res, result.status ?? 202, result)
}

function handleCancel(req, res) {
  if (!requireMethod(req, res, 'POST')) return
  if (!requireTrusted(req, res, 'cancel')) return
  if (scheduled === null) return json(res, 409, { ok: false, error: 'nothing is scheduled' })
  const helperPid = scheduled.helperPid
  scheduled = null
  scheduledHelper = null
  if (typeof helperPid === 'number' && helperPid > 1) {
    try {
      process.kill(helperPid, 'SIGKILL')
      note(`cancel: killed waiting helper ${String(helperPid)}`)
    } catch (error) {
      note(`cancel: helper ${String(helperPid)} was already gone: ${String(error?.message ?? error)}`)
    }
  }
  json(res, 200, { ok: true, scheduled: null })
}

function handleTransition(req, res, ctx, sub) {
  if (!requireMethod(req, res, 'POST')) return
  if (!requireTrusted(req, res, sub.slice(1))) return
  const result = sub === '/restart-delayed'
    ? schedule('restart', ctx, { relaunchDelayMs: readConfig().delayedRestartMinutes * 60000 })
    : schedule(sub === '/restart' ? 'restart' : 'shutdown', ctx)
  json(res, result.status ?? (result.ok ? 202 : 500), result)
}

const ROUTES = {
  '/health': handleHealth,
  '/plan': handlePlan,
  '/bundles': handleBundles,
  '/config': handleConfig,
  '/schedule': handleSchedule,
  '/cancel': handleCancel,
  '/shutdown': handleTransition,
  '/restart': handleTransition,
  '/restart-delayed': handleTransition,
}

export function apply(ctx) {
  if (process.platform !== 'win32') {
    note(`skipped: platform ${process.platform} is not win32`)
    return
  }
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'plugin:dsh-power-menu',
    order: 150,
    text: () => guidanceText(),
  }), 'dsh-power-menu: system prompt section')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: BASE,
    handler: async (req, res) => {
      let sub = '/'
      try {
        sub = new URL(req.url ?? '/', 'http://x').pathname.slice(BASE.length).replace(/\/+$/u, '') || '/'
      } catch {
        /* keep '/' */
      }
      const route = Object.hasOwn(ROUTES, sub) ? ROUTES[sub] : null
      if (route === null) return json(res, 404, { ok: false, error: `no dsh-power-menu endpoint ${sub}` })
      await route(req, res, ctx, sub)
    },
  }), 'dsh-power-menu: /api/dsh-power-menu routes')
}

export default { name, inject, apply }
