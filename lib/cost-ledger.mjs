/**
 * @fileoverview Child-subagent usage rollup, multi-round turn segmentation, live quota delta tracking, and 7-day cost ledger.
 */

import { posix, win32 } from 'node:path';
import { callLsRpc, getLsConfig } from 'antigravity-sidecar-kit/rpc';
import { readJsonFile, resolveAppDataDir, resolveMonitorDataDir, writeJsonAtomic } from './constants.mjs';
import { extractInvokeSubagentEntries, parseInterAgentMessage } from './context-inspector.mjs';
import { readTranscriptTelemetry } from './context-telemetry.mjs';
import { extractPromptSnippet, groupIntoUserTurns } from './effort-advisor.mjs';
import { formatTokenCount } from './session-resolver.mjs';
import {
  DEFAULT_CREDIT_USD_RATE,
  buildMarkdownUsageReport,
  clearModelRatesCache,
  computeBucketMapCost,
  formatApproxUsd,
  formatCallsCount,
  formatUsd,
  loadModelRates,
  resolveInvocationPricing,
} from './cost-estimator.mjs';

const MAX_CHILD_USAGE_CACHE = 64;
const CHILD_RPC_CONCURRENCY = 4;
const DETAIL_TIMEOUT_MS = 20_000;
const SEVEN_DAYS_MS = 7 * 86_400_000;
const PRUNE_AGE_MS = 8 * 86_400_000;
const EXECUTING_FLUSH_THROTTLE_MS = 5_000;
const ROW_CHART_COLORS = [
  'var(--chart-1)',
  'var(--chart-4)',
  'var(--chart-6)',
  'var(--chart-3)',
  'var(--chart-2)',
  'var(--chart-5)',
];

const childUsageCache = new Map();
const ledgerStoreByPath = new Map();
let memoryOnlyLedger = createEmptyLedger();

function createEmptyLedger() {
  return { version: 1, quotaTrackers: {}, conversations: {} };
}

export function clearCostLedgerCaches() {
  childUsageCache.clear();
  ledgerStoreByPath.clear();
  clearModelRatesCache();
  memoryOnlyLedger = createEmptyLedger();
}

export function resolveCostLedgerPath(options = {}) {
  if (options.ledgerPath === false) return false;
  if (typeof options.ledgerPath === 'string' && options.ledgerPath.trim()) return options.ledgerPath.trim();
  const platform = options.platform || process.platform;
  const pathMod = platform === 'win32' ? win32 : posix;
  if (typeof options.dataDir === 'string') {
    const trimmedDir = options.dataDir.trim();
    return trimmedDir ? pathMod.join(trimmedDir, 'cost-ledger.json') : false;
  }
  const env = options.env || process.env;
  const dataDir = resolveMonitorDataDir(env, { platform, legacyStandalone: true });
  return dataDir ? pathMod.join(dataDir, 'cost-ledger.json') : false;
}

function getOrLoadLedger(ledgerPath) {
  if (ledgerPath === false) return { doc: memoryOnlyLedger, lastFlushedAt: 0, dirty: false };
  const hit = ledgerStoreByPath.get(ledgerPath);
  if (hit) return hit;
  const parsed = readJsonFile(ledgerPath);
  const valid =
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    parsed.conversations &&
    typeof parsed.conversations === 'object';
  const entry = {
    doc: valid
      ? {
          version: 1,
          quotaTrackers: parsed.quotaTrackers && typeof parsed.quotaTrackers === 'object' ? parsed.quotaTrackers : {},
          conversations: parsed.conversations,
        }
      : createEmptyLedger(),
    lastFlushedAt: 0,
    dirty: false,
  };
  ledgerStoreByPath.set(ledgerPath, entry);
  return entry;
}

function flushLedgerIfDue(ledgerPath, entry, isExecuting, nowMs) {
  if (ledgerPath === false || !entry.dirty) return;
  for (const [cid, rec] of Object.entries(entry.doc.conversations)) {
    if (!rec || nowMs - Number(rec.lastActiveAt || 0) > PRUNE_AGE_MS) {
      delete entry.doc.conversations[cid];
    }
  }
  if (isExecuting && entry.lastFlushedAt > 0 && nowMs - entry.lastFlushedAt < EXECUTING_FLUSH_THROTTLE_MS) {
    return;
  }
  try {
    writeJsonAtomic(ledgerPath, entry.doc);
    entry.lastFlushedAt = nowMs;
    entry.dirty = false;
  } catch {
    // Ignore transient disk write failures in read-only environments
  }
}

export function flushAllCostLedgers() {
  const nowMs = Date.now();
  for (const [ledgerPath, entry] of ledgerStoreByPath.entries()) {
    if (ledgerPath === false || !entry?.dirty) continue;
    try {
      writeJsonAtomic(ledgerPath, entry.doc);
      entry.lastFlushedAt = nowMs;
      entry.dirty = false;
    } catch {
      /* ignore exit write failure */
    }
  }
}
process.once('exit', flushAllCostLedgers);

function extractSendMessageRecipient(step) {
  const direct = step?.metadata?.toolCall;
  const list = Array.isArray(step?.plannerResponse?.toolCalls) ? step.plannerResponse.toolCalls : [];
  const tc = (direct?.name === 'send_message' ? direct : null) || list.find((c) => c?.name === 'send_message');
  if (!tc?.argumentsJson) return '';
  try {
    const obj = JSON.parse(tc.argumentsJson);
    return String(obj?.Recipient || obj?.recipient || '').trim();
  } catch {
    return '';
  }
}

function collectScopedDescendants(allItems = [], session = {}) {
  if (!Array.isArray(allItems) || allItems.length === 0) return [];
  if (!session?.isSubagent) return allItems.filter((sa) => sa?.cascadeId && sa.cascadeId !== session?.cascadeId);
  const rootTarget = session.cascadeId;
  const included = new Set([rootTarget]);
  const out = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const sa of allItems) {
      if (!sa?.cascadeId || included.has(sa.cascadeId)) continue;
      if (included.has(sa.parentConversationId)) {
        included.add(sa.cascadeId);
        out.push(sa);
        changed = true;
      }
    }
  }
  return out;
}

async function fetchChildPages(method, listField, offsetField, cascadeId, options) {
  const items = [];
  let lastFirst = null;
  for (let page = 0; page < 16; page++) {
    const offset = items.length;
    const body = offset > 0 ? { cascadeId, [offsetField]: offset } : { cascadeId };
    const res = await callLsRpc(method, body, { ...options, timeoutMs: DETAIL_TIMEOUT_MS }).catch(() => null);
    const got = res?.[listField] || [];
    const first = got.length > 0 ? JSON.stringify(got[0]?.stepIndices || got[0]?.type || got[0]) : null;
    if (got.length === 0 || first === lastFirst) break;
    lastFirst = first;
    for (const x of got) items.push(x);
  }
  return items;
}

async function runPool(items, concurrency, worker) {
  const queue = [...items];
  const runners = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      if (next !== undefined) await worker(next);
    }
  });
  await Promise.all(runners);
}

function stripRawGenerator(g = {}, createdAt = '') {
  const cm = g?.chatModel || {};
  const pc = g?.plannerConfig || {};
  return {
    stepIndices: Array.isArray(g?.stepIndices) ? [...g.stepIndices] : [],
    ...(createdAt || g?.createdAt ? { createdAt: createdAt || g.createdAt } : {}),
    plannerConfig: {
      ...(pc.planModel ? { planModel: pc.planModel } : {}),
      ...(pc.modelName ? { modelName: pc.modelName } : {}),
    },
    chatModel: {
      ...(cm.model ? { model: cm.model } : {}),
      ...(cm.responseModel ? { responseModel: cm.responseModel } : {}),
      ...(cm.modelDisplayName ? { modelDisplayName: cm.modelDisplayName } : {}),
      ...(cm.apiProvider ? { apiProvider: cm.apiProvider } : {}),
      ...(Array.isArray(cm.consumedCredits) ? { consumedCredits: cm.consumedCredits } : {}),
      usage: cm.usage ? { ...cm.usage } : {},
    },
  };
}

