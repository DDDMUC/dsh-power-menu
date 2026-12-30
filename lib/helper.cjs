'use strict'

/**
 * dsh-power-menu — detached handoff helper (Windows).
 *
 * Runs as Electron's Node mode (`ELECTRON_RUN_AS_NODE=1`) so it survives the
 * Electron main process being ended.
 *
 * Shutdown:
 *   1. wait for the browser ACK grace delay (in parallel with orphan snapshot);
 *   2. end ONLY the Electron main process (`taskkill /PID <main> /F`, no /T) so
 *      the host sees IPC disconnect and runs its own graceful shutdown;
 *   3. wait for the web port to release, end leftover non-Host orphans, and
 *      prune stale `dsh-auth-*` cookies.
 *
 * Restart: the same, then relaunch the executable with a clean environment and
 * verify both the main window and the host HTTP listener come up (retrying up
 * to RELAUNCH_ATTEMPTS times and cleaning up half-started attempts).
 */

const { execFile, execFileSync, spawn } = require('node:child_process')
const { promisify } = require('node:util')
const fs = require('node:fs')
const net = require('node:net')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const execFileAsync = promisify(execFile)

const MAIN_EXIT_TIMEOUT_MS = 15000
/**
 * 主进程结束后，等宿主自己释放端口的时间。
 * 宿主收尾需刷会话日志、关插件，8 秒经常不够；强杀会跳过 graceful shutdown 并留下脏缓存。
 */
const PORT_FREE_TIMEOUT_MS = 30000
const HOST_EXIT_TIMEOUT_MS = 8000
const ORPHAN_LIST_TIMEOUT_MS = 5000
const ORPHAN_WAIT_MS = 2000
const RELAUNCH_ATTEMPTS = 3
/**
 * 窗口出现后等宿主 HTTP 开口说话的时间。
 * 与最多 3 次尝试合计需落在客户端遮罩的 5 分钟上限内。
 */
const HOST_READY_TIMEOUT_MS = 30000
const HOST_READY_POLL_MS = 500
const HOST_READY_CHILD_REFRESH_MS = 5000
const WINDOW_VERIFY_TIMEOUT_MS = 20000
const WINDOW_POLL_MS = 250
const ACK_GRACE_MS = 300
const RELAUNCH_SETTLE_MS = 150
const AUTH_COOKIE_KEEP = 3
const MAX_LOG_BYTES = 1000000

const KILL_HOST_CHILDREN = process.env.DSH_POWER_MENU_KILL_HOST_CHILDREN === '1'
const POWERSHELL_CANDIDATES = ['powershell.exe', 'pwsh.exe']
const PS_BASE_ARGS = ['-NoProfile', '-NonInteractive']
const BAD_WINDOW_RE = /无法使用|无法启动|应用无法|has stopped|crash/i
const PROCESS_QUERY = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress -Depth 2'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let LOG_PATH = ''

