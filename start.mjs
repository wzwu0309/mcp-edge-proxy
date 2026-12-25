#!/usr/bin/env node
// Public MCPHub edge launcher: first-run init -> quick tunnel -> Worker
// registration -> MCPHub (detached). Cross-platform (macOS / Linux / Windows).
//
//   node start.mjs                  public exposure (auto-selects mac/win profile)
//   node start.mjs --local          plain local MCPHub only, no Cloudflare exposure
//   node start.mjs --profile win    explicitly apply mcphub/config/mcp_settings.win.json
//   node start.mjs --stop           stop launcher + MCPHub + tunnel for this port
//
// Synchronous start-or-fail semantics: the command returns only after MCPHub
// is confirmed healthy (and, in public mode, after probing the public chain
// through the Worker) — exit code 0 means "serving", not merely "spawned".
// MCPHub and the tunnel keep running in the background after exit.
//
// Re-running is idempotent: it replaces the previous launcher, the MCPHub
// holding our port, and tunnels targeting the same port — no manual pkill
// needed. Unrelated processes are never touched: the launcher is tracked by
// pidfile (verified before killing), the port holder is only killed when its
// command line is actually MCPHub, and tunnel matching stays port-scoped.

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyPatches } from './mcphub/patches/apply-patches.mjs'
import { syncProfileSettings } from './mcphub/patches/sync-profile.mjs'

const isWin = process.platform === 'win32'
const ROOT = path.dirname(fileURLToPath(import.meta.url))
process.chdir(ROOT)

function parseProfileArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--profile' && argv[i + 1]) return argv[i + 1]
    if (argv[i].startsWith('--profile=')) return argv[i].split('=')[1]
  }
  return undefined
}

const LOCAL_ONLY = process.argv.includes('--local')
const STOP = process.argv.includes('--stop')
const PROFILE_ARG = parseProfileArg(process.argv.slice(2))
const PORT = process.env.PORT || '39100'
const MCPHUB_DIR = path.join(ROOT, 'mcphub')
const MCPHUB_ENV = path.join(MCPHUB_DIR, '.env')
const WORKER_ENV = path.join(ROOT, 'cloudflare', 'worker', '.env')
const SETTINGS_PATH = path.join(MCPHUB_DIR, 'data', 'mcp_settings.json')
const LOG_DIR = path.join(ROOT, 'logs')
const PID_FILE = path.join(LOG_DIR, 'start.pid')

function fail(msg) {
  console.error(msg)
  process.exit(1)
}

// ---------------------------------------------------------------------------
// KEY=VALUE env-file helpers. Byte-precision is unnecessary in Node — strings
// round-trip cleanly — but line endings (CRLF/LF) are still preserved per line
// so hand-edited Windows files keep their shape.
// ---------------------------------------------------------------------------

function parseEnvFile(file) {
  const out = new Map()
  let data
  try {
    // Windows Notepad saves UTF-8 with a BOM; Node keeps U+FEFF in the string,
    // which would silently corrupt the first key in the file.
    data = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return out
  }
  for (const raw of data.split(/\r\n|\n|\r/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(raw)
    if (!m) continue
    let value = m[2].trim()
    if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'")) {
      value = value.slice(1, -1)
    }
    out.set(m[1], value)
  }
  return out
}

function writeKeyValue(file, key, value) {
  const data = fs.readFileSync(file, 'utf8')
  const lines = data.split(/(?<=\r\n|\n|\r)/)
  const pattern = new RegExp(`^${key}=`)
  let replaced = false
  const out = lines.map((line) => {
    const body = line.replace(/\r\n|\n|\r$/, '')
    const ending = line.slice(body.length)
    if (!replaced && pattern.test(body)) {
      replaced = true
      return `${key}=${value}${ending}`
    }
    return line
  })
  if (!replaced) {
    if (out.length && !/[\r\n]$/.test(out[out.length - 1])) out[out.length - 1] += '\n'
    out.push(`${key}=${value}\n`)
  }
  fs.writeFileSync(file, out.join(''))
}

function chmod600(file) {
  if (!isWin) fs.chmodSync(file, 0o600)
}

