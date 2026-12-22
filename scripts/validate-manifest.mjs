#!/usr/bin/env node
/**
 * @fileoverview Validates hub-manifest.json, plugin.json, assets/logo.svg, root sidecar.json,
 * and plugin-bundled sidecars/context-monitor/sidecar.json. CI and prepack run this on every
 * push, PR, and npm publish.
 *
 * Usage: node scripts/validate-manifest.mjs [path/to/hub-manifest.json]
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasMachineLocalPath } from 'antigravity-sidecar-kit/scanner';
import { validateSidecarJson } from 'antigravity-sidecar-kit/validator';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i;
// Same shape sanitizeSidecarId() produces, so the id always installs under its own name
const SIDECAR_ID = /^[a-z0-9][a-z0-9_-]*$/;
const PLUGIN_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TIERS = new Set(['TIER_1_TELEMETRY', 'TIER_2_LOCAL_TOOLING', 'TIER_3_AGENT_CONTROL']);
const RESERVED_IDS = new Set(['hangar', 'sidecar-hub']);
const ALLOWED_PLUGIN_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'description',
  'version',
  'author',
  'license',
  'homepage',
  'repository',
  'keywords',
  'logo',
  'disabled',
  'suggestedPrompts',
]);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

function isHttpsUrl(value) {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/** Returns a list of human-readable problems; empty means the manifest is valid. */
export function validateManifest(manifest, { packageVersion } = {}) {
  const errors = [];
  if (!isObject(manifest)) return ['hub-manifest.json must be a JSON object'];

  if (!SIDECAR_ID.test(String(manifest.id || ''))) errors.push(`id must match ${SIDECAR_ID}`);
  if (RESERVED_IDS.has(manifest.id)) errors.push('id is reserved');
  if (!isNonEmptyString(manifest.name)) errors.push('name is required');
  if (!SEMVER.test(String(manifest.version || ''))) errors.push('version must be semver');
  if (packageVersion && manifest.version !== packageVersion) {
    errors.push(`version (${manifest.version}) must match package.json version (${packageVersion})`);
  }
  if (!TIERS.has(manifest.capabilityTier)) errors.push(`capabilityTier must be one of ${[...TIERS].join(', ')}`);
  if (manifest.funding !== undefined && !isHttpsUrl(manifest.funding)) {
    errors.push('funding must be an https URL');
  }

  const files = manifest.workspaceTriggers?.files;
  if (files !== undefined) {
    // Trigger files are joined onto the user's workspace path, so they must stay relative and inside it
    const bad = Array.isArray(files)
      ? files.filter((f) => !isNonEmptyString(f) || f.trim() === '*' || /^[\\/]|^[a-z]:/i.test(f) || f.split(/[\\/]/).includes('..'))
      : [files];
    if (bad.length) errors.push(`workspaceTriggers.files must be relative paths inside the workspace: ${JSON.stringify(bad)}`);
  }

  if (manifest.release !== undefined) {
    if (!isObject(manifest.release)) {
      errors.push('release must be an object');
    } else {
      for (const key of ['gitRepo', 'tarballUrl']) {
        const url = manifest.release[key];
        if (url !== undefined && !isHttpsUrl(url)) errors.push(`release.${key} must be an https URL`);
      }
    }
  }
  return errors;
}

