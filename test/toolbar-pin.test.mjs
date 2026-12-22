import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { PLUGIN_ID, SIDECAR_ID } from '../lib/constants.mjs';
import {
  SETTINGS_FILENAME,
  applyMonitorToolbarPinUpdate,
  readMonitorSettings,
  syncMonitorToolbarPin,
  writeMonitorSettings,
} from '../lib/toolbar-pin.mjs';
import { createToolbarPinRouteHandler } from '../server.mjs';
import { runContextMonitorSetup } from '../setup.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = join(REPO_ROOT, 'ui');
const UI_SCRIPTS = [
  'core.js',
  'components/subagent-drawer.js',
  'components/context-drawers.js',
  'components/context-tab.js',
];

function mkSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'cm-toolbar-pin-'));
  return {
    root,
    dataDir: join(root, 'data'),
    pluginsDir: join(root, 'config', 'plugins'),
    sidecarsDir: join(root, 'config', 'sidecars'),
    configJsonPath: join(root, 'config', 'config.json'),
    packagesDir: join(root, 'hangar', 'packages'),
  };
}

function loadUiDom(apiCallFn) {
  const { window, document, HTMLElement, customElements, CustomEvent } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
  );
  for (const key of ['AgyUI', 'AgyShell', 'ContextMonitor']) window[key] = undefined;
  const toasts = [];
  const ctx = vm.createContext({
    window,
    document,
    HTMLElement,
    customElements,
    CustomEvent,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    Promise,
  });
  for (const rel of UI_SCRIPTS) {
    vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
  }
  const cm = window.ContextMonitor;
  cm.apiCall = apiCallFn;
  cm.showToast = (msg, isErr) => toasts.push({ msg, isErr: Boolean(isErr) });
  return { document, cm, root: document.getElementById('root'), toasts };
}

test('readMonitorSettings, writeMonitorSettings, and syncMonitorToolbarPin persist no-BOM state and toggle show_in_toolbar', () => {
  const sb = mkSandbox();
  try {
    assert.deepEqual(readMonitorSettings({ dataDir: sb.dataDir }), { pinToToolbar: true });

    const written = writeMonitorSettings({ pinToToolbar: false }, { dataDir: sb.dataDir });
    assert.deepEqual(written, { pinToToolbar: false });
    const rawSettings = readFileSync(join(sb.dataDir, SETTINGS_FILENAME), 'utf8');
    assert.equal(rawSettings.charCodeAt(0) === 0xfeff, false);
    assert.deepEqual(readMonitorSettings({ dataDir: sb.dataDir }), { pinToToolbar: false });

    const manifestPath = join(sb.pluginsDir, PLUGIN_ID, 'sidecars', SIDECAR_ID, 'sidecar.json');
    mkdirSync(dirname(manifestPath), { recursive: true });
    const baseManifest = JSON.parse(readFileSync(join(REPO_ROOT, 'sidecars', 'context-monitor', 'sidecar.json'), 'utf8'));
    baseManifest.ui_config.views[0].showInToolbar = true;
    writeFileSync(manifestPath, JSON.stringify(baseManifest, null, 2), 'utf8');

    // true normalizes camelCase -> snake_case; repeat is a no-op
    assert.equal(syncMonitorToolbarPin(manifestPath, true), true);
    const rawTrue = readFileSync(manifestPath, 'utf8');
    assert.equal(rawTrue.charCodeAt(0) === 0xfeff, false);
    const parsedTrue = JSON.parse(rawTrue);
    assert.equal(parsedTrue.ui_config.views[0].show_in_toolbar, true);
    assert.equal('showInToolbar' in parsedTrue.ui_config.views[0], false);
    assert.equal(syncMonitorToolbarPin(manifestPath, true), false);

    // false removes both keys; repeat is a no-op
    assert.equal(syncMonitorToolbarPin(manifestPath, false), true);
    const parsedFalse = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal('show_in_toolbar' in parsedFalse.ui_config.views[0], false);
    assert.equal('showInToolbar' in parsedFalse.ui_config.views[0], false);
    assert.equal(syncMonitorToolbarPin(manifestPath, false), false);
  } finally {
    rmSync(sb.root, { recursive: true, force: true });
  }
});

