import test from 'node:test';
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import { onProvider, onEvent } from '../xingchiapi.middleware.mjs';

// 复现 MagPie 0.1.5560 的边界：替换 data JSON，但保留原 event: 名称。
// 这是协议回归测试，不发送模型请求，也不冒充真实宿主端到端验收。
function wire(protocol, events) {
  const ctx = { protocol, provider: { id: 'xingchiapi', model: 'gpt-6.1-sol' }, options: {}, state: {} };
  onProvider({ input: [], messages: [] }, ctx);
  let output = ': keep-alive\n\n';
  for (const event of events) {
    const replacement = onEvent(event, ctx);
    if (replacement !== null) output += 'event: ' + event.type + '\ndata: ' + JSON.stringify(replacement ?? event) + '\n\n';
  }
  return output;
}
function messageEvents(model) {
  return [
    { type: 'ping' },
    { type: 'message_start', message: { id: 'msg_synthetic', type: 'message', role: 'assistant', model, content: [], stop_reason: null,
      stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '合成正常回复' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'synthetic_call', name: 'never_execute', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"value":1}' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 8 } },
    { type: 'message_stop' }
  ];
}
const params = { model: 'gpt-6.1-sol', max_tokens: 128, messages: [{ role: 'user', content: '合成协议测试' }] };
function clientFor(body) {
  return new Anthropic({ apiKey: 'synthetic-not-a-real-key', maxRetries: 0,
    fetch: async () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }) });
}

test('Anthropic 官方 SDK：替换模型的流无正文、无工具，finalMessage 明确失败；恢复流成功', async () => {
  const blocked = wire('anthropic', messageEvents('gpt-5.6-luna'));
  assert.ok(blocked.includes('event: message_start\ndata: {"type":"error"'));
  assert.ok(!blocked.includes('never_execute'));
  assert.ok(!blocked.includes('合成正常回复'));
  const stream = clientFor(blocked).messages.stream(params);
  let leaked = false;
  stream.on('text', () => { leaked = true; });
  stream.on('contentBlock', () => { leaked = true; });
  await assert.rejects(stream.finalMessage(), /request ended without sending any chunks/);
  assert.equal(leaked, false);
  const restored = await clientFor(wire('anthropic', messageEvents('gpt-6.1-sol'))).messages.stream(params).finalMessage();
  assert.equal(restored.model, 'gpt-6.1-sol');
  assert.equal(restored.content[0].text, '合成正常回复');
  assert.equal(restored.content[1].name, 'never_execute');
  assert.deepEqual(restored.content[1].input, { value: 1 });
});

test('Anthropic 官方原始流迭代器：收到 error 数据；原 event 名不被伪称为标准 error 帧', async () => {
  const events = [];
  const stream = await clientFor(wire('anthropic', messageEvents('gpt-5.6-luna'))).messages.create({ ...params, stream: true });
  for await (const event of stream) events.push(event);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'error');
  assert.equal(events[0].error.code, 'model_mismatch');
});

test('Responses 按 data.type 终止：保留原 wire 名也不输出替代正文或工具', () => {
  const events = [
    { type: 'response.created', response: { id: 'resp_synthetic', model: 'gpt-5.6-luna', output: [] } },
    { type: 'response.output_text.delta', delta: '不得送达' },
    { type: 'response.output_item.done', item: { type: 'function_call', name: 'never_execute', arguments: '{}' } },
    { type: 'response.completed', response: { model: 'gpt-5.6-luna', status: 'completed' } }
  ];
  const output = wire('responses', events);
  const data = output.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  assert.equal(data.length, 1);
  assert.equal(data[0].type, 'error');
  assert.equal(data[0].code, 'model_mismatch');
  assert.ok(!output.includes('never_execute'));
  assert.ok(!output.includes('不得送达'));
  assert.ok(!output.includes('response.completed'));
  const valid = events.map(event => event.type === 'response.created' ? { ...event, response: { ...event.response, model: 'gpt-6.1-sol' } }
    : event.type === 'response.completed' ? { ...event, response: { ...event.response, model: 'gpt-6.1-sol' } } : event);
  assert.ok(wire('responses', valid).includes('event: response.completed'));
});