/** Returns a list of problems with sidecar.json, which the Language Server launches from. */
export function validateSidecarConfig(sidecar, { file = 'sidecar.json' } = {}) {
  if (!isObject(sidecar)) return [`${file} must be a JSON object`];
  const errors = [];
  if (!isNonEmptyString(sidecar.command)) errors.push(`${file}: command is required`);
  const hasWsUris = [
    sidecar.agent_permissions?.workspace_uris,
    sidecar.agentPermissions?.workspaceUris,
    sidecar.agent_permissions?.workspaceUris,
    sidecar.agentPermissions?.workspace_uris,
  ].some((u) => (Array.isArray(u) ? u.length > 0 : Boolean(u)));
  if (hasWsUris) {
    errors.push(`${file}: agent_permissions.workspace_uris must be empty ([])`);
  }
  const rawSidecar = JSON.stringify(sidecar);
  if (
    hasMachineLocalPath(rawSidecar) ||
    /file:\/\/\//i.test(rawSidecar.replace(/https?:\/\/[^\s"'`<>\\]+/gi, ''))
  ) {
    errors.push(`${file}: must not contain machine-local path strings`);
  }
  const KNOWN_241_CLI_SKEW_WARN_RE =
    /"(?:ui_config|uiConfig)\.views\[(\d+)\]\.(?:hide_floating_composer|hideFloatingComposer|tab_key_params|tabKeyParams)" is not a recognized SidecarUIView field\.$/;
  const sidecarViews = Array.isArray(sidecar.ui_config?.views)
    ? sidecar.ui_config.views
    : Array.isArray(sidecar.uiConfig?.views)
      ? sidecar.uiConfig.views
      : [];
  const kitCheck = validateSidecarJson(sidecar, { file });
  for (const err of kitCheck.errors || []) {
    if (err?.message && !errors.includes(err.message)) errors.push(err.message);
  }
  for (const warn of kitCheck.warnings || []) {
    const skewMatch =
      warn?.ruleId === 'SIDECAR-DRIFT-04'
        ? String(warn.message || '').match(KNOWN_241_CLI_SKEW_WARN_RE)
        : null;
    const isKnown241Skew = Boolean(
      skewMatch && sidecarViews[Number(skewMatch[1])]?.entrypoint === 'SIDECAR_UI_ENTRYPOINT_AUX_PANE'
    );
    if (warn?.advisory !== true && !isKnown241Skew && warn?.message && !errors.includes(warn.message)) {
      errors.push(warn.message);
    }
  }
  return errors;
}

/** Validates plugin.json schema, version parity, and contained logo file existence. */
export function validatePluginManifest(plugin, { packageVersion, repoRoot = REPO_ROOT } = {}) {
  const errors = [];
  if (!isObject(plugin)) return ['plugin.json must be a JSON object'];

  if (!PLUGIN_NAME.test(String(plugin.name || ''))) {
    errors.push(`plugin.json: name must match ${PLUGIN_NAME}`);
  }
  if (!isNonEmptyString(plugin.displayName)) {
    errors.push('plugin.json: displayName is required');
  }
  if (!SEMVER.test(String(plugin.version || ''))) {
    errors.push('plugin.json: version must be semver');
  }
  if (packageVersion && plugin.version !== packageVersion) {
    errors.push(`plugin.json: version (${plugin.version}) must match package.json version (${packageVersion})`);
  }
  if (!isNonEmptyString(plugin.logo)) {
    errors.push('plugin.json: logo is required');
  } else if (repoRoot) {
    const rawLogo = plugin.logo.trim();
    if (/^[\\/]|^[a-z]:/i.test(rawLogo) || rawLogo.split(/[\\/]/).includes('..')) {
      errors.push(`plugin.json: logo "${rawLogo}" must be a relative path inside the repository`);
    } else {
      const rootReal = realpathSync(resolve(repoRoot));
      const logoPath = resolve(rootReal, rawLogo);
      const rel = relative(rootReal, logoPath);
      if (!rel || rel.startsWith('..') || isAbsolute(rel) || !existsSync(logoPath)) {
        errors.push(`plugin.json: logo file not found inside repository (${rawLogo})`);
      } else {
        const st = lstatSync(logoPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
          errors.push(`plugin.json: logo must be a non-empty regular file (${rawLogo})`);
        } else {
          const logoReal = realpathSync(logoPath);
          const relReal = relative(rootReal, logoReal);
          if (!relReal || relReal.startsWith('..') || isAbsolute(relReal)) {
            errors.push(`plugin.json: logo resolves outside the repository (${rawLogo})`);
          }
        }
      }
    }
  }
  for (const key of Object.keys(plugin)) {
    if (!ALLOWED_PLUGIN_KEYS.has(key)) {
      errors.push(`plugin.json: unrecognized top-level key "${key}"`);
    }
  }
  return errors;
}

