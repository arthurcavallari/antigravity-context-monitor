/**
 * @fileoverview Self-healing launcher for Antigravity Context Monitor.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = realpathSync(fileURLToPath(import.meta.url));
const __dirname = dirname(__filename);
const isMain = (() => {
  try {
    return realpathSync(resolve(process.argv[1])) === __filename;
  } catch {
    return false;
  }
})();

export const LAUNCHER_CONFIG = Object.freeze({
  sidecarId: 'context-monitor',
  sidecarName: 'Antigravity Context Monitor',
  sidecarDir: __dirname,
  repoRoot: __dirname,
  entryScript: 'server.mjs',
  targetPath: join(__dirname, 'server.mjs'),
  port: 52320,
  healthPath: '/api/telemetry',
  requiredPaths: [join(__dirname, 'node_modules', 'antigravity-sidecar-kit', 'package.json'), join(__dirname, 'ui', 'index.html')],
  remediationCommand: 'npm install && npm run setup',
  registerSignalHandlers: true,
});

export async function startContextMonitorLauncher(overrides = {}) {
  const run = overrides.runLauncher || (await import('antigravity-sidecar-kit/launcher')).runSidecarLauncher;
  const env = overrides.env || process.env;
  const rawEnvId = typeof env?.ANTIGRAVITY_SIDECAR_ID === 'string' ? env.ANTIGRAVITY_SIDECAR_ID.trim() : '';
  const envSidecarId =
    rawEnvId === LAUNCHER_CONFIG.sidecarId || /^[a-z0-9][a-z0-9._-]*\/context-monitor$/i.test(rawEnvId)
      ? rawEnvId
      : '';
  const sidecarId = overrides.sidecarId || envSidecarId || LAUNCHER_CONFIG.sidecarId;
  const port = Number(overrides.port || env.ANTIGRAVITY_SIDECAR_WEB_PORT || LAUNCHER_CONFIG.port);
  return run({
    ...LAUNCHER_CONFIG,
    ...overrides,
    sidecarId,
    port,
    env: { ...env, ANTIGRAVITY_SIDECAR_WEB_PORT: String(port) },
  });
}

export function verifyLauncherToken(providedToken, expectedToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '') {
  const expected = typeof expectedToken === 'string' ? expectedToken : '';
  if (!expected) return true;
  if (typeof providedToken !== 'string' || !providedToken) return false;
  const a = Buffer.from(providedToken, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  const digestA = createHash('sha256').update(a).digest();
  const digestB = createHash('sha256').update(b).digest();
  return timingSafeEqual(digestA, digestB) && a.byteLength === b.byteLength;
}

export function createMissingDepsFallbackServer({
  dirPath = __dirname,
  expectedToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  onRetry,
} = {}) {
  const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const allowedOriginRe = /^(?:https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?|plugin:\/\/[a-z0-9][a-z0-9._-]*)$/i;
  const retryOnClick = [
    '(function(){',
    'var c=window.__ANTIGRAVITY_SIDECAR_CONFIG__;',
    "var s=(typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__==='string'&&window.__ANTIGRAVITY_SIDECAR_SEARCH__)||location.search||'';",
    "var q=s?(s.charAt(0)==='?'?s:'?'+s):'';",
    "var h=(c&&typeof c.token==='string'&&c.token)||new URLSearchParams(location.hash.slice(1)).get('t')||new URLSearchParams(q).get('token')||'';",
    "var isBlob=location.protocol==='blob:'||/^blob:/i.test(String(location.href||''));",
    "var hasSf=Boolean(window.sidecar&&typeof window.sidecar.fetch==='function');",
    'var f=hasSf?window.sidecar.fetch.bind(window.sidecar):fetch;',
    "var u=!hasSf&&isBlob&&c&&typeof c.origin==='string'&&c.origin?c.origin.replace(/\\/+$/,'')+'/__launcher/retry'+q:'/__launcher/retry'+q;",
    "f(u,{method:'POST',headers:h?{'X-Sidecar-Token':h}:{}}).then(function(){",
    'setTimeout(function(){',
    'if(isBlob){',
    "if(window.sidecar&&typeof window.sidecar.reload==='function'){window.sidecar.reload();return;}",
    "var nextPath='';",
    "try{if(typeof Request==='function')nextPath=new Request('./'+q).url;}catch(e){}",
    "if(!nextPath&&c&&typeof c.origin==='string'&&c.origin)nextPath=c.origin.replace(/\\/+$/,'')+'/'+q;",
    "if(/^https?:\\/\\//i.test(nextPath)&&window.parent&&window.parent!==window){window.parent.postMessage({type:'URL_CHANGED',path:nextPath},'*');return;}",
    '}',
    'location.reload();',
    '},800);',
    '});',
    '})()',
  ].join('');
  const srv = createServer((req, res) => {
    if (req.method === 'POST' && req.url?.startsWith('/__launcher/retry')) {
      if (req.headers.origin && !allowedOriginRe.test(req.headers.origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json' }).end('{"error":"Forbidden origin"}');
        return;
      }
      if (expectedToken) {
        const reqTok = req.headers['x-sidecar-token'] || new URL(req.url, 'http://127.0.0.1').searchParams.get('token') || '';
        if (!verifyLauncherToken(String(reqTok), expectedToken)) {
          res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"Unauthorized"}');
          return;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
      if (typeof onRetry === 'function') onRetry(srv);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html><html><body style="font-family:system-ui;padding:24px"><h1>Context Monitor dependencies missing</h1><p>Run <code>npm install &amp;&amp; npm run setup</code> in <code>${escHtml(dirPath)}</code>, then click Retry.</p><button onclick="${retryOnClick}">Retry</button></body></html>`);
  });
  return srv;
}

export async function runContextMonitorLauncherMain(overrides = {}) {
  const exitFn = overrides.exitFn || process.exit;
  const env = overrides.env || process.env;
  try {
    const code = (await startContextMonitorLauncher(overrides)) ?? 0;
    exitFn(code);
    return code;
  } catch (err) {
    const port = Number(overrides.port || env.ANTIGRAVITY_SIDECAR_WEB_PORT || LAUNCHER_CONFIG.port);
    if (!port || existsSync(join(__dirname, 'node_modules', 'antigravity-sidecar-kit', 'lib', 'launcher.mjs'))) {
      console.error('[context-monitor] Launcher failed:', err?.message || err);
      exitFn(1);
      return 1;
    }
    const srv = createMissingDepsFallbackServer({
      expectedToken: env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
      onRetry: (s) => {
        s.close(() => exitFn(1));
        s.closeAllConnections?.();
      },
    });
    srv.on('error', (listenErr) => {
      console.error('[context-monitor] Fallback launcher server failed:', listenErr?.message || listenErr);
      exitFn(1);
    });
    srv.listen(port, '127.0.0.1');
    return srv;
  }
}

if (isMain) {
  await runContextMonitorLauncherMain();
}
