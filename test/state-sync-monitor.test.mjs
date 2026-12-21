import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LAUNCHER_CONFIG, startContextMonitorLauncher } from '../launch.mjs';
import { app, createMonitorStateSync } from '../server.mjs';
import { scanSidecarCapabilities } from 'antigravity-sidecar-kit/scanner';
import { MCP_CONV_META_KEY } from 'antigravity-sidecar-kit/state-sync';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = join(ROOT_DIR, 'ui');

function readCommitted(file) {
  if (process.env.CI) return JSON.parse(readFileSync(join(ROOT_DIR, file), 'utf8'));
  const cleanGitEnv = { ...process.env };
  for (const k of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  ]) {
    delete cleanGitEnv[k];
  }
  try {
    const staged = execFileSync(
      'git',
      ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '--', file],
      { cwd: ROOT_DIR, env: cleanGitEnv, encoding: 'utf8' }
    ).trim();
    const ref = staged ? `:${file}` : `HEAD:${file}`;
    return JSON.parse(
      execFileSync('git', ['show', ref], { cwd: ROOT_DIR, env: cleanGitEnv, encoding: 'utf8' })
    );
  } catch {
    return JSON.parse(readFileSync(join(ROOT_DIR, file), 'utf8'));
  }
}

function collectRuntimeSourceFiles(dir, out = []) {
  const skipDirs = new Set(['node_modules', '.git', 'test', 'tests', 'scripts', '.idea']);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectRuntimeSourceFiles(full, out);
    else if (/\.(m?js|cjs)$/.test(entry.name) && entry.name !== 'setup.mjs') out.push(full);
  }
  return out;
}

