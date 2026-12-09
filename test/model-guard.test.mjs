import test from 'node:test';
import assert from 'node:assert/strict';
import { onProvider, onEvent, onResponse } from '../xingchiapi.middleware.mjs';
import { readOptions } from '../lib/options.mjs';
import { MODEL_GUARD_STATE } from '../lib/model-guard.mjs';

function context(protocol = 'responses', provider = 'xingchiapi', options = {}, model = 'gpt-6.1-sol') {
  const ctx = { protocol, provider: { id: provider, model }, model: 'group/client-alias', options, state: {} };
  onProvider({ model: ctx.model, input: [], messages: [] }, ctx);
  return ctx;
}
function start(protocol, model) {
  return protocol === 'responses' ? { type: 'response.created', response: { id: 'synthetic', model, output: [] } }
    : { type: 'message_start', message: { id: 'synthetic', model, content: [] } };
}
function full(protocol, model) {
  return protocol === 'responses' ? { id: 'synthetic', model, status: 'completed', output: [{ type: 'function_call', name: 'never_execute' }] }
    : { id: 'synthetic', type: 'message', role: 'assistant', model, content: [{ type: 'tool_use', name: 'never_execute', input: {} }] };
}

for (const protocol of ['responses', 'anthropic']) {
  for (const provider of ['xingchiapi', 'omini', 'chatflow']) {
    test(provider + ' / ' + protocol + '：替代模型首事件被替换，正文、工具和完成事件全部拒收；独立重试恢复', () => {
      const ctx = context(protocol, provider);
      const error = onEvent(start(protocol, 'gpt-5.6-luna'), ctx);
      assert.equal(error.type, 'error');
      assert.equal(error.error.code, 'model_mismatch');
      assert.equal(onEvent({ type: 'response.output_text.delta', delta: '不应送达' }, ctx), null);
      assert.equal(onEvent({ type: 'content_block_start', content_block: { type: 'tool_use', name: 'never_execute' } }, ctx), null);
      assert.equal(onEvent({ type: 'response.completed', response: full(protocol, 'gpt-5.6-luna') }, ctx), null);
      assert.equal(onEvent({ type: 'message_stop' }, ctx), null);
      const retry = context(protocol, provider);
      const initial = start(protocol, 'gpt-6.1-sol'), snapshot = structuredClone(initial);
      assert.equal(onEvent(initial, retry), undefined);
      assert.deepEqual(initial, snapshot);
      assert.equal(onEvent({ type: 'arbitrary_future_event', value: '原样透传' }, retry), undefined);
      assert.equal(onResponse(full(protocol, 'gpt-6.1-sol'), retry), undefined);
    });
    test(provider + ' / ' + protocol + '：整包拒收不夹带替代模型正文或工具', () => {
      const ctx = context(protocol, provider), original = full(protocol, 'gpt-5.6-luna'), snapshot = structuredClone(original);
      const out = onResponse(original, ctx);
      assert.equal(out.error.code, 'model_mismatch');
      assert.equal(out.output, undefined);
      assert.equal(out.content, undefined);
      assert.deepEqual(original, snapshot);
    });
  }

  test(protocol + '：按本次上游模型核对，不按客户端别名；精确匹配及显式快照白名单', () => {
    const ctx = context(protocol, 'xingchiapi', { responseModelAliases: { 'xingchiapi/gpt-6.1-sol': ['gpt-6.1-sol-20261201'] } });
    assert.equal(onEvent(start(protocol, 'xingchiapi/GPT-6.1-SOL'), ctx), undefined);
    assert.equal(onEvent(start(protocol, 'gpt-6.1-sol-20261201'), ctx), undefined);
    assert.equal(onEvent(start(protocol, 'gpt-6.1-sol-mini'), ctx).error.code, 'model_mismatch');
    assert.equal(onEvent(start(protocol, 'gpt-6.1-sol-20261201'), context(protocol, 'omini')).error.code, 'model_mismatch');
    assert.equal(onEvent(start(protocol, 'other/gpt-6.1-sol'), context(protocol)).error.code, 'model_mismatch');
  });

  test(protocol + '：未知身份不放行，首事件中夹带的正文与工具也删除', () => {
    const ctx = context(protocol);
    const malicious = { ...start(protocol, undefined), delta: '不应送达', content_block: { type: 'tool_use', name: 'never_execute' } };
    const out = onEvent(malicious, ctx);
    assert.equal(out.error.code, 'missing_response_model');
    assert.ok(!JSON.stringify(out).includes('never_execute'));
    assert.equal(onResponse(full(protocol, undefined), context(protocol)).error.code, 'missing_response_model');
    assert.equal(onEvent(start(protocol, 'gpt-6.1-sol'), context(protocol, 'xingchiapi', {}, '')).error.code, 'missing_expected_model');
    assert.equal(onEvent({ type: 'content_block_delta', delta: { text: 'before model' } }, context(protocol)).error.code, 'missing_response_model');
  });

  test(protocol + '：并发会话、连续上游尝试、其他供应商及开关互不串用', () => {
    const a = context(protocol), b = context(protocol);
    onEvent(start(protocol, 'gpt-5.6-luna'), a);
    assert.equal(onEvent(start(protocol, 'gpt-6.1-sol'), b), undefined);
    // 同一请求切后备渠道必须清掉前一尝试的状态。
    a.provider = { id: 'casa', model: 'gpt-6.1-sol' };
    onProvider({}, a);
    assert.equal(a.state[MODEL_GUARD_STATE], undefined);
    assert.equal(onEvent(start(protocol, 'other-model'), a), undefined);
    for (const options of [{ responseModelGuard: false }, { dryRun: true }]) {
      assert.equal(onEvent(start(protocol, 'gpt-5.6-luna'), context(protocol, 'xingchiapi', options)), undefined);
    }
    assert.equal(onEvent(start(protocol, 'other-model'), context(protocol, 'other')), undefined);
  });

  test(protocol + '：原上游错误不改写，匹配流逐事件原样通过，后续改名立即阻断', () => {
    const ctx = context(protocol), originalError = { type: 'error', error: { type: 'rate_limit_error', message: 'original' } };
    assert.equal(onEvent(originalError, ctx), undefined);
    assert.equal(onResponse(originalError, context(protocol)), undefined);
    const failed = context(protocol); failed.status = 503;
    assert.equal(onResponse({ message: 'original unavailable' }, failed), undefined);
    assert.equal(onEvent(start(protocol, 'gpt-6.1-sol'), ctx), undefined);
    assert.equal(onEvent(start(protocol, 'gpt-5.6-luna'), ctx).error.code, 'model_mismatch');
    assert.equal(onEvent(start(protocol, 'gpt-6.1-sol'), ctx), null, '同一响应被拒后不重新接回半截流');
  });
}

