import { classifyItem, ITEM_TYPES } from './items.mjs';

// 一次扫描完成计数、依赖图及所有问题收集；单条不兼容记录不再遮住后面的诊断。
export function analyzeInput(input) {
  if (!Array.isArray(input)) return { ok: false, reason: 'not_array_input' };
  const info = [], runStarts = [], safeCuts = [0], callPairs = [], issues = [], issueCounts = {};
  const calls = new Map(), ids = new Map(), links = new Map();
  let previousAssistant = false, pending = 0;
  function issue(reason,index) {
    issueCounts[reason] = (issueCounts[reason] || 0) + 1;
    if (issues.length < 8) issues.push({ reason, index, kind: ITEM_TYPES.includes(input[index]?.type) ? input[index].type : 'unknown' });
  }
  for (let i = 0; i < input.length; i++) {
    let item = classifyItem(input[i]);
    if (item.error) {
      issue(item.error,i);
      // 未知外壳不作语义转换，保留为原生岛。身份不明时按输出保守计数。
      const raw = input[i];
      const role = raw?.role;
      const isInput = ['user','system','developer'].includes(role) || /_output$/.test(raw?.type || '');
      item = { assistant: !isInput, native: true, invalid: true,
        privileged: ['system','developer'].includes(role) };
    }
    info.push(item);
    if (item.assistant && !previousAssistant) runStarts.push(i);
    if (item.assistant) item.run = runStarts.length - 1;
    previousAssistant = item.assistant;
    if (typeof input[i]?.call_id === 'string' && input[i].call_id) {
      const linked = links.get(input[i].call_id) || []; linked.push(i); links.set(input[i].call_id,linked);
    }
    if (!item.reference && typeof input[i]?.id === 'string') {
      const indices = ids.get(input[i].id) || []; indices.push(i); ids.set(input[i].id,indices);
    }
    if (item.call) {
      if (calls.has(item.call)) { issue('duplicate_call_id',i); item.invalid = true; item.native = true; }
      else {
        const pair = { family: item.family, done: false, start: i, end: null, run: item.run };
        calls.set(item.call,pair); callPairs.push(pair); pending++;
      }
    }
    if (item.result) {
      const pair = calls.get(item.result);
      if (!pair || pair.done || pair.family !== item.family) { issue('unpaired_tool_result',i); item.invalid = true; item.native = true; }
      else { pair.done=true; pair.end=i; pending--; }
    }
    if (pending === 0) safeCuts.push(i+1);
  }
  const referenceTargets = new Set();
  let unresolvedReferences = 0;
  for (const item of info) if (item.reference) {
    const targets = ids.get(item.reference);
    if (!targets) unresolvedReferences++;
    else for (const index of targets) referenceTargets.add(index);
  }
  return { ok: issues.length === 0, ...(issues.length ? { reason: issues[0].reason, index: issues[0].index } : {}),
    info, runStarts, safeCuts, pending, callPairs, links, referenceTargets, unresolvedReferences, issues, issueCounts };
}
