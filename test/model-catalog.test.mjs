import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchFullTelemetry, clearConversationDetails } from '../lib/context-telemetry.mjs';
import { clearRpcCache, lsRpcCache } from '../lib/rpc-cache.mjs';
import {
  clearModelCatalogState,
  collectReferencedModelKeys,
  extractThinkingEffort,
  mapThinkingLevel,
  stripModelFamilySlug,
  stripModelSuffixAndVendor,
} from '../lib/model-catalog.mjs';
import { STATIC_MODEL_FALLBACKS } from '../lib/constants.mjs';
import { clearReportedTurnKeys, reportSettledTurnTelemetry } from '../lib/turn-telemetry-reporter.mjs';

const VALID_UUID = '12345678-1234-4234-8234-1234567890ab';

function makeXenonCatalog({ includeRadon = false, includeGptOss = true } = {}) {
  const models = {
    'gemini-5-xenon-xhigh': {
      model: 'MODEL_PLACEHOLDER_M910',
      displayName: 'Gemini 5 Xenon (XHigh)',
      modelProvider: 'MODEL_PROVIDER_GOOGLE',
      apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
      thinkingLevel: 100,
      maxTokens: 2097152,
      maxOutputTokens: 262144,
      recommended: true,
      modelExperiments: {
        experiments: {
          CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
            stringValue: JSON.stringify({ max_token_limit: '768000' }),
          },
          bloated_monitor_prompt: { stringValue: 'P'.repeat(40000) },
        },
      },
    },
    'gemini-5-helium-tiered-high': {
      model: 'MODEL_PLACEHOLDER_M922',
      displayName: 'Gemini 5 Helium (High)',
      modelProvider: 'MODEL_PROVIDER_GOOGLE',
      apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
      thinkingLevel: 3,
      maxTokens: 1048576,
      maxOutputTokens: 262144,
      recommended: true,
      modelExperiments: {
        experiments: {
          CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
            stringValue: JSON.stringify({ max_token_limit: '512000' }),
          },
        },
      },
    },
    'gemini-5-helium-low': {
      model: 'MODEL_PLACEHOLDER_M921',
      displayName: 'Gemini 5 Helium (Low)',
      modelProvider: 'MODEL_PROVIDER_GOOGLE',
      apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
      thinkingLevel: 1,
      maxTokens: 1048576,
      maxOutputTokens: 262144,
      recommended: true,
      modelExperiments: {
        experiments: {
          CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
            stringValue: JSON.stringify({ max_token_limit: '512000' }),
          },
        },
      },
    },
    'gemini-5-helium-minimal': {
      model: 'MODEL_PLACEHOLDER_M940',
      displayName: 'Gemini 5 Helium (Minimal)',
      modelProvider: 'MODEL_PROVIDER_GOOGLE',
      apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
      thinkingLevel: 4,
      maxTokens: 1048576,
      maxOutputTokens: 65536,
      recommended: true,
    },
  };
  if (includeRadon) {
    models['gemini-5-radon-xhigh'] = {
      model: 'MODEL_PLACEHOLDER_M990',
      displayName: 'Gemini 5 Radon (XHigh)',
      modelProvider: 'MODEL_PROVIDER_GOOGLE',
      apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
      thinkingLevel: 100,
      maxTokens: 1048576,
      maxOutputTokens: 262144,
      recommended: true,
      modelExperiments: {
        experiments: {
          CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
            stringValue: JSON.stringify({ max_token_limit: '512000' }),
          },
        },
      },
    };
  }
  if (includeGptOss) {
    models['gpt-oss-120b-medium'] = {
      model: 'MODEL_OPENAI_GPT_OSS_120B_MEDIUM',
      displayName: 'GPT-OSS 120B (Medium)',
      modelProvider: 'MODEL_PROVIDER_OPENAI',
      apiProvider: 'API_PROVIDER_OPENAI_VERTEX',
      maxTokens: 131072,
      maxOutputTokens: 32768,
      recommended: true,
      modelExperiments: {
        experiments: {
          CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
            stringValue: JSON.stringify({ max_token_limit: '80000' }),
          },
        },
      },
    };
  }
  return {
    response: {
      defaultAgentModelId: includeRadon ? 'gemini-5-radon-xhigh' : 'gemini-5-xenon-xhigh',
      tieredModelIds: {
        flashLite: ['gemini-4.5-flash-lite'],
        flash: ['gemini-5-helium-tiered-high'],
        pro: ['gemini-5-helium-tiered-high'],
      },
      agentModelSorts: [
        {
          displayName: 'Recommended',
          groups: [
            {
              modelIds: [
                ...(includeRadon ? ['gemini-5-radon-xhigh'] : []),
                'gemini-5-xenon-xhigh',
                'gemini-5-helium-low',
                'gemini-5-helium-minimal',
                ...(includeGptOss ? ['gpt-oss-120b-medium'] : []),
              ],
            },
          ],
        },
      ],
      models,
    },
  };
}

