#!/usr/bin/env node
// Idempotent, anchor-verified source patcher for @samanhappy/mcphub@1.3.2.
//
// Adds:
//   1. Declarative `toolAnnotations` / `annotations` overrides
//      (mcpServers.<s>.tools.<t>.annotations > groups[].servers[].toolAnnotations
//       > groups[].toolAnnotations > upstream tool.annotations)
//   2. Group-level `excludeTools` blacklists (`groups[].servers[].excludeTools`)
//   3. Group-level `serverName` (`initialize` serverInfo.name override)
//   4. Multi-upstream `instructions` merging across online group members
//   5. Dynamic offline hiding & auto-online recovery (`hideWhenOffline: true` +
//      optional `probeHost`/`probePort` for stdio bridges like `blender-mcp`
//      and fast `keepAliveInterval`-capped reconnect + disconnect broadcast for
//      HTTP/SSE servers like Unity MCP and Windows `ugc-mcp`)
//
// Usage:
//   node patches/apply-patches.mjs           (apply or verify idempotently)
//   node patches/apply-patches.mjs --check   (verify already patched; exit 1 if not)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PATCH_MARKER = '/* mcp-edge-proxy:tool-annotations-v5 */'
const LEGACY_MARKERS = [
  '/* mcp-edge-proxy:tool-annotations-v1 */',
  '/* mcp-edge-proxy:tool-annotations-v2 */',
  '/* mcp-edge-proxy:tool-annotations-v3 */',
  '/* mcp-edge-proxy:tool-annotations-v4 */',
]
export const EXPECTED_MCPHUB_VERSION = '1.3.2'

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_MCPHUB_DIR = path.resolve(THIS_DIR, '..')

function replaceExactOnce(content, fileLabel, stepLabel, before, after) {
  const firstIdx = content.indexOf(before)
  if (firstIdx === -1) {
    throw new Error(
      `[mcphub-patch] Anchor not found in ${fileLabel} (${stepLabel}).\n` +
        `Expected snippet:\n---\n${before}\n---`
    )
  }
  const secondIdx = content.indexOf(before, firstIdx + before.length)
  if (secondIdx !== -1) {
    throw new Error(
      `[mcphub-patch] Ambiguous anchor matched multiple times in ${fileLabel} (${stepLabel}).`
    )
  }
  return content.slice(0, firstIdx) + after + content.slice(firstIdx + before.length)
}

function replaceAnyMarker(src, label) {
  for (const oldMarker of LEGACY_MARKERS) {
    if (src.includes(oldMarker)) {
      return replaceExactOnce(src, label, 'upgrade marker to v4', oldMarker, PATCH_MARKER)
    }
  }
  throw new Error(`[mcphub-patch] Expected legacy marker not found in ${label}`)
}

const TOOL_CONFIG_HELPERS_V4 = `${PATCH_MARKER}
const ANNOTATION_BOOLEAN_KEYS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];
export const normalizeToolAnnotations = (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return undefined;
    const out = {};
    if (typeof value.title === 'string' && value.title.trim().length > 0) {
        out.title = value.title.trim();
    }
    for (const key of ANNOTATION_BOOLEAN_KEYS) {
        if (typeof value[key] === 'boolean') {
            out[key] = value[key];
        }
    }
    return Object.keys(out).length > 0 ? out : undefined;
};
export const resolveAnnotationsOverride = (baseAnnotations, ...overrides) => {
    let merged = baseAnnotations && typeof baseAnnotations === 'object' && !Array.isArray(baseAnnotations)
        ? { ...baseAnnotations }
        : undefined;
    for (const override of overrides) {
        const normalized = normalizeToolAnnotations(override);
        if (!normalized)
            continue;
        merged = { ...(merged ?? {}), ...normalized };
    }
    return merged && Object.keys(merged).length > 0 ? merged : undefined;
};
export const applyAnnotationsOverride = (tool, ...overrides) => {
    const resolved = resolveAnnotationsOverride(tool?.annotations, ...overrides);
    if (resolved === undefined)
        return tool;
    return { ...tool, annotations: resolved };
};
const probeCache = new Map();
export const checkTcpPortOnline = (host, port, ttlMs = 2000, timeoutMs = 250) => {
    const targetHost = typeof host === 'string' && host.trim() ? host.trim() : '127.0.0.1';
    const key = \`\${targetHost}:\${port}\`;
    const now = Date.now();
    if (ttlMs > 0) {
        const cached = probeCache.get(key);
        if (cached && now - cached.checkedAt < ttlMs) {
            return Promise.resolve(cached.online);
        }
    }
    return new Promise((resolve) => {
        const socket = new net.Socket();
        let settled = false;
        const finish = (online) => {
            if (settled)
                return;
            settled = true;
            socket.destroy();
            probeCache.set(key, { online, checkedAt: Date.now() });
            resolve(online);
        };
        socket.setTimeout(timeoutMs);
        socket.once('connect', () => finish(true));
        socket.once('timeout', () => finish(false));
        socket.once('error', () => finish(false));
        socket.connect(port, targetHost);
    });
};
export const isServerOnlineForListing = async (serverInfo, serverConfig) => {
    if (!serverInfo || serverInfo.enabled === false)
        return false;
    const cfg = serverConfig ?? serverInfo.config;
    if (cfg?.hideWhenOffline !== true)
        return true;
    const port = typeof cfg.probePort === 'number' && Number.isInteger(cfg.probePort) && cfg.probePort > 0
        ? cfg.probePort
        : undefined;
    if (port !== undefined) {
        const portOnline = await checkTcpPortOnline(cfg.probeHost, port);
        if (!portOnline)
            return false;
        if (cfg.startOnDemand === true)
            return true;
    }
    return serverInfo.status === 'connected' || (cfg.startOnDemand === true && port === undefined);
};
let probeWatcherTimer;
const lastKnownProbeState = new Map();
export const ensureProbePortWatcher = (getServerInfos, onStateChanged, intervalMs = 15000) => {
    if (probeWatcherTimer)
        return;
    probeWatcherTimer = setInterval(async () => {
        let changed = false;
        for (const info of getServerInfos() || []) {
            const cfg = info?.config;
            if (!info || info.enabled === false || cfg?.hideWhenOffline !== true)
                continue;
            const port = cfg.probePort;
            if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0)
                continue;
            const online = await checkTcpPortOnline(cfg.probeHost, port, 0);
            const prev = lastKnownProbeState.get(info.name);
            if (prev !== undefined && prev !== online) {
                changed = true;
            }
            lastKnownProbeState.set(info.name, online);
        }
        if (changed) {
            onStateChanged();
        }
    }, intervalMs);
    if (typeof probeWatcherTimer.unref === 'function') {
        probeWatcherTimer.unref();
    }
};
//# sourceMappingURL=toolConfig.js.map`

