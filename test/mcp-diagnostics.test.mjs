import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { readJsonFile, writeJsonAtomic, writeJsonFile } from '../lib/constants.mjs';
import {
  analyzeTrajectoryHealth,
  classifyLogLine,
  detectToolOutputBloat,
  extractDiagnosticLogs,
  normalizeSidecars,
  normalizeTerminals,
  MAX_DIAGNOSTIC_LOG_LINES,
} from '../lib/diagnostics.mjs';
import {
  buildMcpAndCustomizationsCatalog,
  estimateDiskMcpSchemaTokens,
  refreshMcpServerState,
  toggleMcpServerState,
} from '../lib/mcp-manager.mjs';
import { callLsRpcCached } from '../lib/rpc-cache.mjs';

test('classifyLogLine uses the glog severity prefix instead of substring or timestamp matches', () => {
  const level = (line) => classifyLogLine(line).level;
  assert.equal(level('Found 3 MCP servers'), 'info');
  assert.equal(level('Fetching quota summary'), 'info');
  assert.equal(level('I1020 10:04:31.429117 ...'), 'info');
  assert.equal(level('0 errors, 0 warnings'), 'info');
  assert.equal(level('I1020 10:04:31.429117   4242 client.go:429] connected'), 'info');
  assert.equal(level('W1020 10:04:31.429117 4242 cache.go:88] cache miss'), 'warn');
  assert.equal(level('E1020 10:04:31.429117 4242 server.go:12] dial tcp: connection refused'), 'error');
  assert.equal(level('F1020 10:04:31.429117 4242 main.go:7] unrecoverable state'), 'error');
  // Rate limits in the message body still surface as errors
  assert.equal(level('I1020 10:04:31.429117 4242 model.go:51] got HTTP 429, retrying'), 'error');
  assert.equal(level('rpc error: code = ResourceExhausted desc = RESOURCE_EXHAUSTED'), 'error');
});

test('normalizeTerminals decodes POSIX and Windows file URIs and falls back to the raw string', () => {
  const uris = normalizeTerminals({
    terminals: [
      { workspaceUri: 'file:///home/x/my%20proj' },
      { workspaceUri: 'file:///c%3A/Users/arthu/My%20Repo' },
      { workspaceUri: 'file://build-server/share' },
      { workspaceUri: 'vscode-remote://wsl+Ubuntu/home/x' },
      {},
    ],
  }).map((t) => t.workspaceUri);
  assert.deepEqual(uris, [
    '/home/x/my proj',
    'c:\\Users\\arthu\\My Repo',
    'file://build-server/share',
    'vscode-remote://wsl+Ubuntu/home/x',
    '',
  ]);
});

test('toggleMcpServerState rejects non-object mcp_config.json entries instead of throwing a TypeError', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-mcp-'));
  const configPath = join(dir, 'mcp_config.json');
  writeFileSync(configPath, JSON.stringify({ mcpServers: { broken: null, text: 'oops', ok: { command: 'x' } } }));
  const options = {
    lsAddress: '127.0.0.1:59998',
    csrfToken: 'mock-csrf',
    fetchFn: async (url) => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify(
          url.endsWith('/GetMcpServerStates')
            ? { states: ['broken', 'text', 'ok'].map((serverName) => ({ spec: { serverName, configPath } })) }
            : {}
        ),
    }),
  };

  try {
    await assert.rejects(toggleMcpServerState('broken', true, options), /Could not update MCP server "broken"/);
    await assert.rejects(toggleMcpServerState('text', false, options), /Could not update MCP server "text"/);
    const res = await toggleMcpServerState('ok', false, options);
    assert.equal(res.source, 'plugin-config');
    assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).mcpServers, {
      broken: null,
      text: 'oops',
      ok: { command: 'x', disabled: true },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractDiagnosticLogs caps ring buffer at MAX_DIAGNOSTIC_LOG_LINES (80) and classifies severity', () => {
  const manyLines = Array.from(
    { length: 150 },
    (_, idx) => (idx === 149 ? 'E1016 429 RESOURCE_EXHAUSTED line-150' : `I1016 line-${idx + 1}`)
  );
  const logs = extractDiagnosticLogs({
    languageServerDiagnostics: {
      logs: manyLines,
    },
  });

  assert.equal(logs.length, MAX_DIAGNOSTIC_LOG_LINES);
  assert.equal(logs[0].text, 'I1016 line-71');
  assert.equal(logs[0].level, 'info');
  assert.equal(logs[logs.length - 1].text, 'E1016 429 RESOURCE_EXHAUSTED line-150');
  assert.equal(logs[logs.length - 1].level, 'error');
});

test('buildMcpAndCustomizationsCatalog merges live MCP states, disabled flags, and errors', () => {
  const catalog = buildMcpAndCustomizationsCatalog(
    {
      states: [
        {
          status: 'MCP_SERVER_STATUS_READY',
          spec: {
            serverName: 'code-index',
            originalServerName: 'code-index',
            disabled: true,
            toolConfig: {
              search_symbols: { eager: true },
            },
          },
          tools: [
            { name: 'search_symbols', description: 'Search workspace symbols', jsonSchemaString: '{}' },
            { name: 'find_references', description: 'Find symbol references', jsonSchemaString: '{}' },
          ],
        },
        {
          status: 'MCP_SERVER_STATUS_ERROR',
          error: 'google: could not find default credentials',
          spec: {
            serverName: 'google-developer-knowledge_google-developer-knowledge',
            originalServerName: 'google-developer-knowledge',
          },
          tools: [],
        },
      ],
    },
    {
      states: [
        { type: 'CUSTOMIZATION_TYPE_SKILL', status: 'STATUS_ENABLED' },
        { type: 'CUSTOMIZATION_TYPE_SKILL', status: 'STATUS_DISABLED' },
        { type: 'CUSTOMIZATION_TYPE_RULE', status: 'STATUS_ENABLED' },
      ],
    }
  );

  assert.equal(catalog.servers.length, 2);
  assert.equal(catalog.servers[0].serverName, 'code-index');
  assert.equal(catalog.servers[0].enabled, false);
  assert.equal(catalog.servers[0].statusBadge, 'OFF');
  assert.equal(catalog.servers[0].toolCount, 2);
  assert.equal(catalog.servers[0].eagerCount, 1);
  assert.equal(catalog.servers[0].deferredCount, 1);
  assert.equal(catalog.servers[1].serverName, 'google-developer-knowledge');
  assert.equal(catalog.servers[1].isError, true);
  assert.equal(catalog.servers[1].statusBadge, 'ERROR');
  assert.equal(catalog.servers[1].errorMessage, 'google: could not find default credentials');
  assert.equal(catalog.counts.enabledSkills, 1);
  assert.equal(catalog.counts.totalSkills, 2);
  assert.equal(catalog.counts.enabledRules, 1);
});

