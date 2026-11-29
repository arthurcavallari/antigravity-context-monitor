/**
 * @fileoverview Pure-FS Markdown exporter (TIER_1_TELEMETRY safe, zero child_process) for collision-safe ~/Downloads writes.
 */
import { mkdirSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeWorkspacePath } from 'antigravity-sidecar-kit/workspace';

export const MAX_EXPORT_BYTES = 4 * 1024 * 1024;

function clientError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function trimEdgeDotDash(str) {
  let start = 0;
  let end = str.length;
  const isDotOrDash = (ch) => ch === '.' || ch === '-';
  while (start < end && isDotOrDash(str[start])) start += 1;
  while (end > start && isDotOrDash(str[end - 1])) end -= 1;
  return str.slice(start, end);
}

export function sanitizeExportFilename(rawName, fallbackStem = 'session-usage') {
  const cleaned = trimEdgeDotDash(
    String(rawName || '')
      .trim()
      .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, '-')
      .replace(/\.{2,}/g, '-')
  );
  const base = trimEdgeDotDash(cleaned.replace(/\s+/g, '-').replace(/-+/g, '-'));
  if (!base) {
    return `${fallbackStem}.md`;
  }
  const hasMdExt = /\.md$/i.test(base);
  const rawStem = hasMdExt ? base.slice(0, -3) : base;
  const stem = trimEdgeDotDash(trimEdgeDotDash(rawStem).slice(0, 120)) || fallbackStem;
  return `${stem}.md`;
}

function isExistingDir(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return false;
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function resolveWorkspaceDir(workspacePath) {
  if (!workspacePath || typeof workspacePath !== 'string' || !workspacePath.trim()) return '';
  const trimmed = workspacePath.trim();
  let decoded = trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    const normalizedUri = trimmed.replace(/%3a/gi, ':');
    try {
      decoded = fileURLToPath(normalizedUri);
    } catch {
      decoded = normalizeWorkspacePath(normalizedUri);
    }
  }
  if (!decoded) return '';
  const candidate = resolve(decoded);
  return isExistingDir(candidate) ? candidate : '';
}

async function writeUniqueFile(dirPath, safeName, content) {
  mkdirSync(dirPath, { recursive: true });
  const ext = extname(safeName) || '.md';
  const stem = safeName.slice(0, safeName.length - ext.length) || 'session-usage';
  let attempt = 1;
  while (attempt <= 500) {
    const candidateName = attempt === 1 ? `${stem}${ext}` : `${stem}-${attempt}${ext}`;
    const targetPath = join(dirPath, candidateName);
    try {
      await writeFile(targetPath, content, { encoding: 'utf8', flag: 'wx' });
      return targetPath;
    } catch (err) {
      if (err?.code === 'EEXIST') {
        attempt += 1;
        continue;
      }
      throw err;
    }
  }
  throw clientError('Unable to allocate a unique export filename.', 500);
}

export function createExporter(options = {}) {
  const homeDir = options.homeDir || homedir();
  const downloadsDir = options.downloadsDir || join(homeDir, 'Downloads');

  async function exportMarkdown(payload = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw clientError('Export payload must be an object.', 400);
    }
    if (typeof payload.content !== 'string') {
      throw clientError('Export content must be a string.', 400);
    }
    if (Buffer.byteLength(payload.content, 'utf8') > MAX_EXPORT_BYTES) {
      throw clientError(`Export content exceeds maximum size of ${MAX_EXPORT_BYTES} bytes.`, 400);
    }
    const mode = payload.mode === undefined ? 'downloads' : String(payload.mode);
    if (mode !== 'downloads' && mode !== 'workspace') {
      throw clientError(`Invalid export mode "${mode}". Expected "downloads" or "workspace".`, 400);
    }
    const safeName = sanitizeExportFilename(payload.filename);
    const targetDir = mode === 'workspace'
      ? (resolveWorkspaceDir(payload.workspacePath) || downloadsDir)
      : downloadsDir;
    const savedPath = await writeUniqueFile(targetDir, safeName, payload.content);
    return {
      ok: true,
      mode,
      saved: true,
      cancelled: false,
      path: savedPath,
      filename: basename(savedPath),
    };
  }

  return { exportMarkdown };
}