const VANILLA_DESCRIPTOR_TAIL = `    const { filteredServerInfos } = await getFilteredServerInfosForGroup(group);
    if (filteredServerInfos.length === 1) {
        const [serverInfo] = filteredServerInfos;
        return {
            name: serverInfo.name,
            version: serverInfo.version || config.mcpHubVersion,
            instructions: joinInstructions(groupInstructions, serverInfo.instructions),
            appendGroupSuffix: false,
        };
    }
    return {
        name: config.mcpHubName,
        version: config.mcpHubVersion,
        group,
        instructions: joinInstructions(groupInstructions),
        appendGroupSuffix: true,
    };`

const V3_DESCRIPTOR_TAIL = `    const lookupGroup = getGroupLookupName(group);
    const foundGroup = lookupGroup ? await findRouteGroup(lookupGroup) : null;
    const customServerName = foundGroup &&
        canAccessGroupRoute(foundGroup) &&
        typeof foundGroup.serverName === 'string' &&
        foundGroup.serverName.trim()
        ? foundGroup.serverName.trim()
        : undefined;
    const { filteredServerInfos } = await getFilteredServerInfosForGroup(group);
    const upstreamInstructions = filteredServerInfos.map((info) => info.instructions);
    if (customServerName) {
        return {
            name: customServerName,
            version: config.mcpHubVersion,
            group,
            instructions: joinInstructions(groupInstructions, ...upstreamInstructions),
            appendGroupSuffix: false,
        };
    }
    if (filteredServerInfos.length === 1) {
        const [serverInfo] = filteredServerInfos;
        return {
            name: serverInfo.name,
            version: serverInfo.version || config.mcpHubVersion,
            instructions: joinInstructions(groupInstructions, serverInfo.instructions),
            appendGroupSuffix: false,
        };
    }
    return {
        name: config.mcpHubName,
        version: config.mcpHubVersion,
        group,
        instructions: joinInstructions(groupInstructions, ...upstreamInstructions),
        appendGroupSuffix: true,
    };`

const V4_DESCRIPTOR_TAIL = `    const lookupGroup = getGroupLookupName(group);
    const foundGroup = lookupGroup ? await findRouteGroup(lookupGroup) : null;
    const customServerName = foundGroup &&
        canAccessGroupRoute(foundGroup) &&
        typeof foundGroup.serverName === 'string' &&
        foundGroup.serverName.trim()
        ? foundGroup.serverName.trim()
        : undefined;
    const { filteredServerInfos } = await getFilteredServerInfosForGroup(group);
    const onlineServerInfos = (await Promise.all(filteredServerInfos.map(async (info) => ((await isServerOnlineForListing(info, info.config)) ? info : null)))).filter(Boolean);
    const upstreamInstructions = onlineServerInfos.map((info) => info.instructions);
    if (customServerName) {
        return {
            name: customServerName,
            version: config.mcpHubVersion,
            group,
            instructions: joinInstructions(groupInstructions, ...upstreamInstructions),
            appendGroupSuffix: false,
        };
    }
    if (onlineServerInfos.length === 1 && filteredServerInfos.length === 1) {
        const [serverInfo] = onlineServerInfos;
        return {
            name: serverInfo.name,
            version: serverInfo.version || config.mcpHubVersion,
            instructions: joinInstructions(groupInstructions, serverInfo.instructions),
            appendGroupSuffix: false,
        };
    }
    return {
        name: config.mcpHubName,
        version: config.mcpHubVersion,
        group,
        instructions: joinInstructions(groupInstructions, ...upstreamInstructions),
        appendGroupSuffix: true,
    };`