test('MCP toggle and refresh invalidate the cached MCP and customization states', async () => {
  const calls = {};
  const options = {
    lsAddress: '127.0.0.1:59993',
    csrfToken: 'mock-csrf',
    fetchFn: async (url) => {
      const method = url.slice(url.lastIndexOf('/') + 1);
      calls[method] = (calls[method] || 0) + 1;
      return { ok: true, status: 200, text: async () => '{}' };
    },
  };
  const read = () =>
    Promise.all([
      callLsRpcCached('GetMcpServerStates', {}, options),
      callLsRpcCached('GetCustomizationStates', {}, options),
    ]);

  await read();
  await read();
  assert.equal(calls.GetMcpServerStates, 1);

  await refreshMcpServerState('', options);
  await read();
  assert.equal(calls.GetMcpServerStates, 2);
  assert.equal(calls.GetCustomizationStates, 2);

  // Not in any MCP config file: goes through ToggleMcpServer (and reads states uncached first)
  await toggleMcpServerState('some-server', false, options);
  await read();
  assert.equal(calls.ToggleMcpServer, 1);
  assert.equal(calls.GetCustomizationStates, 3);
});

test('writeJsonFile writes atomically via writeJsonAtomic and leaves no temp files behind', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-atomic-'));
  const filePath = join(dir, 'atomic-config.json');
  try {
    assert.equal(typeof writeJsonAtomic, 'function');
    const raw = writeJsonFile(filePath, { mcpServers: { demo: { disabled: false } } });
    assert.equal(typeof raw, 'string');
    assert.deepEqual(readJsonFile(filePath, { strict: true }), {
      mcpServers: { demo: { disabled: false } },
    });
    assert.deepEqual(readdirSync(dir), ['atomic-config.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('detectToolOutputBloat flags single tool steps exceeding 8000 estimated tokens and surfaces TOOL_OUTPUT_BLOAT in analyzeTrajectoryHealth', () => {
  const steps = [
    { stepIndex: 2, type: 'CORTEX_STEP_TYPE_MCP_TOOL', toolName: 'small_tool', content: 'ok' },
    {
      stepIndex: 7,
      type: 'CORTEX_STEP_TYPE_MCP_TOOL',
      toolName: 'exabeam_search_events',
      content: 'x'.repeat(40_000),
    },
  ];
  const bloat = detectToolOutputBloat(steps, { tokenThreshold: 8000, contextCeiling: 200000 });
  assert.equal(bloat.length, 1);
  assert.equal(bloat[0].stepIndex, 7);
  assert.equal(bloat[0].toolName, 'exabeam_search_events');
  assert.ok(bloat[0].estimatedTokens >= 10000);
  assert.ok(bloat[0].pctOfCeiling > 4);

  const health = analyzeTrajectoryHealth(steps, { tokenThreshold: 8000, contextCeiling: 200000 });
  assert.equal(health.advisories.length, 1);
  assert.equal(health.advisories[0].code, 'TOOL_OUTPUT_BLOAT');
  assert.equal(health.advisories[0].stepIndex, 7);
});

test('estimateDiskMcpSchemaTokens reads <appDataDir>/mcp/<serverName>/*.json and returns 0s on ENOENT', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-mcp-disk-'));
  try {
    const missing = estimateDiskMcpSchemaTokens(dir, 'nonexistent-server');
    assert.deepEqual(missing, { toolCount: 0, schemaBytes: 0, estimatedTokens: 0 });

    const serverDir = join(dir, 'mcp', 'science_viewer');
    mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, 'load_structure.json'), JSON.stringify({ name: 'load_structure', description: 'Load 3D structure', inputSchema: { type: 'object' } }));
    writeFileSync(join(serverDir, 'highlight_region.json'), JSON.stringify({ name: 'highlight_region', description: 'Highlight residues', inputSchema: { type: 'object' } }));
    writeFileSync(join(serverDir, 'instructions.md'), '# Ignore non-json');

    const res = estimateDiskMcpSchemaTokens(dir, 'science_viewer');
    assert.equal(res.toolCount, 2);
    assert.ok(res.schemaBytes > 100);
    assert.ok(res.estimatedTokens > 25);

    // CM-AUD-01: Path traversal or invalid serverName must never escape <appDataDir>/mcp
    writeFileSync(join(dir, 'secret.json'), JSON.stringify({ secret: 'must-not-be-read' }));
    assert.deepEqual(estimateDiskMcpSchemaTokens(dir, '..'), { toolCount: 0, schemaBytes: 0, estimatedTokens: 0 });
    assert.deepEqual(estimateDiskMcpSchemaTokens(dir, '../'), { toolCount: 0, schemaBytes: 0, estimatedTokens: 0 });
    assert.deepEqual(estimateDiskMcpSchemaTokens(dir, '.'), { toolCount: 0, schemaBytes: 0, estimatedTokens: 0 });
    assert.deepEqual(estimateDiskMcpSchemaTokens(dir, 'science_viewer/..'), { toolCount: 0, schemaBytes: 0, estimatedTokens: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CM-AUD-04 & CM-AUD-05: toggleMcpServerState supports bare-map .mcp.json and detectToolOutputBloat handles real Cortex payloads and exclusions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-bare-mcp-'));
  const configPath = join(dir, '.mcp.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      $schema: 'https://modelcontextprotocol.io/schema/mcp.json',
      version: '1.0',
      bare_server: { command: 'node', args: ['srv.js'] },
    })
  );
  const options = {
    lsAddress: '127.0.0.1:59997',
    csrfToken: 'mock-csrf',
    fetchFn: async (url) => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify(
          url.endsWith('/GetMcpServerStates')
            ? { states: [{ spec: { serverName: 'bare_server', configPath } }] }
            : {}
        ),
    }),
  };

  try {
    const res = await toggleMcpServerState('bare_server', false, options);
    assert.equal(res.source, 'plugin-config');
    const updated = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(updated.$schema, 'https://modelcontextprotocol.io/schema/mcp.json');
    assert.equal(updated.bare_server.disabled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // CM-AUD-05: detectToolOutputBloat inspects real Cortex tool step fields, enforces step exclusions, and honors tokenThreshold: 0
  const steps = [
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      toolName: 'should_be_ignored',
      toolResult: { content: 'x'.repeat(50000) },
    },
    {
      type: 'CORTEX_STEP_TYPE_READ_URL_CONTENT',
      readUrlContent: { content: 'u'.repeat(40000) },
    },
    {
      type: 'CORTEX_STEP_TYPE_GREP_SEARCH',
      grepSearch: { results: 'g'.repeat(35000) },
    },
    {
      type: 'CORTEX_STEP_TYPE_COMMAND_STATUS',
      commandStatus: { output: 'c'.repeat(35000) },
    },
  ];
  const bloated = detectToolOutputBloat(steps, { tokenThreshold: 8000, contextCeiling: 200000 });
  assert.equal(bloated.length, 3);
  assert.deepEqual(bloated.map((b) => b.stepIndex), [1, 2, 3]);

  const zeroThreshold = detectToolOutputBloat(
    [{ type: 'CORTEX_STEP_TYPE_VIEW_FILE', viewFile: { content: 'small file' } }],
    { tokenThreshold: 0 }
  );
  assert.equal(zeroThreshold.length, 1);
});

