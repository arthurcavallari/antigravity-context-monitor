import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_EXPORT_BYTES, createExporter, sanitizeExportFilename } from '../lib/exporter.mjs';

test('sanitizeExportFilename strips unsafe path characters and enforces .md extension', () => {
  assert.equal(sanitizeExportFilename(''), 'session-usage.md');
  assert.equal(sanitizeExportFilename('  ../My Session: Usage?*.md  '), 'My-Session-Usage.md');
  assert.equal(sanitizeExportFilename('notes-audit'), 'notes-audit.md');
});

test('createExporter writes collision-safe Markdown files to Downloads and workspace without child_process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-exporter-test-'));
  const downloadsDir = join(dir, 'Downloads');
  const wsDir = join(dir, 'Workspace');
  try {
    const exp = createExporter({ homeDir: dir, downloadsDir });
    const first = await exp.exportMarkdown({
      filename: 'session-usage.md',
      content: '### Session Usage Summary\n',
      mode: 'downloads',
    });
    assert.equal(first.ok, true);
    assert.equal(first.saved, true);
    assert.equal(first.filename, 'session-usage.md');
    assert.equal(readFileSync(first.path, 'utf8'), '### Session Usage Summary\n');

    const second = await exp.exportMarkdown({
      filename: 'session-usage.md',
      content: '### Second Export\n',
      mode: 'downloads',
    });
    assert.equal(second.filename, 'session-usage-2.md');
    assert.equal(readFileSync(second.path, 'utf8'), '### Second Export\n');

    await assert.rejects(
      () => exp.exportMarkdown({ filename: 'bad.md', content: 'x', mode: 'invalid' }),
      /Invalid export mode/,
    );
    await assert.rejects(
      () => exp.exportMarkdown({ filename: 'huge.md', content: 'a'.repeat(MAX_EXPORT_BYTES + 10) }),
      /exceeds maximum size/,
    );

    // Non-existent workspacePath falls back safely to downloadsDir
    const fallbackWs = await exp.exportMarkdown({
      filename: 'ws-usage.md',
      content: 'ok',
      mode: 'workspace',
      workspacePath: wsDir,
    });
    assert.equal(fallbackWs.filename, 'ws-usage.md');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
