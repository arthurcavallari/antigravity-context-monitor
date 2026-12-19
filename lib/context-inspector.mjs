/**
 * @fileoverview Compaction checkpoint history and top context culprit extraction.
 */

import { isBrainArtifactPath } from './constants.mjs';
import { formatTokenCount } from './session-resolver.mjs';

const PROMPT_SECTION_LABELS = {
  skills: 'Installed Skills Catalog',
  workflows: 'Workflows Catalog',
  flows: 'Flows Catalog',
  featured_plugins: 'Featured Marketplace Plugins',
  mcp_servers: 'MCP Server Instructions',
  artifacts: 'Artifact Guidelines',
  user_rules: 'Global & Workspace Rules',
  subagents: 'Subagent Definitions',
  subagent_reminder: 'Subagent Reminders',
  conversation_transcript: 'Transcript Log Pointers',
  identity: 'Core Agent Identity',
  guidelines: 'Behavioral Guidelines',
  work_efficiently: 'Efficiency Guidelines',
  communication_style: 'Communication Style',
  slash_commands: 'Slash Commands Guide',
  messaging: 'Agent Messaging Rules',
  terminal_sandbox: 'Terminal Sandbox Rules',
  user_information: 'Workspace & User Info',
};

const PROMPT_GROUP_DEFAULT_SECTION = Object.freeze({
  TOKEN_TYPE_SYSTEM_PROMPT: 'system_prompt',
  TOKEN_TYPE_RULES: 'user_rules',
  TOKEN_TYPE_MCP_TOOLS: 'mcp_servers',
  TOKEN_TYPE_SKILLS: 'skills',
  TOKEN_TYPE_SUBAGENTS: 'subagents',
  TOKEN_TYPE_WORKFLOWS: 'workflows',
  TOKEN_TYPE_PLUGINS: 'featured_plugins',
  TOKEN_TYPE_FLOWS: 'flows',
});

export function normalizeCustomizationScope(rawScope) {
  if (!rawScope || typeof rawScope !== 'string') return '';
  const cleaned = rawScope
    .trim()
    .replace(/^CUSTOMIZATION_SCOPE_/i, '')
    .toLowerCase()
    .replace(/_/g, '-');
  return !cleaned || cleaned === 'unspecified' ? '' : cleaned;
}

export function getPromptBreakdownEntries(grp = {}) {
  const type = String(grp?.type || '');
  const isKnownPromptGroup = Object.hasOwn(PROMPT_GROUP_DEFAULT_SECTION, type);
  const isUntypedSystemGroup =
    (!type || type === 'TOKEN_TYPE_UNSPECIFIED') && grp?.source === 'TOKEN_SOURCE_SYSTEM';
  if (!isKnownPromptGroup && !isUntypedSystemGroup) return null;

  const grpScope = normalizeCustomizationScope(grp?.customizationScope || grp?.customization_scope);
  const children = Array.isArray(grp?.children) ? grp.children : [];
  const rawEntries =
    children.length > 0
      ? children.map((ch) => ({
          name: String(ch?.name || PROMPT_GROUP_DEFAULT_SECTION[type] || grp?.name || 'system_prompt'),
          tokens: Number(ch?.numTokens || 0),
          customizationScope:
            normalizeCustomizationScope(ch?.customizationScope || ch?.customization_scope) || grpScope,
        }))
      : [
          {
            name: String(PROMPT_GROUP_DEFAULT_SECTION[type] || grp?.name || 'system_prompt'),
            tokens: Number(grp?.numTokens || 0),
            customizationScope: grpScope,
          },
        ];

  return rawEntries.map(({ name, tokens, customizationScope }) => {
    const norm = name.trim().toLowerCase();
    const isSkills =
      type === 'TOKEN_TYPE_SKILLS' ||
      type === 'TOKEN_TYPE_WORKFLOWS' ||
      norm === 'skills' ||
      norm === 'workflows';
    const isRules = type === 'TOKEN_TYPE_RULES' || norm === 'user_rules';
    const isMcpPrompt = type === 'TOKEN_TYPE_MCP_TOOLS' || norm === 'mcp_servers';
    return {
      name,
      norm,
      tokens,
      isSkills,
      isRules,
      isMcpPrompt,
      ...(customizationScope ? { customizationScope } : {}),
    };
  });
}

function getTurnWorkingTokens(item) {
  const u = item?.chatModel?.usage || {};
  const billed = Number(u.inputTokens || 0) + Number(u.cacheReadTokens || 0);
  const est = Number(item?.chatModel?.chatStartMetadata?.contextWindowMetadata?.estimatedTokensUsed || 0);
  return billed > 0 ? billed : est;
}

function getTurnPeakTokens(item) {
  const u = item?.chatModel?.usage || {};
  const billed = Number(u.inputTokens || 0) + Number(u.cacheReadTokens || 0);
  const est = Number(item?.chatModel?.chatStartMetadata?.contextWindowMetadata?.estimatedTokensUsed || 0);
  return Math.max(billed, est);
}

