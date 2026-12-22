/** @fileoverview AgyUI / AgyShell bridge, theme sync, StateSync helpers, and formatting utilities. */
(function () {
  const cm = (window.ContextMonitor = window.ContextMonitor || {});
  function getEffectiveRawSearch() {
    try {
      const injected =
        typeof window !== 'undefined' && typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string'
          ? window.__ANTIGRAVITY_SIDECAR_SEARCH__.trim()
          : '';
      const raw = injected || (typeof window !== 'undefined' ? String(window.location?.search || '') : '');
      if (!raw) return '';
      return raw.charAt(0) === '?' ? raw : `?${raw}`;
    } catch {
      return '';
    }
  }
  function getEffectiveSearchParams() {
    const raw = getEffectiveRawSearch();
    if (typeof URLSearchParams === 'function') {
      return new URLSearchParams(raw);
    }
    const qs = raw.replace(/^\?/, '');
    const map = new Map();
    for (const part of qs ? qs.split('&') : []) {
      const eq = part.indexOf('=');
      const k = eq >= 0 ? part.slice(0, eq) : part;
      const v = eq >= 0 ? part.slice(eq + 1) : '';
      if (!map.has(k)) {
        try {
          map.set(decodeURIComponent(k), decodeURIComponent(v));
        } catch {
          map.set(k, v);
        }
      }
    }
    return { get: (k) => (map.has(k) ? map.get(k) : null) };
  }
  cm.getEffectiveSearchParams = getEffectiveSearchParams;
  try {
    const cfgTok =
      typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__?.token === 'string'
        ? window.__ANTIGRAVITY_SIDECAR_CONFIG__.token
        : '';
    const searchTok = getEffectiveSearchParams().get('token') || '';
    const directTok = cfgTok || searchTok;
    if (directTok) {
      window.__AGY_TOKEN__ = directTok;
    } else if (!window.__AGY_TOKEN__) {
      const scripts = Array.from(document?.scripts || []);
      const src =
        (typeof document !== 'undefined' &&
          (document.currentScript?.src || scripts.find((s) => s?.src?.includes('token='))?.src)) ||
        '';
      const st = src ? new URL(src, 'http://127.0.0.1').searchParams.get('token') : '';
      if (st) window.__AGY_TOKEN__ = st;
    }
  } catch {
    /* ignore */
  }
  const ICONS = {
    chevron_right: 'M504-480 320-664l56-56 240 240-240 240-56-56 184-184Z',
    expand_more: 'M480-345 240-585l56-56 184 183 184-183 56 56-240 240Z',
    keyboard_arrow_up: 'M480-528 296-344l-56-56 240-240 240 240-56 56-184-184Z',
    // Material Symbols, the family Antigravity's icons come from. It has no icon for a nested item, so the
    // depth badge uses subdirectory_arrow_right, the icon form of the ↳ it replaces.
    arrow_back: 'M313-440l224 224-57 56-320-320 320-320 57 56-224 224h487v80H313Z',
    arrow_forward: 'M647-440H160v-80h487L423-744l57-56 320 320-320 320-57-56 224-224Z',
    check: 'M382-240 154-468l57-57 171 171 367-367 57 57-424 424Z',
    add:
      'M450-450H250q-12.75,0-21.37-8.63T220-480.01t8.62-21.37T250-510H450V-710q0-12.75 8.63-21.37T480.01-740t21.37,8.62T510-710v200H710q12.75,0 21.37,8.63T740-479.99t-8.62,21.37T710-450H510v200q0,12.75-8.63,21.37T479.99-220t-21.37-8.62T450-250V-450Z',
    download:
      'M480-320L280-520l56-58l104,104v-326h80v326l104-104l56,58L480-320ZM240-160q-33,0-56.5-23.5T160-240v-120h80v120h480v-120h80v120q0,33-23.5,56.5T720-160H240Z',
    folder:
      'M160-160q-33 0-56.5-23.5T80-240v-480q0-33 23.5-56.5T160-800h240l80 80h320q33 0 56.5 23.5T880-640v400q0 33-23.5 56.5T800-160H160Zm0-80h640v-400H447l-80-80H160v480Zm0 0v-480 480Z',
    content_copy:
      'M360-240q-33 0-56.5-23.5T280-320v-480q0-33 23.5-56.5T360-880h360q33 0 56.5 23.5T800-800v480q0 33-23.5 56.5T720-240H360Zm0-80h360v-480H360v480ZM200-80q-33 0-56.5-23.5T120-160v-560h80v560h440v80H200Zm160-240v-480 480Z',
    terminal:
      'M160-160q-33 0-56.5-23.5T80-240v-480q0-33 23.5-56.5T160-800h640q33 0 56.5 23.5T880-720v480q0 33-23.5 56.5T800-160H160Zm0-80h640v-400H160v400Zm140-40-56-56 103-104-104-104 57-56 160 160-160 160Zm180 0v-80h240v80H480Z',
    settings:
      'm370-80-16-128q-13-5-24.5-12T307-235l-119 50L78-375l103-78q-1-7-1-13.5v-27q0-6.5 1-13.5L78-585l110-190 119 50q11-8 23-15t24-12l16-128h220l16 128q13 5 24.5 12t22.5 15l119-50 110 190-103 78q1 7 1 13.5v27q0 6.5-2 13.5l103 78-110 190-118-50q-11 8-23 15t-24 12L590-80H370Zm70-80h79l14-106q31-8 57.5-23.5T639-327l99 41 39-68-86-65q5-14 7-29.5t2-31.5q0-16-2-31.5t-7-29.5l86-65-39-68-99 42q-22-23-48.5-38.5T533-694l-13-106h-79l-14 106q-31 8-57.5 23.5T321-633l-99-41-39 68 86 64q-5 15-7 30t-2 32q0 16 2 31t7 30l-86 65 39 68 99-42q22 23 48.5 38.5T427-266l13 106Zm42-180q58 0 99-41t41-99q0-58-41-99t-99-41q-59 0-99.5 41T342-480q0 58 40.5 99t99.5 41Zm-2-140Z',
    subdirectory_arrow_right: 'm560-120-57-57 144-143H200v-480h80v400h367L503-544l56-57 241 241-240 240Z',
    // Stop (a ring around a square) and the pending spinner (a three-quarter ring), on the
    // Material Symbols 960-unit grid that Antigravity uses for its stop and loading states.
    stop_circle:
      'M320-320h320v-320H320v320ZM480-80q-83 0-156-31.5T197-197q-54-54-85.5-127T80-480q0-83 31.5-156T197-763q54-54 127-85.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 83-31.5 156T763-197q-54 54-127 85.5T480-80Zm0-80q134 0 227-93t93-227q0-134-93-227t-227-93q-134 0-227 93t-93 227q0 134 93 227t227 93Z',
    progress_activity:
      'M480-80q-82 0-155-31.5t-127.5-86Q143-252 111.5-325T80-480q0-83 31.5-155.5t86-127Q252-817 325-848.5T480-880q17 0 28.5 11.5T520-840q0 17-11.5 28.5T480-800q-133 0-226.5 93.5T160-480q0 133 93.5 226.5T480-160q133 0 226.5-93.5T800-480q0-17 11.5-28.5T840-520q17 0 28.5 11.5T880-480q0 82-31.5 155t-86 127.5q-54.5 54.5-127 86T480-80Z',
  };
  window.AgyUI?.registerIcons?.(ICONS);
  const CM_FALLBACK_KEYS = [
    '--cm-bg',
    '--cm-surface',
    '--cm-card',
    '--cm-secondary',
    '--cm-secondary-fg',
    '--cm-border',
    '--cm-text',
    '--cm-muted',
    '--cm-accent',
  ];
  const HOST_CHART_PALETTES = {
    dark: {
      '--chart-1': '#60a5fa',
      '--chart-2': '#fbbf24',
      '--chart-3': '#34d399',
      '--chart-4': '#c084fc',
      '--chart-5': '#fb7185',
      '--chart-6': '#38bdf8',
    },
    light: {
      '--chart-1': '#1d4ed8',
      '--chart-2': '#b45309',
      '--chart-3': '#15803d',
      '--chart-4': '#7e22ce',
      '--chart-5': '#be123c',
      '--chart-6': '#0369a1',
    },
  };
  let lastThemeSig = '';
  let hasLiveHostTheme = false;
  let toastTimer = 0;

  function syncHostFrameAttr() {
    try {
      const root = document?.documentElement;
      if (!root) return;
      const framedAux = Boolean(typeof window !== 'undefined' && window.parent && window.parent !== window && !isHangarHost());
      if (framedAux) {
        if (root.setAttribute) root.setAttribute('data-host', 'aux');
        else if (root.dataset) root.dataset.host = 'aux';
      }
    } catch {
      /* ignore */
    }
  }

  function deriveCmVarsFromEditor(bg, fg, isLight) {
    return {
      '--cm-bg': bg,
      '--cm-surface': `color-mix(in srgb, ${fg} 2.5%, ${bg})`,
      '--cm-card': isLight ? '#ffffff' : `color-mix(in srgb, ${fg} 5%, ${bg})`,
      '--cm-secondary': `color-mix(in srgb, ${fg} ${isLight ? '8%' : '12%'}, ${bg})`,
      '--cm-secondary-fg': `color-mix(in srgb, ${fg} ${isLight ? '80%' : '85%'}, ${bg})`,
      '--cm-border': `color-mix(in srgb, ${fg} ${isLight ? '7.5%' : '8%'}, transparent)`,
      '--cm-text': fg,
      '--cm-muted': `color-mix(in srgb, ${fg} ${isLight ? '60%' : '65%'}, ${bg})`,
    };
  }

  function applyTheme(theme) {
    if (!theme || typeof theme !== 'object') return;
    const root = document.documentElement;
    // A payload with `vars` is this sidecar's own /api/telemetry theme (resolveHostTheme). The host's
    // theme-change message has none and is the live truth, so once one arrives it wins; server
    // payloads then only fill in the chart colors the host never sends.
    const fromServer = Boolean(theme.vars);
    const cv = theme.cssVariables && typeof theme.cssVariables === 'object'
      ? theme.cssVariables
      : (!fromServer ? theme : null);
    if (fromServer && hasLiveHostTheme) {
      const serverMode = theme.themeType === 'light' || theme.mode === 'light' || theme.isDark === false ? 'light' : 'dark';
      const sameMode = !root.dataset?.theme || root.dataset.theme === serverMode;
      for (const [k, v] of Object.entries(cv || theme.vars)) {
        if (typeof v !== 'string') continue;
        if (k === '--app-font-scale' || k === '--font-size') {
          root.style.setProperty(k, v);
        } else if (k.startsWith('--chart-') && (sameMode || !/^--chart-[1-6]$/.test(k))) {
          root.style.setProperty(k, v);
        }
      }
      return;
    }
    const sig = JSON.stringify(theme);
    if (sig === lastThemeSig) return;
    lastThemeSig = sig;
    // Both sources take the native path when they carry cssVariables, so the full Onyx map
    // (surfaces, secondary and muted text, status colors) applies even before the host speaks.
    if (cv) {
      if (!fromServer) hasLiveHostTheme = true;
      const isLight = theme.themeType === 'light' || theme.isDark === false;
      const bg = cv['--background'] || cv['--vscode-editor-background'] || (isLight ? '#f8f9fc' : '#070708');
      const fg = cv['--foreground'] || cv['--vscode-editor-foreground'] || (isLight ? '#121317' : '#FFFFFF');
      const inkSoft = cv['--agy-ink-soft'] || `color-mix(in srgb, ${fg} 88%, ${bg})`;
      const isOnyx =
        Boolean(cv['--onyx-key'] || cv['--onyx-well']) ||
        /onyx/i.test(String(theme.theme || theme.preset || '')) ||
        /^#0[57]0[57]0[789]$/i.test(String(bg).trim()) ||
        (isLight &&
          /^#fff(?:fff)?$/i.test(String(bg).trim()) &&
          /^rgb\(\s*10[\s,]+10[\s,]+12\b/i.test(String(cv['--secondary'] || cv['--muted'] || '').trim()));
      if (window.AgyShell?.applyAgyThemeFromPayload) {
        window.AgyShell.applyAgyThemeFromPayload({
          ...theme,
          cssVariables: { ...cv, '--background': bg, '--foreground': fg, '--agy-ink-soft': inkSoft },
        });
      } else if (document.body?.setAttribute) {
        document.body.setAttribute('data-newux-theme', isOnyx ? 'onyx' : '');
      }
      const hasNative = Boolean(cv['--background'] || cv['--foreground']);
      if (hasNative || cv['--vscode-editor-background'] || cv['--vscode-editor-foreground']) {
        root.dataset.theme = isLight ? 'light' : 'dark';
        // theme-boot.js starts the next load in this theme.
        try {
          window.localStorage?.setItem('cm-theme', root.dataset.theme);
        } catch {}
        const chartPalette = HOST_CHART_PALETTES[isLight ? 'light' : 'dark'];
        for (const [k, v] of Object.entries(chartPalette)) {
          if (!cv[k]) root.style.setProperty(k, v);
        }
        for (const [k, v] of Object.entries(cv)) {
          if (typeof v === 'string' && !(hasNative && k.startsWith('--agy-'))) {
            root.style.setProperty(k, v);
          }
        }
        for (const k of hasNative ? [...CM_FALLBACK_KEYS, '--agy-ink-soft'] : []) {
          root.style.removeProperty(k);
        }
        if (!hasNative) {
          for (const [k, v] of Object.entries(deriveCmVarsFromEditor(bg, fg, isLight))) {
            root.style.setProperty(k, v);
          }
          root.style.setProperty('--agy-ink-soft', inkSoft);
        }
      }
      if (cv['--font-family'] || cv['--vscode-font-family']) {
        root.style.setProperty('--vscode-font-family', cv['--vscode-font-family'] || cv['--font-family']);
      }
      if (cv['--editor-font-family']) {
        root.style.setProperty('--editor-font-family', cv['--editor-font-family']);
      }
      return;
    }
    // Legacy: a server payload with `vars` only.
    const isLight = (theme.mode || 'dark') === 'light';
    const bg = theme.vars['--background'] || theme.vars['--cm-bg'] || (isLight ? '#f8f9fc' : '#070708');
    const fg = theme.vars['--foreground'] || theme.vars['--cm-text'] || (isLight ? '#121317' : '#FFFFFF');
    root.dataset.theme = theme.mode || 'dark';
    for (const [k, v] of Object.entries(theme.vars)) {
      root.style.setProperty(k, v);
    }
    if (!theme.vars['--cm-secondary-fg']) {
      root.style.setProperty('--cm-secondary-fg', `color-mix(in srgb, ${fg} ${isLight ? '80%' : '85%'}, ${bg})`);
    }
    root.style.setProperty('--agy-ink-soft', `color-mix(in srgb, ${fg} 88%, ${bg})`);
    if (document.body) document.body.style.fontFamily = 'var(--vscode-font-family)';
  }

  const trustedHtml = new Set();
  const rawHtml = (str = '') => {
    const s = String(str ?? '');
    if (/[&<>"']/.test(s)) {
      if (trustedHtml.has(s)) {
        trustedHtml.delete(s);
      } else if (trustedHtml.size >= 10000) {
        trustedHtml.delete(trustedHtml.values().next().value);
      }
      trustedHtml.add(s);
    }
    return s;
  };
  const escapeRaw = (v) => String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const esc = (v) => rawHtml(window.AgyUI?.escHtml ? window.AgyUI.escHtml(v) : escapeRaw(v));
  const formatBadgeLabel = (raw) => {
    if (window.AgyUI?.formatBadgeLabel) return window.AgyUI.formatBadgeLabel(raw);
    return String(raw || '').trim().replace(/^(?!pid\b)(.)(.*)/i, (_, a, b) => a.toUpperCase() + b.toLowerCase());
  };
  const icon = (name, size = 14, cls = '') => rawHtml(
    window.AgyUI?.iconSvg
      ? window.AgyUI.iconSvg(name, size, cls)
      : `<svg width="${size}" height="${size}" viewBox="0 -960 960 960" fill="currentColor" aria-hidden="true"><path d="${ICONS[name] || ''}"/></svg>`,
  );
  const toHtml = (node) => {
    if (Array.isArray(node)) return node.map(toHtml).join('');
    if (node == null || typeof node !== 'object') {
      const s = String(node ?? '');
      return trustedHtml.has(s) ? s : escapeRaw(s);
    }
    return node.outerHTML ?? Array.from(node.childNodes || [], (c) => c.outerHTML ?? escapeRaw(c.textContent ?? '')).join('');
  };
  const html = (s, ...v) => rawHtml(s.reduce((acc, p, i) => acc + p + (i < v.length ? toHtml(v[i] ?? '') : ''), ''));
  const setHtml = (target, content) => {
    if (!target) return;
    if (Array.isArray(content)) {
      target.innerHTML = content.map(toHtml).join('');
      return;
    }
    target.innerHTML = typeof content === 'string' ? content : toHtml(content ?? '');
  };

  async function apiCall(path, body = {}) {
    const tok =
      (typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__?.token === 'string' &&
        window.__ANTIGRAVITY_SIDECAR_CONFIG__.token) ||
      getEffectiveSearchParams().get('token') ||
      window.__AGY_TOKEN__ ||
      '';
    if (tok) window.__AGY_TOKEN__ = tok;
    const cfgOrigin =
      typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__?.origin === 'string'
        ? window.__ANTIGRAVITY_SIDECAR_CONFIG__.origin.replace(/\/+$/, '')
        : '';
    const targetPath =
      !window.sidecar?.fetch &&
      window.location?.protocol === 'blob:' &&
      cfgOrigin &&
      typeof path === 'string' &&
      path.startsWith('/')
        ? `${cfgOrigin}${path}`
        : path;
    if (window.AgyUI?.apiCall) {
      return window.AgyUI.apiCall(
        targetPath,
        body,
        tok ? { headers: { 'X-Sidecar-Token': tok } } : undefined
      );
    }
    const fn = window.sidecar?.fetch || window.fetch.bind(window);
    const res = await fn(targetPath, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(tok ? { 'X-Sidecar-Token': tok } : {}),
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.ok === false) throw new Error(data?.error || `HTTP ${res.status}`);
    return data;
  }

  async function notifyAgent({
    message,
    severity = 'info',
    triggerTurn = true,
    cascadeId = '',
    conversationId = '',
    title = '',
    workspace = '',
  } = {}) {
    const p = getEffectiveSearchParams();
    const cfgConv =
      typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__?.conversationId === 'string'
        ? window.__ANTIGRAVITY_SIDECAR_CONFIG__.conversationId
        : '';
    const conv =
      cascadeId ||
      conversationId ||
      cm.activeConversationId ||
      window.sidecar?.conversationId ||
      cfgConv ||
      p.get('conversationId') ||
      '';
    let bridgeWs = cm.activeWorkspaceUri || window.sidecar?.workspace || '';
    if (!workspace && !bridgeWs && typeof window.sidecar?.getWorkspaceUris === 'function') {
      try {
        const uris = await window.sidecar.getWorkspaceUris();
        if (Array.isArray(uris) && typeof uris[0] === 'string' && uris[0]) {
          bridgeWs = uris[0];
          cm.activeWorkspaceUri = bridgeWs;
        }
      } catch {}
    }
    const ws = workspace || bridgeWs || p.get('workspace') || '';
    return cm.apiCall('/api/notify', {
      message: String(message || ''),
      severity,
      triggerTurn: Boolean(triggerTurn),
      ...(conv ? { conversationId: conv } : {}),
      ...(ws ? { workspace: ws } : {}),
      ...(title ? { title } : {}),
    });
  }

  function showToast(text, isError = false, durationMs = 4000) {
    if (typeof document === 'undefined') return;
    const isErr = isError === true || isError === 'error';
    if (window.AgyUI?.showToast) {
      if (!text) {
        document.querySelector?.('.agy-toast')?.remove?.();
        return;
      }
      // The kit (1.7+) announces the message from its own hidden live region.
      window.AgyUI.showToast(text, { error: isErr, durationMs });
      return;
    }
    let slot = document.getElementById?.('action-msg-slot');
    if (!slot && document.body?.appendChild && document.createElement) {
      slot = document.createElement('div');
      slot.id = 'action-msg-slot';
      document.body.appendChild(slot);
    }
    if (!slot) return;
    if (!slot.getAttribute?.('aria-live')) slot.setAttribute?.('aria-live', 'polite');
    if (typeof clearTimeout === 'function' && toastTimer) clearTimeout(toastTimer);
    setHtml(
      slot,
      text
        ? html`<div class="${isErr ? 'error-banner' : 'loading-state'} action-msg"${rawHtml(isErr ? ' role="alert"' : '')}>${esc(text)}</div>`
        : '',
    );
    if (text && typeof setTimeout === 'function' && durationMs > 0) {
      toastTimer = setTimeout(() => setHtml(slot, ''), durationMs);
    }
  }

  // Re-renders replace nodes through innerHTML, so focus is restored by a selector that finds the
  // same control again. Controls without an id are keyed by their tag, stable classes and data attributes.
  const FOCUS_KEY_ATTRS = [
    'data-subagent-id',
    'data-file-uri',
    'data-server',
    'data-terminal-id',
    'data-sidecar-id',
    'data-plugin-id',
    'data-action',
    'data-tab',
    'data-cost-group',
    'data-cost-view',
    'data-usage-lens',
    'data-cost-sort',
    'data-plan-style',
  ];
  const STATE_CLASSES = new Set(['active', 'active-subagent', 'open', 'on', 'spinning', 'disabled', 'strike', 'warn', 'danger']);
  const SAFE_NAV_SEGMENT_RE = /^[a-zA-Z0-9._@+-]+$/;
  function isSafeNavId(raw) {
    if (typeof raw !== 'string') return false;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.includes('..')) return false;
    const parts = trimmed.split('/');
    if (parts.length > 2) return false;
    return parts.every((seg) => SAFE_NAV_SEGMENT_RE.test(seg) && seg !== '.' && seg !== '..');
  }
  function pickSafeNavId(...candidates) {
    for (const c of candidates) {
      if (isSafeNavId(c)) return String(c).trim();
    }
    return '';
  }
  function isHangarHost() {
    try {
      const rawSearch = getEffectiveRawSearch();
      if (!rawSearch) return false;
      if (typeof URLSearchParams === 'function') {
        return new URLSearchParams(rawSearch).get('host') === 'hangar';
      }
      return /(?:^\?|&)host=hangar(?:&|$)/.test(rawSearch);
    } catch {
      return false;
    }
  }
  const cssIdent = (v) => (globalThis.CSS?.escape ? globalThis.CSS.escape(String(v)) : String(v).replace(/[^\w-]/g, (c) => `\\${c}`));
  const cssString = (v) => String(v).replace(/["\\]/g, (c) => `\\${c}`);
  function focusKeyOf(el) {
    if (!el?.tagName || (typeof document !== 'undefined' && el === document.body)) return '';
    if (el.id) return `#${cssIdent(el.id)}`;
    if (el.tagName === 'SUMMARY' || el.classList?.contains?.('checkpoint-summary')) {
      const idx = el.closest?.('[data-cp-index]')?.getAttribute?.('data-cp-index');
      const part = el.tagName === 'SUMMARY' ? '> summary' : '.checkpoint-summary';
      return idx ? `details[data-cp-index="${cssString(idx)}"] ${part}` : '';
    }
    const attrs = FOCUS_KEY_ATTRS.filter((a) => el.hasAttribute?.(a))
      .map((a) => `[${a}="${cssString(el.getAttribute(a))}"]`)
      .join('');
    if (!attrs) return '';
    const cls = Array.from(el.classList || [])
      .filter((c) => !STATE_CLASSES.has(c))
      .map((c) => `.${cssIdent(c)}`)
      .join('');
    return `${el.tagName.toLowerCase()}${cls}${attrs}`;
  }
  function restoreFocus(root, key) {
    if (!key || !root?.querySelector) return false;
    try {
      const target = root.querySelector(key);
      target?.focus?.({ preventScroll: true });
      return Boolean(target);
    } catch {
      return false;
    }
  }
  function captureTabScrolls(root) {
    const rootScrollTop = root?.scrollTop > 0 ? root.scrollTop : 0;
    const checkpoints = new Map();
    const boxes = new Map();
    if (!root?.querySelectorAll) return { rootScrollTop, checkpoints, boxes };
    root.querySelectorAll('.checkpoint-details[data-cp-index]').forEach((det) => {
      const box = det.querySelector('.checkpoint-summary');
      if (box && box.scrollTop > 0) checkpoints.set(det.getAttribute('data-cp-index'), box.scrollTop);
    });
    root.querySelectorAll('[data-scroll-id]').forEach((box) => {
      if (box.scrollTop > 0) boxes.set(box.getAttribute('data-scroll-id'), box.scrollTop);
    });
    return { rootScrollTop, checkpoints, boxes };
  }
  function restoreTabScrolls(root, saved) {
    if (!root || !saved) return;
    if (saved.rootScrollTop > 0) root.scrollTop = saved.rootScrollTop;
    if (!root.querySelector) return;
    saved.checkpoints?.forEach((scrollTop, idx) => {
      const box = root.querySelector(`.checkpoint-details[data-cp-index="${cssString(idx)}"] .checkpoint-summary`);
      if (box) box.scrollTop = scrollTop;
    });
    saved.boxes?.forEach((scrollTop, id) => {
      const box = root.querySelector(`[data-scroll-id="${cssString(id)}"]`);
      if (box) box.scrollTop = scrollTop;
    });
  }

  // A modal confirmation shaped like Antigravity's own: a question as the title, a short body,
  // Cancel and the action button, focus on the action button, a spinner while it runs, and an
  // inline role="alert" error. onConfirm throws to keep the dialog open with that error.
  function openConfirmDialog({ title, body = '', note = '', confirmLabel, onConfirm, returnFocusKey = '' }) {
    const host = document.getElementById?.('app') || document.body;
    if (!host?.appendChild) return null;
    document.getElementById?.('cm-dialog')?.remove?.();
    const dlg = document.createElement('dialog');
    dlg.id = 'cm-dialog';
    dlg.className = 'cm-dialog';
    dlg.setAttribute('aria-labelledby', 'cm-dialog-title');
    dlg.setAttribute('aria-describedby', 'cm-dialog-body');
    const actionLabel = (busy) => html`${busy ? icon('progress_activity', 14, 'cm-spin') : ''}<span>${confirmLabel}</span>`;
    setHtml(
      dlg,
      html`
        <h2 id="cm-dialog-title" class="cm-dialog-title">${title}</h2>
        <div id="cm-dialog-body" class="cm-dialog-body">
          ${body ? html`<p class="cm-dialog-quote">${body}</p>` : ''}
          ${note ? html`<p>${note}</p>` : ''}
        </div>
        <p class="cm-dialog-error" role="alert"></p>
        <div class="cm-dialog-actions">
          <button type="button" class="agy-btn agy-btn-secondary cm-dialog-btn" data-dialog="cancel">Cancel</button>
          <button type="button" class="agy-btn agy-btn-primary cm-dialog-btn" data-dialog="confirm" autofocus>${actionLabel(false)}</button>
        </div>
      `,
    );
    host.appendChild(dlg);
    const confirmBtn = dlg.querySelector('[data-dialog="confirm"]');
    const cancelBtn = dlg.querySelector('[data-dialog="cancel"]');
    const errorEl = dlg.querySelector('.cm-dialog-error');
    let busy = false;
    const setBusy = (on) => {
      busy = on;
      // aria-disabled, not disabled: a disabled button drops focus out of the dialog.
      for (const b of [confirmBtn, cancelBtn]) {
        if (on) b?.setAttribute?.('aria-disabled', 'true');
        else b?.removeAttribute?.('aria-disabled');
      }
      setHtml(confirmBtn, actionLabel(on));
    };
    const close = () => {
      if (dlg.open && typeof dlg.close === 'function') dlg.close();
      dlg.remove?.();
      restoreFocus(document, returnFocusKey);
    };
    dlg.addEventListener('cancel', (e) => {
      e.preventDefault?.();
      if (!busy) close();
    });
    dlg.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !busy && typeof dlg.showModal !== 'function') close();
    });
    dlg.addEventListener('click', (e) => {
      if (e.target !== dlg || busy || typeof dlg.getBoundingClientRect !== 'function') return;
      const r = dlg.getBoundingClientRect();
      const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      if (!inside) close();
    });
    cancelBtn?.addEventListener('click', () => {
      if (!busy) close();
    });
    confirmBtn?.addEventListener('click', async () => {
      if (busy) return;
      errorEl.textContent = '';
      setBusy(true);
      try {
        await onConfirm?.();
        close();
      } catch (err) {
        setBusy(false);
        errorEl.textContent = err?.message || 'Something went wrong. Try again.';
        confirmBtn.focus?.();
      }
    });
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', '');
    confirmBtn?.focus?.();
    return dlg;
  }

  // A collapsible drawer row. Antigravity's disclosures are real <button aria-expanded> elements.
  // The label and summary truncate with an ellipsis; below 340px the summary drops under the label.
  // label and summary may be plain text or trusted html; each gets a title so cut-off text is
  // recoverable on hover.
  const drawerToggleHtml = ({ id, controls, expanded = false, label, summary = '', summaryCls = '', extra = '' }) => html`
    <button
      type="button"
      id="${id}"
      class="breakdown-row collapsible-toggle"
      aria-expanded="${expanded ? 'true' : 'false'}"
      aria-controls="${controls}"
    >
      <span class="row-label muted">
        <span class="chevron ${expanded ? 'open' : ''}" aria-hidden="true">${icon('chevron_right', 14)}</span>
        <span title="${label}">${label}</span>
        ${extra}
      </span>
      <span class="row-tokens${summaryCls ? ` ${summaryCls}` : ''}" title="${summary}">${summary}</span>
    </button>
  `;

  // Antigravity's switch is the track itself: one button role="switch", named from outside
  // (aria-labelledby or aria-label). attrs is raw markup, so callers escape interpolated values.
  const switchHtml = ({ on = false, size = 'md', cls = '', attrs = '' } = {}) => rawHtml(
    `<button type="button" role="switch" aria-checked="${on ? 'true' : 'false'}" class="${
      ['agy-switch', size === 'sm' ? 'sm' : '', cls, on ? 'on' : ''].filter(Boolean).join(' ')
    }"${attrs ? ` ${attrs}` : ''}><span class="agy-switch-thumb"></span></button>`,
  );
  function setSwitch(el, on) {
    if (!el) return;
    if (window.AgyUI?.syncSwitchState) {
      window.AgyUI.syncSwitchState(el, on);
      return;
    }
    el.setAttribute?.('aria-checked', on ? 'true' : 'false');
    el.classList?.toggle?.('on', Boolean(on));
  }

  const POLL_FAST_MS = 1500;
  const POLL_IDLE_MS = 5000;
  const VISIBILITY_MESSAGE_TYPE = 'sidecar-visibility';
  const nextPollDelayMs = ({ isExecuting = false, activeTab = '' } = {}) => (
    isExecuting || activeTab === 'diagnostics' ? POLL_FAST_MS : POLL_IDLE_MS
  );
  const readHostVisibility = (d) => {
    if (window.AgyUI?.readHostVisibility) return window.AgyUI.readHostVisibility(d);
    return d?.type === VISIBILITY_MESSAGE_TYPE && typeof d?.payload?.visible === 'boolean' ? d.payload.visible : null;
  };
  function createVisibilityPoller(optionsOrFn = {}, maybeOpts = {}) {
    const opts = typeof optionsOrFn === 'function' ? { ...maybeOpts, onPoll: optionsOrFn } : optionsOrFn || {};
    if (window.AgyShell?.createVisibilityPoller) {
      return window.AgyShell.createVisibilityPoller({ autoStart: opts.autoStart !== false, ...opts });
    }
    let pollTimer = 0;
    let hostVisible = true;
    let inViewport = true;
    let running = false;
    let inFlight = null;
    let pendingWake = false;
    let observer = null;
    let attached = false;
    const isVisible = () => hostVisible && inViewport && !(typeof document !== 'undefined' && document.hidden);
    const clear = () => {
      if (pollTimer && typeof clearTimeout === 'function') clearTimeout(pollTimer);
      pollTimer = 0;
    };
    const schedule = () => {
      clear();
      if (!running || !isVisible() || typeof setTimeout !== 'function') return;
      pollTimer = setTimeout(tick, opts.getIntervalMs ? opts.getIntervalMs() : POLL_IDLE_MS);
    };
    const runPoll = () => {
      pendingWake = false;
      let res;
      try {
        res = opts.onPoll?.();
      } catch {
        schedule();
        return res;
      }
      if (res && typeof res.then === 'function') {
        const done = () => {
          if (inFlight === p) inFlight = null;
          if (pendingWake && running && isVisible()) {
            pendingWake = false;
            tick();
          } else {
            schedule();
          }
        };
        const p = res.then(done, done);
        inFlight = p;
        return p;
      }
      schedule();
      return res;
    };
    const tick = () => {
      pollTimer = 0;
      if (!running || !isVisible() || inFlight) return;
      runPoll();
    };
    const sync = () => {
      clear();
      if (!running) return;
      if (inFlight) {
        if (isVisible()) pendingWake = true;
        return;
      }
      if (isVisible()) tick();
    };
    const triggerNow = () => {
      clear();
      if (inFlight) {
        if (running && isVisible()) pendingWake = true;
        return inFlight;
      }
      return runPoll();
    };
    const onMessage = (e) => {
      if (!running || e?.source !== window.parent) return;
      opts.onHostMessage?.(e);
      const visible = readHostVisibility(e.data);
      if (visible !== null && visible !== hostVisible) {
        hostVisible = visible;
        sync();
      }
    };
    const attach = () => {
      if (attached) return;
      attached = true;
      if (typeof IntersectionObserver === 'function' && typeof document !== 'undefined' && document.documentElement && !observer) {
        observer = new IntersectionObserver((entries) => {
          const last = entries?.[entries.length - 1];
          if (!last || typeof last.isIntersecting !== 'boolean') return;
          if (last.isIntersecting !== inViewport) {
            inViewport = last.isIntersecting;
            sync();
          }
        });
        observer.observe(document.documentElement);
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('message', onMessage);
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', sync);
      }
    };
    const start = () => {
      if (running) return;
      running = true;
      attach();
      if (opts.immediate === false) schedule();
      else sync();
    };
    const stop = () => {
      running = false;
      pendingWake = false;
      clear();
      if (!attached) return;
      attached = false;
      observer?.disconnect?.();
      observer = null;
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('message', onMessage);
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', sync);
      }
    };
    if (opts.autoStart !== false) start();
    return { start, sync, stop, triggerNow, isVisible };
  }

  function newConversation() {
    if (typeof window !== 'undefined' && typeof window.AgyShell?.newConversation === 'function') {
      return window.AgyShell.newConversation();
    }
    if (typeof window !== 'undefined' && typeof window.sidecar?.ui?.newConversation === 'function') {
      window.sidecar.ui.newConversation();
      return true;
    }
    if (typeof window === 'undefined' || !window.parent || window.parent === window) return false;
    try {
      window.parent.postMessage({ type: 'new-conversation' }, '*');
      return true;
    } catch {
      return false;
    }
  }

  function toggleAuxPane(request) {
    if (typeof window !== 'undefined' && typeof window.AgyShell?.toggleAuxPane === 'function') {
      return window.AgyShell.toggleAuxPane(request);
    }
    if (typeof window !== 'undefined' && typeof window.sidecar?.ui?.toggleAuxPane === 'function') {
      window.sidecar.ui.toggleAuxPane(request);
      return true;
    }
    if (typeof window === 'undefined' || !window.parent || window.parent === window) return false;
    try {
      window.parent.postMessage({ type: 'toggle-aux-pane', payload: request ?? {} }, '*');
      return true;
    } catch {
      return false;
    }
  }

  async function downloadFile(opts = {}) {
    if (typeof window !== 'undefined' && typeof window.AgyShell?.downloadFile === 'function') {
      return window.AgyShell.downloadFile(opts);
    }
    if (typeof opts?.produce !== 'function') {
      return { ok: false, mode: 'failed', error: new Error('downloadFile requires a produce() function') };
    }
    try {
      const raw = await opts.produce();
      const filename = String(opts.filename || 'download').trim() || 'download';
      const mimeType = opts.mimeType || 'application/octet-stream';
      const BlobCtor = (typeof window !== 'undefined' && window.Blob) || (typeof Blob === 'function' ? Blob : null);
      const blob = raw && typeof raw === 'object' && typeof raw.size === 'number'
        ? raw
        : (BlobCtor ? new BlobCtor([String(raw ?? '')], { type: mimeType }) : null);
      if (blob && typeof window !== 'undefined' && typeof window.AgyUI?.openDownloadModal === 'function') {
        const modal = window.AgyUI.openDownloadModal({ ...opts, blob, filename });
        if (modal) return { ok: true, mode: 'fallback' };
      }
      const UrlApi = (typeof window !== 'undefined' && window.URL) || (typeof URL !== 'undefined' ? URL : null);
      if (blob && typeof UrlApi?.createObjectURL === 'function' && typeof document !== 'undefined' && document.createElement) {
        const objectUrl = UrlApi.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = filename;
        (document.body || document.documentElement)?.appendChild?.(link);
        try {
          link.click?.();
        } finally {
          link.remove?.();
        }
        if (typeof setTimeout === 'function') {
          const timer = setTimeout(() => UrlApi.revokeObjectURL?.(objectUrl), 10000);
          timer?.unref?.();
        }
        return { ok: true, mode: 'direct' };
      }
      return { ok: true, mode: 'fallback' };
    } catch (err) {
      return { ok: false, mode: 'failed', error: err instanceof Error ? err : new Error(String(err)) };
    }
  }

  async function copyText(text) {
    const value = String(text ?? '');
    const clip = (typeof navigator !== 'undefined' && navigator?.clipboard) || (typeof window !== 'undefined' && window.navigator?.clipboard);
    if (clip?.writeText) {
      try {
        await clip.writeText(value);
        return true;
      } catch {}
    }
    if (typeof document === 'undefined' || !document.createElement) return false;
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    if (ta.style) ta.style.cssText = 'position:fixed;opacity:0';
    document.body?.appendChild?.(ta);
    ta.select?.();
    const ok = Boolean(document.execCommand?.('copy'));
    ta.remove?.();
    return ok;
  }

  function showSavedPathToast(savedPath) {
    if (window.AgyUI?.showToast && window.AgyUI?.el) {
      const toast = window.AgyUI.showToast(`Saved ${savedPath}`, { durationMs: 6000 });
      if (toast && savedPath) {
        const copyPathBtn = window.AgyUI.el(
          'button',
          {
            type: 'button',
            className: 'agy-btn agy-btn-xs agy-btn-outline',
            dataset: { action: 'copy-export-path' },
            onClick: async () => {
              await copyText(savedPath);
              cm.showToast('Copied file path to clipboard', false, 2200);
            },
          },
          'Copy Path',
        );
        const closeBtn = toast.querySelector?.('.agy-toast-close') || null;
        toast.insertBefore(copyPathBtn, closeBtn);
      }
      return toast;
    }
    cm.showToast(`Saved ${savedPath}`, false, 5000);
    return null;
  }

  async function saveMarkdownAsDialog(safeName, safeBody) {
    const picker = typeof window !== 'undefined' ? window.showSaveFilePicker : null;
    if (typeof picker === 'function') {
      try {
        const handle = await picker.call(window, {
          suggestedName: safeName,
          types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md'] } }],
        });
        if (!handle) return { ok: true, cancelled: true };
        const writable = await handle.createWritable();
        await writable.write(safeBody);
        await writable.close();
        cm.showToast(`Saved ${handle.name || safeName}`, false, 3000);
        return { ok: true, mode: 'picker' };
      } catch (err) {
        if (err?.name === 'AbortError') return { ok: true, cancelled: true };
      }
    }
    const dl = await cm.downloadFile({
      filename: safeName,
      mimeType: 'text/markdown;charset=utf-8',
      title: 'Export Session Usage',
      produce: () => safeBody,
    });
    if (dl?.ok === false) {
      cm.showToast(dl.error?.message || 'Failed to save Markdown file', true);
    }
    return dl;
  }

  function openMarkdownExportMenu(anchorEl, getExportPayload) {
    if (!anchorEl || typeof getExportPayload !== 'function') return;
    if (typeof window?.AgyUI?.openContextMenu !== 'function') {
      const payload = getExportPayload();
      const body = String(payload?.content ?? '');
      if (body) {
        void copyText(body).then((ok) => {
          cm.showToast(ok ? 'Copied Markdown to clipboard' : 'Could not copy Markdown summary', false, 2200);
        });
      }
      return;
    }
    window.AgyUI.openContextMenu(anchorEl, [
      {
        id: 'save-as',
        icon: 'folder',
        label: 'Save As…',
        onClick: async () => {
          const payload = getExportPayload();
          const safeName = String(payload?.filename || 'session-usage.md');
          const safeBody = String(payload?.content ?? '');
          await saveMarkdownAsDialog(safeName, safeBody);
        },
      },
      {
        id: 'downloads',
        icon: 'download',
        label: 'Save to Downloads',
        onClick: async () => {
          try {
            const payload = getExportPayload();
            const safeName = String(payload?.filename || 'session-usage.md');
            const safeBody = String(payload?.content ?? '');
            const res = await cm.apiCall('/api/export', {
              filename: safeName,
              content: safeBody,
              mode: 'downloads',
              workspacePath: cm.activeWorkspaceUri || '',
            });
            if (res?.saved && res?.path) showSavedPathToast(res.path);
          } catch (err) {
            cm.showToast(err?.message || 'Failed to export to Downloads', true);
          }
        },
      },
      { separator: true },
      {
        id: 'copy-md',
        icon: 'content_copy',
        label: 'Copy as Markdown',
        onClick: async () => {
          const payload = getExportPayload();
          const safeBody = String(payload?.content ?? '');
          const ok = await copyText(safeBody);
          cm.showToast(ok ? 'Copied Markdown to clipboard' : 'Could not copy Markdown summary', false, 2200);
        },
      },
    ]);
  }

  const quotaLevel = (remainingPct) => (Number(remainingPct) < 10 ? 'danger' : Number(remainingPct) < 25 ? 'warn' : 'ok');

  function quotaRingHtml(remainingPct, size = 16, stroke = 2.2) {
    const pct = Math.max(0, Math.min(100, Math.round(Number(remainingPct) || 0)));
    const half = size / 2;
    const r = (size - stroke) / 2;
    const circ = 2 * Math.PI * r;
    const offset = circ * (1 - pct / 100);
    const lvl = quotaLevel(pct);
    return html`<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" class="cm-quota-ring" aria-hidden="true"><circle class="cm-ring-track" cx="${half}" cy="${half}" r="${r.toFixed(2)}" fill="none" stroke-width="${stroke}"></circle>${pct > 0 ? html`<circle class="cm-ring-arc ${lvl}" cx="${half}" cy="${half}" r="${r.toFixed(2)}" fill="none" stroke-width="${stroke}" stroke-linecap="round" stroke-dasharray="${circ.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"></circle>` : ''}</svg>`;
  }

  function extractQuotaResetShort(bucket = {}) {
    if (bucket?.resetLabel && bucket.resetLabel !== '—') return String(bucket.resetLabel);
    const m = String(bucket?.statusText || '').match(/resets\s+(.+)$/i);
    return m ? m[1].trim() : '';
  }

  function resolveUsagePoolCards(planUsage = {}, billing = {}) {
    const rawGroups = Array.isArray(planUsage.groups) ? planUsage.groups : [];
    const buildCard = (grp, isAct) => {
      const disp = String(grp?.displayName || '');
      const isGem = grp?.id === 'gemini' || /gemini/i.test(disp);
      const shortName = isGem ? 'Gemini' : (/claude|gpt/i.test(disp) ? 'Claude / GPT' : (disp || 'Models'));
      const fullName = disp || (isGem ? 'Gemini Models' : 'Claude & GPT Models');
      const fhObj = grp?.fiveHour || (isAct ? planUsage.fiveHour : null) || {};
      const wkObj = grp?.weekly || (isAct ? planUsage.weekly : null) || {};
      const fhPct = Math.max(0, Math.min(100, Math.round(Number(fhObj.effectivePct ?? fhObj.remainingPct ?? (isAct ? billing.fiveHourLeftPct : 100) ?? 100))));
      const wkPct = Math.max(0, Math.min(100, Math.round(Number(wkObj.remainingPct ?? (isAct ? billing.weeklyLeftPct : 100) ?? 100))));
      return {
        id: grp?.id || (isGem ? 'gemini' : 'other'),
        shortName,
        fullName,
        isActive: isAct,
        fhPct,
        wkPct,
        fhReset: extractQuotaResetShort(fhObj),
        wkReset: extractQuotaResetShort(wkObj),
      };
    };
    if (rawGroups.length > 0) {
      return rawGroups.map((g) => buildCard(g, Boolean(planUsage.activeGroupId && g?.id === planUsage.activeGroupId)));
    }
    if (!billing.hasQuotaGroup) return [];
    return [buildCard({ id: planUsage.activeGroupId || 'gemini', displayName: billing.groupName || planUsage.groupName || 'Gemini Models' }, true)];
  }

  function getSafeLocalStorage() {
    try {
      const desc = Object.getOwnPropertyDescriptor(window, 'localStorage');
      if (desc && 'value' in desc) return desc.value;
      if (typeof process !== 'undefined' && process?.versions?.node) return null;
      return window.localStorage || null;
    } catch {
      return null;
    }
  }

  function readPlanStylePref() {
    try {
      return getSafeLocalStorage()?.getItem?.('cm-plan-style') === 'rings' ? 'rings' : 'bars';
    } catch {
      return 'bars';
    }
  }

  function writePlanStylePref(style) {
    try {
      getSafeLocalStorage()?.setItem?.('cm-plan-style', style === 'rings' ? 'rings' : 'bars');
    } catch {
      /* ignore */
    }
  }

  const BREAKDOWN_TOP_LIMIT = 5;
  const BREAKDOWN_COLLAPSE_MIN = 7;
  const CALLS_COLLAPSE_MIN = 9;
  const CALLS_TOP_LIMIT = 6;
  const MODEL_GROUP_PALETTE = [
    'var(--chart-1)',
    'var(--chart-3)',
    'var(--chart-2)',
    'var(--chart-4)',
    'var(--chart-5)',
    'var(--chart-6)',
  ];
  const fmtBreakdownInt = (n) => Math.max(0, Math.round(Number(n) || 0)).toLocaleString('en-US');
  const fmtBreakdownCalls = (n) => `${fmtBreakdownInt(n)} ${Math.round(Number(n) || 0) === 1 ? 'call' : 'calls'}`;
  const fmtBreakdownTok = (n) => {
    const v = Math.max(0, Number(n) || 0);
    return v >= 999_950 ? `${(v / 1_048_576).toFixed(1)}M` : (v >= 1_000 ? `${(v / 1_000).toFixed(1)}k` : String(Math.round(v)));
  };
  const fmtBreakdownUsd = (n) => {
    const v = Math.max(0, Number(n) || 0);
    if (v <= 0) return '$0.00';
    return v < 0.01 ? `$${v.toFixed(3)}` : `$${v.toFixed(2)}`;
  };
  const fmtApproxBreakdownUsd = (usd) => (String(usd || '$0.00').startsWith('~') ? String(usd) : `~${usd || '$0.00'}`);

  function aggregateBreakdownByModel(breakdownRows = [], totalCostUsd = 0, creditUsdRate = 0.01) {
    const map = new Map();
    for (const r of Array.isArray(breakdownRows) ? breakdownRows : []) {
      const rawKey = String(r?.key || '');
      const sep = rawKey.indexOf('::');
      const agentName = sep >= 0 ? rawKey.slice(0, sep) : 'Main';
      const rawLabel = String(r?.label || '');
      const dotSep = rawLabel.lastIndexOf(' · ');
      const modelLabel = String(r?.modelFull || (dotSep >= 0 ? rawLabel.slice(dotSep + 3) : (rawLabel || 'Model')));
      const modelKey = String(r?.modelKey || (sep >= 0 ? rawKey.slice(sep + 2) : modelLabel)).toLowerCase();
      if (!map.has(modelKey)) {
        map.set(modelKey, {
          key: `model::${modelKey}`,
          label: modelLabel,
          agents: new Set(),
          calls: 0,
          tokens: 0,
          credits: 0,
          costUsd: 0,
          firstColor: r?.baseColor || r?.chartColor || '',
          rateTooltip: r?.rateTooltip || '',
        });
      }
      const b = map.get(modelKey);
      if (r?.modelFull) b.label = String(r.modelFull);
      b.agents.add(agentName);
      b.calls += Number(r?.calls || 0);
      b.tokens += Number(r?.tokens || 0);
      b.credits += Number(r?.credits || 0);
      b.costUsd += Number(r?.costUsd || 0);
      if (!b.firstColor && (r?.baseColor || r?.chartColor)) b.firstColor = r.baseColor || r.chartColor;
      if (!b.rateTooltip && r?.rateTooltip) b.rateTooltip = r.rateTooltip;
    }
    const sorted = [...map.values()].sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens || b.calls - a.calls);
    const denom = Number(totalCostUsd) > 0 ? Number(totalCostUsd) : sorted.reduce((s, b) => s + b.costUsd, 0);
    const totalTok = sorted.reduce((s, b) => s + b.tokens, 0);
    const usedColors = new Set();
    return sorted.map((b, idx) => {
      let chartColor = b.firstColor || MODEL_GROUP_PALETTE[0];
      if (sorted.length > 1 && usedColors.has(chartColor)) {
        chartColor = MODEL_GROUP_PALETTE.find((c) => !usedColors.has(c)) || MODEL_GROUP_PALETTE[idx % MODEL_GROUP_PALETTE.length];
      }
      usedColors.add(chartColor);
      const pctNum = denom > 0 ? (b.costUsd / denom) * 100 : (totalTok > 0 ? (b.tokens / totalTok) * 100 : 0);
      const creditsUsd = b.credits * creditUsdRate;
      return {
        key: b.key,
        label: b.label,
        agentCount: b.agents.size,
        calls: b.calls,
        formattedCalls: fmtBreakdownCalls(b.calls),
        tokens: b.tokens,
        formattedTokens: fmtBreakdownTok(b.tokens),
        credits: b.credits,
        formattedCreditsCost: `~${fmtBreakdownUsd(creditsUsd)}`,
        costUsd: b.costUsd,
        formattedCost: fmtBreakdownUsd(b.costUsd),
        sharePct: `${pctNum.toFixed(1)}%`,
        barPct: pctNum > 0 ? Math.max(0.8, pctNum) : 0,
        chartColor,
        rateTooltip: b.rateTooltip,
      };
    });
  }

  function buildCostBreakdownView(cost = {}, effLens = 'plan', uiState = {}) {
    const rawRows = Array.isArray(cost?.breakdownRows) ? cost.breakdownRows : [];
    const agentSet = new Set();
    let hasSubRow = false;
    for (const r of rawRows) {
      const k = String(r?.key || '');
      const sep = k.indexOf('::');
      const ag = sep >= 0 ? k.slice(0, sep) : 'Main';
      agentSet.add(ag);
      if (ag !== 'Main') hasSubRow = true;
    }
    const showGroupToggle = hasSubRow || agentSet.size > 1;
    const groupMode = showGroupToggle && uiState.costBreakdownGroup === 'models' ? 'models' : 'agents';
    const useAgentsCols = showGroupToggle && groupMode === 'agents';
    const modelRows = showGroupToggle
      ? aggregateBreakdownByModel(rawRows, cost?.totalCostUsd, cost?.billing?.creditUsdRate || 0.01)
      : rawRows;
    const activeRows = groupMode === 'models' ? modelRows : rawRows;
    const metaText = `${agentSet.size} ${agentSet.size === 1 ? 'agent' : 'agents'} · ${modelRows.length} ${modelRows.length === 1 ? 'model' : 'models'}`;
    const headerHtml = showGroupToggle
      ? html`<div class="cost-breakdown-hdr">
          <span class="cost-breakdown-meta">${esc(metaText)}</span>
          <div class="cost-sort-bar" role="group" aria-label="Group session breakdown">
            <button type="button" id="cost-group-agents" class="cost-sort-btn ${groupMode === 'agents' ? 'active' : ''}" data-cost-group="agents" aria-pressed="${groupMode === 'agents' ? 'true' : 'false'}">Agents</button>
            <button type="button" id="cost-group-models" class="cost-sort-btn ${groupMode === 'models' ? 'active' : ''}" data-cost-group="models" aria-pressed="${groupMode === 'models' ? 'true' : 'false'}">Models</button>
          </div>
        </div>`
      : '';
    const barHtml = activeRows
      .filter((r) => Number(r.costUsd) > 0 || Number(r.barPct) > 0)
      .map((r) => {
        const w = Math.max(0.8, Math.min(100, Number(r.barPct) || 0)).toFixed(2);
        return html`<div class="bar-segment" style="width:${w}%;background:${esc(r.chartColor)}" title="${esc(r.label)}: ${esc(r.sharePct)} (${esc(r.rateTooltip || '')})"></div>`;
      });
    const gridCls = useAgentsCols ? 'bd-agents-grid' : 'bd-models-grid';
    const midHdr = effLens === 'api' ? 'Est.' : 'Tokens';
    const tableHdrHtml = rawRows.length > 0
      ? html`<div class="${gridCls} bd-hdr-row">
          <span>${useAgentsCols ? 'Agent' : 'Model'}</span>
          ${useAgentsCols ? html`<span>Model</span>` : ''}
          <span class="bd-num">Calls</span>
          <span class="bd-num">${midHdr}</span>
          <span class="bd-num">Share</span>
        </div>`
      : '';
    const canCollapse = activeRows.length >= BREAKDOWN_COLLAPSE_MIN;
    const showAll = Boolean(uiState.costActorsShowAll);
    const visibleRows = canCollapse && !showAll ? activeRows.slice(0, BREAKDOWN_TOP_LIMIT) : activeRows;
    const rowItemsHtml = visibleRows.map((r) => {
      const rawLabel = String(r.label || '');
      const dotSep = rawLabel.lastIndexOf(' · ');
      const roleText = useAgentsCols && dotSep >= 0 ? rawLabel.slice(0, dotSep) : rawLabel;
      const modelText = useAgentsCols ? (dotSep >= 0 ? rawLabel.slice(dotSep + 3) : '') : '';
      const callNumStr = fmtBreakdownInt(r.calls);
      const callVerbose = r.formattedCalls || fmtBreakdownCalls(r.calls);
      const rowTokStr = r.formattedTokens || fmtBreakdownTok(r.tokens);
      const midVal = effLens === 'api' ? fmtApproxBreakdownUsd(r.formattedCost) : rowTokStr;
      const crTip = Number(r.credits) > 0 ? ` · -${fmtBreakdownInt(r.credits)} cr` : '';
      return html`<div class="breakdown-row ${gridCls}" title="${esc(rawLabel)} · ${esc(callVerbose)} · ${esc(fmtBreakdownInt(r.tokens))} tokens${esc(crTip)} · ${esc(r.rateTooltip || '')}">
        <div class="row-label"><span class="dot" ${rawHtml(`style="background:${esc(r.chartColor)}"`)}></span><span>${esc(roleText)}</span></div>
        ${useAgentsCols ? html`<div class="bd-model-cell">${esc(modelText)}</div>` : ''}
        <div class="bd-num">${esc(callNumStr)}</div>
        <div class="bd-num">${esc(midVal)}</div>
        <div class="bd-num">${esc(r.sharePct)}</div>
      </div>`;
    });
    let moreBtnHtml = '';
    if (canCollapse) {
      const hiddenRows = activeRows.slice(BREAKDOWN_TOP_LIMIT);
      const hiddenCount = hiddenRows.length;
      const noun = groupMode === 'models' ? (hiddenCount === 1 ? 'model' : 'models') : (hiddenCount === 1 ? 'agent' : 'agents');
      const hiddenCalls = hiddenRows.reduce((s, r) => s + Number(r?.calls || 0), 0);
      const hiddenTokens = hiddenRows.reduce((s, r) => s + Number(r?.tokens || 0), 0);
      const hiddenCost = hiddenRows.reduce((s, r) => s + Number(r?.costUsd || 0), 0);
      const denomCost = Number(cost?.totalCostUsd) > 0
        ? Number(cost.totalCostUsd)
        : activeRows.reduce((s, r) => s + Number(r?.costUsd || 0), 0);
      const hiddenShare = denomCost > 0 ? `${((hiddenCost / denomCost) * 100).toFixed(1)}%` : '0.0%';
      const hiddenMid = effLens === 'api' ? `~${fmtBreakdownUsd(hiddenCost)}` : fmtBreakdownTok(hiddenTokens);
      moreBtnHtml = showAll
        ? html`<button type="button" id="cost-actors-more-btn" class="bd-more-btn" aria-expanded="true" aria-controls="cost-breakdown-rows">
            <span class="row-label muted"><span class="chevron open" aria-hidden="true">${icon('chevron_right', 14)}</span><span>Show top ${BREAKDOWN_TOP_LIMIT}</span></span>
          </button>`
        : html`<button type="button" id="cost-actors-more-btn" class="bd-more-btn ${gridCls}" aria-expanded="false" aria-controls="cost-breakdown-rows">
            <span class="row-label muted"><span class="chevron" aria-hidden="true">${icon('chevron_right', 14)}</span><span>Show ${hiddenCount} more ${noun}</span></span>
            ${useAgentsCols ? html`<span></span>` : ''}
            <span class="bd-num">${esc(fmtBreakdownInt(hiddenCalls))}</span>
            <span class="bd-num">${esc(hiddenMid)}</span>
            <span class="bd-num">${esc(hiddenShare)}</span>
          </button>`;
    }
    const rowsHtml = canCollapse
      ? html`${tableHdrHtml}<div id="cost-breakdown-rows" class="cost-breakdown-rows">${rowItemsHtml}</div>${moreBtnHtml}`
      : html`${tableHdrHtml}${rowItemsHtml}`;
    return { headerHtml, barHtml, rowsHtml };
  }

  function renderPlanBurnPoolDrawer(pools = [], useRings = false, creditsIdleHtml = '') {
    const cardsHtml = pools.map((p) => {
      const badgeHtml = p.isActive
        ? html`<span class="agy-badge active"><span class="agy-badge-dot"></span>Active</span>`
        : html`<span class="cost-breakdown-meta">Idle</span>`;
      if (useRings) {
        const fhSub = p.fhReset ? (p.fhReset === 'now' ? 'Resets now' : `Resets in ${p.fhReset}`) : '—';
        const wkSub = p.wkReset ? (p.wkReset === 'now' ? 'Resets now' : `Resets in ${p.wkReset}`) : '—';
        return html`<div class="quota-group-card">
          <div class="quota-row"><span class="quota-label">${esc(p.fullName)}</span>${badgeHtml}</div>
          <div class="quota-ring-row"><div class="quota-ring-info"><span class="quota-ring-title">5-hour limit</span><span class="quota-meta">${esc(fhSub)}</span></div><div class="quota-ring-stat"><span>${esc(p.fhPct)}%</span>${quotaRingHtml(p.fhPct, 22, 2.6)}</div></div>
          <div class="quota-ring-row"><div class="quota-ring-info"><span class="quota-ring-title">Weekly limit</span><span class="quota-meta">${esc(wkSub)}</span></div><div class="quota-ring-stat"><span>${esc(p.wkPct)}%</span>${quotaRingHtml(p.wkPct, 22, 2.6)}</div></div>
        </div>`;
      }
      const fhMeta = `${p.fhPct}%${p.fhReset ? ` · ${p.fhReset}` : ''}`;
      const wkMeta = `${p.wkPct}%${p.wkReset ? ` · ${p.wkReset}` : ''}`;
      return html`<div class="quota-group-card">
        <div class="quota-row"><span class="quota-label">${esc(p.fullName)}</span>${badgeHtml}</div>
        <div class="quota-item"><div class="quota-row"><span class="quota-meta">5-hour limit</span><span class="quota-meta">${esc(fhMeta)}</span></div><div class="quota-track" aria-hidden="true"><div class="quota-fill ${quotaLevel(p.fhPct)}" style="width:${p.fhPct}%"></div></div></div>
        <div class="quota-item"><div class="quota-row"><span class="quota-meta">Weekly limit</span><span class="quota-meta">${esc(wkMeta)}</span></div><div class="quota-track" aria-hidden="true"><div class="quota-fill ${quotaLevel(p.wkPct)}" style="width:${p.wkPct}%"></div></div></div>
      </div>`;
    });
    return html`<div id="cost-plan-drawer" class="cost-plan-drawer"><div class="quota-groups-grid">${cardsHtml}</div>${creditsIdleHtml}</div>`;
  }

  function formatDrillValue(item = {}, turn = {}, effLens = 'plan', creditRate = 0.01, compact5h = false) {
    const itemCost = Number(item.totalCostUsd ?? item.costUsd ?? 0);
    if (effLens === 'api') return fmtApproxBreakdownUsd(item.formattedTotalCost || item.formattedCost);
    if (Number(item.credits) > 0) {
      const c = Math.max(0, Math.round(Number(item.credits) || 0));
      if (compact5h) return `-${c.toLocaleString('en-US')} cr`;
      const costStr = item.formattedCreditsCost || `~$${(c * creditRate).toFixed(c * creditRate < 0.01 ? 3 : 2)}`;
      return `-${c.toLocaleString('en-US')} cr (${costStr})`;
    }
    const ratio = Number(turn.totalCostUsd) > 0 ? itemCost / Number(turn.totalCostUsd) : 0;
    const app5h = typeof item.apportioned5hPct === 'number'
      ? item.apportioned5hPct
      : (turn.observed && Number(turn.delta5hPct) >= 0.005 && ratio > 0 ? Number(turn.delta5hPct) * ratio : null);
    if (Number(app5h) >= 0.005) {
      return compact5h ? `~-${Number(app5h).toFixed(2)}%` : `~-${Number(app5h).toFixed(2)}% 5h`;
    }
    return item.shareOfTurnPct || (ratio > 0 ? `${(ratio * 100).toFixed(1)}%` : '0.0%');
  }

  function renderCostPromptDrilldown(turn = {}, effLens = 'plan', creditRate = 0.01, callsShowAll = false) {
    const rounds = Array.isArray(turn.rounds) ? turn.rounds : [];
    const ariaLbl = `Prompt #${turn.turnNumber} breakdown`;
    const tokWordHtml = html`tok<span class="cm-tok-ext">ens</span>`;
    if (rounds.length > 0) {
      return html`<div class="cost-drilldown" data-scroll-id="cost-prompt-detail" tabindex="0" role="region" aria-label="${esc(ariaLbl)}">${rounds.map((rnd) => {
        const rndTok = rnd.formattedTotalTokens || fmtBreakdownTok(rnd.totalTokens);
        const mainTok = rnd.formattedMainTokens || fmtBreakdownTok(rnd.mainTokens);
        const subTok = rnd.formattedSubTokens || fmtBreakdownTok(rnd.subTokens);
        const callsLabel = fmtBreakdownCalls(rnd.totalCalls);
        return html`<div class="cost-round-row">
          <div class="cost-round-main">
            <span class="cost-round-label" title="${esc(rnd.label)}">${esc(rnd.label)}</span>
            <span class="cost-round-meta">${esc(callsLabel)} · ${esc(rndTok)} ${tokWordHtml}</span>
            <span class="cost-round-usd">${esc(formatDrillValue(rnd, turn, effLens, creditRate, false))}</span>
          </div>
          <div class="cost-round-narrow-meta">${esc(callsLabel)} · ${esc(rndTok)} ${tokWordHtml}</div>
          ${Number(rnd.subCalls) > 0 ? html`<div class="cost-round-sub">${esc(fmtBreakdownCalls(rnd.mainCalls))} main (${esc(mainTok)} ${tokWordHtml}) + ${esc(fmtBreakdownCalls(rnd.subCalls))} ${esc(rnd.subRole)} (${esc(subTok)} ${tokWordHtml})</div>` : ''}
        </div>`;
      })}</div>`;
    }
    const calls = Array.isArray(turn.calls) ? turn.calls : [];
    const subs = Array.isArray(turn.subagents) ? turn.subagents : [];
    const capCalls = calls.length >= CALLS_COLLAPSE_MIN;
    const visibleCalls = capCalls && !callsShowAll ? calls.slice(0, CALLS_TOP_LIMIT) : calls;
    const callsHdrHtml = calls.length > 0
      ? html`<div class="cost-call-grid cost-call-hdr">
          <span>#</span>
          <span>Model</span>
          <span class="bd-num">In</span>
          <span class="bd-num">Cache</span>
          <span class="bd-num">Out</span>
          <span class="bd-num">${effLens === 'api' ? 'Est.' : '5h'}</span>
        </div>`
      : '';
    const callRowsHtml = visibleCalls.map((c) => {
      const showLong = effLens === 'api' && Boolean(c.useLongContext);
      const modelText = showLong ? `${c.modelShort} >200k` : c.modelShort;
      const inS = c.formattedIn || fmtBreakdownTok(c.inTok);
      const caS = c.formattedCache || fmtBreakdownTok(c.cacheTok);
      const outS = c.formattedOut || fmtBreakdownTok(c.outTok);
      const fullVal = formatDrillValue(c, turn, effLens, creditRate, false);
      const cellVal = formatDrillValue(c, turn, effLens, creditRate, true);
      return html`<div class="cost-call-grid" title="Call ${esc(c.callNum)} · ${esc(inS)} in / ${esc(caS)} cache / ${esc(outS)} out · ${esc(fullVal)}">
        <span class="cost-call-num">${esc(c.callNum)}</span>
        <span class="${showLong ? 'cost-call-model warn' : 'cost-call-model'}">${esc(modelText)}</span>
        <span class="bd-num">${esc(inS)}</span>
        <span class="bd-num">${esc(caS)}</span>
        <span class="bd-num">${esc(outS)}</span>
        <span class="cost-call-val">${esc(cellVal)}</span>
      </div>`;
    });
    const moreCallsHtml = capCalls
      ? html`<button type="button" id="cost-calls-more-btn" class="bd-more-btn" aria-expanded="${callsShowAll ? 'true' : 'false'}">
          <span class="row-label muted"><span class="chevron ${callsShowAll ? 'open' : ''}" aria-hidden="true">${icon('chevron_right', 14)}</span><span>${callsShowAll ? `Show first ${CALLS_TOP_LIMIT} calls` : `Show ${calls.length - CALLS_TOP_LIMIT} more calls`}</span></span>
        </button>`
      : '';
    const subRowsHtml = subs.length > 0
      ? html`<div class="cost-sub-list">${subs.map((sub) => {
          const subCallsStr = fmtBreakdownCalls(sub.callCount);
          const subTokStr = sub.formattedTotalTokens || fmtBreakdownTok(sub.totalTokens);
          return html`<div class="cost-sub-dispatch">
            <div class="cost-sub-top">
              <span class="cost-sub-name"><span class="cost-sub-icon" aria-hidden="true">${icon('subdirectory_arrow_right', 12)}</span><span title="${esc(sub.label)}">${esc(sub.label)}</span></span>
              <span class="cost-call-usd">${esc(formatDrillValue(sub, turn, effLens, creditRate, false))}</span>
            </div>
            <div class="cost-sub-meta">${esc(sub.modelShort)} · ${esc(subCallsStr)} · ${esc(subTokStr)} ${tokWordHtml}</div>
          </div>`;
        })}</div>`
      : '';
    return html`<div class="cost-drilldown" data-scroll-id="cost-prompt-detail" tabindex="0" role="region" aria-label="${esc(ariaLbl)}">${callsHdrHtml}${callRowsHtml}${moreCallsHtml}${subRowsHtml}</div>`;
  }

  syncHostFrameAttr();
  Object.assign(cm, {
    ICONS,
    quotaLevel,
    quotaRingHtml,
    extractQuotaResetShort,
    resolveUsagePoolCards,
    readPlanStylePref,
    writePlanStylePref,
    aggregateBreakdownByModel,
    buildCostBreakdownView,
    renderPlanBurnPoolDrawer,
    renderCostPromptDrilldown,
    POLL_FAST_MS,
    POLL_IDLE_MS,
    nextPollDelayMs,
    VISIBILITY_MESSAGE_TYPE,
    readHostVisibility,
    createVisibilityPoller,
    newConversation,
    toggleAuxPane,
    downloadFile,
    copyText,
    showSavedPathToast,
    openMarkdownExportMenu,
    applyTheme,
    deriveCmVarsFromEditor,
    rawHtml,
    html,
    setHtml,
    toHtml,
    el: (...a) => window.AgyUI?.el?.(...a),
    clear: (e) => window.AgyUI?.clear?.(e),
    icon,
    iconSvg: icon,
    iconEl: (...a) => window.AgyUI?.iconEl?.(...a),
    esc,
    escapeHtml: esc,
    formatBadgeLabel,
    apiCall,
    mutateState: (a, p = {}) => cm.apiCall('/api/mutate', a && typeof a === 'object' ? a : { action: String(a || ''), payload: p }),
    notifyAgent,
    showToast,
    isSafeNavId,
    pickSafeNavId,
    getEffectiveSearchParams,
    isHangarHost,
    focusKeyOf,
    restoreFocus,
    captureTabScrolls,
    restoreTabScrolls,
    openConfirmDialog,
    drawerToggleHtml,
    switchHtml,
    setSwitch,
    formatTokens: (n) => (Number(n) >= 1000 ? `${(Number(n) / 1000).toFixed(1)}k` : String(Number(n) || 0)),
    formatPct: (n) => `${(Number(n) || 0).toFixed(1)}%`,
    formatRelativeReset: (str) => String(str || '—'),
    formatTimeShort: (ts) => (ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'),
    renderEmptyState: (msg) => html`<div class="empty-hint">${esc(msg)}</div>`,
  });
})();
