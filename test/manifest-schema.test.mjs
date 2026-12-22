import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateDualSidecarParity,
  validateManifest,
  validatePluginManifest,
  validateSidecarConfig,
} from '../scripts/validate-manifest.mjs';

const GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
];

function stripGitEnv(baseEnv = process.env) {
  const next = { ...baseEnv };
  for (const k of GIT_ENV_KEYS) delete next[k];
  return next;
}

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
const readCommitted = (file, { cwd = REPO_ROOT, env = process.env } = {}) => {
  if (env.CI) return JSON.parse(readFileSync(join(cwd, file), 'utf8'));
  const execEnv = stripGitEnv(process.env);
  let raw;
  try {
    const staged = execFileSync(
      'git',
      ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '--', file],
      { cwd, env: execEnv, encoding: 'utf8' }
    ).trim();
    const ref = staged ? `:${file}` : `HEAD:${file}`;
    raw = execFileSync('git', ['show', ref], { cwd, env: execEnv, encoding: 'utf8' });
  } catch {
    return JSON.parse(readFileSync(join(cwd, file), 'utf8'));
  }
  return JSON.parse(raw);
};

describe('hub-manifest.json validation', () => {
  it('accepts the shipped hub-manifest.json, whose version matches package.json', () => {
    const shipped = read('hub-manifest.json');
    assert.deepEqual(validateManifest(shipped, { packageVersion: read('package.json').version }), []);
    assert.equal(shipped.workspaceTriggers, undefined);
  });

  it('accepts the shipped sidecar.json with empty workspace_uris and zero machine-local paths', () => {
    const committedSidecar = readCommitted('sidecar.json');
    assert.deepEqual(validateSidecarConfig(committedSidecar), []);
    assert.deepEqual(committedSidecar.agent_permissions?.workspace_uris ?? [], []);
    assert.equal(committedSidecar.ui_config?.views?.[0]?.show_in_toolbar, true);
    assert.equal(committedSidecar.ui_config?.views?.[0]?.hide_floating_composer, true);
    const workingSidecar = read('sidecar.json');
    const normalizedWorking = {
      ...workingSidecar,
      ...(workingSidecar.agent_permissions
        ? { agent_permissions: { ...workingSidecar.agent_permissions, workspace_uris: [] } }
        : {}),
    };
    assert.deepEqual(validateSidecarConfig(normalizedWorking), []);
    assert.equal(typeof workingSidecar.command, 'string');
    assert.ok(workingSidecar.command.trim().length > 0);
  });

  it('rejects manifests that would break or endanger installs', () => {
    const base = read('hub-manifest.json');
    const errorsFor = (overrides, opts = {}) => validateManifest({ ...base, ...overrides }, opts).join('\n');

    assert.match(errorsFor({ id: '../evil' }), /id must match/);
    assert.match(errorsFor({ id: 'sidecar-hub' }), /reserved/);
    assert.match(errorsFor({ capabilityTier: 'TIER_0' }), /capabilityTier must be one of/);
    assert.match(errorsFor({ version: 'latest' }), /version must be semver/);
    assert.match(errorsFor({ release: { gitRepo: 'http://github.com/a/b' } }), /gitRepo must be an https URL/);
    assert.match(errorsFor({ release: { tarballUrl: 'ftp://x.test/a.tgz' } }), /tarballUrl must be an https URL/);
    assert.match(errorsFor({ workspaceTriggers: { files: ['../../.ssh/id_rsa'] } }), /relative paths inside the workspace/);
    assert.match(errorsFor({ workspaceTriggers: { files: ['..\\..\\evil'] } }), /relative paths inside the workspace/);
    assert.match(errorsFor({ workspaceTriggers: { files: ['*'] } }), /relative paths inside the workspace/);
    assert.match(errorsFor({ workspaceTriggers: { files: ['C:/Windows/win.ini'] } }), /relative paths inside the workspace/);
    assert.match(errorsFor({ workspaceTriggers: { files: ['/etc/passwd'] } }), /relative paths inside the workspace/);
    assert.match(errorsFor({}, { packageVersion: '9.9.9' }), /must match package\.json version/);
    assert.match(validateSidecarConfig({ args: ['server.mjs'] }).join('\n'), /command is required/);
    assert.match(
      validateSidecarConfig({ command: 'node', agent_permissions: { workspace_uris: ['file:///opt/repo'] } }).join('\n'),
      /workspace_uris must be empty/
    );
    assert.match(
      validateSidecarConfig({ command: 'node', agentPermissions: { workspaceUris: ['workspace-a'] } }).join('\n'),
      /workspace_uris must be empty/
    );
    assert.match(
      validateSidecarConfig({
        command: 'node',
        agent_permissions: { workspace_uris: [] },
        agentPermissions: { workspaceUris: ['workspace-a'] },
      }).join('\n'),
      /workspace_uris must be empty/
    );
    assert.deepEqual(
      validateSidecarConfig({
        command: 'node',
        description: 'Built for Power Users — docs at https://github.com/Users/example/repo',
        agent_permissions: { workspace_uris: [] },
      }),
      []
    );
    for (const leakedPath of [
      '/home/dev/project',
      '/Users/dev/project',
      'C:\\Users\\dev\\project',
      'D:/workspace/project',
      'file:///Users/dev/project',
      'file:///opt/repo',
    ]) {
      assert.match(
        validateSidecarConfig({ command: 'node', args: [leakedPath] }).join('\n'),
        /must not contain machine-local path strings/,
        `Expected machine-local path rejection for ${leakedPath}`
      );
    }
  });

  it('accepts shipped plugin.json, assets/logo.svg, and sidecars/context-monitor/sidecar.json parity', () => {
    const pkg = read('package.json');
    const plugin = read('plugin.json');
    const rootSidecar = readCommitted('sidecar.json');
    const pluginSidecar = readCommitted('sidecars/context-monitor/sidecar.json');

    assert.equal(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf8').startsWith('\uFEFF'), false);
    assert.equal(
      readFileSync(join(REPO_ROOT, 'sidecars', 'context-monitor', 'sidecar.json'), 'utf8').startsWith('\uFEFF'),
      false
    );
    assert.deepEqual(validatePluginManifest(plugin, { packageVersion: pkg.version, repoRoot: REPO_ROOT }), []);
    assert.equal(plugin.name, 'context-monitor');
    assert.equal(plugin.logo, 'assets/logo.svg');
    const logoSvg = readFileSync(join(REPO_ROOT, 'assets', 'logo.svg'), 'utf8');
    assert.match(logoSvg, /viewBox="0 0 96 96"/);
    assert.doesNotMatch(logoSvg, /feGaussianBlur/i);

    assert.deepEqual(
      validateSidecarConfig(pluginSidecar, { file: 'sidecars/context-monitor/sidecar.json' }),
      []
    );
    assert.deepEqual(validateDualSidecarParity(rootSidecar, pluginSidecar), []);

    // Negative plugin & parity assertions
    assert.match(
      validatePluginManifest({ ...plugin, name: 'Bad_Name' }, { repoRoot: REPO_ROOT }).join('\n'),
      /name must match/
    );
    assert.match(
      validatePluginManifest({ ...plugin, version: '9.9.9' }, { packageVersion: pkg.version, repoRoot: REPO_ROOT }).join('\n'),
      /must match package\.json version/
    );
    assert.match(
      validatePluginManifest({ ...plugin, logo: '../escape.svg' }, { repoRoot: REPO_ROOT }).join('\n'),
      /relative path inside the repository/
    );
    assert.match(
      validatePluginManifest({ ...plugin, logo: 'assets/missing.svg' }, { repoRoot: REPO_ROOT }).join('\n'),
      /logo file not found/
    );
    assert.match(
      validatePluginManifest({ ...plugin, extraBogus: true }, { repoRoot: REPO_ROOT }).join('\n'),
      /unrecognized top-level key/
    );
    assert.match(
      validateDualSidecarParity(rootSidecar, { ...pluginSidecar, args: ['launch.mjs'] }).join('\n'),
      /\.\.\/\.\.\/launch\.mjs/
    );
    assert.match(
      validateDualSidecarParity(rootSidecar, {
        ...pluginSidecar,
        ui_config: { views: [{ ...pluginSidecar.ui_config.views[0], show_in_toolbar: false }] },
      }).join('\n'),
      /show_in_toolbar/
    );
  });

  it('keeps package.json, hub-manifest.json, plugin.json, package-lock.json, and installed sidecar-kit ^1.14.0 with zero file: paths [CM-14]', () => {
    const pkgRaw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const lockRaw = readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8');
    assert.doesNotMatch(pkgRaw, /"file:/i);
    assert.doesNotMatch(lockRaw, /"file:/i);

    const pkg = JSON.parse(pkgRaw);
    const hub = read('hub-manifest.json');
    const plugin = read('plugin.json');
    const lock = JSON.parse(lockRaw);
    const installedKit = read('node_modules/antigravity-sidecar-kit/package.json');
    const semverAtLeast114 = /^1\.(?:1[4-9]|[2-9]\d)\./;

    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.equal(hub.version, pkg.version);
    assert.equal(plugin.version, pkg.version);
    assert.equal(lock.version, pkg.version);
    assert.equal(lock.lockfileVersion, 3);
    assert.equal(pkg.dependencies['antigravity-sidecar-kit'], '^1.14.0');
    assert.equal(lock.packages?.['']?.version, pkg.version);
    assert.equal(lock.packages?.['']?.dependencies?.['antigravity-sidecar-kit'], '^1.14.0');
    assert.match(lock.packages?.['node_modules/antigravity-sidecar-kit']?.version || '', semverAtLeast114);
    assert.match(installedKit.version || '', semverAtLeast114);
    assert.equal(pkg.scripts?.prepare, 'git config core.hooksPath .githooks || true');
    assert.equal(pkg.scripts?.['test:pack'], 'node scripts/pack-smoke.mjs');
    assert.equal(Array.isArray(pkg.files) && pkg.files.includes('plugin.json'), true);
    assert.equal(Array.isArray(pkg.files) && pkg.files.includes('assets'), true);
    assert.equal(Array.isArray(pkg.files) && pkg.files.includes('sidecars'), true);
    assert.equal(Array.isArray(pkg.files) && pkg.files.includes('.githooks'), false);
  });

  it('.githooks/pre-commit blocks staged dirty sidecar.json while allowing commits when sidecar.json is unstaged-dirty', () => {
    for (const hook of ['pre-commit', 'post-merge', 'post-checkout']) {
      assert.equal(existsSync(join(REPO_ROOT, '.githooks', hook)), true, `Missing .githooks/${hook}`);
    }

    const tmpRepo = mkdtempSync(join(tmpdir(), 'cm-githooks-'));
    try {
      mkdirSync(join(tmpRepo, '.githooks'), { recursive: true });
      for (const hook of ['pre-commit', 'post-merge', 'post-checkout']) {
        const dest = join(tmpRepo, '.githooks', hook);
        copyFileSync(join(REPO_ROOT, '.githooks', hook), dest);
        chmodSync(dest, 0o755);
      }

      const cleanGitEnv = stripGitEnv(process.env);
      delete cleanGitEnv.CI;
      const git = (...args) =>
        execFileSync('git', args, { cwd: tmpRepo, env: cleanGitEnv, encoding: 'utf8' });
      git('init');
      git('config', 'core.autocrlf', 'false');
      git('config', 'user.email', 'dev@example.com');
      git('config', 'user.name', 'Dev');
      git('config', 'commit.gpgsign', 'false');
      git('config', 'core.hooksPath', '.githooks');

      writeFileSync(
        join(tmpRepo, 'sidecar.json'),
        JSON.stringify({
          command: 'node',
          args: ['launch.mjs'],
          description: 'Power Users guide: https://github.com/Users/example/repo',
          agent_permissions: { workspace_uris: [] },
        }, null, 2)
      );
      writeFileSync(join(tmpRepo, 'notes.txt'), 'v1\n');
      git('add', 'sidecar.json', 'notes.txt');
      git('commit', '-m', 'initial clean commit');

      // Mutate sidecar.json in working tree only (unstaged-dirty)
      writeFileSync(
        join(tmpRepo, 'sidecar.json'),
        JSON.stringify({
          command: 'node',
          args: ['/Users/dev/secret/launch.mjs'],
          agent_permissions: { workspace_uris: ['file:///Users/dev/secret'] },
        }, null, 2)
      );
      assert.deepEqual(
        validateSidecarConfig(readCommitted('sidecar.json', { cwd: tmpRepo, env: cleanGitEnv })),
        []
      );

      // Committing another file succeeds while sidecar.json is unstaged-dirty
      writeFileSync(join(tmpRepo, 'notes.txt'), 'v2\n');
      git('add', 'notes.txt');
      git('commit', '-m', 'commit unrelated file while sidecar.json is unstaged-dirty');

      // Staging dirty sidecar.json is caught by readCommitted and blocked by .githooks/pre-commit
      git('add', 'sidecar.json');
      assert.notDeepEqual(
        validateSidecarConfig(readCommitted('sidecar.json', { cwd: tmpRepo, env: cleanGitEnv })),
        []
      );

      const blocked = spawnSync('git', ['commit', '-m', 'should fail on staged dirty sidecar.json'], {
        cwd: tmpRepo,
        env: cleanGitEnv,
        encoding: 'utf8',
      });
      assert.notEqual(blocked.status, 0);
      assert.match(`${blocked.stderr || ''}\n${blocked.stdout || ''}`, /Blocked commit: staged sidecar\.json/);

      // Unstage dirty root sidecar.json and verify plugin-bundled sidecar.json + BOM plugin.json guards
      git('restore', '--staged', 'sidecar.json');
      mkdirSync(join(tmpRepo, 'sidecars', 'context-monitor'), { recursive: true });
      writeFileSync(
        join(tmpRepo, 'sidecars', 'context-monitor', 'sidecar.json'),
        JSON.stringify({
          command: 'node',
          args: ['../../launch.mjs'],
          agent_permissions: { workspace_uris: ['file:///Users/dev/secret'] },
        }, null, 2)
      );
      git('add', 'sidecars/context-monitor/sidecar.json');
      const blockedPluginSc = spawnSync('git', ['commit', '-m', 'should fail on staged dirty plugin sidecar'], {
        cwd: tmpRepo,
        env: cleanGitEnv,
        encoding: 'utf8',
      });
      assert.notEqual(blockedPluginSc.status, 0);
      assert.match(
        `${blockedPluginSc.stderr || ''}\n${blockedPluginSc.stdout || ''}`,
        /Blocked commit: staged sidecars\/context-monitor\/sidecar\.json/
      );

      git('restore', '--staged', 'sidecars/context-monitor/sidecar.json');
      writeFileSync(join(tmpRepo, 'plugin.json'), '\uFEFF{"name":"context-monitor"}\n', 'utf8');
      git('add', 'plugin.json');
      const blockedBom = spawnSync('git', ['commit', '-m', 'should fail on BOM plugin.json'], {
        cwd: tmpRepo,
        env: cleanGitEnv,
        encoding: 'utf8',
      });
      assert.notEqual(blockedBom.status, 0);
      assert.match(`${blockedBom.stderr || ''}\n${blockedBom.stdout || ''}`, /staged plugin\.json starts with a UTF-8 BOM/);
    } finally {
      rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it('2.42.0 SidecarUIView.tab_key_params passes validateSidecarConfig on AUX_PANE and rejects reserved host query keys', () => {
    const base = readCommitted('sidecar.json');
    const withTabKeyParams = {
      ...base,
      ui_config: {
        ...base.ui_config,
        views: [{ ...base.ui_config.views[0], tab_key_params: ['session_tab'] }],
      },
    };
    assert.deepEqual(validateSidecarConfig(withTabKeyParams), []);

    const withReservedParam = {
      ...base,
      ui_config: {
        ...base.ui_config,
        views: [{ ...base.ui_config.views[0], tab_key_params: ['ConversationId'] }],
      },
    };
    assert.ok(validateSidecarConfig(withReservedParam).some((e) => /reserved host iframe query parameter/.test(e)));
  });
});
