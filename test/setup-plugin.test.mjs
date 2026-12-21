import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PLUGIN_ID,
  PLUGIN_MANAGED_RECEIPT,
  PLUGIN_SIDECAR_ID,
  SIDECAR_ID,
  getActiveMonitorSidecarId,
  resolveMonitorDataDir,
} from '../lib/constants.mjs';
import { runContextMonitorLauncherMain, startContextMonitorLauncher } from '../launch.mjs';
import { app, createMonitorStateSync } from '../server.mjs';
import {
  installContextMonitorPluginBridge,
  isContextMonitorManagedPluginDir,
  readContextMonitorManagedReceipt,
  resolveContextMonitorSetupPaths,
  runContextMonitorSetup,
} from '../setup.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function mkSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'cm-plugin-setup-'));
  const globalPluginsDir = join(root, 'config', 'plugins');
  const globalSidecarsDir = join(root, 'config', 'sidecars');
  const configJsonPath = join(root, 'config', 'config.json');
  const packagesDir = join(root, 'hangar', 'packages');
  mkdirSync(globalPluginsDir, { recursive: true });
  mkdirSync(globalSidecarsDir, { recursive: true });
  mkdirSync(packagesDir, { recursive: true });
  return { root, globalPluginsDir, globalSidecarsDir, configJsonPath, packagesDir };
}

