/**
 * @fileoverview Core context window telemetry calculation & RPC orchestration.
 */

import { existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, closeSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as kitRpc from 'antigravity-sidecar-kit/rpc';
const {
  callLsRpc,
  createConnectFrameAccumulator,
  encodeConnectFrame,
  getLsConfig,
  parseConnectFrames,
} = kitRpc;

function createFallbackHydrationGuard({ maxConcurrent = 1, cooldownMs = 1_500 } = {}) {
  const cap = Math.max(1, Number(maxConcurrent) || 1);
  const gapMs = Math.max(0, Number(cooldownMs) || 0);
  let active = 0;
  let lastFinishMs = 0;
  const queue = [];
  const pump = () => {
    while (active < cap && queue.length > 0) {
      const job = queue.shift();
      active += 1;
      const waitMs = gapMs > 0 && lastFinishMs > 0 ? Math.max(0, lastFinishMs + gapMs - Date.now()) : 0;
      const exec = () =>
        Promise.resolve()
          .then(job.fn)
          .then(
            (v) => {
              lastFinishMs = Date.now();
              active -= 1;
              pump();
              job.resolve(v);
            },
            (err) => {
              lastFinishMs = Date.now();
              active -= 1;
              pump();
              job.reject(err);
            }
          );
      if (waitMs > 0) setTimeout(exec, waitMs);
      else exec();
    }
  };
  return {
    run: (fn) => new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      pump();
    }),
  };
}
const createHydrationGuard =
  typeof kitRpc.createHydrationGuard === 'function' ? kitRpc.createHydrationGuard : createFallbackHydrationGuard;
import { resolveHostTheme } from 'antigravity-sidecar-kit/theme';
import {
  CONVERSATION_RPC_TTL_MS,
  callLsRpcCached,
  getLastLiveQuotaFetchAt,
  invalidateModelCatalogRpcs,
  invalidateQuotaRpcs,
  registerRpcCacheClearHook,
} from './rpc-cache.mjs';
import {
  attachModelCatalog,
  collectReferencedModelKeys,
  maybeRefreshCatalogOnMiss,
  syncModelCatalog,
} from './model-catalog.mjs';
import {
  APP_STORAGE_PATH,
  COMPACT_WARN_PCT,
  COMPACT_DANGER_PCT,
  MCP_META_TOOL_NAMES,
  CATEGORY_META,
  DEFAULT_CONFIG_PATH,
  readJsonFile,
  resolveAppDataDir,
} from './constants.mjs';
import { extractPlanUsage } from './plan-quota.mjs';
import { extractTurnPerformanceAndBudgets } from './turn-insights.mjs';
import {
  enrichSubagentsFromParentSteps,
  extractInvokeSubagentEntries,
  getPromptBreakdownEntries,
} from './context-inspector.mjs';
import { buildMcpAndCustomizationsCatalog, estimateDiskMcpSchemaTokens, estimateToolTokens } from './mcp-manager.mjs';
import { reportSettledTurnTelemetry } from './turn-telemetry-reporter.mjs';
import { clearCostLedgerCaches, computeSessionCostTelemetry } from './cost-ledger.mjs';
import {
  collectSideQuestionIds,
  collectSubagentTree,
  formatTokenCount,
  formatCeilingCount,
  formatPct,
  resolveModelMetadata,
  selectActiveTrajectory,
} from './session-resolver.mjs';

export function computeMcpSummary(mcpStatesResponse = {}, tokensPerChar = 0.28, options = {}) {
  const states = mcpStatesResponse?.states || [];
  const servers = [];
  let deferredTokens = 0;
  let totalToolCount = 0;
  const defaultAppData =
    options?.appDataDir !== undefined
      ? options.appDataDir
      : resolveAppDataDir(options?.env || process.env, options);

  for (const st of states) {
    const status = String(st.status || 'MCP_SERVER_STATUS_READY');
    if (st.spec?.disabled || st.enabled === false || status.includes('DISABLED')) continue;
    const tools = Array.isArray(st.tools) ? st.tools : [];
    const serverName = st.spec?.originalServerName || st.spec?.serverName || 'mcp-server';
    const fullServerName = st.spec?.serverName || serverName;
    const baseDir = options?.appDataDir ?? st.spec?.appDataDir ?? defaultAppData ?? '';
    let serverDeferredTokens = 0;
    let toolCount = tools.length;

    if (toolCount === 0) {
      if (baseDir) {
        let diskEst = estimateDiskMcpSchemaTokens(baseDir, fullServerName, tokensPerChar);
        if (diskEst.toolCount === 0 && serverName !== fullServerName) {
          diskEst = estimateDiskMcpSchemaTokens(baseDir, serverName, tokensPerChar);
        }
        toolCount = diskEst.toolCount;
        serverDeferredTokens = diskEst.estimatedTokens;
      }
      if (toolCount === 0) continue;
    } else {
      const toolConfig = st.spec?.toolConfig || {};
      for (const tool of tools) {
        if (!toolConfig?.[tool.name]?.eager) {
          serverDeferredTokens += estimateToolTokens(tool, tokensPerChar);
        }
      }
    }

    deferredTokens += serverDeferredTokens;
    totalToolCount += toolCount;
    servers.push({
      serverName,
      fullServerName,
      status,
      toolCount,
      deferredTokens: serverDeferredTokens,
    });
  }

  servers.sort((a, b) => a.serverName.localeCompare(b.serverName, undefined, { sensitivity: 'base' }));
  return { servers, deferredTokens, totalToolCount };
}

