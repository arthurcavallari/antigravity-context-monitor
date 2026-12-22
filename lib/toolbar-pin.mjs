/**
 * @fileoverview Persists Context Monitor `settings.pinToToolbar` and reconciles `sidecar.json` `show_in_toolbar`.
 */

import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { GLOBAL_SIDECARS_DIR } from 'antigravity-sidecar-kit/config';
import {
  PLUGIN_ID,
  SIDECAR_ID,
  isStrictPlatformAbsolutePath,
  resolveAppDataDir,
  resolveMonitorDataDir,
  writeJsonAtomic,
  writeJsonFile,
} from './constants.mjs';

export const SETTINGS_FILENAME = 'settings.json';
const pendingPinSyncTimers = new Map();

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function normKey(p) {
  const normalized = resolve(p).replace(/^([a-z]):/, (_, d) => `${d.toUpperCase()}:`);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function readMonitorSettings({ dataDir, env = process.env } = {}) {
  const dir = dataDir !== undefined ? String(dataDir) : resolveMonitorDataDir(env);
  if (!dir) return { pinToToolbar: true };
  try {
    const parsed = JSON.parse(readFileSync(join(dir, SETTINGS_FILENAME), 'utf8').replace(/^\uFEFF/, ''));
    if (!isPlainObject(parsed)) return { pinToToolbar: true };
    return {
      pinToToolbar: parsed.pinToToolbar === undefined ? true : Boolean(parsed.pinToToolbar),
    };
  } catch {
    return { pinToToolbar: true };
  }
}

export function writeMonitorSettings(patch = {}, { dataDir, env = process.env } = {}) {
  const dir = dataDir !== undefined ? String(dataDir) : resolveMonitorDataDir(env);
  const current = readMonitorSettings({ dataDir: dir, env });
  const next = {
    pinToToolbar: patch?.pinToToolbar !== undefined ? Boolean(patch.pinToToolbar) : current.pinToToolbar,
  };
  if (dir) {
    mkdirSync(dir, { recursive: true });
    writeJsonAtomic(join(dir, SETTINGS_FILENAME), next);
  }
  return next;
}

export function syncMonitorToolbarPin(sidecarJsonPath, enabled) {
  if (!sidecarJsonPath) return false;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(sidecarJsonPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return false;
  }
  if (!isPlainObject(parsed)) return false;
  const uiCfg = isPlainObject(parsed.ui_config)
    ? parsed.ui_config
    : isPlainObject(parsed.uiConfig)
      ? parsed.uiConfig
      : null;
  if (!uiCfg || !Array.isArray(uiCfg.views) || !isPlainObject(uiCfg.views[0])) {
    return false;
  }
  const firstView = uiCfg.views[0];
  const want = Boolean(enabled);
  let dirty = false;
  if (want) {
    if (firstView.show_in_toolbar !== true || 'showInToolbar' in firstView) {
      delete firstView.showInToolbar;
      firstView.show_in_toolbar = true;
      dirty = true;
    }
  } else if ('show_in_toolbar' in firstView || 'showInToolbar' in firstView) {
    delete firstView.show_in_toolbar;
    delete firstView.showInToolbar;
    dirty = true;
  }
  if (!dirty) return false;
  writeJsonFile(sidecarJsonPath, parsed);
  return true;
}

export function resolveMonitorManifestPaths({
  pluginsDir,
  sidecarsDir,
  env = process.env,
  hostHome = homedir(),
} = {}) {
  let effectivePluginsDir = pluginsDir ? resolve(String(pluginsDir)) : '';
  let effectiveSidecarsDir = sidecarsDir ? resolve(String(sidecarsDir)) : '';

  if (!effectivePluginsDir && !effectiveSidecarsDir) {
    const appData = resolveAppDataDir(env);
    if (!appData) return [];
    const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
    const hasValidHostHome = isStrictPlatformAbsolutePath(hostHome);
    const defaultHostAppData = hasValidHostHome ? join(hostHome, '.gemini', 'antigravity') : '';
    const explicitHome =
      [env?.USERPROFILE, env?.HOME].find((v) => isStrictPlatformAbsolutePath(v)) || '';
    const isNonHostHome = Boolean(hasValidHostHome && explicitHome && norm(explicitHome) !== norm(hostHome));
    const isNonHostAppData = Boolean(!defaultHostAppData || norm(appData) !== norm(defaultHostAppData));
    if (isNonHostHome || isNonHostAppData) {
      const hostGeminiDir = hasValidHostHome ? join(hostHome, '.gemini') : '';
      const parentDir = dirname(appData);
      const geminiRoot =
        parentDir.split(/[\\/]/).filter(Boolean).at(-1)?.toLowerCase() === '.gemini' &&
        (isNonHostHome || !hostGeminiDir || norm(parentDir) !== norm(hostGeminiDir))
          ? parentDir
          : appData;
      effectivePluginsDir = join(geminiRoot, 'config', 'plugins');
      effectiveSidecarsDir = join(geminiRoot, 'config', 'sidecars');
    } else {
      effectivePluginsDir = join(dirname(GLOBAL_SIDECARS_DIR), 'plugins');
      effectiveSidecarsDir = GLOBAL_SIDECARS_DIR;
    }
  }

  const candidates = [
    effectivePluginsDir ? join(effectivePluginsDir, PLUGIN_ID, 'sidecars', SIDECAR_ID, 'sidecar.json') : '',
    effectiveSidecarsDir ? join(effectiveSidecarsDir, SIDECAR_ID, 'sidecar.json') : '',
  ].filter(Boolean);

  const seen = new Set();
  const resolved = [];
  for (const candidate of candidates) {
    let real;
    try {
      real = realpathSync(candidate);
    } catch {
      continue;
    }
    const key = normKey(real);
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push(candidate);
  }
  return resolved;
}

export function applyMonitorToolbarPinUpdate(
  enabled,
  {
    dataDir,
    pluginsDir,
    sidecarsDir,
    env = process.env,
    res,
    immediate = false,
    delayMs = 50,
    syncManifests = true,
  } = {}
) {
  const settings = writeMonitorSettings({ pinToToolbar: Boolean(enabled) }, { dataDir, env });
  if (!syncManifests) return { ok: true, settings };

  const applyNow = () => {
    for (const manifestPath of resolveMonitorManifestPaths({ pluginsDir, sidecarsDir, env })) {
      try {
        syncMonitorToolbarPin(manifestPath, settings.pinToToolbar);
      } catch {}
    }
  };

  if (immediate || !(res && typeof res.once === 'function' && !res.writableEnded)) {
    applyNow();
    return { ok: true, settings };
  }

  const timerKey = `${pluginsDir || ''}\0${sidecarsDir || ''}\0${env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR || env?.ANTIGRAVITY_APP_DATA_DIR || ''}`;
  const schedulePatch = () => {
    const existing = pendingPinSyncTimers.get(timerKey);
    if (existing) clearTimeout(existing);
    const tid = setTimeout(() => {
      pendingPinSyncTimers.delete(timerKey);
      applyNow();
    }, delayMs);
    tid.unref?.();
    pendingPinSyncTimers.set(timerKey, tid);
  };
  res.once('finish', schedulePatch);
  return { ok: true, settings };
}