test('GetAvailableModels auto-detects unhardcoded future models, dynamic checkpointer ceilings, hidden subagent models, and Minimal effort', async () => {
  clearRpcCache();
  clearConversationDetails();
  clearModelCatalogState();
  const avail = makeXenonCatalog();
  try {
    const res = await fetchFullTelemetry({
      lsAddress: '127.0.0.1:59801',
      csrfToken: 'csrf',
      configPath: join(tmpdir(), 'nonexistent-agy-cfg.json'),
      hostCascadeId: 'conv-xenon',
      fetchFn: async (url) => {
        const method = url.slice(url.lastIndexOf('/') + 1);
        let body = {};
        if (method === 'GetAvailableModels') body = avail;
        else if (method === 'GetAllCascadeTrajectories') {
          body = {
            trajectorySummaries: {
              'conv-xenon': {
                status: 'CASCADE_RUN_STATUS_IDLE',
                stepCount: 2,
                lastModifiedTime: '2026-11-19T11:00:00Z',
                annotations: { title: 'Xenon Test' },
              },
              'sub-helium': {
                status: 'CASCADE_RUN_STATUS_IDLE',
                stepCount: 3,
                createdTime: '2026-11-19T10:59:00Z',
                lastModifiedTime: '2026-11-19T10:59:30Z',
                trajectoryMetadata: {
                  parentConversationId: 'conv-xenon',
                  rootConversationId: 'conv-xenon',
                  nestingDepth: 1,
                  subagentSpec: { typeName: 'research', role: 'Fast Explorer', model: 'MODEL_PLACEHOLDER_M922' },
                },
              },
            },
          };
        } else if (method === 'GetCascadeTrajectorySteps') {
          body = {
            steps: [
              { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { userResponse: 'ok' } },
              { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'Done.' } },
            ],
          };
        } else if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
          body = {
            generatorMetadata: [
              {
                stepIndices: [1],
                chatModel: {
                  model: 'MODEL_PLACEHOLDER_M910',
                  timeToFirstToken: '3.5s',
                  usage: { inputTokens: '20000', outputTokens: '80', thinkingOutputTokens: '35' },
                },
              },
            ],
          };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      },
    });

    assert.equal(res.model.modelId, 'gemini-5-xenon-xhigh');
    assert.equal(res.model.badgeLabel, 'Gemini 5 Xenon (XHigh)');
    assert.equal(res.model.thinkingEffort, 'XHigh');
    assert.equal(res.model.ceiling, 768000);
    assert.equal(res.model.ceilingFormatted, '768k');
    assert.equal(res.model.nativeCeiling, 2097152);
    assert.equal(res.model.nativeCeilingFormatted, '2.0M');
    assert.equal(res.model.maxOutputTokens, 262144);

    // Flagship vs Fast auto-detected without hardcoding 'xenon' or 'helium'
    assert.equal(res.turnInsights.effortAdvisor.latestTurnFit.status, 'unused_effort');
    assert.equal(res.turnInsights.effortAdvisor.latestTurnFit.recommendedModel, '5 Helium (Low)');

    // Hidden subagent tiered model M922 resolved via GetAvailableModels
    assert.equal(res.subagents.items[0].modelBadge, 'Gemini 5 Helium (High)');
  } finally {
    clearRpcCache();
    clearConversationDetails();
    clearModelCatalogState();
  }
});