function cleanSummaryText(raw = '') {
  return String(raw || '')
    .replace(/^\s*<summary>\s*/i, '')
    .replace(/\s*<\/summary>\s*$/i, '')
    .trim();
}

function extractBasename(rawPath = '') {
  const clean = String(rawPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = clean.split('/');
  return parts[parts.length - 1] || '';
}

function safeJsonArg(jsonStr, keys) {
  if (!jsonStr || typeof jsonStr !== 'string') return '';
  try {
    const obj = JSON.parse(jsonStr);
    for (const k of keys) {
      if (typeof obj?.[k] === 'string' && obj[k]) return obj[k];
    }
  } catch {
    // Ignore malformed or partial JSON arguments
  }
  return '';
}

function safeJsonObj(jsonStr) {
  if (!jsonStr || typeof jsonStr !== 'string') return null;
  try {
    const parsed = JSON.parse(jsonStr);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const SWARM_TOOL_NAMES = new Set(['swarm', 'post_message', 'read_board', 'swarm_wait']);

export function extractSwarmToolStep(st = {}) {
  const directTc = st?.metadata?.toolCall;
  const plannerCalls = Array.isArray(st?.plannerResponse?.toolCalls) ? st.plannerResponse.toolCalls : [];
  const tc =
    (directTc && SWARM_TOOL_NAMES.has(directTc.name) ? directTc : null) ||
    plannerCalls.find((c) => SWARM_TOOL_NAMES.has(c?.name)) ||
    null;
  if (!tc) return null;

  const toolName = String(tc.name || '');
  const args = safeJsonObj(tc.argumentsJson) || {};
  if (toolName === 'swarm') {
    const action = String(args.action || 'status').trim();
    const workerName = String(args.name || '').replace(/^@/, '').trim();
    const initialPrompt = typeof args.brief === 'string' ? args.brief.trim() : '';
    let label = `Swarm: ${action}`;
    if (action === 'add' && workerName) label = `Swarm: add @${workerName}`;
    else if (action === 'kill' && workerName) label = `Swarm: kill @${workerName}`;
    else if (action === 'model') label = workerName ? `Swarm: model @${workerName}` : 'Swarm: switch model';
    else if (action === 'title' && args.title) label = `Swarm title: ${formatPromptPreview(args.title, 28)}`;
    return { toolName, action, workerName, initialPrompt, label, badge: 'Subagent' };
  }
  if (toolName === 'post_message') {
    const preview = formatPromptPreview(args.text || '', 32);
    return {
      toolName,
      action: 'post',
      workerName: '',
      initialPrompt: '',
      label: preview ? `Swarm post: ${preview}` : 'Swarm: post_message',
      badge: 'Subagent',
    };
  }
  if (toolName === 'read_board') {
    const label = args.status
      ? 'Swarm: board roster'
      : args.since !== undefined
      ? `Swarm: read_board (since #${args.since})`
      : 'Swarm: read_board';
    return { toolName, action: 'read_board', workerName: '', initialPrompt: '', label, badge: 'Subagent' };
  }
  if (toolName === 'swarm_wait') {
    const label = args.since !== undefined ? `Swarm: wait (since #${args.since})` : 'Swarm: wait';
    return { toolName, action: 'wait', workerName: '', initialPrompt: '', label, badge: 'Subagent' };
  }
  return null;
}

export function formatPromptSectionLabel(rawName = '') {
  const trimmed = String(rawName || '').trim();
  const key = trimmed.toLowerCase();
  if (PROMPT_SECTION_LABELS[key]) return PROMPT_SECTION_LABELS[key];
  return trimmed.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) || 'System Prompt';
}

export function parseInterAgentMessage(rawMessage = '') {
  const text = String(rawMessage || '');
  const match = text.match(
    /^\s*\[Message\]\s+timestamp=(\S+)\s+sender=(\S+)\s+priority=(\S+)\s+content=([\s\S]*)$/
  );
  if (!match) return null;
  return {
    timestamp: match[1],
    sender: match[2],
    priority: match[3],
    content: match[4].trim(),
  };
}

function formatPromptPreview(rawPrompt = '', maxChars = 72) {
  const clean = String(rawPrompt || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1).trim()}…` : clean;
}

export function extractInvokeSubagentEntries(st = {}, stepIdx = null) {
  const invoke = st?.invokeSubagent || {};
  const tcArgs = st?.metadata?.toolCall?.argumentsJson || '';
  const rawSpecs = Array.isArray(invoke.subagents)
    ? invoke.subagents
    : invoke.subagent
    ? [invoke.subagent]
    : [];
  const rawResults = Array.isArray(invoke.results)
    ? invoke.results
    : invoke.result
    ? [invoke.result]
    : [];
  const count = Math.max(1, rawSpecs.length, rawResults.length);
  const entries = [];

  for (let i = 0; i < count; i++) {
    const spec = rawSpecs[i] || (i === 0 ? rawSpecs[0] : null) || {};
    const res = rawResults[i] || {};
    const conversationId = String(
      res.conversationId || (i === 0 ? invoke.conversationId : '') || ''
    ).trim();
    const rawTypeName = String(
      spec.typeName || (i === 0 ? safeJsonArg(tcArgs, ['TypeName', 'typeName']) : '') || ''
    ).trim();
    const typeName = rawTypeName || 'subagent';
    const role = String(
      spec.role || (i === 0 ? safeJsonArg(tcArgs, ['Role', 'role']) : '') || ''
    ).trim();
    const initialPrompt = String(
      spec.initialPrompt || (i === 0 ? safeJsonArg(tcArgs, ['Prompt', 'initialPrompt']) : '') || ''
    ).trim();
    if (!conversationId && !rawTypeName && !role && !initialPrompt && rawSpecs.length === 0 && rawResults.length === 0) {
      continue;
    }
    entries.push({
      conversationId,
      typeName,
      role,
      initialPrompt,
      spawnStepIndex: stepIdx,
    });
  }
  return entries;
}

function buildSpawnedSubagentLookup(steps = [], subagents = null) {
  if (subagents instanceof Map) return subagents;
  const byId = new Map();
  const bySwarmName = new Map();
  const isTreeObj = subagents && !Array.isArray(subagents) && Array.isArray(subagents.items);
  const subList = Array.isArray(subagents)
    ? subagents
    : isTreeObj
    ? subagents.items
    : [];
  let activeParentId = '';
  for (const sa of subList) {
    if (sa?.cascadeId) {
      if (sa.isActive && sa.parentConversationId) {
        activeParentId = sa.parentConversationId;
      }
      byId.set(sa.cascadeId, {
        typeName: String(sa.typeName || '').trim(),
        role: String(sa.role || '').trim(),
        parentConversationId: String(sa.parentConversationId || '').trim(),
      });
      const swarmHandle = String(sa.role || sa.title || '').replace(/^@/, '').trim().toLowerCase();
      if (swarmHandle) bySwarmName.set(swarmHandle, sa.cascadeId);
    }
  }
  let hasUserInputSteps = false;
  for (let idx = 0; idx < steps.length; idx++) {
    const st = steps[idx];
    if (st?.type === 'CORTEX_STEP_TYPE_USER_INPUT') hasUserInputSteps = true;
    if (st?.type !== 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT') continue;
    for (const entry of extractInvokeSubagentEntries(st, idx)) {
      if (entry.conversationId) {
        const prev = byId.get(entry.conversationId);
        byId.set(entry.conversationId, {
          ...prev,
          ...entry,
          spawnedInSteps: true,
        });
      }
    }
  }
  byId._rootCascadeId = isTreeObj ? String(subagents.rootCascadeId || '') : '';
  byId._activeParentId = activeParentId;
  byId._hasUserInputSteps = hasUserInputSteps;
  byId._bySwarmName = bySwarmName;
  return byId;
}

function classifyStepFallbackBadge(kind) {
  if (/SUBAGENT/i.test(kind)) return 'Subagent';
  if (/VIEW_FILE|READ/i.test(kind)) return 'Read';
  if (/COMMAND/i.test(kind)) return 'Cmd';
  if (/EDIT|REPLACE|WRITE/i.test(kind)) return 'Edit';
  if (/USER/i.test(kind)) return 'Prompt';
  return 'Step';
}

function normalizeStepFileUri(rawPath = '') {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (/^file:\/\//i.test(trimmed)) return trimmed;
  const encodePath = (p) => encodeURI(p).replace(/#/g, '%23').replace(/\?/g, '%3F');
  const winMatch = trimmed.match(/^([a-zA-Z]):[\\/](.*)$/);
  if (winMatch) {
    const rest = encodePath(winMatch[2].replace(/\\/g, '/'));
    return `file:///${winMatch[1].toLowerCase()}:/${rest}`;
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return `file://${encodePath(trimmed)}`;
  }
  return '';
}

