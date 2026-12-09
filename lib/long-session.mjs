import { archiveItems } from './archive.mjs';
import { isObject } from './content.mjs';
import { readOptions } from './options.mjs';
import { analyzeInput } from './analysis.mjs';
import { historyUsage, modelItem, requestKind } from './session.mjs';
export { PROVIDER_ID, PROVIDER_IDS, DEFAULTS, readOptions } from './options.mjs';
export { analyzeInput } from './analysis.mjs';

function report(reason, extra) { return { applied: false, reason, ...extra }; }

function nativeProtection(analysis, boundaries) {
  const cut = boundaries[boundaries.length - 1];
  const groups = new Set(), indices = new Set();
  const pin = i => {
    if (i < 0 || i >= analysis.info.length) return;
    indices.add(i);
    const info = analysis.info[i];
    if (info.assistant) groups.add(info.run);
  };
  for (let i = 0; i < analysis.info.length; i++) {
    const info = analysis.info[i];
    if (info.native || info.privileged || analysis.referenceTargets.has(i)) pin(i);
    // 不认识的外壳与两侧输出段一起保留，不把不透明依赖拆到资料内。
    if (info.invalid || info.opaque) { pin(i-1); pin(i+1); }
  }
  for (const pair of analysis.callPairs) {
    if (pair.start >= cut) continue;
    // 跨任一固定编码单元的调用都保持原生；晚到结果不会使旧单元重写。
    let low = 0, high = boundaries.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (boundaries[mid] <= pair.start) low = mid + 1;
      else high = mid;
    }
    if (low < boundaries.length && (pair.end === null || pair.end >= boundaries[low])) pin(pair.start);
  }
  // 输出段、引用及同 call_id 的记录构成依赖分量；传播到稳定点后再编码。
  // 每个节点/边最多入队一次，避免长历史反复全表扫描。
  const runMembers = new Map(), neighbours = new Map();
  for (let i=0;i<analysis.info.length;i++) if (analysis.info[i].assistant) {
    const run=analysis.info[i].run, list=runMembers.get(run)||[]; list.push(i); runMembers.set(run,list);
  }
  for (const linked of analysis.links.values()) for (const i of linked) neighbours.set(i,linked);
  for (const run of groups) for (const i of runMembers.get(run)||[]) indices.add(i);
  const queue=[...indices], visitedRuns=new Set(), visitedLinks=new Set();
  for (let q=0;q<queue.length;q++) {
    const i=queue[q], info=analysis.info[i];
    const add=j=>{if(!indices.has(j)){indices.add(j);queue.push(j);}};
    if (info.assistant && !visitedRuns.has(info.run)) {
      visitedRuns.add(info.run); for (const j of runMembers.get(info.run)||[]) add(j);
    }
    const linked=neighbours.get(i);
    if (linked && !visitedLinks.has(linked)) { visitedLinks.add(linked); for (const j of linked) add(j); }
  }
  return { indices };
}