function buildTranscriptChildRecord(appDataDir, cid, sa, needSteps, persistedChild = null) {
  const tr = appDataDir ? readTranscriptTelemetry(appDataDir, cid) : null;
  if (tr && Array.isArray(tr.invocations) && tr.invocations.length > 0) {
    const fallbackModelName =
      (sa?.rawModel && !/^inherit$/i.test(sa.rawModel) ? sa.rawModel : '') ||
      (sa?.modelBadge && sa.modelBadge !== 'Inherited' ? sa.modelBadge : '');
    const strippedGens = tr.invocations.map((inv) => ({
      stepIndices: [inv.stepIdx],
      ...(inv.createdAt ? { createdAt: inv.createdAt } : {}),
      plannerConfig: fallbackModelName ? { modelName: fallbackModelName } : {},
      chatModel: {
        ...(inv.model ? { responseModel: inv.model } : {}),
        usage: {
          inputTokens: inv.inTok,
          cacheReadTokens: inv.cacheTok,
          outputTokens: inv.outTok,
        },
      },
    }));
    let subTurnIndices = [];
    if (needSteps && Array.isArray(tr.boundarySteps) && tr.boundarySteps.length > 0) {
      const parentId = sa?.parentConversationId || '';
      const boundaries = [];
      for (const bs of tr.boundarySteps) {
        if (bs.type === 'USER_INPUT') {
          boundaries.push(bs.stepIdx);
        } else if (bs.type === 'SYSTEM_MESSAGE') {
          const parsed = parseInterAgentMessage(bs.content || '');
          if (parsed && (!parentId || parsed.sender === parentId)) {
            boundaries.push(bs.stepIdx);
          }
        }
      }
      if (boundaries.length > 0) {
        if (boundaries[0] > 0 && strippedGens.some((g) => g.stepIndices[0] < boundaries[0])) {
          boundaries.unshift(0);
        }
        for (let t = 0; t < boundaries.length; t++) {
          const startIdx = boundaries[t];
          const endIdx = t + 1 < boundaries.length ? boundaries[t + 1] : Infinity;
          const callIndices = [];
          for (let i = 0; i < strippedGens.length; i++) {
            const sIdx = strippedGens[i].stepIndices[0];
            if (sIdx >= startIdx && sIdx < endIdx) callIndices.push(i);
          }
          if (callIndices.length > 0) subTurnIndices.push({ turnNumber: subTurnIndices.length + 1, callIndices });
        }
      }
    }
    return { strippedGens, subTurnIndices };
  }
  if (persistedChild && Number(persistedChild.callCount) > 0) {
    const modelName = persistedChild.modelFull || persistedChild.modelKey || sa?.modelBadge || '';
    const strippedGens = [
      {
        stepIndices: [0],
        ...(persistedChild.lastActiveIso ? { createdAt: persistedChild.lastActiveIso } : {}),
        plannerConfig: modelName ? { modelName } : {},
        chatModel: {
          ...(persistedChild.modelKey ? { responseModel: persistedChild.modelKey } : {}),
          ...(Number(persistedChild.credits) > 0
            ? { consumedCredits: [{ creditAmount: Number(persistedChild.credits) }] }
            : {}),
          usage: {
            inputTokens: Number(persistedChild.inTok) || 0,
            cacheReadTokens: Number(persistedChild.cacheTok) || 0,
            outputTokens: Number(persistedChild.outTok) || 0,
            ...(Number(persistedChild.imgOutTok) > 0 ? { imageOutputTokens: Number(persistedChild.imgOutTok) } : {}),
          },
        },
      },
    ];
    return { strippedGens, subTurnIndices: [] };
  }
  return { strippedGens: [], subTurnIndices: [] };
}