test('navigateToHangarPlugin posts hangar-navigate message and Hangar core.js validates origin and SAFE_ID_RE', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const cmUiDir = join(here, '..', 'ui');
  const hangarCorePath = ['antigravity-hangar', 'antigravity-sidecar-hub']
    .map((repo) => join(here, '..', '..', repo, 'ui', 'core.js'))
    .find((p) => existsSync(p)) || join(here, '..', '..', 'antigravity-hangar', 'ui', 'core.js');

  const posted = [];
  const cmWindow = {
    parent: {
      postMessage: (msg, targetOrigin) => posted.push({ msg, targetOrigin }),
    },
  };
  const cmCtx = vm.createContext({ window: cmWindow });
  for (const rel of ['core.js', 'components/diagnostics-tab.js']) {
    vm.runInContext(readFileSync(join(cmUiDir, rel), 'utf8'), cmCtx, { filename: rel });
  }

  assert.equal(typeof cmWindow.ContextMonitor.navigateToHangarPlugin, 'function');
  cmWindow.ContextMonitor.navigateToHangarPlugin('vercel-plugin');
  assert.equal(posted.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(posted[0].msg)), {
    type: 'hangar-navigate',
    targetTab: 'plugins',
    pluginId: 'vercel-plugin',
  });

  // Rejects unsafe pluginId on sender side (including 3-segment paths)
  cmWindow.ContextMonitor.navigateToHangarPlugin('../evil<script>');
  cmWindow.ContextMonitor.navigateToHangarPlugin('org/repo/extra');
  assert.equal(posted.length, 1);

  // Supports composite plugin/subId and uses document.referrer origin when present
  const refPosted = [];
  const refCtx = vm.createContext({
    window: {
      location: { origin: 'http://127.0.0.1:52320' },
      parent: { postMessage: (msg, targetOrigin) => refPosted.push({ msg, targetOrigin }) },
    },
    document: { referrer: 'http://127.0.0.1:51234/index.html' },
    URL,
  });
  for (const rel of ['core.js', 'components/diagnostics-tab.js']) {
    vm.runInContext(readFileSync(join(cmUiDir, rel), 'utf8'), refCtx, { filename: rel });
  }
  const navRes = refCtx.window.ContextMonitor.navigateToHangarPlugin('android-cli-plugin/device-hub');
  assert.equal(navRes.ok, true);
  assert.equal(refPosted.length, 1);
  assert.equal(refPosted[0].targetOrigin, 'http://127.0.0.1:51234');
  assert.equal(refPosted[0].msg.pluginId, 'android-cli-plugin');
  assert.equal(refPosted[0].msg.targetId, 'android-cli-plugin/device-hub');

  // Test Hangar receiver in antigravity-sidecar-hub/ui/core.js when sibling repo is checked out
  if (!existsSync(hangarCorePath)) return;
  const listeners = {};
  const subTabs = [];
  const hangarWindow = {
    location: { origin: 'http://127.0.0.1:51234' },
    addEventListener: (type, fn) => {
      listeners[type] = listeners[type] || [];
      listeners[type].push(fn);
    },
    Hangar: {
      setExtensionsSubTab: (tab) => subTabs.push(tab),
    },
  };
  const hangarCtx = vm.createContext({ window: hangarWindow, document: {} });
  vm.runInContext(readFileSync(hangarCorePath, 'utf8'), hangarCtx, { filename: 'core.js' });

  const dispatchMessage = (event) => {
    for (const fn of listeners.message || []) fn(event);
  };

  // Untrusted external origin is ignored
  dispatchMessage({
    origin: 'https://evil.example.com',
    data: { type: 'hangar-navigate', targetTab: 'plugins', pluginId: 'vercel-plugin' },
  });
  assert.equal(subTabs.length, 0);

  // Unsafe pluginId is ignored
  dispatchMessage({
    origin: 'http://127.0.0.1:52320',
    data: { type: 'hangar-navigate', targetTab: 'plugins', pluginId: '../traversal' },
  });
  assert.equal(subTabs.length, 0);

  // Valid loopback origin and SAFE_ID_RE pluginId switches tab
  dispatchMessage({
    origin: 'http://127.0.0.1:52320',
    data: { type: 'hangar-navigate', targetTab: 'plugins', pluginId: 'vercel-plugin' },
  });
  assert.equal(hangarWindow.Hangar.activeNavigatedPluginId, 'vercel-plugin');
  assert.ok(subTabs.length >= 1);
});

