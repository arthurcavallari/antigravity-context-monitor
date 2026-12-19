import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  formatResetCountdown,
  extractPlanUsage,
  extractAiCreditsTelemetry,
  setAiCreditsOverageSetting,
  isGeminiFamily,
} from '../lib/plan-quota.mjs';

test('formatResetCountdown formats 5h and weekly windows accurately', () => {
  const now = Date.parse('2026-10-15T16:00:00Z');
  const in3h20m = '2026-10-15T19:20:00Z';
  const in5d21h = '2026-10-21T13:00:00Z';

  assert.equal(formatResetCountdown(in3h20m, '5h', now), '3h 20m');
  assert.equal(formatResetCountdown(in5d21h, 'weekly', now), '5d 21h');
  assert.equal(formatResetCountdown('2026-10-15T15:00:00Z', '5h', now), 'now');
});

test('isGeminiFamily distinguishes Gemini from Claude and GPT models', () => {
  assert.equal(
    isGeminiFamily('gemini-3.8-flash-high', 'API_PROVIDER_GOOGLE_GEMINI', 'Gemini 3.8 Flash'),
    true
  );
  assert.equal(
    isGeminiFamily('claude-sonnet-5-5-high', 'API_PROVIDER_ANTHROPIC', 'Claude Sonnet 5.5'),
    false
  );
  assert.equal(isGeminiFamily('gpt-oss-120b-medium', '', 'GPT-OSS 120B'), false);
  assert.equal(
    isGeminiFamily('o3-high', 'API_PROVIDER_OPENAI_RESPONSES_VERTEX', 'OpenAI o3 (High)'),
    false
  );
  assert.equal(
    isGeminiFamily('deepseek-r1', 'API_PROVIDER_CUSTOM_OPENAI_COMPAT', 'DeepSeek R1'),
    false
  );
});

test('extractPlanUsage selects matching provider group and computes percentages', () => {
  const now = Date.parse('2026-10-15T16:00:00Z');
  const mockQuota = {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            {
              bucketId: 'gemini-5h',
              window: '5h',
              remainingFraction: 0.76,
              resetTime: '2026-10-15T18:50:00Z',
            },
            {
              bucketId: 'gemini-weekly',
              window: 'weekly',
              remainingFraction: 0.85,
              resetTime: '2026-10-21T12:00:00Z',
            },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            {
              bucketId: '3p-5h',
              window: '5h',
              remainingFraction: 0.92,
              resetTime: '2026-10-15T19:10:00Z',
            },
            {
              bucketId: '3p-weekly',
              window: 'weekly',
              remainingFraction: 0.64,
              resetTime: '2026-10-20T16:00:00Z',
            },
          ],
        },
      ],
    },
  };

  const geminiPlan = extractPlanUsage(
    mockQuota,
    { modelId: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
    { availablePromptCredits: 500 },
    now
  );
  assert.equal(geminiPlan.activeGroupId, 'gemini');
  assert.equal(geminiPlan.fiveHour.remainingPct, 76);
  assert.equal(geminiPlan.fiveHour.statusText, '76% · resets 2h 50m');
  assert.equal(geminiPlan.weekly.remainingPct, 85);
  assert.equal(geminiPlan.weekly.statusText, '85% · resets 5d 20h');

  const claudePlan = extractPlanUsage(
    mockQuota,
    { modelId: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
    {},
    now
  );
  assert.equal(claudePlan.activeGroupId, 'claude_gpt');
  assert.equal(claudePlan.fiveHour.remainingPct, 92);
  assert.equal(claudePlan.weekly.remainingPct, 64);
});

