import { archiveItems } from './archive.mjs';

export const PROVIDER_ID = 'xingchiapi';
export const DEFAULTS = {
  activateAtRuns: 95,
  keepRecentRuns: 1,
  maxInputItems: 20000,
  maxInputCharacters: 2000000,
  dryRun: false,
  diagnostics: false
};

const numericRanges = {
  activateAtRuns: [2, 99], keepRecentRuns: [1, 32],
  maxInputItems: [100, 100000], maxInputCharacters: [10000, 4000000]
};
const knownTypes = ['message', 'agent_message', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output', 'reasoning', 'compaction', 'web_search_call', 'tool_search_call', 'tool_search_output'];

function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

export function readOptions(value) {
  if (value !== undefined && !object(value)) throw new Error('星辰长会话：options 必须是对象');
  const supplied = value || {};
  for (const key of Object.keys(supplied)) {
    if (!Object.hasOwn(DEFAULTS, key)) throw new Error('星辰长会话：未知配置项 ' + key);
  }
  const result = { ...DEFAULTS, ...supplied };
  for (const key of Object.keys(numericRanges)) {
    const [min, max] = numericRanges[key];
    if (!Number.isInteger(result[key]) || result[key] < min || result[key] > max) {
      throw new Error('星辰长会话：' + key + ' 必须是 ' + min + '–' + max + ' 的整数');
    }
  }
  if (result.keepRecentRuns >= result.activateAtRuns) throw new Error('星辰长会话：keepRecentRuns 必须小于 activateAtRuns');
  for (const key of ['dryRun', 'diagnostics']) {
    if (typeof result[key] !== 'boolean') throw new Error('星辰长会话：' + key + ' 必须是布尔值');
  }
  return result;
}

function textBlocks(value, role) {
  if (typeof value === 'string') return true;
  if (!Array.isArray(value)) return false;
  for (const part of value) {
    if (!object(part)) return false;
    if (part.type === 'refusal' && role === 'assistant' && typeof part.refusal === 'string') continue;
    if (!['input_text', 'output_text'].includes(part.type) || typeof part.text !== 'string') return false;
    // 即使文本块带有协议扩展字段，也在 JSON 归档中完整保存。
  }
  return true;
}

function multimodalToolBlocks(value) {
  if (!Array.isArray(value)) return false;
  let multimodal = false;
  for (const part of value) {
    if (!object(part)) return false;
    if (['input_image', 'input_file'].includes(part.type)) {
      multimodal = true;
    } else if (!['input_text', 'output_text'].includes(part.type) || typeof part.text !== 'string') {
      return false;
    }
  }
  return multimodal;
}

function classify(item) {
  if (!object(item)) return { error: 'unsupported_item' };
  const type = item.type || (typeof item.role === 'string' ? 'message' : '');
  if (!knownTypes.includes(type)) return { error: 'unsupported_item' };
  if (type === 'message') {
    if (!['assistant', 'user', 'system', 'developer'].includes(item.role)) return { error: 'unsupported_role' };
    let native = false;
    if (!textBlocks(item.content, item.role)) {
      // 图像/文件仍作为原生多模态消息留在原位置，不把 URL/Base64 当文字归档。
      if (item.role !== 'user' || !Array.isArray(item.content) || !item.content.every(part => object(part) &&
        (['input_image', 'input_file'].includes(part.type) || (part.type === 'input_text' && typeof part.text === 'string')))) return { error: 'non_text_content' };
      native = true;
    }
    return { assistant: item.role === 'assistant', privileged: ['system', 'developer'].includes(item.role), plainUser: item.role === 'user', native };
  }
  if (type === 'agent_message') {
    if (typeof item.author !== 'string' || !item.author.trim() ||
        typeof item.recipient !== 'string' || !item.recipient.trim() ||
        !textBlocks(item.content, 'user')) return { error: 'invalid_agent_message' };
    // 子代理来信是输入边界，不是主代理的输出。当前来信原生保留，
    // 旧来信连同 author/recipient/扩展字段按原顺序完整归档。
    return { assistant: false, plainUser: true };
  }
  if (type === 'compaction') {
    if (typeof item.encrypted_content !== 'string' || !item.encrypted_content) return { error: 'invalid_compaction' };
    return { assistant: false, native: true };
  }
  if (type === 'reasoning') {
    // 旧轮 opaque 字段随整个原始记录归档为数据，不做解码；当前原生后缀不动。
    // 归档数据不能替代原生加密推理状态，不能声称协议语义完全等价。
    if (item.encrypted_content !== undefined && typeof item.encrypted_content !== 'string') return { error: 'unsupported_reasoning' };
    if (item.summary !== undefined && (!Array.isArray(item.summary) || item.summary.some(x =>
      !object(x) || x.type !== 'summary_text' || typeof x.text !== 'string'))) return { error: 'unsupported_reasoning' };
    return { assistant: true };
  }
  if (type === 'web_search_call') {
    if (!['in_progress', 'completed', 'incomplete', 'failed'].includes(item.status) ||
        !object(item.action) || !['search', 'open_page', 'find_in_page'].includes(item.action.type)) return { error: 'invalid_hosted_tool' };
    // 搜索执行及来源状态保留原生，不能假装已重新执行或重建搜索结果。
    return { assistant: true, native: true };
  }
  if (type === 'tool_search_call' || type === 'tool_search_output') {
    if (!['client', 'server'].includes(item.execution) ||
        !['in_progress', 'completed', 'incomplete', 'failed'].includes(item.status) ||
        typeof item.call_id !== 'string' || !item.call_id) return { error: 'invalid_hosted_tool' };
    if (type === 'tool_search_call') {
      if (!object(item.arguments)) return { error: 'invalid_hosted_tool' };
      return { assistant: true, native: true, call: item.call_id, family: 'tool_search' };
    }
    if (!Array.isArray(item.tools) || !item.tools.every(tool => object(tool) && ['function', 'namespace'].includes(tool.type))) return { error: 'invalid_hosted_tool' };
    // 已发现工具的定义可能供后面的调用使用，不能只留在普通历史文本中。
    return { assistant: false, native: true, result: item.call_id, family: 'tool_search' };
  }
  // 原站也接收具名的附加上下文输出：例如 compact 后注入的 Goal 目标。
  // 它有 fco_ ID、name 和 namespace，但没有 call_id，并非待配对工具结果。
  // 保持整个记录原生，绝不补造调用；有 call_id 字段的记录仍按真实工具配对。
  if (type === 'function_call_output' && !Object.hasOwn(item, 'call_id') &&
      typeof item.id === 'string' && /^fco_[A-Za-z0-9_-]+$/.test(item.id) &&
      typeof item.name === 'string' && item.name.trim() &&
      typeof item.namespace === 'string' && item.namespace.trim()) {
    if (!textBlocks(item.output, 'user')) return { error: 'non_text_tool_output' };
    return { assistant: false, native: true, contextOutput: true };
  }
  const call = type === 'function_call' || type === 'custom_tool_call';
  if (typeof item.call_id !== 'string' || !item.call_id) return { error: 'missing_call_id' };
  if (call) {
    const argument = type === 'function_call' ? item.arguments : item.input;
    if (typeof item.name !== 'string' || !item.name || typeof argument !== 'string') return { error: 'invalid_tool_call' };
    return { assistant: true, call: item.call_id, family: type };
  }
  const text = textBlocks(item.output, 'user');
  const multimodal = !text && multimodalToolBlocks(item.output);
  if (!text && !multimodal) return { error: 'non_text_tool_output' };
  // 图片/文件不能编码成普通JSON文字；结果本身和它关联的完整输出段都保留原生。
  return { assistant: false, result: item.call_id, family: type.slice(0, -7), native: multimodal, multimodalOutput: multimodal };
}

// 按参考资料的规则计数；这是结构诊断，不是服务端承诺。
export function analyzeInput(input) {
  const info = [];
  const runStarts = [];
  const safeCuts = [0];
  const calls = new Map();
  const callPairs = [];
  let previousAssistant = false;
  let pending = 0;
  for (let i = 0; i < input.length; i++) {
    const itemInfo = classify(input[i]);
    if (itemInfo.error) return { ok: false, reason: itemInfo.error, index: i };
    info.push(itemInfo);
    if (itemInfo.assistant && !previousAssistant) runStarts.push(i);
    if (itemInfo.assistant) itemInfo.run = runStarts.length - 1;
    previousAssistant = itemInfo.assistant;
    if (itemInfo.call) {
      if (calls.has(itemInfo.call)) return { ok: false, reason: 'duplicate_call_id', index: i };
      const pair = { family: itemInfo.family, done: false, start: i, end: null, run: itemInfo.run };
      calls.set(itemInfo.call, pair);
      callPairs.push(pair);
      pending++;
    }
    if (itemInfo.result) {
      const match = calls.get(itemInfo.result);
      if (!match || match.done || match.family !== itemInfo.family) return { ok: false, reason: 'unpaired_tool_result', index: i };
      match.done = true;
      match.end = i;
      pending--;
    }
    if (pending === 0) safeCuts.push(i + 1);
  }
  return { ok: true, info, runStarts, safeCuts, pending, callPairs };
}

function report(reason, extra) { return { applied: false, reason, ...extra }; }

// 仅在校验失败时诊断风险；未知项作为边界，绝不据此决定如何改写。
// 继续观察后面的已知输出段，避免早期未知项掩盖高轮数旁路。
function observedRuns(input) {
  let count = 0;
  let previousAssistant = false;
  for (const item of input) {
    const assistant = object(item) && (
      ((item.type === 'message' || !item.type) && item.role === 'assistant') ||
      ['reasoning', 'function_call', 'custom_tool_call', 'web_search_call', 'tool_search_call'].includes(item.type));
    if (assistant && !previousAssistant) count++;
    previousAssistant = assistant;
  }
  return count;
}

function nativeProtection(analysis, boundaries) {
  const cut = boundaries[boundaries.length - 1];
  const groups = new Set();
  for (let i = 0; i < cut; i++) {
    const info = analysis.info[i];
    if (info.native && info.assistant) groups.add(info.run);
  }
  for (const pair of analysis.callPairs) {
    if (pair.start >= cut) continue;
    // 多模态结果与其调用必须成对保留；同段的文本、reasoning及并行调用也不能拆开。
    if (pair.end !== null && analysis.info[pair.end].multimodalOutput) groups.add(pair.run);
    // 跨任一固定批次的调用都保持原生；晚到的结果也不会使旧批次重写。
    let low = 0, high = boundaries.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (boundaries[mid] <= pair.start) low = mid + 1;
      else high = mid;
    }
    if (low < boundaries.length && (pair.end === null || pair.end >= boundaries[low])) groups.add(pair.run);
  }
  const indices = new Set();
  for (let i = 0; i < cut; i++) {
    if (analysis.info[i].assistant && groups.has(analysis.info[i].run)) indices.add(i);
  }
  let calls = 0;
  for (const pair of analysis.callPairs) {
    if (pair.start < cut && groups.has(pair.run)) {
      calls++;
      if (pair.end !== null && pair.end < cut) indices.add(pair.end);
    }
  }
  return { indices, calls };
}

