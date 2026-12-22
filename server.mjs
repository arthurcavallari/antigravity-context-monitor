/** @fileoverview Thin routing entrypoint for the Context Monitor sidecar. */
import { realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FallbackResponse,
  createAgyCssHandler,
  createAssetHandler,
  createShellClientHandler,
  createShellCssHandler,
} from 'antigravity-sidecar-kit/server';
import { registerUiRoutes } from 'antigravity-sidecar-kit';
import { exitWithLanguageServer } from 'antigravity-sidecar-kit/lifecycle';
import { registerStateSyncRoutes, getCurrentRequestContext } from 'antigravity-sidecar-kit/state-sync';
import {
  MUTATION_ROUTES,
  SIDECAR_ID,
  UI_STATIC_ASSETS,
  createSidecarAppInstance,
  resolveAppDataDir,
  resolveMonitorDataDir,
  wrapMonitorStateSync,
} from './lib/constants.mjs';
import { fetchFullTelemetry } from './lib/context-telemetry.mjs';
import { fetchDiagnosticsSnapshot } from './lib/diagnostics.mjs';
import { createExporter } from './lib/exporter.mjs';
import { buildMcpTools, checkMonitorAuth, createMonitorMutators } from './lib/mcp-tools.mjs';
import { applyMonitorToolbarPinUpdate, readMonitorSettings } from './lib/toolbar-pin.mjs';

const sdk = await import('sidecar_sdk').catch(() => null);
const Response = sdk?.Response || FallbackResponse;
const __filename = realpathSync(fileURLToPath(import.meta.url));
const UI_DIR = join(dirname(__filename), 'ui');
const ASSETS_DIR = join(dirname(__filename), 'assets');
let isMain = false;
try {
  isMain = realpathSync(resolve(process.argv[1])) === __filename;
} catch {
  /* ignore */
}
let lastActiveCascadeId = '';

export function createMonitorStateSync(targetApp, options = {}) {
  const mutators = createMonitorMutators(options.rpcOptions || {}, options.mutators || {});
  let sync;
  const mcpTools = buildMcpTools({
    getSync: () => sync,
    rpcOpts: options.rpcOptions || {},
    fetchTelemetry: options.fetchTelemetry || fetchFullTelemetry,
    onCascadeId: (id) => {
      lastActiveCascadeId = id;
    },
  });
  const resolveConversation = (data, ctx) => {
    const expConv = data.conversationId ?? data.conversation_id ?? data.cascadeId ?? ctx?.query?.conversationId;
    const isNew = typeof expConv === 'string' && expConv.trim().toLowerCase() === '_new';
    const fallbackConv = options.notifyAgent ? 'default' : '';
    return isNew
      ? (fallbackConv || '_new')
      : String(expConv || lastActiveCascadeId || targetApp?.config?.conversationId || fallbackConv);
  };
  const env = options.env || process.env;
  const hasExplicitDir = options.dataDir !== undefined || options.dataRoot !== undefined;
  const monitorDataDir = hasExplicitDir ? '' : resolveMonitorDataDir(env);
  const appDataDir = hasExplicitDir ? '' : resolveAppDataDir(env);
  if (!hasExplicitDir && (!monitorDataDir || !appDataDir)) {
    throw new Error('Invalid Antigravity profile data directory configuration');
  }
  const disablePersistence = options.dataDir === '' || options.dataDir === false;
  sync = registerStateSyncRoutes(targetApp, {
    sidecarId: SIDECAR_ID,
    initialState: () => ({ lastMutationAt: 0, lastAction: null }),
    mcpTools,
    resolveConversation,
    ...(disablePersistence
      ? { persistOnInit: false }
      : !hasExplicitDir
        ? {
            dataDir: dirname(monitorDataDir),
            brainDir: join(appDataDir, 'brain'),
          }
        : {}),
    ...options,
  });
  if (disablePersistence) {
    sync.dataDir = '';
    if (sync.globalState) sync.globalState.statePath = '';
  }
  return wrapMonitorStateSync(sync, {
    mutators,
    checkAuth: (d, ctx = {}) => checkMonitorAuth(sync, d, ctx),
  });
}

