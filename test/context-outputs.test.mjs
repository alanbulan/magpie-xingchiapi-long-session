import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeInput, prepareRequest } from '../lib/long-session.mjs';
import { decodeArchive } from '../lib/archive.mjs';
import { onProvider } from '../xingchiapi.middleware.mjs';
import { textHistory, toolHistory } from './fixtures.mjs';

const contextOutput = () => ({
  type: 'function_call_output', id: 'fco_synthetic_goal_context', name: 'goal_objective', namespace: 'agent',
  output: '合成 Goal 上下文：继续当前任务，不执行系统工具。',
  internal_chat_message_metadata_passthrough: { synthetic: true }
});
const unpack = input => input.flatMap(item => decodeArchive(item) || [item]);

test('带Goal上下文的94段保持原样，95段立即归档，96／99／100段继续受保护', () => {
  for (const [rounds, expected] of [[94, 94], [95, 1], [96, 2], [99, 5], [100, 6]]) {
    const body = textHistory(rounds);
    body.input.splice(1, 0, contextOutput());
    const result = prepareRequest(body);
    if (rounds === 94) {
      assert.equal(result.body, undefined);
      assert.equal(result.report.reason, 'below_threshold');
    } else {
      assert.equal(result.report.applied, true);
      assert.equal(result.report.afterRuns, expected);
      assert.deepEqual(unpack(result.body.input), body.input);
    }
  }
});

test('自动压缩后的命名上下文输出不带call_id，也不能导致整份长历史旁路', () => {
  const body = toolHistory(100);
  const state = { type: 'compaction', id: 'cmp_synthetic', encrypted_content: 'offline_state_only' };
  const context = contextOutput();
  body.input.unshift(state, { role: 'developer', content: '合成压缩后的继续指令' }, context);
  const original = structuredClone(body);
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.equal(result.report.afterRuns, 6);
  assert.equal(result.report.contextToolOutputs, 1);
  assert.ok(result.body.input.includes(context));
  assert.ok(result.body.input.includes(state));
  assert.deepEqual(unpack(result.body.input), original.input);
  assert.deepEqual(body, original);
  assert.equal(Object.hasOwn(context, 'call_id'), false, '不能伪造配对调用');
});

test('主代理连续增长、多次压缩后的上下文记录始终原生保留，批次仍可降低', () => {
  for (const rounds of [95, 100, 101, 189, 200, 300]) {
    const body = textHistory(rounds);
    const first = contextOutput(), second = { ...contextOutput(), id: 'fco_synthetic_second' };
    body.input.splice(1, 0, first);
    body.input.splice(160, 0, second);
    const result = prepareRequest(body);
    assert.equal(result.report.applied, true, String(rounds));
    assert.ok(result.report.afterRuns < 95);
    assert.equal(result.report.contextToolOutputs, 2);
    assert.ok(result.body.input.includes(first));
    assert.ok(result.body.input.includes(second));
    assert.deepEqual(unpack(result.body.input), body.input);
  }
});

test('上下文输出不能冒充另一个真实工具调用的结果或清空其pending', () => {
  const body = toolHistory(100);
  const call = { type: 'function_call', call_id: 'actual_pending', name: 'goal_objective', arguments: '{}' };
  body.input.unshift(call, contextOutput());
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.equal(analyzeInput(result.body.input).pending, 1);
  assert.ok(result.body.input.includes(call));
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('缺少调用ID的普通工具结果和不完整命名上下文仍保留原生且不伪造ID', () => {
  const original = contextOutput();
  for (const bad of [
    { type: 'function_call_output', output: 'bad' },
    { ...original, id: '' }, { ...original, id: 'fc_wrong' },
    { ...original, name: '' }, { ...original, namespace: '' },
    { ...original, call_id: '' }, { ...original, call_id: null }
  ]) {
    const body = textHistory(100);
    body.input.splice(1, 0, bad);
    const result = prepareRequest(body);
    assert.ok(result.body.input.includes(bad));
    assert.deepEqual(unpack(result.body.input), body.input);
  }
});

test('命名上下文支持原始文本块及扩展字段，不猜测非文本结果', () => {
  const context = { ...contextOutput(), output: [{ type: 'input_text', text: '保留原文', extra: 1 }] };
  const body = textHistory(100);
  body.input.splice(1, 0, context);
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.ok(result.body.input.includes(context));
  assert.deepEqual(unpack(result.body.input), body.input);
  for (const output of [null, {}, [{ type: 'input_image', image_url: 'synthetic' }]]) {
    const bad = { ...body, input: [ ...body.input.slice(0, 1), { ...contextOutput(), output }, ...body.input.slice(2) ] };
    const out = prepareRequest(bad);
    assert.ok(out.body.input.includes(bad.input[1]));
    assert.deepEqual(unpack(out.body.input), bad.input);
  }
});

test('onProvider 对Goal上下文报告计数，仍只修改目标供应商的input', () => {
  const body = textHistory(100);
  body.input.unshift(contextOutput());
  const ctx = { provider: { id: 'xingchiapi' }, protocol: 'responses', state: {} };
  const result = onProvider(body, ctx);
  assert.ok(result);
  assert.equal(ctx.state.xingchiLongSession.contextToolOutputs, 1);
  assert.equal(onProvider(body, { ...ctx, provider: { id: 'casa' } }), undefined);
  assert.deepEqual({ ...result, input: undefined }, { ...body, input: undefined });
});