function isExistingFile(filePath) {
  try {
    return filePath !== '' && fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

function psSingleQuote(value) {
  return `'${String(value ?? '').replace(/'/gu, "''")}'`
}

function psTextExpr(value) {
  return String(value ?? '').split(/\r?\n/u).map(psSingleQuote).join(' + [Environment]::NewLine + ')
}

function execPowerShellSync(script, timeout = 3000) {
  for (const shell of POWERSHELL_CANDIDATES) {
    try {
      const out = execFileSync(shell, [...PS_BASE_ARGS, '-Command', script], {
        encoding: 'utf8',
        windowsHide: true,
        timeout,
      })
      return String(out).trim()
    } catch {
      /* try the next shell */
    }
  }
  return null
}

function rotateLog(file) {
  try {
    if (fs.statSync(file).size > MAX_LOG_BYTES) {
      try { fs.rmSync(`${file}.1`, { force: true }) } catch { /* ignore */ }
      fs.renameSync(file, `${file}.1`)
    }
  } catch {
    /* no log file yet */
  }
}

/** Append one diagnostic line as UTF-8; never throws. */
function note(line) {
  try {
    rotateLog(LOG_PATH)
    fs.appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${line}\n`, 'utf8')
  } catch {
    /* no log is better than a failed action */
  }
}

function writeResult(handoffPath, result) {
  try {
    fs.writeFileSync(`${handoffPath}.result.json`, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
  } catch {
    /* the log already carries the same information */
  }
}

function withTimeout(promise, ms) {
  let timer = null
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), ms)
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer)
  })
}

/** Extra argv for the relaunched app: prefer handoff snapshot, fall back to opt-in JSON file. */
function readLaunchArgs(handoff = null) {
  const recorded = handoff !== null && typeof handoff === 'object' ? handoff.relaunchArgs : undefined
  if (Array.isArray(recorded)) {
    const args = recorded.filter((value) => typeof value === 'string')
    note(`relaunch args: from handoff (${args.length === 0 ? 'none recorded' : args.join(' ')})`)
    return args
  }

  const home = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const file = home === ''
    ? path.join(os.homedir(), '.dsh', 'dsh-power-menu', 'relaunch-args.json')
    : path.join(home, 'power-menu-relaunch-args.json')
  try {
    if (isExistingFile(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      const args = Array.isArray(parsed) ? parsed.filter((value) => typeof value === 'string') : []
      note(`relaunch args: from ${file} (${args.length === 0 ? 'empty' : args.join(' ')})`)
      return args
    }
  } catch {
    /* treat malformed file as absent */
  }
  note('relaunch args: none recorded (the app will start in the default profile)')
  return []
}

function cookieJarCandidates(dir) {
  return [
    path.join(dir, 'Network', 'Cookies'),
    path.join(dir, 'Cookies'),
  ]
}

/** Resolve Electron user-data directory, preferring `--user-data-dir` from argv. */
function userDataDir(argv = []) {
  for (let index = 0; index < argv.length; index += 1) {
    const value = String(argv[index])
    if (value === '--user-data-dir' && typeof argv[index + 1] === 'string') return path.resolve(argv[index + 1])
    if (value.startsWith('--user-data-dir=')) return path.resolve(value.slice('--user-data-dir='.length))
  }
  const roaming = typeof process.env.APPDATA === 'string' && process.env.APPDATA !== ''
    ? process.env.APPDATA
    : path.join(os.homedir(), 'AppData', 'Roaming')
  const candidates = [
    path.join(roaming, '@deepseek-ai', 'dsh-desktop'),
    path.join(roaming, 'DeepSeek Harness'),
  ]
  for (const dir of candidates) {
    if (cookieJarCandidates(dir).some((file) => fs.existsSync(file))) return dir
  }
  return candidates[0]
}

/**
 * Prune stale `dsh-auth-*` cookies down to AUTH_COOKIE_KEEP to prevent HTTP 431
 * ("Web authentication failed"). Checks `Network\Cookies` first, then legacy `Cookies`.
 */
function pruneAuthCookies(label, argv = []) {
  const candidates = cookieJarCandidates(userDataDir(argv))
  const db = candidates.find((file) => fs.existsSync(file))
  if (db === undefined) {
    note(`${label}: no cookie jar at ${candidates.join(' | ')}; nothing to prune`)
    return
  }
  let sqlite = null
  try {
    sqlite = require('node:sqlite')
  } catch (error) {
    note(`${label}: node:sqlite unavailable, skipped cookie prune: ${String(error?.message ?? error)}`)
    return
  }
  let conn = null
  try {
    conn = new sqlite.DatabaseSync(db)
    const count = () => conn.prepare("select count(*) as n from cookies where name like 'dsh-auth-%'").get().n
    const before = count()
    if (before > AUTH_COOKIE_KEEP) {
      conn.exec([
        "delete from cookies where name like 'dsh-auth-%' and rowid not in",
        `(select rowid from cookies where name like 'dsh-auth-%' order by creation_utc desc limit ${AUTH_COOKIE_KEEP})`,
      ].join(' '))
    }
    note(`${label}: pruned stale dsh-auth cookies ${before} -> ${count()}`)
  } catch (error) {
    note(`${label}: could not prune dsh-auth cookies: ${String(error?.message ?? error)}`)
  } finally {
    try { conn?.close() } catch { /* already closed */ }
  }
}

async function runningAgentCount(handoff) {
  if (!Number.isInteger(handoff.port) || handoff.port <= 0) return null
  try {
    const response = await fetch(`http://127.0.0.1:${String(handoff.port)}/api/dsh-power-menu/health`, {
      signal: AbortSignal.timeout(2000),
      headers: { accept: 'application/json' },
    })
    if (!response.ok) return null
    const payload = await response.json()
    return payload !== null && typeof payload === 'object' && Number.isInteger(payload.runningAgents)
      ? payload.runningAgents
      : null
  } catch {
    return null
  }
}

