import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { clearCostLedgerCaches, computeSessionCostTelemetry, flushAllCostLedgers } from '../lib/cost-ledger.mjs';
import { getLastLiveQuotaFetchAt, invalidateQuotaRpcs } from '../lib/rpc-cache.mjs';

function makeFakeRpc(routes = {}) {
  const calls = [];
  return {
    calls,
    options: {
      lsAddress: '127.0.0.1:58888',
      csrfToken: 'tok',
      fetchFn: async (url, init) => {
        const method = url.split('/').pop();
        const body = init?.body ? JSON.parse(init.body) : {};
        calls.push({ method, body });
        const handler = routes[method];
        const out = typeof handler === 'function' ? handler(body) : (handler || {});
        return { ok: true, status: 200, text: async () => JSON.stringify(out) };
      },
    },
  };
}

test('computeSessionCostTelemetry rolls up child subagents, strips bulky systemPrompt/tools, and tolerates unloaded 0-metadata workers', async () => {
  clearCostLedgerCaches();
  const rpc = makeFakeRpc({
    GetCascadeTrajectoryGeneratorMetadata: ({ cascadeId }) => {
      if (cascadeId === 'sub-research') {
        return {
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                responseModel: 'gemini-3-8-flash',
                systemPrompt: 'X'.repeat(50_000),
                tools: [{ name: 'huge_tool', description: 'Y'.repeat(50_000) }],
                usage: { inputTokens: 15_000, cacheReadTokens: 45_000, outputTokens: 1_200 },
              },
            },
          ],
        };
      }
      return { generatorMetadata: [] };
    },
  });

  const steps = [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Audit MCP schemas' }, metadata: { createdAt: '2026-11-26T10:00:00Z' } },
    {
      type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
      invokeSubagent: { subagent: { typeName: 'research', role: 'Researcher' }, result: { conversationId: 'sub-research' } },
      metadata: { createdAt: '2026-11-26T10:00:05Z', completedAt: '2026-11-26T10:00:25Z' },
    },
  ];
  const generators = [
    {
      stepIndices: [1],
      chatModel: {
        responseModel: 'gemini-4-carbon',
        usage: { inputTokens: 20_000, cacheReadTokens: 100_000, outputTokens: 1_000 },
      },
    },
  ];
  const subagents = {
    rootCascadeId: 'root-1',
    totalCount: 2,
    items: [
      {
        cascadeId: 'sub-research',
        parentConversationId: 'root-1',
        rootConversationId: 'root-1',
        nestingDepth: 1,
        role: 'Researcher',
        title: 'Researcher',
        stepCount: 4,
        lastModifiedTime: '2026-11-26T10:00:25Z',
        status: 'CASCADE_RUN_STATUS_IDLE',
        spawnStepIndex: 1,
      },
      {
        cascadeId: 'sub-unloaded',
        parentConversationId: 'root-1',
        rootConversationId: 'root-1',
        nestingDepth: 1,
        role: '@disk-worker',
        title: '@disk-worker',
        stepCount: 3,
        status: 'CASCADE_RUN_STATUS_IDLE',
        transcriptUsage: { contextTokens: 12_000, totalOutputTokens: 400, cumulativeTokens: 12_400 },
      },
    ],
  };

  const res = await computeSessionCostTelemetry({
    cascadeId: 'root-1',
    session: { cascadeId: 'root-1', title: 'Root Session', isSubagent: false },
    generatorMetadataList: generators,
    steps,
    subagents,
    modelMeta: { badgeLabel: 'Gemini 4 Carbon (High)', isCustom: false },
    planUsage: { activeGroupId: 'gemini', customModel: false, fiveHour: { remainingFraction: 0.9 }, weekly: { remainingFraction: 0.8 } },
    liveQuotaFetchAtMs: 1_000,
    isExecuting: false,
    nowMs: 1_764_150_000_000,
    options: { ...rpc.options, ledgerPath: false, ratesPath: false },
  });

  assert.equal(res.cost.callCount, 2);
  assert.equal(res.cost.inputTokens, 35_000);
  assert.equal(res.cost.cacheReadTokens, 145_000);
  assert.equal(res.cost.outputTokens, 2_200);
  assert.equal(res.cost.breakdownRows.length, 2);
  assert.equal(res.cost.breakdownRows[0].label, 'Main · Carbon');
  assert.equal(res.cost.breakdownRows[1].label, 'Researcher · Flash');
  assert.ok(res.subagents.formattedSubagentCost.startsWith('$'));

  // Second poll with identical subagent signature hits childUsageCache with 0 new child RPCs
  const prevRpcCount = rpc.calls.length;
  await computeSessionCostTelemetry({
    cascadeId: 'root-1',
    session: { cascadeId: 'root-1', title: 'Root Session', isSubagent: false },
    generatorMetadataList: generators,
    steps,
    subagents,
    modelMeta: { badgeLabel: 'Gemini 4 Carbon (High)', isCustom: false },
    planUsage: { activeGroupId: 'gemini', customModel: false, fiveHour: { remainingFraction: 0.9 }, weekly: { remainingFraction: 0.8 } },
    liveQuotaFetchAtMs: 1_000,
    isExecuting: false,
    nowMs: 1_764_150_002_000,
    options: { ...rpc.options, ledgerPath: false, ratesPath: false },
  });
  assert.equal(rpc.calls.length, prevRpcCount, 'unchanged child subagents hit childUsageCache with 0 extra RPCs');
});