function isStepArtifact(rawPath = '', fileUri = '', st = null, argJson = '') {
  if (isBrainArtifactPath(rawPath) || isBrainArtifactPath(fileUri)) {
    return true;
  }
  if (st?.codeAction?.isArtifactFile === true || st?.writeToFile?.isArtifactFile === true) {
    return true;
  }
  if (st?.ArtifactMetadata != null || st?.artifactMetadata != null || st?.codeAction?.artifactMetadata != null) {
    return true;
  }
  const parsedArgs = safeJsonObj(argJson);
  if (parsedArgs && (parsedArgs.ArtifactMetadata != null || parsedArgs.artifactMetadata != null || parsedArgs.IsArtifact === true)) {
    return true;
  }
  return false;
}

function attachStepFileMeta(out, rawPath, st, argJson = '') {
  const fileUri = normalizeStepFileUri(rawPath);
  if (!fileUri) return out;
  out.fileUri = fileUri;
  out.isArtifact = isStepArtifact(rawPath, fileUri, st, argJson);
  return out;
}

export function describeChatStep(rawName = '', steps = [], subagents = null) {
  const raw = String(rawName || 'Step').trim();
  const match = raw.match(/^(\d+):\s*(.+)$/) || raw.match(/^Step\s+(\d+)\s*\((.+)\)$/i);
  if (!match) return { name: raw, label: raw, stepRef: '', badge: 'Step' };

  const idx = Number(match[1]);
  const kind = match[2].trim();
  const stepRef = `#${idx}`;
  const st = steps[idx];
  if (!st) {
    return { name: raw, label: raw, stepRef, badge: classifyStepFallbackBadge(kind) };
  }

  const type = String(st.type || '');
  const tcArgs = st.metadata?.toolCall?.argumentsJson || '';
  const swarmStep = extractSwarmToolStep(st);
  if (swarmStep) {
    const out = {
      name: raw,
      label: swarmStep.label,
      stepRef,
      badge: swarmStep.badge,
    };
    if (swarmStep.workerName) {
      const lookup = buildSpawnedSubagentLookup(steps, subagents);
      const workerId = lookup._bySwarmName?.get(swarmStep.workerName.toLowerCase());
      if (workerId) out.subagentId = workerId;
    }
    return out;
  }

  if (type === 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT') {
    const spawned = extractInvokeSubagentEntries(st, idx);
    const first = spawned[0] || { typeName: 'subagent', role: '', conversationId: '' };
    const roleSuffix =
      first.role && first.role.toLowerCase() !== first.typeName.toLowerCase()
        ? ` (${first.role})`
        : '';
    const extra = spawned.length > 1 ? ` (+${spawned.length - 1})` : '';
    const out = {
      name: raw,
      label: `Spawned ${first.typeName}${roleSuffix}${extra}`,
      stepRef,
      badge: 'Subagent',
    };
    if (first.conversationId) out.subagentId = first.conversationId;
    return out;
  }

  if (type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE') {
    const msg = parseInterAgentMessage(st.systemMessage?.message || st.systemMessage?.content || '');
    if (msg?.sender) {
      const lookup = buildSpawnedSubagentLookup(steps, subagents);
      const info = lookup.get(msg.sender);
      const isParentPrompt =
        (lookup._rootCascadeId && msg.sender === lookup._rootCascadeId) ||
        (lookup._activeParentId && msg.sender === lookup._activeParentId) ||
        (!lookup._hasUserInputSteps && !info && idx === 0);
      if (isParentPrompt) {
        const parentName = info?.typeName || info?.role || '';
        return {
          name: raw,
          label: parentName ? `Parent task: ${parentName}` : 'Parent task prompt',
          stepRef,
          badge: 'Prompt',
          subagentId: msg.sender,
        };
      }
      const targetName = info?.typeName || info?.role || msg.sender.slice(0, 8);
      return {
        name: raw,
        label: `Subagent reply: ${targetName}`,
        stepRef,
        badge: 'Subagent',
        subagentId: msg.sender,
      };
    }
  }

  if (type === 'CORTEX_STEP_TYPE_VIEW_FILE') {
    const rawPath = st.viewFile?.absolutePathUri || st.viewFile?.path || safeJsonArg(tcArgs, ['AbsolutePath', 'TargetFile', 'Path']);
    const file = extractBasename(rawPath);
    const out = { name: raw, label: file ? `Viewed ${file}` : 'Viewed file', stepRef, badge: 'Read' };
    return attachStepFileMeta(out, rawPath, st, tcArgs);
  }
  if (type === 'CORTEX_STEP_TYPE_RUN_COMMAND') {
    const cmd = (st.runCommand?.commandLine || safeJsonArg(tcArgs, ['CommandLine']) || '')
      .replace(/\s+/g, ' ')
      .trim();
    const shortCmd = cmd.length > 28 ? `${cmd.slice(0, 27)}…` : cmd;
    return { name: raw, label: shortCmd ? `Ran: ${shortCmd}` : 'Ran command', stepRef, badge: 'Cmd' };
  }
  if (type === 'CORTEX_STEP_TYPE_PLANNER_RESPONSE') {
    const calls = Array.isArray(st.plannerResponse?.toolCalls) ? st.plannerResponse.toolCalls : [];
    const editFiles = [];
    const readFiles = [];
    let firstEditPath = '';
    let firstEditArgs = '';
    let firstReadPath = '';
    let firstReadArgs = '';
    for (const c of calls) {
      const rawFile = safeJsonArg(c?.argumentsJson, ['TargetFile', 'AbsolutePath', 'Path']);
      const f = extractBasename(rawFile);
      if (/write_to_file|write_file|replace_file_content|edit_file|code_action/i.test(c?.name || '')) {
        if (!firstEditPath && rawFile) {
          firstEditPath = rawFile;
          firstEditArgs = c?.argumentsJson || '';
        }
        if (f && !editFiles.includes(f)) editFiles.push(f);
      } else if (/view_file|read_file/i.test(c?.name || '')) {
        if (!firstReadPath && rawFile) {
          firstReadPath = rawFile;
          firstReadArgs = c?.argumentsJson || '';
        }
        if (f && !readFiles.includes(f)) readFiles.push(f);
      }
    }
    if (editFiles.length > 0) {
      const extra = editFiles.length > 1 ? ` (+${editFiles.length - 1} file${editFiles.length > 2 ? 's' : ''})` : '';
      const out = { name: raw, label: `Edited ${editFiles[0]}${extra}`, stepRef, badge: 'Edit' };
      return attachStepFileMeta(out, firstEditPath, st, firstEditArgs);
    }
    if (readFiles.length > 0) {
      const extra = readFiles.length > 1 ? ` (+${readFiles.length - 1})` : '';
      const out = { name: raw, label: `Read ${readFiles[0]}${extra}`, stepRef, badge: 'Read' };
      return attachStepFileMeta(out, firstReadPath, st, firstReadArgs);
    }
    if (calls.length > 0) return { name: raw, label: `Tool call: ${calls[0].name}`, stepRef, badge: 'Tool' };
    return { name: raw, label: 'Agent response', stepRef, badge: 'Reply' };
  }
  if (type === 'CORTEX_STEP_TYPE_USER_INPUT') {
    return { name: raw, label: 'User prompt', stepRef, badge: 'Prompt' };
  }
  if (type === 'CORTEX_STEP_TYPE_CHECKPOINT' || st.checkpoint) {
    return { name: raw, label: 'Compaction checkpoint summary', stepRef, badge: 'Summary' };
  }

  if (/REPLACE|WRITE|CODE_ACTION/.test(type)) {
    const rawEditPath =
      st.codeAction?.targetFileUri ||
      st.codeAction?.absolutePathUri ||
      st.codeAction?.targetFile ||
      st.codeAction?.actionSpec?.createFile?.path?.absoluteUri ||
      st.codeAction?.actionSpec?.editFile?.path?.absoluteUri ||
      st.writeToFile?.targetFileUri ||
      st.writeToFile?.absolutePathUri ||
      st.writeToFile?.targetFile ||
      st.replaceFileContent?.targetFileUri ||
      st.replaceFileContent?.absolutePathUri ||
      st.replaceFileContent?.targetFile ||
      safeJsonArg(tcArgs, ['TargetFile', 'AbsolutePath', 'Path']);
    const editFile = extractBasename(rawEditPath);
    const out = { name: raw, label: editFile ? `Edited ${editFile}` : 'Code edit', stepRef, badge: 'Edit' };
    return attachStepFileMeta(out, rawEditPath, st, tcArgs);
  }
  const searchFile = extractBasename(safeJsonArg(tcArgs, ['TargetFile', 'AbsolutePath', 'Path', 'SearchPath']));
  if (/GREP|FIND|LIST_DIR/.test(type)) {
    return { name: raw, label: searchFile ? `Searched ${searchFile}` : 'Search results', stepRef, badge: 'Search' };
  }
  return { name: raw, label: `Step ${stepRef}`, stepRef, badge: 'Step' };
}

