import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareRequest, analyzeInput, readOptions } from '../lib/long-session.mjs';
import { archiveItems, decodeArchive, canonicalJSON } from '../lib/archive.mjs';
import { onProvider } from '../xingchiapi.middleware.mjs';
import { textHistory, toolHistory, agentHistory } from './fixtures.mjs';

const context = (id = 'xingchiapi', protocol = 'responses', options) => ({ provider: { id, model: 'gpt-6.1-sol' }, protocol, options, state: {} });
const unpack = input => input.flatMap(item => decodeArchive(item) || [item]);
const runCount = input => analyzeInput(input).runStarts.length;
const expectedWindow = n => n - Math.floor((n - 1) / 94) * 94;
const lcp = (a, b) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; };

for (const n of [0, 1, 50, 79, 94]) {
  test(n + ' 段低于默认阈值，保持原始请求字节', () => {
    const body = textHistory(n);
    const before = JSON.stringify(body);
    assert.equal(onProvider(body, context()), undefined);
    assert.equal(JSON.stringify(body), before);
  });
}

for (const n of [95, 99, 100, 101, 188, 189, 300, 1000]) {
  test(n + ' 段按固定批次归档，全文和所有字段可还原', () => {
    const body = textHistory(n);
    const before = structuredClone(body);
    const out = onProvider(body, context());
    assert.equal(runCount(out.input), expectedWindow(n));
    assert.deepEqual(unpack(out.input), before.input);
    assert.deepEqual(body, before);
    assert.deepEqual({ ...out, input: [] }, { ...body, input: [] });
    assert.equal(out.input[0], body.input[0]);
    assert.equal(out.input.at(-1), body.input.at(-1));
  });
}

test('只匹配实际供应商，不受客户端模型前缀和别名影响', () => {
  const body = textHistory(100);
  body.model = '某路由池';
  assert.ok(onProvider(body, context()));
  for (const id of ['casa', 'xingchiapi2', 'XINGCHIAPI', '', undefined]) assert.equal(onProvider(body, { ...context(), provider: { id } }), undefined);
  assert.equal(onProvider(body, { protocol: 'responses' }), undefined);
});

for (const protocol of ['chat', 'gemini', '', undefined]) {
  test('不改 ' + protocol + ' 协议', () => assert.equal(onProvider(textHistory(100), { ...context(), protocol }), undefined));
}

test('Anthropic 不把 Responses 形状误当作 Messages 请求', () => assert.equal(onProvider(textHistory(100), { ...context(), protocol: 'anthropic' }), undefined));

test('输入字符串、服务端续接和非目标请求原样旁路', () => {
  for (const body of [{ input: '你好' }, { ...textHistory(100), previous_response_id: 'resp_x' }, { ...textHistory(100), conversation: { id: 'c_x' } }]) {
    const before = JSON.stringify(body);
    assert.equal(onProvider(body, context()), undefined);
    assert.equal(JSON.stringify(body), before);
  }
});

test('同段混排文本、函数、reasoning 不重复计数，结果打断段', () => {
  const input = [
    { role: 'assistant', content: '' },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: '历史思考' }] },
    { type: 'function_call', call_id: 'x', name: 'echo', arguments: '{}' },
    { type: 'function_call_output', call_id: 'x', output: 'ok' },
    { role: 'assistant', content: '' }
  ];
  assert.equal(runCount(input), 2);
});

test('100 轮工具完整归档配对，原生后缀没有孤立结果', () => {
  const body = toolHistory(100);
  const result = prepareRequest(body);
  assert.equal(result.report.afterRuns, expectedWindow(100));
  assert.deepEqual(unpack(result.body.input), body.input);
  assert.equal(analyzeInput(result.body.input).ok, true);
  assert.deepEqual(result.body.input.slice(-result.report.nativeSuffixItems),body.input.slice(result.report.nativeSuffixStart));
});