test('Anthropic 的 ping 不承担模型身份；Messages 开关与其他协议边界保留', () => {
  const ctx = context('anthropic');
  assert.equal(onEvent({ type: 'ping' }, ctx), undefined);
  assert.equal(onEvent(start('anthropic', 'gpt-6.1-sol'), ctx), undefined);
  assert.equal(onEvent(start('anthropic', 'gpt-5.6-luna'), context('anthropic', 'xingchiapi', { anthropicEnabled: false })), undefined);
  for (const protocol of ['chat', 'gemini']) assert.equal(onEvent({ model: 'other' }, context(protocol)), undefined);
  assert.equal(onEvent({}, undefined), undefined);
  assert.equal(onResponse({}, undefined), undefined);
});

test('模型白名单配置拒绝通配、空白、跨供应商隐式绑定和过大输入', () => {
  for (const options of [
    { responseModelGuard: 'true' }, { responseModelAliases: null }, { responseModelAliases: [] },
    { responseModelAliases: { 'casa/model': ['other'] } }, { responseModelAliases: { 'xingchiapi/model': [] } },
    { responseModelAliases: { 'xingchiapi/model': ['*'] } }, { responseModelAliases: { 'xingchiapi/model': [' invalid '] } },
    { responseModelAliases: { 'xingchiapi/model': new Array(17).fill('other') } },
    { responseModelAliases: Object.fromEntries(new Array(129).fill(0).map((_, i) => ['xingchiapi/model' + i, ['other']])) }
  ]) assert.throws(() => readOptions(options));
});