export function prepareRequest(body, options) {
  const settings = readOptions(options);
  if (!isObject(body)) return { report: report('invalid_body') };
  if (requestKind(body) !== 'turn') return { report: report('auxiliary_request') };
  if (body.previous_response_id || body.conversation) return { report: report('requires_full_history') };
  if (!Array.isArray(body.input)) return { report: report('not_array_input') };
  const analysis = analyzeInput(body.input);
  const before = analysis.runStarts.length;
  const beforeModelItems = historyUsage(body.input).modelItems;
  const diagnostics = { beforeRuns: before, beforeModelItems, issues: analysis.issues, issueCounts: analysis.issueCounts,
    ...(analysis.ok ? {} : { countIsDiagnostic: true }) };
  if (body.input.length > settings.maxInputItems) return { report: report('input_item_limit', diagnostics) };
  const serialized = JSON.stringify(body.input);
  if (serialized.length > settings.maxInputCharacters) return { report: report('input_character_limit', diagnostics) };
  if (before < settings.activateAtRuns && beforeModelItems < settings.modelItemLimit) {
    return { report: report('below_threshold', { beforeRuns: before, beforeModelItems }) };
  }

  // 固定批次给出常规目标，依赖图给出实际可减少的段数。
  // 每个原始连续段是独立、确定的编码单元，必要时可提前扩展下一批，
  // 不合并重写已经归档的单元，避免原生岛把下一次触发点推迟到100。
  const batchRuns = settings.activateAtRuns - settings.keepRecentRuns;
  const batches = Math.floor((before - settings.keepRecentRuns) / batchRuns);
  const boundaries = [];
  for (let run = 1; run <= before - settings.keepRecentRuns; run++) {
    let boundary = analysis.runStarts[run];
    if (boundary > 0 && analysis.info[boundary - 1].plainUser) boundary--;
    boundaries.push(boundary);
  }
  const protection = nativeProtection(analysis, boundaries);
  const protectedRuns = new Set([...protection.indices].filter(i=>analysis.info[i].assistant).map(i=>analysis.info[i].run));
  const itemsPerRun = new Array(before).fill(0);
  for (let i = 0; i < body.input.length; i++) {
    if (analysis.info[i].assistant && modelItem(body.input[i])) itemsPerRun[analysis.info[i].run]++;
  }
  let plannedRuns = Math.max(0, batches * batchRuns), reducible = 0, reducibleItems = 0;
  for (let run=0;run<plannedRuns;run++) if (!protectedRuns.has(run)) { reducible++; reducibleItems += itemsPerRun[run]; }
  while ((before - reducible >= settings.activateAtRuns || beforeModelItems - reducibleItems >= settings.modelItemLimit) && plannedRuns < boundaries.length) {
    if (!protectedRuns.has(plannedRuns)) { reducible++; reducibleItems += itemsPerRun[plannedRuns]; }
    plannedRuns++;
  }
  if (before - reducible >= settings.activateAtRuns || beforeModelItems - reducibleItems >= settings.modelItemLimit) return { report: report('cannot_reduce_safely', {
    ...diagnostics, candidateRuns: before-reducible, candidateModelItems: beforeModelItems-reducibleItems, protectedRuns: protectedRuns.size
  }) };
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
  for (const boundary of boundaries.slice(0,plannedRuns)) {
    if (boundary <= cut) continue;
    for (let i = cut; i < boundary; i++) {
      if (analysis.info[i].privileged || analysis.info[i].native || protection.indices.has(i)) {
        flush();
        prefix.push(body.input[i]);
      } else {
        segment.push(body.input[i]);
        // 控制消息可能把已完成调用与结果分开；结果也必须编码为历史，
        // 不能因该小段里没有assistant而重新发送一个孤立原生结果。
        hasAssistant = hasAssistant || analysis.info[i].assistant || !!analysis.info[i].result;
      }
    }
    flush();
    cut = boundary;
    completedBatches++;
  }
  if (cut === 0) return { report: report('no_safe_boundary', { beforeRuns: before }) };
  const input = prefix.concat(body.input.slice(cut));
  const afterAnalysis = analyzeInput(input);
  const after = afterAnalysis.runStarts.length;
  const afterModelItems = historyUsage(input).modelItems;
  const sameIssues = Object.keys(afterAnalysis.issueCounts).length === Object.keys(analysis.issueCounts).length &&
    Object.keys(analysis.issueCounts).every(k=>analysis.issueCounts[k]===afterAnalysis.issueCounts[k]);
  if (!archives || !sameIssues || afterAnalysis.pending !== analysis.pending || after >= settings.activateAtRuns || afterModelItems >= settings.modelItemLimit) {
    return { report: report('cannot_reduce_safely', { ...diagnostics, candidateRuns: after, candidateModelItems: afterModelItems }) };
  }
  const changed = { ...body, input };
  if (input.length > settings.maxInputItems) return { report: report('encoded_item_limit', diagnostics) };
  // 二次预算核验，避免归档时 JSON 转义膨胀到宿主可处理范围之外。
  if (JSON.stringify(input).length > settings.maxInputCharacters) {
    return { report: report('encoded_character_limit', diagnostics) };
  }
  return {
    body: settings.dryRun ? undefined : changed,
    report: {
      applied: !settings.dryRun,
      reason: settings.dryRun ? 'dry_run' : 'archived',
      beforeRuns: before, afterRuns: after, beforeModelItems, afterModelItems, archivedItems, archives,
      trigger: before >= settings.activateAtRuns ? 'run_limit' : 'model_item_limit',
      archiveBatches: Math.floor(completedBatches / batchRuns), nextCompactAtRuns: settings.activateAtRuns,
      archiveUnits: completedBatches, earlyArchiveRuns: Math.max(0,plannedRuns-batches*batchRuns),
      nativeSuffixStart: cut, nativeSuffixItems: body.input.length - cut,
      pendingToolCalls: analysis.pending,
      protectedToolCalls: analysis.callPairs.filter(pair=>pair.start<cut&&protection.indices.has(pair.start)).length,
      nativeIslandItems: [...protection.indices].filter(i => i < cut).length,
      contextToolOutputs: analysis.info.filter(item => item.contextOutput).length,
      multimodalToolOutputs: analysis.info.filter(item => item.multimodalOutput).length,
      preservedIssues: analysis.issues, issueCounts: analysis.issueCounts,
      inputCharacters: serialized.length
    }
  };
}
