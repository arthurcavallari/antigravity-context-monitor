#!/usr/bin/env node
/**
 * @fileoverview Offline plugin-aware packaging smoke test for antigravity-context-monitor.
 * Verifies npm pack contents, strict sidecar-kit lint, agy plugin validate --strict (when >= 1.5.27),
 * isolated plugin-first setup.mjs (including legacy standalone migration), and clean uninstall.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJsonSafe, writeJsonNoBom } from 'antigravity-sidecar-kit/config';
import { hasMachineLocalPath } from 'antigravity-sidecar-kit/scanner';
import { removeLinkOrDir } from 'antigravity-sidecar-kit/setup';
import { lintPluginOrSidecar } from 'antigravity-sidecar-kit/validator';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FORBIDDEN_DIRS = ['test', '.github', 'docs', 'dist', '.githooks'];
const REQUIRED_PACKED_FILES = [
  'plugin.json',
  'assets/logo.svg',
  'sidecars/context-monitor/sidecar.json',
  'sidecar.json',
  'hub-manifest.json',
  'launch.mjs',
  'server.mjs',
  'setup.mjs',
];

function resolveNpmRunner(env = process.env) {
  const npmExecPath = String(env?.npm_execpath || '').trim();
  if (npmExecPath && /npm(?:-cli)?\.m?js$/i.test(basename(npmExecPath)) && existsSync(npmExecPath)) {
    return { cmd: process.execPath, prefix: [npmExecPath] };
  }
  const nodeDir = dirname(process.execPath);
  for (const candidate of [
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]) {
    if (existsSync(candidate)) return { cmd: process.execPath, prefix: [candidate] };
  }
  return { cmd: process.platform === 'win32' ? 'npm.cmd' : 'npm', prefix: [] };
}

function runNpm(args, { cwd, env }) {
  const runner = resolveNpmRunner(env);
  const useShell = process.platform === 'win32' && /\.cmd$/i.test(runner.cmd);
  const res = spawnSync(runner.cmd, [...runner.prefix, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
    shell: useShell,
  });
  if (res.error || res.status !== 0) {
    const out = `${res.stderr ?? ''}\n${res.stdout ?? ''}`.trim();
    throw new Error(`npm ${args[0]} failed: ${res.error?.message || out || `exit ${res.status}`}`);
  }
  return res.stdout;
}

function packTo(srcDir, destDir, env) {
  mkdirSync(destDir, { recursive: true });
  const stdout = runNpm(['pack', '--ignore-scripts', '--json', '--pack-destination', destDir], {
    cwd: srcDir,
    env,
  });
  const text = stdout.trim();
  const parsed = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1));
  const filename = parsed[0]?.filename;
  if (!filename) throw new Error(`Missing filename in npm pack --json output: ${text}`);
  const tgz = join(destDir, filename);
  if (!existsSync(tgz)) throw new Error(`Packed tarball missing on disk: ${tgz}`);
  return tgz;
}

function parseSemver(raw = '') {
  const m = String(raw || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function semverGte(a, b) {
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return true;
}

function resolveAgyExe(env = process.env) {
  const pathVal = env?.PATH || env?.Path || '';
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  const sep = process.platform === 'win32' ? ';' : ':';
  for (const rawDir of String(pathVal).split(sep)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, '');
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return '';
}

function tryAgyStrictValidate(dirPath, env) {
  const agyPath = resolveAgyExe(process.env);
  if (!agyPath) return { ran: false, reason: 'agy not found' };
  const isCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(agyPath);
  const quoteCmd = (val) => `"${String(val).replace(/"/g, '""')}"`;
  const spawnAgy = (args, timeout) =>
    isCmd
      ? spawnSync(
          process.env.ComSpec || 'cmd.exe',
          ['/d', '/s', '/c', `"${[agyPath, ...args].map(quoteCmd).join(' ')}"`],
          {
            env,
            encoding: 'utf8',
            timeout,
            windowsHide: true,
            windowsVerbatimArguments: true,
          }
        )
      : spawnSync(agyPath, args, {
          env,
          encoding: 'utf8',
          timeout,
          windowsHide: true,
        });
  const verRun = spawnAgy(['--version'], 15_000);
  if (verRun.error || verRun.status !== 0) return { ran: false, reason: 'agy not runnable' };
  const ver = parseSemver(`${verRun.stdout || ''} ${verRun.stderr || ''}`);
  if (!ver || !semverGte(ver, [1, 5, 27])) {
    return { ran: false, reason: `agy version ${ver ? ver.join('.') : 'unknown'} < 1.5.27` };
  }
  const valRun = spawnAgy(['plugin', 'validate', '--strict', '--json', dirPath], 30_000);
  if (valRun.error || valRun.status !== 0) {
    const out = `${valRun.stderr ?? ''}\n${valRun.stdout ?? ''}`.trim();
    throw new Error(`agy plugin validate --strict failed: ${valRun.error?.message || out}`);
  }
  const parsed = JSON.parse(String(valRun.stdout || '{}'));
  if (parsed?.components?.sidecars !== 1 || (Array.isArray(parsed?.findings) && parsed.findings.length > 0)) {
    throw new Error(`Unexpected agy plugin validate output: ${valRun.stdout}`);
  }
  return { ran: true, version: ver.join('.') };
}

function pathExistsOrLink(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

const work = mkdtempSync(join(tmpdir(), 'cm-pack-smoke-'));
try {
  const pkg = readJsonSafe(join(REPO_ROOT, 'package.json'), null, { strict: true });
  const fakeHome = join(work, 'fake-home');
  mkdirSync(fakeHome, { recursive: true });
  const isolatedEnv = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    APPDATA: join(fakeHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(fakeHome, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(fakeHome, '.config'),
    HANGAR_DATA_DIR: join(fakeHome, '.gemini', 'hangar'),
    SIDECAR_HUB_DATA_DIR: '',
    SIDECAR_REPO_ROOT: '',
    ANTIGRAVITY_APP_DATA_DIR: join(fakeHome, '.gemini', 'antigravity'),
    ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '',
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
    ANTIGRAVITY_LS_ADDRESS: '',
    ANTIGRAVITY_CSRF_TOKEN: '',
  };

  const kitDir = join(REPO_ROOT, 'node_modules', 'antigravity-sidecar-kit');
  const kitTgz = packTo(kitDir, join(work, 'kit-pack'), isolatedEnv);
  const repoTgz = packTo(REPO_ROOT, join(work, 'repo-pack'), isolatedEnv);

  const appDir = join(work, 'app');
  mkdirSync(appDir, { recursive: true });
  writeJsonNoBom(join(appDir, 'package.json'), {
    name: 'cm-pack-smoke-consumer',
    private: true,
    type: 'module',
    overrides: {
      'antigravity-sidecar-kit': `file:../kit-pack/${basename(kitTgz)}`,
    },
  });

  runNpm(['install', '--ignore-scripts', '--no-audit', '--no-fund', `../repo-pack/${basename(repoTgz)}`], {
    cwd: appDir,
    env: isolatedEnv,
  });

  const installedDir = join(appDir, 'node_modules', pkg.name);
  for (const forbidden of FORBIDDEN_DIRS) {
    if (existsSync(join(installedDir, forbidden))) {
      throw new Error(`Published tarball must not contain "${forbidden}/"`);
    }
  }
  for (const reqFile of REQUIRED_PACKED_FILES) {
    if (!existsSync(join(installedDir, reqFile))) {
      throw new Error(`Published tarball is missing required file "${reqFile}"`);
    }
  }
  for (const scRel of ['sidecar.json', 'sidecars/context-monitor/sidecar.json']) {
    const raw = readFileSync(join(installedDir, scRel), 'utf8');
    if (hasMachineLocalPath(raw)) {
      throw new Error(`Packed ${scRel} contains machine-local path strings`);
    }
  }

  const lint = lintPluginOrSidecar(installedDir, { strict: true });
  if (!lint.valid) {
    const details = [...lint.errors, ...lint.warnings.filter((w) => !w.advisory)]
      .map((i) => `[${i.severity}] ${i.ruleId} (${i.file}): ${i.message}`)
      .join('\n  ');
    throw new Error(`Packed package failed strict manifest lint:\n  ${details}`);
  }

  for (const binName of Object.keys(pkg.bin || {})) {
    const shim = join(appDir, 'node_modules', '.bin', process.platform === 'win32' ? `${binName}.cmd` : binName);
    if (!existsSync(shim)) throw new Error(`Missing .bin shim "${binName}" at ${shim}`);
  }

  // Pre-seed a legacy standalone symlink + config.json sidecars entry to verify clean migration
  const fakeLegacyTarget = join(work, 'legacy-target');
  mkdirSync(fakeLegacyTarget, { recursive: true });
  const fakeLegacyLink = join(fakeHome, '.gemini', 'config', 'sidecars', 'context-monitor');
  mkdirSync(dirname(fakeLegacyLink), { recursive: true });
  symlinkSync(fakeLegacyTarget, fakeLegacyLink, process.platform === 'win32' ? 'junction' : 'dir');
  const fakeConfigPath = join(fakeHome, '.gemini', 'config', 'config.json');
  writeJsonNoBom(fakeConfigPath, { sidecars: { 'context-monitor': { enabled: true } } });

  const installRun = spawnSync(process.execPath, ['setup.mjs', '--skip-tests'], {
    cwd: installedDir,
    env: isolatedEnv,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  if (installRun.error || installRun.status !== 0) {
    throw new Error(`setup.mjs failed: ${installRun.stderr || installRun.stdout || installRun.error?.message}`);
  }

  const pluginBridgeDir = join(fakeHome, '.gemini', 'config', 'plugins', 'context-monitor');
  if (!existsSync(pluginBridgeDir) || lstatSync(pluginBridgeDir).isSymbolicLink()) {
    throw new Error(`Expected real-directory plugin bridge at ${pluginBridgeDir}`);
  }
  for (const rel of ['plugin.json', 'assets/logo.svg', 'sidecars/context-monitor/sidecar.json', 'launch.mjs', '.context-monitor-plugin.json']) {
    if (!existsSync(join(pluginBridgeDir, rel))) {
      throw new Error(`Plugin bridge missing ${rel}`);
    }
  }
  if (pathExistsOrLink(fakeLegacyLink)) {
    throw new Error(`setup.mjs did not migrate away legacy standalone link at ${fakeLegacyLink}`);
  }
  const cfgAfterInstall = readJsonSafe(fakeConfigPath, null, { strict: true });
  if (cfgAfterInstall?.plugins?.['context-monitor']?.enabled !== true) {
    throw new Error(`Expected plugins["context-monitor"].enabled === true in ${fakeConfigPath}`);
  }
  if (cfgAfterInstall?.sidecars?.['context-monitor'] !== undefined) {
    throw new Error(`Expected legacy sidecars["context-monitor"] entry to be cleared after migration`);
  }

  const agyRes = tryAgyStrictValidate(pluginBridgeDir, isolatedEnv);

  const uninstallRun = spawnSync(process.execPath, ['setup.mjs', '--uninstall'], {
    cwd: installedDir,
    env: isolatedEnv,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  if (uninstallRun.error || uninstallRun.status !== 0) {
    throw new Error(`setup.mjs --uninstall failed: ${uninstallRun.stderr || uninstallRun.stdout || uninstallRun.error?.message}`);
  }
  if (pathExistsOrLink(pluginBridgeDir)) {
    throw new Error(`setup.mjs --uninstall did not remove plugin bridge at ${pluginBridgeDir}`);
  }
  const cfgAfterUninstall = readJsonSafe(fakeConfigPath, null, { strict: true });
  if (cfgAfterUninstall?.plugins?.['context-monitor'] !== undefined) {
    throw new Error(`setup.mjs --uninstall left plugins["context-monitor"] in ${fakeConfigPath}`);
  }

  console.log(
    `[pack-smoke] Passed (${pkg.name}@${pkg.version}; plugin bridge verified; agy=${agyRes.ran ? agyRes.version : agyRes.reason}).`
  );
} finally {
  removeLinkOrDir(work);
}