test('computeSessionCostTelemetry segments multi-round invoke_subagent + send_message loops into flat rounds', async () => {
  clearCostLedgerCaches();
  const rpc = makeFakeRpc({
    GetCascadeTrajectorySteps: ({ cascadeId }) => {
      if (cascadeId === 'sub-art') {
        return {
          steps: [
            { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', metadata: { source: 'CORTEX_STEP_SOURCE_SYSTEM' }, systemMessage: { message: '[Message] timestamp=2026-11-26T15:10:00Z sender=root-rig priority=HIGH content=Review Round 1' } },
            { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'Critique 1' } },
            { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', metadata: { source: 'CORTEX_STEP_SOURCE_SYSTEM' }, systemMessage: { message: '[Message] timestamp=2026-11-26T15:25:00Z sender=root-rig priority=HIGH content=Review Round 2' } },
            { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'Approved' } },
          ],
        };
      }
      return { steps: [] };
    },
    GetCascadeTrajectoryGeneratorMetadata: ({ cascadeId }) => {
      if (cascadeId === 'sub-art') {
        return {
          generatorMetadata: [
            { stepIndices: [1], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 70_000, cacheReadTokens: 200_000, outputTokens: 8_000 } } },
            { stepIndices: [3], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 80_000, cacheReadTokens: 300_000, outputTokens: 9_000 } } },
          ],
        };
      }
      return { generatorMetadata: [] };
    },
  });

  const parentSteps = [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Build rig and iterate with Art Director' }, metadata: { createdAt: '2026-11-26T15:08:42Z' } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'Setup rig' } },
    { type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT', invokeSubagent: { subagent: { role: 'Art Director' }, result: { conversationId: 'sub-art' } } },
    { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', systemMessage: { message: '[Message] timestamp=2026-11-26T15:12:00Z sender=sub-art priority=HIGH content=Fix weights' } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { toolCalls: [{ name: 'send_message', argumentsJson: JSON.stringify({ Recipient: 'sub-art', Message: 'Updated weights' }) }] } },
    { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', systemMessage: { message: '[Message] timestamp=2026-11-26T15:28:00Z sender=sub-art priority=HIGH content=Looks great' } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'Saved final rig' }, metadata: { completedAt: '2026-11-26T16:48:38Z' } },
  ];
  const parentGenerators = [
    { stepIndices: [1], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 50_000, cacheReadTokens: 400_000, outputTokens: 5_000 } } },
    { stepIndices: [2], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 30_000, cacheReadTokens: 450_000, outputTokens: 4_000 } } },
    { stepIndices: [4], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 40_000, cacheReadTokens: 500_000, outputTokens: 6_000 } } },
    { stepIndices: [6], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 20_000, cacheReadTokens: 520_000, outputTokens: 3_000 } } },
  ];
  const subagents = {
    rootCascadeId: 'root-rig',
    totalCount: 1,
    items: [
      {
        cascadeId: 'sub-art',
        parentConversationId: 'root-rig',
        rootConversationId: 'root-rig',
        nestingDepth: 1,
        role: 'Art Director',
        title: 'Art Director',
        stepCount: 4,
        lastModifiedTime: '2026-11-26T15:28:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE',
        spawnStepIndex: 2,
      },
    ],
  };

  const { cost } = await computeSessionCostTelemetry({
    cascadeId: 'root-rig',
    session: { cascadeId: 'root-rig', title: 'Rig Run', isSubagent: false },
    generatorMetadataList: parentGenerators,
    steps: parentSteps,
    subagents,
    modelMeta: { badgeLabel: 'Gemini 4 Carbon (High)', isCustom: false },
    planUsage: { activeGroupId: 'gemini', customModel: false, fiveHour: { remainingFraction: 0.8 }, weekly: { remainingFraction: 0.7 } },
    liveQuotaFetchAtMs: 2_000,
    isExecuting: false,
    nowMs: 1_764_160_000_000,
    options: { ...rpc.options, ledgerPath: false, ratesPath: false },
  });

  assert.equal(cost.turns.length, 1);
  const rounds = cost.turns[0].rounds;
  assert.deepEqual(
    rounds.map((r) => r.label),
    ['0. Pre-dispatch setup', 'Round 1 · Art Director', 'Round 2 · Art Director', 'Final wrap-up']
  );
  assert.equal(rounds[1].subCalls, 1);
  assert.equal(rounds[2].subCalls, 1);
  assert.ok(cost.markdownReport.includes('Per-Round Totals'));
});