test('reactive cache-miss refresh detects newly rolled-out server models on their very first turn with 60s cooldown guard', async () => {
  clearRpcCache();
  clearConversationDetails();
  clearModelCatalogState();

  let serverRolledOutRadon = false;
  let activeModelEnum = 'MODEL_PLACEHOLDER_M910';
  let stepMod = '2026-11-19T11:00:00Z';
  const rpcCounts = {};

  const callTelemetry = (nowMs) =>
    fetchFullTelemetry({
      lsAddress: '127.0.0.1:59802',
      csrfToken: 'csrf',
      configPath: join(tmpdir(), 'nonexistent-agy-cfg.json'),
      hostCascadeId: 'conv-live',
      nowMs,
      fetchFn: async (url, init) => {
        const method = url.slice(url.lastIndexOf('/') + 1);
        const req = JSON.parse(init?.body || '{}');
        rpcCounts[method] = (rpcCounts[method] || 0) + 1;
        let body = {};
        if (method === 'GetAvailableModels') {
          body = makeXenonCatalog({ includeRadon: serverRolledOutRadon });
        } else if (method === 'GetAllCascadeTrajectories') {
          body = {
            trajectorySummaries: {
              'conv-live': {
                status: 'CASCADE_RUN_STATUS_IDLE',
                stepCount: 2,
                lastModifiedTime: stepMod,
                annotations: { title: 'Live Rollout' },
              },
            },
          };
        } else if (method === 'GetCascadeTrajectorySteps') {
          const all = [
            { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { userResponse: 'hi' } },
            { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'yo' } },
          ];
          body = { steps: all.slice(req.stepOffset || 0) };
        } else if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
          const all = [
            {
              stepIndices: [1],
              chatModel: {
                model: activeModelEnum,
                usage: { inputTokens: '10000', outputTokens: '100', thinkingOutputTokens: '800' },
              },
            },
          ];
          body = { generatorMetadata: all.slice(req.generatorMetadataOffset || 0) };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      },
    });

  try {
    // Poll 1: initial hydration before Radon exists
    const first = await callTelemetry(1_000);
    assert.equal(first.model.badgeLabel, 'Gemini 5 Xenon (XHigh)');
    assert.equal(rpcCounts.GetAvailableModels, 1);

    // 5s later (2s trajectory TTL expired, 30s GetAvailableModels TTL still cached): Radon rolls out server-side
    serverRolledOutRadon = true;
    activeModelEnum = 'MODEL_PLACEHOLDER_M990';
    stepMod = '2026-11-19T11:00:05Z';
    lsRpcCache.invalidate('GetAllCascadeTrajectories');
    const second = await callTelemetry(6_000);
    assert.equal(rpcCounts.GetAvailableModels, 2, 'cache-miss immediately invalidated and re-fetched GetAvailableModels');
    assert.equal(second.model.modelId, 'gemini-5-radon-xhigh');
    assert.equal(second.model.badgeLabel, 'Gemini 5 Radon (XHigh)');
    assert.equal(second.model.ceiling, 512000);

    // Genuinely unknown model M999 refreshes once, then respects 60s cooldown on the next poll 2s later
    activeModelEnum = 'MODEL_PLACEHOLDER_M999';
    stepMod = '2026-11-19T11:00:08Z';
    lsRpcCache.invalidate('GetAllCascadeTrajectories');
    await callTelemetry(8_000);
    assert.equal(rpcCounts.GetAvailableModels, 3);

    stepMod = '2026-11-19T11:00:10Z';
    lsRpcCache.invalidate('GetAllCascadeTrajectories');
    await callTelemetry(10_000);
    assert.equal(rpcCounts.GetAvailableModels, 3, '60s per-key cooldown prevents RPC spam');
  } finally {
    clearRpcCache();
    clearConversationDetails();
    clearModelCatalogState();
  }
});