const PATCH_SPECS = [
  {
    relPath: 'dist/utils/toolConfig.js',
    postVerify: [
      'import net from \'node:net\';',
      'export const applyAnnotationsOverride',
      'export const isServerOnlineForListing',
      'export const ensureProbePortWatcher',
    ],
    transform(src, label) {
      let next = replaceExactOnce(
        src,
        label,
        'import node:net',
        `import { getNameSeparator } from '../config/index.js';`,
        `import net from 'node:net';\nimport { getNameSeparator } from '../config/index.js';`
      )
      next = replaceExactOnce(
        next,
        label,
        'append annotation & availability probe helpers',
        '//# sourceMappingURL=toolConfig.js.map',
        TOOL_CONFIG_HELPERS_V4
      )
      return next
    },
    upgradeLegacy(src, label) {
      let next = src.includes(`import net from 'node:net';`)
        ? src
        : replaceExactOnce(
            src,
            label,
            'import node:net',
            `import { getNameSeparator } from '../config/index.js';`,
            `import net from 'node:net';\nimport { getNameSeparator } from '../config/index.js';`
          )
      const markerIdx = LEGACY_MARKERS.map((m) => next.indexOf(m)).find((idx) => idx !== -1)
      if (markerIdx === undefined || markerIdx === -1) {
        throw new Error(`[mcphub-patch] Legacy marker not found in ${label}`)
      }
      return next.slice(0, markerIdx) + TOOL_CONFIG_HELPERS_V4
    },
  },
  {
    relPath: 'dist/services/groupService.js',
    postVerify: ['normalizeToolAnnotations(server.toolAnnotations)', 'excludeTools'],
    transform(src, label) {
      let next = replaceExactOnce(
        src,
        label,
        'import normalizeToolAnnotations',
        `import { logger } from '../utils/logger.js';`,
        `import { logger } from '../utils/logger.js';\nimport { normalizeToolAnnotations } from '../utils/toolConfig.js';\n${PATCH_MARKER}`
      )
      next = replaceExactOnce(
        next,
        label,
        'preserve excludeTools and toolAnnotations in normalizeGroupServers',
        `        const pinnedTools = Array.isArray(server.pinnedTools)
            ? server.pinnedTools.filter((toolName) => typeof toolName === 'string')
            : [];
        return {
            name: server.name,
            ...(alias ? { alias } : {}),
            ...(server.preserveToolNames === true ? { preserveToolNames: true } : {}),
            tools: server.tools || 'all',
            prompts: server.prompts || 'all',
            resources: server.resources || 'all',
            ...(pinnedTools.length > 0 ? { pinnedTools } : {}),
        };`,
        `        const pinnedTools = Array.isArray(server.pinnedTools)
            ? server.pinnedTools.filter((toolName) => typeof toolName === 'string')
            : [];
        const excludeTools = Array.isArray(server.excludeTools)
            ? server.excludeTools
                .filter((toolName) => typeof toolName === 'string' && toolName.trim().length > 0)
                .map((toolName) => toolName.trim())
            : [];
        const toolAnnotations = normalizeToolAnnotations(server.toolAnnotations);
        return {
            name: server.name,
            ...(alias ? { alias } : {}),
            ...(server.preserveToolNames === true ? { preserveToolNames: true } : {}),
            tools: server.tools || 'all',
            ...(excludeTools.length > 0 ? { excludeTools } : {}),
            ...(toolAnnotations ? { toolAnnotations } : {}),
            prompts: server.prompts || 'all',
            resources: server.resources || 'all',
            ...(pinnedTools.length > 0 ? { pinnedTools } : {}),
        };`
      )
      return next
    },
    upgradeLegacy(src, label) {
      return replaceAnyMarker(src, label)
    },
  },
  {
    relPath: 'dist/services/mcpTools.js',
    postVerify: ['groupToolAnnotations', 'applyAnnotationsOverride(', 'isServerOnlineForListing('],
    transform(src, label) {
      let next = replaceExactOnce(
        src,
        label,
        'import applyAnnotationsOverride and isServerOnlineForListing',
        `import { applyHiddenParams, findToolConfig } from '../utils/toolConfig.js';`,
        `import { applyAnnotationsOverride, applyHiddenParams, findToolConfig, isServerOnlineForListing } from '../utils/toolConfig.js';\n${PATCH_MARKER}`
      )
      next = replaceExactOnce(
        next,
        label,
        'resolve routeGroup toolAnnotations in listGroupTools',
        `        const useRawName = !!group && !isSmartRoutingGroup(group) && !(await findRouteGroup(group));
        const allTools = [];`,
        `        const routeGroup = group && !isSmartRoutingGroup(group) ? await findRouteGroup(group) : null;
        const useRawName = !!group && !isSmartRoutingGroup(group) && !routeGroup;
        const groupToolAnnotations = routeGroup?.toolAnnotations;
        const allTools = [];`
      )
      next = replaceExactOnce(
        next,
        label,
        'filter offline servers and apply annotation overrides in listGroupTools',
        `                // Apply custom descriptions and hidden parameters from server configuration
                const serverConfig = await getServerDao().findById(serverInfo.name);
                const runtimeNames = serverInfo.tools.map((tool) => tool.name);
                const toolsWithCustomDescriptions = tools.map((tool) => {
                    const toolConfig = findToolConfig(serverConfig?.tools, serverInfo.name, tool.name, runtimeNames);
                    return {
                        ...applyHiddenParams(tool, toolConfig),
                        description: resolveDescriptionOverride(tool.description, toolConfig),
                    };
                });`,
        `                // Apply custom descriptions and hidden parameters from server configuration
                const serverConfig = await getServerDao().findById(serverInfo.name);
                if (!(await isServerOnlineForListing(serverInfo, serverConfig))) {
                    continue;
                }
                const runtimeNames = serverInfo.tools.map((tool) => tool.name);
                const toolsWithCustomDescriptions = tools.map((tool) => {
                    const toolConfig = findToolConfig(serverConfig?.tools, serverInfo.name, tool.name, runtimeNames);
                    const overriddenTool = applyAnnotationsOverride(applyHiddenParams(tool, toolConfig), groupToolAnnotations, groupServerConfig?.toolAnnotations, toolConfig?.annotations);
                    return {
                        ...overriddenTool,
                        description: resolveDescriptionOverride(tool.description, toolConfig),
                    };
                });`
      )
      return next
    },
    upgradeLegacy(src, label) {
      let next = replaceAnyMarker(src, label)
      if (next.includes('isServerOnlineForListing')) return next
      next = replaceExactOnce(
        next,
        label,
        'add isServerOnlineForListing import',
        `import { applyAnnotationsOverride, applyHiddenParams, findToolConfig } from '../utils/toolConfig.js';`,
        `import { applyAnnotationsOverride, applyHiddenParams, findToolConfig, isServerOnlineForListing } from '../utils/toolConfig.js';`
      )
      next = replaceExactOnce(
        next,
        label,
        'add isServerOnlineForListing check in listGroupTools',
        `                const serverConfig = await getServerDao().findById(serverInfo.name);
                const runtimeNames = serverInfo.tools.map((tool) => tool.name);`,
        `                const serverConfig = await getServerDao().findById(serverInfo.name);
                if (!(await isServerOnlineForListing(serverInfo, serverConfig))) {
                    continue;
                }
                const runtimeNames = serverInfo.tools.map((tool) => tool.name);`
      )
      return next
    },
  },
  {
    relPath: 'dist/services/mcpService.js',
    postVerify: [
      'applyAnnotationsOverride(tool, toolConfig?.annotations)',
      'resolvedServerConfig.excludeTools',
      'customServerName',
      'ensureProbePortWatcher(',
      'onDisconnected: () => broadcastToolListChanged()',
    ],
    transform(src, label) {
      let next = replaceExactOnce(
        src,
        label,
        'import toolConfig v4 helpers',
        `import { applyHiddenParams, findToolConfig, removeHiddenArguments, } from '../utils/toolConfig.js';`,
        `import { applyAnnotationsOverride, applyHiddenParams, ensureProbePortWatcher, findToolConfig, isServerOnlineForListing, removeHiddenArguments, } from '../utils/toolConfig.js';\n${PATCH_MARKER}`
      )
      next = replaceExactOnce(
        next,
        label,
        'start probePort watcher in initUpstreamServers',
        `    // Initialize smart routing service with references to mcpService functions
    initSmartRoutingService(getVisibleServerInfos, filterToolsByConfig, filterToolsByGroup);
};`,
        `    // Initialize smart routing service with references to mcpService functions
    initSmartRoutingService(getVisibleServerInfos, filterToolsByConfig, filterToolsByGroup);
    ensureProbePortWatcher(() => serverInfos, () => broadcastToolListChanged());
};`
      )
      next = replaceExactOnce(
        next,
        label,
        'honor group.serverName and online upstreamInstructions in getMcpServerDescriptor',
        VANILLA_DESCRIPTOR_TAIL,
        V4_DESCRIPTOR_TAIL
      )
      next = replaceExactOnce(
        next,
        label,
        'apply per-tool annotations override in buildToolWithDescriptionMetadata',
        `const buildToolWithDescriptionMetadata = (tool, toolConfig) => {
    const upstreamDescription = tool.description || '';
    return {
        ...tool,
        description: resolveDescriptionOverride(upstreamDescription, toolConfig),`,
        `const buildToolWithDescriptionMetadata = (tool, toolConfig) => {
    const upstreamDescription = tool.description || '';
    return {
        ...applyAnnotationsOverride(tool, toolConfig?.annotations),
        description: resolveDescriptionOverride(upstreamDescription, toolConfig),`
      )
      next = replaceExactOnce(
        next,
        label,
        'broadcast tools/list_changed on HTTP/SSE disconnect',
        `            current.status = 'disconnected';
            current.error = 'Upstream connection closed';
            setupServerKeepAlive(current, serverConfig);
        };
    }
    setupClientKeepAlive(serverInfo, serverConfig, {
        reconnectServer,
    })`,
        `            current.status = 'disconnected';
            current.error = 'Upstream connection closed';
            broadcastToolListChanged();
            setupServerKeepAlive(current, serverConfig);
        };
    }
    setupClientKeepAlive(serverInfo, serverConfig, {
        reconnectServer,
        onDisconnected: () => broadcastToolListChanged(),
    })`
      )
      next = replaceExactOnce(
        next,
        label,
        'enforce excludeTools in filterToolsByGroup',
        `        if (resolvedServerConfig &&
            resolvedServerConfig.tools !== 'all' &&
            Array.isArray(resolvedServerConfig.tools)) {
            // Filter tools based on group configuration
            const allowedToolNames = resolvedServerConfig.tools.map((toolName) => \`\${serverName}\${getNameSeparator()}\${toolName}\`);
            tools = tools.filter((tool) => allowedToolNames.includes(tool.name));
        }
    }`,
        `        if (resolvedServerConfig &&
            resolvedServerConfig.tools !== 'all' &&
            Array.isArray(resolvedServerConfig.tools)) {
            // Filter tools based on group configuration
            const allowedToolNames = resolvedServerConfig.tools.map((toolName) => \`\${serverName}\${getNameSeparator()}\${toolName}\`);
            tools = tools.filter((tool) => allowedToolNames.includes(tool.name));
        }
        if (resolvedServerConfig &&
            Array.isArray(resolvedServerConfig.excludeTools) &&
            resolvedServerConfig.excludeTools.length > 0) {
            const excludedNames = new Set(resolvedServerConfig.excludeTools.flatMap((toolName) => [
                toolName,
                \`\${serverName}\${getNameSeparator()}\${toolName}\`,
            ]));
            tools = tools.filter((tool) => !excludedNames.has(tool.name));
        }
    }`
      )
      return next
    },
    upgradeLegacy(src, label) {
      let next = replaceAnyMarker(src, label)
      if (next.includes('ensureProbePortWatcher')) return next
      next = replaceExactOnce(
        next,
        label,
        'add ensureProbePortWatcher and isServerOnlineForListing imports',
        `import { applyAnnotationsOverride, applyHiddenParams, findToolConfig, removeHiddenArguments, } from '../utils/toolConfig.js';`,
        `import { applyAnnotationsOverride, applyHiddenParams, ensureProbePortWatcher, findToolConfig, isServerOnlineForListing, removeHiddenArguments, } from '../utils/toolConfig.js';`
      )
      next = replaceExactOnce(
        next,
        label,
        'start probePort watcher in initUpstreamServers',
        `    // Initialize smart routing service with references to mcpService functions
    initSmartRoutingService(getVisibleServerInfos, filterToolsByConfig, filterToolsByGroup);
};`,
        `    // Initialize smart routing service with references to mcpService functions
    initSmartRoutingService(getVisibleServerInfos, filterToolsByConfig, filterToolsByGroup);
    ensureProbePortWatcher(() => serverInfos, () => broadcastToolListChanged());
};`
      )
      next = replaceExactOnce(
        next,
        label,
        'upgrade getMcpServerDescriptor to v4',
        V3_DESCRIPTOR_TAIL,
        V4_DESCRIPTOR_TAIL
      )
      next = replaceExactOnce(
        next,
        label,
        'broadcast tools/list_changed on HTTP/SSE disconnect',
        `            current.status = 'disconnected';
            current.error = 'Upstream connection closed';
            setupServerKeepAlive(current, serverConfig);
        };
    }
    setupClientKeepAlive(serverInfo, serverConfig, {
        reconnectServer,
    })`,
        `            current.status = 'disconnected';
            current.error = 'Upstream connection closed';
            broadcastToolListChanged();
            setupServerKeepAlive(current, serverConfig);
        };
    }
    setupClientKeepAlive(serverInfo, serverConfig, {
        reconnectServer,
        onDisconnected: () => broadcastToolListChanged(),
    })`
      )
      return next
    },
  },
  {
    relPath: 'dist/services/keepAliveService.js',
    postVerify: ['maxCeiling', 'checkTcpPortOnline(', 'options.onDisconnected?.(serverInfo)'],
    transform(src, label) {
      let next = replaceExactOnce(
        src,
        label,
        'import checkTcpPortOnline and mark keepAliveService patch',
        `import { logger } from '../utils/logger.js';`,
        `import { logger } from '../utils/logger.js';\nimport { checkTcpPortOnline } from '../utils/toolConfig.js';\n${PATCH_MARKER}`
      )
      next = replaceExactOnce(
        next,
        label,
        'cap recovery backoff ceiling when hideWhenOffline or keepAliveInterval is configured',
        `        // Equal jitter keeps retries spread out, bounded between 5 seconds and 5 minutes.
        const ceiling = Math.min(300000, 10000 * 2 ** Math.min(recovery.attempts, 5));`,
        `        // Equal jitter keeps retries spread out, bounded between 5 seconds and 5 minutes
        // (or capped at keepAliveInterval when hideWhenOffline / explicit interval is configured).
        const maxCeiling = serverConfig?.hideWhenOffline === true ||
            (typeof serverConfig?.keepAliveInterval === 'number' && serverConfig.keepAliveInterval > 0)
            ? Math.max(5000, Math.min(300000, serverConfig.keepAliveInterval || 15000))
            : 300000;
        const ceiling = Math.min(maxCeiling, 10000 * 2 ** Math.min(recovery.attempts, 5));`
      )
      next = replaceExactOnce(
        next,
        label,
        'silently pre-probe TCP port before full HTTP reconnect when hideWhenOffline is enabled',
        `            try {
                await options.reconnectServer(serverInfo.name);
            }`,
        `            if (serverConfig?.hideWhenOffline === true && typeof serverConfig?.url === 'string') {
                try {
                    const parsedUrl = new URL(serverConfig.url);
                    const urlPort = Number(parsedUrl.port) || (parsedUrl.protocol === 'https:' ? 443 : 80);
                    if (!(await checkTcpPortOnline(parsedUrl.hostname, urlPort, 0))) {
                        await setupClientKeepAlive(serverInfo, serverConfig, options);
                        return;
                    }
                }
                catch {
                    // Fall through to full reconnectServer for non-standard URLs
                }
            }
            try {
                await options.reconnectServer(serverInfo.name);
            }`
      )
      next = replaceExactOnce(
        next,
        label,
        'notify onDisconnected when checkRemoteHealth detects disconnect',
        `            serverInfo.status = 'disconnected';
            serverInfo.error = nextError;
            await setupClientKeepAlive(serverInfo, serverConfig, options);`,
        `            const wasConnected = serverInfo.status === 'connected';
            serverInfo.status = 'disconnected';
            serverInfo.error = nextError;
            if (wasConnected) {
                options.onDisconnected?.(serverInfo);
            }
            await setupClientKeepAlive(serverInfo, serverConfig, options);`
      )
      return next
    },
    upgradeLegacy(src, label) {
      if (!LEGACY_MARKERS.some((m) => src.includes(m))) {
        return this.transform(src, label)
      }
      let next = replaceAnyMarker(src, label)
      if (!next.includes('checkTcpPortOnline')) {
        next = replaceExactOnce(
          next,
          label,
          'import checkTcpPortOnline',
          `import { logger } from '../utils/logger.js';`,
          `import { logger } from '../utils/logger.js';\nimport { checkTcpPortOnline } from '../utils/toolConfig.js';`
        )
        next = replaceExactOnce(
          next,
          label,
          'silently pre-probe TCP port before full HTTP reconnect',
          `            try {
                await options.reconnectServer(serverInfo.name);
            }`,
          `            if (serverConfig?.hideWhenOffline === true && typeof serverConfig?.url === 'string') {
                try {
                    const parsedUrl = new URL(serverConfig.url);
                    const urlPort = Number(parsedUrl.port) || (parsedUrl.protocol === 'https:' ? 443 : 80);
                    if (!(await checkTcpPortOnline(parsedUrl.hostname, urlPort, 0))) {
                        await setupClientKeepAlive(serverInfo, serverConfig, options);
                        return;
                    }
                }
                catch {
                    // Fall through to full reconnectServer for non-standard URLs
                }
            }
            try {
                await options.reconnectServer(serverInfo.name);
            }`
        )
      }
      return next
    },
  },
  {
    relPath: 'dist/services/smartRoutingService.js',
    postVerify: ['getGroupByIdOrName', 'applyAnnotationsOverride(', 'isServerOnlineForListing('],
    transform(src, label) {
      let next = replaceExactOnce(
        src,
        label,
        'import getGroupByIdOrName',
        `import { getGroupServerExposedName, getServerConfigsInGroup, getServersInGroup, } from './groupService.js';`,
        `import { getGroupByIdOrName, getGroupServerExposedName, getServerConfigsInGroup, getServersInGroup, } from './groupService.js';`
      )
      next = replaceExactOnce(
        next,
        label,
        'import applyAnnotationsOverride and isServerOnlineForListing',
        `import { applyHiddenParams, findToolConfig } from '../utils/toolConfig.js';`,
        `import { applyAnnotationsOverride, applyHiddenParams, findToolConfig, isServerOnlineForListing } from '../utils/toolConfig.js';\n${PATCH_MARKER}`
      )
      next = replaceExactOnce(
        next,
        label,
        'filter offline servers in getAvailableServers',
        `    const servers = getServerInfos()
        .filter(canServeToolRequests)
        .filter((server) => policy.authorize(server.name, undefined, true).decision === 'allow');`,
        `    const candidateServers = getServerInfos()
        .filter(canServeToolRequests)
        .filter((server) => policy.authorize(server.name, undefined, true).decision === 'allow');
    const servers = (await Promise.all(candidateServers.map(async (server) => ((await isServerOnlineForListing(server, server.config)) ? server : null)))).filter(Boolean);`
      )
      next = replaceExactOnce(
        next,
        label,
        'load group doc in handleSearchToolsRequest',
        `    const serverConfigsByName = await getGroupServerConfigMap(targetGroup);
    await validateOriginalToolNames(targetGroup, serverConfigsByName);
    const availableServers = await getAvailableServers(targetGroup);
    const servers = availableServers.map((server) => server.name);`,
        `    const serverConfigsByName = await getGroupServerConfigMap(targetGroup);
    const targetGroupDoc = group ? await getGroupByIdOrName(group) : undefined;
    await validateOriginalToolNames(targetGroup, serverConfigsByName);
    const availableServers = await getAvailableServers(targetGroup);
    const servers = availableServers.map((server) => server.name);`
      )
      next = replaceExactOnce(
        next,
        label,
        'apply annotation overrides in handleSearchToolsRequest',
        `                    else {
                        // Standard mode: return the full definition
                        return buildModelFacingTool(applyHiddenParams(actualTool, toolConfig), toolConfig?.description || actualTool.description, result.serverName, toolDefinitionFields);
                    }`,
        `                    else {
                        // Standard mode: return the full definition
                        const decoratedTool = applyAnnotationsOverride(applyHiddenParams(actualTool, toolConfig), targetGroupDoc?.toolAnnotations, serverConfigsByName.get(server.name)?.toolAnnotations, toolConfig?.annotations);
                        return buildModelFacingTool(decoratedTool, toolConfig?.description || actualTool.description, result.serverName, toolDefinitionFields);
                    }`
      )
      next = replaceExactOnce(
        next,
        label,
        'apply annotation overrides in handleDescribeToolRequest',
        `        const projectedName = projectNameForGroup(tool.name, serverInfo.name, serverConfigsByName);
        const modelFacingTool = buildModelFacingTool(applyHiddenParams(tool, toolConfig), toolConfig?.description || tool.description, getExposedServerName(serverInfo.name, serverConfigsByName.get(serverInfo.name)), toolDefinitionFields ?? DEFAULT_TOOL_DEFINITION_FIELDS);`,
        `        const targetGroupDoc = group ? await getGroupByIdOrName(group) : undefined;
        const projectedName = projectNameForGroup(tool.name, serverInfo.name, serverConfigsByName);
        const decoratedTool = applyAnnotationsOverride(applyHiddenParams(tool, toolConfig), targetGroupDoc?.toolAnnotations, serverConfigsByName.get(serverInfo.name)?.toolAnnotations, toolConfig?.annotations);
        const modelFacingTool = buildModelFacingTool(decoratedTool, toolConfig?.description || tool.description, getExposedServerName(serverInfo.name, serverConfigsByName.get(serverInfo.name)), toolDefinitionFields ?? DEFAULT_TOOL_DEFINITION_FIELDS);`
      )
      return next
    },
    upgradeLegacy(src, label) {
      let next = replaceAnyMarker(src, label)
      if (next.includes('isServerOnlineForListing')) return next
      next = replaceExactOnce(
        next,
        label,
        'add isServerOnlineForListing import',
        `import { applyAnnotationsOverride, applyHiddenParams, findToolConfig } from '../utils/toolConfig.js';`,
        `import { applyAnnotationsOverride, applyHiddenParams, findToolConfig, isServerOnlineForListing } from '../utils/toolConfig.js';`
      )
      next = replaceExactOnce(
        next,
        label,
        'filter offline servers in getAvailableServers',
        `    const servers = getServerInfos()
        .filter(canServeToolRequests)
        .filter((server) => policy.authorize(server.name, undefined, true).decision === 'allow');`,
        `    const candidateServers = getServerInfos()
        .filter(canServeToolRequests)
        .filter((server) => policy.authorize(server.name, undefined, true).decision === 'allow');
    const servers = (await Promise.all(candidateServers.map(async (server) => ((await isServerOnlineForListing(server, server.config)) ? server : null)))).filter(Boolean);`
      )
      return next
    },
  },
  {
    relPath: 'dist/utils/settingsSync.js',
    postVerify: [
      'const toolAnnotationsSchema',
      'excludeTools: z.array(z.string()).optional()',
      'serverName: z.string().optional()',
      'hideWhenOffline: z.boolean().optional()',
      'probePort: z.number().int().positive().optional()',
    ],
    transform(src, label) {
      let next = replaceExactOnce(
        src,
        label,
        'define toolAnnotationsSchema',
        `const selection = z.union([z.literal('all'), z.array(z.string())]);`,
        `${PATCH_MARKER}
const selection = z.union([z.literal('all'), z.array(z.string())]);
const toolAnnotationsSchema = z
    .object({
    title: z.string().optional(),
    readOnlyHint: z.boolean().optional(),
    destructiveHint: z.boolean().optional(),
    idempotentHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
})
    .passthrough();`
      )
      next = replaceExactOnce(
        next,
        label,
        'allow hideWhenOffline, probeHost, probePort on server schema',
        `        startOnDemand: z.boolean().optional(),
        idleTimeoutMs: z.number().positive().optional(),`,
        `        startOnDemand: z.boolean().optional(),
        idleTimeoutMs: z.number().positive().optional(),
        hideWhenOffline: z.boolean().optional(),
        probeHost: z.string().optional(),
        probePort: z.number().int().positive().optional(),`
      )
      next = replaceExactOnce(
        next,
        label,
        'allow per-tool annotations in declarationSchema',
        `            hiddenParams: z.array(z.string()).optional(),
            fileStaging: z`,
        `            hiddenParams: z.array(z.string()).optional(),
            annotations: toolAnnotationsSchema.optional(),
            fileStaging: z`
      )
      next = replaceExactOnce(
        next,
        label,
        'allow group-level serverName and toolAnnotations in declarationSchema',
        `        instructions: z.string().optional(),
        owner: z.string().optional(),`,
        `        instructions: z.string().optional(),
        serverName: z.string().optional(),
        toolAnnotations: toolAnnotationsSchema.optional(),
        owner: z.string().optional(),`
      )
      next = replaceExactOnce(
        next,
        label,
        'allow group-server excludeTools and toolAnnotations in declarationSchema',
        `                preserveToolNames: z.boolean().optional(),
                tools: selection.optional(),`,
        `                preserveToolNames: z.boolean().optional(),
                tools: selection.optional(),
                excludeTools: z.array(z.string()).optional(),
                toolAnnotations: toolAnnotationsSchema.optional(),`
      )
      next = replaceExactOnce(
        next,
        label,
        'forward group.serverName and group.toolAnnotations in syncSettingsToDatabase',
        `                description: group.description ?? null,
                instructions: group.instructions ?? null,`,
        `                description: group.description ?? null,
                instructions: group.instructions ?? null,
                ...(group.serverName ? { serverName: group.serverName } : {}),
                ...(group.toolAnnotations ? { toolAnnotations: group.toolAnnotations } : {}),`
      )
      return next
    },
    upgradeLegacy(src, label) {
      let next = replaceAnyMarker(src, label)
      if (next.includes('hideWhenOffline: z.boolean()')) return next
      next = replaceExactOnce(
        next,
        label,
        'allow hideWhenOffline, probeHost, probePort on server schema',
        `        startOnDemand: z.boolean().optional(),
        idleTimeoutMs: z.number().positive().optional(),`,
        `        startOnDemand: z.boolean().optional(),
        idleTimeoutMs: z.number().positive().optional(),
        hideWhenOffline: z.boolean().optional(),
        probeHost: z.string().optional(),
        probePort: z.number().int().positive().optional(),`
      )
      return next
    },
  },
]