function keyState(file, key) {
  let data
  try {
    data = fs.readFileSync(file, 'utf8')
  } catch {
    return 'error'
  }
  const pattern = new RegExp(`^${key}=(.*)$`)
  for (const raw of data.split(/\r\n|\n|\r/)) {
    const m = pattern.exec(raw)
    if (!m) continue
    let value = m[1].trim()
    if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'")) {
      value = value.slice(1, -1)
    }
    if (value.length === 0) return 'empty'
    if (value === 'change-me-local-only') return 'placeholder'
    return 'set'
  }
  return 'absent'
}

// True when the key is empty or still holds an angle-bracket template
// placeholder (e.g. https://mcphub.<account-subdomain>.workers.dev).
function keyNeedsManual(file, key) {
  let data
  try {
    data = fs.readFileSync(file, 'utf8')
  } catch {
    return true
  }
  const pattern = new RegExp(`^${key}=(.*)$`)
  for (const raw of data.split(/\r\n|\n|\r/)) {
    const m = pattern.exec(raw)
    if (!m) continue
    let value = m[1].trim()
    if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === '"' || value[0] === "'")) {
      value = value.slice(1, -1)
    }
    return value.length === 0 || value.includes('<') || value.includes('>')
  }
  return true
}

function seedIfMissing(target, example) {
  if (fs.existsSync(target)) return
  if (!fs.existsSync(example)) fail(`missing template: ${example}`)
  fs.copyFileSync(example, target)
  chmod600(target)
  console.log(`${path.relative(ROOT, target)}: seeded from ${path.relative(ROOT, example)}`)
}

function ensureSecret(file, key, bytes) {
  const state = keyState(file, key)
  // ADMIN_PASSWORD is purely local, so a placeholder is safe to overwrite;
  // any real value is never touched.
  if (state === 'absent' || state === 'empty' || state === 'placeholder') {
    writeKeyValue(file, key, crypto.randomBytes(bytes).toString('hex'))
    chmod600(file)
    console.log(`${path.relative(ROOT, file)}: generated ${key}`)
  } else if (state === 'set') {
    console.log(`${path.relative(ROOT, file)}: kept existing ${key}`)
  } else {
    fail(`could not inspect ${key} in ${file}`)
  }
}

// ---------------------------------------------------------------------------
// First-run init (was scripts/init-env.sh): seed missing .env files, generate
// purely-local secrets, report externally-managed values still needing input.
// ---------------------------------------------------------------------------

function initEnv() {
  seedIfMissing(MCPHUB_ENV, path.join(MCPHUB_DIR, '.env.example'))
  ensureSecret(MCPHUB_ENV, 'ADMIN_PASSWORD', 16)
  seedIfMissing(WORKER_ENV, path.join(ROOT, 'cloudflare', 'worker', '.env.example'))

  // ADMIN_SECRET is a shared secret whose authoritative copy lives in the
  // Cloudflare dashboard — the local file is a manual copy, like WORKER_PUBLIC_URL.
  const manual = []
  if (keyNeedsManual(WORKER_ENV, 'ADMIN_SECRET')) manual.push('ADMIN_SECRET')
  if (keyNeedsManual(WORKER_ENV, 'WORKER_PUBLIC_URL')) manual.push('WORKER_PUBLIC_URL')
  if (keyNeedsManual(MCPHUB_ENV, 'INSTALL_BASE_URL')) manual.push('INSTALL_BASE_URL')
  console.log(manual.length ? `Summary: still need manual values: ${manual.join(' ')}` : 'Summary: no manual values are empty.')
}

// ---------------------------------------------------------------------------
// MCPHub startup (was mcphub/start-mcphub.sh). Spawns the cli entry directly
// with node — no platform-specific npm shims involved.
// ---------------------------------------------------------------------------

let profileSyncedOnce = false
function ensureProfileSynced() {
  if (profileSyncedOnce) return
  try {
    syncProfileSettings({
      rootDir: ROOT,
      settingsPath: SETTINGS_PATH,
      envFilePath: MCPHUB_ENV,
      profile: PROFILE_ARG,
    })
    profileSyncedOnce = true
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err))
  }
}

