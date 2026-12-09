import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';

import { app, createMonitorStateSync } from '../server.mjs';
import { MUTATION_ROUTES, createSidecarAppInstance } from '../lib/constants.mjs';
import { checkMonitorAuth } from '../lib/mcp-tools.mjs';
import { resolveHostTheme } from 'antigravity-sidecar-kit/theme';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = join(ROOT_DIR, 'ui');
const UI_SCRIPTS = [
  'core.js',
  'components/subagent-drawer.js',
  'components/context-drawers.js',
  'components/context-tab.js',
  'components/mcp-budgets-tab.js',
  'components/diagnostics-tab.js',
];

test('UI preserves 88% contrast across repeated polls with AgyShell loaded, suppresses SSE in hidden panes, reconnects on error, and sends Fix with Agent', async () => {
  const props = new Map();
  const docListeners = {};
  const winListeners = {};
  const createdEventSources = [];
  const fetchCalls = [];
  const scheduledTimers = [];

  class MockEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      createdEventSources.push(this);
    }
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    }
    close() {
      this.closed = true;
    }
    emitState(payload) {
      const ev = { data: JSON.stringify(payload) };
      if (this.listeners.state) this.listeners.state(ev);
      else if (this.onmessage) this.onmessage(ev);
    }
  }

  const { document: domDoc, HTMLElement, Element, customElements, CustomEvent } = parseHTML(
    '<!doctype html><html><body><div id="app"></div></body></html>'
  );
  const document = {
    readyState: 'loading',
    hidden: false,
    getElementById: (id) => domDoc.getElementById(id),
    createElement: (tag) => domDoc.createElement(tag),
    querySelector: (sel) => domDoc.querySelector(sel),
    querySelectorAll: (sel) => domDoc.querySelectorAll(sel),
    addEventListener: (type, fn) => (docListeners[type] = fn),
    documentElement: {
      dataset: {},
      style: {
        setProperty: (k, v) => props.set(k, v),
        getPropertyValue: (k) => props.get(k) || '',
        removeProperty: (k) => props.delete(k),
      },
    },
  };
  const window = {
    parent: {},
    location: { search: '?conversationId=c1' },
    EventSource: MockEventSource,
    addEventListener: (type, fn) => (winListeners[type] = fn),
    fetch: async (url, opts) => {
      fetchCalls.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
      return { ok: true, json: async () => ({ ok: true }) };
    },
  };
  const ctx = vm.createContext({
    window,
    document,
    HTMLElement,
    Element,
    customElements,
    CustomEvent,
    URLSearchParams,
    fetch: window.fetch,
    setTimeout: (fn, ms) => {
      scheduledTimers.push({ fn, ms });
      return scheduledTimers.length;
    },
    clearTimeout() {},
  });

  const agyShellRes = await app.pages.get('/shell.js')();
  vm.runInContext(agyShellRes.body, ctx, { filename: 'shell.js' });
  for (const rel of UI_SCRIPTS) vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });

  let telemetryRefreshCount = 0;
  const origApiCall = window.ContextMonitor.apiCall;
  window.ContextMonitor.apiCall = async (path, body) => {
    if (path === '/api/telemetry') {
      telemetryRefreshCount++;
      return { isExecuting: false, session: { cascadeId: 'c1' }, context: { totalUsedTokens: 10 } };
    }
    return origApiCall(path, body);
  };

  const hostTheme = resolveHostTheme({ '--vscode-editor-background': '#18181b', '--vscode-editor-foreground': '#e4e4e7' });
  window.ContextMonitor.applyTheme(hostTheme);
  window.ContextMonitor.applyTheme(hostTheme);
  // A server payload (cssVariables + vars) takes the native path: the host tokens go inline, while
  // the --cm-* aliases and the 88% --agy-ink-soft come from styles.css and shell.css.
  assert.ok(props.get('--background'));
  assert.ok(props.get('--muted-foreground') && props.get('--secondary-foreground'));
  assert.equal(props.has('--cm-muted'), false);
  assert.equal(props.has('--cm-secondary-fg'), false);
  assert.equal(props.has('--agy-ink-soft'), false);

  vm.runInContext(readFileSync(join(UI_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
  assert.equal(createdEventSources.length, 0);

  winListeners.load();
  assert.equal(createdEventSources.length, 1);
  const beforeCount = telemetryRefreshCount;
  createdEventSources[0].emitState({ state: { lastMutationAt: 0, lastAction: null } });
  assert.equal(telemetryRefreshCount, beforeCount);
  createdEventSources[0].emitState({ state: { lastMutationAt: 123456, lastAction: 'mcp-toggle' } });
  assert.equal(telemetryRefreshCount, beforeCount + 1);
  await new Promise((r) => setImmediate(r));
  assert.ok(document.getElementById('card-tab-slot'), 'real linkedom #app rendered #card-tab-slot on SSE refresh');

  document.hidden = true;
  createdEventSources[0].emitState({ state: { lastMutationAt: 234567, lastAction: 'mcp-refresh' } });
  assert.equal(telemetryRefreshCount, beforeCount + 1);
  document.hidden = false;

  createdEventSources[0].onerror();
  assert.equal(createdEventSources[0].closed, true);
  scheduledTimers.at(-1).fn();
  assert.equal(createdEventSources.length, 2);
  assert.equal(typeof createdEventSources[1].listeners.state_changed, 'function');
  createdEventSources[1].listeners.state_changed({ data: JSON.stringify({ state: { lastMutationAt: 345678, lastAction: 'mcp-toggle' } }) });
  assert.equal(telemetryRefreshCount, beforeCount + 2);

  const diagApiRes = await app.apis.get('/api/diagnostics')({
    includeLogs: false,
    steps: [{ type: 'CORTEX_STEP_TYPE_VIEW_FILE', viewFile: { content: 'z'.repeat(40000) } }],
  });
  assert.equal(diagApiRes.warnings?.[0]?.code, 'TOOL_OUTPUT_BLOAT');

  const diagHtml = window.ContextMonitor.renderDiagnosticsLists({
    sidecars: [{ sidecarId: 'broken-sc', displayName: 'Broken Sidecar', statusBadge: 'ERRORED', isErrored: true, lastError: 'ECONNREFUSED' }],
  });
  assert.match(diagHtml, /data-action="fix-with-agent"/);
  assert.match(diagHtml, /Ask agent to fix/);

  const res = await window.ContextMonitor.handleFixWithAgent({
    getAttribute: (name) => (name === 'data-summary' ? 'Broken Sidecar ECONNREFUSED' : null),
  });
  assert.equal(res.ok, true);
  assert.equal(fetchCalls.at(-1).url, '/api/notify');
  assert.equal(fetchCalls.at(-1).body.message, 'Broken Sidecar ECONNREFUSED');
  assert.equal(fetchCalls.at(-1).body.severity, 'warning');
  assert.equal(fetchCalls.at(-1).body.conversationId, 'c1');
  assert.equal(fetchCalls.at(-1).body.title, 'Context Monitor Diagnostics');
});

test('CM-AUD-01 & CM-AUD-02: action mutations and direct POST routes enforce token & origin auth, return post-mutation version, and UI forwards token/workspace/_new', async () => {
  const prevToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = 'secret-cm-tok-99';
  const tmpRoot = mkdtempSync(join(tmpdir(), 'cm-auth-test-'));
  try {
    const mockApp = {
      apis: new Map(),
      api(p, fn) {
        this.apis.set(p, fn);
      },
    };
    const sync = createMonitorStateSync(mockApp, {
      dataRoot: tmpRoot,
      mutators: { 'mcp-refresh': async () => ({ refreshed: true }) },
    });
    const v0 = sync.globalState.currentVersion;
    assert.equal((await sync.handleMutate({ action: 'mcp-refresh', payload: {} }, { headers: {} })).status, 401);
    assert.equal(
      (await sync.handleMutate({ action: 'mcp-refresh', payload: {} }, { headers: { origin: 'https://evil.example.com', 'x-sidecar-token': 'secret-cm-tok-99' } })).status,
      403
    );
    const authRes = await sync.handleMutate(
      { action: 'mcp-refresh', payload: {} },
      { headers: { origin: 'http://127.0.0.1:52320', 'x-sidecar-token': 'secret-cm-tok-99' } }
    );
    assert.equal(authRes.ok, true);
    assert.equal(authRes.version, v0 + 1);
    const badActionRes = await sync.handleMutate(
      { action: 'toString', payload: {} },
      { headers: { origin: 'http://127.0.0.1:52320', 'x-sidecar-token': 'secret-cm-tok-99' } }
    );
    assert.equal(badActionRes.ok, false);
    assert.equal(badActionRes.status, 400);
    const urlQueryAuthRes = await sync.handleMutate(
      { action: 'mcp-refresh', payload: {} },
      { headers: { origin: 'http://127.0.0.1:52320' }, url: '/api/mutate?token=secret-cm-tok-99' }
    );
    assert.equal(urlQueryAuthRes.ok, true);
    assert.equal((await app.apis.get('/api/mcp/refresh')({}, { headers: {} })).status, 401);
    assert.equal((await app.apis.get('/api/telemetry')({}, { headers: {} })).status, 401);
    assert.equal((await app.apis.get('/api/telemetry')({}, { headers: { origin: 'https://evil.example', 'x-sidecar-token': 'secret-cm-tok-99' } })).status, 403);
    assert.equal((await app.apis.get('/api/diagnostics')({}, { headers: {} })).status, 401);
    assert.equal((await app.apis.get('/api/diagnostics')({}, { headers: { origin: 'https://evil.example', 'x-sidecar-token': 'secret-cm-tok-99' } })).status, 403);

    const uiCalls = [];
    const uiWin = {
      parent: {},
      location: { search: '?conversationId=_new&token=secret-cm-tok-99&workspace=C%3A%2Frepo' },
      sidecar: { workspace: 'C:/repo' },
      fetch: async (url, opts) => {
        uiCalls.push({ url, headers: opts?.headers, body: opts?.body ? JSON.parse(opts.body) : null });
        return { ok: true, json: async () => ({ ok: true }) };
      },
    };
    const uiCtx = vm.createContext({ window: uiWin, document: { documentElement: { dataset: {}, style: {} } }, URLSearchParams });
    vm.runInContext(readFileSync(join(UI_DIR, 'core.js'), 'utf8'), uiCtx, { filename: 'core.js' });
    await uiWin.ContextMonitor.notifyAgent({ message: 'Test notify from _new', severity: 'warning' });
    assert.equal(uiCalls[0].headers['X-Sidecar-Token'], 'secret-cm-tok-99');
    assert.equal(uiCalls[0].body.conversationId, '_new');
    assert.equal(uiCalls[0].body.workspace, 'C:/repo');
    assert.equal(
      uiWin.ContextMonitor.html`<div>${'<script>evil()</script>'}<span>${uiWin.ContextMonitor.esc('<b>ok</b>')}</span></div>`,
      '<div>&lt;script&gt;evil()&lt;/script&gt;<span>&lt;b&gt;ok&lt;/b&gt;</span></div>'
    );
    sync.setState({ extraKey: 'keep-me' });
    await sync.mutate('mcp-refresh', {});
    assert.equal(sync.getState().extraKey, 'keep-me', 'wrapMonitorStateSync.mutate must preserve top-level state keys outside result');
    assert.equal(checkMonitorAuth({ checkAuth: () => null }, {}, {}), null, 'checkMonitorAuth must work on plain mock sync objects');
    const fbPoller = uiWin.ContextMonitor.createVisibilityPoller(() => 'sync-poll-result', { autoStart: false });
    assert.equal(fbPoller.triggerNow(), 'sync-poll-result', 'fallback createVisibilityPoller.triggerNow must execute onPoll even when stopped');
    sync.stop();

    // Verify SidecarApp 1-arg handler(data) invocation over real HTTP propagates req headers/query to checkAuth & StateSync
    class MockSdkSidecarApp {
      constructor() {
        this._apis = new Map();
      }
      page() {}
      api(p, fn) {
        this._apis.set(p, fn);
      }
      run() {
        const srv = http.createServer((req, res) => {
          const u = new URL(req.url, 'http://127.0.0.1');
          const handler = this._apis.get(u.pathname);
          let body = '';
          req.on('data', (c) => (body += c));
          req.on('end', async () => {
            const data = body ? JSON.parse(body) : {};
            const out = await handler(data); // 1 arg only, matching sidecar_sdk
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(out));
          });
        });
        return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
      }
    }
    const sdkApp = createSidecarAppInstance({ SidecarApp: MockSdkSidecarApp });
    const sdkSync = createMonitorStateSync(sdkApp, {
      dataRoot: tmpRoot,
      mutators: { 'mcp-toggle': async (p) => ({ serverName: p.serverName, enabled: p.enabled, source: 'plugin-config' }) },
    });
    for (const [p, act] of MUTATION_ROUTES) {
      sdkApp.api(p, async (d, ctx) => sdkSync.checkAuth(d, ctx) || (await sdkSync.mutate(act, d || {})).result, 'POST');
    }
    const httpSrv = await sdkApp.run();
    const port = httpSrv.address().port;
    try {
      const okToggle = await fetch(`http://127.0.0.1:${port}/api/mcp/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'secret-cm-tok-99' },
        body: JSON.stringify({ serverName: 'science_biomolecular_structure_viewer_mcp', enabled: false }),
      }).then((r) => r.json());
      assert.equal(okToggle.serverName, 'science_biomolecular_structure_viewer_mcp');
      assert.equal(okToggle.enabled, false);

      const badToggle = await fetch(`http://127.0.0.1:${port}/api/mcp/toggle`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sidecar-Token': 'wrong-token' },
        body: JSON.stringify({ serverName: 'science_biomolecular_structure_viewer_mcp', enabled: false }),
      }).then((r) => r.json());
      assert.equal(badToggle.status, 401);
      assert.equal(badToggle.error, 'Unauthorized');

      // Verify 1-arg sync.handleMutate(data) inside runWithRequestContext resolves headers/query via checkMonitorAuth
      const { runWithRequestContext } = await import('antigravity-sidecar-kit/state-sync');
      const oneArgActionRes = await runWithRequestContext(
        { headers: { origin: 'http://127.0.0.1:52320', 'x-sidecar-token': 'secret-cm-tok-99' } },
        () => sdkSync.handleMutate({ action: 'mcp-toggle', payload: { serverName: 'srv-1', enabled: true } })
      );
      assert.equal(oneArgActionRes.ok, true);
      assert.equal(oneArgActionRes.result.serverName, 'srv-1');

      // Verify rawHtml refreshes LRU order for reused fragments so they are not evicted after 2,000 unique fragments
      const hotBadge = uiWin.ContextMonitor.rawHtml('<span class="hot-badge">ACTIVE</span>');
      for (let i = 0; i < 2500; i++) {
        if (i % 500 === 0) uiWin.ContextMonitor.rawHtml('<span class="hot-badge">ACTIVE</span>');
        uiWin.ContextMonitor.rawHtml(`<i>frag-${i}</i>`);
      }
      assert.equal(
        String(uiWin.ContextMonitor.html`<div>${hotBadge}</div>`),
        '<div><span class="hot-badge">ACTIVE</span></div>'
      );
    } finally {
      sdkSync.stop();
      await new Promise((r) => httpSrv.close(r));
    }
  } finally {
    if (prevToken === undefined) delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    else process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = prevToken;
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Context Monitor closes SSE EventSource when hidden via IntersectionObserver, sidecar-visibility, or visibilitychange so background panes hold zero sockets', async () => {
  const createdEventSources = [];
  const observers = [];
  const winListeners = new Map();
  const docListeners = new Map();
  const addL = (m, t, fn) => {
    const s = m.get(t) || new Set();
    s.add(fn);
    m.set(t, s);
  };
  const emit = (m, t, ev) => {
    for (const fn of [...(m.get(t) || [])]) fn(ev);
  };

  class MockEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.listeners = {};
      createdEventSources.push(this);
    }
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    }
    close() {
      this.closed = true;
    }
  }

  class MockIntersectionObserver {
    constructor(cb) {
      this.cb = cb;
      observers.push(this);
    }
    observe(target) {
      this.target = target;
    }
    disconnect() {}
  }

  const { document: domDoc, HTMLElement, Element, customElements, CustomEvent } = parseHTML(
    '<!doctype html><html><body><div id="app"></div></body></html>'
  );
  const parentWin = {};
  const document = {
    readyState: 'complete',
    hidden: false,
    getElementById: (id) => domDoc.getElementById(id),
    createElement: (tag) => domDoc.createElement(tag),
    querySelector: (sel) => domDoc.querySelector(sel),
    querySelectorAll: (sel) => domDoc.querySelectorAll(sel),
    addEventListener: (t, fn) => addL(docListeners, t, fn),
    removeEventListener: (t, fn) => docListeners.get(t)?.delete(fn),
    documentElement: {
      dataset: {},
      style: { setProperty() {}, getPropertyValue: () => '', removeProperty() {} },
    },
  };
  const window = {
    parent: parentWin,
    location: { search: '?conversationId=c1', href: 'http://127.0.0.1:52320/?conversationId=c1' },
    EventSource: MockEventSource,
    addEventListener: (t, fn) => addL(winListeners, t, fn),
    removeEventListener: (t, fn) => winListeners.get(t)?.delete(fn),
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
  };
  const ctx = vm.createContext({
    window,
    document,
    HTMLElement,
    Element,
    customElements,
    CustomEvent,
    EventSource: MockEventSource,
    IntersectionObserver: MockIntersectionObserver,
    URL,
    URLSearchParams,
    fetch: window.fetch,
    setTimeout: () => 1,
    clearTimeout() {},
  });

  const agyShellRes = await app.pages.get('/shell.js')();
  vm.runInContext(agyShellRes.body, ctx, { filename: 'shell.js' });
  for (const rel of UI_SCRIPTS) vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
  window.ContextMonitor.apiCall = async () => ({ isExecuting: false, session: { cascadeId: 'c1' }, context: { totalUsedTokens: 1 } });
  vm.runInContext(readFileSync(join(UI_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });

  assert.equal(createdEventSources.length, 1);
  assert.equal(createdEventSources[0].closed, false);

  // Hidden via Hangar child-iframe postMessage -> closes EventSource
  emit(winListeners, 'message', { source: parentWin, data: { type: 'sidecar-visibility', payload: { visible: false } } });
  assert.equal(createdEventSources[0].closed, true);

  // Shown again -> reconnects
  emit(winListeners, 'message', { source: parentWin, data: { type: 'sidecar-visibility', payload: { visible: true } } });
  assert.equal(createdEventSources.length, 2);
  assert.equal(createdEventSources[1].closed, false);

  // Hidden via CSS layout (IntersectionObserver) -> closes EventSource
  for (const o of observers) o.cb([{ isIntersecting: false }]);
  assert.equal(createdEventSources[1].closed, true);

  for (const o of observers) o.cb([{ isIntersecting: true }]);
  assert.equal(createdEventSources.length, 3);
  assert.equal(createdEventSources[2].closed, false);

  // Hidden via document.hidden -> closes EventSource
  document.hidden = true;
  emit(docListeners, 'visibilitychange');
  assert.equal(createdEventSources[2].closed, true);
});