/** Wait until no agent is running (unless the host becomes unreachable). */
async function waitForIdle(handoff) {
  if (handoff.waitForIdle !== true) return
  if (!Number.isInteger(handoff.port) || handoff.port <= 0) {
    note('scheduled: no host port; cannot wait for agents')
    return
  }
  const pollMs = 1000
  const stableMs = 1500
  let stableSince = 0
  let lastCount = null
  let misses = 0
  note('scheduled: waiting for running agents to finish before acting')
  while (true) {
    const count = await runningAgentCount(handoff)
    if (count === null) {
      misses += 1
      if (misses >= 3) {
        note('scheduled: host /health is unreachable; continuing without waiting for agents')
        return
      }
      await sleep(pollMs)
      continue
    }
    misses = 0
    if (count !== lastCount) {
      note(`scheduled: ${String(count)} running agent(s)`)
      lastCount = count
    }
    if (count === 0) {
      if (stableSince === 0) stableSince = Date.now()
      else if (Date.now() - stableSince >= stableMs) {
        note('scheduled: no running agents; continuing')
        return
      }
    } else {
      stableSince = 0
    }
    await sleep(pollMs)
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function killPid(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore', windowsHide: true })
    return true
  } catch {
    return false
  }
}

/** Collect descendants of `root`, skipping subtrees rooted at `skipRoots`. */
function collectTree(rows, root, skipRoots = []) {
  if (!Number.isInteger(root) || root <= 1) return []
  const children = new Map()
  for (const row of rows) {
    const pid = Number(row?.ProcessId)
    const parent = Number(row?.ParentProcessId)
    if (!Number.isInteger(pid) || !Number.isInteger(parent)) continue
    let list = children.get(parent)
    if (list === undefined) {
      list = []
      children.set(parent, list)
    }
    list.push(pid)
  }
  const skip = new Set((skipRoots ?? []).filter((pid) => Number.isInteger(pid) && pid > 1))
  const seen = new Set()
  const out = []
  const queue = [...(children.get(root) ?? [])]
  for (let i = 0; i < queue.length; i += 1) {
    const pid = queue[i]
    if (seen.has(pid) || skip.has(pid)) continue
    seen.add(pid)
    out.push(pid)
    const next = children.get(pid)
    if (next !== undefined) queue.push(...next)
  }
  return out
}

async function listProcesses() {
  const options = {
    encoding: 'utf8',
    windowsHide: true,
    timeout: ORPHAN_LIST_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
  }
  let lastError = null
  for (const shell of POWERSHELL_CANDIDATES) {
    try {
      const { stdout } = await execFileAsync(shell, [...PS_BASE_ARGS, '-ExecutionPolicy', 'Bypass', '-Command', PROCESS_QUERY], options)
      const text = String(stdout).trim()
      if (text === '') return []
      const parsed = JSON.parse(text)
      return Array.isArray(parsed) ? parsed : [parsed]
    } catch (error) {
      lastError = error
    }
  }
  throw lastError ?? new Error('no PowerShell available')
}

async function collectOrphans(mainPid, hostPid) {
  try {
    const rows = await listProcesses()
    const byPid = new Map()
    for (const row of rows) {
      const pid = Number(row?.ProcessId)
      if (Number.isInteger(pid)) byPid.set(pid, row)
    }
    const mainName = String(byPid.get(mainPid)?.Name ?? '').toLowerCase()
    const main = collectTree(rows, mainPid, [hostPid, process.pid]).filter((pid) => (
      mainName === '' || String(byPid.get(pid)?.Name ?? '').toLowerCase() === mainName
    ))
    const host = KILL_HOST_CHILDREN ? collectTree(rows, hostPid, [process.pid]) : []
    note(`orphans: snapshot main=${main.length} host=${host.length}${KILL_HOST_CHILDREN ? '' : ' (host children kept)'}`)
    return { main, host }
  } catch (error) {
    note(`orphans: snapshot failed: ${String(error?.message ?? error)}`)
    return { main: [], host: [] }
  }
}

async function cleanupOrphans(orphans, label, includeHost = KILL_HOST_CHILDREN) {
  const main = Array.isArray(orphans?.main) ? orphans.main : []
  const host = Array.isArray(orphans?.host) ? orphans.host : []
  if (!includeHost && host.length > 0) {
    note(`${label}: host is still alive; skipping ${host.length} host child(ren)`)
  }
  const pids = [...new Set([...main, ...(includeHost ? host : [])])]
    .filter((pid) => Number.isInteger(pid) && pid > 1 && pid !== process.pid)
  const live = pids.filter(alive)
  if (live.length === 0) {
    note(`${label}: no orphan processes left`)
    return
  }
  note(`${label}: ending ${live.length} orphan process(es): ${live.join(',')}`)
  let ended = 0
  for (const pid of live) if (killPid(pid)) ended += 1

  await sleep(300)
  const remaining = live.filter(alive)
  if (remaining.length > 0) {
    note(`${label}: retrying ${remaining.length} orphan process(es): ${remaining.join(',')}`)
    for (const pid of remaining) if (killPid(pid)) ended += 1
  }
  const stubborn = live.filter(alive)
  note(`${label}: ended ${ended}/${live.length} orphan process(es)${stubborn.length === 0 ? '' : `; ${stubborn.length} still alive: ${stubborn.join(',')}`}`)
}

function selfTest() {
  const rows = [
    { ProcessId: 100, ParentProcessId: 0 },
    { ProcessId: 101, ParentProcessId: 100 },
    { ProcessId: 102, ParentProcessId: 100 },
    { ProcessId: 103, ParentProcessId: 102 },
    { ProcessId: 104, ParentProcessId: 102 },
    { ProcessId: 105, ParentProcessId: 104 },
    { ProcessId: 106, ParentProcessId: 100 },
  ]
  const main = collectTree(rows, 100, [102, 103])
  const host = collectTree(rows, 102, [103])
  const ok = JSON.stringify(main) === '[101,106]' && JSON.stringify(host) === '[104,105]'
  console.log(JSON.stringify({ ok, main, host }))
  return ok
}

async function pathTest() {
  let dir = ''
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-power-menu 中文路径 '))
    const jsonPath = path.join(dir, '中文 日志.json')
    const payload = { 中文路径: 'ok', emoji: '🐋' }
    fs.writeFileSync(jsonPath, JSON.stringify(payload), 'utf8')
    const roundTrip = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))

    const sourceCmd = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe')
    const copiedCmd = path.join(dir, '中文 cmd.exe')
    fs.copyFileSync(sourceCmd, copiedCmd)
    const exited = await new Promise((resolve) => {
      const child = spawn(copiedCmd, ['/d', '/c', 'exit', '0'], {
        cwd: dir,
        windowsHide: true,
        stdio: 'ignore',
      })
      child.on('error', () => resolve(false))
      child.on('exit', (code) => resolve(code === 0))
    })

    const ok = JSON.stringify(roundTrip) === JSON.stringify(payload) && exited
    console.log(JSON.stringify({ ok, dir, utf8: true, spawnedChineseExe: exited }))
    return ok
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
    return false
  } finally {
    if (dir !== '') {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }
}

