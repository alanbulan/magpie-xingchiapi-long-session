import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeInput, prepareRequest } from '../lib/long-session.mjs';
import { decodeArchive } from '../lib/archive.mjs';
import { onProvider } from '../xingchiapi.middleware.mjs';
import { toolHistory, imageToolHistory, imageBlock } from './fixtures.mjs';

const unpack = input => input.flatMap(item => decodeArchive(item) || [item]);
const resultFor = (body, id = 'call_0') => body.input.find(item => item.type === 'function_call_output' && item.call_id === id);
const callFor = (body, id = 'call_0') => body.input.find(item => item.type === 'function_call' && item.call_id === id);

test('工具截图不会在95段前中断校验；94不改，95及更长历史继续归档', () => {
  for (const [rounds, expected] of [[94, 94], [95, 3], [96, 4], [99, 7], [100, 8], [189, 3], [300, 20]]) {
    const body = imageToolHistory(rounds);
    const original = structuredClone(body);
    const result = prepareRequest(body);
    if (rounds === 94) assert.equal(result.report.reason, 'below_threshold');
    else {
      assert.equal(result.report.applied, true, String(rounds));
      assert.equal(result.report.afterRuns, expected, String(rounds));
      assert.equal(result.report.multimodalToolOutputs, 2);
      assert.deepEqual(unpack(result.body.input), original.input);
    }
    assert.deepEqual(body, original);
  }
});