export const app = createSidecarAppInstance(sdk);
for (const [route, file, type] of UI_STATIC_ASSETS) {
  app.page(route, createAssetHandler(UI_DIR, file, type, { ResponseClass: Response }));
}
const logoHandler = createAssetHandler(ASSETS_DIR, 'logo.svg', 'image/svg+xml', { ResponseClass: Response });
app.page('/logo.svg', async (req) => {
  const res = await logoHandler(req);
  if (!res || res.status !== 200) return res;
  return new Response(res.body, {
    status: res.status,
    contentType: res.contentType || 'image/svg+xml',
    headers: { ...(res.headers || {}), 'Cache-Control': 'private, max-age=300' },
  });
});
app.page('/compiled_tailwind.css', createAgyCssHandler({ ResponseClass: Response }));
app.page('/shell.css', createShellCssHandler({ ResponseClass: Response }));
app.page('/shell.js', createShellClientHandler({ ResponseClass: Response }));
registerUiRoutes(app, { modules: ['core', 'tabs', 'overlays', 'controls', 'surfaces'], ResponseClass: Response });
export const stateSync = createMonitorStateSync(app, isMain ? {} : { dataDir: '' });
export const exporter = createExporter();

export function createToolbarPinRouteHandler(options = {}) {
  const { stateSync: targetSync, isMain: mainMode = false, dataDir, pluginsDir, sidecarsDir, env, immediate = false } = options;
  return async (d, ctx) => {
    const authErr = targetSync?.checkAuth ? targetSync.checkAuth(d, ctx) : null;
    if (authErr) return authErr;
    const rawVal = d?.pinToToolbar !== undefined ? d.pinToToolbar : d?.enabled;
    if (typeof rawVal !== 'boolean') {
      return { ok: false, status: 400, error: 'pinToToolbar must be a boolean' };
    }
    const effectiveDataDir = dataDir !== undefined ? dataDir : (mainMode ? undefined : '');
    const shouldSyncManifests = options.syncManifests !== undefined
      ? Boolean(options.syncManifests)
      : (mainMode || Boolean(pluginsDir || sidecarsDir));
    return applyMonitorToolbarPinUpdate(rawVal, {
      dataDir: effectiveDataDir,
      pluginsDir,
      sidecarsDir,
      ...(env ? { env } : {}),
      res: ctx?.res || getCurrentRequestContext?.()?.res,
      immediate,
      syncManifests: shouldSyncManifests,
    });
  };
}

const handleTelemetry = async (d, ctx) => {
  const authErr = stateSync.checkAuth(d, ctx);
  if (authErr) return authErr;
  const res = await fetchFullTelemetry({
    cascadeId: String(d?.cascadeId || ''),
    hostCascadeId: String(d?.hostCascadeId || ''),
    workspaceUris: Array.isArray(d?.workspaceUris) ? d.workspaceUris : [],
    includeSubagentCost: Boolean(d?.includeSubagentCost),
  });
  if (res?.session?.cascadeId) lastActiveCascadeId = res.session.cascadeId;
  const settings = isMain ? readMonitorSettings({ env: process.env }) : { pinToToolbar: true };
  return res && typeof res === 'object' ? { ...res, settings } : res;
};
for (const m of ['POST', 'GET']) {
  app.api('/api/telemetry', handleTelemetry, m);
}
app.api('/api/settings/toolbar-pin', createToolbarPinRouteHandler({ stateSync, isMain }), 'POST');
app.api('/api/diagnostics', async (d, ctx) => stateSync.checkAuth(d, ctx) || fetchDiagnosticsSnapshot({
  includeLogs: Boolean(d?.includeLogs),
  ...(Array.isArray(d?.steps) ? { steps: d.steps } : {}),
}), 'POST');
app.api('/api/export', async (d, ctx) => {
  const authErr = stateSync.checkAuth(d, ctx);
  if (authErr) return authErr;
  try {
    return await exporter.exportMarkdown(d || {});
  } catch (err) {
    return { ok: false, status: err?.statusCode || 500, error: String(err?.message || err) };
  }
}, 'POST');
for (const [p, act] of MUTATION_ROUTES) {
  app.api(p, async (d, ctx) => stateSync.checkAuth(d, ctx) || (await stateSync.mutate(act, d || {})).result, 'POST');
}
if (sdk?.SidecarApp && isMain) {
  const cleanup = () => stateSync.stop();
  process.once('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => process.exit(0));
  }
  await app.run();
  exitWithLanguageServer({ app, onExit: cleanup });
}