/**
 * Bind-probe whether a loopback port is genuinely free. Unlike TCP connect(),
 * listen() returns EADDRINUSE even for a wedged host whose accept backlog is full.
 */
function listening(port) {
  return new Promise((resolve) => {
    const probe = net.createServer()
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      probe.close()
      resolve(value)
    }
    probe.once('error', (error) => finish(error?.code !== 'EACCES'))
    probe.once('listening', () => finish(false))
    try { probe.listen(port, '127.0.0.1') } catch { finish(true) }
  })
}

async function waitFor(predicate, timeoutMs, stepMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(stepMs)
  }
  return await predicate()
}

/**
 * Collect listening TCP ports for a set of PIDs in a SINGLE `netstat -ano` call
 * (previously spawned netstat once per candidate PID every 500 ms).
 */
async function listenPortsForPids(pidSet) {
  try {
    const { stdout } = await execFileAsync('netstat.exe', ['-ano', '-p', 'TCP'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 2500,
      maxBuffer: 4 * 1024 * 1024,
    })
    const ports = new Set()
    let firstPid = null
    for (const line of String(stdout).split(/\r?\n/u)) {
      const match = /^\s*TCP\s+\S*:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/iu.exec(line)
      if (match === null) continue
      const ownerPid = Number(match[2])
      if (!pidSet.has(ownerPid)) continue
      const port = Number(match[1])
      if (Number.isInteger(port) && port > 0) {
        ports.add(port)
        if (firstPid === null) firstPid = ownerPid
      }
    }
    return { ports, firstPid }
  } catch {
    return { ports: new Set(), firstPid: null }
  }
}