export function computeContextTelemetry(generatorMetadataList = [], mcpStates = {}, modelMeta = {}, options = {}) {
  let latestWithUsage = null;
  let latestWithBreakdown = null;
  let liveMaxTokens = 0;

  for (let i = generatorMetadataList.length - 1; i >= 0; i--) {
    const item = generatorMetadataList[i];
    const u = item?.chatModel?.usage;
    if (!latestWithUsage && u && (u.inputTokens || u.cacheReadTokens)) latestWithUsage = item;
    const cw = item?.chatModel?.chatStartMetadata?.contextWindowMetadata;
    if (!liveMaxTokens && Number(cw?.maxContextTokens) > 0) liveMaxTokens = Number(cw.maxContextTokens);
    const groups = cw?.tokenBreakdown?.groups;
    if (!latestWithBreakdown && Array.isArray(groups) && groups.length > 0) latestWithBreakdown = item;
    if (latestWithUsage && latestWithBreakdown && liveMaxTokens) break;
  }

  const ceiling = liveMaxTokens > 0 ? liveMaxTokens : (modelMeta.ceiling || 256_000);
  const formattedCeiling =
    liveMaxTokens > 0
      ? formatCeilingCount(liveMaxTokens)
      : (modelMeta.ceilingFormatted || formatCeilingCount(ceiling));
  const nativeCeiling = modelMeta.nativeCeiling || ceiling;
  const formattedNativeCeiling = modelMeta.nativeCeilingFormatted || formatCeilingCount(nativeCeiling);

  const latestItem = generatorMetadataList[generatorMetadataList.length - 1] || null;
  const usage = latestWithUsage?.chatModel?.usage || {};
  const inputTokens = Number(usage.inputTokens || 0);
  const cacheReadTokens = Number(usage.cacheReadTokens || 0);
  const outputTokens = Number(usage.outputTokens || 0);
  const thinkingTokens = Number(usage.thinkingOutputTokens || 0);
  const realWorkingMemoryTokens = inputTokens + cacheReadTokens;

  const breakdownGroups =
    latestWithBreakdown?.chatModel?.chatStartMetadata?.contextWindowMetadata?.tokenBreakdown?.groups || [];

  let systemPromptTokens = 0;
  let skillsTokens = 0;
  let mcpServersPromptTokens = 0;
  let systemToolsTokens = 0;
  let mcpToolsEagerTokens = 0;
  let breakdownMessagesTokens = 0;

  for (const grp of breakdownGroups) {
    const promptEntries = getPromptBreakdownEntries(grp);
    if (promptEntries) {
      for (const { tokens, isSkills, isMcpPrompt } of promptEntries) {
        if (isSkills) skillsTokens += tokens;
        else if (isMcpPrompt) mcpServersPromptTokens += tokens;
        else systemPromptTokens += tokens;
      }
    } else if (grp.type === 'TOKEN_TYPE_TOOLS') {
      const children = Array.isArray(grp.children) ? grp.children : [];
      for (const ch of children) {
        const count = Number(ch.numTokens || 0);
        const name = String(ch.name || '');
        if (name.startsWith('mcp_') || MCP_META_TOOL_NAMES.has(name)) {
          mcpToolsEagerTokens += count;
        } else {
          systemToolsTokens += count;
        }
      }
      if (children.length === 0) systemToolsTokens += Number(grp.numTokens || 0);
    } else if (grp.type === 'TOKEN_TYPE_CHAT_MESSAGES') {
      breakdownMessagesTokens += Number(grp.numTokens || 0);
    }
  }

  let mcpToolsActiveTokens = mcpToolsEagerTokens + mcpServersPromptTokens;
  const staticTokens = systemPromptTokens + skillsTokens + systemToolsTokens + mcpToolsActiveTokens;
  const estimatedTokensUsed = Number(
    latestItem?.chatModel?.chatStartMetadata?.contextWindowMetadata?.estimatedTokensUsed ||
      latestWithBreakdown?.chatModel?.chatStartMetadata?.contextWindowMetadata?.estimatedTokensUsed ||
      0
  );
  const fallbackEstimated = estimatedTokensUsed || staticTokens + breakdownMessagesTokens;
  const totalUsedTokens = realWorkingMemoryTokens > 0 ? realWorkingMemoryTokens : fallbackEstimated;

  let messagesTokens = breakdownMessagesTokens;
  if (realWorkingMemoryTokens > 0) {
    if (realWorkingMemoryTokens >= staticTokens) {
      messagesTokens = realWorkingMemoryTokens - staticTokens;
    } else if (staticTokens > 0) {
      const scale = realWorkingMemoryTokens / (staticTokens + breakdownMessagesTokens || 1);
      systemPromptTokens = Math.round(systemPromptTokens * scale);
      skillsTokens = Math.round(skillsTokens * scale);
      systemToolsTokens = Math.round(systemToolsTokens * scale);
      mcpToolsActiveTokens = Math.round(mcpToolsActiveTokens * scale);
      messagesTokens = Math.max(
        0,
        realWorkingMemoryTokens - (systemPromptTokens + skillsTokens + systemToolsTokens + mcpToolsActiveTokens)
      );
    }
  }

  const mcpSummary = computeMcpSummary(mcpStates, modelMeta.tokensPerChar || 0.28, options);
  const effectiveUsed = Math.max(totalUsedTokens, estimatedTokensUsed);
  const freeSpaceTokens = Math.max(0, ceiling - totalUsedTokens);
  const headroomTokens = Math.max(0, ceiling - effectiveUsed);
  const usedPct = ceiling > 0 ? (totalUsedTokens / ceiling) * 100 : 0;
  const effectivePct = ceiling > 0 ? (effectiveUsed / ceiling) * 100 : 0;
  const compactionRisk =
    effectivePct >= COMPACT_DANGER_PCT
      ? 'danger'
      : effectivePct >= COMPACT_WARN_PCT
      ? 'warn'
      : 'normal';

  const buildRow = (meta, tokens) => ({
    id: meta.id,
    label: meta.label,
    color: meta.color,
    inActiveContext: meta.inActiveContext,
    tokens,
    formattedTokens: formatTokenCount(tokens),
    pct: ceiling > 0 ? (tokens / ceiling) * 100 : 0,
    formattedPct: formatPct(tokens, ceiling),
  });

  const categories = [
    buildRow(CATEGORY_META.messages, messagesTokens),
    buildRow(CATEGORY_META.systemTools, systemToolsTokens),
    buildRow(CATEGORY_META.systemPrompt, systemPromptTokens),
    buildRow(CATEGORY_META.skills, skillsTokens),
    buildRow(CATEGORY_META.mcpToolsActive, mcpToolsActiveTokens),
    buildRow(CATEGORY_META.mcpToolsDeferred, mcpSummary.deferredTokens),
    buildRow(CATEGORY_META.freeSpace, freeSpaceTokens),
  ];

  return {
    totalUsedTokens,
    formattedUsed: formatTokenCount(totalUsedTokens),
    estimatedTokensUsed,
    formattedEstimated: formatTokenCount(estimatedTokensUsed),
    ceilingTokens: ceiling,
    formattedCeiling,
    nativeCeilingTokens: nativeCeiling,
    formattedNativeCeiling,
    usedPct,
    formattedUsedPct: formatPct(totalUsedTokens, ceiling),
    effectivePct,
    headroomTokens,
    formattedHeadroom: formatTokenCount(headroomTokens),
    compactionRisk,
    turnCount: generatorMetadataList.length,
    rawUsage: {
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      isExactTelemetry: realWorkingMemoryTokens > 0,
    },
    categories,
    mcp: {
      totalTokens: mcpToolsActiveTokens + mcpSummary.deferredTokens,
      formattedTotalTokens: formatTokenCount(mcpToolsActiveTokens + mcpSummary.deferredTokens),
      totalToolCount: mcpSummary.totalToolCount,
      servers: mcpSummary.servers,
    },
  };
}

// Steps and generator metadata cover the whole conversation (tens of MB on long ones), so they are
// fetched once per change GetAllCascadeTrajectories reports, and concurrent polls share that fetch.
// They bypass the TTL cache on purpose: an answer cached before the change must not stand for it.
// Each kept conversation holds its parsed steps, so keep only the few that frames are showing
// (aux pane + Hangar decks, each possibly on its own conversation) and drop ones nobody polls.
export const MAX_CONVERSATION_DETAILS = 4;
export const CONVERSATION_DETAIL_IDLE_MS = 60_000;
// Incremental reads trust settled history; a periodic full read bounds any drift
export const FULL_DETAIL_REFRESH_MS = 5 * 60_000;
// A full read of a long conversation can take well over callLsRpc's 4s default
const DETAIL_RPC_TIMEOUT_MS = 30_000;
const MAX_DETAIL_PAGES = 64;
const SETTLED_STEP_STATUSES = new Set([
  'CORTEX_STEP_STATUS_DONE',
  'CORTEX_STEP_STATUS_INVALID',
  'CORTEX_STEP_STATUS_CLEARED',
  'CORTEX_STEP_STATUS_CANCELED',
  'CORTEX_STEP_STATUS_ERROR',
  'CORTEX_STEP_STATUS_INTERRUPTED',
]);
const conversationDetails = new Map(); // `${lsAddress}|${cascadeId}` -> { sig, pending, promise, usedAt, data }
const lastSessionRunState = new Map();

export function clearConversationDetails() {
  conversationDetails.clear();
  lastSessionRunState.clear();
  swarmDirScanCache.clear();
  swarmMembersCache.clear();
  transcriptTelemetryCache.clear();
  clearCostLedgerCaches();
}

export function getLatestConversationSteps(cascadeId = '', options = {}) {
  const trimmed = String(cascadeId || '').trim();
  if (trimmed === '_new') return [];
  if (trimmed) {
    const key = `${getLsConfig(options).lsAddress}|${trimmed}`;
    const exact = conversationDetails.get(key)?.data?.steps;
    if (Array.isArray(exact)) return exact;
    for (const [k, v] of conversationDetails) {
      if (k.endsWith(`|${trimmed}`) && Array.isArray(v?.data?.steps)) return v.data.steps;
    }
    return null;
  }
  let latestSteps = null;
  let latestUsedAt = -1;
  for (const v of conversationDetails.values()) {
    if (Array.isArray(v?.data?.steps) && (v.usedAt ?? 0) >= latestUsedAt) {
      latestUsedAt = v.usedAt ?? 0;
      latestSteps = v.data.steps;
    }
  }
  return latestSteps;
}

function trajectorySignature(summary) {
  if (!summary) return '';
  return `${summary.stepCount || 0}|${summary.lastModifiedTime || ''}|${summary.status || ''}`;
}

function stepIdentity(step) {
  const m = step?.metadata;
  return m?.createdAt ? `${step.type}|${step.status}|${m.createdAt}|${m.completedAt || ''}` : JSON.stringify(step);
}

// The Language Server stops each response at a byte cap (64 MiB by default) and says nothing about
// what it left out, so keep reading from where the last page ended until `target` items or an empty page
async function fetchPages(method, listField, offsetField, cascadeId, from, target, options) {
  const items = [];
  let lastFirst = null;
  for (let page = 0; page < MAX_DETAIL_PAGES; page++) {
    const offset = from + items.length;
    const body = offset > 0 ? { cascadeId, [offsetField]: offset } : { cascadeId };
    const res = await callLsRpc(method, body, { ...options, timeoutMs: DETAIL_RPC_TIMEOUT_MS });
    const got = res?.[listField] || [];
    // A server that ignored the offset would hand back the same page forever
    const first = got.length > 0 ? JSON.stringify(got[0]) : null;
    if (got.length === 0 || first === lastFirst) break;
    lastFirst = first;
    for (const item of got) items.push(item);
    if (target > 0 && from + items.length >= target) break;
  }
  return items;
}

// Every step the server returns costs it a locked SQLite count and a deep copy, so after the first read
// only ask for what can have changed: from the first unsettled step, one settled step earlier to check
// that the history still lines up (a revert rewrites it), plus the last two generator metadata entries
async function loadConversationDetail(cascadeId, stepTarget, prev, options, nowMs) {
  const readSteps = (from) =>
    fetchPages('GetCascadeTrajectorySteps', 'steps', 'stepOffset', cascadeId, from, stepTarget, options);
  const readGenerators = (from) =>
    fetchPages('GetCascadeTrajectoryGeneratorMetadata', 'generatorMetadata', 'generatorMetadataOffset', cascadeId, from, 0, options);

  if (prev && nowMs - prev.fullAt < FULL_DETAIL_REFRESH_MS && stepTarget >= prev.steps.length) {
    const firstOpen = prev.steps.findIndex((s) => !SETTLED_STEP_STATUSES.has(s?.status));
    const overlap = (firstOpen < 0 ? prev.steps.length : firstOpen) - 1;
    const prevGenerators = prev.generatorMetadataList;
    const genFrom = Math.max(0, prevGenerators.length - 2);
    if (overlap >= 0) {
      try {
        const [steps, generators] = await Promise.all([readSteps(overlap), readGenerators(genFrom)]);
        const linesUp =
          steps.length > 0 &&
          stepIdentity(steps[0]) === stepIdentity(prev.steps[overlap]) &&
          generators.length >= prevGenerators.length - genFrom;
        if (linesUp) {
          const detail = {
            steps: prev.steps.slice(0, overlap).concat(steps),
            generatorMetadataList: prevGenerators.slice(0, genFrom).concat(generators),
            fullAt: prev.fullAt,
          };
          return { detail, complete: true };
        }
      } catch {
        // Fall through to a full read
      }
    }
  }

  const [steps, generators] = await Promise.all([
    readSteps(0).catch(() => null),
    readGenerators(0).catch(() => null),
  ]);
  const detail = {
    steps: steps || prev?.steps || [],
    generatorMetadataList: generators || prev?.generatorMetadataList || [],
    fullAt: nowMs,
  };
  return { detail, complete: Boolean(steps && generators) };
}