test('launch.mjs exports expected config and repo preserves TIER_1_TELEMETRY in Hangar scanner', async () => {
  assert.equal(LAUNCHER_CONFIG.sidecarId, 'context-monitor');
  assert.equal(LAUNCHER_CONFIG.entryScript, 'server.mjs');
  assert.equal(LAUNCHER_CONFIG.port, 52320);
  assert.equal(LAUNCHER_CONFIG.healthPath, '/api/telemetry');

  let calledWith = null;
  await startContextMonitorLauncher({
    runLauncher: async (opts) => {
      calledWith = opts;
      return { child: { pid: 9999 } };
    },
  });
  assert.equal(calledWith.port, 52320);
  assert.equal(calledWith.healthPath, '/api/telemetry');

  const files = collectRuntimeSourceFiles(ROOT_DIR);
  assert.ok(files.length >= 8);
  const tier2Regex = /node:child_process|['"]child_process['"]/;
  const tier3Regex = /StartCascade|SendUserCascadeMessage|sidecar\.agent\.(sendMessage|startConversation)/;
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    assert.equal(tier2Regex.test(src), false, `TIER_2 match in ${file}`);
    assert.equal(tier3Regex.test(src), false, `TIER_3 match in ${file}`);
  }
  const scanRes = scanSidecarCapabilities(ROOT_DIR, { sidecarJson: readCommitted('sidecar.json') });
  assert.equal(scanRes.capabilityTier, 'TIER_1_TELEMETRY', JSON.stringify(scanRes));
  assert.equal(scanRes.hasAgentControl, false);
  assert.equal(scanRes.hasManifestAgentControl, false);
  assert.equal(scanRes.hasChildProcess, false);
  const stylesSrc = readFileSync(join(UI_DIR, 'styles.css'), 'utf8');
  assert.ok(stylesSrc.includes('--agy-ink-soft'));
  assert.ok(stylesSrc.includes('forced-colors: active'));

  for (const cssRel of ['styles.css', 'components.css']) {
    const css = readFileSync(join(UI_DIR, cssRel), 'utf8');
    const packedCss = css.split(/\r?\n/).filter((l) => (l.match(/;/g) || []).length >= 3);
    assert.deepEqual(packedCss, [], `ui/${cssRel} contains packed multi-property single-line rules`);
  }

  for (const jsRel of [
    'app.js',
    'core.js',
    'components/context-tab.js',
    'components/cost-tab.js',
    'components/context-drawers.js',
    'components/subagent-drawer.js',
    'components/mcp-budgets-tab.js',
    'components/diagnostics-tab.js',
  ]) {
    const src = readFileSync(join(UI_DIR, jsRel), 'utf8');
    const commaDecls = src
      .split(/\r?\n/)
      .filter((l) => /^\s*(let|const)\s+[A-Za-z0-9_$]+\s*=\s*[^,;(]+,\s*[A-Za-z0-9_$]+\s*=/.test(l));
    assert.deepEqual(commaDecls, [], `ui/${jsRel} contains comma-chained variable declarations`);
    const multiStmt = src
      .split(/\r?\n/)
      .filter((l) => !l.includes('for (') && (l.match(/;/g) || []).length >= 3);
    assert.deepEqual(multiStmt, [], `ui/${jsRel} contains packed multi-statement lines`);
    for (const deadIdentifier of [
      'wireContextInteractiveElements',
      'wireMcpInteractiveElements',
      'wireDiagnosticsInteractiveElements',
      '_cmFixHandled',
    ]) {
      assert.equal(src.includes(deadIdentifier), false, `ui/${jsRel} must not contain ${deadIdentifier}`);
    }
  }
  for (const [relFile, maxLines] of [
    ['server.mjs', 300],
    ['lib/mcp-tools.mjs', 85],
    ['ui/app.js', 300],
    ['ui/components/cost-tab.js', 350],
  ]) {
    const count = readFileSync(join(ROOT_DIR, relFile), 'utf8').split(/\r?\n/).length;
    assert.ok(count <= maxLines, `${relFile} has ${count} lines, exceeding ceiling ${maxLines}`);
  }
});

test('StateSync mutators, /api/notify, and /mcp tools including conversation_id scoping', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'cm-sync-test-'));
  try {
    const calls = [];
    let notified = null;
    const mockApp = {
      apis: new Map(),
      api(path, fn) {
        this.apis.set(path, fn);
      },
    };
    const sync = createMonitorStateSync(mockApp, {
      dataRoot: tmpRoot,
      notifyAgent: async (msg, opts) => {
        notified = { msg, opts };
      },
      fetchTelemetry: async (opts) => {
        calls.push({ fn: 'fetchFullTelemetry', opts });
        return {
          session: { cascadeId: opts.hostCascadeId || opts.cascadeId || 'default', title: 'Test Session' },
          context: { totalUsedTokens: 512 },
          cost: {
            callCount: 3,
            totalTokens: 12000,
            totalCostUsd: 0.08,
            formattedTotalCost: '$0.08',
            totalCredits: 15,
            totalCreditsCostUsd: 0.15,
            formattedCreditsCost: '~$0.15',
            durationFormatted: '3m',
            billing: { isCustom: false, fiveHourLeftPct: 70, weeklyLeftPct: 80 },
            markdownReport: '### Session Usage Summary\n\n- Total Production Tokens (`Main`): **12,000**',
            breakdownRows: [{ key: 'Main::carbon', label: 'Gemini 4 Carbon', calls: 3, costUsd: 0.08 }],
            rollup: { chatCount: 1, todayCostUsd: 0.08, sevenDayCostUsd: 0.42, sevenDayCredits: 15 },
          },
        };
      },
      mutators: {
        'mcp-toggle': async (p) => {
          calls.push({ fn: 'mcp-toggle', p });
          return { ok: true, ...p };
        },
        'mcp-refresh': async (p) => {
          calls.push({ fn: 'mcp-refresh', p });
          return { refreshed: true };
        },
        'ai-credits-toggle': async (p) => {
          calls.push({ fn: 'ai-credits-toggle', p });
          return { useAiCredits: Boolean(p?.enabled) };
        },
        'restart-sidecar': async (p) => {
          calls.push({ fn: 'restart-sidecar', p });
          return { restarted: p?.id || p?.sidecarId };
        },
        'close-terminal': async (p) => {
          calls.push({ fn: 'close-terminal', p });
          return { closed: p?.id || p?.terminalId };
        },
      },
    });

    let lastVal = null;
    for (const [action, payload, expectedKey, staleKey] of [
      ['mcp-toggle', { serverName: 'github', enabled: true }, 'serverName', null],
      ['mcp-refresh', { serverName: 'github' }, 'refreshed', 'serverName'],
      ['ai-credits-toggle', { enabled: true }, 'useAiCredits', 'refreshed'],
      ['restart-sidecar', { sidecarId: 'sc-1' }, 'restarted', 'useAiCredits'],
      ['close-terminal', { terminalId: 'term-1' }, 'closed', 'restarted'],
    ]) {
      const res = await mockApp.apis.get('/api/mutate')({ action, payload }, {});
      assert.equal(res.ok, true);
      assert.equal(res.state.lastAction, action);
      assert.ok(res.state.lastMutationAt > 0);
      assert.ok(expectedKey in res.state.result, `Expected ${expectedKey} in result`);
      if (staleKey) assert.equal(staleKey in res.state.result, false, `Stale key ${staleKey} leaked into ${action} result`);
      lastVal = res.state.result;
    }
    assert.deepEqual(lastVal, { closed: 'term-1' });

    const notifyRes = await mockApp.apis.get('/api/notify')({ message: 'Sidecar unhealthy', severity: 'warning', triggerTurn: true, conversationId: '_new' }, {});
    assert.equal(notifyRes.ok, true);
    assert.match(notified.msg, /Sidecar unhealthy/);
    assert.equal(notified.opts.conversationId, 'default');
    assert.equal(notified.opts.severity, 'warning');
    assert.equal(notified.opts.triggerTurn, true);

    const callMcp = (rpc) => mockApp.apis.get('/mcp')(rpc, {});
    const initRes = await callMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(initRes.result.serverInfo.name, 'context-monitor');

    const listRes = await callMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const toolNames = listRes.result.tools.map((t) => t.name);
    for (const expected of ['get_context_telemetry', 'get_usage_report', 'toggle_mcp_server', 'refresh_mcp_servers', 'set_ai_credits_overage', 'restart_sidecar', 'close_terminal']) {
      assert.ok(toolNames.includes(expected), `Missing MCP tool ${expected}`);
    }
    assert.ok(listRes.result.tools.find((t) => t.name === 'restart_sidecar').inputSchema.properties.sidecarId);
    assert.ok(listRes.result.tools.find((t) => t.name === 'close_terminal').inputSchema.properties.terminalId);

    const usageRes = await callMcp({
      jsonrpc: '2.0', id: 29, method: 'tools/call',
      params: { name: 'get_usage_report', arguments: {}, _meta: { [MCP_CONV_META_KEY]: 'conv-usage-99' } },
    });
    const parsedUsage = JSON.parse(usageRes.result.content[0].text);
    assert.equal(parsedUsage.cascadeId, 'conv-usage-99');
    assert.match(parsedUsage.markdown, /### Session Usage Summary/);
    assert.equal(parsedUsage.totals.callCount, 3);
    assert.equal(parsedUsage.totals.formattedCreditsCost, '~$0.15');
    assert.equal(parsedUsage.billing.isCustom, false);
    assert.equal(parsedUsage.rollup.sevenDayCredits, 15);

    const callRes = await callMcp({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'get_context_telemetry', arguments: { workspaceUris: ['file:///c:/repo'] }, _meta: { [MCP_CONV_META_KEY]: 'conv-meta-777' } },
    });
    assert.equal(JSON.parse(callRes.result.content[0].text).session.cascadeId, 'conv-meta-777');
    assert.equal(calls.findLast((c) => c.fn === 'fetchFullTelemetry').opts.hostCascadeId, 'conv-meta-777');

    await mockApp.apis.get('/api/notify')({ message: 'Follow-up after telemetry', severity: 'error', triggerTurn: false }, {});
    assert.equal(notified.opts.conversationId, 'conv-meta-777');
    assert.equal(notified.opts.severity, 'error');
    assert.equal(notified.opts.triggerTurn, false);

    for (const [id, name, args] of [
      [4, 'toggle_mcp_server', { serverName: 'rea', enabled: false }],
      [5, 'refresh_mcp_servers', {}],
      [6, 'set_ai_credits_overage', { enabled: false }],
      [7, 'restart_sidecar', { sidecarId: 'sc-2' }],
      [8, 'close_terminal', { terminalId: 'term-2' }],
    ]) {
      await callMcp({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    }
    assert.equal(sync.getState().lastAction, 'close-terminal');
    assert.deepEqual(sync.getState().result, { closed: 'term-2' });
    sync.stop();
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('SSE /api/events stream broadcasts live mutations, /shell.css serves AGY tokens, and server_info.json cleans up', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'cm-sse-test-'));
  const mockApp = {
    apis: new Map(),
    api(p, fn) {
      this.apis.set(p, fn);
    },
  };
  const sync = createMonitorStateSync(mockApp, { dataRoot: tmpRoot, mutators: { 'mcp-refresh': async () => ({ refreshed: true }) } });

  const shellPage = await app.pages.get('/shell.css')();
  assert.equal(shellPage.status, 200);
  assert.match(shellPage.body, /--agy-ink-soft/);

  const agyUiCss = await app.pages.get('/ui.css')();
  assert.equal(agyUiCss.status, 200);
  for (const mod of ['core', 'tabs', 'overlays', 'controls', 'surfaces']) {
    assert.ok(agyUiCss.body.includes(`/* AgyUI Module: ${mod} */`), `Expected AgyUI module ${mod}`);
  }
  assert.equal(agyUiCss.body.includes('/* AgyUI Module: layout */'), false);

  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  sync.onServerStarted(server);
  const infoPath = join(sync.dataDir, 'server_info.json');

  try {
    assert.equal(existsSync(infoPath), true);
    const ssePayloads = [];
    await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/api/events`, (res) => {
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          for (const block of chunk.split('\n\n')) {
            const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
            if (dataLine) ssePayloads.push(JSON.parse(dataLine.slice(6)));
          }
          if (ssePayloads.length === 1) sync.mutate('mcp-refresh', {}).catch(reject);
          else if (ssePayloads.length >= 2) {
            req.destroy();
            resolve();
          }
        });
      });
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
    });
    assert.equal(ssePayloads[0].state.lastMutationAt, 0);
    assert.equal(ssePayloads[1].state.lastAction, 'mcp-refresh');
    assert.ok(ssePayloads[1].state.lastMutationAt > 0);
  } finally {
    sync.stop();
    await new Promise((r) => server.close(r));
    assert.equal(existsSync(infoPath), false);
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('createSidecarAppInstance replaces SidecarApp synchronous /_sidecar/get-conversation-metadata execFileSync route with bounded async handler', async () => {
  const { createSidecarAppInstance } = await import('../lib/constants.mjs');
  const calls = [];
  let releaseMeta;
  const hungMeta = new Promise((r) => {
    releaseMeta = r;
  });

  class MockSdkSidecarApp {
    #apis = new Map();
    config = { projectId: 'proj-cm' };
    page() {}
    api(p, fn) {
      this.#apis.set(p, fn);
    }
    getHandler(p) {
      return this.#apis.get(p);
    }
    async run() {
      this.api('/_sidecar/get-conversation-metadata', () => {
        throw new Error('sync get-conversation-metadata must not execute');
      });
      return null;
    }
  }

  const inst = createSidecarAppInstance(
    { SidecarApp: MockSdkSidecarApp },
    {
      runAgentApi: (args, opts) => {
        calls.push({ args, opts });
        if (args[1] === '625b6ec7-65a2-4f77-ab5c-c97aabcf5f53') return hungMeta;
        return Promise.resolve({
          response: { conversationMetadata: { metadata: { projectId: 'proj-cm-ok' } } },
        });
      },
    }
  );
  await inst.run();

  const getMeta = inst.getHandler('/_sidecar/get-conversation-metadata');
  assert.deepEqual(await getMeta({ conversationId: '_new' }), {});
  assert.equal(calls.length, 0);

  let ticked = false;
  const pending = getMeta({ conversationId: '625b6ec7-65a2-4f77-ab5c-c97aabcf5f53' });
  await new Promise((r) => setImmediate(() => {
    ticked = true;
    r();
  }));
  assert.equal(ticked, true);
  assert.equal(calls[0].opts.timeoutMs, 3500);
  releaseMeta({ error: 'timed out' });
  assert.deepEqual(await pending, { error: 'timed out' });
});

test('CM-1.5 & CM-2.1: launch.mjs verifies retry tokens in constant time with SafeContentFrame Retry onclick, and createMonitorStateSync honors ANTIGRAVITY_SIDECAR_APP_DATA_DIR with fail-closed validation', async () => {
  const vm = await import('node:vm');
  const launchMod = await import('../launch.mjs');
  assert.equal(typeof launchMod.verifyLauncherToken, 'function');
  assert.equal(typeof launchMod.createMissingDepsFallbackServer, 'function');

  // Constant-time token verification edge cases
  assert.equal(launchMod.verifyLauncherToken('', ''), true);
  assert.equal(launchMod.verifyLauncherToken('secret-tok-123', 'secret-tok-123'), true);
  assert.equal(launchMod.verifyLauncherToken('secret-tok-124', 'secret-tok-123'), false);
  assert.equal(launchMod.verifyLauncherToken('short', 'secret-tok-123'), false);
  assert.equal(launchMod.verifyLauncherToken('', 'secret-tok-123'), false);
  assert.equal(launchMod.verifyLauncherToken(null, 'secret-tok-123'), false);

  let retried = 0;
  const srv = launchMod.createMissingDepsFallbackServer({
    expectedToken: 'retry-tok-238',
    onRetry: () => {
      retried++;
    },
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    const onclickMatch = html.match(/<button onclick="([^"]+)">Retry<\/button>/);
    assert.ok(onclickMatch, 'fallback HTML must contain inline Retry onclick');

    // Execute inline Retry onclick inside a simulated blob: SafeContentFrame using window.sidecar.fetch
    const sidecarFetchCalls = [];
    const locationObj = { protocol: 'blob:', search: '', hash: '', reloaded: false, reload() { this.reloaded = true; } };
    const win = {
      __ANTIGRAVITY_SIDECAR_CONFIG__: { token: 'retry-tok-238' },
      __ANTIGRAVITY_SIDECAR_SEARCH__: 'hostTheme=dark&conversationId=c1',
      location: locationObj,
      sidecar: {
        fetch: async (url, init) => {
          sidecarFetchCalls.push({ url, init });
          return fetch(`http://127.0.0.1:${port}${url}`, init);
        },
      },
    };
    const sandbox = vm.createContext({
      window: win,
      location: locationObj,
      URLSearchParams,
      fetch: () => {
        throw new Error('Retry button must prefer window.sidecar.fetch when present');
      },
      setTimeout: (fn) => {
        fn();
        return 1;
      },
    });
    vm.runInContext(onclickMatch[1], sandbox);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(sidecarFetchCalls.length, 1);
    assert.equal(sidecarFetchCalls[0].url, '/__launcher/retry?hostTheme=dark&conversationId=c1');
    assert.equal(sidecarFetchCalls[0].init.headers['X-Sidecar-Token'], 'retry-tok-238');
    assert.equal(retried, 1);
    assert.equal(locationObj.reloaded, true);

    // blob: SafeContentFrame Retry prefers window.sidecar.reload(), else Request('./' + q).url + URL_CHANGED postMessage
    let sidecarReloadCalls = 0;
    const locReloadGuard = { protocol: 'blob:', search: '', hash: '', reloaded: false, reload() { this.reloaded = true; } };
    const winSidecarReload = {
      __ANTIGRAVITY_SIDECAR_CONFIG__: { token: 'retry-tok-238' },
      __ANTIGRAVITY_SIDECAR_SEARCH__: 'conversationId=c2',
      location: locReloadGuard,
      sidecar: {
        reload() { sidecarReloadCalls++; },
        fetch: async (url, init) => fetch(`http://127.0.0.1:${port}${url}`, init),
      },
    };
    vm.runInContext(
      onclickMatch[1],
      vm.createContext({
        window: winSidecarReload,
        location: locReloadGuard,
        URLSearchParams,
        fetch,
        setTimeout: (fn) => { fn(); return 1; },
      })
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sidecarReloadCalls, 1, 'blob: Retry must prefer window.sidecar.reload()');
    assert.equal(locReloadGuard.reloaded, false);

    const postedToParent = [];
    const locUrlChanged = { protocol: 'blob:', search: '', hash: '', reloaded: false, reload() { this.reloaded = true; } };
    const winUrlChanged = {
      parent: { postMessage(msg, targetOrigin) { postedToParent.push({ msg, targetOrigin }); } },
      __ANTIGRAVITY_SIDECAR_CONFIG__: { token: 'retry-tok-238' },
      __ANTIGRAVITY_SIDECAR_SEARCH__: 'hostTheme=dark&conversationId=c3',
      location: locUrlChanged,
      sidecar: {
        fetch: async (url, init) => fetch(`http://127.0.0.1:${port}${url}`, init),
      },
    };
    function MockBlobRequest(input) {
      this.url = `http://127.0.0.1:${port}/${String(input).replace(/^\.\//, '')}`;
    }
    vm.runInContext(
      onclickMatch[1],
      vm.createContext({
        window: winUrlChanged,
        location: locUrlChanged,
        URLSearchParams,
        Request: MockBlobRequest,
        fetch,
        setTimeout: (fn) => { fn(); return 1; },
      })
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(JSON.parse(JSON.stringify(postedToParent)), [
      {
        msg: { type: 'URL_CHANGED', path: `http://127.0.0.1:${port}/?hostTheme=dark&conversationId=c3` },
        targetOrigin: '*',
      },
    ]);
    assert.equal(locUrlChanged.reloaded, false);

    const unauth = await fetch(`http://127.0.0.1:${port}/__launcher/retry`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': 'wrong-token' },
    });
    assert.equal(unauth.status, 401);

    const badOrigin = await fetch(`http://127.0.0.1:${port}/__launcher/retry`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'X-Sidecar-Token': 'retry-tok-238' },
    });
    assert.equal(badOrigin.status, 403);
  } finally {
    await new Promise((r) => srv.close(r));
  }

  // createMonitorStateSync honors ANTIGRAVITY_SIDECAR_APP_DATA_DIR and fails closed on invalid env
  const tmpProfile = mkdtempSync(join(tmpdir(), 'cm-srv-profile-'));
  try {
    const mockApp = { apis: new Map(), api(p, fn) { this.apis.set(p, fn); } };
    const profileSync = createMonitorStateSync(mockApp, {
      env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: tmpProfile },
    });
    assert.equal(profileSync.dataDir, join(tmpProfile, 'sidecar_data', 'context-monitor'));
    profileSync.stop();

    const nonPersistent = createMonitorStateSync(mockApp, {
      dataDir: '',
      env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: tmpProfile },
    });
    assert.equal(nonPersistent.dataDir, '');
    nonPersistent.stop();

    assert.throws(
      () =>
        createMonitorStateSync(mockApp, {
          env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: 'bad/relative' },
        }),
      /Invalid Antigravity profile/i
    );
  } finally {
    rmSync(tmpProfile, { recursive: true, force: true });
  }
});