async function childPidsOf(pid) {
  try {
    const rows = await listProcesses()
    return rows
      .filter((row) => Number(row?.ParentProcessId) === pid)
      .map((row) => Number(row?.ProcessId))
      .filter((value) => Number.isInteger(value) && value > 1)
  } catch {
    return []
  }
}

function httpAnswers(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let request = null
    try {
      request = http.request(
        { host: '127.0.0.1', port, path: '/', method: 'GET', timeout: timeoutMs, headers: { connection: 'close' } },
        (response) => {
          response.resume()
          finish(true)
        },
      )
    } catch {
      finish(false)
      return
    }
    request.on('timeout', () => {
      request.destroy()
      finish(false)
    })
    request.on('error', () => finish(false))
    request.end()
  })
}

/**
 * Wait until the relaunched instance's host answers HTTP on a listening port.
 * Both `host-listening-but-silent` and `no-listening-port` are reported as failures
 * so the retry loop never records a window-only zombie as a successful restart.
 */
async function waitForHostAnswer(pid, timeoutMs = HOST_READY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  let sawListener = false
  let lastListenerPid = null
  let candidateSet = new Set([pid])
  let refreshedAt = 0
  while (Date.now() < deadline) {
    if (Date.now() - refreshedAt >= HOST_READY_CHILD_REFRESH_MS) {
      refreshedAt = Date.now()
      candidateSet = new Set([pid, ...(await childPidsOf(pid))])
    }
    const { ports, firstPid } = await listenPortsForPids(candidateSet)
    if (ports.size > 0) {
      sawListener = true
      lastListenerPid = firstPid
      for (const port of ports) {
        if (await httpAnswers(port)) return { ok: true, port, sawListener: true }
      }
    }
    await sleep(HOST_READY_POLL_MS)
  }
  return {
    ok: false,
    sawListener,
    lastListenerPid,
    reason: sawListener ? 'host-listening-but-silent' : 'no-listening-port',
  }
}

