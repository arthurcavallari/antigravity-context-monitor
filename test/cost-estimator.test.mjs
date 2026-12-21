import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_CREDIT_USD_RATE,
  DEFAULT_MODEL_RATES,
  buildMarkdownUsageReport,
  computeBucketMapCost,
  formatApproxUsd,
  formatCallsCount,
  formatUsd,
  loadModelRates,
  resolveInvocationPricing,
} from '../lib/cost-estimator.mjs';

test('formatCallsCount, formatUsd, and formatApproxUsd format singular/plural calls and sub-cent USD cleanly', () => {
  assert.equal(formatCallsCount(0), '0 calls');
  assert.equal(formatCallsCount(1), '1 call');
  assert.equal(formatCallsCount(18), '18 calls');
  assert.equal(formatCallsCount(1268), '1,268 calls');

  assert.equal(formatUsd(0), '$0.00');
  assert.equal(formatUsd(0.0064), '$0.006');
  assert.equal(formatUsd(0.01), '$0.01');
  assert.equal(formatUsd(17.964), '$17.96');

  assert.equal(DEFAULT_CREDIT_USD_RATE, 0.01);
  assert.equal(formatApproxUsd(0), '~$0.00');
  assert.equal(formatApproxUsd(0.008), '~$0.008');
  assert.equal(formatApproxUsd(4.2), '~$4.20');
});