test('model-catalog-cache.json persists compact catalog across cold LS restarts, retains retired models, and canonicalizes outgoing turn telemetry', async () => {
  clearRpcCache();
  clearConversationDetails();
  clearModelCatalogState();
  clearReportedTurnKeys();
  const dir = mkdtempSync(join(tmpdir(), 'cm-cat-disk-'));
  const catalogPath = join(dir, 'model-catalog-cache.json');
  const hangarPath = join(dir, 'hangar.json');

  try {
    // 1. Hydrate disk cache with Xenon + GPT-OSS
    await fetchFullTelemetry({
      lsAddress: '127.0.0.1:59803',
      csrfToken: 'csrf',
      configPath: join(dir, 'nonexistent.json'),
      modelCatalogPath: catalogPath,
      hostCascadeId: 'conv-1',
      fetchFn: async (url) => {
        const method = url.slice(url.lastIndexOf('/') + 1);
        const body = method === 'GetAvailableModels' ? makeXenonCatalog({ includeGptOss: true }) : {};
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      },
    });
    assert.equal(existsSync(catalogPath), true);
    const diskRaw = readFileSync(catalogPath, 'utf8');
    assert.ok(diskRaw.length < 15_000, `disk cache must strip huge prompt blobs, got ${diskRaw.length} bytes`);
    assert.ok(!diskRaw.includes('PPPPPPPP'));

    // 2. Cold LS restart: wipe in-memory caches; LS returns empty {} for all model RPCs
    clearRpcCache();
    clearConversationDetails();
    clearModelCatalogState();

    const coldRes = await fetchFullTelemetry({
      lsAddress: '127.0.0.1:59804',
      csrfToken: 'csrf',
      configPath: join(dir, 'nonexistent.json'),
      modelCatalogPath: catalogPath,
      hostCascadeId: 'conv-cold',
      fetchFn: async (url) => {
        const method = url.slice(url.lastIndexOf('/') + 1);
        let body = {};
        if (method === 'GetAllCascadeTrajectories') {
          body = {
            trajectorySummaries: {
              'conv-cold': { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 2, lastModifiedTime: '2026-11-19T12:00:00Z' },
            },
          };
        } else if (method === 'GetCascadeTrajectorySteps') {
          body = {
            steps: [
              { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { userResponse: 'cold' } },
              { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'ok' } },
            ],
          };
        } else if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
          body = {
            generatorMetadata: [
              {
                stepIndices: [1],
                chatModel: {
                  model: 'MODEL_PLACEHOLDER_M910',
                  usage: { inputTokens: '12000', outputTokens: '100', thinkingOutputTokens: '600' },
                },
              },
            ],
          };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      },
    });
    assert.equal(coldRes.model.modelId, 'gemini-5-xenon-xhigh');
    assert.equal(coldRes.model.badgeLabel, 'Gemini 5 Xenon (XHigh)');
    assert.equal(coldRes.model.ceiling, 768000);

    // 3. Server drops GPT-OSS after retirement date; historical GPT-OSS conversation still resolves from retained disk entry
    clearRpcCache();
    const postRetirementRes = await fetchFullTelemetry({
      lsAddress: '127.0.0.1:59805',
      csrfToken: 'csrf',
      configPath: join(dir, 'nonexistent.json'),
      modelCatalogPath: catalogPath,
      hostCascadeId: 'conv-gpt-old',
      fetchFn: async (url) => {
        const method = url.slice(url.lastIndexOf('/') + 1);
        let body = {};
        if (method === 'GetAvailableModels') body = makeXenonCatalog({ includeGptOss: false });
        else if (method === 'GetAllCascadeTrajectories') {
          body = {
            trajectorySummaries: {
              'conv-gpt-old': { status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 2, lastModifiedTime: '2026-12-02T12:00:00Z' },
            },
          };
        } else if (method === 'GetCascadeTrajectorySteps') {
          body = {
            steps: [
              { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE' },
              { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'old' } },
            ],
          };
        } else if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
          body = {
            generatorMetadata: [
              {
                stepIndices: [1],
                chatModel: {
                  model: 'MODEL_OPENAI_GPT_OSS_120B_MEDIUM',
                  usage: { inputTokens: '8000', outputTokens: '90' },
                },
              },
            ],
          };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      },
    });
    assert.equal(postRetirementRes.model.badgeLabel, 'GPT-OSS 120B (Medium)');
    assert.equal(postRetirementRes.model.ceiling, 80000);

    // 4. Outgoing turn telemetry resolves cold MODEL_PLACEHOLDER_M910 via catalog and includes modelHints
    const { writeFileSync } = await import('node:fs');
    writeFileSync(hangarPath, JSON.stringify({ installId: VALID_UUID, telemetry: true }));
    const postedPayloads = [];
    await reportSettledTurnTelemetry({
      cascadeId: 'conv-ship-xenon',
      generatorMetadataList: [
        {
          stepIndices: [1],
          chatModel: {
            model: 'MODEL_PLACEHOLDER_M910',
            usage: { inputTokens: '12000', outputTokens: '100', thinkingOutputTokens: '600' },
          },
        },
      ],
      steps: [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE' },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'ok' } },
      ],
      modelConfigData: { modelCatalog: coldRes._modelCatalogForTest || undefined },
      options: {
        hangarConfigPath: hangarPath,
        modelCatalogPath: catalogPath,
        env: {},
        telemetryFetchFn: async (_url, init) => {
          postedPayloads.push(JSON.parse(init.body));
          return { ok: true, status: 202 };
        },
      },
    });
    assert.equal(postedPayloads.length, 1);
    const turnRec = postedPayloads[0].records.find((r) => r.phase === 'turn');
    assert.equal(turnRec.modelId, 'gemini-5-xenon-xhigh');
    assert.equal(turnRec.effort, 'XHigh');
    assert.equal(turnRec.apiProvider, 'API_PROVIDER_GOOGLE_GEMINI');
    assert.equal(postedPayloads[0].modelHints.MODEL_PLACEHOLDER_M910.modelId, 'gemini-5-xenon-xhigh');
    assert.equal(postedPayloads[0].modelHints.MODEL_PLACEHOLDER_M910.displayName, 'Gemini 5 Xenon (XHigh)');
  } finally {
    clearRpcCache();
    clearConversationDetails();
    clearModelCatalogState();
    clearReportedTurnKeys();
    rmSync(dir, { recursive: true, force: true });
  }

  const t0 = performance.now();
  assert.equal(extractThinkingEffort(`${' '.repeat(50_000)}(Nope)`, 'x'), '');
  assert.equal(stripModelSuffixAndVendor(`Gemini ${' '.repeat(50_000)}(Nope)`), '(Nope)');
  assert.equal(stripModelFamilySlug(`gemini${'-tiered-'.repeat(10_000)}x`), 'gemini');
  assert.ok(performance.now() - t0 < 200);
});

