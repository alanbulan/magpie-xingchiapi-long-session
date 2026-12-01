import test from 'node:test';
import assert from 'node:assert/strict';
import { onProvider } from '../xingchiapi.middleware.mjs';
import { analyzeInput, prepareRequest } from '../lib/long-session.mjs';
import { decodeArchive } from '../lib/archive.mjs';
import { subagentHistory, searchRecords, toolHistory } from './fixtures.mjs';

const unpack = input => input.flatMap(item => decodeArchive(item) || [item]);
const ctx = () => ({ provider: { id: 'xingchiapi' }, protocol: 'responses', state: {} });

test('父级未闭合 spawn 调用不应使子代理在后续轮数再次停止归档', () => {
  for (const n of [94, 95, 99, 100, 101, 188, 189, 200, 300]) {
    const body = subagentHistory(n);
    const original = structuredClone(body);
    const result = prepareRequest(body);
    assert.equal(result.report.applied, true, '子代理历史段数 ' + n);
    assert.ok(result.report.afterRuns < 95);
    assert.deepEqual(unpack(result.body.input), original.input);
    assert.deepEqual(body, original);
    assert.ok(result.body.input.includes(body.input[1]), '父级调用关联推理保留原生');
    assert.ok(result.body.input.includes(body.input[2]), '父级未闭合调用保留原生');
    assert.equal(analyzeInput(result.body.input).pending, 1);
  }
});

test('四个独立子代理交错推进不共用轮数、归档或正文，重试结果确定', () => {
  const branches = [0, 1, 2, 3].map(i => subagentHistory(100 + i * 30, '/root/child_' + i, 'CHILD_MARKER_' + i));
  const first = branches.map(body => onProvider(body, ctx()));
  for (const index of [3, 0, 2, 1, 1, 0, 3, 2]) {
    const result = onProvider(branches[index], ctx());
    assert.deepEqual(result, first[index]);
    assert.deepEqual(unpack(result.input), branches[index].input);
    const encoded = JSON.stringify(result.input);
    assert.ok(encoded.includes('CHILD_MARKER_' + index));
    for (let other = 0; other < 4; other++) if (other !== index) assert.equal(encoded.includes('CHILD_MARKER_' + other), false);
  }
});

test('长时间未闭合并行调用与跨切口结果都保持原生，不阻断其他旧记录归档', () => {
  const body = toolHistory(189);
  const call = { type: 'function_call', call_id: 'slow', name: 'echo', arguments: '{"value":"slow"}' };
  const reasoning = { type: 'reasoning', summary: [], encrypted_content: 'opaque_slow' };
  body.input.splice(0, 0, reasoning, call);
  const before = prepareRequest(body);
  assert.equal(before.report.applied, true);
  assert.ok(before.body.input.includes(reasoning));
  assert.ok(before.body.input.includes(call));
  assert.deepEqual(unpack(before.body.input), body.input);
  const complete = { ...body, input: body.input.concat({ type: 'function_call_output', call_id: 'slow', output: 'slow_done' }) };
  const after = prepareRequest(complete);
  assert.equal(after.report.applied, true);
  assert.ok(after.body.input.includes(call));
  assert.ok(after.body.input.includes(complete.input.at(-1)));
  assert.deepEqual(unpack(after.body.input), complete.input);
  assert.equal(analyzeInput(after.body.input).pending, 0);
  assert.deepEqual(after.body.input.slice(0, before.body.input.length), before.body.input, '补回慢结果不重写已有归档');
});

test('子代理的网页搜索与工具发现记录保持原生，发现的工具定义不丢失', () => {
  const body = subagentHistory(110);
  const search = searchRecords();
  body.input.splice(40, 0, ...search);
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.ok(result.report.afterRuns < 95);
  for (const item of search) assert.ok(result.body.input.includes(item));
  assert.deepEqual(unpack(result.body.input), body.input);
  assert.equal(analyzeInput(result.body.input).ok, true);
});

test('工具发现配对错误、缺字段、未知执行方式保留相关原生依赖且不改原请求', () => {
  const [, call, output] = searchRecords();
  for (const bad of [
    [call, { ...output, call_id: 'wrong' }],
    [{ ...call, execution: 'future' }, output],
    [{ ...call, arguments: null }, output],
    [call, { ...output, tools: [null] }]
  ]) {
    const body = subagentHistory(100);
    body.input.splice(40, 0, ...bad);
    const original = structuredClone(body);
    const result = prepareRequest(body);
    assert.ok(result.body);
    for (const item of bad) assert.ok(result.body.input.includes(item));
    assert.deepEqual(unpack(result.body.input), body.input);
    assert.deepEqual(body, original);
  }
});

test('子代理当前未闭合工具和原始参数留在末尾；另一分支不会替它清零', () => {
  const body = subagentHistory(200);
  const pending = { type: 'custom_tool_call', call_id: 'child_pending', name: 'apply_patch', input: '原始补丁\n  保持空格' };
  body.input.push(pending);
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.equal(result.body.input.at(-1), pending);
  assert.equal(analyzeInput(result.body.input).pending, 2);
  assert.deepEqual(unpack(result.body.input), body.input);
  onProvider(subagentHistory(1, '/root/other'), ctx());
  assert.deepEqual(prepareRequest(body).body, result.body);
});

test('保护未闭合调用的完整输出段时，同段已完成并行调用的结果也必须保持原生', () => {
  const body = toolHistory(100);
  const complete = { type: 'function_call', call_id: 'done', name: 'echo', arguments: '{}' };
  const pending = { type: 'function_call', call_id: 'waiting', name: 'echo', arguments: '{}' };
  const output = { type: 'function_call_output', call_id: 'done', output: 'ok' };
  body.input.unshift(complete, pending, output);
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  for (const item of [complete, pending, output]) assert.ok(result.body.input.includes(item));
  assert.equal(analyzeInput(result.body.input).pending, 1);
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('大量已完成搜索可完整归档，不再永久累积输出段', () => {
  const body = toolHistory(100);
  for (let n = 0; n < 100; n++) body.input.splice(n * 3, 0, { ...searchRecords()[0], id: 'ws_' + n });
  const original = structuredClone(body);
  const result = prepareRequest(body);
  assert.ok(result.report.applied);
  assert.ok(result.report.afterRuns < 95);
  assert.deepEqual(unpack(result.body.input), body.input);
  assert.deepEqual(body, original);
});