test('CM-1.1..CM-1.4: SafeContentFrame (blob: origin + stubbed EventSource + __ANTIGRAVITY_SIDECAR_CONFIG__ / __ANTIGRAVITY_SIDECAR_SEARCH__) boots core.js + AgyUI + AgyShell + app.js cleanly', async () => {
  const { buildAgyUiJs } = await import('antigravity-sidecar-kit');
  const agyShellRes = await app.pages.get('/shell.js')();
  const agyUiBody = buildAgyUiJs(['core', 'tabs', 'overlays', 'controls', 'surfaces']);

  const runSafeFrame = async ({ config = {}, injectedSearch = '', stubEventSourceMode = 'throw' } = {}) => {
    const fetchCalls = [];
    const { document: domDoc, HTMLElement, Element, customElements, CustomEvent } = parseHTML(
      '<!doctype html><html><body><div id="app"></div></body></html>'
    );
    for (const key of ['AgyUI', 'AgyShell', 'ContextMonitor', '__AGY_TOKEN__']) {
      domDoc.defaultView[key] = undefined;
    }
    const StubEventSource =
      stubEventSourceMode === 'missing'
        ? undefined
        : function StubbedSafeContentEventSource() {
            if (stubEventSourceMode === 'throw') {
              throw new Error('EventSource is disabled inside SafeContentFrame');
            }
            this.readyState = 2;
            this.close = () => {};
            this.addEventListener = () => {};
          };
    const document = {
      readyState: 'complete',
      hidden: false,
      scripts: [{ src: 'blob:http://127.0.0.1:52320/script-no-query' }],
      getElementById: (id) => domDoc.getElementById(id),
      createElement: (tag) => domDoc.createElement(tag),
      querySelector: (sel) => domDoc.querySelector(sel),
      querySelectorAll: (sel) => domDoc.querySelectorAll(sel),
      addEventListener() {},
      removeEventListener() {},
      documentElement: {
        dataset: {},
        style: { setProperty() {}, getPropertyValue: () => '', removeProperty() {} },
      },
    };
    const window = {
      parent: {},
      __ANTIGRAVITY_SIDECAR_CONFIG__: config,
      __ANTIGRAVITY_SIDECAR_SEARCH__: injectedSearch,
      location: {
        protocol: 'blob:',
        href: 'blob:http://127.0.0.1:52320/safe-frame-uuid',
        search: '',
      },
      EventSource: StubEventSource,
      addEventListener() {},
      removeEventListener() {},
      fetch: async (url, init) => {
        fetchCalls.push({
          url,
          headers: init?.headers || {},
          body: init?.body ? JSON.parse(init.body) : null,
        });
        if (String(url).endsWith('/api/telemetry')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              isExecuting: false,
              session: { cascadeId: config.conversationId || 'conv-from-search' },
              context: { totalUsedTokens: 42 },
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    };
    const ctx = vm.createContext({
      window,
      document,
      HTMLElement,
      Element,
      customElements,
      CustomEvent,
      EventSource: StubEventSource,
      URL,
      URLSearchParams,
      fetch: window.fetch,
      setTimeout: () => 1,
      clearTimeout() {},
    });
    vm.runInContext(agyShellRes.body, ctx, { filename: 'shell.js' });
    vm.runInContext(agyUiBody, ctx, { filename: 'ui.js' });
    for (const rel of UI_SCRIPTS) vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
    vm.runInContext(readFileSync(join(UI_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
    await new Promise((r) => setImmediate(r));
    return { window, document, fetchCalls };
  };

  // 1. Config-driven token + conversationId + throwing EventSource
  const frame1 = await runSafeFrame({
    config: {
      token: 'safe-cfg-tok-238',
      conversationId: 'conv-safe-cfg-1',
      origin: 'http://127.0.0.1:52320',
    },
    injectedSearch: 'workspace=C%3A%2Fblob-workspace&host=hangar',
    stubEventSourceMode: 'throw',
  });
  assert.equal(frame1.window.__AGY_TOKEN__, 'safe-cfg-tok-238');
  assert.equal(frame1.window.ContextMonitor.isHangarHost(), true);
  assert.equal(typeof frame1.window.ContextMonitor.getEffectiveSearchParams, 'function');
  const frame1TelemetryCalls = frame1.fetchCalls.filter((c) => c.url.includes('/api/telemetry'));
  assert.equal(frame1TelemetryCalls.length, 1);
  assert.equal(frame1TelemetryCalls[0].headers['X-Sidecar-Token'], 'safe-cfg-tok-238');
  assert.equal(frame1TelemetryCalls[0].body.hostCascadeId, 'conv-safe-cfg-1');

  // Clear activeConversationId to test notifyAgent cfgConv fallback directly
  frame1.window.ContextMonitor.activeConversationId = '';
  await frame1.window.ContextMonitor.notifyAgent({ message: 'Ping from blob SafeContentFrame' });
  const frame1NotifyCalls = frame1.fetchCalls.filter((c) => c.url.includes('/api/notify'));
  assert.equal(frame1NotifyCalls.length, 1);
  assert.equal(frame1NotifyCalls[0].headers['X-Sidecar-Token'], 'safe-cfg-tok-238');
  assert.equal(frame1NotifyCalls[0].body.conversationId, 'conv-safe-cfg-1');
  assert.equal(frame1NotifyCalls[0].body.workspace, 'C:/blob-workspace');

  // 2. Search-driven token + conversationId (without leading '?') + stubbed closed EventSource
  const frame2 = await runSafeFrame({
    config: { origin: 'http://127.0.0.1:52320' },
    injectedSearch: 'token=search-tok-77&conversationId=conv-from-search',
    stubEventSourceMode: 'closed-stub',
  });
  assert.equal(frame2.window.__AGY_TOKEN__, 'search-tok-77');
  const frame2TelemetryCalls = frame2.fetchCalls.filter((c) => c.url.includes('/api/telemetry'));
  assert.equal(frame2TelemetryCalls.length, 1);
  assert.equal(frame2TelemetryCalls[0].headers['X-Sidecar-Token'], 'search-tok-77');
  assert.equal(frame2TelemetryCalls[0].body.hostCascadeId, 'conv-from-search');

  // 3. Missing EventSource (stubEventSourceMode: 'missing')
  const frame3 = await runSafeFrame({
    config: {
      token: 'missing-es-tok-238',
      conversationId: 'conv-missing-es',
      origin: 'http://127.0.0.1:52320',
    },
    injectedSearch: 'host=hangar',
    stubEventSourceMode: 'missing',
  });
  assert.equal(frame3.window.__AGY_TOKEN__, 'missing-es-tok-238');
  const frame3TelemetryCalls = frame3.fetchCalls.filter((c) => c.url.includes('/api/telemetry'));
  assert.equal(frame3TelemetryCalls.length, 1);
  assert.equal(frame3TelemetryCalls[0].headers['X-Sidecar-Token'], 'missing-es-tok-238');
  assert.equal(frame3TelemetryCalls[0].body.hostCascadeId, 'conv-missing-es');
});
