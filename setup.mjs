#!/usr/bin/env node
/**
 * @fileoverview Cross-machine setup and Language Server registration script for
 * Antigravity Context Monitor, backed by antigravity-sidecar-kit/setup.
 */

import { cpSync, existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSidecarSetup } from 'antigravity-sidecar-kit/setup';
import {
  REPO_ROOT,
  SIDECAR_ID,
  isStrictPlatformAbsolutePath,
  resolveAppDataDir,
} from './lib/constants.mjs';

const __filename = realpathSync(fileURLToPath(import.meta.url));
const isMain = (() => {
  try {
    return realpathSync(resolve(process.argv[1])) === __filename;
  } catch {
    return false;
  }
})();

function syncLocalSidecarKit() {
  if (process.env.ANTIGRAVITY_DEV_SYNC_KIT !== '1') return;
  const siblingKitLib = join(REPO_ROOT, '..', 'antigravity-sidecar-kit', 'lib');
  const localKitLib = join(REPO_ROOT, 'node_modules', 'antigravity-sidecar-kit', 'lib');
  if (existsSync(siblingKitLib) && existsSync(join(REPO_ROOT, 'node_modules', 'antigravity-sidecar-kit'))) {
    cpSync(siblingKitLib, localKitLib, { recursive: true });
    console.log(`[${SIDECAR_ID}] Synced sibling antigravity-sidecar-kit/lib -> ${localKitLib}`);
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
    globalSidecarsDir: pathMod.join(geminiRoot, 'config', 'sidecars'),
    configJsonPath: pathMod.join(geminiRoot, 'config', 'config.json'),
    packagesDir: pathMod.join(geminiRoot, 'hangar', 'packages'),
  };
}

export function runContextMonitorSetup(overrides = {}) {
  const env = overrides.env || process.env;
  const setupPaths = resolveContextMonitorSetupPaths(env, overrides);
  return runSidecarSetup({
    sidecarId: SIDECAR_ID,
    displayName: 'Antigravity Context Monitor',
    port: 52320,
    sidecarDir: REPO_ROOT,
    repoRoot: REPO_ROOT,
    entryScript: 'launch.mjs',
    requiredFiles: [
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
    ],
    onBeforeSetup: async () => {
      syncLocalSidecarKit();
    },
    ...setupPaths,
    ...overrides,
  });
}

if (isMain) {
  Promise.resolve()
    .then(() => runContextMonitorSetup())
    .catch((err) => {
      console.error(`[${SIDECAR_ID}] Setup failed: ${err.message}`);
      process.exit(1);
    });
}
