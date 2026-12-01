import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeAnthropicMessages, prepareAnthropicRequest, decodeAnthropicArchive, archiveAnthropicMessages } from '../lib/anthropic.mjs';
import { onProvider } from '../xingchiapi.middleware.mjs';

function history(n, tools = false) {
  const messages = [];
  for (let i = 0; i < n; i++) {
    messages.push({ role: 'user', content: '原始任务' + i });
    if (tools) messages.push(
      { role: 'assistant', content: [
        { type: 'thinking', thinking: '历史思考' + i, signature: 'signed_' + i },
        { type: 'tool_use', id: 'call_' + i, name: 'probe', input: { z: '原始字符串  { "x": 1 }', a: i } }
      ] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_' + i, content: '原始结果' + i, is_error: false }] }
    );
    else messages.push({ role: 'assistant', content: '原始回答' + i });
  }
  messages.push({ role: 'user', content: [{ type: 'text', text: '继续当前任务', cache_control: { type: 'ephemeral', ttl: '1h' } }] });
  return { model: '任意别名', system: [{ type: 'text', text: '系统内容', cache_control: { type: 'ephemeral' } }], messages,
    tools: [{ name: 'probe', input_schema: { type: 'object', properties: { z: { type: 'string' }, a: { type: 'integer' } } } }],
    stream: true, max_tokens: 64000, thinking: { type: 'adaptive' }, output_config: { effort: 'max' }, metadata: { user_id: '本机合成测试' } };
}
const unpack = messages => messages.flatMap(message => decodeAnthropicArchive(message) || [message]);
const runs = messages => analyzeAnthropicMessages(messages).runStarts.length;
const ctx = options => ({ provider: { id: 'xingchiapi', model: 'claude-opus-5-5' }, protocol: 'anthropic', options, state: {} });

for (const n of [0, 1, 94]) test('Anthropic ' + n + ' 段低于阈值保持原始对象与状态字段', () => {
  const body = history(n), before = structuredClone(body), context = ctx();
  assert.equal(onProvider(body, context), undefined);
  assert.deepEqual(body, before);
  assert.equal(context.state.xingchiLongSession.protocol, 'anthropic');
  assert.equal(context.state.xingchiLongSession.beforeRuns, n);
});

for (const n of [95, 100, 105, 120, 188, 189, 300, 1000]) for (const tool of [false, true]) {
  test('Anthropic ' + n + ' 段' + (tool ? '思考与工具' : '文本') + '归档可还原且不改协议字段', () => {
    const body = history(n, tool), before = structuredClone(body), result = prepareAnthropicRequest(body);
    assert.ok(result.report.applied);
    assert.equal(result.report.beforeRuns, n);
    assert.equal(runs(result.body.messages), 1);
    assert.equal(result.report.archiveMessages, 1);
    assert.ok(result.body.messages.length <= (tool ? 5 : 4));
    assert.deepEqual(unpack(result.body.messages), before.messages);
    assert.deepEqual(body, before);
    assert.deepEqual({ ...result.body, messages: [] }, { ...body, messages: [] });
    assert.equal(result.body.tools, body.tools);
    assert.equal(result.body.system, body.system);
    assert.equal(result.body.messages.at(-1), body.messages.at(-1));
    assert.deepEqual(analyzeAnthropicMessages(result.body.messages).issueCounts, {});
  });
}

test('Anthropic 默认启用，允许独立关闭和 dryRun，不影响其他供应商', () => {
  const body = history(100);
  assert.ok(onProvider(body, ctx()));
  assert.equal(onProvider(body, ctx({ anthropicEnabled: false })), undefined);
  assert.equal(onProvider(body, ctx({ dryRun: true })), undefined);
  assert.equal(onProvider(body, { ...ctx(), provider: { id: 'casa' } }), undefined);
  for (const option of [0, null, 'true']) assert.throws(() => prepareAnthropicRequest(body, { anthropicEnabled: option }));
});

test('Anthropic 不强开工具，不删除拒绝后的客户安全提示', () => {
  const body = history(100, true);
  body.tool_choice = { type: 'none' };
  const warning = 'Your response above was stopped by a safety classifier — this is not a tool or API error.';
  body.messages.push({ role: 'user', content: warning });
  const result = prepareAnthropicRequest(body);
  assert.deepEqual(result.body.tool_choice, { type: 'none' });
  assert.equal(result.body.messages.at(-1).content, warning);
  assert.deepEqual(unpack(result.body.messages), body.messages);
  assert.equal(result.report.toolChoiceNone, true);
});

test('Anthropic 并行工具完整配对，跨单元和未完成链保持原生', () => {
  const body = history(100, true);
  const first = body.messages[1], firstResult = body.messages[2];
  first.content.push({ type: 'tool_use', id: 'parallel', name: 'probe', input: { a: 7 } });
  firstResult.content.push({ type: 'tool_result', tool_use_id: 'parallel', content: '并行完成' });
  body.messages.unshift({ role: 'assistant', content: [{ type: 'tool_use', id: 'pending', name: 'parent', input: {} }] });
  const pending = body.messages[0];
  const result = prepareAnthropicRequest(body);
  assert.ok(result.report.applied);
  assert.ok(result.body.messages.includes(pending));
  assert.equal(result.report.pendingToolCalls, 1);
  assert.equal(analyzeAnthropicMessages(result.body.messages).pending, 1);
  assert.deepEqual(unpack(result.body.messages), body.messages);
});

test('Anthropic 当前已签名 thinking 与未完成工具保持原生', () => {
  const body = history(100, true);
  const lastCall = body.messages.at(-3);
  body.messages.splice(-2, 1);
  const result = prepareAnthropicRequest(body);
  assert.ok(result.body.messages.includes(lastCall));
  assert.equal(lastCall.content[0].signature, 'signed_99');
  assert.deepEqual(unpack(result.body.messages), body.messages);
  assert.equal(analyzeAnthropicMessages(result.body.messages).pending, 1);
});

test('Anthropic 原生图片与文档从直接消息及嵌套工具结果提取，顺序与字节可还原', () => {
  const body = history(100, true);
  const red = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: '原始图片字节' } };
  const doc = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: '原始PDF字节' }, title: '原始文件' };
  body.messages[0].content = [{ type: 'text', text: '最早历史图片' }, red];
  body.messages[2].content[0].content = [{ type: 'text', text: '工具附件' }, doc, red];
  const before = structuredClone(body), result = prepareAnthropicRequest(body);
  assert.deepEqual(body, before);
  assert.deepEqual(unpack(result.body.messages), body.messages);
  const nativeMedia = result.body.messages.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(b => ['image', 'document'].includes(b.type));
  assert.deepEqual(nativeMedia, [red, doc, red]);
  assert.ok(!result.body.messages[0].content[0].text.includes('原始图片字节'));
  assert.ok(!result.body.messages[0].content[0].text.includes('原始PDF字节'));
});