test('resolveInvocationPricing prices Gemini 4 Carbon/Argon promo vs post-Dec-1 standard flat to 1M, dedicated Neon, Hydrogen, and 3.8 Flash promo', () => {
  const promoTs = Date.parse('2026-11-27T12:00:00Z');
  const postPromoTs = Date.parse('2026-12-01T00:00:01Z');
  const postFlashPromoTs = Date.parse('2027-01-01T00:00:01Z');

  // Gemini 4 Carbon during promo (< Dec 1, 2026): flat $2 in / $0.10 cache / $10 out even above 200k working memory
  const carbonPromoOver200k = resolveInvocationPricing(
    {
      plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M667' },
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M667',
        responseModel: 'gemini-4-carbon',
        usage: { inputTokens: 100_000, cacheReadTokens: 300_000, outputTokens: 2_000 },
      },
    },
    { callTimestampMs: promoTs }
  );
  assert.equal(carbonPromoOver200k.modelKey, 'carbon');
  assert.equal(carbonPromoOver200k.usePromo, true);
  assert.equal(carbonPromoOver200k.useLongContext, false, 'Gemini 4 Carbon has no >200k cliff');
  // 100k * $2 ($0.20) + 300k * $0.10 ($0.03) + 2k * $10 ($0.02) = $0.25
  assert.ok(Math.abs(carbonPromoOver200k.costUsd - 0.25) < 1e-9);
  assert.match(carbonPromoOver200k.rateTooltip, /\$2 in \/ \$0\.1 cache \/ \$10 out per 1M \(promo\)/);

  // Gemini 4 Carbon on/after Dec 1, 2026: steps up automatically to $4 in / $0.20 cache / $20 out
  const carbonStandard = resolveInvocationPricing(
    {
      plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M667' },
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M667',
        responseModel: 'gemini-4-carbon',
        usage: { inputTokens: 100_000, cacheReadTokens: 300_000, outputTokens: 2_000 },
      },
    },
    { callTimestampMs: postPromoTs }
  );
  assert.equal(carbonStandard.usePromo, false);
  assert.equal(carbonStandard.useLongContext, false);
  // 100k * $4 ($0.40) + 300k * $0.20 ($0.06) + 2k * $20 ($0.04) = $0.50
  assert.ok(Math.abs(carbonStandard.costUsd - 0.5) < 1e-9);

  // Dedicated Gemini 4 Neon tier ($3 in / $0.15 cache / $15 out, no promo)
  const neonCall = resolveInvocationPricing(
    {
      plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M537' },
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M532',
        responseModel: 'gemini-4-neon-high',
        usage: { inputTokens: 100_000, cacheReadTokens: 200_000, outputTokens: 1_000 },
      },
    },
    { callTimestampMs: promoTs }
  );
  assert.equal(neonCall.modelKey, 'neon');
  assert.equal(neonCall.modelShort, 'Neon');
  assert.equal(neonCall.usePromo, false);
  // 100k * $3 ($0.30) + 200k * $0.15 ($0.03) + 1k * $15 ($0.015) = $0.345
  assert.ok(Math.abs(neonCall.costUsd - 0.345) < 1e-9);

  // 2.42.0 Gemini Helium worker ($1.50 in / $0.075 cache / $7.50 out)
  const workerCall = resolveInvocationPricing({
    plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M667' },
    chatModel: {
      model: 'MODEL_PLACEHOLDER_M667',
      responseModel: 'gemini-flash-worker-agy',
      usage: { inputTokens: 10_000, cacheReadTokens: 40_000, outputTokens: 1_000 },
    },
  });
  assert.equal(workerCall.modelKey, 'helium');
  assert.equal(workerCall.modelShort, 'Helium');
  assert.equal(workerCall.modelFull, 'Gemini Helium (Orchestrator)');
  // 10k * $1.50 ($0.015) + 40k * $0.075 ($0.003) + 1k * $7.50 ($0.0075) = $0.0255
  assert.ok(Math.abs(workerCall.costUsd - 0.0255) < 1e-9);

  // Explicit Hydrogen responseModel under Orchestrator (Carbon) planner must not inherit planner label
  const hydrogenNamed = resolveInvocationPricing({
    plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M667' },
    chatModel: {
      model: 'MODEL_PLACEHOLDER_M667',
      responseModel: 'gemini-4-hydrogen',
      usage: { inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0 },
    },
  });
  assert.equal(hydrogenNamed.modelKey, 'hydrogen');
  assert.notEqual(hydrogenNamed.modelFull, 'Orchestrator (Carbon)');

  // Gemini 3.8 Flash promo (< Jan 1, 2027: $0.75 / $0.075 / $3.75) vs post-Jan-1 ($1.50 / $0.15 / $7.50)
  const flashPromo = resolveInvocationPricing(
    {
      plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M667' },
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M667',
        responseModel: 'gemini-3-8-flash',
        usage: { inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 0 },
      },
    },
    { callTimestampMs: promoTs }
  );
  assert.equal(flashPromo.modelKey, 'flash');
  assert.equal(flashPromo.usePromo, true);
  assert.ok(Math.abs(flashPromo.costUsd - 0.075) < 1e-9);

  const flashPostPromo = resolveInvocationPricing(
    {
      chatModel: {
        responseModel: 'gemini-3-8-flash',
        usage: { inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 0 },
      },
    },
    { callTimestampMs: postFlashPromoTs }
  );
  assert.equal(flashPostPromo.usePromo, false);
  assert.ok(Math.abs(flashPostPromo.costUsd - 0.15) < 1e-9);

  const sonnetExec = resolveInvocationPricing({
    plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M667' },
    chatModel: {
      model: 'MODEL_PLACEHOLDER_M667',
      responseModel: 'claude-sonnet-4-6',
      usage: { inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 0 },
    },
  });
  assert.equal(sonnetExec.modelKey, 'sonnet');
  assert.ok(Math.abs(sonnetExec.costUsd - 0.3) < 1e-9);

  // Built-in child call with explicit responseModel + Google apiProvider stays built-in even if parent sessionIsCustom=true
  const childBuiltinInCustomParent = resolveInvocationPricing(
    {
      chatModel: {
        responseModel: 'gemini-3-8-flash',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        usage: { inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 0 },
      },
    },
    { sessionIsCustom: true, callTimestampMs: promoTs }
  );
  assert.equal(childBuiltinInCustomParent.isCustom, false);
  assert.equal(childBuiltinInCustomParent.modelKey, 'flash');

  // Legacy/override rate with explicit longThreshold still triggers >200k strictly above 200,000
  const legacyRates = {
    ...DEFAULT_MODEL_RATES,
    carbon: {
      ...DEFAULT_MODEL_RATES.carbon,
      promoUntil: undefined,
      in: 2.0,
      cache: 0.2,
      out: 12.0,
      longThreshold: 200_000,
      longIn: 4.0,
      longCache: 0.4,
      longOut: 18.0,
    },
  };
  const legacyOver200k = resolveInvocationPricing(
    {
      chatModel: {
        responseModel: 'gemini-4-carbon',
        usage: { inputTokens: 20_001, cacheReadTokens: 180_000, outputTokens: 1_000 },
      },
    },
    { rates: legacyRates, callTimestampMs: promoTs }
  );
  assert.equal(legacyOver200k.useLongContext, true);
  assert.ok(Math.abs(legacyOver200k.costUsd - 0.170004) < 1e-9);

  // Native 2.31+ BYOM modelName without custom- prefix matches custom rate override key
  const namedByom = resolveInvocationPricing(
    {
      plannerConfig: { modelName: 'deepseek-r1-corp' },
      chatModel: { usage: { inputTokens: 1_000_000, outputTokens: 0, apiProvider: 'API_PROVIDER_CUSTOM_OPENAI' } },
    },
    {
      rates: {
        ...DEFAULT_MODEL_RATES,
        'deepseek-r1-corp': { key: 'deepseek-r1-corp', label: 'DeepSeek R1', shortLabel: 'DeepSeek', in: 0.55, cache: 0.14, out: 2.19 },
      },
    }
  );
  assert.equal(namedByom.isCustom, true);
  assert.ok(Math.abs(namedByom.costUsd - 0.55) < 1e-9);
});

