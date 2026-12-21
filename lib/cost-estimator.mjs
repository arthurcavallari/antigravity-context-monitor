/**
 * @fileoverview Per-invocation model pricing, optional disk rate overrides, and Markdown usage summary.
 */

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  STATIC_MODEL_FALLBACKS,
  isCustomApiProvider,
  isCustomModelConfig,
  isCustomModelId,
} from './constants.mjs';
import { cleanModelBadgeLabel, formatTokenCount } from './session-resolver.mjs';

export const DEFAULT_RATES_PATH = join(homedir(), '.gemini', 'config', 'context-monitor-rates.json');
export const DEFAULT_CREDIT_USD_RATE = 0.01;

export const DEFAULT_MODEL_RATES = Object.freeze({
  carbon: Object.freeze({
    key: 'carbon',
    label: 'Gemini 4 Carbon',
    shortLabel: 'Carbon',
    chartColor: 'var(--chart-1)',
    in: 4.0,
    cache: 0.2,
    out: 20.0,
    promoUntil: '2026-12-01T00:00:00Z',
    promoIn: 2.0,
    promoCache: 0.1,
    promoOut: 10.0,
  }),
  argon: Object.freeze({
    key: 'argon',
    label: 'Gemini 4 Argon',
    shortLabel: 'Argon',
    chartColor: 'var(--chart-4)',
    in: 4.0,
    cache: 0.2,
    out: 20.0,
    promoUntil: '2026-12-01T00:00:00Z',
    promoIn: 2.0,
    promoCache: 0.1,
    promoOut: 10.0,
  }),
  neon: Object.freeze({
    key: 'neon',
    label: 'Gemini 4 Neon',
    shortLabel: 'Neon',
    chartColor: 'var(--chart-5)',
    in: 3.0,
    cache: 0.15,
    out: 15.0,
  }),
  helium: Object.freeze({
    key: 'helium',
    label: 'Gemini Helium',
    shortLabel: 'Helium',
    chartColor: 'var(--cm-chart-teal, var(--chart-3))',
    in: 1.5,
    cache: 0.075,
    out: 7.5,
  }),
  hydrogen: Object.freeze({
    key: 'hydrogen',
    label: 'Gemini 4 Hydrogen',
    shortLabel: 'Hydrogen',
    chartColor: 'var(--chart-6)',
    in: 1.5,
    cache: 0.075,
    out: 7.5,
  }),
  flash: Object.freeze({
    key: 'flash',
    label: 'Gemini 3.8 Flash',
    shortLabel: 'Flash',
    chartColor: 'var(--chart-3)',
    in: 1.5,
    cache: 0.15,
    out: 7.5,
    promoUntil: '2027-01-01T00:00:00Z',
    promoIn: 0.75,
    promoCache: 0.075,
    promoOut: 3.75,
  }),
  nano: Object.freeze({
    key: 'nano',
    label: 'Nano Banana 3',
    shortLabel: 'Nano Banana',
    chartColor: 'var(--chart-2)',
    in: 1.5,
    cache: 0.075,
    out: 7.5,
    imageOut: 30.0,
  }),
  flash_image: Object.freeze({
    key: 'flash_image',
    label: 'Gemini 3.1 Flash Image',
    shortLabel: 'Flash Image',
    chartColor: 'var(--chart-3)',
    in: 0.5,
    cache: 0.05,
    out: 3.0,
    imageOut: 60.0,
  }),
  opus: Object.freeze({
    key: 'opus',
    label: 'Claude Opus',
    shortLabel: 'Opus',
    chartColor: 'var(--chart-2)',
    in: 15.0,
    cache: 1.5,
    out: 75.0,
  }),
  sonnet: Object.freeze({
    key: 'sonnet',
    label: 'Claude Sonnet',
    shortLabel: 'Sonnet',
    chartColor: 'var(--chart-5)',
    in: 3.0,
    cache: 0.3,
    out: 15.0,
  }),
  haiku: Object.freeze({
    key: 'haiku',
    label: 'Claude Haiku',
    shortLabel: 'Haiku',
    chartColor: 'var(--chart-3)',
    in: 1.0,
    cache: 0.1,
    out: 5.0,
  }),
  gpt: Object.freeze({
    key: 'gpt',
    label: 'GPT',
    shortLabel: 'GPT',
    chartColor: 'var(--chart-2)',
    in: 2.5,
    cache: 0.625,
    out: 10.0,
  }),
  custom: Object.freeze({
    key: 'custom',
    label: 'Custom BYOM',
    shortLabel: 'Custom',
    chartColor: 'var(--chart-3)',
    in: 1.0,
    cache: 0.25,
    out: 4.0,
  }),
});

