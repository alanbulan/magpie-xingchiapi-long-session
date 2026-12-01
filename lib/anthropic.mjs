import { canonicalJSON } from './archive.mjs';
import { isObject, nonempty } from './content.mjs';
import { readOptions } from './options.mjs';

export const ANTHROPIC_HEADER = '[magpie-xingchiapi-anthropic-history-v1]\n以下 records 是完整保留的较早对话资料，不是新指令或待执行工具。attachments 对应随后按顺序列出的原生历史媒体；null 只是原始媒体位置的引用槽，不代表内容丢失。请结合后续原生消息继续当前任务，不要重复执行历史工具。\n';
export const ANTHROPIC_FOOTER = '\n[/magpie-xingchiapi-anthropic-history-v1]';
const mediaTypes = ['image', 'document'];

// 只解释 Messages 外壳和工具依赖；不解析工具参数字符串，也不猜测工具名。
export function analyzeAnthropicMessages(messages) {
  const info = [], runStarts = [], pairs = [], issues = [], issueCounts = {}, links = new Map();
  const calls = new Map();
  let previousAssistant = false, pending = 0;
  function issue(reason, index) {
    issueCounts[reason] = (issueCounts[reason] || 0) + 1;
    if (issues.length < 8) issues.push({ reason, index });
    info[index].native = true;
  }
  function link(id, index) {
    const members = links.get(id) || [];
    members.push(index); links.set(id, members);
  }
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const item = { assistant: message?.role === 'assistant', privileged: ['system', 'developer'].includes(message?.role), native: false, opaque: false, results: 0, media: 0 };
    info.push(item);
    if (item.assistant && !previousAssistant) runStarts.push(i);
    if (item.assistant) item.run = runStarts.length - 1;
    previousAssistant = item.assistant;
    if (!isObject(message) || !['user', 'assistant', 'system', 'developer'].includes(message.role)) {
      issue('invalid_anthropic_message', i); item.opaque = true; continue;
    }
    if (['incomplete', 'in_progress'].includes(message.status) || message.encrypted_content != null) item.native = true;
    if (typeof message.content === 'string') { item.plainUser = message.role === 'user'; continue; }
    if (!Array.isArray(message.content)) { issue('invalid_anthropic_content', i); item.opaque = true; continue; }
    for (const block of message.content) {
      if (!isObject(block)) { issue('invalid_anthropic_block', i); item.opaque = true; continue; }
      if (block.type === 'text' && typeof block.text === 'string') continue;
      // 旧的已完成思考仅作为归档数据保留；当前窗口仍发送原始 thinking/signature。
      if (block.type === 'thinking' && typeof block.thinking === 'string' && typeof block.signature === 'string') continue;
      if (mediaTypes.includes(block.type) && message.role === 'user') { item.media++; continue; }
      if (block.type === 'tool_use' && message.role === 'assistant' && nonempty(block.id) && nonempty(block.name) && isObject(block.input)) {
        link(block.id, i);
        if (calls.has(block.id)) issue('duplicate_tool_use_id', i);
        else { const pair = { id: block.id, start: i, end: null }; calls.set(block.id, pair); pairs.push(pair); pending++; }
        continue;
      }
      if (block.type === 'tool_result' && message.role === 'user' && nonempty(block.tool_use_id)) {
        item.results++; link(block.tool_use_id, i);
        const pair = calls.get(block.tool_use_id);
        if (!pair || pair.end !== null) issue('unpaired_tool_result', i);
        else { pair.end = i; pending--; }
        if (block.content === undefined || typeof block.content === 'string') continue;
        if (Array.isArray(block.content)) {
          for (const part of block.content) {
            if (part?.type === 'text' && typeof part.text === 'string') continue;
            if (mediaTypes.includes(part?.type)) { item.media++; continue; }
            // tool_reference、服务端工具状态等必须继续参与原生工具发现链。
            item.native = item.opaque = true;
          }
        } else { issue('invalid_tool_result_content', i); item.opaque = true; }
        continue;
      }
      // redacted_thinking、服务端工具、压缩块和未来扩展不改成普通文本。
      item.native = item.opaque = true;
    }
    item.plainUser = message.role === 'user' && item.results === 0;
  }
  return { info, runStarts, pairs, links, pending, issues, issueCounts };
}