function startMcphub(publicUrl) {
  const cli = path.join(MCPHUB_DIR, 'node_modules', '@samanhappy', 'mcphub', 'bin', 'cli.js')
  if (!fs.existsSync(cli)) {
    fail('MCPHub is not installed. Run: npm ci --prefix mcphub --registry=https://registry.npmmirror.com (from the repository root)')
  }
  try {
    applyPatches({ mcphubDir: MCPHUB_DIR })
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err))
  }
  if (!isWin) process.umask(0o077)

  const fileEnv = parseEnvFile(MCPHUB_ENV)
  const env = { ...process.env, ...Object.fromEntries(fileEnv) }
  env.PORT = env.PORT || PORT
  env.MCPHUB_HOST = env.MCPHUB_HOST || '127.0.0.1'
  // cloudflared connects from 127.0.0.1 and forwards X-Forwarded-For; trusting
  // loopback satisfies express-rate-limit without trusting arbitrary clients.
  env.TRUST_PROXY = env.TRUST_PROXY || 'loopback'
  // Ensure loopback upstreams (127.0.0.1 / localhost) always bypass HTTP_PROXY.
  const existingNoProxy = (env.no_proxy || env.NO_PROXY || '').split(',').map((s) => s.trim()).filter(Boolean)
  for (const host of ['127.0.0.1', 'localhost', '::1']) {
    if (!existingNoProxy.includes(host)) existingNoProxy.push(host)
  }
  env.NO_PROXY = existingNoProxy.join(',')
  if (env.no_proxy !== undefined) env.no_proxy = env.NO_PROXY
  if (publicUrl) {
    // Single source of truth: the Worker origin is injected into MCPHub's
    // environment, and dotenv never overrides an already-set variable, so a
    // stale INSTALL_BASE_URL in mcphub/.env cannot win. OAuth metadata must
    // advertise the stable Worker origin, never the rotating tunnel origin.
    const stale = (fileEnv.get('INSTALL_BASE_URL') || '').replace(/\/+$/, '')
    if (stale && stale !== publicUrl) {
      console.log(`  note: ignoring INSTALL_BASE_URL=${stale} in mcphub/.env — injecting WORKER_PUBLIC_URL (${publicUrl}); remove the key from mcphub/.env`)
    }
    env.INSTALL_BASE_URL = publicUrl
  } else {
    env.INSTALL_BASE_URL = (env.INSTALL_BASE_URL || `http://127.0.0.1:${env.PORT}`).replace(/\/+$/, '')
  }
  if (!env.MCPHUB_SETTING_PATH) {
    env.MCPHUB_SETTING_PATH = SETTINGS_PATH
    ensureProfileSynced()
  }

  console.log(`Starting MCPHub on ${env.MCPHUB_HOST}:${env.PORT}\nSettings: ${env.MCPHUB_SETTING_PATH}`)
  fs.mkdirSync(LOG_DIR, { recursive: true })
  const logFile = path.join(LOG_DIR, 'mcphub.log')
  fs.writeFileSync(logFile, '')
  const fd = fs.openSync(logFile, 'a')
  // detached on every platform, Windows included: libuv assigns every
  // non-detached Windows child to an internal Job Object with
  // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, so the kernel terminates it the
  // instant this launcher exits.
  const child = spawn(process.execPath, [cli], {
    env,
    cwd: MCPHUB_DIR,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
  })
  child.unref()
  fs.closeSync(fd)
  return { child, env, logFile }
}

// The launcher only exits once the chain is confirmed up — operators (and
// watchdog scripts) can trust that a zero exit code means "serving", not
// merely "processes spawned". Local health is a hard gate; child early-exit
// is detected so boot crashes surface immediately with the log tail.
async function waitForLocalHealth(host, port, child, logFile, timeoutMs = 45000) {
  const url = `http://${host}:${port}/health`
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      const tail = fs.readFileSync(logFile, 'utf8').split('\n').slice(-15).join('\n')
      fail(`MCPHub exited during boot (code ${child.exitCode ?? child.signalCode}) — last log lines:\n${tail}`)
    }
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2500) })
      if (r.ok) return true
    } catch { /* not up yet */ }
    await sleep(1000)
  }
  fail(`MCPHub did not become healthy within ${timeoutMs / 1000}s — see ${path.relative(ROOT, logFile)}`)
}