function groupChildSubagentTurns(rawGens = [], rawSteps = [], parentConversationId = '') {
  if (rawGens.length === 0) return [];
  const spawnedByChild = new Set();
  for (const st of rawSteps) {
    if (st?.type !== 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT') continue;
    for (const entry of extractInvokeSubagentEntries(st, 0)) {
      if (entry.conversationId) spawnedByChild.add(entry.conversationId);
    }
  }
  const boundaries = [];
  for (let i = 0; i < rawSteps.length; i++) {
    const st = rawSteps[i];
    if (st?.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
      boundaries.push(i);
      continue;
    }
    if (st?.type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE') {
      const parsed = parseInterAgentMessage(st?.systemMessage?.message || st?.systemMessage?.content || '');
      if (parsed && ((parentConversationId && parsed.sender === parentConversationId) || !spawnedByChild.has(parsed.sender))) {
        boundaries.push(i);
      }
    }
  }
  if (boundaries.length === 0) return [];
  if (boundaries[0] > 0 && rawGens.some((g) => typeof g?.stepIndices?.[0] === 'number' && g.stepIndices[0] < boundaries[0])) {
    boundaries.unshift(0);
  }
  const genIndexMap = new Map(rawGens.map((g, i) => [g, i]));
  const out = [];
  for (let t = 0; t < boundaries.length; t++) {
    const startIdx = boundaries[t];
    const endIdx = t + 1 < boundaries.length ? boundaries[t + 1] : rawSteps.length;
    const callIndices = rawGens
      .filter((g) => typeof g?.stepIndices?.[0] === 'number' && g.stepIndices[0] >= startIdx && g.stepIndices[0] < endIdx)
      .map((g) => genIndexMap.get(g))
      .filter((i) => typeof i === 'number');
    if (callIndices.length > 0) out.push({ turnNumber: out.length + 1, callIndices });
  }
  return out;
}

function hydrateChildRecord(rawRecord, sa, rates, effectiveModelConfig, nowMs = Date.now()) {
  const saIsCustom = Boolean(sa?.isCustomModel);
  const fallbackMs = Date.parse(sa?.lastModifiedTime || sa?.createdTime || '');
  const defaultCallMs = !Number.isNaN(fallbackMs) && fallbackMs > 0 ? fallbackMs : nowMs;
  const pricedCalls = rawRecord.strippedGens.map((sg, idx) => {
    const parsedStepMs = sg?.createdAt ? Date.parse(sg.createdAt) : NaN;
    const callTimestampMs = !Number.isNaN(parsedStepMs) && parsedStepMs > 0 ? parsedStepMs : defaultCallMs;
    const p = resolveInvocationPricing(sg, {
      rates,
      modelConfigData: effectiveModelConfig,
      sessionIsCustom: saIsCustom,
      callTimestampMs,
    });
    return {
      callNum: idx + 1,
      stepIndices: sg.stepIndices,
      modelKey: p.modelKey,
      modelShort: p.modelShort,
      modelFull: p.modelFull,
      chartColor: p.chartColor,
      inTok: p.inTok,
      cacheTok: p.cacheTok,
      outTok: p.outTok,
      totalTokens: p.totalTokens,
      credits: p.credits,
      creditsCostUsd: p.creditsCostUsd,
      formattedCreditsCost: p.formattedCreditsCost,
      useLongContext: p.useLongContext,
      costUsd: p.costUsd,
      rateTooltip: p.rateTooltip,
    };
  });
  const subTurns = rawRecord.subTurnIndices.map((t) => ({
    turnNumber: t.turnNumber,
    calls: t.callIndices.map((ci) => pricedCalls[ci]).filter(Boolean),
  }));
  return { pricedCalls, subTurns };
}

async function loadScopedChildUsages(
  descendants,
  sentChildIds,
  rates,
  effectiveModelConfig,
  includeSubagentCost,
  persistedChildren,
  nowMs,
  options
) {
  const lsAddr = getLsConfig(options).lsAddress || 'local';
  const appDataDir =
    options?.appDataDir !== undefined
      ? options.appDataDir
      : resolveAppDataDir(options?.env || process.env, options);
  const results = new Map();
  const misses = [];

  for (const sa of descendants) {
    const cid = sa.cascadeId;
    const sig = `${sa.stepCount || 0}|${sa.lastModifiedTime || ''}|${sa.status || ''}`;
    const needSteps = sentChildIds.has(cid);
    const cacheKey = `${lsAddr}|${cid}`;
    const hit = childUsageCache.get(cacheKey);
    if (hit && ((hit.sig === sig && (!needSteps || hit.hasSubTurns)) || !includeSubagentCost)) {
      childUsageCache.delete(cacheKey);
      childUsageCache.set(cacheKey, hit);
      results.set(cid, hydrateChildRecord(hit, sa, rates, effectiveModelConfig, nowMs));
    } else if (sa.inRam === false) {
      // Never issue LS trajectory RPCs for unloaded subagents: doing so forces CascadeManager.LoadTrajectory -> OSWatcher.Register
      const diskRec = buildTranscriptChildRecord(appDataDir, cid, sa, needSteps, persistedChildren?.[cid] || null);
      const rawRecord = { sig, hasSubTurns: needSteps, ...diskRec };
      if (diskRec.strippedGens.length > 0) {
        childUsageCache.delete(cacheKey);
        childUsageCache.set(cacheKey, rawRecord);
        while (childUsageCache.size > MAX_CHILD_USAGE_CACHE) {
          childUsageCache.delete(childUsageCache.keys().next().value);
        }
      }
      results.set(cid, hydrateChildRecord(rawRecord, sa, rates, effectiveModelConfig, nowMs));
    } else if (includeSubagentCost) {
      misses.push({ sa, cid, sig, needSteps, cacheKey });
    }
  }

  await runPool(misses, CHILD_RPC_CONCURRENCY, async ({ sa, cid, sig, needSteps, cacheKey }) => {
    const [rawGens, rawSteps] = await Promise.all([
      fetchChildPages('GetCascadeTrajectoryGeneratorMetadata', 'generatorMetadata', 'generatorMetadataOffset', cid, options),
      needSteps
        ? fetchChildPages('GetCascadeTrajectorySteps', 'steps', 'stepOffset', cid, options)
        : Promise.resolve([]),
    ]);
    // Strip bulky systemPrompt/tools immediately on projection
    const strippedGens = rawGens.map((g) => {
      const sIdx = typeof g?.stepIndices?.[0] === 'number' ? g.stepIndices[0] : -1;
      const stepCreated = sIdx >= 0 && rawSteps[sIdx]?.metadata?.createdAt ? rawSteps[sIdx].metadata.createdAt : '';
      return stripRawGenerator(g, stepCreated);
    });
    const subTurnIndices = needSteps ? groupChildSubagentTurns(rawGens, rawSteps, sa?.parentConversationId || '') : [];
    const rawRecord = { sig, hasSubTurns: needSteps, strippedGens, subTurnIndices };
    childUsageCache.delete(cacheKey);
    childUsageCache.set(cacheKey, rawRecord);
    while (childUsageCache.size > MAX_CHILD_USAGE_CACHE) {
      childUsageCache.delete(childUsageCache.keys().next().value);
    }
    results.set(cid, hydrateChildRecord(rawRecord, sa, rates, effectiveModelConfig, nowMs));
  });

  return results;
}

function collectTurnDispatches(turn, parentSteps, subagentMetaById) {
  const dispatches = [];
  for (let idx = turn.startStepIdx; idx < turn.endStepIdx; idx++) {
    const st = parentSteps[idx];
    if (st?.type === 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT') {
      for (const entry of extractInvokeSubagentEntries(st, idx)) {
        if (entry.conversationId && subagentMetaById.has(entry.conversationId)) {
          const meta = subagentMetaById.get(entry.conversationId);
          dispatches.push({
            dispatchStepIdx: idx,
            childId: entry.conversationId,
            role: entry.role || meta?.role || meta?.title || 'Subagent',
            replyStepIdx: null,
          });
        }
      }
    } else {
      const recId = extractSendMessageRecipient(st);
      if (recId && subagentMetaById.has(recId)) {
        const meta = subagentMetaById.get(recId);
        dispatches.push({
          dispatchStepIdx: idx,
          childId: recId,
          role: meta?.role || meta?.title || 'Subagent',
          replyStepIdx: null,
        });
      }
    }
  }
  return dispatches;
}

function resolveFallbackTurnNumber(sa, rawTurns, steps, saById) {
  if (rawTurns.length === 0) return 1;
  let curr = sa;
  const visited = new Set();
  let stepIdx = null;
  while (curr && !visited.has(curr.cascadeId)) {
    visited.add(curr.cascadeId);
    if (typeof curr.spawnStepIndex === 'number') {
      stepIdx = curr.spawnStepIndex;
      break;
    }
    curr = curr.parentConversationId ? saById.get(curr.parentConversationId) : null;
  }
  if (typeof stepIdx === 'number') {
    const hit = rawTurns.find((t) => stepIdx >= t.startStepIdx && stepIdx < t.endStepIdx);
    if (hit) return hit.turnNumber;
    return stepIdx < rawTurns[0].startStepIdx ? rawTurns[0].turnNumber : rawTurns[rawTurns.length - 1].turnNumber;
  }
  const saMs = Date.parse(sa?.createdTime || sa?.lastModifiedTime || '');
  if (!Number.isNaN(saMs)) {
    let matchedTurn = null;
    for (const t of rawTurns) {
      const tMs = Date.parse(steps[t.startStepIdx]?.metadata?.createdAt || '');
      if (!Number.isNaN(tMs) && tMs <= saMs) matchedTurn = t.turnNumber;
    }
    if (matchedTurn !== null) return matchedTurn;
  }
  return rawTurns[0].turnNumber;
}

function buildTurnRounds(turn, pricedTurnCalls, parentSteps, dispatches) {
  const subCallTotal = dispatches.reduce((s, d) => s + d.subCalls.length, 0);
  const totalCallsEstimate = pricedTurnCalls.length + subCallTotal;
  if (dispatches.length < 2 && !(dispatches.length >= 1 && totalCallsEstimate > 20)) {
    return [];
  }

  for (let d = 0; d < dispatches.length; d++) {
    const nextLimit = d + 1 < dispatches.length ? dispatches[d + 1].dispatchStepIdx : turn.endStepIdx;
    for (let idx = dispatches[d].dispatchStepIdx + 1; idx < nextLimit; idx++) {
      const st = parentSteps[idx];
      if (st?.type !== 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE') continue;
      const parsed = parseInterAgentMessage(st?.systemMessage?.message || st?.systemMessage?.content || '');
      if (parsed?.sender === dispatches[d].childId) {
        dispatches[d].replyStepIdx = idx;
        break;
      }
    }
  }

  const preCalls = [];
  const postCalls = [];
  const roundMainCalls = dispatches.map(() => []);
  const lastReplyIdx = dispatches[dispatches.length - 1].replyStepIdx;

  for (const pc of pricedTurnCalls) {
    const sIdx = typeof pc.firstStepIdx === 'number' ? pc.firstStepIdx : turn.startStepIdx;
    if (sIdx < dispatches[0].dispatchStepIdx) {
      preCalls.push(pc);
    } else if (lastReplyIdx !== null && sIdx > lastReplyIdx) {
      postCalls.push(pc);
    } else {
      let targetRound = 0;
      for (let d = 0; d < dispatches.length; d++) {
        if (sIdx >= dispatches[d].dispatchStepIdx) targetRound = d;
      }
      roundMainCalls[targetRound].push(pc);
    }
  }

  const summarizeCalls = (calls) => {
    let inTok = 0;
    let cacheTok = 0;
    let outTok = 0;
    let costUsd = 0;
    let credits = 0;
    for (const c of calls) {
      inTok += c.inTok;
      cacheTok += c.cacheTok;
      outTok += c.outTok;
      costUsd += c.costUsd;
      credits += c.credits || 0;
    }
    return { calls: calls.length, tokens: inTok + cacheTok + outTok, costUsd, credits };
  };

  const rounds = [];
  if (preCalls.length > 0) {
    const m = summarizeCalls(preCalls);
    rounds.push({
      id: 'pre',
      label: '0. Pre-dispatch setup',
      mainCalls: m.calls,
      subCalls: 0,
      subRole: '',
      totalCalls: m.calls,
      mainTokens: m.tokens,
      subTokens: 0,
      totalTokens: m.tokens,
      formattedMainTokens: formatTokenCount(m.tokens),
      formattedSubTokens: '0',
      formattedTotalTokens: formatTokenCount(m.tokens),
      totalCostUsd: m.costUsd,
      formattedTotalCost: formatUsd(m.costUsd),
      credits: m.credits,
    });
  }

  for (let d = 0; d < dispatches.length; d++) {
    const disp = dispatches[d];
    const m = summarizeCalls(roundMainCalls[d]);
    const s = summarizeCalls(disp.subCalls);
    const totTok = m.tokens + s.tokens;
    const totCost = m.costUsd + s.costUsd;
    const totCr = m.credits + s.credits;
    rounds.push({
      id: `r${d + 1}`,
      label: `Round ${d + 1} · ${disp.role}`,
      mainCalls: m.calls,
      subCalls: s.calls,
      subRole: disp.role,
      totalCalls: m.calls + s.calls,
      mainTokens: m.tokens,
      subTokens: s.tokens,
      totalTokens: totTok,
      formattedMainTokens: formatTokenCount(m.tokens),
      formattedSubTokens: formatTokenCount(s.tokens),
      formattedTotalTokens: formatTokenCount(totTok),
      totalCostUsd: totCost,
      formattedTotalCost: formatUsd(totCost),
      credits: totCr,
    });
  }

  if (postCalls.length > 0) {
    const m = summarizeCalls(postCalls);
    rounds.push({
      id: 'post',
      label: 'Final wrap-up',
      mainCalls: m.calls,
      subCalls: 0,
      subRole: '',
      totalCalls: m.calls,
      mainTokens: m.tokens,
      subTokens: 0,
      totalTokens: m.tokens,
      formattedMainTokens: formatTokenCount(m.tokens),
      formattedSubTokens: '0',
      formattedTotalTokens: formatTokenCount(m.tokens),
      totalCostUsd: m.costUsd,
      formattedTotalCost: formatUsd(m.costUsd),
      credits: m.credits,
    });
  }
  return rounds;
}

function formatDayBucket(tsMs, nowMs) {
  const startToday = new Date(nowMs).setHours(0, 0, 0, 0);
  if (tsMs >= startToday) return 'Today';
  if (tsMs >= startToday - 86_400_000) return 'Yesterday';
  const days = Math.max(2, Math.floor((startToday - tsMs) / 86_400_000) + 1);
  return `${days}d ago`;
}

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const INTRA_TURN_PAUSE_CAP_MS = 30 * 60_000;

function formatShortUtcDate(ms) {
  const d = new Date(ms);
  return `${MONTHS_SHORT[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function computeActiveSliceDurationMs(slice = [], liveTailMs = null) {
  const pts = [];
  for (const st of slice) {
    const c = st?.metadata?.createdAt ? Date.parse(st.metadata.createdAt) : NaN;
    const e = st?.metadata?.completedAt ? Date.parse(st.metadata.completedAt) : NaN;
    if (!Number.isNaN(c)) pts.push(c);
    if (!Number.isNaN(e)) pts.push(e);
  }
  if (pts.length === 0) return 0;
  pts.sort((a, b) => a - b);
  if (typeof liveTailMs === 'number' && Number.isFinite(liveTailMs) && liveTailMs > pts[pts.length - 1]) {
    pts.push(Math.min(liveTailMs, pts[pts.length - 1] + INTRA_TURN_PAUSE_CAP_MS));
  }
  if (pts.length < 2) return 0;
  let sum = 0;
  for (let i = 1; i < pts.length; i++) {
    sum += Math.min(Math.max(0, pts[i] - pts[i - 1]), INTRA_TURN_PAUSE_CAP_MS);
  }
  return sum;
}

function formatDurationSpan(steps = [], rawTurns = [], { isExecuting = false, nowMs = Date.now() } = {}) {
  let firstMs = NaN;
  let lastMs = NaN;
  for (const st of steps) {
    const c = st?.metadata?.createdAt ? Date.parse(st.metadata.createdAt) : NaN;
    const e = st?.metadata?.completedAt ? Date.parse(st.metadata.completedAt) : c;
    if (!Number.isNaN(c) && (Number.isNaN(firstMs) || c < firstMs)) firstMs = c;
    if (!Number.isNaN(e) && (Number.isNaN(lastMs) || e > lastMs)) lastMs = e;
  }
  if (Number.isNaN(firstMs) || Number.isNaN(lastMs) || lastMs < firstMs) {
    return { durationFormatted: '', timeWindow: '' };
  }
  if (isExecuting && Number.isFinite(nowMs) && nowMs > lastMs) {
    lastMs = Math.min(nowMs, lastMs + INTRA_TURN_PAUSE_CAP_MS);
  }
  const activeMs = rawTurns.length > 0
    ? rawTurns.reduce((sum, t, idx) => {
        const tail = isExecuting && idx === rawTurns.length - 1 ? nowMs : null;
        return sum + computeActiveSliceDurationMs(steps.slice(t.startStepIdx, t.endStepIdx), tail);
      }, 0)
    : computeActiveSliceDurationMs(steps, isExecuting ? nowMs : null);
  const totalSec = activeMs > 0 ? Math.max(1, Math.round(activeMs / 1000)) : 0;
  const mins = Math.floor(totalSec / 60);
  const hrs = Math.floor(mins / 60);
  const durationFormatted =
    hrs > 0 ? `${hrs}h ${mins % 60}m` : mins > 0 ? `${mins}m` : (totalSec > 0 ? `${totalSec}s` : '');

  const firstIso = new Date(firstMs).toISOString();
  const lastIso = new Date(lastMs).toISOString();
  const sameDay = firstIso.slice(0, 10) === lastIso.slice(0, 10);
  const firstClock = firstIso.slice(11, 19);
  const lastClock = lastIso.slice(11, 19);
  const timeWindow = sameDay
    ? (firstClock !== lastClock ? `${firstClock} – ${lastClock}` : '')
    : `${formatShortUtcDate(firstMs)} – ${formatShortUtcDate(lastMs)}`;
  return { durationFormatted, timeWindow };
}

export async function computeSessionCostTelemetry({
  cascadeId = '',
  session = null,
  generatorMetadataList = [],
  steps = [],
  subagents = null,
  modelMeta = {},
  effectiveModelConfig = {},
  planUsage = {},
  liveQuotaFetchAtMs = 0,
  isExecuting = false,
  includeSubagentCost = true,
  nowMs = Date.now(),
  options = {},
} = {}) {
  const rates = loadModelRates(options.ratesPath);
  const creditUsdRate = rates?._meta?.creditUsdRate || DEFAULT_CREDIT_USD_RATE;
  const sessionIsCustom = Boolean(modelMeta?.isCustom || planUsage?.customModel);
  const descendants = collectScopedDescendants(subagents?.items || [], session || {});
  const subagentMetaById = new Map(descendants.map((sa) => [sa.cascadeId, sa]));

  const ledgerPath = resolveCostLedgerPath(options);
  const store = getOrLoadLedger(ledgerPath);
  const doc = store.doc;
  const isSubagentSession = Boolean(session?.isSubagent);
  const persistedChildren = !isSubagentSession && cascadeId ? doc.conversations[cascadeId]?.children || null : null;

  const sentChildIds = new Set();
  for (const st of steps) {
    const rec = extractSendMessageRecipient(st);
    if (rec && subagentMetaById.has(rec)) sentChildIds.add(rec);
  }

  const childUsageById = await loadScopedChildUsages(
    descendants,
    sentChildIds,
    rates,
    effectiveModelConfig,
    includeSubagentCost,
    persistedChildren,
    nowMs,
    options
  );

  // Price parent invocations
  const rawGenToPriced = new Map();
  const byModelBucket = {};
  const addBucketTokens = (p) => {
    if (!byModelBucket[p.modelKey]) {
      byModelBucket[p.modelKey] = {
        inTok: 0,
        cacheTok: 0,
        outTok: 0,
        imgOutTok: 0,
        longInTok: 0,
        longCacheTok: 0,
        longOutTok: 0,
        promoInTok: 0,
        promoCacheTok: 0,
        promoOutTok: 0,
      };
    }
    const b = byModelBucket[p.modelKey];
    if (p.usePromo) {
      b.promoInTok += p.inTok;
      b.promoCacheTok += p.cacheTok;
      b.promoOutTok += p.outTok;
    } else if (p.useLongContext) {
      b.longInTok += p.inTok;
      b.longCacheTok += p.cacheTok;
      b.longOutTok += p.outTok;
    } else {
      b.inTok += p.inTok;
      b.cacheTok += p.cacheTok;
      b.outTok += p.outTok;
      b.imgOutTok = (b.imgOutTok || 0) + (Number(p.imgOutTok) || 0);
    }
  };

  for (let i = 0; i < generatorMetadataList.length; i++) {
    const g = generatorMetadataList[i];
    const firstStepIdx = Array.isArray(g?.stepIndices) && typeof g.stepIndices[0] === 'number' ? g.stepIndices[0] : null;
    const stepObj = firstStepIdx !== null ? steps[firstStepIdx] : null;
    const stepModel = stepObj?.model || '';
    const stepCreatedMs = stepObj?.metadata?.createdAt ? Date.parse(stepObj.metadata.createdAt) : NaN;
    const priced = resolveInvocationPricing(g, {
      rates,
      modelConfigData: effectiveModelConfig,
      sessionIsCustom,
      stepModel,
      callTimestampMs: !Number.isNaN(stepCreatedMs) && stepCreatedMs > 0 ? stepCreatedMs : nowMs,
    });
    rawGenToPriced.set(g, { ...priced, callNum: i + 1, firstStepIdx });
    addBucketTokens(priced);
  }

  // Enrich subagents with exact cost
  let totalSubagentCostUsd = 0;
  let totalSubagentCredits = 0;
  const enrichedItems = (subagents?.items || []).map((sa) => {
    const cu = childUsageById.get(sa.cascadeId);
    if (!cu) return sa;
    let sIn = 0;
    let sCache = 0;
    let sOut = 0;
    let sCost = 0;
    let sCredits = 0;
    for (const c of cu.pricedCalls) {
      sIn += c.inTok;
      sCache += c.cacheTok;
      sOut += c.outTok;
      sCost += c.costUsd;
      sCredits += c.credits;
      addBucketTokens(c);
    }
    totalSubagentCostUsd += sCost;
    totalSubagentCredits += sCredits;
    return {
      ...sa,
      costUsd: sCost,
      formattedCost: sCost > 0 ? formatUsd(sCost) : '',
      callCount: cu.pricedCalls.length,
      billedInputTokens: sIn,
      billedCacheTokens: sCache,
      billedOutputTokens: sOut,
      consumedCredits: sCredits,
      formattedCreditsCost: sCredits > 0 ? formatApproxUsd(sCredits * creditUsdRate) : '',
    };
  });

  const rawTurnsBase = groupIntoUserTurns(generatorMetadataList, steps);
  const hasAnyChildCalls = descendants.some((sa) => (childUsageById.get(sa.cascadeId)?.pricedCalls?.length || 0) > 0);
  const rawTurns = rawTurnsBase.length === 0 && hasAnyChildCalls
    ? [{ turnNumber: 1, startStepIdx: 0, endStepIdx: steps.length, invocations: [] }]
    : rawTurnsBase;

  const allItemsMap = new Map((subagents?.items || []).map((sa) => [sa.cascadeId, sa]));
  const rawDispatchesByTurn = new Map();
  const totalDispatchCountByChild = new Map();
  const dispatchedChildIds = new Set();
  for (const t of rawTurns) {
    const td = collectTurnDispatches(t, steps, subagentMetaById);
    rawDispatchesByTurn.set(t.turnNumber, td);
    for (const d of td) {
      dispatchedChildIds.add(d.childId);
      totalDispatchCountByChild.set(d.childId, (totalDispatchCountByChild.get(d.childId) || 0) + 1);
    }
  }

  const childCursor = new Map();
  const resolvedDispatchesByTurn = new Map();
  for (const t of rawTurns) {
    const td = rawDispatchesByTurn.get(t.turnNumber) || [];
    const resolved = td.map((d) => {
      const cu = childUsageById.get(d.childId);
      const usedIdx = childCursor.get(d.childId) || 0;
      childCursor.set(d.childId, usedIdx + 1);
      const isLastForChild = usedIdx + 1 === (totalDispatchCountByChild.get(d.childId) || 1);
      let subCalls = [];
      if (cu?.subTurns?.length > 0) {
        subCalls = isLastForChild
          ? cu.subTurns.slice(usedIdx).flatMap((st) => st.calls)
          : (cu.subTurns[usedIdx]?.calls || []);
      } else if (usedIdx === 0) {
        subCalls = cu?.pricedCalls || [];
      }
      return { ...d, subCalls };
    });
    resolvedDispatchesByTurn.set(t.turnNumber, resolved);
  }

  const fallbackSubagentsByTurn = new Map();
  for (const sa of descendants) {
    if (dispatchedChildIds.has(sa.cascadeId)) continue;
    const targetTurn = resolveFallbackTurnNumber(sa, rawTurns, steps, allItemsMap);
    if (!fallbackSubagentsByTurn.has(targetTurn)) fallbackSubagentsByTurn.set(targetTurn, []);
    fallbackSubagentsByTurn.get(targetTurn).push(sa);
  }

  const rowBuckets = new Map();
  const addRowBucket = (agentKey, isSub, p) => {
    const mapKey = `${agentKey}::${p.modelKey}`;
    if (!rowBuckets.has(mapKey)) {
      rowBuckets.set(mapKey, {
        key: mapKey,
        agentKey,
        isSub,
        modelKey: p.modelKey,
        modelShort: p.modelShort,
        modelFull: p.modelFull,
        baseColor: p.chartColor,
        rateTooltip: p.rateTooltip,
        calls: 0,
        tokens: 0,
        costUsd: 0,
        credits: 0,
      });
    }
    const b = rowBuckets.get(mapKey);
    b.calls += 1;
    b.tokens += p.totalTokens;
    b.costUsd += p.costUsd;
    b.credits += p.credits || 0;
  };

  const agentTotals = new Map([['Main', { name: 'Main', isSub: false, inTok: 0, cacheTok: 0, outTok: 0, calls: 0 }]]);
  const addAgentTok = (name, isSub, p) => {
    if (!agentTotals.has(name)) agentTotals.set(name, { name, isSub, inTok: 0, cacheTok: 0, outTok: 0, calls: 0 });
    const a = agentTotals.get(name);
    a.inTok += p.inTok;
    a.cacheTok += p.cacheTok;
    a.outTok += p.outTok;
    a.calls += 1;
  };

  let totalIn = 0;
  let totalCache = 0;
  let totalOut = 0;
  let mainCostUsd = 0;
  let totalCredits = 0;
  let totalCalls = 0;

  const computedTurns = rawTurns.map((t) => {
    const pricedCalls = t.invocations.map((g, idx) => {
      const p = rawGenToPriced.get(g);
      return { ...p, callNum: idx + 1 };
    });
    let tIn = 0;
    let tCache = 0;
    let tOut = 0;
    let tMainCost = 0;
    let tSubCost = 0;
    let tCredits = 0;
    let tLong = false;

    for (const c of pricedCalls) {
      totalCalls += 1;
      tIn += c.inTok;
      tCache += c.cacheTok;
      tOut += c.outTok;
      tMainCost += c.costUsd;
      tCredits += c.credits;
      if (c.useLongContext) tLong = true;
      addRowBucket('Main', false, c);
      addAgentTok('Main', false, c);
    }

    const turnSubMap = new Map();
    const recordTurnSubCalls = (cascadeIdSub, roleLabel, callsList) => {
      if (!callsList || callsList.length === 0) return;
      if (!turnSubMap.has(cascadeIdSub)) {
        turnSubMap.set(cascadeIdSub, {
          cascadeId: cascadeIdSub,
          label: roleLabel,
          modelShort: callsList[0].modelShort,
          callCount: 0,
          totalTokens: 0,
          costUsd: 0,
          credits: 0,
        });
      }
      const agg = turnSubMap.get(cascadeIdSub);
      for (const sc of callsList) {
        totalCalls += 1;
        tIn += sc.inTok;
        tCache += sc.cacheTok;
        tOut += sc.outTok;
        tSubCost += sc.costUsd;
        tCredits += sc.credits;
        if (sc.useLongContext) tLong = true;
        agg.callCount += 1;
        agg.totalTokens += sc.inTok + sc.cacheTok + sc.outTok;
        agg.costUsd += sc.costUsd;
        agg.credits += sc.credits || 0;
        addRowBucket(roleLabel, true, sc);
        addAgentTok(roleLabel, true, sc);
      }
    };

    const turnDispatches = resolvedDispatchesByTurn.get(t.turnNumber) || [];
    for (const d of turnDispatches) {
      recordTurnSubCalls(d.childId, d.role, d.subCalls);
    }
    for (const sa of fallbackSubagentsByTurn.get(t.turnNumber) || []) {
      const cu = childUsageById.get(sa.cascadeId);
      if (cu?.pricedCalls?.length > 0) {
        recordTurnSubCalls(sa.cascadeId, sa.role || sa.title || 'Subagent', cu.pricedCalls);
      }
    }

    const turnSubs = [...turnSubMap.values()].map((s) => ({
      ...s,
      formattedTotalTokens: formatTokenCount(s.totalTokens),
      formattedCost: formatUsd(s.costUsd),
      formattedCreditsCost: formatApproxUsd(s.credits * creditUsdRate),
    }));

    const rounds = buildTurnRounds(t, pricedCalls, steps, turnDispatches);
    const tTokens = tIn + tCache + tOut;
    const tCost = tMainCost + tSubCost;
    totalIn += tIn;
    totalCache += tCache;
    totalOut += tOut;
    mainCostUsd += tMainCost;
    totalCredits += tCredits;

    return {
      turnNumber: t.turnNumber,
      promptSnippet: extractPromptSnippet(steps[t.startStepIdx] || {}),
      callCount: pricedCalls.length + turnSubs.reduce((s, x) => s + x.callCount, 0),
      mainCallCount: pricedCalls.length,
      totalTokens: tTokens,
      formattedTotalTokens: formatTokenCount(tTokens),
      totalCostUsd: tCost,
      formattedTotalCost: formatUsd(tCost),
      credits: tCredits,
      hasLongContext: tLong,
      observed: false,
      delta5hPct: null,
      deltaWeeklyPct: null,
      rounds,
      calls: pricedCalls,
      subagents: turnSubs,
    };
  });

  const totalCostUsd = mainCostUsd + totalSubagentCostUsd;
  const totalTokens = totalIn + totalCache + totalOut;
  const promptRead = totalIn + totalCache;
  const cacheHitPct = promptRead > 0 ? Math.round((totalCache / promptRead) * 100) : 0;

  const sortedRawRows = [...rowBuckets.values()].sort((a, b) => b.costUsd - a.costUsd);
  const hasAnySub = sortedRawRows.some((r) => r.isSub);
  const breakdownRows = sortedRawRows.map((r, idx) => ({
    key: r.key,
    label: hasAnySub ? `${r.agentKey} · ${r.modelShort}` : r.modelFull,
    calls: r.calls,
    formattedCalls: formatCallsCount(r.calls),
    tokens: r.tokens,
    formattedTokens: formatTokenCount(r.tokens),
    credits: r.credits,
    creditsCostUsd: r.credits * creditUsdRate,
    formattedCreditsCost: formatApproxUsd(r.credits * creditUsdRate),
    costUsd: r.costUsd,
    formattedCost: formatUsd(r.costUsd),
    sharePct: totalCostUsd > 0 ? `${((r.costUsd / totalCostUsd) * 100).toFixed(1)}%` : '0.0%',
    barPct: totalCostUsd > 0 ? Math.max(0.8, (r.costUsd / totalCostUsd) * 100) : 0,
    chartColor: hasAnySub ? ROW_CHART_COLORS[idx % ROW_CHART_COLORS.length] : r.baseColor,
    rateTooltip: r.rateTooltip,
  }));

  // Ledger persistence & live-sample-gated quota attribution
  const groupId = !sessionIsCustom ? String(planUsage?.activeGroupId || '') : '';

  const skippedUncachedChildren =
    !includeSubagentCost &&
    descendants.some(
      (sa) => !childUsageById.has(sa.cascadeId) && (Number(sa.stepCount) > 0 || Number(sa.transcriptUsage?.cumulativeTokens) > 0)
    );
  let preservedSubRollup = false;

  if (cascadeId && !isSubagentSession && (totalCalls > 0 || doc.conversations[cascadeId])) {
    const isFirstSight = !doc.conversations[cascadeId];
    const parsedModMs = Date.parse(session?.lastModifiedTime || '');
    const initialActiveAt = isExecuting
      ? nowMs
      : (!Number.isNaN(parsedModMs) && parsedModMs > 0 && parsedModMs <= nowMs ? parsedModMs : nowMs);
    const conv = doc.conversations[cascadeId] || {
      cascadeId,
      title: session?.title || 'Conversation',
      modelLabel: modelMeta?.badgeLabel || 'Gemini',
      isCustom: sessionIsCustom,
      hasSubagentRollup: false,
      quotaGroupId: groupId,
      lastActiveAt: initialActiveAt,
      callCount: 0,
      totalCredits: 0,
      observedQuota: false,
      delta5hPct: 0,
      deltaWeeklyPct: 0,
      byModel: {},
      children: {},
      turns: {},
    };
    preservedSubRollup = Boolean(skippedUncachedChildren && !isFirstSight && conv.hasSubagentRollup && totalCalls <= conv.callCount);
    if ((!preservedSubRollup && conv.callCount !== totalCalls) || conv.title !== (session?.title || conv.title) || isExecuting) {
      store.dirty = true;
    }
    conv.title = session?.title || conv.title;
    conv.modelLabel = modelMeta?.badgeLabel || conv.modelLabel;
    conv.isCustom = sessionIsCustom;
    conv.quotaGroupId = groupId || conv.quotaGroupId;
    if (!isFirstSight && (totalCalls > conv.callCount || isExecuting)) conv.lastActiveAt = nowMs;
    if (!preservedSubRollup) {
      conv.callCount = totalCalls;
      conv.totalCredits = totalCredits;
      conv.byModel = byModelBucket;
      if (!conv.children || typeof conv.children !== 'object') conv.children = {};
      for (const sa of descendants) {
        const cu = childUsageById.get(sa.cascadeId);
        if (!cu || cu.pricedCalls.length === 0) continue;
        const firstCall = cu.pricedCalls[0];
        let cIn = 0;
        let cCache = 0;
        let cOut = 0;
        let cImgOut = 0;
        let cCredits = 0;
        for (const c of cu.pricedCalls) {
          cIn += c.inTok;
          cCache += c.cacheTok;
          cOut += c.outTok;
          cImgOut += c.imgOutTok || 0;
          cCredits += c.credits || 0;
        }
        conv.children[sa.cascadeId] = {
          modelKey: firstCall.modelKey,
          modelFull: firstCall.modelFull,
          callCount: cu.pricedCalls.length,
          inTok: cIn,
          cacheTok: cCache,
          outTok: cOut,
          ...(cImgOut > 0 ? { imgOutTok: cImgOut } : {}),
          credits: cCredits,
          lastActiveIso: sa.lastModifiedTime || sa.createdTime || '',
        };
      }
      if (!skippedUncachedChildren) {
        conv.hasSubagentRollup = descendants.some((sa) => (childUsageById.get(sa.cascadeId)?.pricedCalls?.length || 0) > 0);
      }
    }

    for (const ct of computedTurns) {
      const k = String(ct.turnNumber);
      const prevT = conv.turns[k];
      if (!prevT) {
        const liveStart = !isFirstSight || (isExecuting && ct.turnNumber === computedTurns.length);
        conv.turns[k] = {
          observed: liveStart && !sessionIsCustom,
          delta5hPct: liveStart && !sessionIsCustom ? 0 : null,
          deltaWeeklyPct: liveStart && !sessionIsCustom ? 0 : null,
          lastCostUsd: ct.totalCostUsd,
          pendingCostUsd: liveStart && !sessionIsCustom ? ct.totalCostUsd : 0,
        };
        store.dirty = true;
      } else if (prevT.observed && !sessionIsCustom) {
        const growth = Math.max(0, ct.totalCostUsd - Number(prevT.lastCostUsd || 0));
        if (growth > 0) {
          prevT.pendingCostUsd = Number(prevT.pendingCostUsd || 0) + growth;
          prevT.lastCostUsd = ct.totalCostUsd;
          store.dirty = true;
        }
      }
    }
    doc.conversations[cascadeId] = conv;
  }

  const hasHydratedQuotaGroup = Array.isArray(planUsage?.groups)
    ? planUsage.groups.some((g) => g?.id === groupId)
    : Boolean(planUsage?.fiveHour || planUsage?.weekly);

  if (groupId && hasHydratedQuotaGroup && liveQuotaFetchAtMs > 0 && !isSubagentSession) {
    const curr5h = Math.max(0, Math.min(100, Number(planUsage?.fiveHour?.remainingFraction ?? 1) * 100));
    const currWk = Math.max(0, Math.min(100, Number(planUsage?.weekly?.remainingFraction ?? 1) * 100));
    const reset5h = planUsage?.fiveHour?.resetTime || null;
    const resetWk = planUsage?.weekly?.resetTime || null;
    const prevSnap = doc.quotaTrackers[groupId];

    if (!prevSnap) {
      doc.quotaTrackers[groupId] = {
        fiveHourPct: curr5h,
        weeklyPct: currWk,
        fiveHourResetTime: reset5h,
        weeklyResetTime: resetWk,
        liveFetchAtMs: liveQuotaFetchAtMs,
      };
      store.dirty = true;
    } else if (liveQuotaFetchAtMs > Number(prevSnap.liveFetchAtMs || 0)) {
      const same5hWindow = prevSnap.fiveHourResetTime === reset5h;
      const sameWkWindow = prevSnap.weeklyResetTime === resetWk;
      const drop5h = same5hWindow ? Math.max(0, Number(prevSnap.fiveHourPct) - curr5h) : 0;
      const dropWk = sameWkWindow ? Math.max(0, Number(prevSnap.weeklyPct) - currWk) : 0;

      const pendingTurns = [];
      let sumPending = 0;
      for (const cRec of Object.values(doc.conversations)) {
        if (cRec?.quotaGroupId !== groupId || !cRec.turns) continue;
        for (const tRec of Object.values(cRec.turns)) {
          if (tRec?.observed && Number(tRec.pendingCostUsd) > 0) {
            pendingTurns.push({ cRec, tRec });
            sumPending += Number(tRec.pendingCostUsd);
          }
        }
      }

      if (sumPending > 0) {
        for (const { tRec } of pendingTurns) {
          const w = Number(tRec.pendingCostUsd) / sumPending;
          tRec.delta5hPct = Number(tRec.delta5hPct || 0) + drop5h * w;
          tRec.deltaWeeklyPct = Number(tRec.deltaWeeklyPct || 0) + dropWk * w;
          tRec.pendingCostUsd = 0;
        }
      } else if ((drop5h > 0 || dropWk > 0) && cascadeId && doc.conversations[cascadeId]) {
        const activeConv = doc.conversations[cascadeId];
        const latestKey = String(computedTurns.length);
        const latestRec = activeConv.turns?.[latestKey];
        if (latestRec?.observed) {
          latestRec.delta5hPct = Number(latestRec.delta5hPct || 0) + drop5h;
          latestRec.deltaWeeklyPct = Number(latestRec.deltaWeeklyPct || 0) + dropWk;
        }
      }

      for (const cRec of Object.values(doc.conversations)) {
        if (cRec?.quotaGroupId !== groupId || !cRec.turns) continue;
        let c5h = 0;
        let cWk = 0;
        let anyObs = false;
        for (const tRec of Object.values(cRec.turns)) {
          if (tRec?.observed) {
            anyObs = true;
            c5h += Number(tRec.delta5hPct || 0);
            cWk += Number(tRec.deltaWeeklyPct || 0);
          }
        }
        cRec.observedQuota = anyObs;
        cRec.delta5hPct = c5h;
        cRec.deltaWeeklyPct = cWk;
      }

      doc.quotaTrackers[groupId] = {
        fiveHourPct: curr5h,
        weeklyPct: currWk,
        fiveHourResetTime: reset5h,
        weeklyResetTime: resetWk,
        liveFetchAtMs: liveQuotaFetchAtMs,
      };
      store.dirty = true;
    }
  }

  // Hydrate turn quota deltas, compute shares, and round/call apportionments onto computedTurns
  let sessionDelta5h = 0;
  let sessionDeltaWk = 0;
  let sessionObservedQuota = false;
  const activeConvRec = !isSubagentSession && cascadeId ? doc.conversations[cascadeId] : null;
  if (activeConvRec?.turns && !sessionIsCustom) {
    for (const ct of computedTurns) {
      const tr = activeConvRec.turns[String(ct.turnNumber)];
      if (tr?.observed) {
        ct.observed = true;
        ct.delta5hPct = Number(tr.delta5hPct || 0);
        ct.deltaWeeklyPct = Number(tr.deltaWeeklyPct || 0);
        ct.isPendingQuota = Boolean(
          isExecuting && ct.turnNumber === computedTurns.length && ct.delta5hPct === 0 && ct.deltaWeeklyPct === 0
        );
        sessionObservedQuota = true;
        sessionDelta5h += ct.delta5hPct;
        sessionDeltaWk += ct.deltaWeeklyPct;
      }
    }
    activeConvRec.observedQuota = sessionObservedQuota;
    activeConvRec.delta5hPct = sessionDelta5h;
    activeConvRec.deltaWeeklyPct = sessionDeltaWk;
  }

  for (const ct of computedTurns) {
    ct.creditsCostUsd = ct.credits * creditUsdRate;
    ct.formattedCreditsCost = formatApproxUsd(ct.creditsCostUsd);
    ct.shareOfSessionPct = totalCostUsd > 0
      ? `${((ct.totalCostUsd / totalCostUsd) * 100).toFixed(1)}%`
      : `${(100 / Math.max(1, computedTurns.length)).toFixed(1)}%`;
    ct.isPendingQuota = Boolean(ct.isPendingQuota);
    const enrichDrillItem = (item, itemCost) => {
      item.formattedCreditsCost = formatApproxUsd((item.credits || 0) * creditUsdRate);
      item.shareOfTurnPct = ct.totalCostUsd > 0 ? `${((itemCost / ct.totalCostUsd) * 100).toFixed(1)}%` : '0.0%';
      item.apportioned5hPct =
        ct.observed && Number(ct.delta5hPct) >= 0.005 && ct.totalCostUsd > 0
          ? ct.delta5hPct * (itemCost / ct.totalCostUsd)
          : null;
    };
    for (const rnd of ct.rounds) enrichDrillItem(rnd, rnd.totalCostUsd);
    for (const c of ct.calls) enrichDrillItem(c, c.costUsd);
    for (const sub of ct.subagents) enrichDrillItem(sub, sub.costUsd);
  }

  flushLedgerIfDue(ledgerPath, store, isExecuting, nowMs);

  // Build 7-day rollup from in-memory ledger (0 RPCs)
  const startTodayMs = new Date(nowMs).setHours(0, 0, 0, 0);
  const rollupRows = [];
  for (const cRec of Object.values(doc.conversations)) {
    if (!cRec?.cascadeId) continue;
    const ageMs = nowMs - Number(cRec.lastActiveAt || 0);
    if (ageMs > SEVEN_DAYS_MS) continue;
    const isCurrentRoot = !isSubagentSession && cRec.cascadeId === cascadeId;
    const savedBucket = computeBucketMapCost(cRec.byModel, rates);
    const rTok = isCurrentRoot
      ? (preservedSubRollup ? Math.max(totalTokens, savedBucket.totalTokens) : totalTokens)
      : savedBucket.totalTokens;
    const rCost = isCurrentRoot
      ? (preservedSubRollup ? Math.max(totalCostUsd, savedBucket.costUsd) : totalCostUsd)
      : savedBucket.costUsd;
    const rCredits = isCurrentRoot
      ? (preservedSubRollup ? Math.max(totalCredits, Number(cRec.totalCredits || 0)) : totalCredits)
      : Number(cRec.totalCredits || 0);
    rollupRows.push({
      cascadeId: cRec.cascadeId,
      title: cRec.title || 'Conversation',
      modelLabel: cRec.modelLabel || 'Gemini',
      isCustom: Boolean(cRec.isCustom),
      lastActiveAt: Number(cRec.lastActiveAt || 0),
      bucket: formatDayBucket(Number(cRec.lastActiveAt || 0), nowMs),
      isActive: isCurrentRoot,
      tokens: rTok,
      formattedTokens: formatTokenCount(rTok),
      totalCredits: rCredits,
      creditsCostUsd: rCredits * creditUsdRate,
      formattedCreditsCost: formatApproxUsd(rCredits * creditUsdRate),
      costUsd: rCost,
      formattedCost: formatUsd(rCost),
      observedQuota: Boolean(cRec.observedQuota),
      deltaWeeklyPct: cRec.observedQuota ? Number(cRec.deltaWeeklyPct || 0) : null,
      formattedWeeklyDelta: cRec.observedQuota ? `${Number(cRec.deltaWeeklyPct || 0).toFixed(2)}%` : '',
    });
  }
  rollupRows.sort((a, b) => (a.isActive === b.isActive ? b.lastActiveAt - a.lastActiveAt : (a.isActive ? -1 : 1)));

  const todayRows = rollupRows.filter((r) => r.lastActiveAt >= startTodayMs);
  const todayCostUsd = todayRows.reduce((s, r) => s + r.costUsd, 0);
  const sevenDayCostUsd = rollupRows.reduce((s, r) => s + r.costUsd, 0);
  const todayCredits = todayRows.reduce((s, r) => s + r.totalCredits, 0);
  const sevenDayCredits = rollupRows.reduce((s, r) => s + r.totalCredits, 0);
  const todayTokens = todayRows.reduce((s, r) => s + r.tokens, 0);
  const sevenDayTokens = rollupRows.reduce((s, r) => s + r.tokens, 0);
  const todayWeeklyDelta = todayRows.reduce((s, r) => s + (r.observedQuota ? Number(r.deltaWeeklyPct || 0) : 0), 0);
  const sevenDayWeeklyDelta = rollupRows.reduce((s, r) => s + (r.observedQuota ? Number(r.deltaWeeklyPct || 0) : 0), 0);
  const observedWeeklyCount = rollupRows.filter((r) => r.observedQuota && Number(r.deltaWeeklyPct || 0) >= 0.005).length;

  const { durationFormatted, timeWindow } = formatDurationSpan(steps, rawTurns, { isExecuting, nowMs });
  const qParts = [];
  if (sessionObservedQuota && sessionDelta5h >= 0.005) qParts.push(`-${sessionDelta5h.toFixed(2)}% 5h`);
  if (sessionObservedQuota && sessionDeltaWk >= 0.005) qParts.push(`-${sessionDeltaWk.toFixed(2)}% wk`);
  if (sessionObservedQuota && qParts.length === 0) qParts.push('<0.01% 5h');
  const quotaSummaryText = qParts.join(' · ');

  const agentSplits = [...agentTotals.values()].filter((a) => a.calls > 0);
  const markdownReport = buildMarkdownUsageReport({
    timeWindow,
    callCount: totalCalls,
    inputTokens: totalIn,
    cacheReadTokens: totalCache,
    outputTokens: totalOut,
    totalTokens,
    totalCostUsd,
    totalCredits,
    creditUsdRate,
    isCustom: sessionIsCustom,
    quotaSummaryText,
    agentSplits,
    turns: computedTurns,
  });

  const nextSubagents = subagents
    ? {
        ...subagents,
        subagentCostUsd: totalSubagentCostUsd,
        formattedSubagentCost: totalSubagentCostUsd > 0 ? formatUsd(totalSubagentCostUsd) : '',
        subagentCredits: totalSubagentCredits,
        formattedSubagentCreditsCost:
          totalSubagentCredits > 0 ? formatApproxUsd(totalSubagentCredits * creditUsdRate) : '',
        isCustomSession: sessionIsCustom,
        items: enrichedItems,
      }
    : subagents;

  const totalCreditsCostUsd = totalCredits * creditUsdRate;
  return {
    subagents: nextSubagents,
    cost: {
      callCount: totalCalls,
      formattedCalls: formatCallsCount(totalCalls),
      durationFormatted,
      timeWindow,
      inputTokens: totalIn,
      cacheReadTokens: totalCache,
      outputTokens: totalOut,
      totalTokens,
      cacheHitPct,
      formattedInputTokens: formatTokenCount(totalIn),
      formattedCacheReadTokens: formatTokenCount(totalCache),
      formattedOutputTokens: formatTokenCount(totalOut),
      formattedTotalTokens: formatTokenCount(totalTokens),
      mainCostUsd,
      subagentCostUsd: totalSubagentCostUsd,
      totalCostUsd,
      formattedTotalCost: formatUsd(totalCostUsd),
      formattedSubagentCost: totalSubagentCostUsd > 0 ? formatUsd(totalSubagentCostUsd) : '',
      totalCredits,
      totalCreditsCostUsd,
      formattedCreditsCost: formatApproxUsd(totalCreditsCostUsd),
      billing: {
        isCustom: sessionIsCustom,
        hasQuotaGroup: Boolean(groupId && hasHydratedQuotaGroup),
        groupName: String(planUsage?.groupName || ''),
        fiveHourLeftPct: Number(planUsage?.fiveHour?.effectivePct ?? planUsage?.fiveHour?.remainingPct ?? 100),
        weeklyLeftPct: Number(planUsage?.weekly?.remainingPct ?? 100),
        creditsAvailable: planUsage?.aiCredits?.available ?? null,
        formattedCreditsAvailable: String(planUsage?.aiCredits?.formattedAvailable || '—'),
        useAiCredits: Boolean(planUsage?.aiCredits?.useAiCredits),
        creditUsdRate,
      },
      quota: {
        observed: sessionObservedQuota,
        delta5hPct: sessionObservedQuota ? sessionDelta5h : null,
        deltaWeeklyPct: sessionObservedQuota ? sessionDeltaWk : null,
        formatted5hDelta: sessionObservedQuota ? `${sessionDelta5h.toFixed(2)}%` : '',
        formattedWeeklyDelta: sessionObservedQuota ? `${sessionDeltaWk.toFixed(2)}%` : '',
      },
      breakdownRows,
      rollup: {
        chatCount: rollupRows.length,
        todayCostUsd,
        sevenDayCostUsd,
        formattedTodayCost: formatUsd(todayCostUsd),
        formattedSevenDayCost: formatUsd(sevenDayCostUsd),
        todayCredits,
        sevenDayCredits,
        formattedTodayCreditsCost: formatApproxUsd(todayCredits * creditUsdRate),
        formattedSevenDayCreditsCost: formatApproxUsd(sevenDayCredits * creditUsdRate),
        todayTokens,
        sevenDayTokens,
        formattedTodayTokens: formatTokenCount(todayTokens),
        formattedSevenDayTokens: formatTokenCount(sevenDayTokens),
        todayWeeklyDelta,
        sevenDayWeeklyDelta,
        formattedTodayWeeklyDelta: `${todayWeeklyDelta.toFixed(2)}%`,
        formattedSevenDayWeeklyDelta: `${sevenDayWeeklyDelta.toFixed(2)}%`,
        observedWeeklyCount,
        rows: rollupRows,
      },
      turns: computedTurns,
      markdownReport,
    },
  };
}