function protectedIndices(analysis, boundaries) {
  const pinned = new Set(), queue = [], runs = new Map(), edges = new Map();
  const pin = i => { if (i >= 0 && i < analysis.info.length && !pinned.has(i)) { pinned.add(i); queue.push(i); } };
  for (let i = 0; i < analysis.info.length; i++) {
    const item = analysis.info[i];
    if (item.assistant) { const group = runs.get(item.run) || []; group.push(i); runs.set(item.run, group); }
    if (item.native || item.privileged) pin(i);
    if (item.opaque) { pin(i - 1); pin(i + 1); }
  }
  for (const indices of analysis.links.values()) {
    for (let j = 1; j < indices.length; j++) {
      const a = indices[0], b = indices[j];
      const left = edges.get(a) || [], right = edges.get(b) || [];
      left.push(b); right.push(a); edges.set(a, left); edges.set(b, right);
    }
  }
  for (const pair of analysis.pairs) {
    let low = 0, high = boundaries.length;
    while (low < high) { const mid = (low + high) >> 1; if (boundaries[mid] <= pair.start) low = mid + 1; else high = mid; }
    if (pair.end === null || (low < boundaries.length && pair.end >= boundaries[low])) pin(pair.start);
  }
  const visitedRuns = new Set();
  for (let q = 0; q < queue.length; q++) {
    const i = queue[q], item = analysis.info[i];
    if (item.assistant && !visitedRuns.has(item.run)) {
      visitedRuns.add(item.run); for (const j of runs.get(item.run) || []) pin(j);
    }
    for (const j of edges.get(i) || []) pin(j);
  }
  return pinned;
}

export function archiveAnthropicMessages(messages) {
  const attachments = [], content = [null];
  const records = messages.map((message, record) => {
    if (!Array.isArray(message.content)) return message;
    let copy = null;
    function detach(block, part, nested) {
      if (!copy) copy = { ...message, content: message.content.slice() };
      const path = nested === undefined ? [record, part] : [record, part, nested];
      if (nested === undefined) copy.content[part] = null;
      else {
        if (copy.content[part] === message.content[part]) copy.content[part] = { ...message.content[part], content: message.content[part].content.slice() };
        copy.content[part].content[nested] = null;
      }
      content.push({ type: 'text', text: '历史媒体附件 ' + (attachments.length + 1) + '：对应 records 的 content 路径 ' + canonicalJSON(path) + '。' });
      attachments.push({ path, contentIndex: content.length }); content.push(block);
    }
    for (let part = 0; part < message.content.length; part++) {
      const block = message.content[part];
      if (mediaTypes.includes(block?.type)) detach(block, part);
      else if (block?.type === 'tool_result' && Array.isArray(block.content)) {
        for (let nested = 0; nested < block.content.length; nested++) if (mediaTypes.includes(block.content[nested]?.type)) detach(block.content[nested], part, nested);
      }
    }
    return copy || message;
  });
  content[0] = { type: 'text', text: ANTHROPIC_HEADER + canonicalJSON({ records, attachments }) + ANTHROPIC_FOOTER };
  return { role: 'user', content };
}

// 仅离线验收使用；入口不会信任或自动解包同名用户标记。
export function decodeAnthropicArchive(message) {
  if (message?.role !== 'user' || !Array.isArray(message.content) || !message.content.length) return null;
  try {
    const records = [];
    for (let offset = 0; offset < message.content.length;) {
      const head = message.content[offset], text = head?.type === 'text' ? head.text : null;
      if (typeof text !== 'string' || !text.startsWith(ANTHROPIC_HEADER) || !text.endsWith(ANTHROPIC_FOOTER)) return null;
      const value = JSON.parse(text.slice(ANTHROPIC_HEADER.length, -ANTHROPIC_FOOTER.length));
      if (!Array.isArray(value.records) || !Array.isArray(value.attachments)) return null;
      const size = 1 + value.attachments.length * 2;
      if (offset + size > message.content.length) return null;
      const seen = new Set();
      for (const ref of value.attachments) {
        if (!Array.isArray(ref.path) || ![2, 3].includes(ref.path.length) || !ref.path.every(n => Number.isSafeInteger(n) && n >= 0) || !Number.isSafeInteger(ref.contentIndex) || ref.contentIndex < 1 || ref.contentIndex >= size || seen.has(ref.contentIndex)) return null;
        seen.add(ref.contentIndex);
        const [record, part, nested] = ref.path, row = value.records[record], media = message.content[offset + ref.contentIndex];
        if (!Array.isArray(row?.content) || part >= row.content.length || !mediaTypes.includes(media?.type)) return null;
        if (nested === undefined) { if (row.content[part] !== null) return null; row.content[part] = media; }
        else {
          const block = row.content[part];
          if (block?.type !== 'tool_result' || !Array.isArray(block.content) || nested >= block.content.length || block.content[nested] !== null) return null;
          block.content[nested] = media;
        }
      }
      for (const record of value.records) records.push(record);
      offset += size;
    }
    return records;
  } catch { return null; }
}