test('extractAiCreditsTelemetry and setAiCreditsOverageSetting read/write credits & overage and refuse to overwrite malformed config.json', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'cm-test-'));
  const cfgPath = join(tmpDir, 'config.json');

  try {
    await setAiCreditsOverageSetting(true, { configPath: cfgPath, lsAddress: '' });

    const userStatus = {
      userStatus: {
        userTier: {
          name: 'Google AI Ultra',
          availableCredits: [
            { creditType: 'GOOGLE_ONE_AI', creditAmount: '5589', minimumCreditAmountForUsage: '50' },
          ],
        },
      },
    };
    const gmList = [
      { chatModel: { consumedCredits: [{ creditType: 'GOOGLE_ONE_AI', creditAmount: '20' }] } },
      { chatModel: { consumedCredits: [{ creditType: 'GOOGLE_ONE_AI', creditAmount: '37' }] } },
    ];

    const c1 = extractAiCreditsTelemetry(userStatus, gmList, { configPath: cfgPath });
    assert.equal(c1.tierName, 'Google AI Ultra');
    assert.equal(c1.available, 5589);
    assert.equal(c1.formattedAvailable, '5,589');
    assert.equal(c1.sessionUsed, 57);
    assert.equal(c1.lastTurnUsed, 37);
    assert.equal(c1.useAiCredits, true);

    await setAiCreditsOverageSetting(false, { configPath: cfgPath, lsAddress: '' });
    const c2 = extractAiCreditsTelemetry(userStatus, gmList, { configPath: cfgPath });
    assert.equal(c2.useAiCredits, false);

    // Malformed config.json must throw and remain untouched rather than being truncated
    const corruptedContent = '{ "sidecars": { "context-monitor": { "enabled": true } ';
    writeFileSync(cfgPath, corruptedContent, 'utf8');
    await assert.rejects(() => setAiCreditsOverageSetting(true, { configPath: cfgPath, lsAddress: '' }));
    assert.equal(readFileSync(cfgPath, 'utf8'), corruptedContent);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractPlanUsage marks no Google quota group active for an antigravity-add-model custom model', () => {
  const now = Date.parse('2026-10-15T16:00:00Z');
  const quota = {
    response: {
      groups: [
        { displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.5 }] },
        { displayName: 'Claude and GPT models', buckets: [{ bucketId: '3p-5h', window: '5h', remainingFraction: 0.5 }] },
      ],
    },
  };
  // "gpt" in the name would otherwise select Claude & GPT; anything else would select Gemini
  for (const modelInfo of [
    { modelId: 'custom-gpt-5-openrouter', label: 'GPT-5 (OpenRouter)', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI' },
    { modelId: 'custom-llama3-8b', label: 'Llama 3 8B (Ollama)', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI' },
  ]) {
    const plan = extractPlanUsage(quota, modelInfo, {}, now);
    assert.equal(plan.customModel, true);
    assert.equal(plan.activeGroupId, '');
    assert.equal(plan.groups.length, 2, 'both groups stay visible');
  }

  const builtIn = extractPlanUsage(quota, { modelId: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' }, {}, now);
  assert.equal(builtIn.customModel, false);
  assert.equal(builtIn.activeGroupId, 'gemini');
});

test('setAiCreditsOverageSetting sends minimal partial userConfig merge to JetboxWriteState without forwarding unknown disk keys [CM-03]', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'cm03-test-'));
  const cfgPath = join(tmpDir, 'config.json');
  writeFileSync(
    cfgPath,
    JSON.stringify({
      sidecars: { 'context-monitor': { enabled: true } },
      legacyExperimentalFlag: true,
      userSettings: { themePresetDark: 'Onyx Dark', useAiCredits: false },
    })
  );
  let sentBody = null;
  try {
    await setAiCreditsOverageSetting(true, {
      configPath: cfgPath,
      lsAddress: '127.0.0.1:59903',
      csrfToken: 'tok',
      fetchFn: async (_url, init) => {
        sentBody = JSON.parse(init.body);
        return { ok: true, status: 200, text: async () => '{}' };
      },
    });
    assert.deepEqual(sentBody, { userConfig: { userSettings: { useAiCredits: true } } });
    const saved = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(saved.legacyExperimentalFlag, true);
    assert.equal(saved.userSettings.themePresetDark, 'Onyx Dark');
    assert.equal(saved.userSettings.useAiCredits, true);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2.39.0 extractPlanUsage surfaces overageInfo and fromBusinessAiCode from RetrieveUserQuotaSummaryResponse', () => {
  const res = extractPlanUsage(
    {
      groups: [],
      overageInfo: { enabled: true, monthlyCapUsd: 100 },
      fromBusinessAiCode: true,
    },
    { modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    {}
  );
  assert.deepEqual(res.overageInfo, { enabled: true, monthlyCapUsd: 100 });
  assert.equal(res.fromBusinessAiCode, true);
});

test('2.41.3 extractPlanUsage defensively unwraps GetUserQuotaSummaryResponse.summary wrapper', () => {
  const now = Date.parse('2026-12-19T10:00:00Z');
  const wrapped = {
    summary: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { window: '5h', remainingFraction: 0.75, resetTime: '2026-12-19T12:00:00Z' },
            { window: 'weekly', remainingFraction: 0.9, resetTime: '2026-12-26T10:00:00Z' },
          ],
        },
      ],
      overageInfo: { enabled: true, monthlyCapUsd: 50 },
      fromBusinessAiCode: true,
    },
  };
  const res = extractPlanUsage(wrapped, { modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }, {}, now);
  assert.equal(res.activeGroupId, 'gemini');
  assert.equal(res.fiveHour.remainingPct, 75);
  assert.equal(res.weekly.remainingPct, 90);
  assert.deepEqual(res.overageInfo, { enabled: true, monthlyCapUsd: 50 });
  assert.equal(res.fromBusinessAiCode, true);

  // H-2: real wire payloads put overageInfo / fromBusinessAiCode as siblings of .response
  const realWireGet = {
    summary: {
      response: {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { window: '5h', remainingFraction: 0.6, resetTime: '2026-12-19T12:00:00Z' },
              { window: 'weekly', remainingFraction: 0.8, resetTime: '2026-12-26T10:00:00Z' },
            ],
          },
        ],
      },
      overageInfo: { enabled: true },
      fromBusinessAiCode: true,
    },
  };
  const resWireGet = extractPlanUsage(realWireGet, { modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }, {}, now);
  assert.equal(resWireGet.fiveHour.remainingPct, 60);
  assert.equal(resWireGet.weekly.remainingPct, 80);
  assert.deepEqual(resWireGet.overageInfo, { enabled: true });
  assert.equal(resWireGet.fromBusinessAiCode, true);

  const realWireRetrieve = {
    response: realWireGet.summary.response,
    overage_info: { enabled: true },
    from_business_ai_code: true,
  };
  const resWireRetrieve = extractPlanUsage(realWireRetrieve, { modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }, {}, now);
  assert.equal(resWireRetrieve.fiveHour.remainingPct, 60);
  assert.deepEqual(resWireRetrieve.overageInfo, { enabled: true });
  assert.equal(resWireRetrieve.fromBusinessAiCode, true);

  // Empty summary: {} or response: {} must not shadow populated sibling groups
  const emptyShadow = { summary: {}, response: realWireGet.summary.response };
  const resShadow = extractPlanUsage(emptyShadow, { modelId: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }, {}, now);
  assert.equal(resShadow.fiveHour.remainingPct, 60);
});