test('CM-AUD-03, CM-AUD-04, CM-AUD-05: getLatestConversationSteps isolates conversations, detectToolOutputBloat handles BigInt/pctOfCeiling/256k ceiling, computeMcpSummary estimates disk schemas, and normalizeSidecars preserves pluginId', async () => {
  const { computeMcpSummary, getLatestConversationSteps, clearConversationDetails } = await import('../lib/context-telemetry.mjs');
  clearConversationDetails();
  assert.deepEqual(getLatestConversationSteps('_new'), []);
  assert.equal(getLatestConversationSteps('missing-cascade-id'), null);

  // detectToolOutputBloat handles BigInt payloads without throwing, defaults to 256k ceiling, and triggers when pctOfCeiling > 15
  const bloatSteps = [
    {
      stepIndex: 2,
      type: 'CORTEX_STEP_TYPE_MCP_TOOL',
      toolName: 'mcp_rea_binary_overview',
      pluginId: 'rea',
      result: { addr: 4096n, text: 'a'.repeat(35000) },
    },
    {
      stepIndex: 3,
      type: 'CORTEX_STEP_TYPE_VIEW_FILE',
      estimatedTokens: 6000,
    },
  ];
  const bloat = detectToolOutputBloat(bloatSteps, { tokenThreshold: 10000, contextCeiling: 30000 });
  assert.equal(bloat.length, 2);
  assert.equal(bloat[1].stepIndex, 3);
  assert.equal(bloat[1].pctOfCeiling, 20);

  const defaultCeilingBloat = detectToolOutputBloat(
    [{ stepIndex: 0, type: 'CORTEX_STEP_TYPE_VIEW_FILE', estimatedTokens: 25600 }],
    { tokenThreshold: 8000, contextCeiling: NaN }
  );
  assert.equal(defaultCeilingBloat[0].pctOfCeiling, 10);

  const health = analyzeTrajectoryHealth(bloatSteps, { tokenThreshold: 10000, contextCeiling: 30000 });
  assert.equal(health.advisories[0].pluginId, 'rea');

  // normalizeSidecars preserves pluginId and pluginName
  const sidecars = normalizeSidecars({
    sidecars: [{ sidecarId: 'sc-1', pluginId: 'my-plugin', config: { displayName: 'SC 1', pluginName: 'my-plugin-name' } }],
  });
  assert.equal(sidecars[0].pluginId, 'my-plugin');
  assert.equal(sidecars[0].pluginName, 'my-plugin-name');

  // computeMcpSummary skips enabled:false / DISABLED status and falls back to disk schema estimation for lazy servers
  const dir = mkdtempSync(join(tmpdir(), 'cm-summary-disk-'));
  try {
    const srvDir = join(dir, 'mcp', 'lazy_srv');
    mkdirSync(srvDir, { recursive: true });
    writeFileSync(join(srvDir, 'tool1.json'), JSON.stringify({ name: 'tool1', description: 'Lazy tool schema', inputSchema: { type: 'object' } }));
    const summary = computeMcpSummary(
      {
        states: [
          { spec: { serverName: 'lazy_srv' }, status: 'MCP_SERVER_STATUS_READY', tools: [] },
          { spec: { serverName: 'disabled_srv' }, status: 'MCP_SERVER_STATUS_DISABLED', tools: [{ name: 't', description: 'd', jsonSchemaString: '{}' }] },
          { spec: { serverName: 'off_srv' }, enabled: false, tools: [{ name: 't2', description: 'd2', jsonSchemaString: '{}' }] },
        ],
      },
      0.28,
      { appDataDir: dir }
    );
    assert.equal(summary.servers.length, 1);
    assert.equal(summary.servers[0].serverName, 'lazy_srv');
    assert.equal(summary.totalToolCount, 1);
    assert.ok(summary.deferredTokens > 0);

    const catalog = buildMcpAndCustomizationsCatalog(
      { states: [{ spec: { serverName: 'lazy_srv', pluginName: 'lazy-plugin' }, status: 'MCP_SERVER_STATUS_READY', tools: [] }] },
      {},
      0.28,
      { appDataDir: dir }
    );
    assert.equal(catalog.servers[0].pluginId, 'lazy-plugin');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // navigateToHangarPlugin uses '*' when framed without referrer (so cross-port parent Hangar receives it) and rejects non-loopback referrer
  const here = dirname(fileURLToPath(import.meta.url));
  const cmUiDir = join(here, '..', 'ui');
  const framedPosted = [];
  const framedCtx = vm.createContext({
    window: {
      location: { origin: 'http://127.0.0.1:52320' },
      parent: { postMessage: (msg, targetOrigin) => framedPosted.push({ msg, targetOrigin }) },
    },
    document: { referrer: 'https://evil.example.com/frame' },
    URL,
  });
  for (const rel of ['core.js', 'components/diagnostics-tab.js']) {
    vm.runInContext(readFileSync(join(cmUiDir, rel), 'utf8'), framedCtx, { filename: rel });
  }
  framedCtx.window.ContextMonitor.navigateToHangarPlugin('vercel-plugin');
  assert.equal(framedPosted.length, 1);
  assert.equal(framedPosted[0].targetOrigin, '*');
});

test('buildMcpAndCustomizationsCatalog and normalizeSidecars resolve pluginDir without matching standalone mcp_config.json', () => {
  const catalog = buildMcpAndCustomizationsCatalog(
    {
      states: [
        {
          status: 'MCP_SERVER_STATUS_READY',
          spec: {
            serverName: 'aem-65-plugin_aem-65-mcp',
            originalServerName: 'aem-65-mcp',
            pluginName: 'aem-65',
            pluginRoot: '/Users/x/.gemini/config/plugins/aem-65-plugin',
            configPath: '/Users/x/.gemini/config/plugins/aem-65-plugin/mcp_config.json',
          },
          tools: [],
        },
        {
          status: 'MCP_SERVER_STATUS_READY',
          spec: {
            serverName: 'my-alias_srv',
            originalServerName: 'srv',
            pluginName: 'My Alias Plugin',
            pluginRoot: '/Users/dev/repos/actual-repo',
            configPath: '/Users/dev/repos/actual-repo/mcp_config.json',
          },
          tools: [],
        },
        {
          status: 'MCP_SERVER_STATUS_READY',
          spec: {
            serverName: 'atlassian',
            configPath: '/Users/x/.gemini/config/mcp_config.json',
          },
          tools: [],
        },
      ],
    },
    {},
    0.28,
    { appDataDir: '' }
  );

  const byName = Object.fromEntries(catalog.servers.map((s) => [s.serverName, s]));
  assert.equal(byName['aem-65-mcp'].pluginDir, 'aem-65-plugin');
  assert.equal(byName['aem-65-mcp'].pluginId, 'aem-65-plugin');
  assert.equal(byName['aem-65-mcp'].pluginName, 'aem-65');

  assert.equal(byName.srv.pluginDir, 'my-alias');
  assert.equal(byName.srv.pluginId, 'my-alias');
  assert.equal(byName.srv.pluginName, 'My Alias Plugin');

  assert.equal(byName.atlassian.pluginDir, '');
  assert.equal(byName.atlassian.pluginId, '');
  assert.equal(byName.atlassian.pluginName, '');

  const sidecars = normalizeSidecars({
    sidecars: [
      {
        sidecarId: 'aem-inspector',
        pluginName: 'AEM 6.5',
        pluginPath: 'file:///Users/x/.gemini/config/plugins/aem-65-plugin/',
        status: 'SIDECAR_STATUS_ERRORED',
      },
      {
        sidecarId: 'agy-plugin-porter/cockpit',
        status: 'SIDECAR_STATUS_RUNNING',
      },
    ],
  });
  assert.equal(sidecars[0].pluginDir, 'aem-65-plugin');
  assert.equal(sidecars[1].pluginDir, 'agy-plugin-porter');

  const here = dirname(fileURLToPath(import.meta.url));
  const cmUiDir = join(here, '..', 'ui');
  const posted = [];
  const ctx = vm.createContext({
    window: { parent: { postMessage: (msg) => posted.push(msg) } },
  });
  for (const rel of ['core.js', 'components/diagnostics-tab.js']) {
    vm.runInContext(readFileSync(join(cmUiDir, rel), 'utf8'), ctx, { filename: rel });
  }
  const res = ctx.window.ContextMonitor.navigateToHangarPlugin('aem-65-plugin', {
    targetTab: 'sidecars',
    sidecarId: 'aem-65-plugin/inspector',
  });
  assert.equal(res.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(posted[0])), {
    type: 'hangar-navigate',
    targetTab: 'sidecars',
    pluginId: 'aem-65-plugin',
    targetId: 'aem-65-plugin/inspector',
  });
});