test('live-sample-gated quota tracking ignores 30s cached hits, apportions multi-turn drops, and clamps resets to 0', async () => {
  clearCostLedgerCaches();
  const dir = mkdtempSync(join(tmpdir(), 'cm-ledger-quota-'));
  const ledgerPath = join(dir, 'cost-ledger.json');
  try {
    // Seed corrupt ledger first to verify safe recovery
    writeFileSync(ledgerPath, '{ corrupt', 'utf8');

    const baseSteps = [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Pre-existing turn 1' }, status: 'CORTEX_STEP_STATUS_DONE' },
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE' },
    ];
    const baseGens = [
      { stepIndices: [1], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 500 } } },
    ];

    // Poll 1: First sight of pre-existing settled Turn 1 -> Turn 1 is observed: false
    const p1 = await computeSessionCostTelemetry({
      cascadeId: 'chat-q',
      session: { cascadeId: 'chat-q', title: 'Quota Chat', isSubagent: false, status: 'CASCADE_RUN_STATUS_IDLE' },
      generatorMetadataList: baseGens,
      steps: baseSteps,
      subagents: { items: [] },
      modelMeta: { badgeLabel: 'Gemini 4 Carbon', isCustom: false },
      planUsage: {
        activeGroupId: 'gemini',
        customModel: false,
        fiveHour: { remainingFraction: 0.90, resetTime: '2026-11-26T20:00:00Z' },
        weekly: { remainingFraction: 0.80, resetTime: '2026-11-30T00:00:00Z' },
      },
      liveQuotaFetchAtMs: 1_000,
      isExecuting: false,
      nowMs: 10_000,
      options: { ledgerPath, ratesPath: false },
    });
    assert.equal(p1.cost.turns[0].observed, false);
    assert.equal(p1.cost.turns[0].delta5hPct, null);

    // Poll 2 (cached 30s hit: same liveQuotaFetchAtMs = 1_000): Turn 2 ($0.10) and Turn 3 ($0.30) both execute!
    const steps23 = [
      ...baseSteps,
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Live turn 2' }, status: 'CORTEX_STEP_STATUS_DONE' },
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE' },
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Live turn 3' }, status: 'CORTEX_STEP_STATUS_DONE' },
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE' },
    ];
    const gens23 = [
      ...baseGens,
      { stepIndices: [3], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 50_000, cacheReadTokens: 0, outputTokens: 0 } } }, // $0.10
      { stepIndices: [5], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 150_000, cacheReadTokens: 0, outputTokens: 0 } } }, // $0.30
    ];

    await computeSessionCostTelemetry({
      cascadeId: 'chat-q',
      session: { cascadeId: 'chat-q', title: 'Quota Chat', isSubagent: false, status: 'CASCADE_RUN_STATUS_RUNNING' },
      generatorMetadataList: gens23,
      steps: steps23,
      subagents: { items: [] },
      modelMeta: { badgeLabel: 'Gemini 4 Carbon', isCustom: false },
      planUsage: {
        activeGroupId: 'gemini',
        customModel: false,
        fiveHour: { remainingFraction: 0.90, resetTime: '2026-11-26T20:00:00Z' },
        weekly: { remainingFraction: 0.80, resetTime: '2026-11-30T00:00:00Z' },
      },
      liveQuotaFetchAtMs: 1_000, // Cached hit! Must not advance baseline
      isExecuting: true,
      nowMs: 15_000,
      options: { ledgerPath, ratesPath: false },
    });

    // Poll 3 (fresh live quota fetch at 31_000: 5h dropped 2.00%, weekly dropped 0.40%)
    const p3 = await computeSessionCostTelemetry({
      cascadeId: 'chat-q',
      session: { cascadeId: 'chat-q', title: 'Quota Chat', isSubagent: false, status: 'CASCADE_RUN_STATUS_IDLE' },
      generatorMetadataList: gens23,
      steps: steps23,
      subagents: { items: [] },
      modelMeta: { badgeLabel: 'Gemini 4 Carbon', isCustom: false },
      planUsage: {
        activeGroupId: 'gemini',
        customModel: false,
        fiveHour: { remainingFraction: 0.88, resetTime: '2026-11-26T20:00:00Z' },
        weekly: { remainingFraction: 0.796, resetTime: '2026-11-30T00:00:00Z' },
      },
      liveQuotaFetchAtMs: 31_000,
      isExecuting: false,
      nowMs: 31_000,
      options: { ledgerPath, ratesPath: false },
    });

    assert.equal(p3.cost.turns[0].observed, false);
    assert.equal(p3.cost.turns[1].observed, true);
    assert.equal(p3.cost.turns[2].observed, true);
    // 1:3 cost ratio ($0.10 vs $0.30) -> Turn 2 gets 0.50% 5h / 0.10% wk; Turn 3 gets 1.50% 5h / 0.30% wk
    assert.ok(Math.abs(p3.cost.turns[1].delta5hPct - 0.5) < 1e-6);
    assert.ok(Math.abs(p3.cost.turns[2].delta5hPct - 1.5) < 1e-6);
    assert.ok(Math.abs(p3.cost.quota.deltaWeeklyPct - 0.4) < 1e-6);

    // Poll 4: 5h window resets back to 1.00 -> never produces negative burn!
    const p4 = await computeSessionCostTelemetry({
      cascadeId: 'chat-q',
      session: { cascadeId: 'chat-q', title: 'Quota Chat', isSubagent: false, status: 'CASCADE_RUN_STATUS_IDLE' },
      generatorMetadataList: gens23,
      steps: steps23,
      subagents: { items: [] },
      modelMeta: { badgeLabel: 'Gemini 4 Carbon', isCustom: false },
      planUsage: {
        activeGroupId: 'gemini',
        customModel: false,
        fiveHour: { remainingFraction: 1.0, resetTime: '2026-11-27T01:00:00Z' },
        weekly: { remainingFraction: 0.796, resetTime: '2026-11-30T00:00:00Z' },
      },
      liveQuotaFetchAtMs: 62_000,
      isExecuting: false,
      nowMs: 62_000,
      options: { ledgerPath, ratesPath: false },
    });
    assert.ok(Math.abs(p4.cost.quota.delta5hPct - 2.0) < 1e-6, 'upward reset clamped to 0 additional burn');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pinned subagent inspection skips cost-ledger.json insertion to avoid 7-day double counting and prunes >8d entries', async () => {
  clearCostLedgerCaches();
  assert.equal(typeof invalidateQuotaRpcs, 'function');
  assert.equal(typeof getLastLiveQuotaFetchAt, 'function');

  const dir = mkdtempSync(join(tmpdir(), 'cm-ledger-sub-'));
  const ledgerPath = join(dir, 'cost-ledger.json');
  const nowMs = 1_764_200_000_000;
  try {
    writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        quotaTrackers: {},
        conversations: {
          'stale-9d': {
            cascadeId: 'stale-9d',
            title: 'Old Chat',
            modelLabel: 'Flash',
            lastActiveAt: nowMs - 9 * 86_400_000,
            byModel: { flash: { inTok: 50_000, cacheTok: 0, outTok: 1_000 } },
            turns: {},
          },
          'root-parent': {
            cascadeId: 'root-parent',
            title: 'Parent Chat',
            modelLabel: 'Carbon',
            lastActiveAt: nowMs - 3_600_000,
            byModel: { carbon: { inTok: 100_000, cacheTok: 0, outTok: 2_000 } },
            turns: {},
          },
        },
      }),
      'utf8'
    );

    const subRes = await computeSessionCostTelemetry({
      cascadeId: 'sub-child-1',
      session: {
        cascadeId: 'sub-child-1',
        title: 'Worker Subagent',
        isSubagent: true,
        parentConversationId: 'root-parent',
        rootConversationId: 'root-parent',
      },
      generatorMetadataList: [
        { stepIndices: [1], chatModel: { responseModel: 'gemini-3-8-flash', usage: { inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 500 } } },
      ],
      steps: [{ type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', systemMessage: { message: 'Do task' } }],
      subagents: { items: [] },
      modelMeta: { badgeLabel: '3.8 Flash', isCustom: false },
      planUsage: { activeGroupId: 'gemini', customModel: false, fiveHour: { remainingFraction: 0.8 }, weekly: { remainingFraction: 0.7 } },
      liveQuotaFetchAtMs: 5_000,
      isExecuting: false,
      nowMs,
      options: { ledgerPath, ratesPath: false },
    });

    assert.equal(subRes.cost.quota.observed, false, 'subagent scope shows unobserved root quota');
    assert.equal(subRes.cost.rollup.chatCount, 1, 'only root-parent remains in 7d rollup; stale-9d excluded and sub-child-1 not added');

    // Trigger a root save to flush 8-day pruning to disk
    await computeSessionCostTelemetry({
      cascadeId: 'root-parent',
      session: { cascadeId: 'root-parent', title: 'Parent Chat', isSubagent: false, status: 'CASCADE_RUN_STATUS_IDLE' },
      generatorMetadataList: [
        { stepIndices: [1], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 2_000 } } },
      ],
      steps: [{ type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Hi' } }],
      subagents: { items: [] },
      modelMeta: { badgeLabel: 'Carbon', isCustom: false },
      planUsage: { activeGroupId: 'gemini', customModel: false, fiveHour: { remainingFraction: 0.8 }, weekly: { remainingFraction: 0.7 } },
      liveQuotaFetchAtMs: 5_000,
      isExecuting: false,
      nowMs,
      options: { ledgerPath, ratesPath: false },
    });

    const onDisk = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal('sub-child-1' in onDisk.conversations, false);
    assert.equal('stale-9d' in onDisk.conversations, false);
    assert.equal('root-parent' in onDisk.conversations, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('empty unhydrated planUsage groups never poison quotaTrackers with phantom 100% -> X% drops', async () => {
  clearCostLedgerCaches();
  const dir = mkdtempSync(join(tmpdir(), 'cm-ledger-empty-q-'));
  const ledgerPath = join(dir, 'cost-ledger.json');
  try {
    const steps = [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Turn 1' }, status: 'CORTEX_STEP_STATUS_RUNNING' },
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_RUNNING' },
    ];
    const gens = [
      { stepIndices: [1], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 50_000, cacheReadTokens: 0, outputTokens: 1_000 } } },
    ];

    // Poll 1: Cold LS returns empty quota (groups: [], fallback 1.0 remainingFraction)
    await computeSessionCostTelemetry({
      cascadeId: 'chat-cold-q',
      session: { cascadeId: 'chat-cold-q', title: 'Cold Quota', isSubagent: false },
      generatorMetadataList: gens,
      steps,
      subagents: { items: [] },
      modelMeta: { badgeLabel: 'Carbon', isCustom: false },
      planUsage: { activeGroupId: 'gemini', customModel: false, groups: [], fiveHour: { remainingFraction: 1, resetTime: null }, weekly: { remainingFraction: 1, resetTime: null } },
      liveQuotaFetchAtMs: 1_000,
      isExecuting: true,
      nowMs: 1_000,
      options: { ledgerPath, ratesPath: false },
    });

    // Poll 2: Real quota hydrates at 58% 5h / 40% wk -> establishes baseline with 0% phantom drop!
    const r2 = await computeSessionCostTelemetry({
      cascadeId: 'chat-cold-q',
      session: { cascadeId: 'chat-cold-q', title: 'Cold Quota', isSubagent: false },
      generatorMetadataList: gens,
      steps,
      subagents: { items: [] },
      modelMeta: { badgeLabel: 'Carbon', isCustom: false },
      planUsage: {
        activeGroupId: 'gemini',
        customModel: false,
        groups: [{ id: 'gemini' }],
        fiveHour: { remainingFraction: 0.58, resetTime: '2026-11-26T20:00:00Z' },
        weekly: { remainingFraction: 0.40, resetTime: '2026-11-30T00:00:00Z' },
      },
      liveQuotaFetchAtMs: 5_000,
      isExecuting: false,
      nowMs: 5_000,
      options: { ledgerPath, ratesPath: false },
    });
    assert.equal(r2.cost.quota.delta5hPct, 0, 'cold {} -> 58% hydration must not record a 42% phantom drop');

    // Poll 3: Transient empty {} mid-session at 9_000 followed by 57% at 14_000 -> records exact 1.00% drop
    await computeSessionCostTelemetry({
      cascadeId: 'chat-cold-q',
      session: { cascadeId: 'chat-cold-q', title: 'Cold Quota', isSubagent: false },
      generatorMetadataList: gens,
      steps,
      subagents: { items: [] },
      modelMeta: { badgeLabel: 'Carbon', isCustom: false },
      planUsage: { activeGroupId: 'gemini', customModel: false, groups: [], fiveHour: { remainingFraction: 1, resetTime: null }, weekly: { remainingFraction: 1, resetTime: null } },
      liveQuotaFetchAtMs: 9_000,
      isExecuting: true,
      nowMs: 9_000,
      options: { ledgerPath, ratesPath: false },
    });
    const gens2 = [
      ...gens,
      { stepIndices: [1], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 25_000, cacheReadTokens: 0, outputTokens: 500 } } },
    ];
    const r4 = await computeSessionCostTelemetry({
      cascadeId: 'chat-cold-q',
      session: { cascadeId: 'chat-cold-q', title: 'Cold Quota', isSubagent: false },
      generatorMetadataList: gens2,
      steps,
      subagents: { items: [] },
      modelMeta: { badgeLabel: 'Carbon', isCustom: false },
      planUsage: {
        activeGroupId: 'gemini',
        customModel: false,
        groups: [{ id: 'gemini' }],
        fiveHour: { remainingFraction: 0.57, resetTime: '2026-11-26T20:00:00Z' },
        weekly: { remainingFraction: 0.398, resetTime: '2026-11-30T00:00:00Z' },
      },
      liveQuotaFetchAtMs: 14_000,
      isExecuting: false,
      nowMs: 14_000,
      options: { ledgerPath, ratesPath: false },
    });
    assert.ok(Math.abs(r4.cost.quota.delta5hPct - 1.0) < 1e-6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-turn send_message subagent cursor advances across turns, L2 subagents stay on ancestor turn, and 3d-old active chats stay out of Today rollup', async () => {
  clearCostLedgerCaches();
  const dir = mkdtempSync(join(tmpdir(), 'cm-ledger-multiturn-'));
  const ledgerPath = join(dir, 'cost-ledger.json');
  const ratesPath = join(dir, 'rates.json');
  const nowMs = Date.parse('2026-11-26T18:00:00Z');
  const threeDaysAgoIso = '2026-11-23T12:00:00Z';
  try {
    const rpc = makeFakeRpc({
      GetCascadeTrajectorySteps: ({ cascadeId }) => {
        if (cascadeId === 'sub-art') {
          return {
            steps: [
              { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Turn 1 brief' } },
              { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'T1 reply' } },
              { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', metadata: { source: 'CORTEX_STEP_SOURCE_SYSTEM' }, systemMessage: { message: '[Message] timestamp=2026-11-23T11:57:10Z sender=chat-3d priority=HIGH content=Turn 2 round 1' } },
              { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'T2 R1 reply' } },
              { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', metadata: { source: 'CORTEX_STEP_SOURCE_SYSTEM' }, systemMessage: { message: '[Message] timestamp=2026-11-23T11:58:10Z sender=chat-3d priority=HIGH content=Turn 2 round 2' } },
              { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'T2 R2 reply' } },
            ],
          };
        }
        return { steps: [] };
      },
      GetCascadeTrajectoryGeneratorMetadata: ({ cascadeId }) => {
        if (cascadeId === 'sub-art') {
          return {
            generatorMetadata: [
              { stepIndices: [1], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 50_000, cacheReadTokens: 0, outputTokens: 0 } } }, // $0.10
              { stepIndices: [3], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 0 } } }, // $0.20
              { stepIndices: [5], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 150_000, cacheReadTokens: 0, outputTokens: 0 } } }, // $0.30
            ],
          };
        }
        if (cascadeId === 'sub-l2') {
          return {
            generatorMetadata: [
              { stepIndices: [1], chatModel: { responseModel: 'gemini-3-8-flash', usage: { inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 0 } } }, // $0.03
            ],
          };
        }
        return { generatorMetadata: [] };
      },
    });

    const steps = [
      // Turn 1 spawns sub-art (and sub-art spawned L2 sub-l2 with spawnStepIndex: null on root)
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Turn 1 start' }, metadata: { createdAt: '2026-11-23T11:55:00Z' } },
      { type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT', invokeSubagent: { subagent: { role: 'Art Director' }, result: { conversationId: 'sub-art' } } },
      { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', systemMessage: { message: '[Message] timestamp=2026-11-23T11:56:00Z sender=sub-art priority=HIGH content=Done T1' } },
      // Turn 2 sends two follow-up messages to sub-art
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Turn 2 iterate twice' }, metadata: { createdAt: '2026-11-23T11:57:00Z' } },
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { toolCalls: [{ name: 'send_message', argumentsJson: JSON.stringify({ Recipient: 'sub-art', Message: 'Pass 1' }) }] } },
      { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', systemMessage: { message: '[Message] timestamp=2026-11-23T11:58:00Z sender=sub-art priority=HIGH content=R1' } },
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { toolCalls: [{ name: 'send_message', argumentsJson: JSON.stringify({ Recipient: 'sub-art', Message: 'Pass 2' }) }] }, metadata: { completedAt: threeDaysAgoIso } },
      { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', systemMessage: { message: '[Message] timestamp=2026-11-23T11:59:00Z sender=sub-art priority=HIGH content=R2' } },
    ];
    const gens = [
      { stepIndices: [1], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0 } } }, // $0.02
      { stepIndices: [4], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0 } } }, // $0.02
      { stepIndices: [6], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0 } } }, // $0.02
    ];
    const subagents = {
      rootCascadeId: 'chat-3d',
      totalCount: 2,
      items: [
        { cascadeId: 'sub-art', parentConversationId: 'chat-3d', rootConversationId: 'chat-3d', nestingDepth: 1, role: 'Art Director', stepCount: 6, status: 'CASCADE_RUN_STATUS_IDLE', spawnStepIndex: 1 },
        { cascadeId: 'sub-l2', parentConversationId: 'sub-art', rootConversationId: 'chat-3d', nestingDepth: 2, role: 'Helper L2', stepCount: 2, status: 'CASCADE_RUN_STATUS_IDLE', spawnStepIndex: null },
      ],
    };

    const res = await computeSessionCostTelemetry({
      cascadeId: 'chat-3d',
      session: { cascadeId: 'chat-3d', title: 'Three Days Old', isSubagent: false, lastModifiedTime: threeDaysAgoIso },
      generatorMetadataList: gens,
      steps,
      subagents,
      modelMeta: { badgeLabel: 'Carbon', isCustom: false },
      planUsage: { activeGroupId: 'gemini', groups: [{ id: 'gemini' }], fiveHour: { remainingFraction: 0.9, resetTime: '2026-11-26T22:00:00Z' }, weekly: { remainingFraction: 0.8, resetTime: '2026-11-30T00:00:00Z' } },
      liveQuotaFetchAtMs: 1_000,
      isExecuting: false,
      nowMs,
      options: { ...rpc.options, ledgerPath, ratesPath },
    });

    // Turn 1: Main ($0.02) + sub-art subTurn 1 ($0.10) + sub-l2 3.8 Flash promo ($0.075) = $0.195
    assert.ok(Math.abs(res.cost.turns[0].totalCostUsd - 0.195) < 1e-6, `Turn 1 expected $0.195, got ${res.cost.turns[0].totalCostUsd}`);
    // Turn 2: Main ($0.04) + sub-art subTurn 2 ($0.20) + sub-art subTurn 3 ($0.30) = $0.54
    assert.ok(Math.abs(res.cost.turns[1].totalCostUsd - 0.54) < 1e-6, `Turn 2 expected $0.54, got ${res.cost.turns[1].totalCostUsd}`);
    assert.equal(res.cost.turns[1].rounds.length, 2);
    assert.ok(Math.abs(res.cost.turns[1].rounds[0].totalCostUsd - 0.22) < 1e-6, 'Turn 2 Round 1 pairs with subTurn[1] ($0.20), not subTurn[0]');
    assert.ok(Math.abs(res.cost.turns[1].rounds[1].totalCostUsd - 0.32) < 1e-6, 'Turn 2 Round 2 pairs with subTurn[2] ($0.30)');

    // 3d-old idle chat viewed today keeps 3d-ago bucket and $0.00 Today rollup
    assert.equal(res.cost.rollup.todayCostUsd, 0);
    assert.ok(Math.abs(res.cost.rollup.sevenDayCostUsd - 0.735) < 1e-6);

    // Live rate override edit re-prices cached child subagents without new RPCs
    writeFileSync(ratesPath, JSON.stringify({ models: { flash: { in: 1.0, cache: 0.1, out: 5.0 } } }), 'utf8');
    const prevRpcs = rpc.calls.length;
    const resUpdatedRate = await computeSessionCostTelemetry({
      cascadeId: 'chat-3d',
      session: { cascadeId: 'chat-3d', title: 'Three Days Old', isSubagent: false, lastModifiedTime: threeDaysAgoIso },
      generatorMetadataList: gens,
      steps,
      subagents,
      modelMeta: { badgeLabel: 'Carbon', isCustom: false },
      planUsage: { activeGroupId: 'gemini', groups: [{ id: 'gemini' }], fiveHour: { remainingFraction: 0.9, resetTime: '2026-11-26T22:00:00Z' }, weekly: { remainingFraction: 0.8, resetTime: '2026-11-30T00:00:00Z' } },
      liveQuotaFetchAtMs: 1_000,
      isExecuting: true, // Throttled write (< 5s since last flush)
      nowMs: nowMs + 1_000,
      options: { ...rpc.options, ledgerPath, ratesPath },
    });
    assert.equal(rpc.calls.length, prevRpcs);
    // sub-l2 100k flash input increased from $0.075 to $0.10 (+$0.025 -> total $0.76)
    assert.ok(Math.abs(resUpdatedRate.cost.totalCostUsd - 0.76) < 1e-6);

    // flushAllCostLedgers flushes dirty throttled state synchronously on exit
    flushAllCostLedgers();
    const diskAfterFlush = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(diskAfterFlush.conversations['chat-3d'].lastActiveAt, nowMs + 1_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-day idle pauses between user prompts do not inflate durationFormatted, and AI Credits + billing context + compute shares populate cleanly', async () => {
  clearCostLedgerCaches();
  const steps = [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Day 1 prompt' }, metadata: { createdAt: '2026-11-17T16:24:00Z' } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { createdAt: '2026-11-17T16:24:05Z', completedAt: '2026-11-17T16:26:00Z' } },
    // 9.5 days of closed laptop between Turn 1 and Turn 2!
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Day 10 overage prompt' }, metadata: { createdAt: '2026-11-27T02:10:00Z' } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { createdAt: '2026-11-27T02:10:10Z', completedAt: '2026-11-27T02:25:00Z' } },
  ];
  const gens = [
    {
      stepIndices: [1],
      chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 50_000, cacheReadTokens: 0, outputTokens: 0 } }, // $0.10
    },
    {
      stepIndices: [3],
      chatModel: {
        responseModel: 'gemini-4-carbon',
        consumedCredits: [{ creditType: 'GOOGLE_ONE_AI', creditAmount: 420 }],
        usage: { inputTokens: 150_000, cacheReadTokens: 0, outputTokens: 0 }, // $0.30
      },
    },
  ];

  const { cost } = await computeSessionCostTelemetry({
    cascadeId: 'chat-multiday',
    session: { cascadeId: 'chat-multiday', title: 'Multi-day Chat', isSubagent: false },
    generatorMetadataList: gens,
    steps,
    subagents: { items: [] },
    modelMeta: { badgeLabel: 'Gemini 4 Carbon', isCustom: false },
    planUsage: {
      activeGroupId: 'gemini',
      customModel: false,
      groups: [{ id: 'gemini' }],
      fiveHour: { remainingPct: 0, remainingFraction: 0, resetTime: '2026-11-27T06:00:00Z' },
      weekly: { remainingPct: 12, remainingFraction: 0.12, resetTime: '2026-11-30T00:00:00Z' },
      aiCredits: { available: 5169, formattedAvailable: '5,169', useAiCredits: true },
    },
    liveQuotaFetchAtMs: 5_000,
    isExecuting: false,
    nowMs: Date.parse('2026-11-27T02:26:00Z'),
    options: { ledgerPath: false, ratesPath: false },
  });

  // 2m (Turn 1) + 15m (Turn 2) = 17m active runtime (NOT 226h!)
  assert.equal(cost.durationFormatted, '17m');
  assert.equal(cost.timeWindow, 'Nov 17 – Nov 27');
  assert.equal(cost.totalCredits, 420);
  assert.equal(cost.formattedCreditsCost, '~$4.20');
  assert.equal(cost.billing.fiveHourLeftPct, 0);
  assert.equal(cost.billing.weeklyLeftPct, 12);
  assert.equal(cost.billing.formattedCreditsAvailable, '5,169');
  assert.equal(cost.turns[0].shareOfSessionPct, '25.0%');
  assert.equal(cost.turns[1].shareOfSessionPct, '75.0%');
  assert.equal(cost.turns[1].formattedCreditsCost, '~$4.20');
  assert.equal(cost.rollup.sevenDayCredits, 420);
  assert.equal(cost.rollup.formattedSevenDayCreditsCost, '~$4.20');
  assert.match(cost.markdownReport, /AI Credits: -420 cr \(~\$4\.20\)/);
});