const coldHydrationGuard = createHydrationGuard({ maxConcurrent: 1, cooldownMs: 1_500 });

function projectConversationDetailFromTranscript(appDataDir, cascadeId, nowMs) {
  if (!appDataDir || !cascadeId || !SAFE_SWARM_ID_RE.test(cascadeId)) return null;
  const transcriptPath = join(appDataDir, 'brain', cascadeId, '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(transcriptPath)) return null;
  let raw;
  try {
    const st = statSync(transcriptPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_TRANSCRIPT_BYTES) return null;
    raw = readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  const steps = [];
  const generatorMetadataList = [];
  for (let idx = 0; idx < lines.length; idx++) {
    let rec;
    try {
      rec = JSON.parse(lines[idx]);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== 'object') continue;
    const stepIdx = steps.length;
    const createdAt = typeof rec.created_at === 'string' ? rec.created_at : '';
    const metadata = createdAt ? { createdAt } : {};
    if (rec.type === 'USER_INPUT') {
      steps.push({
        type: 'CORTEX_STEP_TYPE_USER_INPUT',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata,
        userInput: { userResponse: typeof rec.content === 'string' ? rec.content : '' },
      });
    } else if (rec.type === 'SYSTEM_MESSAGE') {
      steps.push({
        type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
        status: 'CORTEX_STEP_STATUS_DONE',
        metadata,
        systemMessage: { message: typeof rec.content === 'string' ? rec.content : '' },
      });
    } else if (rec.type === 'PLANNER_RESPONSE') {
      const model = typeof rec.model === 'string' ? rec.model : '';
      const rawCalls = Array.isArray(rec.tool_calls) ? rec.tool_calls : [];
      const toolCalls = rawCalls.map((tc) => ({
        name: String(tc?.name || ''),
        argumentsJson: tc?.args && typeof tc.args === 'object' ? JSON.stringify(tc.args) : '{}',
      }));
      steps.push({
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        ...(model ? { model } : {}),
        metadata,
        plannerResponse: {
          response: typeof rec.content === 'string' ? rec.content : '',
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
        },
      });
      const inTok = Math.max(0, Number(rec.input_tokens) || 0);
      const cacheTok = Math.max(0, Number(rec.cache_read_tokens) || 0);
      const outTok = Math.max(0, Number(rec.output_tokens) || 0);
      if (inTok + cacheTok + outTok > 0) {
        generatorMetadataList.push({
          stepIndices: [stepIdx],
          ...(createdAt ? { createdAt } : {}),
          chatModel: {
            ...(model ? { responseModel: model } : {}),
            usage: {
              inputTokens: inTok,
              cacheReadTokens: cacheTok,
              outputTokens: outTok,
            },
          },
        });
      }
    } else {
      steps.push({
        type: 'CORTEX_STEP_TYPE_GENERIC',
        status: rec.status === 'RUNNING' ? 'CORTEX_STEP_STATUS_RUNNING' : 'CORTEX_STEP_STATUS_DONE',
        metadata,
      });
    }
  }
  return {
    steps,
    generatorMetadataList,
    fullAt: nowMs,
    fromTranscript: true,
  };
}

function fetchConversationDetail(cascadeId, summary, options, nowMs) {
  for (const [k, e] of conversationDetails) {
    if (!e.pending && nowMs - e.usedAt > CONVERSATION_DETAIL_IDLE_MS) conversationDetails.delete(k);
  }
  const key = `${getLsConfig(options).lsAddress}|${cascadeId}`;
  const isColdHistorical = Boolean(
    summary &&
      summary.inRam === false &&
      cascadeId !== (options?.hostCascadeId || '') &&
      options?.allowColdHydration !== true
  );
  const sig = `${trajectorySignature(summary)}|${isColdHistorical ? 'cold' : 'live'}`;
  const hit = conversationDetails.get(key);
  // Without a signature there is nothing to compare, so only an in-flight fetch can be shared
  if (hit && hit.sig === sig && (sig || hit.pending)) {
    hit.usedAt = nowMs;
    conversationDetails.delete(key);
    conversationDetails.set(key, hit);
    return hit.promise;
  }

  if (isColdHistorical) {
    const projected = projectConversationDetailFromTranscript(options?.appDataDir, cascadeId, nowMs);
    if (projected || options?.preventColdHydration === true) {
      const detail = projected || { steps: [], generatorMetadataList: [], fullAt: nowMs, fromTranscript: true };
      const entry = { sig, pending: false, promise: Promise.resolve(detail), usedAt: nowMs, data: detail };
      conversationDetails.delete(key);
      conversationDetails.set(key, entry);
      while (conversationDetails.size > MAX_CONVERSATION_DETAILS) {
        conversationDetails.delete(conversationDetails.keys().next().value);
      }
      return entry.promise;
    }
  }

  const entry = { sig, pending: true, promise: null, usedAt: nowMs, data: hit?.data || null };
  const runDetailLoad = () =>
    loadConversationDetail(cascadeId, Number(summary?.stepCount) || 0, entry.data, options, nowMs);
  const loadPromise =
    summary?.inRam === false && (!options?.fetchFn || typeof options?.hydrationCooldownMs === 'number')
      ? coldHydrationGuard.run(runDetailLoad)
      : runDetailLoad();
  entry.promise = loadPromise.then(
    ({ detail, complete }) => {
      entry.pending = false;
      // An incomplete read keeps the last good data and is retried on the next poll
      if (complete) entry.data = detail;
      else entry.sig = null;
      return detail;
    }
  );
  conversationDetails.delete(key);
  conversationDetails.set(key, entry);
  while (conversationDetails.size > MAX_CONVERSATION_DETAILS) {
    conversationDetails.delete(conversationDetails.keys().next().value);
  }
  return entry.promise;
}

function touchConversationDetail(key, nowMs) {
  const hit = conversationDetails.get(key);
  if (!hit) return null;
  hit.usedAt = nowMs;
  conversationDetails.delete(key);
  conversationDetails.set(key, hit);
  return hit.data || null;
}

function findLatestBreakdownGroups(generatorMetadataList = []) {
  for (let i = generatorMetadataList.length - 1; i >= 0; i--) {
    const groups =
      generatorMetadataList[i]?.chatModel?.chatStartMetadata?.contextWindowMetadata?.tokenBreakdown?.groups;
    if (Array.isArray(groups) && groups.length > 0) return groups;
  }
  return [];
}

const subscribedSummaryCache = new Map();
const liveSummaryStreams = new Map();
const LIVE_STREAM_IDLE_MS = 45_000;

function closeLiveSummaryStreams() {
  for (const st of liveSummaryStreams.values()) st.close();
  liveSummaryStreams.clear();
}
registerRpcCacheClearHook(() => {
  subscribedSummaryCache.clear();
  closeLiveSummaryStreams();
});

function extractSummaryMapFromFrame(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.updates && typeof data.updates === 'object' && !Array.isArray(data.updates)) {
    return data.updates;
  }
  if (data.summaries?.summaries && typeof data.summaries.summaries === 'object') {
    return data.summaries.summaries;
  }
  if (data.trajectorySummaries && typeof data.trajectorySummaries === 'object') {
    return data.trajectorySummaries;
  }
  if (data.summaries && typeof data.summaries === 'object' && !Array.isArray(data.summaries)) {
    return data.summaries;
  }
  return null;
}

function applySummaryFrame(target, frame) {
  if (!frame || frame.flags & 0x02) return { ended: Boolean(frame && frame.flags & 0x02), count: 0 };
  const data = frame.data;
  const map = extractSummaryMapFromFrame(data);
  let count = 0;
  if (map) {
    for (const [cid, info] of Object.entries(map)) {
      target[cid] = info;
      count++;
    }
  }
  if (Array.isArray(data?.deletes)) {
    for (const delId of data.deletes) delete target[delId];
  }
  return { ended: false, count };
}

function getOrStartLiveSummaryStream(lsAddress, csrfToken, timeoutMs) {
  const existing = liveSummaryStreams.get(lsAddress);
  if (existing && existing.active && existing.csrfToken === csrfToken) {
    existing.touch();
    return existing.readyPromise.then(() => ({ ...existing.summaries }));
  }
  existing?.close();

  const ac = new AbortController();
  const summaries = {};
  let active = true;
  let idleTimer = null;
  let settleTimer = null;
  let initTimer = null;
  let readerRef = null;
  let settled = false;
  let resolveReady;
  const readyPromise = new Promise((r) => {
    resolveReady = r;
  });
  const markReady = () => {
    if (settled) return;
    settled = true;
    if (initTimer) clearTimeout(initTimer);
    if (settleTimer) clearTimeout(settleTimer);
    resolveReady();
  };
  const close = () => {
    if (!active) return;
    active = false;
    if (idleTimer) clearTimeout(idleTimer);
    if (settleTimer) clearTimeout(settleTimer);
    if (initTimer) clearTimeout(initTimer);
    if (liveSummaryStreams.get(lsAddress) === state) liveSummaryStreams.delete(lsAddress);
    try {
      ac.abort();
    } catch {}
    try {
      readerRef?.cancel?.().catch?.(() => {});
    } catch {}
    markReady();
  };
  const touch = () => {
    if (!active) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(close, LIVE_STREAM_IDLE_MS);
    idleTimer.unref?.();
  };

  const state = { active: true, csrfToken, summaries, readyPromise, touch, close };
  liveSummaryStreams.set(lsAddress, state);
  touch();
  initTimer = setTimeout(markReady, timeoutMs);
  initTimer.unref?.();

  (async () => {
    const url = `http://${lsAddress}/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries`;
    try {
      const res = await globalThis.fetch(url, {
        method: 'POST',
        headers: {
          'Connect-Protocol-Version': '1',
          'Content-Type': 'application/connect+json',
          'x-codeium-csrf-token': csrfToken,
        },
        body: encodeConnectFrame({}),
        signal: ac.signal,
      });
      if (!res?.ok || typeof res.body?.getReader !== 'function') {
        state.active = false;
        close();
        return;
      }
      const reader = res.body.getReader();
      readerRef = reader;
      const acc = createConnectFrameAccumulator();
      try {
        while (active && !ac.signal.aborted) {
          const { value, done } = await reader.read();
          if (done || !active) break;
          for (const f of acc.push(value)) {
            const { ended, count } = applySummaryFrame(summaries, f);
            if (ended) {
              state.active = false;
              close();
              return;
            }
            if (!settled && f.flags === 0) {
              if (settleTimer) clearTimeout(settleTimer);
              if (count < 100) {
                settleTimer = setTimeout(markReady, 25);
                settleTimer.unref?.();
              }
            }
          }
        }
      } finally {
        reader.releaseLock?.();
      }
    } catch {
      // Stream closed or LS restarted; next poll will reconnect cleanly
    } finally {
      state.active = false;
      close();
    }
  })();

  return readyPromise.then(() => ({ ...summaries }));
}

export async function fetchSubscribedSummaries(options = {}) {
  const { lsAddress, csrfToken } = getLsConfig(options);
  if (!lsAddress || !csrfToken) return {};
  const timeoutMs = Math.min(options.timeoutMs ?? 2_500, 4_000);

  // Use persistent background stream for live polls so we do not abort a Connect stream every 2-5s
  if (!options.fetchFn && typeof globalThis.fetch === 'function') {
    return getOrStartLiveSummaryStream(lsAddress, csrfToken, timeoutMs);
  }

  const nowMs = options.nowMs ?? Date.now();
  const hit = subscribedSummaryCache.get(lsAddress);
  if (hit && (hit.pending || nowMs < hit.expiresAt)) return hit.promise;

  const entry = { pending: true, expiresAt: 0, promise: null };
  entry.promise = (async () => {
    const fetchImpl = options.fetchFn || globalThis.fetch;
    if (typeof fetchImpl !== 'function') return {};
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    timer.unref?.();
    const url = `http://${lsAddress}/exa.language_server_pb.LanguageServerService/JetboxSubscribeToSummaries`;
    const merged = {};
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Connect-Protocol-Version': '1',
          'Content-Type': 'application/connect+json',
          'x-codeium-csrf-token': csrfToken,
        },
        body: encodeConnectFrame({}),
        signal: ac.signal,
      });
      if (!res?.ok) return {};

      if (typeof res.body?.getReader === 'function') {
        const reader = res.body.getReader();
        const acc = createConnectFrameAccumulator();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            const frames = acc.push(value);
            let gotSnapshot = false;
            let sawEnd = false;
            for (const f of frames) {
              if (applySummaryFrame(merged, f).ended) sawEnd = true;
              else if (f.flags === 0) gotSnapshot = true;
            }
            if (sawEnd || gotSnapshot) {
              ac.abort();
              await reader.cancel().catch(() => {});
              break;
            }
          }
        } finally {
          reader.releaseLock?.();
        }
      } else if (typeof res.arrayBuffer === 'function') {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 0 && buf[0] === 0x7b) {
          applySummaryFrame(merged, { flags: 0, data: JSON.parse(buf.toString('utf8')) });
        } else {
          for (const f of parseConnectFrames(buf).frames) applySummaryFrame(merged, f);
        }
      } else if (typeof res.text === 'function') {
        const txt = await res.text();
        if (txt?.trim()) {
          const raw = Buffer.from(txt, 'utf8');
          if (raw[0] === 0x7b) {
            applySummaryFrame(merged, { flags: 0, data: JSON.parse(txt) });
          } else {
            for (const f of parseConnectFrames(raw).frames) applySummaryFrame(merged, f);
          }
        }
      }
    } catch {
      // Fall back cleanly to resident GetAllCascadeTrajectories if streaming is unsupported or aborted
    } finally {
      clearTimeout(timer);
    }
    return merged;
  })().then((result) => {
    if (subscribedSummaryCache.get(lsAddress) === entry) {
      entry.pending = false;
      entry.expiresAt = (options.nowMs ?? Date.now()) + CONVERSATION_RPC_TTL_MS;
    }
    return result;
  });

  subscribedSummaryCache.set(lsAddress, entry);
  return entry.promise;
}

