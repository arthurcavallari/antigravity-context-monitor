/** @fileoverview Renders the Usage, Allowance & Credits tab and handles Usage tab interactions. */
(function () {
  const cm = (window.ContextMonitor = window.ContextMonitor || {});
  const { esc, html, rawHtml, icon } = cm;

  const hasPct = (v) => Number(v) >= 0.005;
  const fmtInt = (n) => Math.max(0, Math.round(Number(n) || 0)).toLocaleString('en-US');
  const fmtNoun = (count, s, p) => `${fmtInt(count)} ${Math.round(Number(count) || 0) === 1 ? s : p}`;
  const fmtCalls = (count) => fmtNoun(count, 'call', 'calls');
  const fmtApprox = (usd) => (String(usd || '$0.00').startsWith('~') ? String(usd) : `~${usd || '$0.00'}`);
  const tokWord = () => html`tok<span class="cm-tok-ext">ens</span>`;
  const subWord = (count) => (Math.round(Number(count) || 0) === 1
    ? html`1 sub<span class="cm-sub-ext">agent</span>`
    : html`${esc(fmtInt(count))} sub<span class="cm-sub-ext">agents</span>`);
  const win5h = () => html`<span class="cm-u-short" aria-hidden="true">5h</span><span class="cm-u-long">5-hour</span>`;
  const winWk = () => html`<span class="cm-u-short" aria-hidden="true">wk</span><span class="cm-u-long">weekly</span>`;
  const fmtCompactTok = (n) => {
    const v = Math.max(0, Number(n) || 0);
    return v >= 999_950 ? `${(v / 1_048_576).toFixed(1)}M` : (v >= 1_000 ? `${(v / 1_000).toFixed(1)}k` : String(Math.round(v)));
  };
  const fmtCreditMetric = (credits, creditsCostStr, creditUsdRate = 0.01) => {
    const c = Math.max(0, Math.round(Number(credits) || 0));
    if (c <= 0) return '0 cr used';
    const costStr = creditsCostStr || `~$${(c * creditUsdRate).toFixed(c * creditUsdRate < 0.01 ? 3 : 2)}`;
    return `-${c.toLocaleString('en-US')} cr (${costStr})`;
  };

  function resolveBillingContext(cost = {}, data = {}) {
    if (cost.billing && typeof cost.billing === 'object') return cost.billing;
    const pu = data?.planUsage || {};
    const gid = String(pu.activeGroupId || '');
    const hasGroup = Array.isArray(pu.groups) ? pu.groups.some((g) => g?.id === gid) : Boolean(pu.fiveHour || pu.weekly);
    return {
      isCustom: Boolean(pu.customModel || data?.model?.isCustom),
      hasQuotaGroup: Boolean(gid && hasGroup),
      fiveHourLeftPct: Number(pu.fiveHour?.effectivePct ?? pu.fiveHour?.remainingPct ?? 100),
      weeklyLeftPct: Number(pu.weekly?.remainingPct ?? 100),
      formattedCreditsAvailable: String(pu.aiCredits?.formattedAvailable || '—'),
      useAiCredits: Boolean(pu.aiCredits?.useAiCredits),
      creditUsdRate: 0.01,
    };
  }

  function renderPromptItem(turn = {}, isExpanded = false, effLens = 'plan', sessionCostUsd = 0, creditRate = 0.01, callsShowAll = false) {
    const rounds = Array.isArray(turn.rounds) ? turn.rounds : [];
    const subs = Array.isArray(turn.subagents) ? turn.subagents : [];
    const callTitlePart = rounds.length > 0
      ? `${fmtCalls(turn.callCount)} (${rounds.length} rounds)`
      : (subs.length > 0 ? `${fmtCalls(turn.mainCallCount)} + ${fmtInt(subs.length)} ${subs.length === 1 ? 'subagent' : 'subagents'}` : fmtCalls(turn.mainCallCount));
    const callHtmlPart = rounds.length > 0
      ? html`${esc(`${fmtCalls(turn.callCount)} (${rounds.length} rounds)`)}`
      : (subs.length > 0 ? html`${esc(fmtCalls(turn.mainCallCount))} + ${subWord(subs.length)}` : html`${esc(fmtCalls(turn.mainCallCount))}`);
    const tokStr = turn.formattedTotalTokens || fmtCompactTok(turn.totalTokens);
    const tailParts = [];
    let topMetric = '';
    let topMetricCls = 'cost-prompt-usd';

    if (effLens === 'api') {
      topMetric = fmtApprox(turn.formattedTotalCost);
      if (turn.observed && hasPct(turn.delta5hPct)) tailParts.push(`-${Number(turn.delta5hPct).toFixed(2)}% 5h`);
    } else if (Number(turn.credits) > 0) {
      topMetric = fmtCreditMetric(turn.credits, turn.formattedCreditsCost, creditRate);
      topMetricCls = 'cost-prompt-usd warn';
      if (turn.observed) tailParts.push(hasPct(turn.delta5hPct) ? `-${Number(turn.delta5hPct).toFixed(2)}% 5h` : 'quota at 0%');
    } else if (turn.observed && hasPct(turn.delta5hPct)) {
      topMetric = `-${Number(turn.delta5hPct).toFixed(2)}% 5h`;
      if (hasPct(turn.deltaWeeklyPct)) tailParts.push(`-${Number(turn.deltaWeeklyPct).toFixed(2)}% wk`);
    } else if (turn.observed && hasPct(turn.deltaWeeklyPct)) {
      topMetric = `-${Number(turn.deltaWeeklyPct).toFixed(2)}% wk`;
    } else {
      const fbShare = sessionCostUsd > 0 ? `${((Number(turn.totalCostUsd || 0) / sessionCostUsd) * 100).toFixed(1)}%` : '0.0%';
      topMetric = turn.observed ? (turn.isPendingQuota ? 'sampling…' : '<0.01% 5h') : `${turn.shareOfSessionPct || fbShare} share`;
      topMetricCls = 'cost-prompt-usd muted';
    }

    const tailSuffix = tailParts.length > 0 ? ` · ${tailParts.join(' · ')}` : '';
    const line2Title = `${callTitlePart} · ${tokStr} tokens${tailSuffix}`;
    const line2Html = html`${callHtmlPart} · ${esc(tokStr)} ${tokWord()}${esc(tailSuffix)}`;
    const chipsHtml = [
      effLens === 'api' && turn.hasLongContext ? html`<span class="cm-attention-chip" title="Crossed 200k working memory long-context tier">&gt;200k</span>` : '',
      effLens === 'api' && Number(turn.credits) > 0 ? html`<span class="cm-attention-chip" title="Google One AI Credits overage consumed">-${esc(fmtInt(turn.credits))} cr</span>` : '',
    ].join('');
    return html`<div class="cost-prompt-item">
      <button type="button" id="cost-prompt-btn-${esc(turn.turnNumber)}" class="cost-prompt-btn" data-prompt-turn="${esc(turn.turnNumber)}" aria-expanded="${isExpanded ? 'true' : 'false'}">
        <span class="cost-prompt-top">
          <span class="cost-prompt-title-wrap"><span class="chevron ${isExpanded ? 'open' : ''}" aria-hidden="true">${icon('chevron_right', 14)}</span><span class="cost-prompt-title" title="#${esc(turn.turnNumber)} ${esc(turn.promptSnippet)}">#${esc(turn.turnNumber)} ${esc(turn.promptSnippet)}</span></span>
          <span class="${topMetricCls}">${esc(topMetric)}</span>
        </span>
        <span class="cost-prompt-sub"><span class="cost-prompt-meta" title="${esc(line2Title)}">${line2Html}</span>${chipsHtml ? html`<span class="cost-prompt-chips">${rawHtml(chipsHtml)}</span>` : ''}</span>
      </button>${isExpanded && cm.renderCostPromptDrilldown ? cm.renderCostPromptDrilldown(turn, effLens, creditRate, callsShowAll) : ''}
    </div>`;
  }

  function renderBillingStrip(cost = {}, data = {}, billing = {}, effLens = 'plan', uiState = {}) {
    const q = cost.quota || {};
    const crRate = billing.creditUsdRate || 0.01;
    if (effLens === 'api') {
      const titleText = billing.isCustom ? 'Custom API estimate' : 'Raw API equivalent';
      const crCostStr = cost.formattedCreditsCost || `~$${(Number(cost.totalCredits || 0) * crRate).toFixed(2)}`;
      const subText = billing.isCustom
        ? '$/1M list rates'
        : (Number(cost.totalCredits) > 0 ? `Not billed on plan · ${fmtInt(cost.totalCredits)} cr (${crCostStr}) spent` : 'Not billed on plan');
      return html`<div class="cost-billing-strip"><div class="cost-billing-row">
        <span class="cost-billing-label">${esc(titleText)} <span class="cost-billing-sub">· ${esc(subText)}</span></span>
        <span class="cost-billing-val">${esc(fmtApprox(cost.formattedTotalCost))}</span>
      </div></div>`;
    }
    let planValHtml = html`<span class="cost-billing-sub" title="Quota % was not live-sampled while this session ran">Not tracked</span>`;
    if (data?.session?.isSubagent) planValHtml = html`${esc(billing.fiveHourLeftPct === 0 ? 'Quota at 0%' : 'Counted in parent')}`;
    else if (q.observed && (hasPct(q.delta5hPct) || hasPct(q.deltaWeeklyPct))) {
      const parts = [hasPct(q.delta5hPct) ? html`-${esc(q.formatted5hDelta)} ${win5h()}` : null, hasPct(q.deltaWeeklyPct) ? html`-${esc(q.formattedWeeklyDelta)} ${winWk()}` : null].filter(Boolean);
      planValHtml = parts.length === 2 ? html`${parts[0]} · ${parts[1]}` : parts[0];
    } else if (billing.fiveHourLeftPct === 0) planValHtml = html`Quota at 0%`;
    else if (Number(cost.totalCredits) > 0) planValHtml = html`Plan + overage`;
    else if (data?.isExecuting) planValHtml = html`Sampling live…`;
    else if (q.observed) planValHtml = html`&lt;0.01% ${win5h()}`;

    const showCreditsWarn = Number(cost.totalCredits) > 0 || (billing.fiveHourLeftPct === 0 && billing.useAiCredits);
    const hasCreditsIdle = !showCreditsWarn && billing.formattedCreditsAvailable && billing.formattedCreditsAvailable !== '—';
    const crAvail = billing.formattedCreditsAvailable && billing.formattedCreditsAvailable !== '—' ? `${billing.formattedCreditsAvailable} cr left` : '';
    const pools = !billing.isCustom && cm.resolveUsagePoolCards ? cm.resolveUsagePoolCards(data?.planUsage || {}, billing) : [];
    const activePool = pools.find((p) => p.isActive) || pools[0] || null;
    const planOpen = Boolean(uiState.costPlanExpanded);
    const useRings = uiState.planUsageStyle === 'rings';
    const creditsIdleHtml = hasCreditsIdle ? html`<div class="cost-billing-row">
      <span class="cost-billing-sub">Google One AI Credits</span>
      <span class="cost-billing-sub">${esc(billing.formattedCreditsAvailable)} left · ${billing.useAiCredits ? 'Auto on' : 'Auto off'}</span>
    </div>` : '';
    const slimToggleHtml = activePool ? html`<button type="button" id="cost-plan-toggle" class="cost-plan-toggle" aria-expanded="${planOpen ? 'true' : 'false'}" aria-controls="cost-plan-drawer">
      <span class="cost-plan-toggle-lbl"><span class="chevron ${planOpen ? 'open' : ''}" aria-hidden="true">${icon('chevron_right', 14)}</span><span>${esc(activePool.shortName)} remaining</span></span>
      <span class="cost-plan-toggle-val">${esc(activePool.fhPct)}% 5h${activePool.fhReset ? ` (${esc(activePool.fhReset)})` : ''} · ${esc(activePool.wkPct)}% wk</span>
    </button>` : '';
    const drawerHtml = planOpen && pools.length > 0 && cm.renderPlanBurnPoolDrawer
      ? cm.renderPlanBurnPoolDrawer(pools, useRings, creditsIdleHtml)
      : '';
    return html`<div class="cost-billing-strip">
      <div class="cost-billing-row">
        <span class="cost-billing-label">Plan burn</span>
        <span class="cost-billing-val">${planValHtml}</span>
      </div>
      ${slimToggleHtml}
      ${drawerHtml}
      ${showCreditsWarn ? html`<div class="cost-billing-row credits">
        <span class="cost-billing-label warn">AI Credits overage${crAvail ? html` <span class="cost-billing-sub">· ${esc(crAvail)}</span>` : ''}</span>
        <span class="cost-billing-val warn">${esc(fmtCreditMetric(cost.totalCredits, cost.formattedCreditsCost, crRate))}</span>
      </div>` : ''}
    </div>`;
  }

  function formatRollupSummary(rollup = {}, effLens = 'plan', creditRate = 0.01) {
    if (effLens === 'api') return `Today ${fmtApprox(rollup.formattedTodayCost)} · 7d ${fmtApprox(rollup.formattedSevenDayCost)}`;
    const rows = Array.isArray(rollup.rows) ? rollup.rows : [];
    const todayRows = rows.filter((r) => r?.bucket === 'Today');
    const wk7d = rollup.sevenDayWeeklyDelta ?? rows.reduce((s, r) => s + (r?.observedQuota ? Number(r.deltaWeeklyPct || 0) : 0), 0);
    const wkToday = rollup.todayWeeklyDelta ?? todayRows.reduce((s, r) => s + (r?.observedQuota ? Number(r.deltaWeeklyPct || 0) : 0), 0);
    const cr7d = rollup.sevenDayCredits ?? rows.reduce((s, r) => s + Number(r?.totalCredits || 0), 0);
    const crToday = rollup.todayCredits ?? todayRows.reduce((s, r) => s + Number(r?.totalCredits || 0), 0);
    if (cr7d > 0 && hasPct(wk7d)) return `7d -${wk7d.toFixed(2)}% wk · ${fmtCreditMetric(cr7d, rollup.formattedSevenDayCreditsCost, creditRate)}`;
    if (cr7d > 0) return crToday > 0 ? `Today -${fmtInt(crToday)} cr · 7d ${fmtCreditMetric(cr7d, rollup.formattedSevenDayCreditsCost, creditRate)}` : `7d ${fmtCreditMetric(cr7d, rollup.formattedSevenDayCreditsCost, creditRate)}`;
    if (hasPct(wk7d)) {
      const hasPriorDays = Math.abs(wk7d - wkToday) >= 0.005;
      if (hasPct(wkToday) && hasPriorDays) return `Today -${wkToday.toFixed(2)}% wk · 7d -${wk7d.toFixed(2)}% wk`;
      return hasPct(wkToday) ? `Today -${wkToday.toFixed(2)}% wk` : `7d -${wk7d.toFixed(2)}% wk`;
    }
    const tok7d = rollup.formattedSevenDayTokens || fmtCompactTok(rollup.sevenDayTokens ?? rows.reduce((s, r) => s + Number(r?.tokens || 0), 0));
    const tokToday = rollup.formattedTodayTokens || fmtCompactTok(rollup.todayTokens ?? todayRows.reduce((s, r) => s + Number(r?.tokens || 0), 0));
    return html`Today ${esc(tokToday)} · 7d ${esc(tok7d)} ${tokWord()}`;
  }

  function sessionRowWeight(row = {}, effLens = 'plan') {
    const parsedUsd = Number(row.costUsd ?? (parseFloat(String(row.formattedCost || '').replace(/[^0-9.]/g, '')) || 0));
    if (effLens === 'api') return parsedUsd * 1_000_000 + Number(row.tokens || 0) * 1e-6;
    const wk = row.observedQuota ? Number(row.deltaWeeklyPct || 0) : 0;
    return wk * 1_000_000 + Number(row.totalCredits || 0) * 1_000 + parsedUsd * 10 + Number(row.tokens || 0) * 1e-9;
  }

  function renderSessionsPanel(rollup = {}, effLens = 'plan', crRate = 0.01, sortMode = 'latest') {
    const rawRows = Array.isArray(rollup.rows) ? rollup.rows : [];
    const rows = sortMode === 'cost' ? [...rawRows].sort((a, b) => sessionRowWeight(b, effLens) - sessionRowWeight(a, effLens)) : rawRows;
    const chatCount = Number(rollup.chatCount ?? rows.length);
    const listHtml = rows.length > 0
      ? html`<div id="cost-sessions-list" class="cost-sessions-list" data-scroll-id="cost-rollup">${rows.map((row) => {
          const hasWk = row.observedQuota && hasPct(row.deltaWeeklyPct);
          const rTokStr = row.formattedTokens || fmtCompactTok(row.tokens);
          const isMutedPlan = !row.isCustom && effLens !== 'api' && Number(row.totalCredits) <= 0 && !hasWk;
          const rTip = isMutedPlan ? (row.observedQuota ? 'Live-sampled weekly quota burn under 0.01%' : 'Quota % was not live-sampled while this session ran') : '';
          const rFallback = row.observedQuota ? html`&lt;0.01% wk` : html`Not tracked`;
          const rPrimary = effLens === 'api' || row.isCustom
            ? html`${esc(fmtApprox(row.formattedCost))}`
            : (Number(row.totalCredits) > 0 ? html`-${esc(fmtInt(row.totalCredits))} cr` : (hasWk ? html`-${esc(row.formattedWeeklyDelta)} wk` : rFallback));
          const rSub = row.isCustom
            ? html`BYOM`
            : (effLens === 'api'
              ? (hasWk ? html`-${esc(row.formattedWeeklyDelta)} wk` : html`${esc(rTokStr)} ${tokWord()} · plan eq`)
              : (Number(row.totalCredits) > 0 ? html`${esc(row.formattedCreditsCost || '')}` : html`${esc(rTokStr)} ${tokWord()}`));
          return html`<div class="cost-rollup-row">
            <div class="cost-rollup-info"><span class="cost-rollup-title" title="${esc(row.title)}">${esc((row.isActive ? '• ' : '') + row.title)}</span><span class="cost-rollup-meta">${esc(row.modelLabel)} · ${esc(row.bucket)}</span></div>
            <div class="cost-rollup-nums"><span class="cost-rollup-usd ${isMutedPlan ? 'muted' : ''}"${rTip ? rawHtml(` title="${esc(rTip)}"`) : ''}>${rPrimary}</span><span class="cost-rollup-wk">${rSub}</span></div>
          </div>`;
        })}</div>`
      : html`<div class="empty-hint">No 7-day session history recorded yet.</div>`;
    return html`<div class="cost-sessions-summary">
      <span class="cost-breakdown-meta">7-day burn across ${esc(chatCount)} ${chatCount === 1 ? 'session' : 'sessions'}</span>
      <span class="cost-sessions-total">${formatRollupSummary(rollup, effLens, crRate)}</span>
    </div>${listHtml}`;
  }

  function renderCostTab(data, uiState = {}) {
    const session = data?.session || null;
    const bannerHtml = cm.renderSubagentBanner ? cm.renderSubagentBanner(session) : '';
    const cost = data?.cost || null;
    const turns = Array.isArray(cost?.turns) ? cost.turns : [];
    if ((data?.newConversation && !session) || !cost || (cost.callCount === 0 && turns.length === 0)) {
      return html`${bannerHtml}<div class="empty-hint">No model calls recorded yet. Usage and allowance appear after the first turn.</div>`;
    }
    const billing = resolveBillingContext(cost, data);
    const crRate = billing.creditUsdRate || 0.01;
    const effLens = billing.isCustom ? 'api' : (uiState.usageLens === 'api' ? 'api' : 'plan');
    const durSuffix = cost.durationFormatted ? ` · ${cost.durationFormatted}` : '';
    const lensToggleHtml = billing.isCustom ? '' : html`<div class="cost-sort-bar" role="group" aria-label="Billing lens">
      <button type="button" id="usage-lens-plan" class="cost-sort-btn ${effLens === 'plan' ? 'active' : ''}" data-usage-lens="plan" aria-pressed="${effLens === 'plan' ? 'true' : 'false'}">Plan</button>
      <button type="button" id="usage-lens-api" class="cost-sort-btn ${effLens === 'api' ? 'active' : ''}" data-usage-lens="api" aria-pressed="${effLens === 'api' ? 'true' : 'false'}" title="Show hypothetical public $/1M list-price equivalent">API $</button>
    </div>`;

    const { headerHtml: breakdownHdrHtml, barHtml, rowsHtml } = cm.buildCostBreakdownView
      ? cm.buildCostBreakdownView(cost, effLens, uiState)
      : { headerHtml: '', barHtml: '', rowsHtml: '' };

    const exactTokTitle = `Uncached in: ${fmtInt(cost.inputTokens)} · Cache read: ${fmtInt(cost.cacheReadTokens)} · Output: ${fmtInt(cost.outputTokens)}`;
    const totTokStr = cost.formattedTotalTokens || fmtCompactTok(cost.totalTokens);
    const inTokStr = cost.formattedInputTokens || fmtCompactTok(cost.inputTokens);
    const cacheTokStr = cost.formattedCacheReadTokens || fmtCompactTok(cost.cacheReadTokens);
    const outTokStr = cost.formattedOutputTokens || fmtCompactTok(cost.outputTokens);
    const rollup = cost.rollup || { chatCount: 0, rows: [] };
    const sessionCount = Number(rollup.chatCount ?? (rollup.rows?.length || 0));
    const detailView = uiState.costDetailView === 'sessions' ? 'sessions' : 'prompts';
    const sortMode = uiState.costPromptSort === 'cost' ? 'cost' : 'latest';
    const sortedTurns = [...turns].sort((a, b) => (sortMode === 'cost' && b.totalCostUsd !== a.totalCostUsd ? b.totalCostUsd - a.totalCostUsd : b.turnNumber - a.turnNumber));
    const defaultOpenTurn = turns.length === 1 && Array.isArray(turns[0]?.rounds) && turns[0].rounds.length > 0 ? turns[0].turnNumber : null;
    const activeTurn = uiState.expandedCostTurn !== undefined && uiState.expandedCostTurn !== null ? uiState.expandedCostTurn : (uiState.expandedCostTurn === false ? null : defaultOpenTurn);

    const detailBodyHtml = detailView === 'sessions'
      ? renderSessionsPanel(rollup, effLens, crRate, sortMode)
      : html`<div id="cost-prompts-scroll" class="cost-prompts-scroll" data-scroll-id="cost-prompts">${sortedTurns.map((t) => renderPromptItem(t, activeTurn === t.turnNumber, effLens, Number(cost.totalCostUsd || 0), crRate, Boolean(uiState.costCallsShowAll)))}</div>`;

    return html`
      ${bannerHtml}
      <div class="cost-usage-layout">
        <div class="cost-summary-col">
          <div class="cost-session-hdr">
            <h3 class="plan-title" title="${esc(cost.timeWindow || 'Active session')}">Session<span class="cost-session-sub"> · ${esc(cost.formattedCalls || fmtCalls(cost.callCount))}${esc(durSuffix)}</span></h3>
            <div class="cost-session-right">${lensToggleHtml}<button type="button" id="cost-export-md-btn" class="agy-icon-btn cost-export-btn" aria-label="Export session usage markdown" title="Export Markdown…">${icon('download', 14)}</button></div>
          </div>
          ${renderBillingStrip(cost, data, billing, effLens, uiState)}
          ${breakdownHdrHtml}
          <div class="segmented-bar">${barHtml}</div>
          <div class="breakdown-list">
            ${rowsHtml}
            <div class="cost-token-line" title="${esc(exactTokTitle)}"><span>${esc(totTokStr)} total ${tokWord()}</span><span>${esc(inTokStr)} in</span><span>${esc(cacheTokStr)} cached (${esc(cost.cacheHitPct ?? 0)}%)</span><span>${esc(outTokStr)} out</span></div>
          </div>
        </div>
        <div class="section-divider cost-split-divider"></div>
        <div class="cost-detail-col">
          <div class="cost-detail-hdr">
            <h3 class="plan-title cm-sr-only">${detailView === 'sessions' ? `Sessions (${esc(sessionCount)})` : `Prompts (${esc(turns.length)})`}</h3>
            <div class="cost-sort-bar" role="group" aria-label="Usage detail view">
              <button type="button" id="cost-view-prompts" class="cost-sort-btn ${detailView === 'prompts' ? 'active' : ''}" data-cost-view="prompts" aria-pressed="${detailView === 'prompts' ? 'true' : 'false'}">Prompts (${esc(turns.length)})</button>
              <button type="button" id="cost-view-sessions" class="cost-sort-btn ${detailView === 'sessions' ? 'active' : ''}" data-cost-view="sessions" aria-pressed="${detailView === 'sessions' ? 'true' : 'false'}">Sessions (${esc(sessionCount)})</button>
            </div>
            <div class="cost-sort-bar" role="group" aria-label="${detailView === 'sessions' ? 'Sort sessions' : 'Sort prompts'}">
              <button type="button" id="cost-sort-latest" class="cost-sort-btn ${sortMode === 'latest' ? 'active' : ''}" data-cost-sort="latest" aria-pressed="${sortMode === 'latest' ? 'true' : 'false'}">${detailView === 'sessions' ? 'Recent' : 'Latest'}</button>
              <button type="button" id="cost-sort-cost" class="cost-sort-btn ${sortMode === 'cost' ? 'active' : ''}" data-cost-sort="cost" aria-pressed="${sortMode === 'cost' ? 'true' : 'false'}">Heaviest</button>
            </div>
          </div>
          ${detailBodyHtml}
        </div>
      </div>
    `;
  }

  function buildExportFilename(sessionTitle = '') {
    const slug = String(sessionTitle || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
    return slug ? `${slug}-usage.md` : 'session-usage.md';
  }

  function handleCostClick(target, state, render) {
    const rerender = () => {
      render();
      return true;
    };
    const lensBtn = target.closest('[data-usage-lens]');
    if (lensBtn) {
      state.usageLens = lensBtn.getAttribute('data-usage-lens') === 'api' ? 'api' : 'plan';
      return rerender();
    }
    if (target.closest('#cost-plan-toggle')) {
      state.costPlanExpanded = !state.costPlanExpanded;
      return rerender();
    }
    const groupBtn = target.closest('[data-cost-group]');
    if (groupBtn) {
      state.costBreakdownGroup = groupBtn.getAttribute('data-cost-group') === 'models' ? 'models' : 'agents';
      return rerender();
    }
    if (target.closest('#cost-actors-more-btn')) {
      state.costActorsShowAll = !state.costActorsShowAll;
      return rerender();
    }
    const viewBtn = target.closest('[data-cost-view]');
    if (viewBtn) {
      state.costDetailView = viewBtn.getAttribute('data-cost-view') === 'sessions' ? 'sessions' : 'prompts';
      return rerender();
    }
    const sortBtn = target.closest('[data-cost-sort]');
    if (sortBtn) {
      state.costPromptSort = sortBtn.getAttribute('data-cost-sort') === 'cost' ? 'cost' : 'latest';
      return rerender();
    }
    if (target.closest('#cost-calls-more-btn')) {
      state.costCallsShowAll = !state.costCallsShowAll;
      return rerender();
    }
    const promptBtn = target.closest('[data-prompt-turn]');
    if (promptBtn) {
      const turnNum = Number(promptBtn.getAttribute('data-prompt-turn'));
      const turns = state.latestData?.cost?.turns || [];
      const autoOpen = turns.length === 1 && turns[0]?.rounds?.length > 0 ? turns[0].turnNumber : null;
      const current = state.expandedCostTurn === null || state.expandedCostTurn === undefined ? autoOpen : state.expandedCostTurn;
      state.expandedCostTurn = current === turnNum ? false : turnNum;
      state.costCallsShowAll = false;
      return rerender();
    }
    const exportBtn = target.closest('#cost-export-md-btn');
    if (!exportBtn) return false;
    cm.openMarkdownExportMenu?.(exportBtn, () => ({
      filename: buildExportFilename(state.latestData?.session?.title),
      content: String(state.latestData?.cost?.markdownReport || ''),
    }));
    return true;
  }

  Object.assign(cm, { renderCostTab, handleCostClick });
})();