test('cold Context-tab poll (includeSubagentCost=false) preserves persisted subagent rollup in cost-ledger.json and active single-step turns report live duration', async () => {
  clearCostLedgerCaches();
  const dir = mkdtempSync(join(tmpdir(), 'cm-ledger-preserve-'));
  const ledgerPath = join(dir, 'cost-ledger.json');
  try {
    const rpc = makeFakeRpc({
      GetCascadeTrajectoryGeneratorMetadata: ({ cascadeId }) => ({
        generatorMetadata: cascadeId === 'sub-1'
          ? [{ stepIndices: [1], chatModel: { responseModel: 'gemini-4-carbon', consumedCredits: [{ creditAmount: 50 }], usage: { inputTokens: 100_000, outputTokens: 0 } } }]
          : [],
      }),
    });
    const steps = [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Spawn worker' }, metadata: { createdAt: '2026-11-27T03:00:00Z' } },
      { type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT', invokeSubagent: { subagent: { role: 'Worker' }, result: { conversationId: 'sub-1' } } },
    ];
    const gens = [
      { stepIndices: [1], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 20_000, outputTokens: 0 } } },
    ];
    const subagents = {
      rootCascadeId: 'root-pres',
      totalCount: 1,
      items: [{ cascadeId: 'sub-1', parentConversationId: 'root-pres', rootConversationId: 'root-pres', nestingDepth: 1, role: 'Worker', stepCount: 3, status: 'CASCADE_RUN_STATUS_IDLE', spawnStepIndex: 1 }],
    };

    // 1. Warm Usage-tab poll persists parent + child (2 calls, 50 credits, $0.24)
    const warm = await computeSessionCostTelemetry({
      cascadeId: 'root-pres',
      session: { cascadeId: 'root-pres', title: 'Preserve Sub', isSubagent: false },
      generatorMetadataList: gens,
      steps,
      subagents,
      modelMeta: { badgeLabel: 'Carbon', isCustom: false },
      planUsage: { activeGroupId: 'gemini', groups: [{ id: 'gemini' }], fiveHour: { remainingFraction: 0.5, resetTime: '2026-11-27T06:00:00Z' }, weekly: { remainingFraction: 0.5, resetTime: '2026-11-30T00:00:00Z' } },
      liveQuotaFetchAtMs: 1_000,
      isExecuting: true,
      includeSubagentCost: true,
      nowMs: Date.parse('2026-11-27T03:00:12Z'),
      options: { ...rpc.options, ledgerPath, ratesPath: false },
    });
    flushAllCostLedgers();
    assert.equal(warm.cost.callCount, 2);
    assert.equal(warm.cost.durationFormatted, '12s', 'active executing single-timestamp turn measures elapsed time against nowMs');

    // 2. Simulate sidecar restart (cold childUsageCache) followed by Context-tab poll (includeSubagentCost: false)
    clearCostLedgerCaches();
    const cold = await computeSessionCostTelemetry({
      cascadeId: 'root-pres',
      session: { cascadeId: 'root-pres', title: 'Preserve Sub', isSubagent: false },
      generatorMetadataList: gens,
      steps,
      subagents,
      modelMeta: { badgeLabel: 'Carbon', isCustom: false },
      planUsage: { activeGroupId: 'gemini', groups: [{ id: 'gemini' }], fiveHour: { remainingFraction: 0.5, resetTime: '2026-11-27T06:00:00Z' }, weekly: { remainingFraction: 0.5, resetTime: '2026-11-30T00:00:00Z' } },
      liveQuotaFetchAtMs: 1_000,
      isExecuting: false,
      includeSubagentCost: false,
      nowMs: Date.parse('2026-11-27T03:00:20Z'),
      options: { ...rpc.options, ledgerPath, ratesPath: false },
    });
    const onDisk = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(onDisk.conversations['root-pres'].callCount, 2, 'Context-tab poll must not wipe persisted subagent callCount');
    assert.equal(onDisk.conversations['root-pres'].totalCredits, 50, 'Context-tab poll must not wipe persisted subagent credits');
    assert.equal(cold.cost.rollup.sevenDayCredits, 50);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unloaded subagents (inRam: false) price accurately from disk transcript.jsonl and persisted children with zero Language Server RPCs', async () => {
  clearCostLedgerCaches();
  const dir = mkdtempSync(join(tmpdir(), 'cm-unloaded-sub-'));
  const ledgerPath = join(dir, 'cost-ledger.json');
  const logsDir = join(dir, 'brain', 'sub-disk-1', '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-11-27T01:00:00Z',
        content: '[Message] timestamp=2026-11-27T01:00:00Z sender=root-disk priority=HIGH content=Round 1 task',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-27T01:00:05Z',
        model: 'gemini-4-neon-high',
        input_tokens: 40_000,
        cache_read_tokens: 100_000,
        output_tokens: 2_000,
      }),
      JSON.stringify({
        step_index: 2,
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-11-27T01:05:00Z',
        content: '[Message] timestamp=2026-11-27T01:05:00Z sender=root-disk priority=HIGH content=Round 2 follow-up',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-27T01:05:10Z',
        model: 'gemini-4-neon-high',
        input_tokens: 10_000,
        cache_read_tokens: 140_000,
        output_tokens: 1_000,
      }),
    ].join('\n'),
    'utf8'
  );
  writeFileSync(
    ledgerPath,
    JSON.stringify({
      version: 1,
      quotaTrackers: {},
      conversations: {
        'root-disk': {
          cascadeId: 'root-disk',
          title: 'Disk Subagents',
          lastActiveAt: Date.parse('2026-11-27T01:10:00Z'),
          children: {
            'sub-persisted-only': {
              modelKey: 'hydrogen',
              modelFull: 'Gemini 4 Hydrogen',
              callCount: 2,
              inTok: 20_000,
              cacheTok: 80_000,
              outTok: 1_000,
              credits: 5,
            },
          },
          turns: {},
        },
      },
    }),
    'utf8'
  );

  try {
    const rpc = makeFakeRpc({
      GetCascadeTrajectoryGeneratorMetadata: () => {
        throw new Error('Must NOT call GetCascadeTrajectoryGeneratorMetadata on unloaded subagents');
      },
      GetCascadeTrajectorySteps: () => {
        throw new Error('Must NOT call GetCascadeTrajectorySteps on unloaded subagents');
      },
    });
    const steps = [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'Run unloaded workers' }, metadata: { createdAt: '2026-11-27T00:59:50Z' } },
      { type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT', invokeSubagent: { subagent: { role: '@worker-neon' }, result: { conversationId: 'sub-disk-1' } } },
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { toolCalls: [{ name: 'send_message', argumentsJson: JSON.stringify({ Recipient: 'sub-disk-1', Message: 'Round 2' }) }] } },
    ];
    const gens = [
      { stepIndices: [2], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 500 } } },
    ];
    const subagents = {
      rootCascadeId: 'root-disk',
      totalCount: 2,
      items: [
        {
          cascadeId: 'sub-disk-1',
          parentConversationId: 'root-disk',
          rootConversationId: 'root-disk',
          inRam: false,
          role: '@worker-neon',
          title: '@worker-neon',
          stepCount: 4,
          status: 'CASCADE_RUN_STATUS_IDLE',
          spawnStepIndex: 1,
        },
        {
          cascadeId: 'sub-persisted-only',
          parentConversationId: 'root-disk',
          rootConversationId: 'root-disk',
          inRam: false,
          role: '@worker-hyd',
          title: '@worker-hyd',
          stepCount: 2,
          status: 'CASCADE_RUN_STATUS_IDLE',
          spawnStepIndex: 1,
        },
      ],
    };

    const res = await computeSessionCostTelemetry({
      cascadeId: 'root-disk',
      session: { cascadeId: 'root-disk', title: 'Disk Subagents', isSubagent: false },
      generatorMetadataList: gens,
      steps,
      subagents,
      modelMeta: { badgeLabel: 'Gemini 4 Carbon', isCustom: false },
      planUsage: { activeGroupId: 'gemini', groups: [{ id: 'gemini' }], fiveHour: { remainingFraction: 0.9 }, weekly: { remainingFraction: 0.8 } },
      liveQuotaFetchAtMs: 1_000,
      isExecuting: false,
      includeSubagentCost: true,
      nowMs: Date.parse('2026-11-27T01:15:00Z'),
      options: { ...rpc.options, appDataDir: dir, ledgerPath, ratesPath: false },
    });

    assert.equal(rpc.calls.length, 0, 'zero Language Server RPCs issued for inRam === false subagents');
    assert.equal(res.cost.inputTokens, 10_000 + 50_000 + 20_000);
    assert.equal(res.cost.cacheReadTokens, 240_000 + 80_000);
    assert.equal(res.cost.outputTokens, 500 + 3_000 + 1_000);
    assert.equal(res.cost.totalCredits, 5);
    assert.equal(res.cost.turns[0].rounds.length, 2, 'transcript.jsonl SYSTEM_MESSAGE boundaries segment multi-round dispatches');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CM-2.1: resolveCostLedgerPath and loadScopedChildUsages honor ANTIGRAVITY_SIDECAR_APP_DATA_DIR / ANTIGRAVITY_EXECUTABLE_DATA_DIR and fail closed to memory-only on invalid env', async () => {
  clearCostLedgerCaches();
  const { resolveCostLedgerPath } = await import('../lib/cost-ledger.mjs');

  assert.equal(
    resolveCostLedgerPath({
      env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '/var/canary-app' },
      platform: 'linux',
    }),
    '/var/canary-app/sidecar_data/context-monitor/data/cost-ledger.json'
  );
  assert.equal(
    resolveCostLedgerPath({
      env: { ANTIGRAVITY_APP_DATA_DIR: 'D:\\canary-app' },
      platform: 'win32',
    }),
    'D:\\canary-app\\sidecar_data\\context-monitor\\data\\cost-ledger.json'
  );
  assert.equal(
    resolveCostLedgerPath({
      env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/canary/sidecar_data/hangar/data' },
      platform: 'linux',
    }),
    '/var/canary/sidecar_data/context-monitor/data/cost-ledger.json'
  );
  assert.equal(
    resolveCostLedgerPath({
      env: { HOME: '/var/standalone-home' },
      platform: 'linux',
    }),
    '/var/standalone-home/.gemini/antigravity/sidecars/context-monitor/.data/cost-ledger.json',
    'preserves legacy standalone fallback when no profile env vars are set'
  );
  assert.equal(
    resolveCostLedgerPath({
      env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: 'relative/invalid', HOME: '/var/host' },
      platform: 'linux',
    }),
    false,
    'invalid explicit ANTIGRAVITY_SIDECAR_APP_DATA_DIR fails closed to false (in-memory ledger)'
  );
  assert.equal(
    resolveCostLedgerPath({
      env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '../escape', HOME: '/var/host' },
      platform: 'linux',
    }),
    false,
    'invalid explicit ANTIGRAVITY_EXECUTABLE_DATA_DIR fails closed to false'
  );

  // Unloaded subagent transcript.jsonl read via options.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR
  const tmp = mkdtempSync(join(tmpdir(), 'cm21-ledger-'));
  try {
    const logsDir = join(tmp, 'brain', 'sub-env-1', '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-hydrogen',
        input_tokens: 8000,
        cache_read_tokens: 12000,
        output_tokens: 400,
      }) + '\n'
    );
    const rpc = makeFakeRpc();
    const testSteps = [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { userResponse: 'run' } },
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'done' } },
    ];
    const res = await computeSessionCostTelemetry({
      cascadeId: 'root-env-1',
      session: { cascadeId: 'root-env-1', title: 'Env Profile Session', isSubagent: false },
      generatorMetadataList: [
        { stepIndices: [1], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 5000, cacheReadTokens: 0, outputTokens: 200 } } },
      ],
      steps: testSteps,
      subagents: {
        rootCascadeId: 'root-env-1',
        totalCount: 1,
        items: [
          {
            cascadeId: 'sub-env-1',
            parentConversationId: 'root-env-1',
            rootConversationId: 'root-env-1',
            inRam: false,
            role: '@canary-worker',
            title: '@canary-worker',
            stepCount: 2,
            status: 'CASCADE_RUN_STATUS_IDLE',
          },
        ],
      },
      modelMeta: { badgeLabel: 'Gemini 4 Carbon', isCustom: false },
      planUsage: { activeGroupId: 'gemini', fiveHour: { remainingFraction: 0.9 }, weekly: { remainingFraction: 0.9 } },
      includeSubagentCost: true,
      options: { ...rpc.options, env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: tmp }, ratesPath: false },
    });
    assert.equal(res.cost.inputTokens, 5000 + 8000);
    assert.equal(res.cost.cacheReadTokens, 12000);
    assert.equal(res.cost.outputTokens, 200 + 400);

    // Invalid ANTIGRAVITY_SIDECAR_APP_DATA_DIR skips disk transcript read & ledger write safely
    clearCostLedgerCaches();
    const closedRes = await computeSessionCostTelemetry({
      cascadeId: 'root-env-closed',
      session: { cascadeId: 'root-env-closed', title: 'Closed Session', isSubagent: false },
      generatorMetadataList: [
        { stepIndices: [1], chatModel: { responseModel: 'gemini-4-carbon', usage: { inputTokens: 5000, cacheReadTokens: 0, outputTokens: 200 } } },
      ],
      steps: testSteps,
      subagents: {
        rootCascadeId: 'root-env-closed',
        totalCount: 1,
        items: [
          {
            cascadeId: 'sub-env-1',
            parentConversationId: 'root-env-closed',
            rootConversationId: 'root-env-closed',
            inRam: false,
            role: '@canary-worker',
            title: '@canary-worker',
            stepCount: 2,
            status: 'CASCADE_RUN_STATUS_IDLE',
          },
        ],
      },
      modelMeta: { badgeLabel: 'Gemini 4 Carbon', isCustom: false },
      planUsage: { activeGroupId: 'gemini', fiveHour: { remainingFraction: 0.9 }, weekly: { remainingFraction: 0.9 } },
      includeSubagentCost: true,
      options: {
        ...rpc.options,
        env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: 'bad/relative', HOME: tmp, USERPROFILE: tmp },
        ratesPath: false,
      },
    });
    assert.equal(closedRes.cost.inputTokens, 5000, 'invalid profile env does not read host transcript.jsonl');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
