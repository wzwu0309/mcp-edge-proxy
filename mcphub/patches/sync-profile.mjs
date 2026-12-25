#!/usr/bin/env node
// Cross-platform profile loader & runtime state merger for MCPHub.
//
// Keeps two declarative, Git-tracked platform profiles:
//   - mcphub/config/mcp_settings.mac.json  (macOS: DSH + Trilium + Blender + Unity)
//   - mcphub/config/mcp_settings.win.json  (Windows: DSH + ugc-mcp stdio proxy + oasis)
//
// Both profiles expose the EXACT SAME external routes (`/mcp/workbench` and
// `/mcp/workbench-chatgpt`), differentiated only by each device's subdomain.
//
// Invoked automatically by `start.mjs` on every boot (and runnable standalone):
//   - Auto-selects `win` on Windows (`process.platform === 'win32'`) and `mac`
//     on macOS/Linux, overridable via `--profile <mac|win>` or `MCPHUB_PROFILE`
//   - Applies `mcpServers`, `groups`, and `systemConfig` from the selected
//     profile into `mcphub/data/mcp_settings.json`
//   - Preserves all runtime state in `mcphub/data/mcp_settings.json` (`users`,
//     `oauthClients`, `oauthTokens`, `bearerKeys`) and existing server/group UUIDs.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = path.resolve(THIS_DIR, '..', '..')

const LEGACY_SERVER_ALIASES = {
  dsh_common: ['dsh_common', 'common-web-local-runtime', 'common_dsh'],
  dsh_chatgpt: ['dsh_chatgpt', 'chatgpt-web-local-runtime', 'dsh'],
  'ugc-mcp': ['ugc-mcp', 'ugc'],
  oasis: ['oasis'],
}

function parseSimpleEnv(filePath) {
  const map = new Map()
  if (!filePath || !fs.existsSync(filePath)) return map
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
  for (const line of raw.split(/\r\n|\n|\r/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (!m) continue
    let val = m[2].trim()
    if (
      val.length >= 2 &&
      val[0] === val[val.length - 1] &&
      (val[0] === '"' || val[0] === "'")
    ) {
      val = val.slice(1, -1)
    }
    if (val) map.set(m[1], val)
  }
  return map
}

export function resolveProfileName({ profile, envMap } = {}) {
  const raw =
    profile ||
    process.env.MCPHUB_PROFILE ||
    (envMap && envMap.get('MCPHUB_PROFILE')) ||
    (process.platform === 'win32' ? 'win' : 'mac')
  const normalized = String(raw).trim().toLowerCase()
  if (normalized === 'mac' || normalized === 'macos' || normalized === 'darwin') {
    return 'mac'
  }
  if (normalized === 'win' || normalized === 'windows' || normalized === 'win32') {
    return 'win'
  }
  throw new Error(
    `[mcphub-profile] Unknown profile "${raw}" (expected "mac" or "win")`
  )
}

export function syncProfileSettings({
  rootDir = DEFAULT_ROOT,
  settingsPath = path.join(rootDir, 'mcphub', 'data', 'mcp_settings.json'),
  envFilePath = path.join(rootDir, 'mcphub', '.env'),
  profile,
  quiet = false,
} = {}) {
  const envMap = parseSimpleEnv(envFilePath)
  const resolvedProfile = resolveProfileName({ profile, envMap })
  const profilePath = path.join(
    rootDir,
    'mcphub',
    'config',
    `mcp_settings.${resolvedProfile}.json`
  )
  if (!fs.existsSync(profilePath)) {
    throw new Error(`[mcphub-profile] Missing profile template: ${profilePath}`)
  }

  const profileCfg = JSON.parse(
    fs.readFileSync(profilePath, 'utf8').replace(/^\uFEFF/, '')
  )

  fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
  let existingCfg = {}
  if (fs.existsSync(settingsPath)) {
    const rawExisting = fs.readFileSync(settingsPath, 'utf8')
    existingCfg = JSON.parse(rawExisting.replace(/^\uFEFF/, ''))
    const backupPath = `${settingsPath}.bak.pre-profile-sync`
    if (!fs.existsSync(backupPath)) {
      fs.writeFileSync(backupPath, rawExisting, { encoding: 'utf8', mode: 0o600 })
    }
  }

  const existingServers = existingCfg.mcpServers || {}
  const usedIds = new Set()
  const nextServers = {}

  for (const [serverKey, templateServer] of Object.entries(
    profileCfg.mcpServers || {}
  )) {
    const candidates = LEGACY_SERVER_ALIASES[serverKey] || [serverKey]
    const matchedKey = candidates.find((k) => existingServers[k])
    const prev = matchedKey ? existingServers[matchedKey] : undefined

    const serverId =
      prev && typeof prev.id === 'string' && !usedIds.has(prev.id)
        ? prev.id
        : crypto.randomUUID()
    usedIds.add(serverId)

    nextServers[serverKey] = {
      ...structuredClone(templateServer),
      id: serverId,
    }
  }

  const existingSys = existingCfg.systemConfig || {}
  const profileSys = profileCfg.systemConfig || {}
  const nextInstall = {
    ...(existingSys.install || {}),
    ...(profileSys.install || {}),
  }
  if (nextInstall.baseUrl === '') {
    delete nextInstall.baseUrl
  }
  const nextSystemConfig = {
    ...existingSys,
    ...profileSys,
    network: { ...(existingSys.network || {}), ...(profileSys.network || {}) },
    routing: { ...(existingSys.routing || {}), ...(profileSys.routing || {}) },
    install: nextInstall,
    oauthServer: {
      ...(existingSys.oauthServer || {}),
      ...(profileSys.oauthServer || {}),
    },
  }

  const existingGroups = Array.isArray(existingCfg.groups) ? existingCfg.groups : []
  const nextGroups = (profileCfg.groups || []).map((g) => {
    const prevGroup = existingGroups.find((eg) => eg && eg.name === g.name)
    return {
      ...structuredClone(g),
      id: prevGroup?.id || g.id || crypto.randomUUID(),
    }
  })

  const finalCfg = {
    ...existingCfg,
    mcpServers: nextServers,
    groups: nextGroups,
    systemConfig: nextSystemConfig,
  }

  fs.writeFileSync(settingsPath, JSON.stringify(finalCfg, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  })
  if (process.platform !== 'win32') {
    fs.chmodSync(settingsPath, 0o600)
  }

  if (!quiet) {
    const relProfile = path.relative(rootDir, profilePath)
    const relSettings = path.relative(rootDir, settingsPath)
    console.log(
      `[mcphub-profile] Applied "${resolvedProfile}" profile (${relProfile} -> ${relSettings}): ` +
        `routes [${nextGroups.map((g) => `/mcp/${g.name}`).join(', ')}], ` +
        `servers [${Object.keys(nextServers).join(', ')}]`
    )
  }

  return {
    profile: resolvedProfile,
    profilePath,
    settingsPath,
    servers: Object.keys(nextServers),
    groups: nextGroups.map((g) => g.name),
  }
}

const isCli =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isCli) {
  let profileArg
  const argv = process.argv.slice(2)
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--profile' && argv[i + 1]) {
      profileArg = argv[++i]
    } else if (argv[i].startsWith('--profile=')) {
      profileArg = argv[i].split('=')[1]
    }
  }
  try {
    syncProfileSettings({ profile: profileArg })
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