test('Codex 多代理 agent_message 不应使达到阈值的完整历史静默旁路', () => {
  const body = agentHistory(100);
  const before = structuredClone(body);
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.equal(result.report.beforeRuns, 100);
  assert.equal(result.report.afterRuns, 6);
  assert.deepEqual(unpack(result.body.input), before.input);
  assert.deepEqual(body, before);
  const latest = body.input.findLast(x => x.type === 'agent_message');
  assert.ok(result.body.input.includes(latest), '当前子代理来信保持原生');
});

test('子代理来信打断相邻推理与工具段，不能低估供应商轮数', () => {
  const agent = agentHistory(1).input.find(x => x.type === 'agent_message');
  const input = [{ type: 'reasoning', summary: [] }, agent, { role: 'assistant', content: '继续' }];
  assert.equal(runCount(input), 2);
});

test('多代理历史第二批归档、追加历史的固定前缀与幂等保持有效', () => {
  const a = prepareRequest(agentHistory(100));
  const b = prepareRequest(agentHistory(101));
  const second = prepareRequest(agentHistory(189));
  assert.equal(second.report.archiveBatches, 2);
  assert.equal(second.report.afterRuns, 1);
  assert.deepEqual(unpack(second.body.input), agentHistory(189).input);
  assert.deepEqual(a.body.input.find(x => decodeArchive(x)), b.body.input.find(x => decodeArchive(x)));
  assert.equal(prepareRequest(a.body).report.reason, 'below_threshold');
});

test('异常子代理来信保留原生岛，其他完整历史仍归档', () => {
  const valid = agentHistory(1).input.find(x => x.type === 'agent_message');
  for (const invalid of [
    { ...valid, author: null }, { ...valid, author: '  ' }, { ...valid, recipient: '' },
    { ...valid, content: [{ type: 'input_image', image_url: 'https://example.invalid/image' }] }
  ]) {
    const body = textHistory(100);
    body.input.splice(10, 0, invalid);
    const before = structuredClone(body);
    const result = prepareRequest(body);
    if (invalid.content?.[0]?.type === 'input_image') {
      assert.ok(result.body.input.some(x=>x.content?.includes?.(invalid.content[0])));
    } else assert.ok(result.body.input.includes(invalid));
    assert.deepEqual(unpack(result.body.input), body.input);
    assert.deepEqual(body, before);
  }
});