function alertUser(text) {
  const script = `Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show(${psTextExpr(text)}, 'DeepSeek Harness') | Out-Null`
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  for (const shell of POWERSHELL_CANDIDATES) {
    try {
      const child = spawn(shell, [...PS_BASE_ARGS, '-EncodedCommand', encoded], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      child.unref()
      return true
    } catch {
      /* try the next shell */
    }
  }
  return false
}

function currentAppPid(exe) {
  const raw = String(exe ?? '').trim()
  if (raw === '') return null
  const name = path.basename(path.resolve(raw)).replace(/\.exe$/iu, '')
  if (name === '') return null
  const out = execPowerShellSync(
    `$p=Get-Process -Name ${psSingleQuote(name)} -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1; if($null -ne $p){ [string]$p.Id }`,
  )
  if (out === null) return null
  const pid = Number.parseInt(out, 10)
  return Number.isInteger(pid) && pid > 1 ? pid : null
}

function windowInfo(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null
  const text = execPowerShellSync(
    `$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if($null -ne $p){ $json=[pscustomobject]@{ handle=[int64]$p.MainWindowHandle; title=[string]$p.MainWindowTitle } | ConvertTo-Json -Compress; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)) }`,
  )
  if (text === null || text === '') return null
  try {
    const data = JSON.parse(Buffer.from(text, 'base64').toString('utf8'))
    return { handle: Number(data.handle) || 0, title: String(data.title ?? '') }
  } catch {
    return null
  }
}

async function waitForWindow(pid, timeoutMs = WINDOW_VERIFY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  let lastTitle = ''
  while (Date.now() < deadline) {
    if (!alive(pid)) return { ok: false, reason: 'process-exited', title: lastTitle }
    const info = windowInfo(pid)
    if (info !== null) {
      lastTitle = info.title
      if (info.handle > 0) {
        if (BAD_WINDOW_RE.test(info.title)) {
          return { ok: false, reason: 'error-window', title: info.title }
        }
        return { ok: true, title: info.title }
      }
    }
    await sleep(WINDOW_POLL_MS)
  }
  return { ok: false, reason: 'timeout', title: lastTitle }
}

async function stopMainProcess(handoff, label) {
  note(`${label}: ending the Electron main process (the host will close gracefully)`)
  const killed = killPid(handoff.mainPid)
  note(killed ? `${label}: taskkill /PID ${handoff.mainPid} /F ok` : `${label}: taskkill reported an error for pid ${handoff.mainPid}`)
  const mainGone = await waitFor(() => !alive(handoff.mainPid), MAIN_EXIT_TIMEOUT_MS, 200)
  note(mainGone ? `${label}: main process exited` : `${label}: main process still alive after ${MAIN_EXIT_TIMEOUT_MS}ms`)
}

async function performShutdown(handoff) {
  await stopMainProcess(handoff, 'shutdown')

  if (Number.isInteger(handoff.port) && handoff.port > 0) {
    const portFree = await waitFor(async () => !(await listening(handoff.port)), HOST_EXIT_TIMEOUT_MS, 300)
    note(portFree ? `shutdown: port ${handoff.port} released` : `shutdown: port ${handoff.port} still held`)
  }

  if (alive(handoff.hostPid)) {
    note(`shutdown: host ${handoff.hostPid} is still alive; ending it`)
    killPid(handoff.hostPid)
  } else {
    note('shutdown: host exited on its own')
  }
  await cleanupOrphans(handoff.orphans, 'shutdown', !alive(handoff.hostPid))
  pruneAuthCookies('shutdown', readLaunchArgs(handoff))
  note('shutdown: complete')
  return { ok: true }
}

async function performRestart(handoff) {
  await stopMainProcess(handoff, 'restart')

  let portFree = true
  if (Number.isInteger(handoff.port) && handoff.port > 0) {
    portFree = await waitFor(async () => !(await listening(handoff.port)), PORT_FREE_TIMEOUT_MS, 300)
    note(portFree ? `restart: port ${handoff.port} released` : `restart: port ${handoff.port} still held`)
    if (!portFree) {
      if (alive(handoff.hostPid)) {
        note(`restart: host ${handoff.hostPid} still holds the port; ending it as a last resort (session logs may be incomplete)`)
        killPid(handoff.hostPid)
        await sleep(1500)
      }
      portFree = await waitFor(async () => !(await listening(handoff.port)), 5000, 300)
    }
  }

  await cleanupOrphans(handoff.orphans, 'restart', !alive(handoff.hostPid))
  await sleep(portFree ? RELAUNCH_SETTLE_MS : 1500)

  const relaunchArgs = readLaunchArgs(handoff)
  pruneAuthCookies('restart', relaunchArgs)

  const relaunchDelayMs = Number.isFinite(handoff.relaunchDelayMs) && handoff.relaunchDelayMs > 0
    ? handoff.relaunchDelayMs
    : 0
  if (relaunchDelayMs > 0) {
    note(`restart: waiting ${Math.round(relaunchDelayMs / 1000)}s before the relaunch`)
    await sleep(relaunchDelayMs)
    if (currentAppPid(handoff.exe) !== null) {
      note('restart: the app is already running again; skipping the scheduled relaunch')
      return { ok: true, skipped: 'app already running' }
    }
    note('restart: delay elapsed, relaunching now')
  }

  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase()
    if (upper === 'ELECTRON_RUN_AS_NODE' || upper === 'DSH_DESKTOP_NODE_EXECUTABLE') delete env[key]
  }

  const rawExe = String(handoff.exe ?? '').trim()
  if (rawExe === '') {
    note('restart: no executable in the handoff; aborting')
    alertUser('重启失败：交接信息里没有应用路径。请手动启动 DeepSeek Harness。')
    return { ok: false, error: 'no executable in the handoff' }
  }

  const exe = path.resolve(rawExe)
  if (!isExistingFile(exe)) {
    note(`restart: executable does not exist: ${exe}`)
    alertUser(`重启失败：找不到应用路径。\n\n${exe}\n\n请手动启动 DeepSeek Harness。`)
    return { ok: false, error: `executable does not exist: ${exe}` }
  }
  const exeDir = path.dirname(exe)

  let childPid = null
  let hostReady = null
  for (let attempt = 1; attempt <= RELAUNCH_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      note(`restart: attempt ${attempt}/${RELAUNCH_ATTEMPTS} in 1500ms`)
      await sleep(1500)
    }
    let child = null
    try {
      child = spawn(exe, relaunchArgs, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        cwd: exeDir,
        env,
      })
      child.on('error', (error) => note(`restart: spawn error: ${String(error?.message ?? error)}`))
      child.unref()
      note(`restart: relaunched ${exe} as pid ${String(child.pid)}`)
    } catch (error) {
      note(`restart: spawn threw: ${String(error?.stack ?? error)}`)
      continue
    }

    const result = await waitForWindow(child.pid, WINDOW_VERIFY_TIMEOUT_MS)
    if (!result.ok) {
      note(`restart: window not ready: ${result.reason}${result.title === '' ? '' : ` title=${result.title}`} (attempt ${attempt})`)
      if (result.reason === 'error-window' || result.reason === 'timeout') break
      continue
    }
    note(`restart: new process ${String(child.pid)} has a window${result.title === '' ? '' : ` (${result.title})`}`)

    hostReady = await waitForHostAnswer(child.pid)
    if (hostReady.ok) {
      note(`restart: host answers HTTP on port ${String(hostReady.port)}`)
      childPid = child.pid
      break
    }
    note(`restart: host not ready (${hostReady.reason}) after ${String(HOST_READY_TIMEOUT_MS)}ms (attempt ${attempt})`)
    if (alive(child.pid)) {
      note(`restart: ending the half-started instance ${String(child.pid)} before retrying`)
      killPid(child.pid)
      await sleep(1000)
    } else {
      note(`restart: instance ${String(child.pid)} had already exited on its own`)
    }
  }

  if (childPid === null) {
    const detail = hostReady === null
      ? '没有出现可用的主窗口'
      : (hostReady.reason === 'no-listening-port'
        ? '窗口起来了，但它的宿主进程没有监听任何端口'
        : '窗口起来了，但它的宿主进程一直不应答')
    note(`restart: application did not come back with a usable host (${hostReady === null ? 'no window' : hostReady.reason})`)
    const shown = alertUser(`重启失败：DeepSeek Harness ${detail}。\n\n请手动启动应用。\n日志：${LOG_PATH}`)
    note(shown ? 'restart: failure notice dispatched' : 'restart: could not dispatch the failure notice')
    return {
      ok: false,
      error: hostReady === null
        ? 'application did not come back with a usable window'
        : `application did not come back with a usable host (${hostReady.reason})`,
    }
  }

  if (Number.isInteger(handoff.port) && handoff.port > 0) {
    note(`restart: old port ${handoff.port} is no longer relevant; the new instance picks its own port`)
  }
  note('restart: complete')
  return { ok: true }
}