test('Anthropic 工具参数中的 type:image 只是参数，不得伪装成原生附件', () => {
  const body = history(100, true);
  body.messages[1].content[1].input.payload = { type: 'image', source: { data: '应用数据' } };
  const result = prepareAnthropicRequest(body);
  assert.deepEqual(unpack(result.body.messages), body.messages);
  assert.equal(result.body.messages.flatMap(m => m.content || []).some(b => b.type === 'image'), false);
});

test('Anthropic redacted_thinking 和 tool_reference 保护相关原生链，其他历史仍归档', () => {
  const body = history(100, true);
  body.messages[4].content.unshift({ type: 'redacted_thinking', data: 'opaque' });
  body.messages[8].content[0].content = [{ type: 'tool_reference', tool_name: 'newly_discovered' }];
  const retained = [body.messages[4], body.messages[5], body.messages[7], body.messages[8]];
  const result = prepareAnthropicRequest(body);
  assert.ok(result.report.applied);
  for (const message of retained) assert.ok(result.body.messages.includes(message));
  assert.deepEqual(unpack(result.body.messages), body.messages);
  assert.equal(runs(result.body.messages) < 95, true);
});

test('Anthropic system/developer 历史和未知扩展保持原生，不整单放弃', () => {
  const body = history(100);
  const privileged = { role: 'system', content: '历史系统消息' };
  const unknown = { role: 'assistant', content: [{ type: 'future_state', data: 'opaque' }] };
  body.messages.splice(12, 0, privileged, unknown);
  const result = prepareAnthropicRequest(body);
  assert.ok(result.report.applied);
  for (const message of [privileged, unknown]) assert.ok(result.body.messages.includes(message));
  assert.deepEqual(unpack(result.body.messages), body.messages);
});