export function mergeTrajectorySummaries(residentRes = {}, subscribedMap = {}) {
  const residentMap = residentRes?.trajectorySummaries || {};
  const ids = new Set([...Object.keys(subscribedMap || {}), ...Object.keys(residentMap)]);
  const merged = {};
  for (const id of ids) {
    const sub = subscribedMap?.[id];
    const res = residentMap[id];
    if (sub && res) {
      merged[id] = {
        ...sub,
        ...res,
        inRam: true,
        annotations: { ...sub.annotations, ...res.annotations },
        trajectoryMetadata: { ...sub.trajectoryMetadata, ...res.trajectoryMetadata },
      };
    } else if (res) {
      merged[id] = { ...res, inRam: true };
    } else {
      merged[id] = { ...sub, inRam: false };
    }
  }
  return { ...residentRes, trajectorySummaries: merged };
}

const SAFE_SWARM_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_BOARD_READ_BYTES = 262_144;
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const MAX_TRANSCRIPT_CACHE = 256;
const ROSTER_SCAN_TTL_MS = 3_000;
const swarmDirScanCache = new Map(); // appDataDir -> { builtAt, coordIds }
const swarmMembersCache = new Map(); // membersPath -> { key, doc, entries, memberIds }
const transcriptTelemetryCache = new Map(); // transcriptPath -> { key, data }

const BACKGROUND_TASK_RE = /background task with task id: (\S+)/;
const TASKS_STOPPED_RE = /^\[Notice\] All your (?:subagents and )?background tasks have been stopped/;
const SYSTEM_MSG_TAG = '\n<SYSTEM_MESSAGE>\n';
const MESSAGE_ENVELOPE_RE = /^\[Message\] (?:timestamp=\S+ )?sender=(\S+) (?:priority=\S+ )?content=([\s\S]*)$/;
const UNDELIVERED_MSG_MAX_BYTES = 512 * 1024;
const undeliveredMsgCache = new Map(); // msgPath -> { key, all, taskId }