// Public-chain confirmation is a loud warning rather than a hard failure:
// quick tunnels self-heal edge-connection flaps within the server-side purge
// window, so a slow propagation must not tear down a stack that may still
// come up on its own.
async function verifyPublicChain(workerUrl, proxy, timeoutMs = 45000) {
  const probe = `${workerUrl}/.well-known/oauth-authorization-server`
  const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36'
  const deadline = Date.now() + timeoutMs
  let lastCode = ''
  while (Date.now() < deadline) {
    const args = ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '10', '-H', `User-Agent: ${ua}`]
    if (proxy) args.push('--proxy', proxy)
    args.push(probe)
    const r = spawnSync(isWin ? 'curl.exe' : 'curl', args, { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' })
    lastCode = (r.stdout || '').trim()
    if (lastCode === '200') return true
    await sleep(3000)
  }
  console.log(`  WARNING: public chain not confirmed within ${timeoutMs / 1000}s (last probe HTTP ${lastCode || 'timeout'})`)
  console.log('  the tunnel may still be establishing edge connections — it usually recovers on its own;')
  console.log(`  re-probe later with: curl -H "User-Agent: Mozilla/5.0" ${probe}`)
  return false
}

// ---------------------------------------------------------------------------
// Process management: port-scoped so other cloudflared tunnels stay untouched.
// ---------------------------------------------------------------------------

function killTunnelsForPort() {
  const pattern = `cloudflared.*--url http://127\\.0\\.0\\.1:${PORT}`
  if (isWin) {
    spawnSync('powershell', ['-NoProfile', '-Command',
      'Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match $env:TARGET_PATTERN } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }'],
      { env: { ...process.env, TARGET_PATTERN: pattern }, stdio: 'ignore' })
  } else {
    spawnSync('pkill', ['-f', pattern], { stdio: 'ignore' })
  }
}

// ---------------------------------------------------------------------------
// Idempotent re-entry: replace the previous instance of this exact launcher
// stack. Two pieces of state make this precise instead of pattern-guessing:
//   1. PID_FILE records the previous launcher's pid — verified to still be a
//      start.mjs process before killing (pid recycling must never assassinate
//      an innocent process);
//   2. the port holder is only killed when its command line actually is
//      MCPHub — anything else on the port is the operator's problem, not ours
//      to "fix" by killing it.
// ---------------------------------------------------------------------------

function commandLineOf(pid) {
  if (isWin) {
    const r = spawnSync('powershell', ['-NoProfile', '-Command',
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`],
      { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' })
    return (r.stdout || '').trim()
  }
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'args='], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' })
  return (r.stdout || '').trim()
}

function killPreviousLauncher() {
  let pid
  try {
    pid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10)
  } catch {
    return false // no pidfile — nothing to replace
  }
  if (!Number.isFinite(pid) || pid === process.pid) return false
  const cmd = commandLineOf(pid)
  if (!cmd) return false // process gone — stale pidfile
  if (!cmd.includes('start.mjs')) {
    console.log(`  note: pidfile pid ${pid} now belongs to an unrelated process — leaving it alone`)
    return false
  }
  try {
    process.kill(pid)
    console.log(`  replacing previous launcher (pid ${pid})`)
    return true
  } catch {
    return false // already gone
  }
}

function isLocalPortListening(host, port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port: Number(port) })
    sock.setTimeout(600)
    sock.once('connect', () => { sock.destroy(); resolve(true) })
    sock.once('timeout', () => { sock.destroy(); resolve(false) })
    sock.once('error', () => { sock.destroy(); resolve(false) })
  })
}

async function waitUntilPortFreed(port, killedPids) {
  for (let i = 0; i < 20; i++) {
    if (!(await isLocalPortListening('127.0.0.1', port))) return
    await sleep(200)
  }
  const pidHint = killedPids.length ? ` (pid ${killedPids.join(', ')})` : ''
  fail(
    `port ${port} is still listening on 127.0.0.1 after attempting to stop previous MCPHub${pidHint}` +
      (isWin ? ' — if it was started as Administrator, run PowerShell as Administrator or stop that PID manually' : '')
  )
}

async function freePortFromMcphub() {
  const killedPids = []
  if (isWin) {
    const ps1 = [
      `$conns = Get-NetTCPConnection -LocalPort $env:TARGET_PORT -State Listen -ErrorAction SilentlyContinue`,
      `foreach ($c in $conns) {`,
      `  $procId = $c.OwningProcess`,
      `  if (-not $procId -or $procId -eq $PID) { continue }`,
      `  $cl = (Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue).CommandLine`,
      `  $pn = (Get-Process -Id $procId -ErrorAction SilentlyContinue).ProcessName`,
      `  if ($cl -match 'mcphub|cli\\.js' -or (-not $cl -and $pn -eq 'node')) {`,
      `    Write-Output "killed:$procId"`,
      `    & taskkill.exe /F /T /PID $procId *> $null`,
      `  } else {`,
      `    Write-Output ("other:" + $procId + ":" + $pn + ":" + $cl)`,
      `  }`,
      `}`,
    ].join('\n')
    const r = spawnSync('powershell', ['-NoProfile', '-Command', ps1],
      { env: { ...process.env, TARGET_PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
    const seen = new Set()
    for (const line of (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      if (line.startsWith('killed:')) {
        const pid = line.slice('killed:'.length)
        if (!seen.has(pid)) {
          seen.add(pid)
          killedPids.push(pid)
          console.log(`  replacing previous MCPHub (pid ${pid})`)
        }
      } else if (line.startsWith('other:')) {
        const [, holderPid, holderName, ...rest] = line.split(':')
        fail(`port ${PORT} is held by a non-MCPHub process (pid ${holderPid} ${holderName}: ${rest.join(':').slice(0, 120)}) — refusing to kill it; free the port yourself or set PORT`)
      }
    }
    await waitUntilPortFreed(PORT, killedPids)
    return
  }
  const r = spawnSync('lsof', ['-tiTCP:' + PORT, '-sTCP:LISTEN'], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' })
  const pids = (r.stdout || '').split(/\s+/).filter(Boolean)
  for (const p of pids) {
    const pid = parseInt(p, 10)
    if (!Number.isFinite(pid) || pid === process.pid) continue
    const cmd = commandLineOf(pid)
    if (/mcphub/i.test(cmd)) {
      try {
        process.kill(pid)
        killedPids.push(String(pid))
        console.log(`  replacing previous MCPHub (pid ${pid})`)
      } catch { /* already gone */ }
    } else if (cmd) {
      fail(`port ${PORT} is held by a non-MCPHub process (pid ${pid}: ${cmd.slice(0, 120)}) — refusing to kill it; free the port yourself or set PORT`)
    }
  }
  await waitUntilPortFreed(PORT, killedPids)
}

async function replacePreviousInstance() {
  fs.mkdirSync(LOG_DIR, { recursive: true })
  const killedLauncher = killPreviousLauncher()
  if (killedLauncher) {
    // The orphan may have a just-spawned MCPHub child that has not bound the
    // port yet — give it a beat to surface before scanning listeners.
    await sleep(800)
  }
  await freePortFromMcphub()
  fs.writeFileSync(PID_FILE, String(process.pid))
}

function resolveCloudflared(configured) {
  const candidates = []
  if (configured) {
    if (configured.includes('/') || configured.includes('\\')) {
      if (fs.existsSync(configured)) return configured
      // Windows Explorer hides extensions by default, so a configured path
      // often misses the real `.exe` suffix — self-heal before complaining.
      if (!configured.toLowerCase().endsWith('.exe') && fs.existsSync(`${configured}.exe`)) {
        console.log(`  note: '${configured}' not found, using '${configured}.exe' instead`)
        return `${configured}.exe`
      }
      // The GitHub release asset ships as cloudflared-windows-<arch>.exe —
      // point it out if an obvious sibling exists in the same directory.
      let hint = ''
      try {
        const dir = path.dirname(configured)
        const siblings = fs.readdirSync(dir).filter((f) => /^cloudflared/i.test(f))
        if (siblings.length) hint = `\n  note: the directory does contain: ${siblings.join(', ')} — update CLOUDFLARED to match the actual filename`
      } catch { /* directory itself may not exist */ }
      fail(`cloudflared not found at configured path: ${configured}${hint}\n  check: file extension hidden by Explorer? encoding of the .env file (save as plain UTF-8)?`)
    }
    candidates.push(configured)
  }
  candidates.push(isWin ? 'cloudflared.exe' : 'cloudflared', 'cloudflared')
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const name of candidates) {
      const full = path.join(dir, name)
      try {
        fs.accessSync(full, fs.constants.X_OK)
        return full
      } catch { /* keep scanning */ }
    }
  }
  fail('cloudflared not found — install it or set CLOUDFLARED in cloudflare/worker/.env')
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// Quick tunnel: provision with backoff retry, extract the rotating origin from
// the merged log, then register it with the Worker facade.
// ---------------------------------------------------------------------------

async function startTunnel(cloudflared) {
  fs.mkdirSync(LOG_DIR, { recursive: true })
  const logFile = path.join(LOG_DIR, 'cloudflared-public.log')
  const urlRe = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/

  // Quick-tunnel provisioning is rate-limited per egress IP and cloudflared
  // exits immediately on failure — retry with backoff. Each attempt starts clean.
  for (let attempt = 1; attempt <= 3; attempt++) {
    killTunnelsForPort()
    await sleep(1000)
    fs.writeFileSync(logFile, '')
    const fd = fs.openSync(logFile, 'a')
    // detached everywhere: without UV_PROCESS_DETACHED, libuv puts the child in
    // a KILL_ON_JOB_CLOSE Job Object on Windows and kills the tunnel as soon as
    // this launcher exits.
    const child = spawn(cloudflared, ['tunnel', '--url', `http://127.0.0.1:${PORT}`, '--protocol', 'http2', '--no-autoupdate'], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
    })
    child.unref()
    fs.closeSync(fd)

    let tunnelUrl = ''
    for (let i = 0; i < 30; i++) {
      await sleep(2000)
      const m = urlRe.exec(fs.readFileSync(logFile, 'utf8'))
      if (m) {
        tunnelUrl = m[0]
        break
      }
      // Liveness of our own child — no pattern matching needed within a run.
      if (child.exitCode !== null || child.signalCode !== null) break
    }
    if (tunnelUrl) return tunnelUrl
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill() } catch { /* already gone */ }
    }
    if (attempt < 3) {
      console.log(`  provisioning attempt ${attempt} failed (see logs/cloudflared-public.log); retrying in 15s`)
      await sleep(15000)
    }
  }
  fail('  FAILED to provision quick tunnel — see logs/cloudflared-public.log')
}