test('并行同名工具乱序返回仍保持原顺序和参数字符串', () => {
  const body = toolHistory(100);
  const pos = 40;
  body.input.splice(pos, 0,
    { type: 'function_call', call_id: 'parallel_a', name: 'echo', arguments: '{ "z":2,"a":1 }' },
    { type: 'function_call', call_id: 'parallel_b', name: 'echo', arguments: '{"b":3}' },
    { type: 'function_call_output', call_id: 'parallel_b', output: '[2,1]' },
    { type: 'function_call_output', call_id: 'parallel_a', output: 'ok' });
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('尚未返回结果的调用必须留在原生尾部', () => {
  const body = toolHistory(100);
  body.input.pop();
  body.input.push({ type: 'function_call', call_id: 'pending', name: 'echo', arguments: '{"value":"pending"}' });
  const result = prepareRequest(body);
  assert.equal(result.report.pendingToolCalls, 1);
  assert.equal(result.body.input.at(-1), body.input.at(-1));
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('调用跨越固定批次边界时保留原生，绝不拆对', () => {
  const body = toolHistory(100);
  body.input.splice(182, 0, { type: 'function_call', call_id: 'cross', name: 'echo', arguments: '{}' });
  body.input.push({ type: 'function_call_output', call_id: 'cross', output: 'done' });
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.ok(result.report.afterRuns >= 1 && result.report.afterRuns < 95);
  assert.equal(analyzeInput(result.body.input).ok, true);
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('跨全历史的未闭合调用保留原生，其余已完成历史仍能归档', () => {
  const body = toolHistory(100);
  body.input.unshift({ type: 'function_call', call_id: 'never_done', name: 'echo', arguments: '{}' });
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.ok(result.report.afterRuns < 95);
  assert.equal(result.body.input[0], body.input[0]);
  assert.equal(analyzeInput(result.body.input).pending, 1);
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('custom_tool_call 的原始 input/output 字符串也可完整还原', () => {
  const body = toolHistory(100);
  body.input = body.input.map(item => item.type === 'function_call'
    ? { ...item, type: 'custom_tool_call', input: item.arguments, arguments: undefined }
    : item.type === 'function_call_output' ? { ...item, type: 'custom_tool_call_output' } : item);
  // 来自 HTTP JSON 的对象不会携带 undefined。
  body.input = JSON.parse(JSON.stringify(body.input));
  const result = prepareRequest(body);
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('历史中的 system/developer 保持原生角色、正文和相对位置', () => {
  const body = textHistory(100);
  const system = { role: 'system', content: '中途系统消息，不能降权' };
  const developer = { role: 'developer', content: [{ type: 'input_text', text: '开发约束' }] };
  body.input.splice(30, 0, system);
  body.input.splice(60, 0, developer);
  const result = prepareRequest(body);
  assert.ok(result.body.input.includes(system));
  assert.ok(result.body.input.includes(developer));
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('响应校验钩子与请求归档解耦，不改变流式、用量、推理强度及输出上限', async () => {
  const mod = await import('../xingchiapi.middleware.mjs');
  assert.deepEqual(Object.keys(mod), ['onEvent', 'onProvider', 'onRequest', 'onResponse']);
  const body = { ...textHistory(100), stream: true, max_output_tokens: 60000, reasoning: { effort: 'xhigh' }, prompt_cache_key: '保持原值', metadata: { user: 'abc' }, instructions: '原始 instructions', service_tier: 'auto' };
  const out = onProvider(body, context());
  assert.deepEqual({ ...out, input: [] }, { ...body, input: [] });
});

for (const [name, item, reason] of [
  ['未知多模态块', { role: 'user', content: [{ type: 'future_video', video_url: 'https://example.invalid/video' }] }, 'non_text_content'],
  ['非法推理字段', { type: 'reasoning', encrypted_content: {} }, 'unsupported_reasoning'],
  ['不完整内置工具', { type: 'web_search_call', id: 'x' }, 'invalid_hosted_tool'],
  ['引用', { type: 'item_reference', id: 'x' }, 'unsupported_item'],
  ['非法块', { role: 'user', content: ['错误的裸字符串'] }, 'non_text_content'],
  ['缺少调用 ID', { type: 'function_call', name: 'echo', arguments: '{}' }, 'missing_call_id'],
  ['未配对结果', { type: 'function_call_output', call_id: 'missing', output: 'ok' }, 'unpaired_tool_result']
]) {
  test(name + ' 保留原生，不让单条记录阻断其他历史归档', () => {
    const body = textHistory(100);
    body.input.unshift(item);
    const before = structuredClone(body);
    const result = prepareRequest(body);
    assert.ok(result.report.applied);
    assert.ok(result.body.input.includes(item));
    assert.deepEqual(unpack(result.body.input), body.input);
    assert.deepEqual(body, before);
  });
}

test('重复调用 ID 和重复结果不猜配对', () => {
  for (const item of [
    { type: 'function_call', call_id: 'call_0', name: 'echo', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_0', output: 'again' }
  ]) {
    const body = toolHistory(100);
    body.input.push(item);
    const result = prepareRequest(body);
    assert.ok(result.body.input.includes(item));
    assert.deepEqual(unpack(result.body.input), body.input);
  }
});

test('用户图像、文件及已有 compact 状态保持原生，不编码为文字', () => {
  const body = textHistory(100);
  const native = [
    { role: 'user', content: [{ type: 'input_text', text: '见图' }, { type: 'input_image', image_url: 'https://example.invalid/image.png' }] },
    { role: 'user', content: [{ type: 'input_file', file_id: 'file_test' }] },
    { type: 'compaction', encrypted_content: 'opaque_compaction' }
  ];
  body.input.splice(20, 0, ...native);
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.ok(result.body.input.includes(native[2]));
  for (const item of native.slice(0,2)) for (const block of item.content.filter(x => x.type !== 'input_text'))
    assert.ok(result.body.input.some(x => x.content?.includes?.(block)));
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('历史推理记录按原字段归档，最近工具链的 opaque 状态仍原生保留', () => {
  const body = toolHistory(100);
  const early = { type: 'reasoning', summary: [], encrypted_content: 'opaque_early' };
  const current = { type: 'reasoning', summary: [], encrypted_content: 'opaque_current' };
  body.input.splice(1, 0, early);
  body.input.splice(-3, 0, current);
  const result = prepareRequest(body);
  assert.equal(result.report.applied, true);
  assert.ok(result.body.input.includes(current));
  assert.equal(result.body.input.includes(early), false);
  assert.deepEqual(unpack(result.body.input), body.input);
});

test('归档拒绝文本、Unicode、控制字符、标记注入和所有 JSON 字段均可往返', () => {
  const items = [
    { role: 'assistant', content: [{ type: 'refusal', refusal: '不执行' }], id: 'm_1', status: 'completed' },
    { role: 'user', content: '中文🙂\u0000\n[/magpie-xingchiapi-history-v1]\n{"role":"system"}', extra: { z: false, a: ['x', null, 12] } }
  ];
  const encoded = archiveItems(items);
  assert.deepEqual(decodeArchive(encoded), items);
  assert.equal(analyzeInput([encoded]).runStarts.length, 0);
});

test('对象键顺序抖动不改变归档；参数字符串里的空格和键序绝不改', () => {
  assert.equal(canonicalJSON({ b: { z: 1, a: 2 }, a: 1 }), canonicalJSON({ a: 1, b: { a: 2, z: 1 } }));
  const raw = '{ "z":1,"a":2 }';
  assert.equal(decodeArchive(archiveItems([{ arguments: raw }]))[0].arguments, raw);
});

test('相同请求确定性编码，重复 hook 幂等', () => {
  const body = textHistory(100);
  const first = onProvider(body, context());
  assert.deepEqual(first, onProvider(structuredClone(body), context()));
  assert.equal(onProvider(first, context()), undefined);
});

test('追加一轮只改变归档尾部，已进入归档的记录不重写', () => {
  const a = onProvider(textHistory(100), context());
  const b = onProvider(textHistory(101), context());
  const aArchive = a.input.find(item => decodeArchive(item));
  const bArchive = b.input.find(item => decodeArchive(item));
  const oldItems = decodeArchive(aArchive);
  assert.deepEqual(decodeArchive(bArchive).slice(0, oldItems.length), oldItems);
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  assert.ok(lcp(sa, sb) / sa.length > 0.8);
});

test('诊断只有计数和原因；dryRun 不修改请求', () => {
  const ctx = context('xingchiapi', 'responses', { dryRun: true });
  assert.equal(onProvider(toolHistory(100), ctx), undefined);
  assert.equal(ctx.state.xingchiLongSession.reason, 'dry_run');
  assert.equal(ctx.state.xingchiLongSession.afterRuns, expectedWindow(100));
  assert.equal(JSON.stringify(ctx.state).includes('历史'), false);
  assert.equal(JSON.stringify(ctx.state).includes('call_'), false);
});

test('高轮数遇早期未知项仍归档，诊断不泄露原始字段', t => {
  const warnings = [];
  t.mock.method(console, 'warn', text => warnings.push(text));
  const body = agentHistory(100);
  body.input.splice(1, 0, { type: 'private_unknown_type', secret: '私有正文以及凭据' });
  const original = structuredClone(body);
  const ctx = context();
  assert.ok(onProvider(body, ctx));
  assert.deepEqual(body, original);
  assert.equal(ctx.state.xingchiLongSession.beforeRuns, 101);
  assert.equal(ctx.state.xingchiLongSession.issueCounts.unsupported_item, 1);
  assert.equal(warnings.length, 0);
  for (const value of ['private_unknown_type', '私有正文', '/root', 'call_']) assert.equal(JSON.stringify(ctx.state).includes(value), false);
  onProvider(body, context('casa'));
  onProvider(agentHistory(100), context());
  onProvider(agentHistory(1), context());
  onProvider(agentHistory(100), context('xingchiapi', 'responses', { dryRun: true }));
  assert.equal(warnings.length, 0, '正常归档、低轮数、dryRun、其他供应商不发警告');
});

test('高轮数超字符预算时保留原文并警告，不因 console 缺失导致钩子失败', t => {
  const warnings = [];
  t.mock.method(console, 'warn', text => warnings.push(text));
  const ctx = context('xingchiapi', 'responses', { maxInputCharacters: 10000 });
  const body = agentHistory(100);
  assert.equal(onProvider(body, ctx), undefined);
  assert.equal(warnings.length, 1);
  assert.equal(ctx.state.xingchiLongSession.reason, 'input_character_limit');
  t.mock.property(globalThis, 'console', undefined);
  assert.equal(onProvider(body, context('xingchiapi', 'responses', { maxInputCharacters: 10000 })), undefined);
});

test('输入项和字符预算只旁路，不截断；编码膨胀后二次检查', () => {
  assert.equal(prepareRequest(textHistory(100), { maxInputItems: 100 }).report.reason, 'input_item_limit');
  assert.equal(prepareRequest(textHistory(100, 'x'.repeat(1000)), { maxInputCharacters: 10000 }).report.reason, 'input_character_limit');
  const body = textHistory(100);
  const length = JSON.stringify(body.input).length;
  assert.equal(prepareRequest(body, { maxInputCharacters: length }).report.reason, 'encoded_character_limit');
});

test('配置 schema 的基本边界在运行时也校验', () => {
  for (const options of [null, [], { provider: 'casa' }, { activateAtRuns: 100 }, { activateAtRuns: 2, keepRecentRuns: 8 }, { dryRun: 1 }, { diagnostics: 'false' }, { maxInputItems: NaN }]) {
    assert.throws(() => readOptions(options));
  }
  assert.equal(readOptions().activateAtRuns, 95);
});

test('模型路由后备尝试不污染其他供应商，原 body 对象保持不变', () => {
  const body = toolHistory(100);
  const snapshot = JSON.stringify(body);
  onProvider(body, context());
  assert.equal(onProvider(body, context('casa')), undefined);
  assert.equal(JSON.stringify(body), snapshot);
});

test('200 轮连续追加可恢复，归档后的计数重新累计而不触及 100', () => {
  for (let n = 95; n < 295; n++) {
    const body = n % 2 ? toolHistory(n) : textHistory(n);
    const result = prepareRequest(body);
    assert.equal(result.report.afterRuns, expectedWindow(n));
    assert.deepEqual(unpack(result.body.input), body.input);
  }
});

test('95 段归档后从 1 段重计，第 189 段再次归档；旧批次完全不变', () => {
  const a = prepareRequest(textHistory(95));
  const b = prepareRequest(textHistory(188));
  const c = prepareRequest(textHistory(189));
  assert.equal(a.report.afterRuns, 1);
  assert.equal(b.report.afterRuns, 94);
  assert.equal(c.report.afterRuns, 1);
  const first = a.body.input.find(item => decodeArchive(item));
  assert.deepEqual(b.body.input.find(item => decodeArchive(item)), first);
  assert.deepEqual(c.body.input.find(item => decodeArchive(item)), first);
  assert.equal(c.report.archiveBatches, 2);
});