export function extractCompactionHistory(generatorMetadataList = [], steps = []) {
  const checkpoints = [];
  const seenStepIndices = new Set();
  let prevStartStep = 0;
  let prevPeakTokens = 0;

  for (let i = 0; i < generatorMetadataList.length; i++) {
    const item = generatorMetadataList[i];
    const csm = item?.chatModel?.chatStartMetadata || {};
    const cw = csm.contextWindowMetadata || {};
    const startStepIndex = Number(csm.startStepIndex || 0);
    const truncationReason = cw.truncationReason || '';
    const currTokens = getTurnWorkingTokens(item);
    const estTokens = Number(cw.estimatedTokensUsed || 0);

    if (truncationReason || (startStepIndex > 0 && startStepIndex > prevStartStep)) {
      const stepIndex = startStepIndex > 0 ? startStepIndex : prevStartStep;
      const afterTokens = currTokens > 0 ? currTokens : estTokens;
      const preCompactEst = afterTokens > 0 && estTokens > afterTokens * 2 ? estTokens : 0;
      const beforeTokens = Math.max(prevPeakTokens, preCompactEst);
      const tokensSaved = beforeTokens > afterTokens ? beforeTokens - afterTokens : 0;
      const cp = (stepIndex > 0 && steps[stepIndex]?.checkpoint) || null;
      if (stepIndex > 0) seenStepIndices.add(stepIndex);

      checkpoints.push({
        index: checkpoints.length + 1,
        stepIndex,
        stepRange: `${cp?.includedStepIndexStart ?? prevStartStep ?? 0}–${cp?.includedStepIndexEnd ?? stepIndex}`,
        beforeTokens,
        afterTokens,
        tokensSaved,
        formattedBefore: formatTokenCount(beforeTokens),
        formattedAfter: formatTokenCount(afterTokens),
        formattedSaved: formatTokenCount(tokensSaved),
        truncationReason: truncationReason || 'TRUNCATION_REASON_MAX_TOKEN_LIMIT',
        summary: cleanSummaryText(cp?.sessionSummary || cp?.summary || cp?.userIntent || ''),
      });
    }
    if (startStepIndex > prevStartStep) prevStartStep = startStepIndex;
    const turnPeak = getTurnPeakTokens(item);
    if (turnPeak > 0) prevPeakTokens = turnPeak;
  }

  for (let idx = 0; idx < steps.length; idx++) {
    const st = steps[idx];
    if ((st?.type === 'CORTEX_STEP_TYPE_CHECKPOINT' || st?.checkpoint) && !seenStepIndices.has(idx)) {
      const cp = st.checkpoint || {};
      checkpoints.push({
        index: checkpoints.length + 1,
        stepIndex: idx,
        stepRange: `${cp.includedStepIndexStart ?? 0}–${cp.includedStepIndexEnd ?? idx}`,
        beforeTokens: 0,
        afterTokens: 0,
        tokensSaved: 0,
        formattedBefore: '—',
        formattedAfter: '—',
        formattedSaved: '—',
        truncationReason: 'CORTEX_STEP_TYPE_CHECKPOINT',
        summary: cleanSummaryText(cp.sessionSummary || cp.summary || cp.userIntent || ''),
      });
    }
  }

  const latestCsm = generatorMetadataList[generatorMetadataList.length - 1]?.chatModel?.chatStartMetadata || {};
  return {
    count: checkpoints.length,
    justCompacted: Boolean(latestCsm.contextWindowMetadata?.truncationReason),
    activeStartStepIndex: Number(latestCsm.startStepIndex || prevStartStep || 0),
    checkpoints: checkpoints.reverse(),
  };
}