/** Verifies root sidecar.json and sidecars/context-monitor/sidecar.json share identical view contract. */
export function validateDualSidecarParity(rootSidecar, pluginSidecar) {
  const errors = [];
  if (!isObject(rootSidecar) || !isObject(pluginSidecar)) {
    return ['Both root sidecar.json and sidecars/context-monitor/sidecar.json must be JSON objects'];
  }
  if (!Array.isArray(pluginSidecar.args) || !pluginSidecar.args.includes('../../launch.mjs')) {
    errors.push('sidecars/context-monitor/sidecar.json: args must invoke "../../launch.mjs"');
  }
  const rootView = rootSidecar.ui_config?.views?.[0] || {};
  const pluginView = pluginSidecar.ui_config?.views?.[0] || {};
  for (const field of ['entrypoint', 'path', 'title', 'show_in_toolbar', 'hide_floating_composer']) {
    if (rootView[field] !== pluginView[field]) {
      errors.push(
        `sidecars/context-monitor/sidecar.json: ui_config.views[0].${field} (${JSON.stringify(pluginView[field])}) must match root sidecar.json (${JSON.stringify(rootView[field])})`
      );
    }
  }
  return errors;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const manifestPath = resolve(process.argv[2] || join(REPO_ROOT, 'hub-manifest.json'));
  const sidecarPath = join(REPO_ROOT, 'sidecar.json');
  const pluginPath = join(REPO_ROOT, 'plugin.json');
  const pluginSidecarPath = join(REPO_ROOT, 'sidecars', 'context-monitor', 'sidecar.json');
  const { version } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  let manifest;
  let sidecar;
  let plugin;
  let pluginSidecar;
  const bomErrors = [];
  try {
    const rawManifest = readFileSync(manifestPath, 'utf8');
    const rawSidecar = readFileSync(sidecarPath, 'utf8');
    const rawPlugin = readFileSync(pluginPath, 'utf8');
    const rawPluginSidecar = readFileSync(pluginSidecarPath, 'utf8');
    for (const [label, raw] of [
      ['hub-manifest.json', rawManifest],
      ['sidecar.json', rawSidecar],
      ['plugin.json', rawPlugin],
      ['sidecars/context-monitor/sidecar.json', rawPluginSidecar],
    ]) {
      if (raw.startsWith('\uFEFF')) bomErrors.push(`${label}: must not start with a UTF-8 BOM`);
    }
    manifest = JSON.parse(rawManifest.replace(/^\uFEFF/, ''));
    sidecar = JSON.parse(rawSidecar.replace(/^\uFEFF/, ''));
    plugin = JSON.parse(rawPlugin.replace(/^\uFEFF/, ''));
    pluginSidecar = JSON.parse(rawPluginSidecar.replace(/^\uFEFF/, ''));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  const errors = [
    ...bomErrors,
    ...validateManifest(manifest, { packageVersion: version }).map((e) => `hub-manifest.json: ${e}`),
    ...validatePluginManifest(plugin, { packageVersion: version, repoRoot: REPO_ROOT }),
    ...validateSidecarConfig(sidecar, { file: 'sidecar.json' }),
    ...validateSidecarConfig(pluginSidecar, { file: 'sidecars/context-monitor/sidecar.json' }),
    ...validateDualSidecarParity(sidecar, pluginSidecar),
  ];
  for (const e of errors) console.error(e);
  if (errors.length) process.exit(1);
  const logOut = process.env.npm_config_json === 'true' ? console.error : console.log;
  logOut(`hub-manifest.json, plugin.json, and dual sidecar manifests are valid (${manifest.id} ${manifest.version})`);
}