function unquoteTranscriptArg(v) {
  if (typeof v !== 'string') return v == null ? '' : String(v);
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function stopFromSwarmMessage(sender, content) {
  return {
    all: sender === 'system' && TASKS_STOPPED_RE.test(content),
    taskId: sender && content.startsWith(`Task id "${sender}" `) ? sender : '',
  };
}

function stopFromTranscriptSystemStep(stepContent) {
  let body = String(stepContent || '');
  if (body.startsWith('The following is a <SYSTEM_MESSAGE>')) {
    const tag = body.indexOf(SYSTEM_MSG_TAG);
    if (tag >= 0) body = body.slice(tag + SYSTEM_MSG_TAG.length);
  }
  const m = MESSAGE_ENVELOPE_RE.exec(body);
  return m ? stopFromSwarmMessage(m[1], m[2]) : null;
}

function extractBackgroundCommands(lines) {
  if (!lines.some((line) => BACKGROUND_TASK_RE.test(line))) return [];
  const running = new Map();
  let calls = [];
  let plannerIndex = NaN;
  let results = 0;
  for (const line of lines) {
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (!step || typeof step !== 'object') continue;
    const content = typeof step.content === 'string' ? step.content : '';
    if (step.type === 'PLANNER_RESPONSE') {
      calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      plannerIndex = step.step_index;
      results = 0;
    } else if (step.type === 'GENERIC') {
      const byIndex = Number.isInteger(step.step_index) && Number.isInteger(plannerIndex);
      const call = calls[byIndex ? step.step_index - plannerIndex - 1 : results];
      results++;
      if (
        call?.name === 'manage_task' &&
        step.status === 'DONE' &&
        unquoteTranscriptArg(call.args?.Action) === 'kill'
      ) {
        const killed = unquoteTranscriptArg(call.args?.TaskId);
        for (const id of running.keys()) {
          if (id === killed || id.endsWith(`/${killed}`)) running.delete(id);
        }
      }
      const id = step.status === 'RUNNING' ? BACKGROUND_TASK_RE.exec(content)?.[1] : '';
      if (id && call?.name === 'run_command' && unquoteTranscriptArg(call.args?.IsDaemon) !== 'true') {
        running.set(id, unquoteTranscriptArg(call.args?.toolSummary || call.args?.CommandLine || 'run_command'));
      }
    } else if (step.type === 'SYSTEM_MESSAGE') {
      const stop = stopFromTranscriptSystemStep(content);
      if (stop?.all) running.clear();
      if (stop?.taskId) running.delete(stop.taskId);
    }
  }
  return [...running.entries()];
}

function readUndeliveredStopNotice(msgPath) {
  let st;
  try {
    st = statSync(msgPath);
  } catch {
    undeliveredMsgCache.delete(msgPath);
    return null;
  }
  if (!st.isFile() || st.size <= 0 || st.size > UNDELIVERED_MSG_MAX_BYTES) {
    undeliveredMsgCache.delete(msgPath);
    return null;
  }
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = undeliveredMsgCache.get(msgPath);
  if (hit && hit.key === key) return hit;
  try {
    const msg = JSON.parse(readFileSync(msgPath, 'utf8'));
    if (!msg || typeof msg !== 'object') return null;
    const entry = {
      key,
      ...stopFromSwarmMessage(
        typeof msg.sender === 'string' ? msg.sender : '',
        typeof msg.content === 'string' ? msg.content : ''
      ),
    };
    undeliveredMsgCache.set(msgPath, entry);
    while (undeliveredMsgCache.size > 512) {
      undeliveredMsgCache.delete(undeliveredMsgCache.keys().next().value);
    }
    return entry;
  } catch {
    undeliveredMsgCache.delete(msgPath);
    return null;
  }
}

function resolveActiveBackgroundCommands(appDataDir, convId, commands) {
  if (!commands.length) return commands;
  const messagesDir = join(appDataDir, 'brain', convId, '.system_generated', 'messages');
  const undeliveredDir = join(messagesDir, 'undelivered');
  let ids;
  try {
    ids = readdirSync(undeliveredDir);
  } catch {
    return commands;
  }
  if (!ids.length) return commands;
  const active = new Set(commands.map(([taskId]) => taskId));
  for (const rawName of ids) {
    if (!rawName || rawName.startsWith('.') || rawName.includes('/') || rawName.includes('\\')) continue;
    const jsonName = rawName.endsWith('.json') ? rawName : `${rawName}.json`;
    const candidatePath = existsSync(join(messagesDir, jsonName))
      ? join(messagesDir, jsonName)
      : join(undeliveredDir, jsonName);
    const stop = readUndeliveredStopNotice(candidatePath);
    if (!stop) continue;
    if (stop.all) return [];
    if (stop.taskId && active.delete(stop.taskId) && !active.size) return [];
  }
  return active.size === commands.length ? commands : commands.filter(([taskId]) => active.has(taskId));
}

function turnEndedInTranscript(lines) {
  const results = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      return false;
    }
    if (!step || typeof step !== 'object') return false;
    if (step.type === 'GENERIC') {
      results.unshift(step);
      continue;
    }
    if (step.type !== 'PLANNER_RESPONSE') return false;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.length === 0) return results.length === 0;
    const wait = calls.findIndex((c) => c?.name === 'swarm_wait');
    return wait >= 0 && results.length >= calls.length && results[wait]?.status === 'DONE';
  }
  return false;
}

export function readTranscriptTelemetry(appDataDir, convId) {
  if (!appDataDir || !convId || !SAFE_SWARM_ID_RE.test(convId)) return null;
  const transcriptPath = join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  let fd;
  let baseData = null;
  try {
    fd = openSync(transcriptPath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_TRANSCRIPT_BYTES) return null;
    const key = `${st.mtimeMs}:${st.size}`;
    const hit = transcriptTelemetryCache.get(transcriptPath);
    if (hit && hit.key === key) {
      transcriptTelemetryCache.delete(transcriptPath);
      transcriptTelemetryCache.set(transcriptPath, hit);
      baseData = hit.data;
    } else {
      const raw = readFileSync(fd, 'utf8');
      const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
      let contextTokens = 0;
      let totalOutputTokens = 0;
      let cumulativeTokens = 0;
      const invocations = [];
      const boundarySteps = [];
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        let step;
        try {
          step = JSON.parse(lines[lineIdx]);
        } catch {
          continue;
        }
        const stepIdx = typeof step?.step_index === 'number' ? step.step_index : lineIdx;
        if (step?.type === 'USER_INPUT') {
          boundarySteps.push({ stepIdx, type: 'USER_INPUT', content: '' });
          continue;
        }
        if (step?.type === 'SYSTEM_MESSAGE') {
          boundarySteps.push({ stepIdx, type: 'SYSTEM_MESSAGE', content: String(step.content || '') });
          continue;
        }
        if (step?.type !== 'PLANNER_RESPONSE') continue;
        const inTok = Math.max(0, Number(step.input_tokens) || 0);
        const cacheTok = Math.max(0, Number(step.cache_read_tokens) || 0);
        const outTok = Math.max(0, Number(step.output_tokens) || 0);
        if (inTok + cacheTok > 0) contextTokens = inTok + cacheTok;
        totalOutputTokens += outTok;
        cumulativeTokens += inTok + cacheTok + outTok;
        if (inTok + cacheTok + outTok > 0) {
          invocations.push({
            stepIdx,
            createdAt: typeof step.created_at === 'string' ? step.created_at : '',
            model: typeof step.model === 'string' ? step.model : '',
            inTok,
            cacheTok,
            outTok,
          });
        }
      }
      const ended = lines.length > 0 ? turnEndedInTranscript(lines) : null;
      const bgCommands = ended === true ? extractBackgroundCommands(lines) : [];
      baseData = {
        idle: ended,
        bgCommands,
        stepCount: lines.length,
        contextTokens,
        totalOutputTokens,
        cumulativeTokens,
        invocations,
        boundarySteps,
      };
      transcriptTelemetryCache.delete(transcriptPath);
      transcriptTelemetryCache.set(transcriptPath, { key, data: baseData });
      while (transcriptTelemetryCache.size > MAX_TRANSCRIPT_CACHE) {
        transcriptTelemetryCache.delete(transcriptTelemetryCache.keys().next().value);
      }
    }
  } catch {
    transcriptTelemetryCache.delete(transcriptPath);
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
  if (!baseData) return null;
  if (baseData.bgCommands?.length) {
    const activeBg = resolveActiveBackgroundCommands(appDataDir, convId, baseData.bgCommands);
    if (activeBg.length > 0) {
      return {
        ...baseData,
        idle: false,
        background: true,
        activeBackgroundCommands: activeBg.map(([taskId, label]) => ({ taskId, label })),
      };
    }
  }
  return baseData;
}

function readCachedSwarmMembers(membersPath) {
  let st;
  try {
    st = statSync(membersPath);
  } catch {
    swarmMembersCache.delete(membersPath);
    return null;
  }
  if (!st.isFile() || st.size <= 0) return null;
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = swarmMembersCache.get(membersPath);
  if (hit && hit.key === key) return hit;
  const doc = readJsonFile(membersPath);
  const rawMembers = doc?.members;
  if (!rawMembers || typeof rawMembers !== 'object') return null;
  const entries = Array.isArray(rawMembers)
    ? rawMembers.map((m) => [m?.name || '', m])
    : Object.entries(rawMembers);
  if (entries.length === 0) return null;
  const memberIds = new Set();
  for (const [, m] of entries) {
    const cid = String(m?.conversation_id || '').trim();
    if (cid) memberIds.add(cid);
  }
  const entry = { key, doc, entries, memberIds };
  swarmMembersCache.set(membersPath, entry);
  return entry;
}

function listDiskSwarmCoordinatorIds(appDataDir, nowMs = Date.now()) {
  const cached = swarmDirScanCache.get(appDataDir);
  if (cached && nowMs - cached.builtAt < ROSTER_SCAN_TTL_MS) return cached.coordIds;
  const brainDir = join(appDataDir, 'brain');
  const coordIds = [];
  if (existsSync(brainDir)) {
    try {
      for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !SAFE_SWARM_ID_RE.test(entry.name)) continue;
        if (existsSync(join(brainDir, entry.name, '.system_generated', 'swarm', 'members.json'))) {
          coordIds.push(entry.name);
        }
      }
    } catch {
      // Ignore unreadable brain directory
    }
  }
  swarmDirScanCache.set(appDataDir, { builtAt: nowMs, coordIds });
  return coordIds;
}

function normalizeSwarmTime(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) return `${s.replace(' ', 'T')}Z`;
  return s;
}