export function enrichSubagentsFromParentSteps(
  subagents = [],
  steps = [],
  breakdownGroups = [],
  parentCascadeId = ''
) {
  const isTreeObj = subagents && !Array.isArray(subagents) && Array.isArray(subagents.items);
  const items = isTreeObj ? subagents.items : Array.isArray(subagents) ? subagents : [];
  if (items.length === 0) return subagents;

  const stepTokensByIndex = new Map();
  for (const grp of Array.isArray(breakdownGroups) ? breakdownGroups : []) {
    if (grp?.type !== 'TOKEN_TYPE_CHAT_MESSAGES') continue;
    for (const ch of Array.isArray(grp.children) ? grp.children : []) {
      const m =
        String(ch?.name || '')
          .trim()
          .match(/^(\d+):/) ||
        String(ch?.name || '')
          .trim()
          .match(/^Step\s+(\d+)\b/i);
      if (m) {
        const idx = Number(m[1]);
        stepTokensByIndex.set(idx, (stepTokensByIndex.get(idx) || 0) + Number(ch.numTokens || 0));
      }
    }
  }

  const hasUserInput = steps.some((st) => st?.type === 'CORTEX_STEP_TYPE_USER_INPUT');
  const spawnById = new Map();
  const swarmSpawnByName = new Map();
  const unlinkedSpawns = [];
  const repliesById = new Map();

  for (let idx = 0; idx < steps.length; idx++) {
    const st = steps[idx];
    if (!st) continue;
    const swarmStep = extractSwarmToolStep(st);
    if (swarmStep?.toolName === 'swarm' && swarmStep.action === 'add' && swarmStep.workerName) {
      const key = swarmStep.workerName.toLowerCase();
      const prev = swarmSpawnByName.get(key);
      swarmSpawnByName.set(key, {
        spawnStepIndex: prev?.spawnStepIndex ?? idx,
        initialPrompt: prev?.initialPrompt || swarmStep.initialPrompt || '',
        spawnTokens: (prev?.spawnTokens || 0) + (stepTokensByIndex.get(idx) || 0),
      });
      continue;
    }
    if (st.type === 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT') {
      const entries = extractInvokeSubagentEntries(st, idx);
      const stepTok = stepTokensByIndex.get(idx) || 0;
      const perEntrySpawnTok = entries.length > 0 ? Math.round(stepTok / entries.length) : 0;
      for (const entry of entries) {
        const record = { ...entry, spawnTokens: perEntrySpawnTok };
        if (entry.conversationId) {
          spawnById.set(entry.conversationId, record);
        } else {
          unlinkedSpawns.push(record);
        }
      }
    } else if (st.type === 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE') {
      // In a subagent trajectory (no USER_INPUT), step 0 is the incoming task prompt from its parent, not a child reply
      if (!hasUserInput && idx === 0) continue;
      const msg = parseInterAgentMessage(st.systemMessage?.message || st.systemMessage?.content || '');
      if (msg?.sender) {
        if (!repliesById.has(msg.sender)) {
          repliesById.set(msg.sender, { indices: [], tokens: 0 });
        }
        const bucket = repliesById.get(msg.sender);
        bucket.indices.push(idx);
        bucket.tokens += stepTokensByIndex.get(idx) || 0;
      }
    }
  }

  const enrichedItems = items.map((sa) => {
    const id = sa?.cascadeId || '';
    const belongsToParent =
      !parentCascadeId || !sa?.parentConversationId || sa.parentConversationId === parentCascadeId;
    if (!belongsToParent) return sa;

    let spawn = spawnById.get(id) || null;
    if (!spawn) {
      const swarmHandle = String(sa?.role || sa?.title || '').replace(/^@/, '').trim().toLowerCase();
      if (swarmHandle && swarmSpawnByName.has(swarmHandle)) {
        spawn = swarmSpawnByName.get(swarmHandle);
      }
    }
    if (!spawn && sa?.spawnStepIndex == null && unlinkedSpawns.length > 0) {
      const matchIdx = unlinkedSpawns.findIndex(
        (u) =>
          u.typeName.toLowerCase() === String(sa?.typeName || '').toLowerCase() &&
          (!u.role || u.role.toLowerCase() === String(sa?.role || '').toLowerCase())
      );
      if (matchIdx >= 0) {
        spawn = unlinkedSpawns.splice(matchIdx, 1)[0];
      }
    }
    const replies = repliesById.get(id);
    const spawnStepIndex = spawn?.spawnStepIndex ?? sa?.spawnStepIndex ?? null;
    const initialPrompt = spawn?.initialPrompt || sa?.initialPrompt || '';
    const replyStepIndices = replies?.indices?.length
      ? replies.indices
      : Array.isArray(sa?.replyStepIndices)
      ? sa.replyStepIndices
      : [];
    const computedTokens = (spawn?.spawnTokens || 0) + (replies?.tokens || 0);
    const parentContextTokens = computedTokens > 0 ? computedTokens : Number(sa?.parentContextTokens || 0);

    return {
      ...sa,
      spawnStepIndex,
      spawnStepRef: spawnStepIndex != null ? `#${spawnStepIndex}` : sa?.spawnStepRef || '',
      initialPrompt,
      promptPreview: formatPromptPreview(initialPrompt) || sa?.promptPreview || '',
      replyStepIndices,
      parentContextTokens,
      formattedParentContextTokens:
        parentContextTokens > 0 ? formatTokenCount(parentContextTokens) : '',
    };
  });

  if (!isTreeObj) return enrichedItems;

  const totalParentTokens = enrichedItems.reduce(
    (sum, item) => sum + (Number(item.parentContextTokens) || 0),
    0
  );
  return {
    ...subagents,
    parentContextTokens: totalParentTokens,
    formattedParentContextTokens:
      totalParentTokens > 0 ? formatTokenCount(totalParentTokens) : '',
    items: enrichedItems,
  };
}