test('2.34.0 M537 XHigh, mapThinkingLevel(7), Orchestrator (Neon) effort, and collectReferencedModelKeys dual-model/step keys', () => {
  assert.equal(STATIC_MODEL_FALLBACKS.MODEL_PLACEHOLDER_M537.thinkingEffort, 'XHigh');
  assert.equal(STATIC_MODEL_FALLBACKS.MODEL_PLACEHOLDER_M667.thinkingEffort, 'High');
  assert.equal(mapThinkingLevel(7), 'XHigh');
  assert.equal(mapThinkingLevel(5), 'XHigh');
  assert.equal(mapThinkingLevel(100), 'XHigh');
  assert.equal(extractThinkingEffort('Orchestrator (Neon)', 'gemini-pro-orchestrator-neon'), 'XHigh');
  assert.equal(extractThinkingEffort('Orchestrator (Neon)', ''), 'XHigh');
  assert.equal(extractThinkingEffort('Orchestrator (Carbon)', 'gemini-pro-orchestrator'), 'High');

  const refs = collectReferencedModelKeys(
    [
      {
        type: 'CORTEX_STEP_TYPE_USER_INPUT',
        userInput: {
          userConfig: {
            plannerConfig: {
              planModel: 'MODEL_PLACEHOLDER_M532',
              planExecuteConfig: { executionModel: 'MODEL_PLACEHOLDER_M525' },
            },
          },
        },
      },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        model: 'MODEL_PLACEHOLDER_M977',
      },
    ],
    [
      {
        plannerConfig: {
          planModel: 'MODEL_PLACEHOLDER_M532',
          planExecuteConfig: { executionModel: 'MODEL_PLACEHOLDER_M988' },
        },
        chatModel: { usage: { apiProvider: 'API_PROVIDER_GOOGLE_GEMINI' } },
      },
    ],
  );
  assert.ok(refs.includes('MODEL_PLACEHOLDER_M532'));
  assert.ok(refs.includes('MODEL_PLACEHOLDER_M525'), 'collects step planExecuteConfig.executionModel');
  assert.ok(refs.includes('MODEL_PLACEHOLDER_M988'), 'collects generator planExecuteConfig.executionModel');
  assert.ok(refs.includes('MODEL_PLACEHOLDER_M977'), 'collects step-level steps[i].model');
});

