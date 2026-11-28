import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { parseHTML } from 'linkedom';
import { buildAgyUiJs } from 'antigravity-sidecar-kit';

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const UI_SCRIPTS = [
  'core.js',
  'components/subagent-drawer.js',
  'components/context-drawers.js',
  'components/context-tab.js',
  'components/cost-tab.js',
  'components/mcp-budgets-tab.js',
  'components/diagnostics-tab.js',
];

const HOSTILE = '<img src=x onerror="alert(1)">';
const HOSTILE_ESCAPED = '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;';

function loadDom({ withKit = false } = {}) {
  const { window, document, HTMLElement, Element, customElements, CustomEvent } = parseHTML(
    '<!doctype html><html><body><div id="app"></div></body></html>'
  );
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  Object.defineProperty(window, 'location', { value: { search: '' }, configurable: true });
  for (const key of ['AgyUI', 'AgyShell', 'ContextMonitor']) window[key] = undefined;
  let copiedText = '';
  const navigator = {
    clipboard: {
      writeText: async (txt) => {
        copiedText = txt;
      },
    },
  };
  Object.defineProperty(window, 'navigator', { value: navigator, configurable: true });
  const ctx = vm.createContext({
    window,
    document,
    navigator,
    HTMLElement,
    Element,
    customElements,
    CustomEvent,
    URLSearchParams,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  if (withKit) {
    vm.runInContext(buildAgyUiJs(['core', 'tabs', 'overlays', 'controls', 'surfaces']), ctx, { filename: 'ui.js' });
  }
  for (const rel of UI_SCRIPTS) {
    vm.runInContext(readFileSync(join(UI_DIR, rel), 'utf8'), ctx, { filename: rel });
  }
  return {
    ctx,
    window,
    document,
    navigator,
    cm: window.ContextMonitor,
    appRoot: document.getElementById('app'),
    getCopiedText: () => copiedText,
  };
}

function sampleTelemetry(overrides = {}) {
  return {
    isExecuting: false,
    session: { cascadeId: 'root-1', title: `Session ${HOSTILE}`, isSubagent: false },
    model: { badgeLabel: 'Orchestrator (Carbon)' },
    context: {
      totalUsedTokens: 175_849,
      formattedUsed: '175.8k',
      formattedCeiling: '256k',
      formattedUsedPct: '68.7%',
      categories: [],
    },
    subagents: {
      rootCascadeId: 'root-1',
      totalCount: 1,
      runningCount: 0,
      totalSteps: 14,
      subagentCredits: 0,
      formattedSubagentCost: '$0.02',
      formattedSubagentCreditsCost: '',
      isCustomSession: false,
      items: [
        {
          cascadeId: 'sub-1',
          parentConversationId: 'root-1',
          nestingDepth: 1,
          title: `Researcher ${HOSTILE}`,
          modelBadge: '3.8 Flash',
          stepCount: 14,
          consumedCredits: 0,
          formattedCost: '$0.02',
          formattedCreditsCost: '',
        },
      ],
    },
    planUsage: { aiCredits: { useAiCredits: true } },
    turnInsights: {},
    cost: {
      callCount: 18,
      formattedCalls: '18 calls',
      durationFormatted: '17m',
      timeWindow: '14:04:12 – 14:21:08',
      inputTokens: 190_800,
      cacheReadTokens: 1_700_000,
      outputTokens: 21_600,
      totalTokens: 1_912_400,
      cacheHitPct: 90,
      formattedInputTokens: '190.8k',
      formattedCacheReadTokens: '1.70M',
      formattedOutputTokens: '21.6k',
      formattedTotalTokens: '1.91M',
      totalCostUsd: 0.74,
      formattedTotalCost: '$0.74',
      formattedSubagentCost: '$0.02',
      totalCredits: 0,
      totalCreditsCostUsd: 0,
      formattedCreditsCost: '~$0.00',
      billing: {
        isCustom: false,
        hasQuotaGroup: true,
        groupName: 'Gemini Models',
        fiveHourLeftPct: 68,
        weeklyLeftPct: 82,
        creditsAvailable: 5589,
        formattedCreditsAvailable: '5,589',
        useAiCredits: false,
        creditUsdRate: 0.01,
      },
      quota: {
        observed: true,
        delta5hPct: 1.89,
        deltaWeeklyPct: 0.3,
        formatted5hDelta: '1.89%',
        formattedWeeklyDelta: '0.30%',
      },
      breakdownRows: [
        {
          key: 'Main::carbon',
          label: `Main · Carbon ${HOSTILE}`,
          calls: 6,
          formattedCalls: '6 calls',
          tokens: 1_200_000,
          formattedTokens: '1.20M',
          credits: 0,
          formattedCreditsCost: '~$0.00',
          costUsd: 0.5,
          formattedCost: '$0.50',
          sharePct: '67.6%',
          barPct: 67.6,
          chartColor: 'var(--chart-1)',
          rateTooltip: '$2 in / $0.2 cache / $12 out per 1M',
        },
        {
          key: 'Researcher::flash',
          label: 'Researcher · Flash',
          calls: 1,
          formattedCalls: '1 call',
          tokens: 712_400,
          formattedTokens: '712.4k',
          credits: 0,
          formattedCreditsCost: '~$0.00',
          costUsd: 0.24,
          formattedCost: '$0.24',
          sharePct: '32.4%',
          barPct: 32.4,
          chartColor: 'var(--chart-4)',
          rateTooltip: '$0.3 in / $0.03 cache / $2.5 out per 1M',
        },
      ],
      rollup: {
        chatCount: 2,
        todayCostUsd: 0.82,
        sevenDayCostUsd: 4.92,
        formattedTodayCost: '$0.82',
        formattedSevenDayCost: '$4.92',
        todayCredits: 0,
        sevenDayCredits: 0,
        formattedTodayCreditsCost: '~$0.00',
        formattedSevenDayCreditsCost: '~$0.00',
        todayTokens: 1_912_400,
        sevenDayTokens: 8_400_000,
        formattedTodayTokens: '1.91M',
        formattedSevenDayTokens: '8.40M',
        todayWeeklyDelta: 0.3,
        sevenDayWeeklyDelta: 2.1,
        formattedTodayWeeklyDelta: '0.30%',
        formattedSevenDayWeeklyDelta: '2.10%',
        observedWeeklyCount: 1,
        rows: [
          {
            cascadeId: 'root-1',
            title: `Active ${HOSTILE}`,
            modelLabel: 'Orchestrator (Carbon)',
            bucket: 'Today',
            isActive: true,
            tokens: 1_912_400,
            formattedTokens: '1.91M',
            totalCredits: 0,
            formattedCreditsCost: '~$0.00',
            formattedCost: '$0.74',
            observedQuota: true,
            deltaWeeklyPct: 0.3,
            formattedWeeklyDelta: '0.30%',
          },
          {
            cascadeId: 'old-2',
            title: 'Retro Chat',
            modelLabel: 'Claude Sonnet',
            bucket: '2d ago',
            isActive: false,
            tokens: 6_487_600,
            formattedTokens: '6.49M',
            totalCredits: 0,
            formattedCreditsCost: '~$0.00',
            formattedCost: '$4.18',
            observedQuota: false,
            deltaWeeklyPct: null,
            formattedWeeklyDelta: '',
          },
        ],
      },
      turns: [
        {
          turnNumber: 1,
          promptSnippet: `Audit RPCs ${HOSTILE}`,
          callCount: 2,
          mainCallCount: 1,
          totalTokens: 278_000,
          formattedTotalTokens: '278.0k',
          totalCostUsd: 0.15,
          formattedTotalCost: '$0.15',
          shareOfSessionPct: '20.3%',
          credits: 0,
          formattedCreditsCost: '~$0.00',
          hasLongContext: false,
          observed: true,
          isPendingQuota: false,
          delta5hPct: 0.42,
          deltaWeeklyPct: 0.07,
          rounds: [],
          calls: [
            {
              callNum: 1,
              modelShort: 'Carbon',
              useLongContext: false,
              credits: 0,
              formattedCreditsCost: '~$0.00',
              shareOfTurnPct: '86.7%',
              apportioned5hPct: 0.36,
              formattedIn: '24.9k',
              formattedCache: '0',
              formattedOut: '962',
              formattedCost: '$0.06',
            },
          ],
          subagents: [
            {
              cascadeId: 'sub-1',
              label: `Researcher ${HOSTILE}`,
              modelShort: 'Flash',
              callCount: 1,
              credits: 0,
              formattedCreditsCost: '~$0.00',
              shareOfTurnPct: '13.3%',
              apportioned5hPct: 0.06,
              formattedTotalTokens: '177.9k',
              formattedCost: '$0.02',
            },
          ],
        },
        {
          turnNumber: 2,
          promptSnippet: 'Design subagent rollup',
          callCount: 2,
          mainCallCount: 2,
          totalTokens: 584_000,
          formattedTotalTokens: '584.0k',
          totalCostUsd: 0.59,
          formattedTotalCost: '$0.59',
          shareOfSessionPct: '79.7%',
          credits: 14,
          formattedCreditsCost: '~$0.14',
          hasLongContext: true,
          observed: false,
          isPendingQuota: false,
          delta5hPct: null,
          deltaWeeklyPct: null,
          rounds: [],
          calls: [
            {
              callNum: 1,
              modelShort: 'Carbon',
              useLongContext: true,
              credits: 14,
              formattedCreditsCost: '~$0.14',
              shareOfTurnPct: '100.0%',
              apportioned5hPct: null,
              formattedIn: '18.4k',
              formattedCache: '197.1k',
              formattedOut: '1.8k',
              formattedCost: '$0.59',
            },
          ],
          subagents: [],
        },
      ],
      markdownReport: '### Session Usage Summary\n\n- Total Production Tokens (`Main + Researcher`): **1,912,400**',
    },
    ...overrides,
  };
}

test('3-tab bar + header #diagnostics-btn keeps Plan usage (Bars default + Rings toggle) in Context while renderCostTab renders Slim Plan burn, Prompts | Sessions switcher, and API $ lens', () => {
  const { cm } = loadDom();
  const data = sampleTelemetry({
    planUsage: {
      activeGroupId: 'gemini',
      groups: [
        {
          id: 'gemini',
          displayName: 'Gemini Models',
          fiveHour: { remainingPct: 37, effectivePct: 37, resetLabel: '1h 27m', statusText: '37% · resets 1h 27m' },
          weekly: { remainingPct: 67, resetLabel: '5d 23h', statusText: '67% · resets 5d 23h' },
        },
        {
          id: 'claude_gpt',
          displayName: 'Claude and GPT models',
          fiveHour: { remainingPct: 65, effectivePct: 65, resetLabel: '1h 3m', statusText: '65% · resets 1h 3m' },
          weekly: { remainingPct: 34, resetLabel: '6d 8h', statusText: '6d 8h' },
        },
      ],
      aiCredits: { formattedAvailable: '15', useAiCredits: true },
    },
  });

  const headerHtml = cm.renderTopHeaderAndTabs(data, { activeTab: 'usage', diagError: 'Sidecar down' });
  assert.ok(headerHtml.includes('id="tab-usage"'), '2nd tab id is tab-usage');
  assert.ok(headerHtml.includes('<span class="tab-label">Usage</span>'), '2nd tab label is Usage');
  assert.ok(headerHtml.includes('<span class="tab-label">Tools</span>'), '3rd tab label is Tools');
  assert.ok(headerHtml.includes('id="diagnostics-btn"') && headerHtml.includes('diag-alert-dot'), 'Diagnostics moved to header icon button with alert dot');

  const ctxBarsHtml = cm.renderContextTab(data, { subagentsExpanded: true });
  assert.ok(!ctxBarsHtml.includes('id="cost-jump-row"'), 'redundant #cost-jump-row removed from Context tab');
  assert.ok(ctxBarsHtml.includes('Plan usage') && ctxBarsHtml.includes('id="ai-overage-toggle"'), 'Plan usage widget remains visible in Context tab');
  assert.ok(ctxBarsHtml.includes('id="plan-style-bars"') && ctxBarsHtml.includes('class="quota-track"'), 'Context tab defaults to horizontal Bars with Bars|Rings toggle');
  const ctxRingsHtml = cm.renderContextTab(data, { planUsageStyle: 'rings' });
  assert.ok(ctxRingsHtml.includes('class="quota-ring-row"') && ctxRingsHtml.includes('Resets in 1h 27m') && ctxRingsHtml.includes('cm-quota-ring'), 'Context tab Rings mode renders native circular SVG donut rings');
  assert.ok(!ctxBarsHtml.includes('Est. $0.74'), 'Context tab never shows theoretical API $ on subscription plan');
  assert.ok(!ctxBarsHtml.includes('Est. $0.02'), 'Subagents drawer omits theoretical API $ when 0 subagent credits used');
  assert.doesNotMatch(ctxBarsHtml, /[←→↳▾▴✓]/, 'uses SVG icons instead of raw glyphs');

  // Default Plan lens (Slim collapsed): shows Plan burn + clickable active-pool remaining line without cramped mini-boxes
  const planHtml = cm.renderCostTab(data, { usageLens: 'plan', expandedCostTurn: 1, costPromptSort: 'latest' });
  assert.ok(!planHtml.includes(HOSTILE), 'no unescaped hostile markup in Usage tab');
  assert.ok(planHtml.includes(HOSTILE_ESCAPED));
  assert.doesNotMatch(planHtml, /\b\d+c\b/, 'never uses Nc shorthand for calls');
  assert.doesNotMatch(planHtml, /[←→↳▾▴✓]/, 'uses SVG icons instead of raw glyphs');
  assert.ok(!planHtml.includes('· —'), 'never renders cryptic trailing · — on prompts');
  assert.ok(!planHtml.includes('&gt;200k'), 'Plan lens never shows >200k chip');
  assert.ok(planHtml.includes('Plan burn') && planHtml.includes('id="cost-plan-toggle"'), 'Usage tab renders Slim Plan burn + #cost-plan-toggle');
  assert.ok(planHtml.includes('Gemini remaining') && planHtml.includes('37% 5h (1h 27m) · 67% wk'), 'active pool remaining summary renders on line 2');
  assert.ok(!planHtml.includes('id="cost-plan-drawer"'), 'full pool cards hidden until #cost-plan-toggle is expanded');
  assert.ok(!planHtml.includes('id="cost-rollup-toggle"'), 'redundant 7-day rollup row removed from under session breakdown');
  assert.ok(planHtml.includes('Prompts (2)') && planHtml.includes('Sessions (2)'), 'detail switcher keeps parentheses around counts');

  // Expanding #cost-plan-toggle reveals full-size pool cards honoring Bars (default) or Rings (cm-plan-style)
  const planExpandedBars = cm.renderCostTab(data, { usageLens: 'plan', costPlanExpanded: true, planUsageStyle: 'bars' });
  assert.ok(planExpandedBars.includes('id="cost-plan-drawer"') && planExpandedBars.includes('Gemini Models') && planExpandedBars.includes('Claude &amp; GPT') === false);
  assert.ok(planExpandedBars.includes('Claude and GPT models') && planExpandedBars.includes('class="quota-track"'));
  assert.ok(planExpandedBars.includes('Google One AI Credits') && planExpandedBars.includes('5,589 left · Auto off'));
  const planExpandedRings = cm.renderCostTab(data, { usageLens: 'plan', costPlanExpanded: true, planUsageStyle: 'rings' });
  assert.ok(planExpandedRings.includes('class="quota-ring-row"') && planExpandedRings.includes('Resets in 1h 27m'));

  // Sessions view in detail switcher shows 7-day burn summary + session rows without nested 190px scroll trap
  const sessionsHtml = cm.renderCostTab(data, { usageLens: 'plan', costDetailView: 'sessions', costPromptSort: 'latest' });
  assert.ok(sessionsHtml.includes('7-day burn across 2 sessions') && sessionsHtml.includes('Today -0.30% wk · 7d -2.10% wk'));
  assert.ok(sessionsHtml.includes('>Not tracked<'), 'unsampled plan rollup row renders muted Not tracked instead of Included');
  assert.ok(sessionsHtml.includes('Quota % was not live-sampled while this session ran'), 'unsampled row includes explanatory tooltip');
  assert.ok(!sessionsHtml.includes('Included'), 'never renders ambiguous Included label');
  assert.ok(!sessionsHtml.includes('Today $0.82'), 'Plan lens rollup shows weekly % burn rather than Today $0.82');

  assert.ok(planHtml.includes('cm-u-short') && planHtml.includes('5-hour') && planHtml.includes('weekly'), 'responsive 5h/5-hour and wk/weekly spans rendered');
  const compCss = readFileSync(join(UI_DIR, 'components.css'), 'utf8');
  const stylesCss = readFileSync(join(UI_DIR, 'styles.css'), 'utf8');
  assert.match(compCss, /\.cm-u-long\s*\{[^}]*left:\s*0;[^}]*clip-path:\s*inset\(50%\);/, '.cm-u-long anchored at left:0 so absolute static-position never triggers horizontal scroll');
  assert.match(stylesCss, /\.tab-slot\s*\{[^}]*overflow-x:\s*hidden;/, '.tab-slot suppresses horizontal scroll when overflow-y:hidden/auto computes overflow-x');
  assert.match(stylesCss, /\.segmented-bar\s*\{[^}]*flex-shrink:\s*0;/, '.segmented-bar never shrinks to 0px inside flex .tab-slot');
  assert.match(stylesCss, /\.section-divider\s*\{[^}]*flex-shrink:\s*0;/, '.section-divider never shrinks to 0px inside flex .tab-slot');
  assert.match(compCss, /@container\s*\(min-width:\s*720px\)\s*\{\s*\.cost-usage-layout\s*\{[^}]*grid-template-columns:\s*minmax\(340px,\s*44%\)\s+minmax\(0,\s*1fr\);/, '2-column split activates at >= 720px');
  assert.ok(planHtml.includes('tok<span class="cm-tok-ext">ens</span>'), 'responsive tok/tokens spans rendered');
  assert.ok(planHtml.includes('<span>190.8k in</span>') && planHtml.includes('<span>1.70M cached (90%)</span>') && planHtml.includes('<span>21.6k out</span>'), 'token-line items omit leading middots so wrapped lines never start with ·');
  assert.ok(planHtml.includes('-14 cr (~$0.14)'), 'AI Credits turn ties credits directly to ~$0.14 pack value');
  assert.ok(planHtml.includes('-0.42% 5h'), 'observed plan turn leads with -0.42% 5h');
  assert.ok(planHtml.includes('~-0.36%<'), 'expanded call row uses 5h header and prints ~-0.36% without wrapping 5h suffix');
  assert.ok(planHtml.includes('id="cost-export-md-btn"'), 'renders icon export button instead of Copy MD text button');
  assert.ok(planHtml.includes('1,200,000 tokens'), 'breakdown row tooltip includes exact token count');

  // API $ lens: reveals ~$ list-price equivalents and >200k chip on legacy long-context turns
  const apiHtml = cm.renderCostTab(data, { usageLens: 'api', expandedCostTurn: 2, costPromptSort: 'latest' });
  assert.ok(apiHtml.includes('Raw API equivalent') && apiHtml.includes('Not billed on plan'));
  assert.ok(apiHtml.includes('~$0.74') && apiHtml.includes('~$0.50'));
  assert.ok(apiHtml.includes('&gt;200k'), 'API $ lens still surfaces >200k when legacy/override longThreshold triggered');
  const apiSessionsHtml = cm.renderCostTab(data, { usageLens: 'api', costDetailView: 'sessions' });
  assert.ok(apiSessionsHtml.includes('Today ~$0.82 · 7d ~$4.92'));

  // BYOM custom model: locks to Custom API estimate and hides Plan | API $ lens switch
  const byomHtml = cm.renderCostTab(
    sampleTelemetry({ cost: { ...data.cost, billing: { ...data.cost.billing, isCustom: true } } }),
    { usageLens: 'plan' }
  );
  assert.ok(byomHtml.includes('Custom API estimate'));
  assert.ok(!byomHtml.includes('id="usage-lens-plan"'));

  // Zero-credit overage standby, +-420 cr formatting bug, sub-0.005% rounding, mixed BYOM rollup, and pinned subagent status
  const edgeHtml = cm.renderCostTab(
    sampleTelemetry({
      isExecuting: true,
      session: { cascadeId: 'sub-x', isSubagent: true, parentConversationId: 'root-1', title: 'Child' },
      cost: {
        ...data.cost,
        totalCredits: 0,
        billing: { ...data.cost.billing, fiveHourLeftPct: 0, useAiCredits: true },
        quota: { observed: true, delta5hPct: 0.002, deltaWeeklyPct: 0.001, formatted5hDelta: '0.00%', formattedWeeklyDelta: '0.00%' },
        rollup: {
          ...data.cost.rollup,
          todayCredits: 0,
          sevenDayCredits: 260,
          formattedSevenDayCreditsCost: '~$2.60',
          observedWeeklyCount: 0,
          rows: [
            { cascadeId: 'byom-1', title: 'OpenRouter Chat', modelLabel: 'DeepSeek', bucket: 'Today', isActive: false, isCustom: true, formattedTokens: '400k', totalCredits: 0, formattedCost: '$0.38', observedQuota: false },
            { cascadeId: 'tiny-obs', title: 'Tiny Sampled Chat', modelLabel: 'Hydrogen', bucket: 'Today', isActive: false, isCustom: false, formattedTokens: '90k', totalCredits: 0, formattedCost: '$0.01', observedQuota: true, deltaWeeklyPct: 0.002, formattedWeeklyDelta: '0.00%' },
          ],
        },
      },
    }),
    { usageLens: 'plan', costDetailView: 'sessions' }
  );
  assert.ok(!edgeHtml.includes('-0 cr'), 'never renders -0 cr when overage standby has 0 session credits');
  assert.ok(!edgeHtml.includes('-0.00%'), 'never renders -0.00% on sub-0.005% float deltas');
  assert.ok(edgeHtml.includes('&lt;0.01% wk'), 'live-sampled session under 0.005% renders <0.01% wk');
  assert.ok(!edgeHtml.includes('Sampling live…'), 'pinned subagent never claims Sampling live… for root quota');
  assert.ok(edgeHtml.includes('BYOM') && !edgeHtml.includes('>plan<'), 'BYOM row in rollup is labeled BYOM, not plan');

  const unsampledRootHtml = cm.renderCostTab(
    sampleTelemetry({ isExecuting: false, cost: { ...data.cost, quota: { observed: false, delta5hPct: null, deltaWeeklyPct: null } } }),
    { usageLens: 'plan' }
  );
  assert.ok(unsampledRootHtml.includes('>Not tracked<') && !unsampledRootHtml.includes('Included in plan'), 'unsampled root Plan burn header renders Not tracked instead of Included in plan');

  const apiWithCredits = cm.renderCostTab(
    sampleTelemetry({ cost: { ...data.cost, totalCredits: 420, formattedCreditsCost: '~$4.20' } }),
    { usageLens: 'api' }
  );
  assert.ok(!apiWithCredits.includes('+-420'), 'never renders +-420 cr');
  assert.ok(apiWithCredits.includes('420 cr (~$4.20) spent'));

  // Defense-in-depth: if backend payload omits v2 pre-formatted fields, derive from raw numbers instead of 0 tok / 0.0% share
  const unformattedBase = {
    session: { cascadeId: 'root-v1', title: 'Stale Daemon', isSubagent: false },
    planUsage: {
      activeGroupId: 'gemini',
      groups: [{ id: 'gemini' }],
      fiveHour: { remainingPct: 62, effectivePct: 62 },
      weekly: { remainingPct: 81 },
      aiCredits: { formattedAvailable: '5,589', useAiCredits: false },
    },
    cost: {
      callCount: 249,
      totalTokens: 64_900_000,
      totalCostUsd: 51.4,
      formattedTotalCost: '$51.40',
      formattedTotalTokens: '64.9M',
      formattedInputTokens: '9.1M',
      formattedCacheReadTokens: '55.1M',
      formattedOutputTokens: '823.6k',
      cacheHitPct: 86,
      quota: { observed: true, delta5hPct: 1.67, deltaWeeklyPct: 0.42, formatted5hDelta: '1.67%', formattedWeeklyDelta: '0.42%' },
      breakdownRows: [
        { key: 'Main::carbon', label: 'Gemini 4 Carbon', calls: 165, tokens: 41_600_000, costUsd: 38.7, formattedCost: '$38.70', sharePct: '75.3%', barPct: 75.3, chartColor: 'var(--chart-1)' },
      ],
      rollup: {
        chatCount: 1,
        todayCostUsd: 51.4,
        sevenDayCostUsd: 51.4,
        formattedTodayCost: '$51.40',
        formattedSevenDayCost: '$51.40',
        rows: [
          { cascadeId: 'root-v1', title: 'Stale Daemon', modelLabel: 'Carbon', bucket: 'Today', isActive: true, tokens: 64_900_000, formattedCost: '$51.40', observedQuota: true, deltaWeeklyPct: 0.42, formattedWeeklyDelta: '0.42%' },
        ],
      },
      turns: [
        { turnNumber: 19, promptSnippet: 'looks good, implement it!', callCount: 90, mainCallCount: 36, totalTokens: 24_900_000, formattedTotalTokens: '24.9M', totalCostUsd: 17.35, formattedTotalCost: '$17.35', observed: false, rounds: [{ id: 'r1', label: 'Round 1', mainCalls: 10, subCalls: 0, totalCalls: 10, formattedTotalTokens: '5.5M', totalCostUsd: 5.07, formattedTotalCost: '$5.07' }], calls: [], subagents: [] },
      ],
    },
  };
  const unformattedPrompts = cm.renderCostTab(unformattedBase, { usageLens: 'plan' });
  const unformattedSessions = cm.renderCostTab(unformattedBase, { usageLens: 'plan', costDetailView: 'sessions' });
  assert.doesNotMatch(unformattedPrompts, /\b0 tok/, 'derives 39.7M token string from raw token counts');
  assert.ok(unformattedPrompts.includes('>39.7M<'));
  assert.ok(unformattedSessions.includes('61.9M tok<span class="cm-tok-ext">ens</span>'));
  assert.ok(unformattedPrompts.includes('62% 5h') && unformattedPrompts.includes('81% wk'), 'derives live allowance context from data.planUsage when cost.billing is absent');
  assert.ok(unformattedSessions.includes('Today -0.42% wk') && !unformattedSessions.includes('7d -0.42% wk'), 'deduplicates Today == 7d rollup summary instead of repeating -0.42% wk twice');
  assert.ok(unformattedPrompts.includes('33.8% share'), 'derives turn share % from turn.totalCostUsd / cost.totalCostUsd when shareOfSessionPct is absent');
});

test('renderCostTab renders empty state, pinned subagent breadcrumb, and flat 1-level multi-round drilldown', () => {
  const { cm } = loadDom();
  const empty = cm.renderCostTab({ newConversation: true, session: null, cost: { callCount: 0, turns: [] } });
  assert.match(empty, /No model calls recorded yet/);

  const subRoundData = sampleTelemetry({
    session: {
      cascadeId: 'sub-l1',
      isSubagent: true,
      parentConversationId: 'root-1',
      parentTitle: 'Root Session',
      rootConversationId: 'root-1',
      nestingDepth: 1,
      title: 'Art Director',
    },
    cost: {
      ...sampleTelemetry().cost,
      turns: [
        {
          turnNumber: 1,
          promptSnippet: 'Build rig',
          callCount: 41,
          mainCallCount: 31,
          totalTokens: 4_177_838,
          formattedTotalTokens: '4.18M',
          totalCostUsd: 2.21,
          formattedTotalCost: '$2.21',
          credits: 0,
          hasLongContext: false,
          observed: false,
          delta5hPct: null,
          deltaWeeklyPct: null,
          rounds: [
            {
              id: 'r1',
              label: 'Round 1 · Art Director',
              mainCalls: 31,
              subCalls: 10,
              subRole: 'Art Director',
              totalCalls: 41,
              formattedMainTokens: '3.84M',
              formattedSubTokens: '341.0k',
              formattedTotalTokens: '4.18M',
              formattedTotalCost: '$2.21',
            },
          ],
          calls: [],
          subagents: [],
        },
      ],
    },
  });

  const html = cm.renderCostTab(subRoundData, { usageLens: 'api' });
  assert.ok(html.includes('class="subagent-banner"'));
  assert.ok(html.includes('Round 1 · Art Director'));
  assert.ok(html.includes('31 calls main (3.84M tok<span class="cm-tok-ext">ens</span>) + 10 calls Art Director (341.0k tok<span class="cm-tok-ext">ens</span>)'));
});

test('app.js switches to Usage tab with includeSubagentCost=true, toggles Plan drawer & API $ lens, opens Notes-style Export Markdown menu, and preserves scrollTop', async () => {
  const { ctx, window, document, navigator, getCopiedText } = loadDom({ withKit: true });
  window.parent = window;
  const requests = [];
  let callIdx = 0;
  window.ContextMonitor.apiCall = async (path, body) => {
    requests.push({ path, body });
    if (path === '/api/export') {
      return { ok: true, saved: true, path: 'C:\\Users\\test\\Downloads\\session-usage.md', filename: 'session-usage.md' };
    }
    callIdx++;
    return sampleTelemetry({
      context: {
        ...sampleTelemetry().context,
        totalUsedTokens: 175_000 + callIdx,
        formattedUsed: `${175 + callIdx}k`,
      },
    });
  };

  const savedPrefs = new Map();
  window.localStorage = {
    getItem: (k) => savedPrefs.get(k) ?? null,
    setItem: (k, v) => savedPrefs.set(k, String(v)),
  };
  vm.runInContext(readFileSync(join(UI_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));

  // Context tab defaults to Bars; clicking #plan-style-rings switches to Rings and persists cm-plan-style
  assert.ok(document.querySelector('.quota-track'), 'Context tab renders quota bars by default');
  document.getElementById('plan-style-rings').click();
  assert.ok(document.querySelector('.quota-ring-row'), 'clicking #plan-style-rings switches Context tab to native donut rings');
  assert.equal(savedPrefs.get('cm-plan-style'), 'rings', 'persists cm-plan-style=rings in localStorage');
  document.getElementById('plan-style-bars').click();
  assert.equal(savedPrefs.get('cm-plan-style'), 'bars', 'persists cm-plan-style=bars in localStorage');

  assert.equal(requests[0].body.includeSubagentCost, false);
  const usageTabBtn = document.getElementById('tab-usage');
  assert.ok(usageTabBtn, '#tab-usage must render in 3-tab bar');
  usageTabBtn.click();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));

  assert.equal(requests.at(-1).body.includeSubagentCost, true, 'switching to Usage tab fetches exact subagent cost');
  assert.ok(document.getElementById('card-tab-slot').innerHTML.includes('Plan burn'));
  const planToggleBtn = document.getElementById('cost-plan-toggle');
  assert.ok(planToggleBtn, '#cost-plan-toggle mounts under Slim Plan burn');
  assert.equal(document.getElementById('cost-plan-drawer'), null);
  planToggleBtn.click();
  assert.ok(document.getElementById('cost-plan-drawer'), 'clicking #cost-plan-toggle expands full-size pool cards');
  document.getElementById('cost-plan-toggle').click();
  assert.equal(document.getElementById('cost-plan-drawer'), null, 'clicking #cost-plan-toggle again collapses pool cards');
  assert.equal(document.querySelector('.context-card').getAttribute('data-active-tab'), 'usage');

  document.getElementById('usage-lens-api').click();
  assert.ok(document.getElementById('card-tab-slot').innerHTML.includes('Raw API equivalent'));

  const tabSlot = document.getElementById('card-tab-slot');
  const promptsScroll = document.getElementById('cost-prompts-scroll');
  assert.ok(promptsScroll, '#cost-prompts-scroll must mount on Cost tab');
  tabSlot.scrollTop = 184;
  promptsScroll.scrollTop = 128;

  // Trigger manual refresh and verify both #card-tab-slot.scrollTop and [data-scroll-id] scrollTop persist
  document.getElementById('refresh-btn').click();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(document.getElementById('card-tab-slot').scrollTop, 184, '#card-tab-slot scrollTop preserved across telemetry re-render');
  assert.equal(document.getElementById('cost-prompts-scroll').scrollTop, 128, 'data-scroll-id scrollTop preserved across telemetry re-render');

  // Switching tabs resets #card-tab-slot.scrollTop to 0; switching back to Usage also starts at 0
  document.getElementById('tab-context').click();
  assert.equal(document.getElementById('card-tab-slot').scrollTop, 0, 'switching tabs resets #card-tab-slot scrollTop to 0');
  document.getElementById('tab-usage').click();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));

  // Export Markdown button opens AgyUI context menu with Save As…, Save to Downloads, and Copy as Markdown
  let menuItems = null;
  window.AgyUI.openContextMenu = (_anchor, items) => {
    menuItems = items;
  };
  document.getElementById('cost-export-md-btn').click();
  assert.ok(Array.isArray(menuItems), '#cost-export-md-btn opens AgyUI context menu');
  assert.deepEqual(
    Array.from(menuItems.filter((it) => !it.separator), (it) => it.label),
    ['Save As…', 'Save to Downloads', 'Copy as Markdown'],
  );

  // Trigger Save to Downloads -> calls /api/export and renders Copy Path toast button
  await menuItems.find((it) => it.id === 'downloads').onClick();
  assert.equal(requests.at(-1).path, '/api/export');
  assert.equal(requests.at(-1).body.mode, 'downloads');
  const copyPathBtn = document.querySelector('[data-action="copy-export-path"]');
  assert.ok(copyPathBtn, 'Save to Downloads toast includes Copy Path button');
  copyPathBtn.click();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(getCopiedText(), 'C:\\Users\\test\\Downloads\\session-usage.md');

  // Trigger Copy as Markdown -> copies markdownReport
  await menuItems.find((it) => it.id === 'copy-md').onClick();
  assert.match(getCopiedText(), /### Session Usage Summary/);

  // Restricted iframe fallback: writeText rejecting falls through to execCommand('copy')
  let execCopied = '';
  navigator.clipboard.writeText = async () => {
    throw new Error('NotAllowedError');
  };
  document.execCommand = (cmd) => {
    if (cmd === 'copy') {
      execCopied = document.querySelector('textarea')?.value || '';
      return true;
    }
    return false;
  };
  await menuItems.find((it) => it.id === 'copy-md').onClick();
  assert.match(execCopied, /### Session Usage Summary/, 'writeText rejection falls through to textarea execCommand');

  // Total failure calls non-error toast (isError === false)
  let toastArgs = null;
  window.ContextMonitor.showToast = (msg, isError) => {
    toastArgs = { msg, isError };
  };
  document.execCommand = () => false;
  await menuItems.find((it) => it.id === 'copy-md').onClick();
  assert.equal(toastArgs?.isError, false, 'copy failure uses non-error toast');

  // Selector escaping in restoreTabScrolls handles quotes safely
  const currentPrompts = document.getElementById('cost-prompts-scroll');
  currentPrompts.setAttribute('data-scroll-id', 'weird"quote');
  currentPrompts.scrollTop = 77;
  const snap = window.ContextMonitor.captureTabScrolls(document.getElementById('card-tab-slot'));
  assert.doesNotThrow(() => window.ContextMonitor.restoreTabScrolls(document.getElementById('card-tab-slot'), snap));
});

test('Usage tab unifies .tab-slot scroll, aligns dedicated Model column, caps >6 agents and >8 calls, and switches Prompts | Sessions with Heaviest sort', async () => {
  const stylesCss = readFileSync(join(UI_DIR, 'styles.css'), 'utf8');
  const componentsCss = readFileSync(join(UI_DIR, 'components.css'), 'utf8');
  assert.doesNotMatch(stylesCss, /data-active-tab=['"]usage['"]\]\s*\.tab-slot\s*\{\s*overflow-y:\s*hidden/, 'Usage tab must not disable .tab-slot vertical scroll');
  assert.match(stylesCss, /\.tab-slot\s*\{[^}]*overflow-y:\s*auto;/, '.tab-slot scrolls vertically across all viewport heights');
  const promptsRule = componentsCss.match(/\.cost-sessions-list,\s*\.cost-prompts-scroll\s*\{([^}]*)\}/m)?.[1] ?? '';
  assert.doesNotMatch(promptsRule, /max-height|overflow-y:\s*auto/, '.cost-prompts-scroll and .cost-sessions-list must not trap scroll in nested boxes');

  const { ctx, window, document, cm } = loadDom({ withKit: true });
  window.parent = window;

  // Single-agent session (Main only): uses 4-col Model header and hides redundant Agents | Models bar
  const mainOnly = sampleTelemetry({
    cost: {
      ...sampleTelemetry().cost,
      breakdownRows: [sampleTelemetry().cost.breakdownRows[0]],
    },
  });
  const singleHtml = cm.renderCostTab(mainOnly, { usageLens: 'api' });
  assert.ok(!singleHtml.includes('id="cost-group-models"'), 'single-agent breakdown omits redundant Agents | Models toggle');
  assert.ok(!singleHtml.includes('id="cost-actors-more-btn"'));
  assert.ok(singleHtml.includes('bd-models-grid bd-hdr-row'));

  // Exactly 6 rows: shows all 6 without collapsing to 5 + 1 button
  const sixRows = Array.from({ length: 6 }, (_, i) => ({
    key: `${i === 0 ? 'Main' : `Worker ${i}`}::carbon`,
    label: `${i === 0 ? 'Main' : `Worker ${i}`} · Carbon`,
    calls: 10 - i,
    formattedCalls: `${10 - i} calls`,
    tokens: 100_000,
    formattedTokens: '100.0k',
    credits: 0,
    costUsd: 1,
    formattedCost: '$1.00',
    sharePct: '16.7%',
    barPct: 16.7,
    chartColor: 'var(--chart-1)',
    rateTooltip: '$3 in',
  }));
  const sixHtml = cm.renderCostTab(sampleTelemetry({ cost: { ...sampleTelemetry().cost, totalCostUsd: 6, breakdownRows: sixRows } }), { usageLens: 'api' });
  assert.ok(!sixHtml.includes('id="cost-actors-more-btn"'), '6 rows render directly without a 1-item Show more button');
  assert.ok(sixHtml.includes('6 agents · 1 model'));

  // 10 rows across 2 models (4 Carbon + 6 Hydrogen) + a 10-call prompt + 2 sessions in rollup
  const tenRows = Array.from({ length: 10 }, (_, i) => {
    const isCarbon = i < 4;
    const actor = i === 0 ? 'Main' : `Worker ${i}`;
    const usd = 10 - i; // sum = 55 (Carbon: 34, Hydrogen: 21)
    return {
      key: `${actor}::${isCarbon ? 'carbon' : 'hydrogen'}`,
      label: `${actor} · ${isCarbon ? 'Carbon' : 'Hydrogen'}`,
      calls: 20 - i,
      formattedCalls: `${20 - i} calls`,
      tokens: 1_048_576,
      formattedTokens: '1.0M',
      credits: 0,
      costUsd: usd,
      formattedCost: `$${usd.toFixed(2)}`,
      sharePct: `${((usd / 55) * 100).toFixed(1)}%`,
      barPct: (usd / 55) * 100,
      chartColor: 'var(--chart-1)',
      rateTooltip: isCarbon ? '$3 in / $15 out' : '$0.5 in / $3 out',
    };
  });

  const tenCalls = Array.from({ length: 10 }, (_, i) => ({
    callNum: i + 1,
    modelShort: 'Carbon',
    useLongContext: false,
    credits: 0,
    shareOfTurnPct: '10.0%',
    apportioned5hPct: 0.05,
    formattedIn: '3.0k',
    formattedCache: '220.0k',
    formattedOut: '400',
    costUsd: 0.1,
    formattedCost: '$0.10',
  }));

  window.ContextMonitor.apiCall = async () => sampleTelemetry({
    cost: {
      ...sampleTelemetry().cost,
      totalCostUsd: 55,
      formattedTotalCost: '$55.00',
      breakdownRows: tenRows,
      turns: [
        {
          ...sampleTelemetry().cost.turns[0],
          callCount: 11,
          mainCallCount: 10,
          calls: tenCalls,
        },
        sampleTelemetry().cost.turns[1],
      ],
    },
  });

  vm.runInContext(readFileSync(join(UI_DIR, 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));

  document.getElementById('tab-usage').click();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  document.getElementById('usage-lens-api').click();

  assert.equal(document.querySelector('.cost-breakdown-meta')?.textContent, '10 agents · 2 models');
  // Dedicated Model column header in Agents mode
  const hdrCells = [...document.querySelectorAll('.bd-hdr-row > span')].map((s) => s.textContent.trim());
  assert.deepEqual(hdrCells, ['Agent', 'Model', 'Calls', 'Est.', 'Share']);
  assert.equal(document.querySelectorAll('#cost-breakdown-rows .breakdown-row').length, 5, 'caps >6 agent rows at Top 5 by default');
  const firstCells = [...document.querySelector('#cost-breakdown-rows .breakdown-row').children].map((el) => el.textContent.trim());
  assert.deepEqual(firstCells, ['Main', 'Carbon', '20', '~$10.00', '18.2%']);

  const moreBtn = document.getElementById('cost-actors-more-btn');
  assert.ok(moreBtn, 'renders #cost-actors-more-btn when >6 rows exist');
  assert.equal(moreBtn.getAttribute('aria-expanded'), 'false');
  assert.match(moreBtn.textContent, /Show 5 more agents[\s\S]*65[\s\S]*~\$15\.00[\s\S]*27\.3%/);
  assert.doesNotMatch(moreBtn.textContent, /\b65c\b/, 'never abbreviates calls to c');

  // Expand all 10 rows -> Show top 5 without dangling "shown" count
  moreBtn.click();
  assert.equal(document.querySelectorAll('#cost-breakdown-rows .breakdown-row').length, 10);
  assert.equal(document.getElementById('cost-actors-more-btn').textContent.trim(), 'Show top 5');

  // Collapse back to Top 5
  document.getElementById('cost-actors-more-btn').click();
  assert.equal(document.querySelectorAll('#cost-breakdown-rows .breakdown-row').length, 5);

  // Switch to Models view -> 4-column table (Model | Calls | Est. | Share) without non-additive "N agents ·" prefix
  document.getElementById('cost-group-models').click();
  assert.equal(document.getElementById('cost-actors-more-btn'), null);
  const modelHdrCells = [...document.querySelectorAll('.bd-hdr-row > span')].map((s) => s.textContent.trim());
  assert.deepEqual(modelHdrCells, ['Model', 'Calls', 'Est.', 'Share']);
  const modelRowsDom = [...document.querySelectorAll('.breakdown-list > .breakdown-row')];
  assert.equal(modelRowsDom.length, 2);
  assert.deepEqual([...modelRowsDom[0].children].map((el) => el.textContent.trim()), ['Carbon', '74', '~$34.00', '61.8%']);
  assert.deepEqual([...modelRowsDom[1].children].map((el) => el.textContent.trim()), ['Hydrogen', '81', '~$21.00', '38.2%']);
  const segStyles = [...document.querySelectorAll('.segmented-bar .bar-segment')].map((el) => el.getAttribute('style'));
  assert.notEqual(segStyles[0].match(/background:([^;"]+)/)?.[1], segStyles[1].match(/background:([^;"]+)/)?.[1]);

  // Expand 10-call prompt (#1) -> caps at 6 calls + #cost-calls-more-btn ("Show 4 more calls")
  document.getElementById('cost-prompt-btn-1').click();
  assert.equal(document.querySelectorAll('.cost-drilldown .cost-call-grid:not(.cost-call-hdr)').length, 6);
  const callsMoreBtn = document.getElementById('cost-calls-more-btn');
  assert.ok(callsMoreBtn);
  assert.match(callsMoreBtn.textContent, /Show 4 more calls/);
  callsMoreBtn.click();
  assert.equal(document.querySelectorAll('.cost-drilldown .cost-call-grid:not(.cost-call-hdr)').length, 10);
  assert.match(document.getElementById('cost-calls-more-btn').textContent, /Show first 6 calls/);

  // Switch detail list to Sessions (2) and sort by Heaviest ($4.18 Retro Chat ahead of $0.74 Active)
  document.getElementById('cost-view-sessions').click();
  assert.equal(document.getElementById('cost-sort-latest').textContent.trim(), 'Recent');
  const recentTitles = [...document.querySelectorAll('#cost-sessions-list .cost-rollup-title')].map((el) => el.textContent.trim());
  assert.equal(recentTitles[0].startsWith('• Active'), true);
  document.getElementById('cost-sort-cost').click();
  const heaviestTitles = [...document.querySelectorAll('#cost-sessions-list .cost-rollup-title')].map((el) => el.textContent.trim());
  assert.equal(heaviestTitles[0], 'Retro Chat', 'Heaviest sort puts $4.18 Retro Chat ahead of $0.74 Active');
});