async function runCliFlag(flag) {
  if (flag === '--selftest') {
    process.exit(selfTest() ? 0 : 1)
  }
  if (flag === '--windowtest') {
    const pid = Number(process.argv[3])
    const timeout = Number(process.argv[4]) > 0 ? Number(process.argv[4]) : 5000
    const result = await waitForWindow(pid, timeout)
    console.log(JSON.stringify(result))
    process.exit(result.ok ? 0 : 1)
  }
  if (flag === '--pathtest') {
    process.exit((await pathTest()) ? 0 : 1)
  }
  if (flag === '--hosttest') {
    const pid = Number(process.argv[3])
    const timeout = Number(process.argv[4]) > 0 ? Number(process.argv[4]) : HOST_READY_TIMEOUT_MS
    const result = await waitForHostAnswer(pid, timeout)
    console.log(JSON.stringify(result))
    process.exit(result.ok ? 0 : 1)
  }
  if (flag === '--snapshot') {
    console.log(JSON.stringify(await collectOrphans(Number(process.argv[3]), Number(process.argv[4]))))
    return true
  }
  if (flag === '--plan' || flag === '--dryrun') {
    const planPath = process.argv[3]
    let handoff = null
    const reasons = []
    if (typeof planPath !== 'string' || planPath === '') {
      reasons.push('missing handoff path')
    } else {
      try {
        handoff = JSON.parse(fs.readFileSync(planPath, 'utf8'))
      } catch (error) {
        reasons.push(`cannot read handoff: ${String(error?.message ?? error)}`)
      }
    }
    if (handoff !== null) {
      if (handoff.mode !== 'shutdown' && handoff.mode !== 'restart') reasons.push(`invalid mode: ${String(handoff.mode)}`)
      if (!Number.isInteger(handoff.mainPid) || handoff.mainPid <= 1) reasons.push('invalid mainPid')
      if (!Number.isInteger(handoff.hostPid) || handoff.hostPid <= 1) reasons.push('invalid hostPid')
      const exe = typeof handoff.exe === 'string' ? path.resolve(handoff.exe) : ''
      if (!isExistingFile(exe)) reasons.push(`missing executable: ${exe || '(empty)'}`)
      if (!fs.existsSync(__filename)) reasons.push(`missing helper: ${__filename}`)
      const logPath = typeof handoff.logPath === 'string' && handoff.logPath !== ''
        ? handoff.logPath
        : path.join(path.dirname(planPath), 'helper.log')
      console.log(JSON.stringify({
        ok: reasons.length === 0,
        mode: handoff.mode,
        mainPid: handoff.mainPid,
        hostPid: handoff.hostPid,
        exe: exe || String(handoff.exe ?? ''),
        port: handoff.port ?? null,
        logPath,
        helper: __filename,
        reasons,
      }, null, 2))
    } else {
      console.log(JSON.stringify({ ok: false, reasons }, null, 2))
    }
    process.exitCode = reasons.length === 0 ? 0 : 1
    return true
  }
  return false
}

