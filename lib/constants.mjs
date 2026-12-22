/**
 * @fileoverview Shared constants, context ceilings, category metadata, and JSON config helpers.
 */

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APP_STORAGE_PATH,
  DEFAULT_CONFIG_PATH,
  readJsonFile,
  writeJsonAtomic,
  writeJsonNoBom,
} from 'antigravity-sidecar-kit/config';
import {
  getCurrentRequestContext,
  removeServerInfo,
  runAgentApiAsync,
  sanitizeConversationId,
  writeServerInfo,
} from 'antigravity-sidecar-kit/state-sync';

const __dirname = realpathSync(dirname(fileURLToPath(import.meta.url)));

export const writeJsonFile = writeJsonNoBom;

export {
  APP_STORAGE_PATH,
  DEFAULT_CONFIG_PATH,
  readJsonFile,
  writeJsonAtomic,
};

export const SIDECAR_ID = 'context-monitor';
export const PLUGIN_ID = 'context-monitor';
export const PLUGIN_SIDECAR_ID = 'context-monitor/context-monitor';
export const PLUGIN_MANAGED_RECEIPT = '.context-monitor-plugin.json';

const MONITOR_SCOPED_ID_RE = /^[a-z0-9][a-z0-9._-]*\/context-monitor$/i;

export function getActiveMonitorSidecarId(env = process.env) {
  const fromEnv = typeof env?.ANTIGRAVITY_SIDECAR_ID === 'string' ? env.ANTIGRAVITY_SIDECAR_ID.trim() : '';
  if (fromEnv === SIDECAR_ID || fromEnv === PLUGIN_SIDECAR_ID || MONITOR_SCOPED_ID_RE.test(fromEnv)) {
    return fromEnv;
  }
  return SIDECAR_ID;
}

export const REPO_ROOT = process.env.SIDECAR_REPO_ROOT
  ? resolve(process.env.SIDECAR_REPO_ROOT)
  : resolve(__dirname, '..');

export function isStrictPlatformAbsolutePath(raw, platform = process.platform) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.trim() !== raw) return false;
  if (/[\0,;]/.test(raw)) return false;
  if (raw.split(/[\\/]+/).includes('..')) return false;
  if (platform === 'win32') {
    if (/^[\\/]{2}[.?][\\/]/.test(raw)) return false;
    const isDrive = /^[A-Za-z]:[\\/]/.test(raw);
    const isUnc = /^\\\\(?![.?]\\)[^\\/?]+[\\/][^\\/?]+/.test(raw);
    if (!isDrive && !isUnc) return false;
    const afterDrive = isDrive ? raw.slice(2) : raw;
    return !afterDrive.includes(':');
  }
  return posix.isAbsolute(raw);
}

