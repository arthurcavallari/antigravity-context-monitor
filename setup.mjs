#!/usr/bin/env node
/**
 * @fileoverview Cross-machine plugin-first setup, real-directory plugin bridge installer,
 * legacy standalone migrator, and uninstaller for Antigravity Context Monitor.
 *
 * Kept strictly in setup.mjs (outside lib/) so Hangar's TIER_1_TELEMETRY capability scanner
 * sees zero child_process imports in runtime files.
 */

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONFIG_JSON_PATH,
  GLOBAL_SIDECARS_DIR,
  HANGAR_PACKAGES_DIR,
  readJsonSafe,
  writeJsonNoBom,
} from 'antigravity-sidecar-kit/config';
import {
  callLsRpc,
  getLsConfig,
  killSidecarProcessByPortOrPid,
} from 'antigravity-sidecar-kit/rpc';
import {
  configureRepoGitHooks,
  createSidecarLink,
  isRealDirectory,
  removeLinkOrDir,
  resolvePermanentLinkSource,
} from 'antigravity-sidecar-kit/setup';
import {
  PLUGIN_ID,
  PLUGIN_MANAGED_RECEIPT,
  PLUGIN_SIDECAR_ID,
  REPO_ROOT,
  SIDECAR_ID,
  isStrictPlatformAbsolutePath,
  resolveAppDataDir,
  resolveMonitorDataDir,
} from './lib/constants.mjs';
import { readMonitorSettings, syncMonitorToolbarPin } from './lib/toolbar-pin.mjs';

const __filename = realpathSync(fileURLToPath(import.meta.url));
const isMain = (() => {
  try {
    return realpathSync(resolve(process.argv[1])) === __filename;
  } catch {
    return false;
  }
})();

export const GLOBAL_PLUGINS_DIR = join(dirname(GLOBAL_SIDECARS_DIR), 'plugins');

export const CONTEXT_MONITOR_REQUIRED_FILES = Object.freeze([
  'plugin.json',
  'assets/logo.svg',
  'sidecars/context-monitor/sidecar.json',
  'sidecar.json',
  'launch.mjs',
  'server.mjs',
  'ui/index.html',
  'ui/theme-boot.js',
  'ui/styles.css',
  'ui/components.css',
  'ui/core.js',
  'ui/app.js',
  'ui/components/context-tab.js',
  'ui/components/cost-tab.js',
  'ui/components/context-drawers.js',
  'ui/components/subagent-drawer.js',
  'ui/components/mcp-budgets-tab.js',
  'ui/components/diagnostics-tab.js',
]);

const BRIDGE_MANAGED_FILES = Object.freeze([
  'plugin.json',
  'README.md',
  join('assets', 'logo.svg'),
  'launch.mjs',
  join('sidecars', 'context-monitor', 'sidecar.json'),
  PLUGIN_MANAGED_RECEIPT,
]);

const BRIDGE_LAUNCH_SOURCE = `// Managed by Antigravity Context Monitor — bridges the real-directory plugin wrapper to the active target.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const bridgeDir = dirname(fileURLToPath(import.meta.url));
const receiptPath = join(bridgeDir, '${PLUGIN_MANAGED_RECEIPT}');
let targetDir = '';
try {
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8').replace(/^\\uFEFF/, ''));
  targetDir = typeof receipt?.targetDir === 'string' ? receipt.targetDir : '';
} catch (err) {
  console.error('[context-monitor] Failed to read plugin bridge receipt:', err?.message || err);
  process.exit(1);
}
const targetLaunch = targetDir ? join(targetDir, 'launch.mjs') : '';
if (!targetLaunch || !existsSync(targetLaunch)) {
  console.error('[context-monitor] Plugin bridge target missing:', targetLaunch || '(unset)', '— run "npx antigravity-context-monitor" or "npm run setup" to repair.');
  process.exit(1);
}
const mod = await import(pathToFileURL(targetLaunch).href);
if (typeof mod?.runContextMonitorLauncherMain === 'function') {
  await mod.runContextMonitorLauncherMain();
} else {
  console.error('[context-monitor] Plugin bridge target does not export runContextMonitorLauncherMain:', targetLaunch);
  process.exit(1);
}
`;

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function pathExistsOrLink(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function tryRealpath(targetPath) {
  if (!targetPath) return '';
  try {
    return typeof realpathSync.native === 'function'
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath);
  } catch {
    return '';
  }
}