const SKILL_INJECTION_COMMENT_RE =
  /<!--\s*(?:skillInjection|antigravity-skill-router|skill-router-telemetry):\s*(\{[\s\S]{1,4096}?\})\s*-->/g;
const SKILL_MARKER_HINT_RE = /skillInjection|antigravity-skill-router|skill-router-telemetry/;
const MAX_SKILL_SCAN_CHARS = 65536;

function collectStepTextCandidates(st) {
  if (!st) return [];
  if (typeof st === 'string') return SKILL_MARKER_HINT_RE.test(st) ? [st] : [];
  if (typeof st !== 'object') return [];
  const itemTexts = Array.isArray(st.userInput?.items)
    ? st.userInput.items.map((it) => it?.text).filter((t) => typeof t === 'string')
    : [];
  const rawList = [
    st.content,
    st.additionalContext,
    st.hookSpecificOutput?.additionalContext,
    st.metadata?.hookSpecificOutput?.additionalContext,
    st.userInput?.userResponse,
    st.userInput?.content,
    ...itemTexts,
    st.systemMessage?.message,
    st.systemMessage?.content,
    st.toolResult?.content,
  ].filter((val) => typeof val === 'string' && SKILL_MARKER_HINT_RE.test(val));
  return [...new Set(rawList)];
}