test('resolveInvocationPricing prevents output double-counting and handles split-only output fields plus AI credits and BYOM', () => {
  // Normal Gemini payload where outputTokens already equals responseOutputTokens + thinkingOutputTokens
  const combined = resolveInvocationPricing({
    chatModel: {
      responseModel: 'gemini-4-argon',
      consumedCredits: [{ creditType: 'GOOGLE_ONE_AI', creditAmount: 12 }],
      usage: {
        inputTokens: 10_000,
        cacheReadTokens: 0,
        outputTokens: 1_000,
        responseOutputTokens: 400,
        thinkingOutputTokens: 600,
      },
    },
  });
  assert.equal(combined.outTok, 1_000);
  assert.equal(combined.credits, 12);

  // Split-only edge case where outputTokens was omitted
  const splitOnly = resolveInvocationPricing({
    chatModel: {
      responseModel: 'gemini-4-argon',
      usage: {
        inputTokens: 10_000,
        responseOutputTokens: 400,
        thinkingOutputTokens: 600,
      },
    },
  });
  assert.equal(splitOnly.outTok, 1_000);

  // Custom BYOM invocation
  const customCall = resolveInvocationPricing(
    {
      chatModel: {
        responseModel: 'custom-deepseek-r1',
        consumedCredits: [{ creditAmount: 99 }],
        usage: { inputTokens: 100_000, cacheReadTokens: 200_000, outputTokens: 10_000 },
      },
    },
    { sessionIsCustom: true }
  );
  assert.equal(customCall.isCustom, true);
  assert.equal(customCall.modelKey, 'custom');
  assert.equal(customCall.credits, 0, 'BYOM calls never report Google One AI credits');
});