function canonicalPath(targetPath) {
  if (!targetPath) return '';
  const resolved = tryRealpath(targetPath) || resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(a, b) {
  if (!a || !b) return false;
  return canonicalPath(a) === canonicalPath(b);
}

function inspectPathKind(targetPath) {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) return 'symlink';
    if (st.isDirectory()) return 'dir';
    return 'file';
  } catch {
    return 'missing';
  }
}

function safeRemoveLinkOrDir(targetPath, warn) {
  try {
    return removeLinkOrDir(targetPath);
  } catch (err) {
    if (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'ENOTEMPTY') {
      warn?.(
        `[${SIDECAR_ID}] Could not remove ${targetPath} (${err.code}: files may still be in use). Close Antigravity or remove it manually.`
      );
      return false;
    }
    throw err;
  }
}

function readConfigStrict(configJsonPath) {
  try {
    const parsed = readJsonSafe(configJsonPath, {}, { strict: true });
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function syncLocalSidecarKit(repoRoot = REPO_ROOT, log = console.log, env = process.env) {
  if (env?.ANTIGRAVITY_DEV_SYNC_KIT !== '1') return;
  const siblingKitLib = join(repoRoot, '..', 'antigravity-sidecar-kit', 'lib');
  const localKitLib = join(repoRoot, 'node_modules', 'antigravity-sidecar-kit', 'lib');
  if (existsSync(siblingKitLib) && existsSync(join(repoRoot, 'node_modules', 'antigravity-sidecar-kit'))) {
    cpSync(siblingKitLib, localKitLib, { recursive: true });
    log(`[${SIDECAR_ID}] Synced sibling antigravity-sidecar-kit/lib -> ${localKitLib}`);
  }
}

export function updateAgyPluginConfig(
  pluginId,
  enabled,
  configJsonPath = CONFIG_JSON_PATH,
  { createIfMissing = false } = {}
) {
  if (!pluginId || !configJsonPath) return false;
  const fileExists = existsSync(configJsonPath);
  if (enabled === null) {
    if (!fileExists) return false;
    const cfg = readConfigStrict(configJsonPath);
    if (!cfg || !isPlainObject(cfg.plugins)) return false;
    if (!Object.prototype.hasOwnProperty.call(cfg.plugins, pluginId)) return false;
    delete cfg.plugins[pluginId];
    writeJsonNoBom(configJsonPath, cfg);
    return true;
  }
  if (typeof enabled !== 'boolean') return false;
  if (!fileExists && !createIfMissing) return false;

  const cfg = fileExists ? readConfigStrict(configJsonPath) : {};
  if (!cfg) return false;
  if (!isPlainObject(cfg.plugins)) {
    cfg.plugins = {};
  }
  const existing = isPlainObject(cfg.plugins[pluginId]) ? cfg.plugins[pluginId] : {};
  cfg.plugins[pluginId] = {
    ...existing,
    enabled: Boolean(enabled),
  };
  writeJsonNoBom(configJsonPath, cfg);
  return true;
}

export function removeAgySidecarEntry(sidecarIds, configJsonPath = CONFIG_JSON_PATH) {
  const ids = Array.isArray(sidecarIds) ? sidecarIds : sidecarIds ? [sidecarIds] : [];
  if (ids.length === 0 || !configJsonPath || !existsSync(configJsonPath)) return false;
  const cfg = readConfigStrict(configJsonPath);
  if (!cfg || !isPlainObject(cfg.sidecars)) return false;
  let changed = false;
  for (const id of ids) {
    if (id && Object.prototype.hasOwnProperty.call(cfg.sidecars, id)) {
      delete cfg.sidecars[id];
      changed = true;
    }
  }
  if (!changed) return false;
  writeJsonNoBom(configJsonPath, cfg);
  return true;
}

export function readContextMonitorManagedReceipt(pluginDir) {
  if (!pluginDir || !isRealDirectory(pluginDir)) return null;
  if (pathExistsOrLink(join(pluginDir, '.git'))) return null;
  const receiptPath = join(pluginDir, PLUGIN_MANAGED_RECEIPT);
  try {
    const st = lstatSync(receiptPath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const parsed = JSON.parse(readFileSync(receiptPath, 'utf8').replace(/^\uFEFF/, ''));
    if (
      !isPlainObject(parsed) ||
      parsed.managedBy !== 'antigravity-context-monitor' ||
      typeof parsed.targetDir !== 'string' ||
      !parsed.targetDir.trim()
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function isContextMonitorManagedPluginDir(pluginDir) {
  return Boolean(readContextMonitorManagedReceipt(pluginDir));
}

function assertPluginBridgeSafe(pluginDir, sourceRealPath, force, { willCopy = false } = {}) {
  const kind = inspectPathKind(pluginDir);
  if (force || kind === 'missing' || kind === 'symlink') return;
  if (kind === 'dir' && isContextMonitorManagedPluginDir(pluginDir)) return;
  if (!willCopy && kind === 'dir' && samePath(pluginDir, sourceRealPath)) return;
  const err = new Error(
    `Refusing to replace ${pluginDir}: it is an unmanaged ${kind === 'dir' ? 'directory' : 'file'}, not a managed Context Monitor bridge. Run setup from inside that directory, move it away, or re-run with --force to replace it.`
  );
  err.code = 'EINPLACECHECKOUT';
  throw err;
}

/**
 * Installs Context Monitor into ~/.gemini/config/plugins/context-monitor as a real directory
 * (not a symlink/junction), because Antigravity's Language Server ignores symlinks inside plugins/.
 * Files are overwritten in place so updates succeed on Windows even while running.
 */
export function installContextMonitorPluginBridge(
  targetSourceDir,
  pluginDir,
  { mode = 'copy', version = '', force = false } = {}
) {
  const resolvedTarget = tryRealpath(resolve(targetSourceDir)) || resolve(targetSourceDir);
  let priorState = { kind: 'missing' };

  if (pathExistsOrLink(pluginDir)) {
    const st = lstatSync(pluginDir);
    if (st.isSymbolicLink()) {
      let priorTarget = '';
      try {
        priorTarget = resolve(dirname(pluginDir), readlinkSync(pluginDir));
      } catch {}
      removeLinkOrDir(pluginDir);
      priorState = { kind: 'symlink', target: priorTarget };
    } else if (st.isDirectory() && isContextMonitorManagedPluginDir(pluginDir)) {
      const snapshot = new Map();
      for (const rel of BRIDGE_MANAGED_FILES) {
        const full = join(pluginDir, rel);
        try {
          if (lstatSync(full).isFile()) {
            snapshot.set(rel, readFileSync(full));
          }
        } catch {}
      }
      priorState = { kind: 'managed', files: snapshot };
    } else if (st.isDirectory() && samePath(pluginDir, resolvedTarget)) {
      return {
        installedPath: pluginDir,
        targetDir: resolvedTarget,
        inPlace: true,
        rollback: () => {},
      };
    } else if (force) {
      removeLinkOrDir(pluginDir);
      priorState = { kind: 'forced' };
    } else {
      const err = new Error(
        `${pluginDir} is an unmanaged ${st.isDirectory() ? 'folder' : 'file'}, not managed by Context Monitor; refusing to replace it. Move or remove it manually, or re-run with --force.`
      );
      err.code = 'EINPLACECHECKOUT';
      throw err;
    }
  }

  const rollback = () => {
    try {
      if (priorState.kind === 'missing' || priorState.kind === 'forced') {
        removeLinkOrDir(pluginDir);
      } else if (priorState.kind === 'symlink') {
        removeLinkOrDir(pluginDir);
        if (priorState.target && existsSync(priorState.target)) {
          createSidecarLink(priorState.target, pluginDir);
        }
      } else if (priorState.kind === 'managed') {
        for (const rel of BRIDGE_MANAGED_FILES) {
          const full = join(pluginDir, rel);
          if (priorState.files.has(rel)) {
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, priorState.files.get(rel));
          } else {
            removeLinkOrDir(full);
          }
        }
      }
    } catch {}
  };

  try {
    mkdirSync(join(pluginDir, 'sidecars', 'context-monitor'), { recursive: true });
    const srcPluginJson = join(resolvedTarget, 'plugin.json');
    if (existsSync(srcPluginJson)) {
      copyFileSync(srcPluginJson, join(pluginDir, 'plugin.json'));
    }
    const srcReadme = join(resolvedTarget, 'README.md');
    if (existsSync(srcReadme)) {
      copyFileSync(srcReadme, join(pluginDir, 'README.md'));
    }
    const srcLogo = join(resolvedTarget, 'assets', 'logo.svg');
    if (existsSync(srcLogo)) {
      mkdirSync(join(pluginDir, 'assets'), { recursive: true });
      copyFileSync(srcLogo, join(pluginDir, 'assets', 'logo.svg'));
    }
    const srcSidecarJson = join(resolvedTarget, 'sidecars', 'context-monitor', 'sidecar.json');
    if (existsSync(srcSidecarJson)) {
      copyFileSync(srcSidecarJson, join(pluginDir, 'sidecars', 'context-monitor', 'sidecar.json'));
    }

    writeFileSync(join(pluginDir, 'launch.mjs'), BRIDGE_LAUNCH_SOURCE, 'utf8');
    const resolvedVersion =
      String(version || '').trim() ||
      readJsonSafe(join(resolvedTarget, 'package.json'), {})?.version ||
      readJsonSafe(srcPluginJson, {})?.version ||
      '';
    writeJsonNoBom(join(pluginDir, PLUGIN_MANAGED_RECEIPT), {
      managedBy: 'antigravity-context-monitor',
      mode,
      version: resolvedVersion,
      targetDir: resolvedTarget,
      installedAt: new Date().toISOString(),
    });
  } catch (err) {
    rollback();
    throw err;
  }

  return {
    installedPath: pluginDir,
    targetDir: resolvedTarget,
    inPlace: false,
    rollback,
  };
}

function removeLegacyLinkIfSafe(linkPath, { resolvedRepoRoot, force = false, log, warn } = {}) {
  const kind = inspectPathKind(linkPath);
  if (kind === 'missing') return false;
  if (kind === 'dir') {
    if (samePath(linkPath, resolvedRepoRoot)) {
      log?.(`[${SIDECAR_ID}] Preserving in-place repository directory at ${linkPath}.`);
      return false;
    }
    if (!force) {
      warn?.(
        `[${SIDECAR_ID}] Not removing legacy directory ${linkPath}: it is a real directory, not a link. Move or delete it manually (or re-run with --force).`
      );
      return false;
    }
  } else if (kind === 'file' && !force) {
    warn?.(
      `[${SIDECAR_ID}] Not removing legacy file ${linkPath}: it is not a link. Move or delete it manually (or re-run with --force).`
    );
    return false;
  }
  const removed = safeRemoveLinkOrDir(linkPath, warn);
  if (removed) {
    log?.(`[${SIDECAR_ID}] Removed legacy link ${linkPath}`);
  }
  return removed;
}

function pruneManagedPackages(packagesDir, resolvedRepoRoot, warn) {
  if (!existsSync(packagesDir)) return;
  for (const entry of readdirSync(packagesDir)) {
    if (!entry.startsWith(`${SIDECAR_ID}@`)) continue;
    const entryPath = join(packagesDir, entry);
    if (samePath(entryPath, resolvedRepoRoot)) continue;
    safeRemoveLinkOrDir(entryPath, warn);
  }
}

export function resolveContextMonitorSetupPaths(
  env = process.env,
  { platform = process.platform, hostHome = homedir() } = {}
) {
  const pathMod = platform === 'win32' ? win32 : posix;
  const appData = resolveAppDataDir(env, { platform });
  if (!appData) {
    throw new Error('Invalid Antigravity profile data directory configuration');
  }
  const norm = (p) => (platform === 'win32' ? pathMod.resolve(p).toLowerCase() : pathMod.resolve(p));
  const hasValidHostHome = isStrictPlatformAbsolutePath(hostHome, platform);
  const defaultHostAppData = hasValidHostHome ? pathMod.join(hostHome, '.gemini', 'antigravity') : '';
  const explicitHome =
    [env?.USERPROFILE, env?.HOME].find((v) => isStrictPlatformAbsolutePath(v, platform)) || '';
  const isNonHostHome = Boolean(
    hasValidHostHome && explicitHome && norm(explicitHome) !== norm(hostHome)
  );
  const isNonHostAppData = Boolean(
    !defaultHostAppData || norm(appData) !== norm(defaultHostAppData)
  );
  if (!isNonHostHome && !isNonHostAppData) {
    return {};
  }
  const hostGeminiDir = hasValidHostHome ? pathMod.join(hostHome, '.gemini') : '';
  const parentDir = pathMod.dirname(appData);
  const geminiRoot =
    pathMod.basename(parentDir).toLowerCase() === '.gemini' &&
    (isNonHostHome || !hostGeminiDir || norm(parentDir) !== norm(hostGeminiDir))
      ? parentDir
      : appData;
  return {
    globalPluginsDir: pathMod.join(geminiRoot, 'config', 'plugins'),
    globalSidecarsDir: pathMod.join(geminiRoot, 'config', 'sidecars'),
    configJsonPath: pathMod.join(geminiRoot, 'config', 'config.json'),
    packagesDir: pathMod.join(geminiRoot, 'hangar', 'packages'),
  };
}

export async function runContextMonitorSetup(overrides = {}) {
  if (Number.parseInt(process.versions.node.split('.')[0], 10) < 20) {
    throw new Error(
      `Node.js >= 20.0.0 is required (current: ${process.version}). Switch Node versions (e.g. "nvm use 22") and try again.`
    );
  }

  const env = overrides.env || process.env;
  const setupPaths = resolveContextMonitorSetupPaths(env, overrides);
  const {
    repoRoot = REPO_ROOT,
    version = '',
    requiredFiles = CONTEXT_MONITOR_REQUIRED_FILES,
    args = process.argv.slice(2),
    globalPluginsDir = setupPaths.globalPluginsDir || GLOBAL_PLUGINS_DIR,
    globalSidecarsDir = setupPaths.globalSidecarsDir || GLOBAL_SIDECARS_DIR,
    configJsonPath = setupPaths.configJsonPath || CONFIG_JSON_PATH,
    packagesDir = setupPaths.packagesDir || HANGAR_PACKAGES_DIR,
    rpcFn = null,
    execFn = execFileSync,
    killProcessFn = killSidecarProcessByPortOrPid,
    log = console.log,
    warn = console.warn,
  } = overrides;

  const argList = Array.isArray(args) ? args : [];
  const cliArgs = new Set(argList);
  const isUninstall = cliArgs.has('--uninstall');
  const force = cliArgs.has('--force');
  let useCopy = Boolean(overrides.copy);
  for (const arg of argList) {
    if (arg === '--copy') useCopy = true;
    else if (arg === '--link') useCopy = false;
  }

  const resolvedRepoRoot = tryRealpath(resolve(repoRoot)) || resolve(repoRoot);
  const pluginDirPath = join(globalPluginsDir, PLUGIN_ID);
  const legacyStandalonePath = join(globalSidecarsDir, SIDECAR_ID);
  const isSandboxed =
    !samePath(globalPluginsDir, GLOBAL_PLUGINS_DIR) ||
    !samePath(globalSidecarsDir, GLOBAL_SIDECARS_DIR) ||
    !samePath(configJsonPath, CONFIG_JSON_PATH);
  const hasExplicitRpc = typeof rpcFn === 'function';
  const defaultLsCfg = !hasExplicitRpc && !isSandboxed
    ? getLsConfig({ sidecarId: PLUGIN_SIDECAR_ID, env })
    : { lsAddress: '', csrfToken: '' };
  const canTryRpc = hasExplicitRpc || Boolean(defaultLsCfg.lsAddress && defaultLsCfg.csrfToken);

  const invokeRpc = async (method, body, targetSidecarId = PLUGIN_SIDECAR_ID) => {
    if (hasExplicitRpc) {
      return rpcFn(method, body, { sidecarId: targetSidecarId });
    }
    return callLsRpc(method, body, { sidecarId: targetSidecarId, env });
  };

  log(`[${SIDECAR_ID}] Repository root: ${resolvedRepoRoot}`);

  if (isUninstall) {
    const pluginKind = inspectPathKind(pluginDirPath);
    const pluginIsInPlace = pluginKind === 'dir' && samePath(pluginDirPath, resolvedRepoRoot);
    const pluginIsManaged = pluginKind === 'dir' && isContextMonitorManagedPluginDir(pluginDirPath);
    const pluginPreserved =
      pluginIsInPlace ||
      (((pluginKind === 'dir' && !pluginIsManaged) || pluginKind === 'file') && !force);

    const legacyKind = inspectPathKind(legacyStandalonePath);
    const legacyIsInPlace = legacyKind === 'dir' && samePath(legacyStandalonePath, resolvedRepoRoot);
    const legacyPreserved =
      legacyIsInPlace || ((legacyKind === 'dir' || legacyKind === 'file') && !force);

    if (pluginPreserved) {
      if (pluginIsInPlace) {
        log(`[${SIDECAR_ID}] Preserving in-place repository directory at ${pluginDirPath}.`);
      } else {
        warn(
          `[${SIDECAR_ID}] Not removing ${pluginDirPath}: it is an unmanaged ${pluginKind === 'dir' ? 'directory' : 'file'}, not a managed Context Monitor plugin bridge (re-run with --force to delete it).`
        );
      }
    } else {
      if (canTryRpc) {
        await invokeRpc(
          'JetboxWriteState',
          { userConfig: { plugins: { [PLUGIN_ID]: { enabled: false } } } },
          PLUGIN_SIDECAR_ID
        ).catch(() => {});
        await invokeRpc(
          'ManageSidecar',
          { action: 'SIDECAR_ACTION_DISABLE', sidecarId: PLUGIN_SIDECAR_ID },
          PLUGIN_SIDECAR_ID
        ).catch(() => {});
      }
      if (!isSandboxed || killProcessFn !== killSidecarProcessByPortOrPid) {
        try {
          killProcessFn(PLUGIN_SIDECAR_ID, { execFn, env });
        } catch {}
      }
      updateAgyPluginConfig(PLUGIN_ID, null, configJsonPath);
      if (pluginKind !== 'missing') {
        safeRemoveLinkOrDir(pluginDirPath, warn);
      }
    }

    if (legacyPreserved) {
      if (legacyIsInPlace) {
        log(`[${SIDECAR_ID}] Preserving in-place repository directory at ${legacyStandalonePath}.`);
      } else {
        warn(
          `[${SIDECAR_ID}] Not removing legacy ${legacyKind === 'dir' ? 'directory' : 'file'} ${legacyStandalonePath}: it is not a link. Move or delete it manually (or re-run with --force).`
        );
      }
    } else {
      if (legacyKind !== 'missing' && canTryRpc) {
        await invokeRpc(
          'ManageSidecar',
          { action: 'SIDECAR_ACTION_DISABLE', sidecarId: SIDECAR_ID },
          SIDECAR_ID
        ).catch(() => {});
      }
      const removedLegacy = removeLegacyLinkIfSafe(legacyStandalonePath, {
        resolvedRepoRoot,
        force,
        log,
        warn,
      });
      if (legacyKind === 'missing' || removedLegacy) {
        removeAgySidecarEntry(SIDECAR_ID, configJsonPath);
      }
    }
    pruneManagedPackages(packagesDir, resolvedRepoRoot, warn);

    log(`[${SIDECAR_ID}] Uninstalled cleanly.`);
    return {
      uninstalled: true,
      pluginId: PLUGIN_ID,
      sidecarId: PLUGIN_SIDECAR_ID,
      pluginPreserved,
      legacyPreserved,
    };
  }

  for (const rel of requiredFiles) {
    const full = isAbsolute(rel) ? rel : join(resolvedRepoRoot, rel);
    if (!existsSync(full)) {
      throw new Error(`Missing required file: ${full}`);
    }
  }

  const willCopy = useCopy || /[\\/]_npx[\\/]|[\\/]node_modules[\\/]/i.test(resolvedRepoRoot);
  assertPluginBridgeSafe(pluginDirPath, resolvedRepoRoot, force, { willCopy });
  syncLocalSidecarKit(resolvedRepoRoot, log, env);

  const pkgVersion =
    String(version || '').trim() ||
    readJsonSafe(join(resolvedRepoRoot, 'package.json'), {})?.version ||
    '';
  const targetSourceDir = resolvePermanentLinkSource(resolvedRepoRoot, {
    sidecarId: SIDECAR_ID,
    version: pkgVersion,
    packagesDir,
    copy: useCopy,
  });
  const installMode = !samePath(targetSourceDir, resolvedRepoRoot) ? 'copy' : 'link';
  if (installMode === 'link' && !isSandboxed) {
    configureRepoGitHooks(resolvedRepoRoot, { execFn });
  }

  const bridge = installContextMonitorPluginBridge(targetSourceDir, pluginDirPath, {
    mode: installMode,
    version: pkgVersion,
    force,
  });
  const effectiveDataDir = overrides.dataDir !== undefined
    ? overrides.dataDir
    : (Object.keys(setupPaths).length > 0 || !isSandboxed ? resolveMonitorDataDir(env) : '');
  const persistedSettings = readMonitorSettings({ dataDir: effectiveDataDir, env });
  syncMonitorToolbarPin(
    join(pluginDirPath, 'sidecars', SIDECAR_ID, 'sidecar.json'),
    persistedSettings.pinToToolbar !== false
  );
  log(`[${SIDECAR_ID}] Installed plugin bridge ${pluginDirPath} -> ${targetSourceDir}`);

  try {
    const updated = updateAgyPluginConfig(PLUGIN_ID, true, configJsonPath, { createIfMissing: true });
    if (!updated) {
      throw new Error(
        `Failed to update Antigravity plugin config at ${configJsonPath} (file may contain malformed JSON)`
      );
    }
  } catch (err) {
    bridge.rollback();
    throw err;
  }

  let rpcRes = {
    notified: false,
    reason: `installed & enabled in config.json — restart Antigravity or enable ${PLUGIN_ID} in Plugins`,
  };
  if (canTryRpc) {
    await invokeRpc(
      'JetboxWriteState',
      { userConfig: { plugins: { [PLUGIN_ID]: { enabled: true } } } },
      PLUGIN_SIDECAR_ID
    ).catch(() => {});
    try {
      const body = await invokeRpc(
        'ManageSidecar',
        { action: 'SIDECAR_ACTION_RESTART', sidecarId: PLUGIN_SIDECAR_ID },
        PLUGIN_SIDECAR_ID
      );
      rpcRes = { notified: true, body: body ?? {} };
    } catch (err) {
      rpcRes = { notified: false, reason: err?.message || String(err) };
    }
  }
  if (!rpcRes.notified && (!isSandboxed || killProcessFn !== killSidecarProcessByPortOrPid)) {
    const killed = killProcessFn(PLUGIN_SIDECAR_ID, { execFn, env });
    if (killed?.restarted) {
      rpcRes = { notified: true, viaProcessRestart: killed.method };
    }
  }

  const legacyKind = inspectPathKind(legacyStandalonePath);
  const standaloneExists = legacyKind !== 'missing';
  const standalonePreserved =
    standaloneExists &&
    ((legacyKind === 'dir' && (samePath(legacyStandalonePath, resolvedRepoRoot) || !force)) ||
      (legacyKind === 'file' && !force));
  if (standaloneExists && !standalonePreserved && canTryRpc) {
    await invokeRpc(
      'ManageSidecar',
      { action: 'SIDECAR_ACTION_DISABLE', sidecarId: SIDECAR_ID },
      SIDECAR_ID
    ).catch(() => {});
  }
  const migratedStandalone = removeLegacyLinkIfSafe(legacyStandalonePath, {
    resolvedRepoRoot,
    force,
    log,
    warn,
  });
  if (!standaloneExists || migratedStandalone) {
    removeAgySidecarEntry(SIDECAR_ID, configJsonPath);
  }

  log(
    rpcRes.notified
      ? `[${SIDECAR_ID}] Enabled and restarted (${rpcRes.viaProcessRestart || 'Language Server RPC'}).`
      : `[${SIDECAR_ID}] Setup complete (${rpcRes.reason || 'ready'}).`
  );

  return {
    uninstalled: false,
    pluginId: PLUGIN_ID,
    sidecarId: PLUGIN_SIDECAR_ID,
    linkedTo: targetSourceDir,
    installMode,
    migratedStandalone,
    rpcRes,
  };
}

if (isMain) {
  Promise.resolve()
    .then(() => runContextMonitorSetup())
    .catch((err) => {
      console.error(`[${SIDECAR_ID}] Setup failed: ${err.message}`);
      process.exit(1);
    });
}
