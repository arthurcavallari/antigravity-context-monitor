#!/usr/bin/env node
/**
 * @fileoverview Validates hub-manifest.json and sidecar.json. Hangar reads hub-manifest.json to install
 * and trigger this sidecar, so a broken or unsafe manifest reaches users on the next release; CI runs
 * this on every push and PR.
 *
 * Usage: node scripts/validate-manifest.mjs [path/to/hub-manifest.json]
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasMachineLocalPath } from 'antigravity-sidecar-kit/scanner';
import { validateSidecarJson } from 'antigravity-sidecar-kit/validator';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i;
// Same shape sanitizeSidecarId() produces, so the id always installs under its own name
const SIDECAR_ID = /^[a-z0-9][a-z0-9_-]*$/;
const TIERS = new Set(['TIER_1_TELEMETRY', 'TIER_2_LOCAL_TOOLING', 'TIER_3_AGENT_CONTROL']);
const RESERVED_IDS = new Set(['hangar', 'sidecar-hub']);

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
export function validateSidecarConfig(sidecar) {
  if (!isObject(sidecar)) return ['sidecar.json must be a JSON object'];
  const errors = [];
  if (!isNonEmptyString(sidecar.command)) errors.push('sidecar.json: command is required');
  const hasWsUris = [
    sidecar.agent_permissions?.workspace_uris,
    sidecar.agentPermissions?.workspaceUris,
    sidecar.agent_permissions?.workspaceUris,
    sidecar.agentPermissions?.workspace_uris,
  ].some((u) => (Array.isArray(u) ? u.length > 0 : Boolean(u)));
  if (hasWsUris) {
    errors.push('sidecar.json: agent_permissions.workspace_uris must be empty ([])');
  }
  const rawSidecar = JSON.stringify(sidecar);
  if (
    hasMachineLocalPath(rawSidecar) ||
    /file:\/\/\//i.test(rawSidecar.replace(/https?:\/\/[^\s"'`<>\\]+/gi, ''))
  ) {
    errors.push('sidecar.json: must not contain machine-local path strings');
  }
  const KNOWN_241_CLI_SKEW_WARN_RE =
    /"(?:ui_config|uiConfig)\.views\[(\d+)\]\.(?:hide_floating_composer|hideFloatingComposer|tab_key_params|tabKeyParams)" is not a recognized SidecarUIView field\.$/;
  const sidecarViews = Array.isArray(sidecar.ui_config?.views)
    ? sidecar.ui_config.views
    : Array.isArray(sidecar.uiConfig?.views)
      ? sidecar.uiConfig.views
      : [];
  const kitCheck = validateSidecarJson(sidecar, { file: 'sidecar.json' });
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

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const manifestPath = resolve(process.argv[2] || join(REPO_ROOT, 'hub-manifest.json'));
  const sidecarPath = join(REPO_ROOT, 'sidecar.json');
  const { version } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  let manifest;
  let sidecar;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  const errors = [
    ...validateManifest(manifest, { packageVersion: version }).map((e) => `hub-manifest.json: ${e}`),
    ...validateSidecarConfig(sidecar),
  ];
  for (const e of errors) console.error(e);
  if (errors.length) process.exit(1);
  const logOut = process.env.npm_config_json === 'true' ? console.error : console.log;
  logOut(`hub-manifest.json and sidecar.json are valid (${manifest.id} ${manifest.version})`);
}