test('loadModelRates merges valid overrides by mtime and falls back safely on missing, corrupt, or negative JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cm-rates-test-'));
  const ratesPath = join(dir, 'context-monitor-rates.json');
  try {
    const missing = loadModelRates(ratesPath);
    assert.equal(missing.carbon.in, DEFAULT_MODEL_RATES.carbon.in);

    writeFileSync(ratesPath, '{ broken json', 'utf8');
    const corrupt = loadModelRates(ratesPath);
    assert.equal(corrupt.carbon.in, DEFAULT_MODEL_RATES.carbon.in);

    writeFileSync(
      ratesPath,
      JSON.stringify({
        creditUsdRate: 0.012,
        _meta: { creditUsdRate: 999 },
        arrBad: [1, 2, 3],
        carbon: { in: 3.5, cache: -9, out: 'NaN' },
        'custom-deepseek-r1': { in: 0.55, cache: 0.14, out: 2.19 },
      }),
      'utf8'
    );
    const merged = loadModelRates(ratesPath);
    assert.equal(merged._meta.creditUsdRate, 0.012, 'flat _meta key cannot clobber non-enumerable _meta');
    assert.equal('arrBad' in merged, false, 'array entries are ignored');
    assert.equal(merged.carbon.in, 3.5);
    assert.equal(merged.carbon.cache, DEFAULT_MODEL_RATES.carbon.cache, 'negative rate falls back to default');
    assert.equal(merged.carbon.out, DEFAULT_MODEL_RATES.carbon.out, 'non-numeric rate falls back to default');
    assert.equal(merged['custom-deepseek-r1'].in, 0.55);

    const bucketRes = computeBucketMapCost(
      {
        carbon: {
          inTok: 100_000,
          cacheTok: 0,
          outTok: 0,
          longInTok: 50_000,
          longCacheTok: 0,
          longOutTok: 0,
          promoInTok: 100_000,
          promoCacheTok: 0,
          promoOutTok: 0,
        },
      },
      DEFAULT_MODEL_RATES
    );
    assert.equal(bucketRes.totalTokens, 250_000);
    // 100k std * $4 ($0.40) + 50k long fallback * $4 ($0.20) + 100k promo * $2 ($0.20) = $0.80
    assert.ok(Math.abs(bucketRes.costUsd - 0.8) < 1e-9);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildMarkdownUsageReport emits exact per-agent splits and switches between Per-Round and Per-Prompt totals', () => {
  const md = buildMarkdownUsageReport({
    timeWindow: '15:08:42 – 16:48:38',
    callCount: 268,
    inputTokens: 2_027_157,
    cacheReadTokens: 33_664_667,
    outputTokens: 597_937,
    totalTokens: 36_289_761,
    totalCostUsd: 17.96,
    quotaSummaryText: '-31.86% 5h · -5.02% wk',
    agentSplits: [
      { name: 'Main', isSub: false, inTok: 1_663_844, cacheTok: 32_114_490, outTok: 552_608 },
      { name: 'Art Director', isSub: true, inTok: 363_313, cacheTok: 1_550_177, outTok: 45_329 },
    ],
    turns: [
      {
        turnNumber: 1,
        promptSnippet: 'Build rig',
        totalTokens: 36_289_761,
        totalCostUsd: 17.96,
        rounds: [
          { label: '0. Pre-dispatch setup', totalTokens: 3_245_766, totalCostUsd: 1.6 },
          { label: 'Round 1 · Art Director', totalTokens: 4_177_838, totalCostUsd: 2.21 },
        ],
      },
    ],
  });

  assert.ok(md.includes('### Session Usage Summary'));
  assert.ok(md.includes('(`Main + Art Director`, `15:08:42` – `16:48:38`): **36,289,761** across **268** model calls'));
  assert.ok(md.includes('Uncached Input: **2,027,157** (`1,663,844` main + `363,313` Art Director)'));
  assert.ok(md.includes('Per-Round Totals (`Uncached + Cache + Output`):'));
  assert.ok(md.includes('Round 1 · Art Director: `4,177,838` (~$2.21 eq)'));

  const unsampledMd = buildMarkdownUsageReport({
    callCount: 4,
    inputTokens: 10_000,
    cacheReadTokens: 90_000,
    outputTokens: 1_000,
    totalTokens: 101_000,
    totalCostUsd: 0.12,
    quotaSummaryText: '',
    turns: [],
  });
  assert.ok(unsampledMd.includes('Plan burn: not tracked'));
  assert.ok(!unsampledMd.includes('Included in plan'));
});

