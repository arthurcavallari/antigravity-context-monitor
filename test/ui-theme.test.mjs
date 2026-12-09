import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui');

function loadCore(windowProps = {}) {
  const props = new Map();
  const document = {
    documentElement: {
      dataset: {},
      style: { setProperty: (k, v) => props.set(k, v), removeProperty: (k) => props.delete(k) },
    },
  };
  const window = { ...windowProps };
  vm.runInContext(readFileSync(join(UI_DIR, 'core.js'), 'utf8'), vm.createContext({ window, document }), { filename: 'core.js' });
  return { applyTheme: window.ContextMonitor.applyTheme, props, document };
}

const serverOnyx = (mode) => ({
  themeType: mode,
  mode,
  cssVariables: {
    '--background': mode === 'dark' ? '#070709' : '#FFFFFF',
    '--foreground': mode === 'dark' ? '#FFFFFF' : '#0A0A0C',
    '--muted-foreground': mode === 'dark' ? '#87888F' : '#71717A',
    '--secondary-foreground': mode === 'dark' ? '#BCBDC6' : '#3F3F46',
    '--onyx-well': mode === 'dark' ? '#111115' : 'rgb(10 10 12 / 0.055)',
    '--chart-purple': mode === 'dark' ? '#9b59b6' : '#6f42c1',
    '--cm-muted': 'color-mix(in srgb, #FFFFFF 65%, #070709)',
  },
  vars: { '--background': mode === 'dark' ? '#070709' : '#FFFFFF', '--cm-muted': 'color-mix(in srgb, #FFFFFF 65%, #070709)' },
});

test('a server theme payload applies the full native map until the host speaks', () => {
  const { applyTheme, props, document } = loadCore();
  applyTheme(serverOnyx('dark'));
  assert.equal(document.documentElement.dataset.theme, 'dark');
  assert.equal(props.get('--muted-foreground'), '#87888F', 'native tokens are applied from the server payload');
  assert.equal(props.get('--onyx-well'), '#111115');
  assert.equal(props.has('--cm-muted'), false, 'the 65% inline override no longer pins muted text');
});

test('once the host has posted theme-change, server payloads only fill in chart colors', () => {
  const { applyTheme, props, document } = loadCore();
  applyTheme({ themeType: 'light', cssVariables: { '--background': '#FFFFFF', '--foreground': '#0A0A0C', '--muted-foreground': '#71717A' } });
  assert.equal(document.documentElement.dataset.theme, 'light');

  applyTheme(serverOnyx('dark'));
  assert.equal(document.documentElement.dataset.theme, 'light', 'the host stays in charge of the theme');
  assert.equal(props.get('--background'), '#FFFFFF');
  assert.equal(props.get('--muted-foreground'), '#71717A');
  assert.equal(props.get('--chart-purple'), '#9b59b6', 'chart colors, which the host never sends, still arrive');
  assert.equal(props.has('--onyx-well'), false);
});

function bootTheme({ search = '', stored = null, systemLight = false } = {}) {
  const attrs = {};
  const props = new Map();
  const root = {
    setAttribute: (k, v) => (attrs[k] = v),
    style: { setProperty: (k, v) => props.set(k, v) },
  };
  const window = {
    location: { search },
    localStorage: { getItem: (k) => (k === 'cm-theme' ? stored : null) },
    matchMedia: (q) => ({ matches: q === '(prefers-color-scheme: light)' && systemLight }),
  };
  const ctx = vm.createContext({ window, document: { documentElement: root }, URLSearchParams });
  vm.runInContext(readFileSync(join(UI_DIR, 'theme-boot.js'), 'utf8'), ctx, { filename: 'theme-boot.js' });
  return { theme: attrs['data-theme'], colorScheme: root.style.colorScheme, props };
}

test('theme-boot picks the first paint\'s theme: URL hint, then the saved theme, then the system setting', () => {
  assert.equal(bootTheme({ search: '?hostTheme=light', stored: 'dark' }).theme, 'light');
  assert.equal(bootTheme({ stored: 'light' }).theme, 'light');
  assert.equal(bootTheme({ stored: 'dark', systemLight: true }).theme, 'dark', 'the saved theme beats the system setting');
  assert.equal(bootTheme({ systemLight: true }).theme, 'light');
  assert.equal(bootTheme({ stored: 'sepia' }).theme, 'dark', 'anything else falls back to dark');

  const light = bootTheme({ systemLight: true });
  assert.equal(light.colorScheme, 'light');
  assert.equal(light.props.get('--background'), '#f8f9fc', 'overrides the host stylesheet\'s dark default');
  const dark = bootTheme();
  assert.equal(dark.colorScheme, 'dark');
  assert.equal(dark.props.size, 0, 'dark keeps the host stylesheet\'s defaults');
});