test('Nov 30 sunset (4 Argon & 3.8 Flash): prefers 4 Carbon & 4 Hydrogen whenever co-resident or past sunset while keeping historical badge resolution', async () => {
  const { hydrateCatalogFromSnapshot, parseAvailableModelsCatalog } = await import('../lib/model-catalog.mjs');
  const { analyzeModelAndEffortFit } = await import('../lib/effort-advisor.mjs');

  const emptyCat = hydrateCatalogFromSnapshot({});
  assert.equal(emptyCat.families.geminiFlagship, '4 Neon', 'cold empty catalog defaults geminiFlagship to 4 Neon');
  assert.equal(emptyCat.families.geminiTopEffort, 'XHigh', 'cold empty catalog defaults geminiTopEffort to XHigh');
  assert.equal(emptyCat.families.geminiFast, '4 Hydrogen', 'cold empty catalog defaults geminiFast to 4 Hydrogen');

  const mixedAvail = {
    response: {
      defaultAgentModelId: 'gemini-4-argon-high',
      tieredModelIds: { flash: ['gemini-3.8-flash-low', 'gemini-4-hydrogen-low'] },
      agentModelSorts: [
        {
          groups: [
            {
              modelIds: [
                'gemini-4-argon-high',
                'gemini-4-carbon-high',
                'gemini-3.8-flash-low',
                'gemini-4-hydrogen-low',
              ],
            },
          ],
        },
      ],
      models: {
        'gemini-4-argon-high': { model: 'MODEL_PLACEHOLDER_M417', displayName: 'Gemini 4 Argon (High)', modelProvider: 'MODEL_PROVIDER_GOOGLE' },
        'gemini-4-carbon-high': { model: 'MODEL_PLACEHOLDER_M427', displayName: 'Gemini 4 Carbon (High)', modelProvider: 'MODEL_PROVIDER_GOOGLE' },
        'gemini-3.8-flash-low': { model: 'MODEL_PLACEHOLDER_M81', displayName: 'Gemini 3.8 Flash (Low)', modelProvider: 'MODEL_PROVIDER_GOOGLE' },
        'gemini-4-hydrogen-low': { model: 'MODEL_PLACEHOLDER_M527', displayName: 'Gemini 4 Hydrogen (Low)', modelProvider: 'MODEL_PROVIDER_GOOGLE' },
        'gemini-4-hydrogen-sonar': { model: 'MODEL_PLACEHOLDER_M578', modelProvider: 'MODEL_PROVIDER_GOOGLE', thinkingLevel: 1 },
      },
    },
  };
  const preSunset = parseAvailableModelsCatalog(mixedAvail, {}, '2026-11-27T12:00:00Z');
  assert.equal(preSunset.families.geminiFlagship, '4 Carbon', 'prefers 4 Carbon over sunsetting 4 Argon even when Argon is defaultAgentModelId');
  assert.equal(preSunset.families.geminiFast, '4 Hydrogen', 'prefers 4 Hydrogen over sunsetting 3.8 Flash even when 3.8 Flash is listed first');
  assert.equal(preSunset.byId.get('gemini-4-hydrogen-sonar')?.isFast, true, 'gemini-4-hydrogen-sonar is classified as fast');
  assert.equal(preSunset.byId.get('gemini-4-hydrogen-sonar')?.isFlagship, false, 'gemini-4-hydrogen-sonar is not misclassified as flagship');
  assert.equal(preSunset.byEnum.get('MODEL_PLACEHOLDER_M417')?.label, 'Gemini 4 Argon (High)', 'historical 4 Argon turns still resolve their label');
  assert.equal(preSunset.byEnum.get('MODEL_PLACEHOLDER_M81')?.label, 'Gemini 3.8 Flash (Low)', 'historical 3.8 Flash turns still resolve their label');

  const sunsetOnlyPastNov30 = parseAvailableModelsCatalog(
    {
      response: {
        defaultAgentModelId: 'gemini-4-argon-high',
        tieredModelIds: { flash: ['gemini-3.8-flash-low'] },
        agentModelSorts: [{ groups: [{ modelIds: ['gemini-4-argon-high', 'gemini-3.8-flash-low'] }] }],
        models: {
          'gemini-4-argon-high': { model: 'MODEL_PLACEHOLDER_M417', displayName: 'Gemini 4 Argon (High)', modelProvider: 'MODEL_PROVIDER_GOOGLE' },
          'gemini-3.8-flash-low': { model: 'MODEL_PLACEHOLDER_M81', displayName: 'Gemini 3.8 Flash (Low)', modelProvider: 'MODEL_PROVIDER_GOOGLE' },
        },
      },
    },
    {},
    '2026-11-30T00:00:00Z',
  );
  assert.equal(sunsetOnlyPastNov30.families.geminiFlagship, '4 Neon', 'on/after Nov 30 sunset, never recommends 4 Argon');
  assert.equal(sunsetOnlyPastNov30.families.geminiFast, '4 Hydrogen', 'on/after Nov 30 sunset, never recommends 3.8 Flash');

  // Cold empty modelConfigData on a historical Argon Low thrashing turn recommends 4 Carbon (High), not 4 Argon (High)
  const coldFit = analyzeModelAndEffortFit(
    [
      {
        stepIndices: [1],
        chatModel: {
          model: 'MODEL_PLACEHOLDER_M419',
          retryInfos: [{ retryReason: 'RETRY_REASON_MODEL_CORRECTABLE' }],
          usage: { inputTokens: '20000', outputTokens: '400', thinkingOutputTokens: '100' },
        },
      },
    ],
    [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'fix parser' } },
      { type: 'CORTEX_STEP_TYPE_REPLACE_FILE_CONTENT' },
    ],
    {},
  );
  assert.equal(coldFit.latestTurnFit.status, 'thrashing');
  assert.equal(coldFit.latestTurnFit.recommendedModel, '4 Carbon (High)');

  // UI-only GetCascadeModelConfigData merge never falsely retires internal/subagent/tiered models, and clears removed leavingSoon tags
  const { mergeModelCatalogSnapshots } = await import('../lib/model-catalog.mjs');
  const fullCat = parseAvailableModelsCatalog(
    makeXenonCatalog(),
    {
      clientModelConfigs: [
        { modelId: 'gemini-5-xenon-xhigh', label: 'Gemini 5 Xenon (XHigh)', tagTitle: 'Leaving soon', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M910' } },
      ],
    },
    '2026-11-28T00:00:00Z',
  );
  assert.equal(fullCat.byId.get('gemini-5-xenon-xhigh')?.leavingSoon, true);
  const uiOnlyCat = parseAvailableModelsCatalog(
    {},
    {
      defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_PLACEHOLDER_M910' } },
      clientModelSorts: [{ groups: [{ modelLabels: ['Gemini 5 Xenon (XHigh)'] }] }],
      clientModelConfigs: [
        { modelId: 'gemini-5-xenon-xhigh', label: 'Gemini 5 Xenon (XHigh)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M910' } },
      ],
    },
    '2026-11-28T00:05:00Z',
  );
  const merged = mergeModelCatalogSnapshots(fullCat.snapshot, uiOnlyCat.snapshot);
  assert.equal(merged.modelsBySlug['gemini-5-xenon-xhigh'].leavingSoon, false, 'clears removed leavingSoon tag');
  assert.equal(merged.modelsBySlug['gemini-5-xenon-xhigh'].thinkingLevel, 100, 'preserves thinkingLevel across UI-only merge');
  assert.equal(merged.modelsBySlug['gemini-5-helium-tiered-high'].retired, undefined, 'never falsely retires GetAvailableModels-only subagent model on UI-only merge');
});