describe('Context Monitor plugin runtime continuity & logo serving', () => {
  it('normalizes plugin-scoped ANTIGRAVITY_EXECUTABLE_DATA_DIR back to canonical sidecar_data/context-monitor/data', () => {
    assert.equal(
      resolveMonitorDataDir(
        { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/u/.gemini/antigravity/sidecar_data/context-monitor--context-monitor' },
        { platform: 'linux' }
      ),
      '/var/u/.gemini/antigravity/sidecar_data/context-monitor/data'
    );
    assert.equal(
      resolveMonitorDataDir(
        { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/u/.gemini/antigravity/sidecar_data/context-monitor/context-monitor/data' },
        { platform: 'linux' }
      ),
      '/var/u/.gemini/antigravity/sidecar_data/context-monitor/data'
    );
    assert.equal(
      resolveMonitorDataDir(
        { ANTIGRAVITY_EXECUTABLE_DATA_DIR: 'C:\\Users\\dev\\.gemini\\antigravity\\sidecar_data\\context-monitor--context-monitor\\data' },
        { platform: 'win32' }
      ),
      'C:\\Users\\dev\\.gemini\\antigravity\\sidecar_data\\context-monitor\\data'
    );
    assert.equal(
      resolveMonitorDataDir(
        { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/u/.gemini/antigravity/sidecar_data/hangar--hangar/data' },
        { platform: 'linux' }
      ),
      '/var/u/.gemini/antigravity/sidecar_data/context-monitor/data'
    );
    assert.equal(getActiveMonitorSidecarId({ ANTIGRAVITY_SIDECAR_ID: 'context-monitor/context-monitor' }), PLUGIN_SIDECAR_ID);
    assert.equal(getActiveMonitorSidecarId({}), SIDECAR_ID);
  });

  it('serves /logo.svg as image/svg+xml and links favicon in ui/index.html', async () => {
    const logoHandler = app.pages.get('/logo.svg');
    assert.equal(typeof logoHandler, 'function', 'server.mjs must register /logo.svg');
    const res = await logoHandler({});
    assert.equal(res.status, 200);
    assert.match(String(res.contentType || res.headers?.['Content-Type'] || ''), /image\/svg\+xml/);
    const body = Buffer.isBuffer(res.body) ? res.body.toString('utf8') : String(res.body || '');
    assert.match(body, /<svg[^>]*viewBox="0 0 96 96"/);

    const html = readFileSync(join(REPO_ROOT, 'ui', 'index.html'), 'utf8');
    assert.match(html, /<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="\/logo\.svg"\s*\/?>/);
  });

  it('launch.mjs passes active ANTIGRAVITY_SIDECAR_ID and exports runContextMonitorLauncherMain()', async () => {
    let seen = null;
    let exited = null;
    await startContextMonitorLauncher({
      env: { ANTIGRAVITY_SIDECAR_ID: PLUGIN_SIDECAR_ID, ANTIGRAVITY_SIDECAR_WEB_PORT: '52329' },
      runLauncher: async (opts) => {
        seen = opts;
        return 0;
      },
    });
    assert.equal(seen.sidecarId, PLUGIN_SIDECAR_ID);
    assert.equal(seen.port, 52329);

    const code = await runContextMonitorLauncherMain({
      env: { ANTIGRAVITY_SIDECAR_ID: PLUGIN_SIDECAR_ID },
      runLauncher: async () => 0,
      exitFn: (c) => {
        exited = c;
      },
    });
    assert.equal(code, 0);
    assert.equal(exited, 0);
  });
});

describe('Context Monitor plugin-first setup.mjs & real-directory bridge', () => {
  it('resolveContextMonitorSetupPaths returns globalPluginsDir for non-host profiles', () => {
    const paths = resolveContextMonitorSetupPaths(
      { HOME: '/var/host-user', ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '/var/canary/.gemini/antigravity' },
      { platform: 'linux', hostHome: '/var/host-user' }
    );
    assert.equal(paths.globalPluginsDir, '/var/canary/.gemini/config/plugins');
    assert.equal(paths.globalSidecarsDir, '/var/canary/.gemini/config/sidecars');
  });

  it('installs a real-directory plugin bridge, migrates legacy standalone symlink, and uninstalls cleanly', async () => {
    const sb = mkSandbox();
    try {
      const legacyTarget = join(sb.root, 'legacy-target');
      mkdirSync(legacyTarget, { recursive: true });
      const legacyLink = join(sb.globalSidecarsDir, SIDECAR_ID);
      symlinkSync(legacyTarget, legacyLink, process.platform === 'win32' ? 'junction' : 'dir');
      writeFileSync(
        sb.configJsonPath,
        JSON.stringify({ sidecars: { [SIDECAR_ID]: { enabled: true }, other: { enabled: true } } }, null, 2),
        'utf8'
      );

      const rpcCalls = [];
      const res = await runContextMonitorSetup({
        repoRoot: REPO_ROOT,
        args: ['--skip-tests'],
        globalPluginsDir: sb.globalPluginsDir,
        globalSidecarsDir: sb.globalSidecarsDir,
        configJsonPath: sb.configJsonPath,
        packagesDir: sb.packagesDir,
        rpcFn: async (method, body, opts) => {
          rpcCalls.push({ method, body, sidecarId: opts?.sidecarId });
          return { ok: true };
        },
        log: () => {},
        warn: () => {},
      });

      assert.equal(res.uninstalled, false);
      assert.equal(res.pluginId, PLUGIN_ID);
      assert.equal(res.sidecarId, PLUGIN_SIDECAR_ID);
      assert.equal(res.installMode, 'link');
      assert.equal(res.migratedStandalone, true);

      const bridgeDir = join(sb.globalPluginsDir, PLUGIN_ID);
      assert.equal(existsSync(bridgeDir), true);
      assert.equal(lstatSync(bridgeDir).isSymbolicLink(), false, 'plugins/context-monitor must be a real directory');
      assert.equal(isContextMonitorManagedPluginDir(bridgeDir), true);

      const receipt = readContextMonitorManagedReceipt(bridgeDir);
      assert.equal(receipt.managedBy, 'antigravity-context-monitor');
      assert.equal(receipt.mode, 'link');
      assert.equal(existsSync(join(bridgeDir, 'plugin.json')), true);
      assert.equal(existsSync(join(bridgeDir, 'assets', 'logo.svg')), true);
      assert.equal(existsSync(join(bridgeDir, 'sidecars', 'context-monitor', 'sidecar.json')), true);
      assert.equal(existsSync(join(bridgeDir, 'launch.mjs')), true);
      assert.equal(existsSync(legacyLink), false, 'legacy standalone symlink must be migrated away');

      const rawCfg = readFileSync(sb.configJsonPath, 'utf8');
      assert.equal(rawCfg.startsWith('\uFEFF'), false, 'config.json must be UTF-8 without BOM');
      const cfg = JSON.parse(rawCfg);
      assert.equal(cfg.plugins?.[PLUGIN_ID]?.enabled, true);
      assert.equal(cfg.sidecars?.[SIDECAR_ID], undefined);
      assert.equal(cfg.sidecars?.other?.enabled, true, 'sibling sidecar config must be preserved');

      assert.ok(
        rpcCalls.some((c) => c.method === 'JetboxWriteState' && c.body?.userConfig?.plugins?.[PLUGIN_ID]?.enabled === true)
      );
      assert.ok(
        rpcCalls.some((c) => c.method === 'ManageSidecar' && c.body?.action === 'SIDECAR_ACTION_RESTART' && c.body?.sidecarId === PLUGIN_SIDECAR_ID)
      );
      assert.ok(
        rpcCalls.some((c) => c.method === 'ManageSidecar' && c.body?.action === 'SIDECAR_ACTION_DISABLE' && c.body?.sidecarId === SIDECAR_ID)
      );

      // Uninstall cleanly removes bridge and config entries
      const unRes = await runContextMonitorSetup({
        repoRoot: REPO_ROOT,
        args: ['--uninstall'],
        globalPluginsDir: sb.globalPluginsDir,
        globalSidecarsDir: sb.globalSidecarsDir,
        configJsonPath: sb.configJsonPath,
        packagesDir: sb.packagesDir,
        rpcFn: async (method, body, opts) => {
          rpcCalls.push({ method, body, sidecarId: opts?.sidecarId });
          return { ok: true };
        },
        log: () => {},
        warn: () => {},
      });
      assert.equal(unRes.uninstalled, true);
      assert.equal(existsSync(bridgeDir), false);
      const cfgAfter = JSON.parse(readFileSync(sb.configJsonPath, 'utf8'));
      assert.equal(cfgAfter.plugins?.[PLUGIN_ID], undefined);
      assert.equal(cfgAfter.sidecars?.other?.enabled, true);
    } finally {
      rmSync(sb.root, { recursive: true, force: true });
    }
  });

  it('refuses to overwrite an unmanaged real plugin directory without --force and preserves unmanaged real standalone directory', async () => {
    const sb = mkSandbox();
    try {
      const unmanagedPlugin = join(sb.globalPluginsDir, PLUGIN_ID);
      mkdirSync(unmanagedPlugin, { recursive: true });
      writeFileSync(join(unmanagedPlugin, 'sentinel.txt'), 'keep-me', 'utf8');

      await assert.rejects(
        () =>
          runContextMonitorSetup({
            repoRoot: REPO_ROOT,
            args: ['--skip-tests'],
            globalPluginsDir: sb.globalPluginsDir,
            globalSidecarsDir: sb.globalSidecarsDir,
            configJsonPath: sb.configJsonPath,
            packagesDir: sb.packagesDir,
            log: () => {},
            warn: () => {},
          }),
        (err) => err?.code === 'EINPLACECHECKOUT'
      );
      assert.equal(existsSync(join(unmanagedPlugin, 'sentinel.txt')), true);
      assert.equal(existsSync(sb.configJsonPath), false, 'config.json must remain untouched on EINPLACECHECKOUT');

      // Remove unmanaged plugin dir, seed an unmanaged REAL standalone directory: setup must preserve it and its config
      rmSync(unmanagedPlugin, { recursive: true, force: true });
      const unmanagedStandalone = join(sb.globalSidecarsDir, SIDECAR_ID);
      mkdirSync(unmanagedStandalone, { recursive: true });
      writeFileSync(join(unmanagedStandalone, 'keep.txt'), 'real-checkout', 'utf8');
      writeFileSync(
        sb.configJsonPath,
        JSON.stringify({ sidecars: { [SIDECAR_ID]: { enabled: true } } }, null, 2),
        'utf8'
      );

      const rpcCalls = [];
      const res = await runContextMonitorSetup({
        repoRoot: REPO_ROOT,
        args: ['--skip-tests'],
        globalPluginsDir: sb.globalPluginsDir,
        globalSidecarsDir: sb.globalSidecarsDir,
        configJsonPath: sb.configJsonPath,
        packagesDir: sb.packagesDir,
        rpcFn: async (method, body) => {
          rpcCalls.push({ method, body });
          return { ok: true };
        },
        log: () => {},
        warn: () => {},
      });
      assert.equal(res.migratedStandalone, false);
      assert.equal(existsSync(join(unmanagedStandalone, 'keep.txt')), true);
      const cfg = JSON.parse(readFileSync(sb.configJsonPath, 'utf8'));
      assert.equal(cfg.sidecars?.[SIDECAR_ID]?.enabled, true, 'must not strip config for preserved real standalone dir');
      assert.equal(
        rpcCalls.some((c) => c.method === 'ManageSidecar' && c.body?.action === 'SIDECAR_ACTION_DISABLE'),
        false,
        'must not disable preserved real standalone dir'
      );
    } finally {
      rmSync(sb.root, { recursive: true, force: true });
    }
  });

  it('supports --copy snapshot mode, transactional rollback, and bridge launch.mjs execution', async () => {
    const sb = mkSandbox();
    try {
      const res = await runContextMonitorSetup({
        repoRoot: REPO_ROOT,
        args: ['--copy', '--skip-tests'],
        globalPluginsDir: sb.globalPluginsDir,
        globalSidecarsDir: sb.globalSidecarsDir,
        configJsonPath: sb.configJsonPath,
        packagesDir: sb.packagesDir,
        log: () => {},
        warn: () => {},
      });
      assert.equal(res.installMode, 'copy');
      assert.ok(res.linkedTo.startsWith(sb.packagesDir) || res.linkedTo.toLowerCase().includes('context-monitor@'));
      assert.equal(existsSync(join(res.linkedTo, 'node_modules', 'antigravity-sidecar-kit', 'package.json')), true);

      // Bridge launch.mjs actually invokes runContextMonitorLauncherMain() on targetDir/launch.mjs
      const mockTarget = join(sb.root, 'mock-target');
      mkdirSync(join(mockTarget, 'assets'), { recursive: true });
      mkdirSync(join(mockTarget, 'sidecars', 'context-monitor'), { recursive: true });
      writeFileSync(join(mockTarget, 'plugin.json'), '{"name":"context-monitor","version":"1.0.0"}');
      writeFileSync(join(mockTarget, 'assets', 'logo.svg'), '<svg/>');
      writeFileSync(join(mockTarget, 'sidecars', 'context-monitor', 'sidecar.json'), '{"command":"node"}');
      writeFileSync(
        join(mockTarget, 'launch.mjs'),
        'export async function runContextMonitorLauncherMain() { console.log("BRIDGE_OK"); }\n',
        'utf8'
      );
      const mockBridgeDir = join(sb.root, 'mock-bridge');
      const bridge = installContextMonitorPluginBridge(mockTarget, mockBridgeDir, { mode: 'link', version: '1.0.0' });
      assert.equal(existsSync(join(mockBridgeDir, PLUGIN_MANAGED_RECEIPT)), true);
      const runBridge = spawnSync(process.execPath, ['../../launch.mjs'], {
        cwd: join(mockBridgeDir, 'sidecars', 'context-monitor'),
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(runBridge.status, 0, runBridge.stderr);
      assert.match(runBridge.stdout, /BRIDGE_OK/);

      // Rollback cleanly removes a freshly created bridge
      bridge.rollback();
      assert.equal(existsSync(mockBridgeDir), false);

      // Uninstall cleans up --copy snapshot under packagesDir/context-monitor@*
      await runContextMonitorSetup({
        repoRoot: REPO_ROOT,
        args: ['--uninstall'],
        globalPluginsDir: sb.globalPluginsDir,
        globalSidecarsDir: sb.globalSidecarsDir,
        configJsonPath: sb.configJsonPath,
        packagesDir: sb.packagesDir,
        log: () => {},
        warn: () => {},
      });
      assert.equal(existsSync(res.linkedTo), false, '--uninstall must prune managed context-monitor@* snapshot');
    } finally {
      rmSync(sb.root, { recursive: true, force: true });
    }
  });

  it('rolls back plugin bridge and preserves legacy standalone link when config.json is malformed', async () => {
    const sb = mkSandbox();
    try {
      mkdirSync(sb.globalSidecarsDir, { recursive: true });
      const legacyTarget = join(sb.root, 'legacy-target');
      mkdirSync(legacyTarget, { recursive: true });
      const legacyLink = join(sb.globalSidecarsDir, SIDECAR_ID);
      symlinkSync(legacyTarget, legacyLink, process.platform === 'win32' ? 'junction' : 'dir');
      writeFileSync(sb.configJsonPath, '{ broken json', 'utf8');

      await assert.rejects(
        runContextMonitorSetup({
          repoRoot: REPO_ROOT,
          args: ['--skip-tests'],
          globalPluginsDir: sb.globalPluginsDir,
          globalSidecarsDir: sb.globalSidecarsDir,
          configJsonPath: sb.configJsonPath,
          packagesDir: sb.packagesDir,
          log: () => {},
          warn: () => {},
        }),
        /malformed JSON|Failed to update/i
      );

      assert.equal(existsSync(join(sb.globalPluginsDir, PLUGIN_ID)), false, 'bridge must be rolled back');
      assert.equal(lstatSync(legacyLink).isSymbolicLink(), true, 'legacy standalone link must remain intact');
    } finally {
      rmSync(sb.root, { recursive: true, force: true });
    }
  });

  it('--uninstall preserves unmanaged real dirs/files without mutating config/RPC and disables plugin sidecar when removing managed bridge', async () => {
    const sb = mkSandbox();
    try {
      const unmanagedPlugin = join(sb.globalPluginsDir, PLUGIN_ID);
      mkdirSync(unmanagedPlugin, { recursive: true });
      writeFileSync(join(unmanagedPlugin, 'user.txt'), 'keep');
      const unmanagedLegacyFile = join(sb.globalSidecarsDir, SIDECAR_ID);
      mkdirSync(sb.globalSidecarsDir, { recursive: true });
      writeFileSync(unmanagedLegacyFile, 'not a symlink', 'utf8');
      writeFileSync(
        sb.configJsonPath,
        JSON.stringify({
          plugins: { [PLUGIN_ID]: { enabled: true } },
          sidecars: { [SIDECAR_ID]: { enabled: true } },
        }),
        'utf8'
      );

      const rpcCalls = [];
      const res = await runContextMonitorSetup({
        repoRoot: REPO_ROOT,
        args: ['--uninstall'],
        globalPluginsDir: sb.globalPluginsDir,
        globalSidecarsDir: sb.globalSidecarsDir,
        configJsonPath: sb.configJsonPath,
        packagesDir: sb.packagesDir,
        rpcFn: async (method, body) => {
          rpcCalls.push({ method, body });
          return { ok: true };
        },
        log: () => {},
        warn: () => {},
      });

      assert.equal(res.pluginPreserved, true);
      assert.equal(res.legacyPreserved, true);
      assert.equal(existsSync(join(unmanagedPlugin, 'user.txt')), true);
      assert.equal(existsSync(unmanagedLegacyFile), true);
      assert.equal(rpcCalls.length, 0, 'must not call RPC for preserved unmanaged dirs/files');
      const cfg = JSON.parse(readFileSync(sb.configJsonPath, 'utf8'));
      assert.equal(cfg.plugins?.[PLUGIN_ID]?.enabled, true);
      assert.equal(cfg.sidecars?.[SIDECAR_ID]?.enabled, true);

      // Forced bridge replacement rolls back cleanly on forced priorState
      const forcedBridge = installContextMonitorPluginBridge(REPO_ROOT, unmanagedPlugin, {
        mode: 'link',
        version: '1.10.0',
        force: true,
      });
      assert.equal(isContextMonitorManagedPluginDir(unmanagedPlugin), true);
      forcedBridge.rollback();
      assert.equal(existsSync(unmanagedPlugin), false, 'forced bridge rollback must remove replaced dir');
    } finally {
      rmSync(sb.root, { recursive: true, force: true });
    }
  });

  it('bridge launch.mjs exits non-zero if target lacks runContextMonitorLauncherMain, and server/constants guard inherited IDs', async () => {
    const sb = mkSandbox();
    try {
      // Unrelated inherited ANTIGRAVITY_SIDECAR_ID (e.g. from Hangar) is rejected
      assert.equal(getActiveMonitorSidecarId({ ANTIGRAVITY_SIDECAR_ID: 'hangar/hangar' }), SIDECAR_ID);
      assert.equal(getActiveMonitorSidecarId({ ANTIGRAVITY_SIDECAR_ID: '../context-monitor' }), SIDECAR_ID);
      assert.equal(getActiveMonitorSidecarId({ ANTIGRAVITY_SIDECAR_ID: PLUGIN_SIDECAR_ID }), PLUGIN_SIDECAR_ID);

      // /logo.svg serves SVG with private Cache-Control header
      const logoRes = await app.pages.get('/logo.svg')?.({});
      assert.equal(logoRes?.status, 200);
      assert.equal(logoRes?.headers?.['Cache-Control'], 'private, max-age=300');

      // StateSync keeps canonical MCP serverInfo.name even under plugin env
      const mockApp = { api() {}, page() {}, config: {} };
      const sync = createMonitorStateSync(mockApp, {
        dataDir: '',
        env: { ...process.env, ANTIGRAVITY_SIDECAR_ID: PLUGIN_SIDECAR_ID },
      });
      assert.equal(sync.sidecarId, SIDECAR_ID);

      // Missing export in bridge target fails fast with exit 1 instead of silent exit 0
      const brokenTarget = join(sb.root, 'broken-target');
      mkdirSync(join(brokenTarget, 'sidecars', 'context-monitor'), { recursive: true });
      writeFileSync(join(brokenTarget, 'plugin.json'), '{"name":"context-monitor","version":"1.0.0"}');
      writeFileSync(join(brokenTarget, 'sidecars', 'context-monitor', 'sidecar.json'), '{"command":"node"}');
      writeFileSync(join(brokenTarget, 'launch.mjs'), 'export const legacyOnly = true;\n', 'utf8');
      const brokenBridge = join(sb.root, 'broken-bridge');
      installContextMonitorPluginBridge(brokenTarget, brokenBridge, { mode: 'link', version: '1.0.0' });
      const runBroken = spawnSync(process.execPath, ['../../launch.mjs'], {
        cwd: join(brokenBridge, 'sidecars', 'context-monitor'),
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(runBroken.status, 1);
      assert.match(runBroken.stderr, /runContextMonitorLauncherMain/);
    } finally {
      rmSync(sb.root, { recursive: true, force: true });
    }
  });
});