function registerWithWorker(workerUrl, adminSecret, tunnelUrl, proxy) {
  const args = ['-sf', '--max-time', '15']
  if (proxy) args.push('--proxy', proxy)
  args.push('-X', 'PUT', `${workerUrl}/_upstream`, '-H', `Authorization: Bearer ${adminSecret}`, '-d', tunnelUrl)
  const result = spawnSync(isWin ? 'curl.exe' : 'curl', args, { stdio: ['ignore', 'ignore', 'pipe'] })
  return result.status === 0
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (STOP) {
    // Same cleanup machinery as idempotent re-entry, plus the tunnel — then
    // done. No-op when nothing is running, so it is safe to call blindly.
    await replacePreviousInstance()
    killTunnelsForPort()
    console.log(`stopped launcher + MCPHub + tunnel for port ${PORT} (anything not running was simply skipped)`)
    return
  }
  await replacePreviousInstance()
  initEnv()

  if (LOCAL_ONLY) {
    const { child, env, logFile } = startMcphub()
    console.log('  waiting for MCPHub to become healthy…')
    await waitForLocalHealth(env.MCPHUB_HOST, env.PORT, child, logFile)
    console.log(`  READY — local MCPHub serving at http://${env.MCPHUB_HOST}:${env.PORT}/mcp/<group> (log: ${path.relative(ROOT, logFile)})`)
    return
  }

  if (!fs.existsSync(WORKER_ENV)) {
    fail(`Missing ${path.relative(ROOT, WORKER_ENV)} — copy cloudflare/worker/.env.example and fill WORKER_PUBLIC_URL / ADMIN_SECRET`)
  }
  // Values stay in this process — ADMIN_SECRET is never passed to any child.
  const workerCfg = parseEnvFile(WORKER_ENV)
  const workerUrl = (workerCfg.get('WORKER_PUBLIC_URL') || '').replace(/\/+$/, '')
  const adminSecret = workerCfg.get('ADMIN_SECRET') || ''
  if (!workerUrl) fail(`set WORKER_PUBLIC_URL in ${path.relative(ROOT, WORKER_ENV)} — the real URL of your mcphub Worker`)
  if (workerUrl.includes('<') || workerUrl.includes('>')) {
    fail(`WORKER_PUBLIC_URL is still the template placeholder — set the real Worker URL in ${path.relative(ROOT, WORKER_ENV)}`)
  }
  if (!adminSecret) fail(`set ADMIN_SECRET in ${path.relative(ROOT, WORKER_ENV)} — copy the exact value configured as the Worker secret in the Cloudflare dashboard`)
  const proxy = workerCfg.get('PROXY') || process.env.PROXY || ''
  const cloudflared = resolveCloudflared(workerCfg.get('CLOUDFLARED') || process.env.CLOUDFLARED || '')

  // INSTALL_BASE_URL no longer needs to be configured anywhere: the launcher
  // injects the Worker origin into MCPHub's environment at spawn time. The
  // one remaining override that can still beat it lives in the settings file
  // — warn loudly on conflict.
  try {
    const baseUrl = ((JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')).systemConfig || {}).install || {}).baseUrl
    if (baseUrl && baseUrl.replace(/\/+$/, '') !== workerUrl) {
      console.error(`WARNING: mcphub/data/mcp_settings.json systemConfig.install.baseUrl overrides INSTALL_BASE_URL and does not match ${workerUrl}`)
      console.error('Fix or remove that field in the settings file before real OAuth validation.')
    }
  } catch { /* settings file absent or unreadable — nothing to warn about */ }

  console.log(`[1/3] cloudflared quick tunnel -> 127.0.0.1:${PORT}`)
  const tunnelUrl = await startTunnel(cloudflared)
  console.log(`  ${tunnelUrl}`)

  console.log('[2/3] register upstream with worker')
  if (!registerWithWorker(workerUrl, adminSecret, tunnelUrl, proxy)) {
    fail('  FAILED: worker upstream registration (check WORKER_PUBLIC_URL/PROXY/ADMIN_SECRET)')
  }
  console.log(`  published to worker facade: ${workerUrl}`)

  console.log('[3/3] starting MCPHub (detached; launcher exits once the chain is confirmed up)')

  // Group names are read from the live settings when available; the password
  // VALUE is never printed (stdout often ends up in log files) — only the
  // command to view it. Sync the platform profile first so even a first run
  // prints real group names.
  if (!process.env.MCPHUB_SETTING_PATH && !parseEnvFile(MCPHUB_ENV).get('MCPHUB_SETTING_PATH')) {
    ensureProfileSynced()
  }
  let groups = []
  try {
    groups = (JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')).groups || []).map((g) => g.name).filter(Boolean)
  } catch { /* no settings yet — print the generic form */ }
  const { child, env, logFile } = startMcphub(workerUrl)
  console.log('  waiting for MCPHub to become healthy…')
  await waitForLocalHealth(env.MCPHUB_HOST, env.PORT, child, logFile)

  console.log('')
  console.log('  === READY — MCP connector URLs ===')
  if (groups.length) {
    for (const g of groups) console.log(`  connector URL: ${workerUrl}/mcp/${g}`)
  } else {
    console.log(`  connector URL: ${workerUrl}/mcp/<group>`)
  }
  console.log("  OAuth login:   username 'admin', password = ADMIN_PASSWORD in mcphub/.env")
  console.log("  view password: grep '^ADMIN_PASSWORD=' mcphub/.env | cut -d= -f2")
  console.log('  (password applies to the first-initialized admin user; change it later in the dashboard)')
  console.log('')
  if (proxy) {
    console.log(`  (locally add --proxy ${proxy} if workers.dev is unreachable; external clients are unaffected)`)
  }
  console.log('  re-running `node start.mjs` is idempotent — it replaces this instance cleanly, no manual killing needed')
  console.log('  MCPHub and the tunnel keep running in the background after this command exits')
  console.log(`  MCPHub log: ${path.relative(ROOT, logFile)}`)

  console.log('  verifying public chain through the worker…')
  if (await verifyPublicChain(workerUrl, proxy)) {
    console.log('  public chain confirmed: worker -> tunnel -> MCPHub is serving')
  }
}

main().catch((err) => fail(err.stack || String(err)))