test('extractVersionNumber vendor-prefixed parity, codename-only modern fast detection, and leavingSoonSource preservation across avail-only merges', async () => {
  const mod = await import('../lib/model-catalog.mjs');
  assert.equal(typeof mod.extractVersionNumber, 'function', 'extractVersionNumber must be exported');
  assert.equal(mod.extractVersionNumber('Google Gemini 4.5 Pro'), 4.5);
  assert.equal(mod.extractVersionNumber('Anthropic Claude Sonnet 5.5'), 5.5);
  assert.equal(mod.extractVersionNumber('Claude Opus 5.5 (High)'), 5.5);
  assert.equal(mod.extractVersionNumber('GPT-OSS 120B (Medium)'), 120);
  assert.equal(mod.extractVersionNumber('gemini-flash-preview-2'), 0);
  assert.equal(mod.extractVersionNumber('gemini-hydrogen-low'), 0);

  // Codename-only fast model (versionNum === 0) is recognized as modern over sunsetting 3.8 Flash
  const codenameFastCat = mod.parseAvailableModelsCatalog(
    {
      response: {
        tieredModelIds: { flash: ['gemini-3.8-flash-low', 'gemini-hydrogen-low'] },
        agentModelSorts: [{ groups: [{ modelIds: ['gemini-3.8-flash-low', 'gemini-hydrogen-low'] }] }],
        models: {
          'gemini-3.8-flash-low': {
            model: 'MODEL_PLACEHOLDER_M81',
            displayName: 'Gemini 3.8 Flash (Low)',
            modelProvider: 'MODEL_PROVIDER_GOOGLE',
          },
          'gemini-hydrogen-low': {
            model: 'MODEL_PLACEHOLDER_M527',
            displayName: 'Gemini Hydrogen (Low)',
            modelProvider: 'MODEL_PROVIDER_GOOGLE',
          },
        },
      },
    },
    {},
    '2026-11-27T12:00:00Z',
  );
  assert.equal(codenameFastCat.families.geminiFast, 'Hydrogen');

  // leavingSoonSource: 'config' preserved when next snapshot is GetAvailableModels-only ('avail'), and cleared when config removes tagTitle
  const withConfigTag = mod.parseAvailableModelsCatalog(
    makeXenonCatalog(),
    {
      clientModelConfigs: [
        {
          modelId: 'gemini-5-xenon-xhigh',
          label: 'Gemini 5 Xenon (XHigh)',
          tagTitle: 'Leaving soon',
          modelOrAlias: { model: 'MODEL_PLACEHOLDER_M910' },
        },
      ],
    },
    '2026-11-28T01:00:00Z',
  );
  assert.equal(withConfigTag.snapshot.modelsBySlug['gemini-5-xenon-xhigh'].leavingSoon, true);
  assert.equal(withConfigTag.snapshot.modelsBySlug['gemini-5-xenon-xhigh'].leavingSoonSource, 'config');
  assert.equal(withConfigTag.snapshot.modelsBySlug['gemini-5-helium-low'].leavingSoon, false);
  assert.equal(withConfigTag.snapshot.modelsBySlug['gemini-5-helium-low'].leavingSoonSource, 'avail');

  const availOnlyNext = mod.parseAvailableModelsCatalog(makeXenonCatalog(), {}, '2026-11-28T01:05:00Z');
  assert.equal(availOnlyNext.snapshot.modelsBySlug['gemini-5-xenon-xhigh'].leavingSoon, false);
  assert.equal(availOnlyNext.snapshot.modelsBySlug['gemini-5-xenon-xhigh'].leavingSoonSource, 'avail');

  const mergedAfterAvailOnly = mod.mergeModelCatalogSnapshots(withConfigTag.snapshot, availOnlyNext.snapshot);
  assert.equal(
    mergedAfterAvailOnly.modelsBySlug['gemini-5-xenon-xhigh'].leavingSoon,
    true,
    'avail-only refresh must not clobber leavingSoon sourced from clientModelConfigs',
  );
  assert.equal(mergedAfterAvailOnly.modelsBySlug['gemini-5-xenon-xhigh'].leavingSoonSource, 'config');

  // Authoritative clearing within parseAvailableModelsCatalog when rawModels had Leaving soon but clientModelConfigs cleared tagTitle
  const availTagged = makeXenonCatalog();
  availTagged.response.models['gemini-5-xenon-xhigh'].tagTitle = 'Leaving soon';
  const clearedByConfig = mod.parseAvailableModelsCatalog(
    availTagged,
    {
      clientModelConfigs: [
        {
          modelId: 'gemini-5-xenon-xhigh',
          label: 'Gemini 5 Xenon (XHigh)',
          tagTitle: '',
          modelOrAlias: { model: 'MODEL_PLACEHOLDER_M910' },
        },
      ],
    },
    '2026-11-28T01:10:00Z',
  );
  assert.equal(clearedByConfig.snapshot.modelsBySlug['gemini-5-xenon-xhigh'].leavingSoon, false);
  assert.equal(clearedByConfig.snapshot.modelsBySlug['gemini-5-xenon-xhigh'].leavingSoonSource, 'config');
});