const ratesFileCache = new Map();
const RESERVED_RATE_KEYS = new Set(['_meta', '__proto__', 'constructor', 'prototype']);

export function clearModelRatesCache() {
  ratesFileCache.clear();
}

function toNonNegNum(val, fallback) {
  const num = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

function toNonNegInt(val) {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0;
}

export function formatIntComma(n) {
  return toNonNegInt(n).toLocaleString('en-US');
}

export function formatCallsCount(count) {
  const c = toNonNegInt(count);
  return c === 1 ? '1 call' : `${formatIntComma(c)} calls`;
}

export function formatUsd(amountUsd) {
  const n = Number(amountUsd);
  const safe = Number.isFinite(n) && n > 0 ? n : 0;
  if (safe > 0 && safe < 0.01) return `$${safe.toFixed(3)}`;
  return `$${safe.toFixed(2)}`;
}

export function formatApproxUsd(amountUsd) {
  return `~${formatUsd(amountUsd)}`;
}

function attachRatesMeta(obj, creditUsdRate = DEFAULT_CREDIT_USD_RATE) {
  Object.defineProperty(obj, '_meta', {
    value: { creditUsdRate },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return obj;
}

export function loadModelRates(ratesPath = DEFAULT_RATES_PATH) {
  const base = attachRatesMeta({}, DEFAULT_CREDIT_USD_RATE);
  for (const [k, v] of Object.entries(DEFAULT_MODEL_RATES)) {
    base[k] = { ...v };
  }
  if (!ratesPath || ratesPath === false) return base;

  let mtimeMs = -1;
  let size = -1;
  try {
    const st = statSync(ratesPath);
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch {
    return base;
  }

  const cached = ratesFileCache.get(ratesPath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.rates;

  try {
    const raw = JSON.parse(readFileSync(ratesPath, 'utf8'));
    const rawCreditRate = Number(raw?.creditUsdRate);
    if (Number.isFinite(rawCreditRate) && rawCreditRate > 0) {
      base._meta.creditUsdRate = rawCreditRate;
    }
    const overrides = raw?.models && typeof raw.models === 'object' ? raw.models : raw;
    if (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) {
      for (const [rawKey, ov] of Object.entries(overrides)) {
        if (!ov || typeof ov !== 'object' || Array.isArray(ov)) continue;
        const k = String(rawKey).trim().toLowerCase();
        if (!k || RESERVED_RATE_KEYS.has(k)) continue;
        const hasExisting = Object.hasOwn(base, k);
        const def = hasExisting ? base[k] : base.custom;
        const nextIn = toNonNegNum(ov.in, def.in);
        const nextCache = toNonNegNum(ov.cache, def.cache);
        const nextOut = toNonNegNum(ov.out, def.out);
        const nextImageOut =
          ov.imageOut !== undefined || def.imageOut !== undefined
            ? toNonNegNum(ov.imageOut, def.imageOut ?? nextOut)
            : undefined;
        const explicitBaseRate = ov.in !== undefined || ov.cache !== undefined || ov.out !== undefined;
        const explicitPromo = typeof ov.promoUntil === 'string' && ov.promoUntil.trim();
        const keepDefaultPromo = Boolean(def.promoUntil && !explicitBaseRate && ov.promoUntil !== false && ov.promoUntil !== null);
        const promoFields = explicitPromo
          ? {
              promoUntil: ov.promoUntil.trim(),
              promoIn: toNonNegNum(ov.promoIn, nextIn),
              promoCache: toNonNegNum(ov.promoCache, nextCache),
              promoOut: toNonNegNum(ov.promoOut, nextOut),
            }
          : keepDefaultPromo
          ? {
              promoUntil: def.promoUntil,
              promoIn: toNonNegNum(ov.promoIn, def.promoIn ?? nextIn),
              promoCache: toNonNegNum(ov.promoCache, def.promoCache ?? nextCache),
              promoOut: toNonNegNum(ov.promoOut, def.promoOut ?? nextOut),
            }
          : { promoUntil: undefined, promoIn: undefined, promoCache: undefined, promoOut: undefined };
        base[k] = {
          ...def,
          key: k,
          label: typeof ov.label === 'string' && ov.label.trim() ? ov.label.trim() : (hasExisting ? base[k].label : rawKey),
          shortLabel: typeof ov.shortLabel === 'string' && ov.shortLabel.trim() ? ov.shortLabel.trim() : (hasExisting ? base[k].shortLabel : rawKey),
          in: nextIn,
          cache: nextCache,
          out: nextOut,
          ...(nextImageOut !== undefined ? { imageOut: nextImageOut } : {}),
          ...promoFields,
          ...(def.longThreshold || ov.longThreshold
            ? {
                longThreshold: toNonNegNum(ov.longThreshold, def.longThreshold || 200_000),
                longIn: toNonNegNum(ov.longIn, def.longIn ?? nextIn * 2),
                longCache: toNonNegNum(ov.longCache, def.longCache ?? nextCache * 2),
                longOut: toNonNegNum(ov.longOut, def.longOut ?? nextOut * 1.5),
              }
            : {}),
        };
      }
    }
  } catch {
    return base;
  }

  ratesFileCache.set(ratesPath, { mtimeMs, size, rates: base });
  return base;
}

function lookupEnumConfig(enumStr, modelConfigData) {
  if (!enumStr) return null;
  const raw = String(enumStr).trim();
  if (!raw) return null;
  const rawLower = raw.toLowerCase();
  const configs = Array.isArray(modelConfigData?.clientModelConfigs) ? modelConfigData.clientModelConfigs : [];
  for (const cfg of configs) {
    if (
      cfg?.modelOrAlias?.model === raw ||
      cfg?.modelEnum === raw ||
      cfg?.modelId === raw ||
      (typeof cfg?.modelId === 'string' && cfg.modelId.toLowerCase() === rawLower)
    ) {
      return {
        modelId: String(cfg.modelId || ''),
        label: cleanModelBadgeLabel(cfg.label || cfg.displayName || ''),
        isCustom: isCustomModelConfig(cfg),
      };
    }
  }
  const cat = modelConfigData?.modelCatalog || modelConfigData?._catalog;
  const catHit = cat?.byEnum?.get?.(raw) || cat?.byId?.get?.(raw) || cat?.byId?.get?.(rawLower);
  if (catHit) {
    return {
      modelId: String(catHit.modelId || ''),
      label: cleanModelBadgeLabel(catHit.label || ''),
      isCustom: Boolean(catHit.isCustom),
    };
  }
  const fb =
    STATIC_MODEL_FALLBACKS[raw] ||
    Object.values(STATIC_MODEL_FALLBACKS).find((x) => x.modelId.toLowerCase() === rawLower);
  return fb ? { modelId: fb.modelId, label: fb.label, isCustom: false } : null;
}

function matchBuiltinTier(candidate, rates) {
  const s = String(candidate || '').trim().toLowerCase();
  if (!s) return null;
  if (!RESERVED_RATE_KEYS.has(s) && Object.hasOwn(rates, s) && rates[s] && s !== 'custom') {
    const r = rates[s];
    return { modelKey: r.key || s, modelShort: r.shortLabel, defaultFull: r.label, rate: r };
  }
  if (/(?:^|[^a-z])helium(?:[^a-z]|$)/.test(s)) {
    const rHelium = rates.helium || rates.hydrogen;
    return {
      modelKey: rHelium === rates.helium ? 'helium' : 'hydrogen',
      modelShort: 'Helium',
      defaultFull: /orchestrator/.test(s) ? 'Gemini Helium (Orchestrator)' : rHelium.label,
      rate: rHelium,
    };
  }
  if (/worker|hydrogen/.test(s)) {
    return {
      modelKey: 'hydrogen',
      modelShort: 'Hydrogen',
      defaultFull: /worker/.test(s) ? 'Hydrogen · worker' : rates.hydrogen.label,
      rate: rates.hydrogen,
    };
  }
  if (/argon/.test(s)) {
    return { modelKey: 'argon', modelShort: 'Argon', defaultFull: rates.argon.label, rate: rates.argon };
  }
  if (/neon/.test(s)) {
    const rNeon = rates.neon || rates.carbon;
    return {
      modelKey: rNeon === rates.neon ? 'neon' : 'carbon',
      modelShort: 'Neon',
      defaultFull: /orchestrator/.test(s) ? 'Orchestrator (Neon)' : rNeon.label,
      rate: rNeon,
    };
  }
  if (/flash[-_ ]*image|nano[-_ ]*banana[-_ ]*2\b/.test(s)) {
    const rFi = rates.flash_image || rates.flash;
    return {
      modelKey: rFi.key || 'flash_image',
      modelShort: rFi.shortLabel,
      defaultFull: rFi.label,
      rate: rFi,
    };
  }
  if (/\bnano\b|banana/.test(s)) {
    const rNano = rates.nano || rates.flash;
    return {
      modelKey: rNano.key || 'nano',
      modelShort: rNano.shortLabel,
      defaultFull: rNano.label,
      rate: rNano,
    };
  }
  if (/flash|lite/.test(s)) {
    return { modelKey: 'flash', modelShort: 'Flash', defaultFull: rates.flash.label, rate: rates.flash };
  }
  if (/opus/.test(s)) {
    return { modelKey: 'opus', modelShort: 'Opus', defaultFull: rates.opus.label, rate: rates.opus };
  }
  if (/haiku/.test(s)) {
    return { modelKey: 'haiku', modelShort: 'Haiku', defaultFull: rates.haiku.label, rate: rates.haiku };
  }
  if (/sonnet|claude/.test(s)) {
    return { modelKey: 'sonnet', modelShort: 'Sonnet', defaultFull: rates.sonnet.label, rate: rates.sonnet };
  }
  if (/gpt|o1\b|o3\b|o4\b|openai/.test(s)) {
    return { modelKey: 'gpt', modelShort: 'GPT', defaultFull: rates.gpt.label, rate: rates.gpt };
  }
  if (/carbon|orchestrator|gemini-[234][\d.-]*-pro|gemini-pro/.test(s)) {
    return {
      modelKey: 'carbon',
      modelShort: 'Carbon',
      defaultFull: rates.carbon.label,
      rate: rates.carbon,
    };
  }
  return null;
}

function classifyModelTier({
  rawResponseModel,
  usageModel,
  respWorkerInfo,
  usageWorkerInfo,
  rawChatEnum,
  rawPlanEnum,
  chatEnumInfo,
  displayName,
  planEnumInfo,
  apiProvider,
  sessionIsCustom,
  rates,
}) {
  const respLower = String(rawResponseModel || '').trim().toLowerCase();
  const usageLower = String(usageModel || '').trim().toLowerCase();
  const dispClean = cleanModelBadgeLabel(displayName || '');
  const dispLower = dispClean.toLowerCase();
  const chatEnumLower = String(chatEnumInfo?.modelId || rawChatEnum || '').trim().toLowerCase();
  const planEnumLower = String(planEnumInfo?.modelId || rawPlanEnum || '').trim().toLowerCase();

  const invocationIsCustom = Boolean(
    chatEnumInfo?.isCustom ||
    isCustomModelId(rawResponseModel) ||
    isCustomModelId(usageModel) ||
    isCustomModelId(chatEnumInfo?.modelId || rawChatEnum) ||
    isCustomModelId(displayName) ||
    isCustomApiProvider(apiProvider)
  );

  const chatIsWorkerSlug = /-worker-|\bworker\b/i.test(chatEnumInfo?.modelId || '');
  const planIsWorkerSlug = /-worker-|\bworker\b/i.test(planEnumInfo?.modelId || '');
  const orderedCandidates = [
    ...(respWorkerInfo?.label ? [respWorkerInfo.label] : []),
    rawResponseModel,
    ...(usageWorkerInfo?.label ? [usageWorkerInfo.label] : []),
    usageModel,
    ...(chatIsWorkerSlug
      ? [chatEnumInfo?.label, chatEnumInfo?.modelId, rawChatEnum]
      : [chatEnumInfo?.modelId, chatEnumInfo?.label, rawChatEnum]),
    dispClean,
    ...(planIsWorkerSlug
      ? [planEnumInfo?.label, planEnumInfo?.modelId, rawPlanEnum]
      : [planEnumInfo?.modelId, planEnumInfo?.label, rawPlanEnum]),
  ];
  const invocationDirectMatch =
    (respWorkerInfo?.label ? matchBuiltinTier(respWorkerInfo.label, rates) : null) ||
    matchBuiltinTier(rawResponseModel, rates) ||
    (usageWorkerInfo?.label ? matchBuiltinTier(usageWorkerInfo.label, rates) : null) ||
    matchBuiltinTier(usageModel, rates) ||
    (chatIsWorkerSlug
      ? matchBuiltinTier(chatEnumInfo?.label, rates) || matchBuiltinTier(chatEnumInfo?.modelId, rates)
      : matchBuiltinTier(chatEnumInfo?.modelId, rates) || matchBuiltinTier(chatEnumInfo?.label, rates)) ||
    matchBuiltinTier(rawChatEnum, rates) ||
    matchBuiltinTier(dispClean, rates);
  const hasBuiltinProvider =
    /GOOGLE|ANTHROPIC|VERTEX/i.test(String(apiProvider || '')) && !isCustomApiProvider(apiProvider);

  const isCustom =
    invocationIsCustom ||
    Boolean(
      (planEnumInfo?.isCustom || sessionIsCustom) &&
        !(invocationDirectMatch && (rawResponseModel || usageModel || chatEnumInfo || rawChatEnum || hasBuiltinProvider))
    );

  if (isCustom) {
    const customKeys = [respLower, usageLower, dispLower, chatEnumLower, planEnumLower].filter(Boolean);
    const exactRate =
      customKeys
        .map((k) => (!RESERVED_RATE_KEYS.has(k) && Object.hasOwn(rates, k) ? rates[k] : null))
        .find(Boolean) || rates.custom;
    const customLabel = dispClean || chatEnumInfo?.label || planEnumInfo?.label || cleanModelBadgeLabel(rawResponseModel || usageModel || '');
    return {
      modelKey: exactRate.key || 'custom',
      modelShort: customLabel || exactRate.shortLabel || 'Custom',
      modelFull: customLabel || exactRate.label || 'Custom BYOM',
      isCustom: true,
      rate: exactRate,
    };
  }

  let matched = null;
  for (const cand of orderedCandidates) {
    matched = matchBuiltinTier(cand, rates);
    if (matched) break;
  }
  if (!matched && String(apiProvider || '').includes('ANTHROPIC')) {
    matched = { modelKey: 'sonnet', modelShort: 'Sonnet', defaultFull: rates.sonnet.label, rate: rates.sonnet };
  }
  if (!matched) {
    matched = { modelKey: 'carbon', modelShort: dispClean || 'Gemini', defaultFull: rates.carbon.label, rate: rates.carbon };
  }

  let modelFull = matched.defaultFull;
  for (const labelCand of [dispClean, chatEnumInfo?.label, respWorkerInfo?.label, usageWorkerInfo?.label, planEnumInfo?.label]) {
    if (!labelCand) continue;
    const labelTier = matchBuiltinTier(labelCand, rates);
    if (labelTier && labelTier.modelKey === matched.modelKey && matched.defaultFull !== 'Hydrogen · worker') {
      modelFull = labelCand;
      break;
    }
  }

  return {
    modelKey: matched.modelKey,
    modelShort: matched.modelShort,
    modelFull,
    isCustom: false,
    rate: matched.rate,
  };
}

export function extractImageOutputTokens(u = {}) {
  if (!u || typeof u !== 'object') return 0;
  const direct = toNonNegInt(u.imageOutputTokens ?? u.image_output_tokens);
  const details = Array.isArray(u.candidatesTokensDetails)
    ? u.candidatesTokensDetails
    : Array.isArray(u.candidates_tokens_details)
    ? u.candidates_tokens_details
    : [];
  let detailSum = 0;
  for (const d of details) {
    const mod = d?.modality;
    const isImg =
      mod === 2 ||
      (typeof mod === 'string' && /^(?:MODALITY_)?IMAGE$/i.test(mod.trim()));
    if (isImg) {
      detailSum += toNonNegInt(d.tokenCount ?? d.token_count);
    }
  }
  return Math.max(direct, detailSum);
}

export function resolveInvocationPricing(gen = {}, context = {}) {
  const rates = context.rates || loadModelRates(context.ratesPath);
  const cm = gen?.chatModel || {};
  const u = cm.usage || {};
  const rawResponseModel = cm.responseModel || '';
  const usageModel = u.model || '';
  const chatEnum = cm.model || context.stepModel || '';
  const planEnum = gen?.plannerConfig?.planModel || context.fallbackPlanModel || '';
  const chatEnumInfo = lookupEnumConfig(chatEnum, context.modelConfigData);
  const planEnumInfo = planEnum && planEnum !== chatEnum ? lookupEnumConfig(planEnum, context.modelConfigData) : chatEnumInfo;
  const respWorkerInfo =
    /-worker-|\bworker\b/i.test(rawResponseModel)
      ? chatEnumInfo && /-worker-|\bworker\b/i.test(chatEnumInfo.modelId || '')
        ? chatEnumInfo
        : lookupEnumConfig(rawResponseModel, context.modelConfigData)
      : null;
  const usageWorkerInfo =
    /-worker-|\bworker\b/i.test(usageModel)
      ? chatEnumInfo && /-worker-|\bworker\b/i.test(chatEnumInfo.modelId || '')
        ? chatEnumInfo
        : lookupEnumConfig(usageModel, context.modelConfigData)
      : null;
  const displayName = cm.modelDisplayName || gen?.plannerConfig?.modelName || '';
  const apiProvider = u.apiProvider || cm.apiProvider || '';

  const tier = classifyModelTier({
    rawResponseModel,
    usageModel,
    respWorkerInfo,
    usageWorkerInfo,
    rawChatEnum: chatEnum,
    rawPlanEnum: planEnum,
    chatEnumInfo,
    displayName,
    planEnumInfo,
    apiProvider,
    sessionIsCustom: Boolean(context.sessionIsCustom),
    rates,
  });
  const inTok = toNonNegInt(u.inputTokens);
  const cacheTok = toNonNegInt(u.cacheReadTokens);
  const splitOut = toNonNegInt(u.responseOutputTokens) + toNonNegInt(u.thinkingOutputTokens);
  const outTok = Math.max(toNonNegInt(u.outputTokens), splitOut);
  const imgOutTok = Math.min(outTok, extractImageOutputTokens(u));
  const textOutTok = Math.max(0, outTok - imgOutTok);
  const workingMem = inTok + cacheTok;

  const r = tier.rate || rates.custom;
  const rawCallMs =
    typeof context.callTimestampMs === 'number' && Number.isFinite(context.callTimestampMs) && context.callTimestampMs > 0
      ? context.callTimestampMs
      : (gen?.createdAt ? Date.parse(gen.createdAt) : NaN);
  const evalMs = Number.isFinite(rawCallMs) && rawCallMs > 0
    ? rawCallMs
    : (typeof context.nowMs === 'number' && Number.isFinite(context.nowMs) ? context.nowMs : Date.now());
  const promoUntilMs = r.promoUntil ? Date.parse(r.promoUntil) : NaN;
  const usePromo = Boolean(!tier.isCustom && Number.isFinite(promoUntilMs) && evalMs > 0 && evalMs < promoUntilMs);
  const useLongContext = Boolean(!tier.isCustom && !usePromo && r.longThreshold && workingMem > r.longThreshold);
  const pIn = usePromo ? (r.promoIn ?? r.in) : (useLongContext ? r.longIn : r.in);
  const pCache = usePromo ? (r.promoCache ?? r.cache) : (useLongContext ? r.longCache : r.cache);
  const pOut = usePromo ? (r.promoOut ?? r.out) : (useLongContext ? r.longOut : r.out);
  const pImageOut =
    typeof r.imageOut === 'number' && Number.isFinite(r.imageOut) && r.imageOut >= 0 ? r.imageOut : pOut;
  const costUsd = (inTok * pIn + cacheTok * pCache + textOutTok * pOut + imgOutTok * pImageOut) / 1_000_000;

  let credits = 0;
  if (!tier.isCustom && Array.isArray(cm.consumedCredits)) {
    for (const c of cm.consumedCredits) credits += toNonNegInt(c?.creditAmount);
  }
  const creditUsdRate = rates?._meta?.creditUsdRate || DEFAULT_CREDIT_USD_RATE;
  const creditsCostUsd = credits * creditUsdRate;
  const rateSuffix = usePromo ? ' (promo)' : (useLongContext ? ' (>200k)' : '');
  const imgTip = r.imageOut !== undefined && pImageOut !== pOut ? ` / $${pImageOut} img out` : '';

  return {
    modelKey: tier.modelKey,
    modelShort: tier.modelShort,
    modelFull: tier.modelFull,
    chartColor: r.chartColor || 'var(--chart-1)',
    isCustom: tier.isCustom,
    inTok,
    cacheTok,
    outTok,
    imgOutTok,
    totalTokens: inTok + cacheTok + outTok,
    credits,
    creditsCostUsd,
    formattedCreditsCost: formatApproxUsd(creditsCostUsd),
    usePromo,
    useLongContext,
    costUsd,
    rateTooltip: `$${pIn} in / $${pCache} cache / $${pOut} out${imgTip} per 1M${rateSuffix}`,
    formattedIn: formatTokenCount(inTok),
    formattedCache: formatTokenCount(cacheTok),
    formattedOut: formatTokenCount(outTok),
    formattedCost: formatUsd(costUsd),
  };
}

export function computeBucketMapCost(byModel = {}, rates = DEFAULT_MODEL_RATES) {
  let totalTokens = 0;
  let costUsd = 0;
  for (const [key, b] of Object.entries(byModel || {})) {
    if (!b || typeof b !== 'object') continue;
    const r =
      (!RESERVED_RATE_KEYS.has(key) && Object.hasOwn(rates, key) && rates[key]) ||
      rates.custom ||
      DEFAULT_MODEL_RATES.custom;
    const stdIn = toNonNegInt(b.inTok);
    const stdCache = toNonNegInt(b.cacheTok);
    const stdOut = toNonNegInt(b.outTok);
    const stdImgOut = Math.min(stdOut, toNonNegInt(b.imgOutTok));
    const stdTextOut = Math.max(0, stdOut - stdImgOut);
    const pImg = typeof r.imageOut === 'number' && Number.isFinite(r.imageOut) && r.imageOut >= 0 ? r.imageOut : r.out;
    const lngIn = toNonNegInt(b.longInTok);
    const lngCache = toNonNegInt(b.longCacheTok);
    const lngOut = toNonNegInt(b.longOutTok);
    const prmIn = toNonNegInt(b.promoInTok);
    const prmCache = toNonNegInt(b.promoCacheTok);
    const prmOut = toNonNegInt(b.promoOutTok);
    totalTokens += stdIn + stdCache + stdOut + lngIn + lngCache + lngOut + prmIn + prmCache + prmOut;
    costUsd += (stdIn * r.in + stdCache * r.cache + stdTextOut * r.out + stdImgOut * pImg) / 1_000_000;
    costUsd +=
      (lngIn * (r.longIn ?? r.in) + lngCache * (r.longCache ?? r.cache) + lngOut * (r.longOut ?? r.out)) / 1_000_000;
    costUsd +=
      (prmIn * (r.promoIn ?? r.in) + prmCache * (r.promoCache ?? r.cache) + prmOut * (r.promoOut ?? r.out)) / 1_000_000;
  }
  return { totalTokens, costUsd };
}

export function buildMarkdownUsageReport({
  timeWindow = '',
  callCount = 0,
  inputTokens = 0,
  cacheReadTokens = 0,
  outputTokens = 0,
  totalTokens = 0,
  totalCostUsd = 0,
  totalCredits = 0,
  creditUsdRate = DEFAULT_CREDIT_USD_RATE,
  isCustom = false,
  quotaSummaryText = '',
  agentSplits = [],
  turns = [],
} = {}) {
  const activeAgents = Array.isArray(agentSplits) && agentSplits.length > 0
    ? agentSplits
    : [{ name: 'Main', isSub: false, inTok: inputTokens, cacheTok: cacheReadTokens, outTok: outputTokens }];
  const agentHeader = activeAgents.map((a) => (a.isSub ? a.name : 'Main')).join(' + ');
  const rawSpan = String(timeWindow || '').trim();
  const spanFormatted = rawSpan.includes('–') && /^\d{2}:\d{2}/.test(rawSpan)
    ? rawSpan.split('–').map((s) => `\`${s.trim()}\``).join(' – ')
    : (rawSpan ? `\`${rawSpan}\`` : '');
  const spanClause = spanFormatted ? `, ${spanFormatted}` : '';
  const splitPart = (field) => {
    if (activeAgents.length <= 1) return '';
    return ` (${activeAgents.map((a) => `\`${formatIntComma(a[field])}\` ${a.isSub ? a.name : 'main'}`).join(' + ')})`;
  };
  let costMeta = '';
  if (isCustom) {
    costMeta = `Custom API est.: ${formatApproxUsd(totalCostUsd)}`;
  } else {
    const parts = [];
    if (totalCredits > 0) {
      parts.push(`AI Credits: -${formatIntComma(totalCredits)} cr (${formatApproxUsd(totalCredits * creditUsdRate)})`);
    }
    if (quotaSummaryText) {
      parts.push(`Plan burn: ${quotaSummaryText}`);
    } else if (totalCredits === 0) {
      parts.push('Plan burn: not tracked');
    }
    parts.push(`Raw API equiv: ${formatApproxUsd(totalCostUsd)}`);
    costMeta = parts.join(' · ');
  }

  const lines = [
    '### Session Usage Summary',
    '',
    `- Total Production Tokens (\`${agentHeader}\`${spanClause}): **${formatIntComma(totalTokens)}** across **${formatIntComma(callCount)}** model calls (${costMeta})`,
    `  - Uncached Input: **${formatIntComma(inputTokens)}**${splitPart('inTok')}`,
    `  - Cache Read: **${formatIntComma(cacheReadTokens)}**${splitPart('cacheTok')}`,
    `  - Output: **${formatIntComma(outputTokens)}**${splitPart('outTok')}`,
  ];

  const fmtMdItemCost = (item) => {
    const rawUsd = item?.totalCostUsd ?? item?.totalCost ?? 0;
    if (isCustom) return formatApproxUsd(rawUsd);
    const parts = [];
    const cr = toNonNegInt(item?.credits);
    if (cr > 0) parts.push(`-${formatIntComma(cr)} cr / ${formatApproxUsd(cr * creditUsdRate)}`);
    if (item?.observed && Number(item?.delta5hPct) >= 0.005) {
      parts.push(`-${Number(item.delta5hPct).toFixed(2)}% 5h`);
    }
    parts.push(`${formatApproxUsd(rawUsd)} eq`);
    return parts.join(' · ');
  };

  if (turns.length === 1 && Array.isArray(turns[0]?.rounds) && turns[0].rounds.length > 0) {
    lines.push('- **Per-Round Totals (`Uncached + Cache + Output`):**');
    for (const rnd of turns[0].rounds) {
      lines.push(`  - ${rnd.label}: \`${formatIntComma(rnd.totalTokens)}\` (${fmtMdItemCost(rnd)})`);
    }
  } else if (turns.length > 0) {
    lines.push('- **Per-Prompt Totals (`Uncached + Cache + Output`):**');
    for (const turn of turns) {
      lines.push(`  - #${turn.turnNumber} ${turn.promptSnippet}: \`${formatIntComma(turn.totalTokens)}\` (${fmtMdItemCost(turn)})`);
    }
  }
  return lines.join('\n');
}