const SWARM_DONE_POST_RE = /^(?:@[A-Za-z0-9_-]+[\s,:–—-]*)*(?:\*\*|\*|`|_)?\[done\]/i;

function isSwarmDonePost(text) {
  return SWARM_DONE_POST_RE.test(String(text || '').trim());
}

function readSwarmBoardIndex(boardPath) {
  const briefs = new Map();
  const postCounts = new Map();
  const lastTimes = new Map();
  const lastPosts = new Map();
  let swarmFinished = false;
  if (!existsSync(boardPath)) return { briefs, postCounts, lastTimes, lastPosts, swarmFinished };
  let fd;
  try {
    fd = openSync(boardPath, 'r');
    const buf = Buffer.allocUnsafe(MAX_BOARD_READ_BYTES);
    const bytesRead = readSync(fd, buf, 0, MAX_BOARD_READ_BYTES, 0);
    const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const agent = String(msg?.agent || '').replace(/^@/, '').trim();
      const ts = normalizeSwarmTime(msg?.time);
      const text = String(msg?.text || '').trim();
      if (agent) {
        postCounts.set(agent, (postCounts.get(agent) || 0) + 1);
        if (ts) lastTimes.set(agent, ts);
        lastPosts.set(agent, { text, time: ts });
        if (agent === 'coordinator' && isSwarmDonePost(text)) {
          swarmFinished = true;
        }
      }
      const mention = text.match(/^@([a-zA-Z0-9_-]+)\s+([\s\S]+)$/);
      if (mention && (msg?.kind === 'brief' || agent === 'coordinator' || !briefs.has(mention[1]))) {
        const target = mention[1];
        if (!briefs.has(target)) {
          briefs.set(target, { text: mention[2].trim(), time: ts });
        }
      }
    }
  } catch {
    // Ignore unreadable or concurrently truncated board.jsonl
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
  return { briefs, postCounts, lastTimes, lastPosts, swarmFinished };
}

export function hydrateSwarmSummaries(trajectoriesRes, options = {}) {
  const summaries = trajectoriesRes?.trajectorySummaries || {};
  const ids = Object.keys(summaries);
  const appDataDir =
    options?.appDataDir !== undefined
      ? options.appDataDir
      : resolveAppDataDir(options?.env || process.env, options);
  if (!appDataDir) return trajectoriesRes;

  const coordIds = new Set();
  const coveredMembers = new Set();
  const rosterByCoord = new Map();

  const tryRegisterCoord = (coordId) => {
    if (!SAFE_SWARM_ID_RE.test(coordId) || rosterByCoord.has(coordId)) return false;
    const swarmDir = join(appDataDir, 'brain', coordId, '.system_generated', 'swarm');
    const parsed = readCachedSwarmMembers(join(swarmDir, 'members.json'));
    if (!parsed) return false;
    coordIds.add(coordId);
    coveredMembers.add(coordId);
    for (const cid of parsed.memberIds) coveredMembers.add(cid);
    rosterByCoord.set(coordId, { swarmDir, membersDoc: parsed.doc, entries: parsed.entries });
    return true;
  };

  for (const id of ids) {
    tryRegisterCoord(id);
  }

  // Reverse lookup: only check explicit frame/request target IDs (or bare summaries when no target id is given)
  const explicitTargets = [options.cascadeId, options.hostCascadeId]
    .map((x) => String(x || '').trim())
    .filter((x) => x && x !== '_new' && SAFE_SWARM_ID_RE.test(x));
  const rawCandidates = explicitTargets.length > 0 ? explicitTargets : ids;
  const candidateTargets = new Set(rawCandidates.filter((x) => SAFE_SWARM_ID_RE.test(x) && !coveredMembers.has(x)));
  if (candidateTargets.size > 0) {
    for (const diskCoordId of listDiskSwarmCoordinatorIds(appDataDir, options.nowMs ?? Date.now())) {
      if (rosterByCoord.has(diskCoordId)) continue;
      const swarmDir = join(appDataDir, 'brain', diskCoordId, '.system_generated', 'swarm');
      const parsed = readCachedSwarmMembers(join(swarmDir, 'members.json'));
      if (!parsed) continue;
      let matchesTarget = false;
      for (const cid of parsed.memberIds) {
        if (candidateTargets.has(cid)) {
          matchesTarget = true;
          break;
        }
      }
      if (!matchesTarget) continue;
      coordIds.add(diskCoordId);
      coveredMembers.add(diskCoordId);
      for (const cid of parsed.memberIds) {
        coveredMembers.add(cid);
        candidateTargets.delete(cid);
      }
      rosterByCoord.set(diskCoordId, { swarmDir, membersDoc: parsed.doc, entries: parsed.entries });
      if (candidateTargets.size === 0) break;
    }
  }

  let nextSummaries = null;
  for (const coordId of coordIds) {
    const { swarmDir, membersDoc, entries } = rosterByCoord.get(coordId);
    const swarmDoc = readJsonFile(join(swarmDir, 'swarm.json'));
    const swarmCreated = normalizeSwarmTime(swarmDoc?.created_at);
    const swarmTitle = typeof membersDoc?.title === 'string' ? membersDoc.title.trim() : '';

    if (!(nextSummaries || summaries)[coordId]) {
      if (!nextSummaries) nextSummaries = { ...summaries };
      nextSummaries[coordId] = {
        inRam: false,
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 0,
        createdTime: swarmCreated || '',
        lastModifiedTime: swarmCreated || '',
        annotations: {
          ...(swarmTitle ? { title: swarmTitle } : {}),
        },
        trajectoryMetadata: {
          rootConversationId: coordId,
        },
      };
    }

    const { briefs, postCounts, lastTimes, lastPosts, swarmFinished } = readSwarmBoardIndex(
      join(swarmDir, 'board.jsonl')
    );
    const planDoc = readJsonFile(join(swarmDir, 'plan.json'));
    const planTasks = planDoc?.tasks && typeof planDoc.tasks === 'object' ? planDoc.tasks : {};
    const workerThreadTitle = new Map();
    if (Array.isArray(planDoc?.threads)) {
      for (const th of planDoc.threads) {
        const thTitle = typeof th?.title === 'string' ? th.title.trim() : '';
        if (!thTitle || !Array.isArray(th.workers)) continue;
        for (const w of th.workers) {
          const wn = String(w || '').replace(/^@/, '').trim();
          if (wn && !workerThreadTitle.has(wn)) workerThreadTitle.set(wn, thTitle);
        }
      }
    }

    const workerIdByName = new Map();
    for (const [key, m] of entries) {
      const name = String(m?.name || key || '').replace(/^@/, '').trim();
      if (!name || m?.role === 'coordinator' || name === 'coordinator' || m?.conversation_id === coordId) continue;
      workerIdByName.set(name, String(m?.conversation_id || `swarm:${coordId}:${name}`).trim());
    }

    for (const [key, m] of entries) {
      const name = String(m?.name || key || '').replace(/^@/, '').trim();
      if (!name || !workerIdByName.has(name)) continue;
      const workerId = workerIdByName.get(name);
      const existing = (nextSummaries || summaries)[workerId] || {};
      const tr = readTranscriptTelemetry(appDataDir, workerId);
      const phase = String(m?.phase || '').toUpperCase();
      const desired = String(m?.desired_state || '').toUpperCase();
      const wake = String(m?.wake_mode || '').toLowerCase();
      const lastPost = lastPosts.get(name) || null;
      const isActivelyWorking =
        existing.status === 'CASCADE_RUN_STATUS_RUNNING'
          ? true
          : typeof tr?.idle === 'boolean'
          ? !tr.idle
          : wake === 'working' || (phase === 'RUNNING' && !wake);

      let swarmStatusBadge = 'Done';
      let fallbackStatus = 'CASCADE_RUN_STATUS_IDLE';
      if (m?.killed || phase.includes('KILL') || desired.includes('KILL') || phase === 'STOPPED') {
        swarmStatusBadge = 'Stopped';
        fallbackStatus = 'CASCADE_RUN_STATUS_CANCELED';
      } else if (phase.includes('ERR') || phase.includes('FAIL')) {
        swarmStatusBadge = 'Error';
        fallbackStatus = 'CASCADE_RUN_STATUS_ERROR';
      } else if (isActivelyWorking) {
        swarmStatusBadge = 'Running';
        fallbackStatus = 'CASCADE_RUN_STATUS_RUNNING';
      } else if (phase === 'RUNNING') {
        swarmStatusBadge = lastPost
          ? (swarmFinished || isSwarmDonePost(lastPost.text) ? 'Done' : 'In Review')
          : 'Waiting';
      } else if (lastPost && !swarmFinished && !isSwarmDonePost(lastPost.text)) {
        swarmStatusBadge = 'In Review';
      }

      const parentName = String(m?.added_by || m?.parent || '').replace(/^@/, '').trim();
      const helperParentId = parentName && workerIdByName.get(parentName);
      const parentConversationId = helperParentId || coordId;
      const nestingDepth = helperParentId ? 2 : 1;
      const briefInfo = briefs.get(name);
      const boardPosts = postCounts.get(name) || 0;
      const planTaskTitle = typeof planTasks[name] === 'string' ? planTasks[name].trim().slice(0, 120) : '';
      const threadTitle = workerThreadTitle.get(name) || '';
      const defaultTitle = planTaskTitle ? `@${name} — ${planTaskTitle}` : `@${name}`;

      const hasExisting = Boolean((nextSummaries || summaries)[workerId]);
      if (!nextSummaries) nextSummaries = { ...summaries };
      nextSummaries[workerId] = {
        ...existing,
        inRam: hasExisting ? existing.inRam !== false : false,
        status: swarmStatusBadge === 'Running' ? 'CASCADE_RUN_STATUS_RUNNING' : (existing.status || fallbackStatus),
        stepCount: Number(existing.stepCount || tr?.stepCount || boardPosts || 0),
        createdTime: existing.createdTime || briefInfo?.time || swarmCreated || '',
        lastModifiedTime: existing.lastModifiedTime || lastTimes.get(name) || briefInfo?.time || swarmCreated || '',
        annotations: {
          ...existing.annotations,
          title: existing.annotations?.title || defaultTitle,
        },
        trajectoryMetadata: {
          ...existing.trajectoryMetadata,
          parentConversationId,
          rootConversationId: coordId,
          nestingDepth,
          swarmStatusBadge,
          ...(threadTitle ? { swarmThreadTitle: threadTitle } : {}),
          ...(tr
            ? {
                transcriptUsage: {
                  contextTokens: tr.contextTokens,
                  totalOutputTokens: tr.totalOutputTokens,
                  cumulativeTokens: tr.cumulativeTokens,
                },
              }
            : {}),
          initialPrompt: existing.trajectoryMetadata?.initialPrompt || briefInfo?.text || '',
          subagentSpec: {
            ...existing.trajectoryMetadata?.subagentSpec,
            typeName: 'swarm',
            role: `@${name}`,
            modelOption: String(m?.model || existing.trajectoryMetadata?.subagentSpec?.modelOption || ''),
          },
        },
      };
    }
  }

  // Attach mtime-cached transcriptUsage to regular subagent summaries too when present on disk
  const finalMap = nextSummaries || summaries;
  for (const [id, s] of Object.entries(finalMap)) {
    const tm = s?.trajectoryMetadata;
    if (!tm || tm.transcriptUsage) continue;
    const isSub =
      (tm.parentConversationId && tm.parentConversationId !== id) ||
      (tm.rootConversationId && tm.rootConversationId !== id) ||
      Number(tm.nestingDepth) > 0 ||
      Boolean(tm.subagentSpec);
    if (!isSub) continue;
    const tr = readTranscriptTelemetry(appDataDir, id);
    if (!tr || (tr.contextTokens <= 0 && tr.cumulativeTokens <= 0)) continue;
    if (!nextSummaries) nextSummaries = { ...summaries };
    nextSummaries[id] = {
      ...s,
      trajectoryMetadata: {
        ...tm,
        transcriptUsage: {
          contextTokens: tr.contextTokens,
          totalOutputTokens: tr.totalOutputTokens,
          cumulativeTokens: tr.cumulativeTokens,
        },
      },
    };
  }

  return nextSummaries ? { ...trajectoriesRes, trajectorySummaries: nextSummaries } : trajectoriesRes;
}

export async function fetchMergedCascadeTrajectories(options = {}) {
  const [residentRes, subscribedMap] = await Promise.all([
    callLsRpcCached('GetAllCascadeTrajectories', {}, options),
    fetchSubscribedSummaries(options),
  ]);
  const merged = mergeTrajectorySummaries(residentRes, subscribedMap);
  const sideQuestionIds = collectSideQuestionIds(merged.trajectorySummaries);
  if (sideQuestionIds.size > 0) {
    const filtered = {};
    for (const [id, s] of Object.entries(merged.trajectorySummaries)) {
      if (!sideQuestionIds.has(id)) filtered[id] = s;
    }
    return { ...merged, trajectorySummaries: filtered };
  }
  return merged;
}

function backfillUnloadedSubagentSummaries(trajectoriesRes, parentCascadeId, rootCascadeId, steps = []) {
  if (!parentCascadeId || !Array.isArray(steps) || steps.length === 0) return trajectoriesRes;
  const summaries = trajectoriesRes?.trajectorySummaries || {};
  let added = null;
  for (let idx = 0; idx < steps.length; idx++) {
    const st = steps[idx];
    if (st?.type !== 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT') continue;
    const rawSpecs = Array.isArray(st.invokeSubagent?.subagents)
      ? st.invokeSubagent.subagents
      : st.invokeSubagent?.subagent
      ? [st.invokeSubagent.subagent]
      : [];
    const rawResults = Array.isArray(st.invokeSubagent?.results)
      ? st.invokeSubagent.results
      : st.invokeSubagent?.result
      ? [st.invokeSubagent.result]
      : [];
    const entries = extractInvokeSubagentEntries(st, idx);
    for (let i = 0; i < entries.length; i++) {
      const childId = entries[i]?.conversationId;
      if (!childId || summaries[childId] || added?.[childId]) continue;
      if (!added) added = { ...summaries };
      const spec = rawSpecs[i] || rawResults[i]?.spec || rawSpecs[0] || {};
      added[childId] = {
        inRam: false,
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 0,
        createdTime: st.metadata?.createdAt || '',
        lastModifiedTime: st.metadata?.completedAt || st.metadata?.createdAt || '',
        trajectoryMetadata: {
          parentConversationId: parentCascadeId,
          rootConversationId: rootCascadeId || parentCascadeId,
          nestingDepth: parentCascadeId === (rootCascadeId || parentCascadeId) ? 1 : 2,
          subagentSpec: {
            ...spec,
            typeName: entries[i].typeName || spec.typeName || 'subagent',
            role: entries[i].role || spec.role || '',
          },
        },
      };
    }
  }
  return added ? { ...trajectoriesRes, trajectorySummaries: added } : trajectoriesRes;
}

const HOST_CHART_PALETTES = Object.freeze({
  dark: Object.freeze({
    '--chart-1': '#60a5fa',
    '--chart-2': '#fbbf24',
    '--chart-3': '#34d399',
    '--chart-4': '#c084fc',
    '--chart-5': '#fb7185',
    '--chart-6': '#38bdf8',
  }),
  light: Object.freeze({
    '--chart-1': '#1d4ed8',
    '--chart-2': '#b45309',
    '--chart-3': '#15803d',
    '--chart-4': '#7e22ce',
    '--chart-5': '#be123c',
    '--chart-6': '#0369a1',
  }),
});

export function readHostFontSize(storagePath) {
  const candidates = storagePath
    ? [storagePath]
    : [APP_STORAGE_PATH, join(dirname(APP_STORAGE_PATH), 'User', 'globalStorage', 'storage.json')];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const data = readJsonFile(candidate);
    const raw = data?.['jetski.fontSize'];
    const num = typeof raw === 'number' ? raw : Number(raw);
    if (Number.isFinite(num) && num >= 8 && num <= 36) return num;
  }
  return 14;
}

export function resolveTelemetryTheme(userConfig, options = {}) {
  const theme = resolveHostTheme(userConfig, options.storagePath);
  const mode = theme?.mode === 'light' || theme?.themeType === 'light' ? 'light' : 'dark';
  const palette = HOST_CHART_PALETTES[mode];
  const fontSize = readHostFontSize(options.storagePath);
  const scale = fontSize !== 14 ? String(Number((fontSize / 14).toFixed(4))) : '1';
  const extraVars = {
    ...palette,
    ...(theme?.cssVariables || {}),
    '--app-font-scale': scale,
    '--font-size': `${fontSize}px`,
  };
  return {
    ...theme,
    cssVariables: extraVars,
    vars: {
      ...palette,
      ...(theme?.vars || {}),
      '--app-font-scale': scale,
      '--font-size': `${fontSize}px`,
    },
  };
}

export async function fetchFullTelemetry(options = {}) {
  const requestedCascadeId = options.cascadeId || '';
  const hostCascadeId = options.hostCascadeId || '';
  const workspaceUris = Array.isArray(options.workspaceUris) ? options.workspaceUris : [];
  const lsAddr = getLsConfig(options).lsAddress;
  const nowMs = options.nowMs ?? Date.now();
  const [
    rawTrajectoriesRes,
    subscribedSummaries,
    availModelsRes,
    modelConfigRes,
    mcpStatesRes,
    custStatesRes,
    quotaRes,
    userStatusRes,
  ] = await Promise.all([
    callLsRpcCached('GetAllCascadeTrajectories', {}, options),
    fetchSubscribedSummaries(options),
    callLsRpcCached('GetAvailableModels', {}, options).catch(() => ({})),
    callLsRpcCached('GetCascadeModelConfigData', {}, options).catch(() => ({})),
    callLsRpcCached('GetMcpServerStates', {}, options).catch(() => ({})),
    callLsRpcCached('GetCustomizationStates', {}, options).catch(() => ({})),
    callLsRpcCached('RetrieveUserQuotaSummary', {}, options).catch(() => ({})),
    callLsRpcCached('GetUserStatus', {}, options).catch(() => ({})),
  ]);
  const resolvedAppDataDir =
    options?.appDataDir !== undefined
      ? options.appDataDir
      : resolveAppDataDir(options?.env || process.env, options);
  const effectiveOptions =
    options?.appDataDir !== undefined ? options : { ...options, appDataDir: resolvedAppDataDir };
  let trajectoriesRes = hydrateSwarmSummaries(
    mergeTrajectorySummaries(rawTrajectoriesRes, subscribedSummaries),
    effectiveOptions
  );

  let rawModelConfig = modelConfigRes?.clientModelConfigs?.length
    ? modelConfigRes
    : userStatusRes?.userStatus?.cascadeModelConfigData || modelConfigRes;
  let modelCatalog = syncModelCatalog(availModelsRes, rawModelConfig, {
    ...options,
    lsAddress: lsAddr,
    nowMs,
  });
  let effectiveModelConfig = attachModelCatalog(rawModelConfig, modelCatalog);

  const sessionState = selectActiveTrajectory(trajectoriesRes, {
    requestedCascadeId,
    hostCascadeId,
    workspaceUris,
    modelConfigData: effectiveModelConfig,
    nowMs,
  });
  const cascadeId = sessionState.activeSession?.cascadeId || '';
  const rootId = sessionState.activeSession?.rootConversationId || '';
  const parentId = sessionState.activeSession?.parentConversationId || '';

  // Touch cached ancestor details before fetchConversationDetail runs idle/LRU eviction
  if (sessionState.activeSession?.isSubagent) {
    if (rootId) touchConversationDetail(`${lsAddr}|${rootId}`, nowMs);
    if (parentId && parentId !== rootId) touchConversationDetail(`${lsAddr}|${parentId}`, nowMs);
  }

  let generatorMetadataList = [];
  let steps = [];
  if (cascadeId) {
    ({ generatorMetadataList, steps } = await fetchConversationDetail(
      cascadeId,
      trajectoriesRes?.trajectorySummaries?.[cascadeId],
      effectiveOptions,
      nowMs
    ));
  }

  let subagents = sessionState.subagents;
  if (steps.length > 0 && cascadeId) {
    const hydratedTrajs = backfillUnloadedSubagentSummaries(
      trajectoriesRes,
      cascadeId,
      rootId || cascadeId,
      steps
    );
    if (hydratedTrajs !== trajectoriesRes) {
      trajectoriesRes = hydratedTrajs;
      subagents = collectSubagentTree(
        trajectoriesRes,
        rootId || cascadeId,
        cascadeId,
        effectiveModelConfig,
        nowMs
      );
    }
  }
  if (subagents?.totalCount > 0) {
    // If inspecting a subagent and the root/parent detail is already in the bounded memory cache,
    // enrich L1/L2 subagents from that cached ancestor without issuing any extra RPCs
    if (sessionState.activeSession?.isSubagent) {
      const cachedRoot = rootId ? conversationDetails.get(`${lsAddr}|${rootId}`)?.data : null;
      if (cachedRoot) {
        subagents = enrichSubagentsFromParentSteps(
          subagents,
          cachedRoot.steps,
          findLatestBreakdownGroups(cachedRoot.generatorMetadataList),
          rootId
        );
      }
      if (parentId && parentId !== rootId) {
        const cachedParent = conversationDetails.get(`${lsAddr}|${parentId}`)?.data;
        if (cachedParent) {
          subagents = enrichSubagentsFromParentSteps(
            subagents,
            cachedParent.steps,
            findLatestBreakdownGroups(cachedParent.generatorMetadataList),
            parentId
          );
        }
      }
    }
    if (steps.length > 0) {
      subagents = enrichSubagentsFromParentSteps(
        subagents,
        steps,
        findLatestBreakdownGroups(generatorMetadataList),
        cascadeId
      );
    }
  }

  const userConfig = readJsonFile(options.configPath || DEFAULT_CONFIG_PATH);
  const activeSummary = cascadeId ? trajectoriesRes?.trajectorySummaries?.[cascadeId] : null;

  // Reactive mid-session rollout detection: if a turn/summary references a non-custom model missing from a cached catalog, refresh immediately
  const referencedKeys = collectReferencedModelKeys(steps, generatorMetadataList, activeSummary, subagents);
  const refreshed = await maybeRefreshCatalogOnMiss({
    lsAddress: lsAddr,
    catalog: modelCatalog,
    referencedKeys,
    nowMs,
    refreshFn: async () => {
      invalidateModelCatalogRpcs();
      const [freshAvail, freshCfg] = await Promise.all([
        callLsRpcCached('GetAvailableModels', {}, options).catch(() => ({})),
        callLsRpcCached('GetCascadeModelConfigData', {}, options).catch(() => ({})),
      ]);
      const nextCfg = freshCfg?.clientModelConfigs?.length ? freshCfg : rawModelConfig;
      const nextCat = syncModelCatalog(freshAvail, nextCfg, { ...options, lsAddress: lsAddr, nowMs });
      return { nextCfg, nextCat };
    },
  });
  if (refreshed) {
    rawModelConfig = refreshed.nextCfg;
    modelCatalog = refreshed.nextCat;
    effectiveModelConfig = attachModelCatalog(rawModelConfig, modelCatalog);
    if (subagents?.totalCount > 0) {
      subagents = collectSubagentTree(
        trajectoriesRes,
        rootId || cascadeId,
        cascadeId,
        effectiveModelConfig,
        nowMs
      );
      if (steps.length > 0) {
        subagents = enrichSubagentsFromParentSteps(
          subagents,
          steps,
          findLatestBreakdownGroups(generatorMetadataList),
          cascadeId
        );
      }
    }
  }

  const modelMeta = resolveModelMetadata(effectiveModelConfig, generatorMetadataList, steps, activeSummary);
  const context = computeContextTelemetry(generatorMetadataList, mcpStatesRes, modelMeta, effectiveOptions);

  let effectiveQuotaRes = quotaRes;
  let effectiveUserStatusRes = userStatusRes;
  if (cascadeId) {
    const runKey = `${lsAddr}|${cascadeId}`;
    const prevRun = lastSessionRunState.get(runKey);
    const isRunningNow = Boolean(sessionState.isExecuting);
    const prevIdleGenCount = prevRun?.idleGenCount ?? 0;
    const settledNow = Boolean(
      !sessionState.activeSession?.isSubagent &&
      prevRun?.wasExecuting &&
      !isRunningNow &&
      generatorMetadataList.length > prevIdleGenCount
    );
    lastSessionRunState.set(runKey, {
      wasExecuting: isRunningNow,
      idleGenCount: isRunningNow ? prevIdleGenCount : generatorMetadataList.length,
    });
    if ((settledNow || options.forceQuotaRefresh) && nowMs - getLastLiveQuotaFetchAt(lsAddr) >= 4_000) {
      invalidateQuotaRpcs();
      [effectiveQuotaRes, effectiveUserStatusRes] = await Promise.all([
        callLsRpcCached('RetrieveUserQuotaSummary', {}, { ...options, nowMs }).catch(() => quotaRes),
        callLsRpcCached('GetUserStatus', {}, { ...options, nowMs }).catch(() => userStatusRes),
      ]);
    }
  }

  const planUsage = extractPlanUsage(effectiveQuotaRes, modelMeta, effectiveUserStatusRes, Date.now(), generatorMetadataList, {
    ...options,
    userConfig,
  });
  const turnInsights = extractTurnPerformanceAndBudgets(
    generatorMetadataList,
    effectiveUserStatusRes,
    steps,
    effectiveModelConfig,
    subagents
  );
  const mcpCatalog = buildMcpAndCustomizationsCatalog(
    mcpStatesRes,
    custStatesRes,
    modelMeta.tokensPerChar || 0.28,
    effectiveOptions
  );
  const costResult = await computeSessionCostTelemetry({
    cascadeId,
    session: sessionState.activeSession,
    generatorMetadataList,
    steps,
    subagents,
    modelMeta,
    effectiveModelConfig,
    planUsage,
    liveQuotaFetchAtMs: getLastLiveQuotaFetchAt(lsAddr),
    isExecuting: Boolean(sessionState.isExecuting),
    includeSubagentCost: Boolean(options.includeSubagentCost),
    nowMs,
    options: {
      ...effectiveOptions,
      ledgerPath:
        options.ledgerPath !== undefined ? options.ledgerPath : (options.fetchFn && !options.dataDir ? false : undefined),
      ratesPath: options.ratesPath !== undefined ? options.ratesPath : (options.fetchFn ? false : undefined),
    },
  });
  subagents = costResult.subagents;

  if (cascadeId && generatorMetadataList.length > 0) {
    const isActiveTrajectoryExecuting = sessionState.activeSession?.isSubagent
      ? Boolean(
          sessionState.activeSession.status === 'CASCADE_RUN_STATUS_RUNNING' ||
          subagents?.items?.some((x) => x.parentConversationId === cascadeId && x.isRunning)
        )
      : sessionState.isExecuting;
    void reportSettledTurnTelemetry({
      cascadeId,
      generatorMetadataList,
      steps,
      modelConfigData: effectiveModelConfig,
      effortAdvisor: turnInsights.effortAdvisor,
      isExecuting: isActiveTrajectoryExecuting,
      options,
    }).catch(() => {});
  }

  return {
    timestamp: new Date().toISOString(),
    theme: resolveTelemetryTheme(userConfig, options),
    session: sessionState.activeSession,
    newConversation: sessionState.newConversation,
    isExecuting: sessionState.isExecuting,
    sessions: sessionState.sessions,
    subagents,
    model: modelMeta,
    context,
    planUsage,
    cost: costResult.cost,
    turnInsights,
    skillInjectionMetrics: turnInsights?.culprits?.skillInjections || {
      totalInjectedBytes: 0,
      estimatedTokens: 0,
      injections: [],
    },
    mcpCatalog,
  };
}