test('fetchDiagnosticsSnapshot maps GetRemoteControlInfoResponse.instanceId [CM-02]', async () => {
  const { fetchDiagnosticsSnapshot } = await import('../lib/diagnostics.mjs');
  const snap = await fetchDiagnosticsSnapshot({
    lsAddress: '127.0.0.1:59902',
    csrfToken: 'tok',
    fetchFn: async (url) => {
      const method = url.split('/').pop();
      const payload =
        method === 'GetRemoteControlInfo'
          ? { enabled: true, instanceId: 'rc-instance-2312', companionOrigin: 'https://companion.antigravity.google' }
          : {};
      return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
    },
  });
  assert.deepEqual(snap.remoteControl, {
    enabled: true,
    instanceId: 'rc-instance-2312',
    companionOrigin: 'https://companion.antigravity.google',
  });
});

test('restartSidecarById tolerates benign LS "project name already exists" errors and launch.mjs accepts plugin:// origin [CM-10]', async () => {
  const { copyFileSync } = await import('node:fs');
  const { createServer } = await import('node:net');
  const { spawn } = await import('node:child_process');
  const { restartSidecarById } = await import('../lib/diagnostics.mjs');

  const benign = await restartSidecarById('context-monitor', {
    lsAddress: '127.0.0.1:59910',
    csrfToken: 'tok',
    fetchFn: async () => ({
      ok: false,
      status: 500,
      text: async () =>
        JSON.stringify({
          code: 'internal',
          message:
            'internal: failed to sync project permissions for sidecar: failed to create project for sidecar "context-monitor": project name already exists',
        }),
    }),
  });
  assert.deepEqual(benign, {
    restarted: true,
    sidecarId: 'context-monitor',
    warning: 'project name already exists',
  });

  await assert.rejects(
    restartSidecarById('missing-sidecar', {
      lsAddress: '127.0.0.1:59910',
      csrfToken: 'tok',
      fetchFn: async () => ({
        ok: false,
        status: 404,
        text: async () => JSON.stringify({ code: 'not_found', message: 'sidecar not found' }),
      }),
    }),
    /sidecar not found/
  );

  const dir = mkdtempSync(join(tmpdir(), 'cm-launch-'));
  const isolatedLauncher = join(dir, 'launch.mjs');
  copyFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'launch.mjs'), isolatedLauncher);
  const probeSrv = createServer();
  await new Promise((r) => probeSrv.listen(0, '127.0.0.1', r));
  const port = probeSrv.address().port;
  await new Promise((r) => probeSrv.close(r));
  const proc = spawn(process.execPath, [isolatedLauncher], {
    env: {
      ...process.env,
      ANTIGRAVITY_SIDECAR_WEB_PORT: String(port),
      ANTIGRAVITY_SIDECAR_UI_TOKEN: 'tok-plugin-origin',
      USERPROFILE: dir,
      HOME: dir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let okRes = null;
    for (let i = 0; i < 100; i++) {
      try {
        okRes = await fetch(`http://127.0.0.1:${port}/__launcher/retry`, {
          method: 'POST',
          headers: {
            Origin: `plugin://context-monitor-${port}`,
            'X-Sidecar-Token': 'tok-plugin-origin',
          },
        });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
    assert.ok(okRes, 'fallback launcher server responded');
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { ok: true });
  } finally {
    try { proc.kill(); } catch {}
    await new Promise((r) => setTimeout(r, 60));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractPluginDir and normalizeSidecars support versioned plugin directories (@semver and nested <slug>/<ver>)', () => {
  const catalog = buildMcpAndCustomizationsCatalog(
    {
      states: [
        {
          status: 'MCP_SERVER_STATUS_READY',
          spec: {
            serverName: 'figma_mcp',
            originalServerName: 'mcp',
            pluginName: 'Figma',
            pluginRoot: '/Users/x/.gemini/config/plugins/figma@1.2.0+build1',
            configPath: '/Users/x/.gemini/config/plugins/figma@1.2.0+build1/mcp_config.json',
          },
          tools: [],
        },
        {
          status: 'MCP_SERVER_STATUS_READY',
          spec: {
            serverName: 'stripe_stripe',
            originalServerName: 'stripe',
            pluginName: 'Stripe',
            pluginRoot: 'file:///C:/Users/x/.gemini/config/plugins/stripe/2.4.1',
            configPath: 'file:///C:/Users/x/.gemini/config/plugins/stripe/2.4.1/.mcp.json',
          },
          tools: [],
        },
        {
          status: 'MCP_SERVER_STATUS_READY',
          spec: {
            serverName: 'ws-plug_api',
            originalServerName: 'api',
            pluginName: 'WsPlug',
            pluginRoot: 'file:///C:/work/plugins/.gemini/plugins/ws-plug@0.9.0',
            configPath: 'file:///C:/work/plugins/.gemini/plugins/ws-plug@0.9.0/mcp_config.json',
          },
          tools: [],
        },
      ],
    },
    {},
    0.28,
    { appDataDir: '' }
  );
  const byName = Object.fromEntries(catalog.servers.map((s) => [s.serverName, s]));
  assert.equal(byName.mcp.pluginDir, 'figma@1.2.0+build1');
  assert.equal(byName.stripe.pluginDir, 'stripe');
  assert.equal(byName.api.pluginDir, 'ws-plug@0.9.0');

  const sidecars = normalizeSidecars({
    sidecars: [
      {
        sidecarId: 'figma/viewer',
        pluginPath: 'file:///C:/Users/x/.gemini/config/plugins/figma@1.2.0+build1/sidecars/viewer',
        status: 'SIDECAR_STATUS_RUNNING',
      },
      {
        sidecarId: 'science--viewer',
        pluginPath: 'file:///C:/Users/x/.gemini/config/plugins/science/1.3.0/sidecars/viewer',
        status: 'SIDECAR_STATUS_RUNNING',
      },
    ],
  });
  assert.equal(sidecars[0].pluginDir, 'figma@1.2.0+build1');
  assert.equal(sidecars[1].pluginDir, 'science');

  const here = dirname(fileURLToPath(import.meta.url));
  const cmUiDir = join(here, '..', 'ui');
  const posted = [];
  const ctx = vm.createContext({
    window: { parent: { postMessage: (msg) => posted.push(msg) } },
  });
  for (const rel of ['core.js', 'components/diagnostics-tab.js']) {
    vm.runInContext(readFileSync(join(cmUiDir, rel), 'utf8'), ctx, { filename: rel });
  }
  const navRes = ctx.window.ContextMonitor.navigateToHangarPlugin('figma@1.2.0+build1', {
    targetTab: 'sidecars',
    sidecarId: 'figma@1.2.0+build1/viewer',
  });
  assert.equal(navRes.ok, true);
  assert.equal(posted[0].pluginId, 'figma@1.2.0+build1');
  assert.equal(posted[0].targetId, 'figma@1.2.0+build1/viewer');
});

test('CM-2.1: resolveAppDataDir and resolveMonitorDataDir enforce strict platform absolute paths, subpath precedence, and fail-closed validation', async () => {
  const constants = await import('../lib/constants.mjs');
  assert.equal(typeof constants.isStrictPlatformAbsolutePath, 'function');
  assert.equal(typeof constants.resolveAppDataDir, 'function');
  assert.equal(typeof constants.resolveMonitorDataDir, 'function');

  const { isStrictPlatformAbsolutePath, resolveAppDataDir, resolveMonitorDataDir } = constants;

  // POSIX strict absolute path checks
  assert.equal(isStrictPlatformAbsolutePath('/var/agy/profile', 'linux'), true);
  for (const badPosix of [
    '',
    ' /var/agy/profile',
    '/var/agy/profile ',
    'relative/profile',
    '/var/agy/../escape',
    '/var/agy/a\0b',
    '/var/agy/a,b',
    '/var/agy/a;b',
    'C:\\Temp\\agy',
  ]) {
    assert.equal(isStrictPlatformAbsolutePath(badPosix, 'linux'), false, `POSIX must reject ${JSON.stringify(badPosix)}`);
  }

  // Win32 strict absolute path checks
  assert.equal(isStrictPlatformAbsolutePath('C:\\Temp\\agy-profile', 'win32'), true);
  assert.equal(isStrictPlatformAbsolutePath('D:/agy/profile', 'win32'), true);
  assert.equal(isStrictPlatformAbsolutePath('\\\\filesrv\\share\\agy', 'win32'), true);
  for (const badWin of [
    '',
    ' C:\\Temp\\agy',
    'C:\\Temp\\agy ',
    '\\drive-relative\\agy',
    '/drive-relative/agy',
    'C:drive-relative',
    'C:\\Temp\\..\\escape',
    'C:\\Temp\\agy:ads',
    '\\\\.\\PhysicalDrive0',
    '\\\\?\\C:\\Temp\\agy',
    '\\\\filesrv\\share:ads\\agy',
    'C:\\Temp\\a,b',
    'C:\\Temp\\a;b',
    'C:\\Temp\\a\0b',
  ]) {
    assert.equal(isStrictPlatformAbsolutePath(badWin, 'win32'), false, `Win32 must reject ${JSON.stringify(badWin)}`);
  }

  // resolveAppDataDir precedence & fail-closed behavior
  assert.equal(
    resolveAppDataDir(
      {
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '/var/canary/appdata',
        ANTIGRAVITY_APP_DATA_DIR: '/var/other/appdata',
        HOME: '/var/home/dev',
      },
      { platform: 'linux' }
    ),
    '/var/canary/appdata'
  );
  assert.equal(
    resolveAppDataDir(
      {
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: ' /var/untrimmed/appdata',
        ANTIGRAVITY_APP_DATA_DIR: '/var/other/appdata',
        HOME: '/var/home/dev',
      },
      { platform: 'linux' }
    ),
    '',
    'invalid untrimmed ANTIGRAVITY_SIDECAR_APP_DATA_DIR must fail closed to empty string'
  );
  assert.equal(
    resolveAppDataDir(
      {
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: 'relative/escape',
        USERPROFILE: 'C:\\Temp\\host-home',
      },
      { platform: 'win32' }
    ),
    '',
    'invalid relative ANTIGRAVITY_SIDECAR_APP_DATA_DIR must never bleed into USERPROFILE/.gemini/antigravity'
  );
  assert.equal(
    resolveAppDataDir(
      { ANTIGRAVITY_APP_DATA_DIR: '  /var/trimmed-app-data  ' },
      { platform: 'linux' }
    ),
    '/var/trimmed-app-data'
  );
  assert.equal(
    resolveAppDataDir(
      { ANTIGRAVITY_APP_DATA_DIR: '../bad', HOME: '/var/home/dev' },
      { platform: 'linux' }
    ),
    '',
    'invalid ANTIGRAVITY_APP_DATA_DIR must fail closed'
  );
  assert.equal(
    resolveAppDataDir(
      {
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/profile/.gemini/antigravity/sidecar_data/context-monitor/data',
      },
      { platform: 'linux' }
    ),
    '/var/profile/.gemini/antigravity'
  );
  assert.equal(
    resolveAppDataDir(
      {
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: 'D:\\canary\\.gemini\\antigravity\\sidecar_data\\context-monitor\\data',
      },
      { platform: 'win32' }
    ),
    'D:\\canary\\.gemini\\antigravity'
  );
  assert.equal(
    resolveAppDataDir(
      { ANTIGRAVITY_EXECUTABLE_DATA_DIR: 'relative/exec', HOME: '/var/home/dev' },
      { platform: 'linux' }
    ),
    '',
    'invalid ANTIGRAVITY_EXECUTABLE_DATA_DIR must fail closed'
  );
  assert.equal(
    resolveAppDataDir({ HOME: '/var/clean-home' }, { platform: 'linux' }),
    '/var/clean-home/.gemini/antigravity'
  );

  // resolveMonitorDataDir subpath precedence & Hangar-inherited redirection
  assert.equal(
    resolveMonitorDataDir(
      { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/p/sidecar_data/context-monitor/data' },
      { platform: 'linux' }
    ),
    '/var/p/sidecar_data/context-monitor/data'
  );
  assert.equal(
    resolveMonitorDataDir(
      { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/p/sidecar_data' },
      { platform: 'linux' }
    ),
    '/var/p/sidecar_data/context-monitor/data'
  );
  assert.equal(
    resolveMonitorDataDir(
      { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/p/sidecar_data/context-monitor' },
      { platform: 'linux' }
    ),
    '/var/p/sidecar_data/context-monitor/data'
  );
  assert.equal(
    resolveMonitorDataDir(
      { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/p/sidecar_data/hangar/data' },
      { platform: 'linux' }
    ),
    '/var/p/sidecar_data/context-monitor/data',
    'Hangar-inherited sidecar_data/hangar/data redirects to context-monitor/data'
  );
  assert.equal(
    resolveMonitorDataDir(
      { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/p/sidecar_data/sidecar-hub' },
      { platform: 'linux' }
    ),
    '/var/p/sidecar_data/context-monitor/data',
    'Hangar-inherited sidecar_data/sidecar-hub redirects to context-monitor/data'
  );
  assert.equal(
    resolveMonitorDataDir(
      { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/p/sidecar_data/hangar/nested/data' },
      { platform: 'linux' }
    ),
    '/var/p/sidecar_data/hangar/nested/data',
    'Hangar redirection stays anchored at $'
  );
  assert.equal(
    resolveMonitorDataDir(
      { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/custom-root' },
      { platform: 'linux' }
    ),
    '/var/custom-root/sidecar_data/context-monitor/data'
  );
  assert.equal(
    resolveMonitorDataDir(
      { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: 'D:\\canary-app' },
      { platform: 'win32' }
    ),
    'D:\\canary-app\\sidecar_data\\context-monitor\\data'
  );
  assert.equal(
    resolveMonitorDataDir(
      { HOME: '/var/host' },
      { platform: 'linux', legacyStandalone: true }
    ),
    '/var/host/.gemini/antigravity/sidecars/context-monitor/.data'
  );
  assert.equal(
    resolveMonitorDataDir(
      { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '/var/canary', HOME: '/var/host' },
      { platform: 'linux', legacyStandalone: true }
    ),
    '/var/canary/sidecar_data/context-monitor/data'
  );
});

test('CM-2.1: computeMcpSummary, buildMcpAndCustomizationsCatalog, and setup.mjs honor ANTIGRAVITY_SIDECAR_APP_DATA_DIR and fail closed on invalid env', async () => {
  const { computeMcpSummary } = await import('../lib/context-telemetry.mjs');
  const setupMod = await import('../setup.mjs');
  assert.equal(typeof setupMod.resolveContextMonitorSetupPaths, 'function');

  const tmp = mkdtempSync(join(tmpdir(), 'cm21-mcp-'));
  try {
    const srvDir = join(tmp, 'mcp', 'canary_lazy');
    mkdirSync(srvDir, { recursive: true });
    writeFileSync(
      join(srvDir, 'query.json'),
      JSON.stringify({ name: 'query', description: 'Canary profile MCP schema', inputSchema: { type: 'object' } })
    );
    const mcpStates = {
      states: [{ spec: { serverName: 'canary_lazy' }, status: 'MCP_SERVER_STATUS_READY', tools: [] }],
    };

    const summary = computeMcpSummary(mcpStates, 0.28, {
      env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: tmp },
    });
    assert.equal(summary.totalToolCount, 1);
    assert.ok(summary.deferredTokens > 0);

    const catalog = buildMcpAndCustomizationsCatalog(mcpStates, {}, 0.28, {
      env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: tmp },
    });
    assert.equal(catalog.servers[0].toolCount, 1);
    assert.ok(catalog.servers[0].estTokens > 0);

    // Invalid explicit ANTIGRAVITY_SIDECAR_APP_DATA_DIR fails closed (0 disk tools, no bleed into HOME)
    const closedSummary = computeMcpSummary(mcpStates, 0.28, {
      env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: 'relative/invalid', HOME: tmp, USERPROFILE: tmp },
    });
    assert.equal(closedSummary.totalToolCount, 0);
    const closedCatalog = buildMcpAndCustomizationsCatalog(mcpStates, {}, 0.28, {
      env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: 'relative/invalid', HOME: tmp, USERPROFILE: tmp },
    });
    assert.equal(closedCatalog.servers[0].toolCount, 0);

    // setup.mjs: default-host SidecarManager env stays un-sandboxed (preserves GLOBAL_SIDECARS_DIR),
    // isolated canary profile redirects away from host ~/.gemini, and invalid env throws fail-closed.
    const defaultHostPaths = setupMod.resolveContextMonitorSetupPaths(
      {
        HOME: '/var/host-user',
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '/var/host-user/.gemini/antigravity',
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/host-user/.gemini/antigravity/sidecar_data/context-monitor/data',
      },
      { platform: 'linux', hostHome: '/var/host-user' }
    );
    assert.deepEqual(defaultHostPaths, {});

    const isolatedCanaryPaths = setupMod.resolveContextMonitorSetupPaths(
      {
        HOME: '/var/host-user',
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '/var/canary-profile/.gemini/antigravity',
      },
      { platform: 'linux', hostHome: '/var/host-user' }
    );
    assert.equal(isolatedCanaryPaths.globalSidecarsDir, '/var/canary-profile/.gemini/config/sidecars');
    assert.equal(isolatedCanaryPaths.configJsonPath, '/var/canary-profile/.gemini/config/config.json');
    assert.equal(isolatedCanaryPaths.packagesDir, '/var/canary-profile/.gemini/hangar/packages');

    // Sibling canary under live <hostHome>/.gemini/<custom> must NOT escape into live <hostHome>/.gemini/config/
    const siblingCanaryLinux = setupMod.resolveContextMonitorSetupPaths(
      {
        HOME: '/var/host-user',
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '/var/host-user/.gemini/antigravity-dev',
      },
      { platform: 'linux', hostHome: '/var/host-user' }
    );
    assert.equal(siblingCanaryLinux.globalSidecarsDir, '/var/host-user/.gemini/antigravity-dev/config/sidecars');
    assert.equal(siblingCanaryLinux.configJsonPath, '/var/host-user/.gemini/antigravity-dev/config/config.json');
    assert.equal(siblingCanaryLinux.packagesDir, '/var/host-user/.gemini/antigravity-dev/hangar/packages');

    const siblingCanaryWin = setupMod.resolveContextMonitorSetupPaths(
      {
        USERPROFILE: 'C:\\Users\\host-user',
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: 'C:\\Users\\host-user\\.gemini\\antigravity-dev',
      },
      { platform: 'win32', hostHome: 'C:\\Users\\host-user' }
    );
    assert.equal(siblingCanaryWin.globalSidecarsDir, 'C:\\Users\\host-user\\.gemini\\antigravity-dev\\config\\sidecars');
    assert.equal(siblingCanaryWin.configJsonPath, 'C:\\Users\\host-user\\.gemini\\antigravity-dev\\config\\config.json');
    assert.equal(siblingCanaryWin.packagesDir, 'C:\\Users\\host-user\\.gemini\\antigravity-dev\\hangar\\packages');

    assert.throws(
      () =>
        setupMod.resolveContextMonitorSetupPaths(
          { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '../escape' },
          { platform: 'linux', hostHome: '/var/host-user' }
        ),
      /Invalid Antigravity profile/i
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('2.41.3 buildMcpAndCustomizationsCatalog surfaces McpServerSpec installedFrom and isBuiltin', () => {
  const catalog = buildMcpAndCustomizationsCatalog(
    {
      states: [
        {
          spec: {
            serverName: 'firebase',
            isBuiltin: true,
            installedFrom: { marketplace: 'antigravity-plugins-official', id: 'firebase', version: '2.1.0' },
          },
          status: 'MCP_SERVER_STATUS_READY',
          tools: [{ name: 'deploy', description: 'Deploy app' }],
        },
        {
          spec: {
            serverName: 'custom-local',
            installedFrom: {},
          },
          status: 'MCP_SERVER_STATUS_READY',
          tools: [],
        },
        {
          spec: {
            serverName: 'bundled-srv',
            installed_from: { marketplace: 'official', id: 'suite', version: '1.0.0', bundle_ids: ['suite-a'] },
          },
          status: 'MCP_SERVER_STATUS_READY',
          tools: [],
        },
      ],
    },
    null
  );
  const fb = catalog.servers.find((s) => s.serverName === 'firebase');
  assert.ok(fb);
  assert.equal(fb.isBuiltin, true);
  assert.deepEqual(fb.installedFrom, {
    marketplace: 'antigravity-plugins-official',
    id: 'firebase',
    version: '2.1.0',
  });
  const local = catalog.servers.find((s) => s.serverName === 'custom-local');
  assert.ok(local);
  assert.equal('isBuiltin' in local, false);
  assert.equal('installedFrom' in local, false, 'empty installedFrom: {} must be omitted');
  const bundled = catalog.servers.find((s) => s.serverName === 'bundled-srv');
  assert.deepEqual(bundled?.installedFrom, {
    marketplace: 'official',
    id: 'suite',
    version: '1.0.0',
    bundleIds: ['suite-a'],
  });
});