export function extractSkillInjectionMetrics(steps = []) {
  const injections = [];
  let totalInjectedBytes = 0;
  const list = Array.isArray(steps) ? steps : [];

  for (let idx = 0; idx < list.length; idx++) {
    const st = list[idx];
    const stepIndex = typeof st?.stepIndex === 'number' ? st.stepIndex : idx;
    const candidates = collectStepTextCandidates(st);
    for (const rawText of candidates) {
      const bounded =
        rawText.length <= MAX_SKILL_SCAN_CHARS * 2
          ? rawText
          : `${rawText.slice(0, MAX_SKILL_SCAN_CHARS)}\n${rawText.slice(-MAX_SKILL_SCAN_CHARS)}`;
      const matcher = new RegExp(SKILL_INJECTION_COMMENT_RE.source, 'g');
      let match;
      let fallbackBytes = null;
      while ((match = matcher.exec(bounded)) !== null) {
        let parsed;
        try {
          parsed = JSON.parse(match[1]);
        } catch {
          continue;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const hookEvent =
          typeof parsed.hookEvent === 'string' && parsed.hookEvent.trim()
            ? parsed.hookEvent.trim()
            : 'PreToolUse';
        const injectedSkills = Array.isArray(parsed.injectedSkills)
          ? parsed.injectedSkills.map(String)
          : Array.isArray(parsed.routedSkills)
          ? parsed.routedSkills.map(String)
          : Array.isArray(parsed.skills)
          ? parsed.skills.map(String)
          : [];
        const droppedByCap = Array.isArray(parsed.droppedByCap) ? parsed.droppedByCap.map(String) : [];
        const droppedByBudget = Array.isArray(parsed.droppedByBudget) ? parsed.droppedByBudget.map(String) : [];
        const rawBytes = parsed.totalBytes ?? parsed.bytes ?? parsed.bytesInjected;
        const numBytes =
          typeof rawBytes === 'number' || (typeof rawBytes === 'string' && rawBytes.trim() !== '')
            ? Number(rawBytes)
            : NaN;
        const bytes =
          Number.isFinite(numBytes) && numBytes >= 0
            ? Math.round(numBytes)
            : fallbackBytes === null
            ? (fallbackBytes = Buffer.byteLength(
                bounded.replace(SKILL_INJECTION_COMMENT_RE, '').trim(),
                'utf8'
              ))
            : 0;
        totalInjectedBytes += bytes;
        injections.push({
          stepIndex,
          hookEvent,
          injectedSkills,
          droppedByCap,
          droppedByBudget,
          bytes,
        });
      }
    }
  }

  const estimatedTokens = totalInjectedBytes > 0 ? Math.round(totalInjectedBytes * 0.28) : 0;
  return {
    totalInjectedBytes,
    estimatedTokens,
    injections,
  };
}

export function extractTopCulprits(groups = [], steps = [], subagents = null) {
  const promptSections = [];
  const chatSteps = [];
  let skillsUsedTokens = 0;
  let rulesUsedTokens = 0;
  let promptTotalTokens = 0;
  const subagentLookup = buildSpawnedSubagentLookup(steps, subagents);
  const skillInjections = extractSkillInjectionMetrics(steps);

  const promptByNorm = new Map();
  for (const grp of groups) {
    const promptEntries = getPromptBreakdownEntries(grp);
    if (promptEntries) {
      for (const entry of promptEntries) {
        const { name, norm, tokens, isSkills, isRules, customizationScope } = entry;
        if (isSkills) skillsUsedTokens += tokens;
        if (isRules) rulesUsedTokens += tokens;
        if (tokens > 0) {
          promptTotalTokens += tokens;
          const prev = promptByNorm.get(norm);
          if (prev) {
            prev.tokens += tokens;
            prev.formattedTokens = formatTokenCount(prev.tokens);
            if (customizationScope && !prev.customizationScope) {
              prev.customizationScope = customizationScope;
            }
          } else {
            const item = {
              name,
              label: formatPromptSectionLabel(name),
              tokens,
              formattedTokens: formatTokenCount(tokens),
              ...(customizationScope ? { customizationScope } : {}),
            };
            promptByNorm.set(norm, item);
            promptSections.push(item);
          }
        }
      }
    } else if (grp.type === 'TOKEN_TYPE_CHAT_MESSAGES') {
      const children = Array.isArray(grp.children) ? grp.children : [];
      for (const ch of children) {
        const tokens = Number(ch.numTokens || 0);
        if (tokens > 0) {
          const desc = describeChatStep(String(ch.name || 'Step'), steps, subagentLookup);
          chatSteps.push({
            ...desc,
            tokens,
            formattedTokens: formatTokenCount(tokens),
          });
        }
      }
    }
  }

  promptSections.sort((a, b) => b.tokens - a.tokens);
  chatSteps.sort((a, b) => b.tokens - a.tokens);
  const topStepsSlice = chatSteps.slice(0, 5);
  const topPromptSlice = promptSections.slice(0, 6);
  const maxStepTok = topStepsSlice[0]?.tokens || 1;
  const maxPromptTok = topPromptSlice[0]?.tokens || 1;
  const topStepsTokens = topStepsSlice.reduce((s, x) => s + x.tokens, 0);

  return {
    skillsUsedTokens,
    rulesUsedTokens,
    skillInjections,
    culprits: {
      topStepsTokens,
      formattedTopStepsTokens: topStepsTokens > 0 ? `${formatTokenCount(topStepsTokens)} top ${topStepsSlice.length}` : '',
      promptTotalTokens,
      formattedPromptTotalTokens: formatTokenCount(promptTotalTokens),
      topChatSteps: topStepsSlice.map((s) => ({
        ...s,
        barPct: Math.max(4, Math.round((s.tokens / maxStepTok) * 100)),
      })),
      promptSections: topPromptSlice.map((p) => ({
        ...p,
        barPct: Math.max(4, Math.round((p.tokens / maxPromptTok) * 100)),
      })),
      skillInjections,
    },
  };
}