async function main() {
  if (await runCliFlag(process.argv[2])) return

  const handoffPath = process.argv[2]
  if (typeof handoffPath !== 'string' || handoffPath === '') process.exit(1)

  let handoff
  try {
    handoff = JSON.parse(fs.readFileSync(handoffPath, 'utf8'))
  } catch {
    process.exit(1)
  }

  LOG_PATH = typeof handoff.logPath === 'string' && handoff.logPath !== ''
    ? handoff.logPath
    : path.join(path.dirname(handoffPath), 'helper.log')

  note(`helper started: helper=${process.pid} host=${String(handoff.hostPid)} main=${String(handoff.mainPid)} mode=${String(handoff.mode)}`)

  let result = { ok: false, error: 'helper returned before completing the transition' }
  try {
    if (!Number.isInteger(handoff.mainPid) || handoff.mainPid <= 1) {
      note('refusing: the handoff carries no usable main process id')
      result = { ok: false, error: 'invalid main process id' }
      return
    }
    const preDelayMs = Number.isFinite(handoff.preDelayMs) && handoff.preDelayMs > 0 ? handoff.preDelayMs : 0
    if (preDelayMs > 0) {
      note(`scheduled: waiting ${Math.round(preDelayMs / 1000)}s before acting`)
      await sleep(preDelayMs)
      const pid = currentAppPid(handoff.exe)
      if (pid === null) {
        note('scheduled: the app is not running any more; dropping the schedule')
        result = { ok: true, skipped: 'app not running' }
        return
      }
      if (pid !== handoff.mainPid) {
        note(`scheduled: the app was restarted (pid ${String(pid)} != ${String(handoff.mainPid)}); dropping the stale schedule`)
        result = { ok: true, skipped: 'stale schedule' }
        return
      }
      note('scheduled: delay elapsed, acting now')
    }
    if (handoff.waitForIdle === true) {
      await waitForIdle(handoff)
      const pid = currentAppPid(handoff.exe)
      if (pid === null || pid !== handoff.mainPid) {
        note(`scheduled: the app is no longer the same after the wait (pid ${String(pid)}); dropping the schedule`)
        result = { ok: true, skipped: 'stale schedule after wait' }
        return
      }
    }
    const orphansPromise = collectOrphans(handoff.mainPid, handoff.hostPid)
    const ack = sleep(Number.isFinite(handoff.delayMs) && handoff.delayMs > 0 ? handoff.delayMs : ACK_GRACE_MS)
    const snapshot = await withTimeout(orphansPromise, ORPHAN_WAIT_MS)
    await ack
    handoff.orphans = snapshot ?? { main: [], host: [] }
    if (snapshot === null) {
      note(`orphans: snapshot still running after ${String(ORPHAN_WAIT_MS)}ms; continuing without orphan cleanup`)
    }
    result = handoff.mode === 'restart'
      ? await performRestart(handoff)
      : await performShutdown(handoff)
  } catch (error) {
    const message = String(error?.stack ?? error)
    note(`helper failed: ${message}`)
    result = { ok: false, error: message }
  } finally {
    writeResult(handoffPath, result)
    try { fs.unlinkSync(handoffPath) } catch { /* already gone */ }
  }
}

module.exports = { listening }

if (require.main === module) {
  main().catch(() => {
    process.exitCode = 0
  })
}