test('CM-2.1: defaultModelCatalogPath honors PLUGIN_DATA, ANTIGRAVITY_EXECUTABLE_DATA_DIR, and ANTIGRAVITY_SIDECAR_APP_DATA_DIR with fail-closed validation', async () => {
  clearModelCatalogState();
  const { defaultModelCatalogPath, syncModelCatalog } = await import('../lib/model-catalog.mjs');

  assert.equal(
    defaultModelCatalogPath({ PLUGIN_DATA: '/var/plugin-data' }, { platform: 'linux' }),
    '/var/plugin-data/model-catalog-cache.json'
  );
  assert.equal(
    defaultModelCatalogPath(
      { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/p/sidecar_data/context-monitor/data' },
      { platform: 'linux' }
    ),
    '/var/p/sidecar_data/context-monitor/data/model-catalog-cache.json'
  );
  assert.equal(
    defaultModelCatalogPath(
      { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/p/sidecar_data/context-monitor' },
      { platform: 'linux' }
    ),
    '/var/p/sidecar_data/context-monitor/data/model-catalog-cache.json'
  );
  assert.equal(
    defaultModelCatalogPath(
      { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/p/sidecar_data/hangar/data' },
      { platform: 'linux' }
    ),
    '/var/p/sidecar_data/context-monitor/data/model-catalog-cache.json'
  );
  assert.equal(
    defaultModelCatalogPath(
      { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: 'D:\\canary-profile' },
      { platform: 'win32' }
    ),
    'D:\\canary-profile\\sidecar_data\\context-monitor\\data\\model-catalog-cache.json'
  );
  assert.equal(
    defaultModelCatalogPath(
      { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: 'relative/bad', HOME: '/var/host' },
      { platform: 'linux' }
    ),
    '',
    'invalid ANTIGRAVITY_SIDECAR_APP_DATA_DIR fails closed to empty string'
  );

  const tmp = mkdtempSync(join(tmpdir(), 'cm21-cat-'));
  try {
    syncModelCatalog(makeXenonCatalog(), {}, {
      env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: tmp },
      lsAddress: '127.0.0.1:59981',
    });
    const expectedPath = join(tmp, 'sidecar_data', 'context-monitor', 'data', 'model-catalog-cache.json');
    assert.equal(existsSync(expectedPath), true);
  } finally {
    clearModelCatalogState();
    rmSync(tmp, { recursive: true, force: true });
  }
});