test('2.39.0 Nano Banana 3 (M470) & Gemini 3.1 Flash Image (M21) match tiers and bill Modality.IMAGE output tokens accurately', async () => {
  const { STATIC_MODEL_FALLBACKS } = await import('../lib/constants.mjs');
  assert.equal(STATIC_MODEL_FALLBACKS.MODEL_PLACEHOLDER_M470.ceiling, 131_072);
  assert.equal(STATIC_MODEL_FALLBACKS.MODEL_PLACEHOLDER_M470.nativeCeiling, 131_072);
  assert.equal(STATIC_MODEL_FALLBACKS.MODEL_PLACEHOLDER_M21.ceiling, 65_536);
  assert.equal(STATIC_MODEL_FALLBACKS.MODEL_PLACEHOLDER_M21.nativeCeiling, 65_536);

  const nanoCall = resolveInvocationPricing({
    chatModel: {
      model: 'MODEL_PLACEHOLDER_M470',
      usage: {
        inputTokens: 100_000,
        cacheReadTokens: 0,
        outputTokens: 10_000,
        candidatesTokensDetails: [
          { modality: 'MODALITY_TEXT', tokenCount: 2_000 },
          { modality: 'MODALITY_IMAGE', tokenCount: 8_000 },
        ],
      },
    },
  });
  assert.equal(nanoCall.modelKey, 'nano');
  assert.equal(nanoCall.imgOutTok, 8_000);
  // 100k * $1.50/1M ($0.15) + 2k * $7.50/1M ($0.015) + 8k * $30.00/1M ($0.24) = $0.405
  assert.ok(Math.abs(nanoCall.costUsd - 0.405) < 1e-9);
  assert.match(nanoCall.rateTooltip, /\$30 img out/);

  const flashImgCall = resolveInvocationPricing({
    chatModel: {
      responseModel: 'gemini-3.1-flash-image',
      usage: {
        inputTokens: 100_000,
        cacheReadTokens: 0,
        outputTokens: 10_000,
        candidatesTokensDetails: [{ modality: 2, tokenCount: 10_000 }],
      },
    },
  });
  assert.equal(flashImgCall.modelKey, 'flash_image');
  assert.equal(flashImgCall.imgOutTok, 10_000);
  // 100k * $0.50/1M ($0.05) + 10k * $60.00/1M ($0.60) = $0.65
  assert.ok(Math.abs(flashImgCall.costUsd - 0.65) < 1e-9);

  const bucketRes = computeBucketMapCost({
    nano: { inTok: 100_000, cacheTok: 0, outTok: 10_000, imgOutTok: 8_000 },
    flash_image: { inTok: 100_000, cacheTok: 0, outTok: 10_000, imgOutTok: 10_000 },
  });
  assert.equal(bucketRes.totalTokens, 220_000);
  assert.ok(Math.abs(bucketRes.costUsd - 1.055) < 1e-9);
});