test('图片工具结果与对应调用原生保留，图像不塞入JSON文字归档', () => {
  const body = imageToolHistory(100);
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  for (const id of ['call_0', 'call_3']) {
    const call = callFor(body, id), output = resultFor(body, id);
    assert.ok(result.body.input.includes(call));
    assert.ok(result.body.input.includes(output));
    assert.ok(result.body.input.every(item => !(decodeArchive(item) || []).some(x => x.call_id === id)));
  }
  assert.equal(analyzeInput(result.body.input).pending, 0);
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('同一工具结果的文字、图片、文件和扩展字段全部原生保留', () => {
  const body = toolHistory(100), output = resultFor(body);
  output.output = [{ type: 'input_text', text: '合成图文说明', extra: { keep: true } }, imageBlock(),
    { type: 'input_file', file_id: 'file_synthetic', extra: 1 }];
  output.extra = { retained: true };
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.ok(result.body.input.includes(output));
  assert.ok(result.body.input.includes(callFor(body)));
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('自定义工具返回图片也完整保留其调用和结果', () => {
  const body = toolHistory(100);
  const index = body.input.indexOf(callFor(body));
  body.input[index] = { type: 'custom_tool_call', call_id: 'call_0', name: 'show_image', input: '合成输入' };
  const output = resultFor(body);
  output.type = 'custom_tool_call_output'; output.output = [imageBlock()];
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.ok(result.body.input.includes(body.input[index]));
  assert.ok(result.body.input.includes(output));
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('图像关联的完整assistant段和同段并行工具及其结果都保持原生', () => {
  const body = toolHistory(100), imageOutput = resultFor(body);
  imageOutput.output = [imageBlock()];
  const call = callFor(body), at = body.input.indexOf(call);
  const reasoning = { type: 'reasoning', summary: [], encrypted_content: 'offline_only_keep_opaque' };
  const parallel = { type: 'function_call', call_id: 'parallel', name: 'echo', arguments: '{ "value" : "保持参数字节" }' };
  const textResult = { type: 'function_call_output', call_id: 'parallel', output: 'ok' };
  body.input.splice(at, 0, reasoning);
  body.input.splice(at + 2, 0, parallel);
  body.input.splice(at + 4, 0, textResult);
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  for (const item of [reasoning, call, parallel, imageOutput, textResult]) assert.ok(result.body.input.includes(item));
  assert.equal(analyzeInput(result.body.input).pending, 0);
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('跨批次迟到的图片结果不会导致调用被归档或伪造结果', () => {
  const body = toolHistory(100), output = resultFor(body);
  body.input.splice(body.input.indexOf(output), 1);
  output.output = [imageBlock()]; body.input.push(output);
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.ok(result.body.input.includes(callFor(body)));
  assert.equal(result.body.input.at(-1), output);
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('最新后缀里的图片结果保持不变，不误记成旧前缀中的保护调用', () => {
  const body = toolHistory(100), output = resultFor(body, 'call_99');
  output.output = [imageBlock()];
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.equal(result.report.afterRuns, 6);
  assert.ok(result.body.input.includes(output));
  assert.equal(result.report.protectedToolCalls, 0);
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('具名Goal、compaction、图片与未闭合父调用可以共存', () => {
  const body = imageToolHistory(101);
  const state = { type: 'compaction', encrypted_content: 'offline_state' };
  const pending = { type: 'function_call', call_id: 'parent_pending', name: 'spawn_agent', arguments: '{}' };
  body.input.unshift(state, pending);
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.equal(result.report.contextToolOutputs, 1);
  assert.equal(result.report.multimodalToolOutputs, 2);
  assert.equal(analyzeInput(result.body.input).pending, 1);
  for (const item of [state, pending]) assert.ok(result.body.input.includes(item));
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('图片、file_id和内联文件支持原生保留，地址与数据字符串不改', () => {
  for (const block of [imageBlock(), { type: 'input_image', image_url: 'https://example.invalid/synthetic.png', detail: 'high' },
    { type: 'input_file', file_id: 'file_synthetic' }, { type: 'input_file', filename: '合成.txt', file_data: 'data:text/plain;base64,T0s=' }]) {
    const body = toolHistory(100), output = resultFor(body);
    output.output = [block];
    const result = prepareRequest(body);
    assert.equal(result.report.applied, true);
    assert.ok(result.body.input.includes(output));
    assert.deepEqual(unpack(result.body.input), body.input);
  }
});

test('未知块、裸字符串块及错误输出仍旁路；孤立图片结果仍不能冒充调用配对', () => {
  for (const output of [null, {}, ['bad'], [{ type: 'future_video', url: 'synthetic' }], [{ type: 'input_text', text: null }]]) {
    const body = toolHistory(100); resultFor(body).output = output;
    assert.equal(prepareRequest(body).report.reason, 'non_text_tool_output');
  }
  const body = toolHistory(100);
  body.input.push({ type: 'function_call_output', call_id: 'missing', output: [imageBlock()] });
  assert.equal(prepareRequest(body).report.reason, 'unpaired_tool_result');
});

test('带截图的固定批次在追加历史时保持相同前缀，重复处理不再改写', () => {
  const a = prepareRequest(imageToolHistory(100)), b = prepareRequest(imageToolHistory(101));
  assert.equal(a.report.applied, true); assert.equal(b.report.applied, true);
  assert.deepEqual(a.body.input.slice(0, -12), b.body.input.slice(0, a.body.input.length - 12));
  assert.equal(prepareRequest(a.body).report.reason, 'below_threshold');
});

test('约1.5MB的原生图片与工具历史不因转义塞入归档而额外膨胀', () => {
  const body = imageToolHistory(100), output = resultFor(body);
  output.output[0].image_url = 'data:image/png;base64,' + 'A'.repeat(1500000);
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.ok(result.body.input.includes(output));
  assert.ok(JSON.stringify(result.body.input).length < 2000000);
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('过多图片调用必须保留而无法安全降低时，不能伪称归档成功', () => {
  const body = toolHistory(100);
  for (const item of body.input) if (item.type === 'function_call_output') item.output = [imageBlock()];
  const result = prepareRequest(body);
  assert.equal(result.body, undefined);
  assert.equal(result.report.reason, 'cannot_reduce_safely');
});

test('图片工具保护仍只作用于星辰Responses，只改input', () => {
  const body = imageToolHistory(100);
  const result = onProvider(body, { provider: { id: 'xingchiapi' }, protocol: 'responses', state: {} });
  assert.ok(result); assert.deepEqual({ ...result, input: [] }, { ...body, input: [] });
  for (const [id, protocol] of [['casa', 'responses'], ['xingchiapi', 'chat'], ['xingchiapi', 'anthropic']]) {
    assert.equal(onProvider(body, { provider: { id }, protocol }), undefined);
  }
});
