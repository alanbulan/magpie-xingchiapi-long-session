import test from 'node:test';
import assert from 'node:assert/strict';
import { onProvider } from '../xingchiapi.middleware.mjs';
import { analyzeInput } from '../lib/analysis.mjs';
import { decodeArchive } from '../lib/archive.mjs';
import { analyzeAnthropicMessages, decodeAnthropicArchive } from '../lib/anthropic.mjs';
import { toolHistory, subagentHistory } from './fixtures.mjs';

const context = (id, protocol, options) => ({ provider: { id }, protocol, options, state: {} });
function anthropicHistory(n) {
  const messages = [];
  for (let i = 0; i < n; i++) {
    messages.push(
      { role: 'user', content: '合成任务' + i },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: '合成历史思考', signature: 'synthetic_' + i },
        { type: 'tool_use', id: 'call_' + i, name: 'echo', input: { value: i } }
      ] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_' + i, content: '合成结果' + i }] }
    );
  }
  messages.push({ role: 'user', content: '继续合成任务' });
  return { model: '任意路由别名', system: '原始系统指令', messages, stream: true, max_tokens: 64000,
    tools: [{ name: 'echo', input_schema: { type: 'object' } }], tool_choice: { type: 'auto' },
    thinking: { type: 'adaptive' }, output_config: { effort: 'max' }, metadata: { user_id: 'synthetic' } };
}
const protocols = [
  { protocol: 'responses', key: 'input', history: toolHistory, decode: decodeArchive, analyze: analyzeInput },
  { protocol: 'anthropic', key: 'messages', history: anthropicHistory, decode: decodeAnthropicArchive, analyze: analyzeAnthropicMessages }
];

for (const spec of protocols) {
  const { protocol, key, history, decode, analyze } = spec;
  for (const provider of ['xingchiapi', 'omini', 'chatflow']) for (const n of [94, 95, 100, 189]) {
    test(provider + ' / ' + protocol + '：' + n + ' 段按实际供应商保护，其他字段和原始历史不变', () => {
      const body = history(n), original = structuredClone(body), ctx = context(provider, protocol);
      body.model = original.model = '另一家厂商的路由别名';
      const out = onProvider(body, ctx);
      assert.deepEqual(body, original);
      assert.equal(ctx.state.xingchiLongSession.beforeRuns, n);
      if (n < 95) {
        assert.equal(out, undefined);
        assert.equal(ctx.state.xingchiLongSession.reason, 'below_threshold');
        return;
      }
      assert.ok(out);
      assert.ok(analyze(out[key]).runStarts.length < 95);
      assert.deepEqual(out[key].flatMap(item => decode(item) || [item]), original[key]);
      assert.deepEqual({ ...out, [key]: [] }, { ...original, [key]: [] });
      assert.equal(onProvider(out, context(provider, protocol)), undefined, '重复经过钩子不嵌套归档');
    });
  }

  test(protocol + '：只允许三个精确供应商 ID，模型别名不能使其他厂商误命中', () => {
    for (const id of ['casa', 'openai', 'anthropic', 'omini2', 'omni', 'Omini', 'chatflow2', 'Chatflow', 'xingchiapi2', '', null, undefined]) {
      for (const model of ['omini/gpt-6-astra', 'chatflow/gpt-6-astra']) {
        const body = history(100), before = structuredClone(body), ctx = context(id, protocol);
        body.model = before.model = model;
        assert.equal(onProvider(body, ctx), undefined);
        assert.deepEqual(body, before);
        assert.deepEqual(ctx.state, {});
      }
    }
    assert.equal(onProvider(history(100), undefined), undefined);
    assert.equal(onProvider(history(100), { protocol }), undefined);
  });

  for (const provider of ['omini', 'chatflow']) test(provider + ' / ' + protocol + '：dryRun 和不支持的协议保持原请求', () => {
    const body = history(100), before = structuredClone(body);
    const ctx = context(provider, protocol, { dryRun: true });
    assert.equal(onProvider(body, ctx), undefined);
    assert.equal(ctx.state.xingchiLongSession.reason, 'dry_run');
    for (const other of ['chat', 'gemini', '', undefined]) {
      const skipped = context(provider, other);
      assert.equal(onProvider(body, skipped), undefined);
      assert.deepEqual(skipped.state, {});
    }
    assert.deepEqual(body, before);
  });
}

for (const provider of ['omini', 'chatflow']) test(provider + '：父子分支独立保护，厂商后备尝试不串用已归档请求', () => {
  for (const path of ['/root', '/root/child']) {
    const body = subagentHistory(100, path), original = structuredClone(body);
    const out = onProvider(body, context(provider, 'responses'));
    assert.ok(out);
    assert.deepEqual(out.input.flatMap(item => decodeArchive(item) || [item]), original.input);
    assert.equal(onProvider(body, context('casa', 'responses')), undefined);
    assert.deepEqual(body, original);
  }
});

for (const provider of ['omini', 'chatflow']) test(provider + '：Anthropic 可独立关闭，Responses 不受该开关影响', () => {
  assert.equal(onProvider(anthropicHistory(100), context(provider, 'anthropic', { anthropicEnabled: false })), undefined);
  assert.ok(onProvider(toolHistory(100), context(provider, 'responses', { anthropicEnabled: false })));
});