test('2.42.0 Gemini Helium (M556-M562) & M669 Helium Orchestrator worker resolve 512k/1M ceilings and $1.50/$0.075/$7.50 pricing while preserving 2.41.3 Hydrogen worker catalogs', async () => {
  const { STATIC_MODEL_FALLBACKS } = await import('../lib/constants.mjs');
  for (const enumKey of [
    'MODEL_PLACEHOLDER_M559',
    'MODEL_PLACEHOLDER_M556',
    'MODEL_PLACEHOLDER_M557',
    'MODEL_PLACEHOLDER_M558',
    'MODEL_PLACEHOLDER_M561',
    'MODEL_PLACEHOLDER_M562',
    'MODEL_PLACEHOLDER_M669',
    'MODEL_PLACEHOLDER_M530',
    'MODEL_PLACEHOLDER_M531',
  ]) {
    assert.equal(STATIC_MODEL_FALLBACKS[enumKey].ceiling, 512_000, enumKey);
    assert.equal(STATIC_MODEL_FALLBACKS[enumKey].nativeCeiling, 1_048_576, enumKey);
  }

  const heliumCall = resolveInvocationPricing({
    chatModel: {
      model: 'MODEL_PLACEHOLDER_M559',
      usage: {
        inputTokens: 200_000,
        cacheReadTokens: 100_000,
        outputTokens: 20_000,
      },
    },
  });
  assert.equal(heliumCall.modelKey, 'helium');
  assert.equal(heliumCall.modelShort, 'Helium');
  assert.equal(heliumCall.modelFull, 'Gemini Helium (XHigh)');
  // Disjoint uncached input = 200k * $1.50/1M ($0.30) + cache = 100k * $0.075/1M ($0.0075) + out = 20k * $7.50/1M ($0.15) = $0.4575
  assert.ok(Math.abs(heliumCall.costUsd - 0.4575) < 1e-9, `got ${heliumCall.costUsd}`);

  // 2.42.0 M669 worker resolves as Helium Orchestrator even when responseModel/usage.model carries gemini-flash-worker-agy
  const m669Helium = resolveInvocationPricing({
    chatModel: {
      model: 'MODEL_PLACEHOLDER_M669',
      responseModel: 'gemini-flash-worker-agy',
      usage: { model: 'gemini-flash-worker-agy', inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 10_000 },
    },
  });
  assert.equal(m669Helium.modelKey, 'helium');
  assert.equal(m669Helium.modelFull, 'Gemini Helium (Orchestrator)');
  assert.ok(Math.abs(m669Helium.costUsd - 0.225) < 1e-9);

  // transcript.jsonl replay with usage.model = gemini-flash-worker-agy and live modelCatalog on modelConfigData
  const transcriptWorker = resolveInvocationPricing(
    {
      chatModel: {
        usage: { model: 'gemini-flash-worker-agy', inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 10_000 },
      },
    },
    {
      modelConfigData: {
        modelCatalog: {
          byEnum: new Map([
            ['MODEL_PLACEHOLDER_M669', { modelId: 'gemini-flash-worker-agy', label: 'Gemini Helium (Orchestrator)' }],
          ]),
          byId: new Map([
            ['gemini-flash-worker-agy', { modelId: 'gemini-flash-worker-agy', label: 'Gemini Helium (Orchestrator)' }],
          ]),
        },
      },
    }
  );
  assert.equal(transcriptWorker.modelKey, 'helium');
  assert.equal(transcriptWorker.modelFull, 'Gemini Helium (Orchestrator)');

  // Historical 2.41.3 catalog where M669 had label "Gemini 4 Hydrogen (Orchestrator)" still classifies as hydrogen
  const m669Legacy = resolveInvocationPricing(
    {
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M669',
        responseModel: 'gemini-flash-worker-agy',
        usage: { inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 10_000 },
      },
    },
    {
      modelConfigData: {
        clientModelConfigs: [
          {
            modelId: 'gemini-flash-worker-agy',
            label: 'Gemini 4 Hydrogen (Orchestrator)',
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M669' },
          },
        ],
      },
    }
  );
  assert.equal(m669Legacy.modelKey, 'hydrogen');

  // Guard against _meta / Object.prototype keys in rates and support underscore-delimited HELIUM enums
  const metaPoison = resolveInvocationPricing(
    { chatModel: { responseModel: '_meta', usage: { inputTokens: 1_000, outputTokens: 1_000 } } },
    { ratesPath: false }
  );
  assert.equal(Number.isNaN(metaPoison.costUsd), false);
  const protoPoison = resolveInvocationPricing(
    { chatModel: { responseModel: 'constructor', usage: { inputTokens: 1_000, outputTokens: 1_000 } } },
    { ratesPath: false }
  );
  assert.equal(Number.isNaN(protoPoison.costUsd), false);
  const underscoreHelium = resolveInvocationPricing(
    { chatModel: { model: 'MODEL_GEMINI_HELIUM_HIGH', usage: { inputTokens: 1_000, outputTokens: 1_000 } } },
    { ratesPath: false }
  );
  assert.equal(underscoreHelium.modelKey, 'helium');
  const underscoreHeliumInCustomSession = resolveInvocationPricing(
    { chatModel: { model: 'MODEL_GEMINI_HELIUM_HIGH', usage: { inputTokens: 1_000, outputTokens: 1_000 } } },
    { sessionIsCustom: true, ratesPath: false }
  );
  assert.equal(underscoreHeliumInCustomSession.modelKey, 'helium');
  assert.equal(underscoreHeliumInCustomSession.isCustom, false);
  assert.notEqual(DEFAULT_MODEL_RATES.helium.chartColor, DEFAULT_MODEL_RATES.hydrogen.chartColor);
  assert.equal(STATIC_MODEL_FALLBACKS.MODEL_PLACEHOLDER_M578.modelId, 'gemini-4-hydrogen-sonar');
  assert.equal(STATIC_MODEL_FALLBACKS.MODEL_PLACEHOLDER_M322.modelId, 'gemini-3.8-flash-tiered');
});