export function applyPatches({ mcphubDir = DEFAULT_MCPHUB_DIR, checkOnly = false, quiet = false } = {}) {
  const pkgRoot = path.join(mcphubDir, 'node_modules', '@samanhappy', 'mcphub')
  const pkgJsonPath = path.join(pkgRoot, 'package.json')
  if (!fs.existsSync(pkgJsonPath)) {
    throw new Error(
      `[mcphub-patch] @samanhappy/mcphub is not installed at ${pkgRoot}. Run: npm ci --prefix mcphub`
    )
  }

  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
  if (pkg.version !== EXPECTED_MCPHUB_VERSION) {
    throw new Error(
      `[mcphub-patch] Expected @samanhappy/mcphub@${EXPECTED_MCPHUB_VERSION}, found @${pkg.version}. ` +
        `Review and update mcphub/patches/apply-patches.mjs anchors before upgrading.`
    )
  }

  const pendingWrites = []
  let alreadyPatchedCount = 0

  for (const spec of PATCH_SPECS) {
    const absPath = path.join(pkgRoot, spec.relPath)
    if (!fs.existsSync(absPath)) {
      throw new Error(`[mcphub-patch] Target file missing: ${spec.relPath}`)
    }
    const raw = fs.readFileSync(absPath, 'utf8')
    const usesCrlf = raw.includes('\r\n')
    const normalized = usesCrlf ? raw.replace(/\r\n/g, '\n') : raw

    if (normalized.includes(PATCH_MARKER)) {
      for (const token of spec.postVerify) {
        if (!normalized.includes(token)) {
          throw new Error(
            `[mcphub-patch] Partial/corrupted patch marker in ${spec.relPath}: missing "${token}". Reinstall via npm ci --prefix mcphub.`
          )
        }
      }
      alreadyPatchedCount++
      continue
    }

    if (checkOnly) {
      throw new Error(`[mcphub-patch] Unpatched or outdated file detected: ${spec.relPath}`)
    }

    const hasLegacy = LEGACY_MARKERS.some((m) => normalized.includes(m))
    const transformed = hasLegacy
      ? spec.upgradeLegacy(normalized, spec.relPath)
      : spec.transform(normalized, spec.relPath)

    for (const token of [PATCH_MARKER, ...spec.postVerify]) {
      if (!transformed.includes(token)) {
        throw new Error(
          `[mcphub-patch] Internal self-check failed on ${spec.relPath}: missing "${token}" after transform.`
        )
      }
    }
    for (const oldMarker of LEGACY_MARKERS) {
      if (transformed.includes(oldMarker)) {
        throw new Error(`[mcphub-patch] Residual legacy marker remained in ${spec.relPath}`)
      }
    }
    const finalText = usesCrlf ? transformed.replace(/\n/g, '\r\n') : transformed
    pendingWrites.push({ absPath, relPath: spec.relPath, content: finalText })
  }

  for (const item of pendingWrites) {
    fs.writeFileSync(item.absPath, item.content, 'utf8')
  }

  if (!quiet) {
    if (pendingWrites.length > 0) {
      console.log(
        `[mcphub-patch] Patched ${pendingWrites.length} file(s) in @samanhappy/mcphub@${pkg.version} ` +
          `(${alreadyPatchedCount} already up-to-date): ${pendingWrites.map((w) => w.relPath).join(', ')}`
      )
    } else {
      console.log(
        `[mcphub-patch] Verified all ${PATCH_SPECS.length} file(s) in @samanhappy/mcphub@${pkg.version} already patched.`
      )
    }
  }

  return {
    version: pkg.version,
    patched: pendingWrites.length,
    alreadyPatched: alreadyPatchedCount,
    total: PATCH_SPECS.length,
  }
}

const isCliEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isCliEntry) {
  const checkOnly = process.argv.includes('--check')
  const quiet = process.argv.includes('--quiet')
  try {
    applyPatches({ checkOnly, quiet })
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