test('Anthropic 追加历史不重写既有归档，编码后再次处理不递归解包', () => {
  const a = prepareAnthropicRequest(history(100, true)), b = prepareAnthropicRequest(history(101, true));
  assert.deepEqual(a.body.messages[0].content, b.body.messages[0].content.slice(0, a.body.messages[0].content.length));
  assert.equal(prepareAnthropicRequest(a.body).report.reason, 'below_threshold');
});

test('Anthropic 跨越多个固定单元的晚到工具结果保留完整原生配对', () => {
  const body = history(100, true);
  const result = body.messages[2];
  body.messages.splice(2, 1);
  body.messages.splice(-1, 0, result);
  const call = body.messages[1], out = prepareAnthropicRequest(body);
  assert.ok(out.report.applied);
  assert.ok(out.body.messages.includes(call));
  assert.ok(out.body.messages.includes(result));
  assert.deepEqual(unpack(out.body.messages), body.messages);
  assert.deepEqual(analyzeAnthropicMessages(out.body.messages).issueCounts, {});
});

test('Anthropic 父级未闭合与未知原生岛下，95至300段连续增长均受保护且旧单元不改写', () => {
  let previousBlocks = [];
  for (let n = 95; n <= 300; n++) {
    const body = history(n, true);
    body.messages.unshift({ role: 'assistant', content: [{ type: 'tool_use', id: 'pending_parent', name: 'parent', input: {} }] });
    body.messages.splice(12, 0, { role: 'assistant', content: [{ type: 'server_state_extension', state: 'opaque' }] });
    const result = prepareAnthropicRequest(body);
    assert.ok(result.report.applied, JSON.stringify(result.report));
    assert.equal(runs(result.body.messages) < 95, true);
    assert.deepEqual(unpack(result.body.messages), body.messages);
    const blocks = result.body.messages.filter(m => decodeAnthropicArchive(m)).flatMap(m => m.content);
    assert.deepEqual(blocks.slice(0, previousBlocks.length), previousBlocks);
    previousBlocks = blocks;
  }
});

test('Anthropic 重试与两分支、compact 后的新窗口没有共享计数', () => {
  const a = history(120, true), b = history(189);
  const first = prepareAnthropicRequest(a);
  prepareAnthropicRequest(b);
  assert.equal(prepareAnthropicRequest(history(3)).report.beforeRuns, 3);
  assert.deepEqual(prepareAnthropicRequest(a), first);
});

test('Anthropic 非法与重复工具保留原生问题计数，不能产生新孤立结果', () => {
  const body = history(100, true);
  body.messages[2].content.push({ type: 'tool_result', tool_use_id: 'missing', content: '原有孤立结果' });
  body.messages[4].content.push({ type: 'tool_use', id: 'call_0', name: 'probe', input: {} });
  const original = analyzeAnthropicMessages(body.messages), result = prepareAnthropicRequest(body);
  assert.ok(result.report.applied);
  assert.deepEqual(analyzeAnthropicMessages(result.body.messages).issueCounts, original.issueCounts);
  assert.deepEqual(unpack(result.body.messages), body.messages);
});

test('Anthropic 预算与不可安全归档的状态不截断，返回明确原因', () => {
  const body = history(100);
  assert.equal(prepareAnthropicRequest(body, { maxInputItems: 100 }).report.reason, 'input_item_limit');
  body.messages[0].content = '字'.repeat(11000);
  assert.equal(prepareAnthropicRequest(body, { maxInputCharacters: 10000 }).report.reason, 'input_character_limit');
  assert.equal(prepareAnthropicRequest(body, { maxInputCharacters: 10000 }).report.beforeRuns, 100);
  for (const message of body.messages) if (message.role === 'assistant') message.content = [{ type: 'redacted_thinking', data: 'opaque' }];
  assert.equal(prepareAnthropicRequest(body).report.reason, 'cannot_reduce_safely');
  for (const invalid of [null, {}, { messages: '不是数组' }]) assert.equal(prepareAnthropicRequest(invalid).report.reason, 'not_array_messages');
});

test('Anthropic 离线解包拒绝不完整或伪造的位置映射', () => {
  const archive = archiveAnthropicMessages(history(1).messages);
  assert.deepEqual(decodeAnthropicArchive(archive), history(1).messages);
  assert.equal(decodeAnthropicArchive({ role: 'user', content: '普通字符串' }), null);
  const bad = structuredClone(archive); bad.content[0].text = bad.content[0].text.replace('"attachments":[]', '"attachments":[{"path":[0,0],"contentIndex":999}]');
  assert.equal(decodeAnthropicArchive(bad), null);
});