test('createToolbarPinRouteHandler checks auth/validation, updates settings.json, and patches isolated plugin manifest', async () => {
  const sb = mkSandbox();
  try {
    const manifestPath = join(sb.pluginsDir, PLUGIN_ID, 'sidecars', SIDECAR_ID, 'sidecar.json');
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(manifestPath, readFileSync(join(REPO_ROOT, 'sidecars', 'context-monitor', 'sidecar.json'), 'utf8'), 'utf8');

    const handler = createToolbarPinRouteHandler({
      stateSync: {
        checkAuth: (d) => (d?.token === 'ok' ? null : { ok: false, status: 401, error: 'Unauthorized' }),
      },
      dataDir: sb.dataDir,
      pluginsDir: sb.pluginsDir,
      sidecarsDir: sb.sidecarsDir,
      immediate: true,
    });

    const unauth = await handler({ pinToToolbar: false }, {});
    assert.equal(unauth.status, 401);

    const invalid = await handler({ token: 'ok', pinToToolbar: 'nope' }, {});
    assert.equal(invalid.status, 400);

    const offRes = await handler({ token: 'ok', pinToToolbar: false }, {});
    assert.deepEqual(offRes, { ok: true, settings: { pinToToolbar: false } });
    assert.deepEqual(readMonitorSettings({ dataDir: sb.dataDir }), { pinToToolbar: false });
    assert.equal('show_in_toolbar' in JSON.parse(readFileSync(manifestPath, 'utf8')).ui_config.views[0], false);

    const onRes = await handler({ token: 'ok', enabled: true }, {});
    assert.deepEqual(onRes, { ok: true, settings: { pinToToolbar: true } });
    assert.equal(JSON.parse(readFileSync(manifestPath, 'utf8')).ui_config.views[0].show_in_toolbar, true);

    // Deferred path waits for res finish
    let finishCb = null;
    const mockRes = {
      writableEnded: false,
      once: (ev, fn) => {
        if (ev === 'finish') finishCb = fn;
      },
    };
    applyMonitorToolbarPinUpdate(false, {
      dataDir: sb.dataDir,
      pluginsDir: sb.pluginsDir,
      sidecarsDir: sb.sidecarsDir,
      res: mockRes,
      delayMs: 10,
    });
    assert.equal(JSON.parse(readFileSync(manifestPath, 'utf8')).ui_config.views[0].show_in_toolbar, true);
    finishCb?.();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal('show_in_toolbar' in JSON.parse(readFileSync(manifestPath, 'utf8')).ui_config.views[0], false);
  } finally {
    rmSync(sb.root, { recursive: true, force: true });
  }
});

test('runContextMonitorSetup preserves persisted pinToToolbar: false across plugin bridge reinstall', async () => {
  const sb = mkSandbox();
  try {
    writeMonitorSettings({ pinToToolbar: false }, { dataDir: sb.dataDir });
    await runContextMonitorSetup({
      repoRoot: REPO_ROOT,
      args: [],
      dataDir: sb.dataDir,
      globalPluginsDir: sb.pluginsDir,
      globalSidecarsDir: sb.sidecarsDir,
      configJsonPath: sb.configJsonPath,
      packagesDir: sb.packagesDir,
      log: () => {},
      warn: () => {},
    });
    const manifestPath = join(sb.pluginsDir, PLUGIN_ID, 'sidecars', SIDECAR_ID, 'sidecar.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    assert.equal('show_in_toolbar' in manifest.ui_config.views[0], false);
  } finally {
    rmSync(sb.root, { recursive: true, force: true });
  }
});

test('settings popover opens from #settings-btn, stays mounted across header refreshes, toggles #cm-pin-toolbar-toggle, and reverts on API error', async () => {
  const calls = [];
  let failNext = false;
  const { document, cm, root, toasts } = loadUiDom(async (path, body) => {
    calls.push({ path, body });
    if (failNext) throw new Error('disk full');
    return { ok: true, settings: body };
  });

  const data = { model: { badgeLabel: 'Gemini' }, context: {}, settings: { pinToToolbar: true } };
  const state = { activeTab: 'context', pinToToolbar: true, pendingPinToolbar: false, latestData: data };
  const render = () => {
    cm.ensureShellMounted(root, state, () => {}, () => {});
    cm.setHtml(document.getElementById('card-header-slot'), cm.renderTopHeaderAndTabs(data, state));
  };
  render();

  const settingsBtn = document.getElementById('settings-btn');
  const popover = document.getElementById('settings-popover');
  assert.ok(settingsBtn, 'Expected #settings-btn in header');
  assert.ok(popover, 'Expected #settings-popover in shell');
  assert.equal(settingsBtn.getAttribute('popovertarget'), 'settings-popover');
  assert.equal(settingsBtn.hasAttribute('aria-haspopup'), false);
  assert.equal(popover.getAttribute('popover'), 'auto');
  assert.equal(popover.classList.contains(':popover-open'), false);

  cm.handleContextClick(settingsBtn, state, () => {}, () => {}, () => {}, render);
  assert.equal(popover.classList.contains(':popover-open'), true);
  assert.equal(document.getElementById('cm-pin-toolbar-toggle').getAttribute('aria-checked'), 'true');

  // Re-rendering header keeps popover node & open state intact
  render();
  assert.strictEqual(document.getElementById('settings-popover'), popover);
  assert.equal(popover.classList.contains(':popover-open'), true);

  // Toggle off succeeds
  cm.handleContextClick(document.getElementById('cm-pin-toolbar-toggle'), state, () => {}, () => {}, () => {}, render);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls[0].path, '/api/settings/toolbar-pin');
  assert.equal(calls[0].body.pinToToolbar, false);
  assert.equal(state.pinToToolbar, false);
  assert.equal(document.getElementById('cm-pin-toolbar-toggle').getAttribute('aria-checked'), 'false');
  assert.match(toasts.at(-1).msg, /Unpinned/i);

  // Toggle on fails -> reverts to false
  failNext = true;
  cm.handleContextClick(document.getElementById('cm-pin-toolbar-toggle'), state, () => {}, () => {}, () => {}, render);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(state.pinToToolbar, false);
  assert.equal(state.pendingPinToolbar, false);
  assert.equal(document.getElementById('cm-pin-toolbar-toggle').getAttribute('aria-checked'), 'false');
  assert.equal(toasts.at(-1).isErr, true);
});