export function resolveAppDataDir(env = process.env, { platform = process.platform } = {}) {
  const pathMod = platform === 'win32' ? win32 : posix;
  const rawSidecarAppData = env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  if (typeof rawSidecarAppData === 'string' && rawSidecarAppData.length > 0) {
    return isStrictPlatformAbsolutePath(rawSidecarAppData, platform)
      ? pathMod.resolve(rawSidecarAppData)
      : '';
  }
  const rawAppData = env?.ANTIGRAVITY_APP_DATA_DIR;
  if (typeof rawAppData === 'string' && rawAppData.length > 0) {
    const trimmed = rawAppData.trim();
    return isStrictPlatformAbsolutePath(trimmed, platform) ? pathMod.resolve(trimmed) : '';
  }
  const rawExecData = env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (typeof rawExecData === 'string' && rawExecData.length > 0) {
    const trimmed = rawExecData.trim();
    if (!isStrictPlatformAbsolutePath(trimmed, platform)) return '';
    let cur = pathMod.resolve(trimmed);
    while (cur) {
      if (pathMod.basename(cur).toLowerCase() === 'sidecar_data') {
        return pathMod.dirname(cur);
      }
      const parent = pathMod.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  const homeRoot =
    [env?.USERPROFILE, env?.HOME].find((v) => isStrictPlatformAbsolutePath(v, platform)) ||
    homedir();
  return pathMod.join(homeRoot, '.gemini', 'antigravity');
}

export function resolveMonitorDataDir(
  env = process.env,
  { platform = process.platform, legacyStandalone = false } = {}
) {
  const pathMod = platform === 'win32' ? win32 : posix;
  const rawExecData = env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (typeof rawExecData === 'string' && rawExecData.length > 0) {
    const trimmed = rawExecData.trim();
    if (!isStrictPlatformAbsolutePath(trimmed, platform)) return '';
    const resolvedExec = pathMod.resolve(trimmed);
    const hangarMatch = resolvedExec.match(
      /^(.*?[\\/]sidecar_data)[\\/](?:hangar(?:--|[/\\])hangar|hangar|sidecar-hub)(?:[\\/]data)?$/i
    );
    if (hangarMatch) {
      return pathMod.join(hangarMatch[1], SIDECAR_ID, 'data');
    }
    const pluginSelfMatch = resolvedExec.match(
      /^(.*?[\\/]sidecar_data)[\\/]context-monitor(?:--|[/\\])context-monitor(?:[\\/]data)?$/i
    );
    if (pluginSelfMatch) {
      return pathMod.join(pluginSelfMatch[1], SIDECAR_ID, 'data');
    }
    const base = pathMod.basename(resolvedExec).toLowerCase();
    if (base === 'data') return resolvedExec;
    if (base === 'sidecar_data') return pathMod.join(resolvedExec, SIDECAR_ID, 'data');
    if (/(?:^|[\\/])sidecar_data(?:[\\/]|$)/i.test(resolvedExec)) {
      return pathMod.join(resolvedExec, 'data');
    }
    return pathMod.join(resolvedExec, 'sidecar_data', SIDECAR_ID, 'data');
  }
  const appData = resolveAppDataDir(env, { platform });
  if (!appData) return '';
  const hasExplicitProfile =
    (typeof env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR === 'string' &&
      env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR.length > 0) ||
    (typeof env?.ANTIGRAVITY_APP_DATA_DIR === 'string' && env.ANTIGRAVITY_APP_DATA_DIR.length > 0);
  if (legacyStandalone && !hasExplicitProfile) {
    return pathMod.join(appData, 'sidecars', SIDECAR_ID, '.data');
  }
  return pathMod.join(appData, 'sidecar_data', SIDECAR_ID, 'data');
}

const GEMINI_BRAIN_RE = /(?:^|\/)\.gemini\/antigravity(?:-[a-z0-9_-]+)?\/brain\//i;

function normalizePathForPrefixMatch(raw = '') {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  try {
    s = decodeURIComponent(s);
  } catch {}
  s = s.replace(/\\/g, '/');
  if (/^file:\/\//i.test(s)) {
    s = s.slice(7);
    if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
    else if (s && !s.startsWith('/')) s = `//${s}`;
  }
  return s.replace(/\/+$/, '').toLowerCase();
}

export function isBrainArtifactPath(candidate = '', env = process.env, options = {}) {
  const norm = normalizePathForPrefixMatch(candidate);
  if (!norm) return false;
  if (GEMINI_BRAIN_RE.test(norm)) return true;
  const appData =
    options?.appDataDir !== undefined
      ? String(options.appDataDir || '')
      : resolveAppDataDir(env, options);
  const normAppData = normalizePathForPrefixMatch(appData);
  if (!normAppData) return false;
  return norm.startsWith(`${normAppData}/brain/`);
}

export const GEMINI_CONTEXT_CEILING = 256_000;   // 256k Cortex harness autocompact ceiling
export const GEMINI_NATIVE_CEILING = 1_048_576;  // 1.0M native Gemini API window
export const CLAUDE_CONTEXT_CEILING = 200_000;   // 200k tokens
export const DEFAULT_CONTEXT_CEILING = 256_000;

function geminiFallback(
  modelId,
  label,
  thinkingEffort,
  nativeCeiling = GEMINI_NATIVE_CEILING,
  ceiling = GEMINI_CONTEXT_CEILING
) {
  return Object.freeze({
    modelId,
    label,
    thinkingEffort,
    ceiling,
    nativeCeiling,
  });
}

export const STATIC_MODEL_FALLBACKS = Object.freeze({
  MODEL_PLACEHOLDER_M535: geminiFallback('gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)', 'XHigh'),
  MODEL_PLACEHOLDER_M532: geminiFallback('gemini-4-neon-high', 'Gemini 4 Neon (High)', 'High'),
  MODEL_PLACEHOLDER_M533: geminiFallback('gemini-4-neon-medium', 'Gemini 4 Neon (Medium)', 'Medium'),
  MODEL_PLACEHOLDER_M534: geminiFallback('gemini-4-neon-low', 'Gemini 4 Neon (Low)', 'Low', GEMINI_CONTEXT_CEILING),
  MODEL_PLACEHOLDER_M427: geminiFallback('gemini-4-carbon-high', 'Gemini 4 Carbon (High)', 'High'),
  MODEL_PLACEHOLDER_M437: geminiFallback('gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)', 'Medium'),
  MODEL_PLACEHOLDER_M438: geminiFallback('gemini-4-carbon-low', 'Gemini 4 Carbon (Low)', 'Low', GEMINI_CONTEXT_CEILING),
  MODEL_PLACEHOLDER_M417: geminiFallback('gemini-4-argon-high', 'Gemini 4 Argon (High)', 'High'),
  MODEL_PLACEHOLDER_M418: geminiFallback('gemini-4-argon-medium', 'Gemini 4 Argon (Medium)', 'Medium'),
  MODEL_PLACEHOLDER_M419: geminiFallback('gemini-4-argon-low', 'Gemini 4 Argon (Low)', 'Low', GEMINI_CONTEXT_CEILING),
  MODEL_PLACEHOLDER_M528: geminiFallback('gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)', 'XHigh'),
  MODEL_PLACEHOLDER_M525: geminiFallback('gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)', 'High'),
  MODEL_PLACEHOLDER_M526: geminiFallback('gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)', 'Medium'),
  MODEL_PLACEHOLDER_M527: geminiFallback('gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)', 'Low', GEMINI_CONTEXT_CEILING),
  MODEL_PLACEHOLDER_M530: geminiFallback('gemini-4-hydrogen-tiered-high', 'Gemini Hydrogen (High)', 'High', GEMINI_NATIVE_CEILING, 512_000),
  MODEL_PLACEHOLDER_M531: geminiFallback('gemini-4-hydrogen-tiered-xhigh', 'Gemini Hydrogen (XHigh)', 'XHigh', GEMINI_NATIVE_CEILING, 512_000),
  MODEL_PLACEHOLDER_M578: geminiFallback('gemini-4-hydrogen-sonar', 'Gemini 4 Hydrogen Sonar', 'Low'),
  MODEL_PLACEHOLDER_M559: geminiFallback('gemini-helium-xhigh', 'Gemini Helium (XHigh)', 'XHigh', GEMINI_NATIVE_CEILING, 512_000),
  MODEL_PLACEHOLDER_M556: geminiFallback('gemini-helium-high', 'Gemini Helium (High)', 'High', GEMINI_NATIVE_CEILING, 512_000),
  MODEL_PLACEHOLDER_M557: geminiFallback('gemini-helium-medium', 'Gemini Helium (Medium)', 'Medium', GEMINI_NATIVE_CEILING, 512_000),
  MODEL_PLACEHOLDER_M558: geminiFallback('gemini-helium-low', 'Gemini Helium (Low)', 'Low', GEMINI_NATIVE_CEILING, 512_000),
  MODEL_PLACEHOLDER_M561: geminiFallback('gemini-helium-tiered-high', 'Gemini Helium (High)', 'High', GEMINI_NATIVE_CEILING, 512_000),
  MODEL_PLACEHOLDER_M562: geminiFallback('gemini-helium-tiered-xhigh', 'Gemini Helium (XHigh)', 'XHigh', GEMINI_NATIVE_CEILING, 512_000),
  MODEL_PLACEHOLDER_M669: geminiFallback('gemini-flash-worker-agy', 'Gemini Helium (Orchestrator)', 'XHigh', GEMINI_NATIVE_CEILING, 512_000),
  MODEL_PLACEHOLDER_M537: geminiFallback('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)', 'XHigh'),
  MODEL_PLACEHOLDER_M667: geminiFallback('gemini-pro-orchestrator', 'Orchestrator (Carbon)', 'High'),
  MODEL_PLACEHOLDER_M681: geminiFallback('gemini-pro-orchestrator-argon', 'Orchestrator (Argon)', 'High'),
  MODEL_PLACEHOLDER_M470: geminiFallback('gemini-nano-banana-3', 'Nano Banana 3', '', 131_072, 131_072),
  MODEL_PLACEHOLDER_M21: geminiFallback('gemini-3.1-flash-image', 'Gemini 3.1 Flash Image', '', 65_536, 65_536),
  MODEL_PLACEHOLDER_M322: geminiFallback('gemini-3.8-flash-tiered', 'Gemini 3.8 Flash', 'High'),
});

// antigravity-add-model lists each custom model under "custom-<the user's own model name>" and a
// borrowed Gemini provider. Such a model runs on the user's own provider, so Google plan limits,
// Gemini/Claude windows and the calibrated effort profiles don't describe it.
const CUSTOM_MODEL_ID_PATTERN = /^custom-/i;
const CUSTOM_API_PROVIDER_PATTERN = /CUSTOM/i;

export function isCustomModelId(modelId) {
  return CUSTOM_MODEL_ID_PATTERN.test(String(modelId || '').trim());
}

export function isCustomApiProvider(apiProvider) {
  return CUSTOM_API_PROVIDER_PATTERN.test(String(apiProvider || '').trim());
}

export function isCustomModelConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  if (isCustomModelId(cfg.modelId)) return true;
  // Native 2.31.0 BYOM custom_models entries carry a user-chosen modelId/label with no Model enum
  return Boolean(cfg.modelId && !cfg.modelOrAlias?.model && !cfg.modelEnum);
}

export const COMPACT_WARN_PCT = 80;
export const COMPACT_DANGER_PCT = 92;

export const MCP_META_TOOL_NAMES = new Set([
  'call_mcp_tool',
  'list_resources',
  'read_resource',
]);

export const CATEGORY_META = Object.freeze({
  messages: {
    id: 'messages',
    label: 'Messages',
    color: 'var(--chart-1, var(--chart-blue, #60a5fa))',
    inActiveContext: true,
  },
  systemTools: {
    id: 'systemTools',
    label: 'System tools',
    color: 'var(--chart-4, var(--chart-purple, #c084fc))',
    inActiveContext: true,
  },
  systemPrompt: {
    id: 'systemPrompt',
    label: 'System prompt',
    color: 'var(--chart-6, var(--cm-chart-teal, #38bdf8))',
    inActiveContext: true,
  },
  skills: {
    id: 'skills',
    label: 'Skills',
    color: 'var(--chart-2, var(--chart-yellow, #fbbf24))',
    inActiveContext: true,
  },
  mcpToolsActive: {
    id: 'mcpToolsActive',
    label: 'MCP tools',
    color: 'var(--chart-3, var(--chart-green, #34d399))',
    inActiveContext: true,
  },
  mcpToolsDeferred: {
    id: 'mcpToolsDeferred',
    label: 'MCP tools (deferred)',
    color: 'var(--cm-chart-slate, #64748b)',
    inActiveContext: false,
  },
  freeSpace: {
    id: 'freeSpace',
    label: 'Free space (to compact)',
    color: 'transparent',
    inActiveContext: false,
  },
});

export const UI_STATIC_ASSETS = Object.freeze([
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/index.html', 'index.html', 'text/html; charset=utf-8'],
  ['/theme-boot.js', 'theme-boot.js', 'text/javascript; charset=utf-8'],
  ['/styles.css', 'styles.css', 'text/css; charset=utf-8'],
  ['/components.css', 'components.css', 'text/css; charset=utf-8'],
  ['/core.js', 'core.js', 'text/javascript; charset=utf-8'],
  ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
  ['/components/context-drawers.js', 'components/context-drawers.js', 'text/javascript; charset=utf-8'],
  ['/components/subagent-drawer.js', 'components/subagent-drawer.js', 'text/javascript; charset=utf-8'],
  ['/components/context-tab.js', 'components/context-tab.js', 'text/javascript; charset=utf-8'],
  ['/components/cost-tab.js', 'components/cost-tab.js', 'text/javascript; charset=utf-8'],
  ['/components/mcp-budgets-tab.js', 'components/mcp-budgets-tab.js', 'text/javascript; charset=utf-8'],
  ['/components/diagnostics-tab.js', 'components/diagnostics-tab.js', 'text/javascript; charset=utf-8'],
]);

export const MUTATION_ROUTES = Object.freeze([
  ['/api/ai-credits/toggle', 'ai-credits-toggle'],
  ['/api/quota/ai-credits', 'ai-credits-toggle'],
  ['/api/mcp/toggle', 'mcp-toggle'],
  ['/api/mcp/refresh', 'mcp-refresh'],
  ['/api/terminals/close', 'close-terminal'],
  ['/api/diagnostics/close-terminal', 'close-terminal'],
  ['/api/sidecars/restart', 'restart-sidecar'],
  ['/api/diagnostics/restart-sidecar', 'restart-sidecar'],
]);

const META_OK_TTL_MS = 300_000;
const META_ERR_TTL_MS = 15_000;
const MAX_META_CACHE = 64;

export function installAsyncSidecarAgentRoutes(app, { runAgentApi = runAgentApiAsync } = {}) {
  if (!app || typeof app.api !== 'function') return app;
  const metaCache = new Map();
  const register = () => {
    app.api(
      '/_sidecar/get-conversation-metadata',
      async (data = {}) => {
        const cid = sanitizeConversationId(data?.conversationId);
        if (!cid) return {};
        const cached = metaCache.get(cid);
        if (cached && Date.now() < cached.expiresAt) return cached.value;
        const res = await runAgentApi(['get-conversation-metadata', cid], {
          projectId: data?.projectId || app.config?.projectId,
          timeoutMs: 3500,
        });
        while (metaCache.size >= MAX_META_CACHE) {
          const oldest = metaCache.keys().next().value;
          if (oldest === undefined) break;
          metaCache.delete(oldest);
        }
        metaCache.set(cid, {
          value: res,
          expiresAt: Date.now() + (res?.error ? META_ERR_TTL_MS : META_OK_TTL_MS),
        });
        return res;
      },
      'POST'
    );
  };
  register();
  if (typeof app.run === 'function' && !app._asyncAgentRoutesInstalled) {
    app._asyncAgentRoutesInstalled = true;
    const origRun = app.run.bind(app);
    app.run = (...args) => {
      const pending = origRun(...args);
      register();
      return Promise.resolve(pending).then((srv) => {
        register();
        return srv;
      });
    };
  }
  return app;
}

export function createSidecarAppInstance(sdk, options = {}) {
  const pages = new Map();
  const apis = new Map();
  let inst = null;
  try {
    inst = sdk?.SidecarApp ? new sdk.SidecarApp() : null;
  } catch {}
  if (!inst) {
    return { pages, apis, page: (p, fn) => pages.set(p, fn), api: (p, fn) => apis.set(p, fn), run: async () => null };
  }
  const origPage = inst.page.bind(inst);
  const origApi = inst.api.bind(inst);
  inst.pages = pages;
  inst.apis = apis;
  inst.page = (p, fn) => {
    const wrapped = (d) => fn(d ?? getCurrentRequestContext());
    pages.set(p, wrapped);
    return origPage(p, wrapped);
  };
  inst.api = (p, fn, m = 'POST') => {
    const wrapped = (d, ctx) => fn(d, ctx ?? getCurrentRequestContext());
    apis.set(p, wrapped);
    return origApi(p, wrapped, m);
  };
  return installAsyncSidecarAgentRoutes(inst, options);
}

export function wrapMonitorStateSync(sync, { mutators, checkAuth }) {
  const origMutate = sync.mutate.bind(sync);
  const origHandleMutate = sync.handleMutate.bind(sync);
  const origCheckAuth = typeof sync.checkAuth === 'function' ? sync.checkAuth.bind(sync) : null;
  sync.setState = (patch) => origMutate(patch);
  sync.writeServerInfo = (info = {}) =>
    writeServerInfo(sync.dataDir, {
      port: info.port || Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0) || 52320,
      pid: info.pid ?? process.pid,
      token: info.token ?? (process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || null),
    });
  sync.removeServerInfo = () => removeServerInfo(sync.dataDir);
  if (origCheckAuth) sync.checkAuth = origCheckAuth;
  else if (checkAuth) sync.checkAuth = checkAuth;
  sync.mutate = async (actionOrPatch, payload = {}) => {
    if (typeof actionOrPatch !== 'string') return origMutate(actionOrPatch, payload);
    const fn = Object.hasOwn(mutators, actionOrPatch) ? mutators[actionOrPatch] : null;
    if (typeof fn !== 'function') throw new Error(`Unknown mutation action: ${actionOrPatch}`);
    const result = await fn(payload);
    const prev = sync.getState() || {};
    const lastMutationAt = Math.max(Date.now(), (prev.lastMutationAt || 0) + 1);
    return { ...origMutate({ ...prev, lastMutationAt, lastAction: actionOrPatch, result }, { replace: true }), result };
  };
  sync.handleMutate = async (data, ctx = {}) => {
    if (!data || typeof data.action !== 'string') return origHandleMutate(data, ctx);
    const authErr = sync.checkAuth(data, ctx);
    if (authErr) return authErr;
    const fn = Object.hasOwn(mutators, data.action) ? mutators[data.action] : null;
    if (typeof fn !== 'function') return { ok: false, status: 400, error: `Unknown mutation action: ${data.action}` };
    try {
      const state = await sync.mutate(data.action, data.payload || {});
      return { ok: true, version: sync.globalState.currentVersion, state, result: state?.result };
    } catch (err) {
      return { ok: false, status: 500, error: String(err?.message || err) };
    }
  };
  return sync;
}