export function prepareRequest(body, options) {
  const settings = readOptions(options);
  if (!object(body)) return { report: report('invalid_body') };
  if (body.previous_response_id || body.conversation) return { report: report('requires_full_history') };
  if (!Array.isArray(body.input)) return { report: report('not_array_input') };
  if (body.input.length > settings.maxInputItems) return { report: report('input_item_limit') };
  const serialized = JSON.stringify(body.input);
  if (serialized.length > settings.maxInputCharacters) return { report: report('input_character_limit', { beforeRuns: observedRuns(body.input), countIsDiagnostic: true }) };
  const analysis = analyzeInput(body.input);
  if (!analysis.ok) return { report: report(analysis.reason, { index: analysis.index, beforeRuns: observedRuns(body.input), countIsDiagnostic: true }) };
  const before = analysis.runStarts.length;
  if (before < settings.activateAtRuns) return { report: report('below_threshold', { beforeRuns: before }) };

  // 固定批次：默认第 95 段时归档前 94 段，留下当前 1 段。
  // 下一次有效历史再次达到 95 段时再处理下一批；中间不滑动重写旧归档。
  // 每次从完整 input 推导相同的批次，无需按 HTTP 次数计数，也无需磁盘会话状态。
  const batchRuns = settings.activateAtRuns - settings.keepRecentRuns;
  const batches = Math.floor((before - settings.keepRecentRuns) / batchRuns);
  const boundaries = [];
  for (let batch = 1; batch <= batches; batch++) {
    let boundary = analysis.runStarts[batch * batchRuns];
    if (boundary > 0 && analysis.info[boundary - 1].plainUser) boundary--;
    boundaries.push(boundary);
  }
  const protection = nativeProtection(analysis, boundaries);
  const prefix = [];
  let segment = [];
  let hasAssistant = false;
  let archivedItems = 0;
  let archives = 0;
  function flush() {
    if (!segment.length) return;
    if (hasAssistant) {
      prefix.push(archiveItems(segment));
      archivedItems += segment.length;
      archives++;
    } else {
      for (const item of segment) prefix.push(item);
    }
    segment = [];
    hasAssistant = false;
  }
  let cut = 0;
  let completedBatches = 0;
  for (const boundary of boundaries) {
    if (boundary <= cut) continue;
    for (let i = cut; i < boundary; i++) {
      if (analysis.info[i].privileged || analysis.info[i].native || protection.indices.has(i)) {
        flush();
        prefix.push(body.input[i]);
      } else {
        segment.push(body.input[i]);
        hasAssistant = hasAssistant || analysis.info[i].assistant;
      }
    }
    flush();
    cut = boundary;
    completedBatches++;
  }
  if (cut === 0) return { report: report('no_safe_boundary', { beforeRuns: before }) };
  const input = prefix.concat(body.input.slice(cut));
  const afterAnalysis = analyzeInput(input);
  const after = afterAnalysis.ok ? afterAnalysis.runStarts.length : before;
  if (!archives || !afterAnalysis.ok || afterAnalysis.pending !== analysis.pending || after >= settings.activateAtRuns) {
    return { report: report('cannot_reduce_safely', { beforeRuns: before }) };
  }
  const changed = { ...body, input };
  // 二次预算核验，避免归档时 JSON 转义膨胀到宿主可处理范围之外。
  if (JSON.stringify(input).length > settings.maxInputCharacters) {
    return { report: report('encoded_character_limit', { beforeRuns: before }) };
  }
  return {
    body: settings.dryRun ? undefined : changed,
    report: {
      applied: !settings.dryRun,
      reason: settings.dryRun ? 'dry_run' : 'archived',
      beforeRuns: before, afterRuns: after, archivedItems, archives,
      archiveBatches: completedBatches, nextCompactAtRuns: settings.activateAtRuns,
      nativeSuffixStart: cut, nativeSuffixItems: body.input.length - cut,
      pendingToolCalls: analysis.pending, protectedToolCalls: protection.calls,
      nativeIslandItems: protection.indices.size,
      contextToolOutputs: analysis.info.filter(item => item.contextOutput).length,
      multimodalToolOutputs: analysis.info.filter(item => item.multimodalOutput).length
    }
  };
}