test('index.html runs theme-boot before any stylesheet, and the server serves it', async () => {
  const html = readFileSync(join(UI_DIR, 'index.html'), 'utf8');
  const boot = html.indexOf('<script src="/theme-boot.js"></script>');
  assert.ok(boot > 0, 'loaded as a blocking script, without defer or async');
  assert.ok(boot < html.indexOf('<link rel="stylesheet"'));
  const { UI_STATIC_ASSETS } = await import('../lib/constants.mjs');
  assert.ok(UI_STATIC_ASSETS.some(([route, file]) => route === '/theme-boot.js' && file === 'theme-boot.js'));
});

test('applying a theme saves it for the next load\'s first paint', () => {
  const saved = new Map();
  const { applyTheme } = loadCore({ localStorage: { setItem: (k, v) => saved.set(k, v) } });
  applyTheme({ themeType: 'light', cssVariables: { '--background': '#FFFFFF', '--foreground': '#0A0A0C' } });
  assert.equal(saved.get('cm-theme'), 'light');
  assert.doesNotThrow(() => loadCore().applyTheme(serverOnyx('dark')), 'works without storage');
});

test('styles.css scopes native muted text to Onyx and keeps a contrast-safe fallback elsewhere', () => {
  const css = readFileSync(join(UI_DIR, 'styles.css'), 'utf8');
  assert.match(css, /body\[data-newux-theme='onyx'\] \{\s*--cm-secondary-fg: var\(--secondary-foreground, var\(--agy-ink-soft\)\);\s*--cm-muted: var\(--muted-foreground, var\(--agy-ink-soft\)\);/);
  assert.match(css, /--cm-muted: var\(--agy-ink-soft,/, 'other presets keep the 88% ink mix');
  assert.match(css, /\[data-theme='light'\] \{[^}]*--cm-blue-ink: color-mix\(in srgb, var\(--color-blue-500, #4380b4\) 70%, var\(--agy-ink\)\)/);
});

test('2.31.0 typography scale, --app-font-scale, --chart-1..6 live theme switch, and Aux Pane inset shell [CM-13]', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { resolveTelemetryTheme, readHostFontSize } = await import('../lib/context-telemetry.mjs');

  const tmp = mkdtempSync(join(tmpdir(), 'cm13-'));
  try {
    const storagePath = join(tmp, 'storage.json');
    writeFileSync(storagePath, JSON.stringify({ 'jetski.fontSize': 16 }));
    assert.equal(readHostFontSize(storagePath), 16);
    const serverTheme = resolveTelemetryTheme({ userSettings: { themeMode: 2 } }, { storagePath });
    assert.equal(serverTheme.cssVariables['--app-font-scale'], '1.1429');
    assert.equal(serverTheme.cssVariables['--font-size'], '16px');
    assert.equal(serverTheme.cssVariables['--chart-1'], '#60a5fa');

    const { applyTheme, props, document } = loadCore({ parent: {}, location: { search: '' } });
    assert.equal(document.documentElement.dataset.host, 'aux', 'framed native Aux Pane sets data-host=aux');
    const hangarCore = loadCore({ parent: {}, location: { search: '?host=hangar' } });
    assert.equal(hangarCore.document.documentElement.dataset.host, undefined, 'Hangar host keeps standalone card chrome');

    // Host theme-change arrives without --app-font-scale or --chart-1..6; Light palette applies immediately,
    // and subsequent server telemetry still delivers --app-font-scale without clobbering light --chart-1..6.
    applyTheme({ themeType: 'light', cssVariables: { '--background': '#FFFFFF', '--foreground': '#0A0A0C' } });
    assert.equal(props.get('--chart-1'), '#1d4ed8');
    applyTheme(serverTheme);
    assert.equal(props.get('--app-font-scale'), '1.1429');
    assert.equal(props.get('--chart-1'), '#1d4ed8', 'stale dark server poll does not clobber live light --chart-1');

    // Switching live theme-change to Dark flips --chart-1..6 immediately while keeping --app-font-scale.
    applyTheme({ themeType: 'dark', cssVariables: { '--background': '#070708', '--foreground': '#FFFFFF' } });
    assert.equal(props.get('--chart-1'), '#60a5fa');
    assert.equal(props.get('--app-font-scale'), '1.1429');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  const componentsCss = readFileSync(join(UI_DIR, 'components.css'), 'utf8');
  assert.match(componentsCss, /\.cm-dialog \{[^}]*margin: auto;/, 'dialog centers under host * { margin: 0 } reset');
});

test('cold Onyx Dark defaults resolve #070708/#2F71E3 and mark data-newux-theme=onyx on #070708 and #070709 [CM-12]', async () => {
  const { resolveTelemetryTheme } = await import('../lib/context-telemetry.mjs');
  const coldTheme = resolveTelemetryTheme({ userSettings: {} });
  assert.equal(coldTheme.cssVariables['--background'], '#070708');
  assert.equal(coldTheme.cssVariables['--foreground'], '#FFFFFF');
  assert.equal(coldTheme.cssVariables['--primary'], '#2F71E3');

  const css = readFileSync(join(UI_DIR, 'styles.css'), 'utf8');
  assert.match(css, /--cm-bg:\s*var\(--agy-canvas,\s*var\(--background,\s*#070708\)\)/);
  assert.match(css, /--cm-accent:\s*var\(--agy-accent,\s*var\(--primary,\s*#2F71E3\)\)/);

  const bodyAttrs = new Map();
  const { applyTheme } = loadCore();
  const coreWithBody = (() => {
    const props = new Map();
    const document = {
      body: { setAttribute: (k, v) => bodyAttrs.set(k, v) },
      documentElement: {
        dataset: {},
        style: { setProperty: (k, v) => props.set(k, v), removeProperty: (k) => props.delete(k) },
      },
    };
    const window = {};
    vm.runInContext(readFileSync(join(UI_DIR, 'core.js'), 'utf8'), vm.createContext({ window, document }), { filename: 'core.js' });
    return window.ContextMonitor.applyTheme;
  })();

  coreWithBody({ themeType: 'dark', cssVariables: { '--background': '#070708', '--foreground': '#FFFFFF' } });
  assert.equal(bodyAttrs.get('data-newux-theme'), 'onyx');

  coreWithBody({ themeType: 'dark', cssVariables: { '--background': '#1e1e2e', '--foreground': '#cdd6f4' } });
  assert.equal(bodyAttrs.get('data-newux-theme'), '');

  coreWithBody({ themeType: 'dark', cssVariables: { '--background': '#070709', '--foreground': '#FFFFFF' } });
  assert.equal(bodyAttrs.get('data-newux-theme'), 'onyx');
  assert.equal(typeof applyTheme, 'function');

  // Native <select> popup regression: .session-select and <option>/<optgroup> must use opaque color-mix
  // over --cm-bg rather than translucent --cm-secondary (which Chromium composites over a white popup base).
  assert.match(css, /:root\s*\{[^}]*color-scheme:\s*dark;/);
  assert.match(css, /\[data-theme='light'\]\s*\{[^}]*color-scheme:\s*light;/);
  assert.match(css, /--cm-select-bg:\s*color-mix\(in srgb,\s*var\(--cm-text\)\s*12%,\s*var\(--cm-bg\)\)/);
  assert.match(css, /\.session-select\s*\{[^}]*background-color:\s*var\(--cm-select-bg\);/);
  assert.doesNotMatch(css, /\.session-select\s*\{[^}]*var\(--cm-secondary\)/);
  assert.match(css, /select :is\(option, optgroup\)\s*\{\s*background-color:\s*var\(--cm-select-menu\);\s*color:\s*var\(--cm-text\);\s*\}/);
});

test('CM-1.4: theme-boot.js and core.js isHangarHost resolve __ANTIGRAVITY_SIDECAR_SEARCH__ (with or without ?) inside blob: SafeContentFrame with blocked localStorage', () => {
  const runSafeContentBoot = (injectedSearch) => {
    const attrs = {};
    const props = new Map();
    const root = {
      setAttribute: (k, v) => (attrs[k] = v),
      style: { setProperty: (k, v) => props.set(k, v) },
    };
    const window = {
      parent: {},
      __ANTIGRAVITY_SIDECAR_SEARCH__: injectedSearch,
      location: { protocol: 'blob:', search: '' },
      get localStorage() {
        throw new Error('SecurityError: localStorage disabled in blob SafeContentFrame');
      },
      matchMedia: () => ({ matches: false }),
    };
    const ctx = vm.createContext({ window, document: { documentElement: root }, URLSearchParams });
    vm.runInContext(readFileSync(join(UI_DIR, 'theme-boot.js'), 'utf8'), ctx, { filename: 'theme-boot.js' });
    return { attrs, props };
  };

  const auxLight = runSafeContentBoot('hostTheme=light&conversationId=conv-1');
  assert.equal(auxLight.attrs['data-theme'], 'light');
  assert.equal(auxLight.attrs['data-host'], 'aux');
  assert.equal(auxLight.props.get('--background'), '#f8f9fc');

  const hangarLight = runSafeContentBoot('?hostTheme=light&host=hangar');
  assert.equal(hangarLight.attrs['data-theme'], 'light');
  assert.equal(hangarLight.attrs['data-host'], undefined, 'host=hangar suppresses data-host=aux inside blob: frame');

  // core.js isHangarHost + syncHostFrameAttr inside blob: SafeContentFrame
  const blobAuxCore = loadCore({
    parent: {},
    __ANTIGRAVITY_SIDECAR_SEARCH__: 'conversationId=conv-1',
    location: { protocol: 'blob:', search: '' },
  });
  assert.equal(blobAuxCore.document.documentElement.dataset.host, 'aux');

  const blobHangarCore = loadCore({
    parent: {},
    __ANTIGRAVITY_SIDECAR_SEARCH__: 'host=hangar&token=tok-1',
    location: { protocol: 'blob:', search: '' },
  });
  assert.equal(blobHangarCore.document.documentElement.dataset.host, undefined);
});