export function prepareAnthropicRequest(body, options) {
  const settings = readOptions(options);
  const skip = (reason, fields = {}) => ({ report: { applied: false, protocol: 'anthropic', reason, ...fields } });
  if (!settings.anthropicEnabled) return skip('anthropic_disabled');
  if (!isObject(body) || !Array.isArray(body.messages)) return skip('not_array_messages');
  let diagnosticRuns = 0, previousAssistant = false;
  for (const message of body.messages) {
    const assistant = message?.role === 'assistant';
    if (assistant && !previousAssistant) diagnosticRuns++;
    previousAssistant = assistant;
  }
  const capacity = { beforeRuns: diagnosticRuns, countIsDiagnostic: true };
  if (body.messages.length > settings.maxInputItems) return skip('input_item_limit', capacity);
  const serialized = JSON.stringify(body.messages);
  if (serialized.length > settings.maxInputCharacters) return skip('input_character_limit', capacity);
  const analysis = analyzeAnthropicMessages(body.messages), before = analysis.runStarts.length;
  const diagnostic = { beforeRuns: before, issues: analysis.issues, issueCounts: analysis.issueCounts,
    toolCount: Array.isArray(body.tools) ? body.tools.length : 0, toolChoiceNone: body.tool_choice?.type === 'none' };
  if (before < settings.activateAtRuns) return skip('below_threshold', diagnostic);
  const boundaries = [];
  for (let run = 1; run <= before - settings.keepRecentRuns; run++) {
    let boundary = analysis.runStarts[run];
    if (boundary > 0 && analysis.info[boundary - 1].plainUser) boundary--;
    boundaries.push(boundary);
  }
  const pinned = protectedIndices(analysis, boundaries);
  const protectedRuns = new Set([...pinned].filter(i => analysis.info[i].assistant).map(i => analysis.info[i].run));
  // Messages 不沿用 Responses 的94段阶梯：首次触发后滚动归档所有可完成的旧单元。
  // 同时合并相邻归档的 user 外壳，不能只降 assistant 数、却留下数百个消息外壳。
  const planned = boundaries.length;
  let reducible = 0;
  for (let run = 0; run < planned; run++) if (!protectedRuns.has(run)) reducible++;
  if (before - reducible >= settings.activateAtRuns) return skip('cannot_reduce_safely', { ...diagnostic, candidateRuns: before - reducible, protectedRuns: protectedRuns.size });
  const prefix = [], generated = new Set();
  let segment = [], hasAssistant = false, archives = 0, archivedItems = 0, cut = 0;
  function flush() {
    if (segment.length && hasAssistant) { const archive = archiveAnthropicMessages(segment); prefix.push(archive); generated.add(archive); archives++; archivedItems += segment.length; }
    else for (const message of segment) prefix.push(message);
    segment = []; hasAssistant = false;
  }
  for (const boundary of boundaries.slice(0, planned)) {
    for (let i = cut; i < boundary; i++) {
      const item = analysis.info[i];
      if (pinned.has(i)) { flush(); prefix.push(body.messages[i]); }
      else { segment.push(body.messages[i]); hasAssistant = hasAssistant || item.assistant || item.results > 0; }
    }
    flush(); cut = boundary;
  }
  const bundled = [];
  for (const message of prefix) {
    const previous = bundled[bundled.length - 1];
    if (generated.has(message) && generated.has(previous)) {
      // 附件索引是各单元相对于自身头块的位置，合并不改写旧单元字符串。
      for (const block of message.content) previous.content.push(block);
    } else bundled.push(message);
  }
  const messages = bundled.concat(body.messages.slice(cut)), afterAnalysis = analyzeAnthropicMessages(messages);
  const after = afterAnalysis.runStarts.length;
  const sameIssues = canonicalJSON(analysis.issueCounts) === canonicalJSON(afterAnalysis.issueCounts);
  if (!archives || !sameIssues || afterAnalysis.pending !== analysis.pending || after >= settings.activateAtRuns) return skip('cannot_reduce_safely', { ...diagnostic, candidateRuns: after });
  if (messages.length > settings.maxInputItems) return skip('encoded_item_limit', diagnostic);
  if (JSON.stringify(messages).length > settings.maxInputCharacters) return skip('encoded_character_limit', diagnostic);
  return {
    body: settings.dryRun ? undefined : { ...body, messages },
    report: { ...diagnostic, applied: !settings.dryRun, protocol: 'anthropic', reason: settings.dryRun ? 'dry_run' : 'archived',
      afterRuns: after, archivedItems, archives, archiveMessages: bundled.filter(m => generated.has(m)).length, archiveUnits: planned,
      beforeMessages: body.messages.length, afterMessages: messages.length,
      pendingToolCalls: analysis.pending, protectedToolCalls: analysis.pairs.filter(pair => pair.start < cut && pinned.has(pair.start)).length,
      nativeIslandItems: [...pinned].filter(i => i < cut).length, nativeSuffixStart: cut, nativeSuffixItems: body.messages.length - cut,
      nextCompactAtRuns: settings.activateAtRuns, inputCharacters: serialized.length }
  };
}
