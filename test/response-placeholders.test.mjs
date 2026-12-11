import test from 'node:test';
import assert from 'node:assert/strict';
import { onEvent, onProvider, onResponse } from '../xingchiapi.middleware.mjs';

function context(options = {}) {
  const ctx = { protocol: 'responses', provider: { id: 'omini', model: 'gpt-6-astra' }, options, state: {} };
  onProvider({ input: [] }, ctx);
  return ctx;
}

const placeholderId = 'msg_subfirst_synthetic';
const normalId = 'msg_normal_synthetic';

test('过滤 Sub2API 标记的空白占位流，保留正常空格、换行、工具和推理', () => {
  const ctx = context({ responseModelGuard: false });
  const events = [
    { type: 'response.output_item.added', output_index: 0, sub2api_placeholder: true,
      item: { type: 'message', id: placeholderId, role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: placeholderId,
      sub2api_placeholder: true, part: { type: 'output_text', text: '' } },
    { type: 'response.output_text.delta', output_index: 0, item_id: placeholderId,
      sub2api_placeholder: true, delta: ' ' },
    { type: 'response.output_text.done', output_index: 0, item_id: placeholderId,
      sub2api_placeholder: true, text: ' ' },
    { type: 'response.output_item.done', output_index: 0, sub2api_placeholder: true,
      item: { type: 'message', id: placeholderId, role: 'assistant', content: [{ type: 'output_text', text: ' ' }] } },
    { type: 'response.output_text.delta', output_index: 1, item_id: normalId, delta: '  保留\n' },
    { type: 'response.output_item.done', output_index: 2,
      item: { type: 'function_call', id: 'fc_keep', name: 'keep', arguments: '{}' } },
    { type: 'response.reasoning_summary_text.delta', output_index: 3, delta: '\n' },
  ];
  const filteredEvents = events.map(event => onEvent(event, ctx));
  assert.deepEqual(filteredEvents.slice(0, 5), [null, null, null, null, null]);
  for (let index = 5; index < events.length; index++) {
    assert.deepEqual(filteredEvents[index], { ...events[index], output_index: events[index].output_index - 1 });
  }
  const completed = { type: 'response.completed', response: { model: 'gpt-6-astra', output: [
    { type: 'message', id: placeholderId, role: 'assistant', content: [{ type: 'output_text', text: ' ' }] },
    { type: 'message', id: normalId, role: 'assistant', content: [{ type: 'output_text', text: '保留' }] },
    { type: 'function_call', id: 'fc_keep', name: 'keep', arguments: '{}' },
  ] } };
  const filtered = onEvent(completed, ctx);
  assert.equal(filtered.response.output.length, 2);
  assert.equal(filtered.response.output[0].id, normalId);
  assert.equal(filtered.response.output[1].type, 'function_call');
});

test('非流式完成包按 Sub2API ID 前缀清理占位，普通空白消息不受影响', () => {
  const ctx = context({ responseModelGuard: false });
  const body = { id: 'resp_subfirst_synthetic', model: 'gpt-6-astra', output: [
    { type: 'message', id: placeholderId, role: 'assistant', content: [{ type: 'output_text', text: ' \u200b' }] },
    { type: 'message', id: 'msg_regular_blank', role: 'assistant', content: [{ type: 'output_text', text: ' ' }] },
    { type: 'message', id: normalId, role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] },
  ] };
  const filtered = onResponse(body, ctx);
  assert.deepEqual(filtered.output.map(item => item.id), ['msg_regular_blank', normalId]);
  assert.deepEqual(body.output.map(item => item.id), [placeholderId, 'msg_regular_blank', normalId]);
  const unrelated = { id: 'resp_regular', model: 'gpt-6-astra', output: [body.output[0]] };
  assert.deepEqual(onResponse(unrelated, context({ responseModelGuard: false })), { ...unrelated, output: [] });
});

test('占位过滤仅适用于目标 Responses 供应商且 dryRun 可旁路', () => {
  for (const ctx of [
    { protocol: 'anthropic', provider: { id: 'omini', model: 'gpt-6-astra' }, options: { responseModelGuard: false }, state: {} },
    { protocol: 'responses', provider: { id: 'openai', model: 'gpt-6-astra' }, options: { responseModelGuard: false }, state: {} },
    { protocol: 'responses', provider: { id: 'omini', model: 'gpt-6-astra' }, options: { responseModelGuard: false, dryRun: true }, state: {} },
  ]) {
    onProvider({ input: [] }, ctx);
    const event = { type: 'response.output_item.added', output_index: 0, sub2api_placeholder: true,
      item: { type: 'message', id: placeholderId, role: 'assistant', content: [] } };
    assert.equal(onEvent(event, ctx), undefined);
  }
});

test('带标记但含正文、注释、工具或未知内容的输出不被当作占位删除', () => {
  const ctx = context({ responseModelGuard: false });
  for (const content of [
    [{ type: 'output_text', text: '正文' }],
    [{ type: 'output_text', text: ' ', annotations: [{ type: 'url_citation', url: 'https://example.invalid/' }] }],
    [{ type: 'output_text', text: ' ', logprobs: [{ token: ' ' }] }],
    [{ type: 'output_text', text: ' ', extension: { preserve: true } }],
    [{ type: 'refusal', refusal: '保留' }],
    [{ type: 'function_call', name: 'keep', arguments: '{}' }],
    [{ type: 'future_media', payload: 'keep' }],
  ]) {
    const item = { type: 'message', id: placeholderId, role: 'assistant', content };
    assert.equal(onEvent({ type: 'response.output_item.added', output_index: 0, sub2api_placeholder: true, item }, ctx), undefined);
    assert.equal(onResponse({ id: 'resp_subfirst_synthetic', output: [item] }, ctx), undefined);
  }
  for (const type of ['function_call', 'computer_call', 'reasoning']) {
    assert.equal(onEvent({ type: 'response.output_item.added', sub2api_placeholder: true,
      item: { id: placeholderId, type, role: 'assistant', content: [] } }, ctx), undefined);
  }
});

test('完整事件序列在删除多个占位后保持输出位置、完成包和工具关联一致', () => {
  const ctx = context({ responseModelGuard: false });
  const placeholder = (id, index) => ({ type: 'response.output_item.added', output_index: index,
    sub2api_placeholder: true, item: { id, type: 'message', role: 'assistant', content: [] } });
  const first = 'msg_subfirst_one', second = 'msg_subfirst_two';
  assert.equal(onEvent(placeholder(first, 0), ctx), null);
  assert.equal(onEvent({ type: 'response.content_part.done', item_id: first, output_index: 0,
    part: { type: 'output_text', text: ' ', annotations: [], logprobs: [] } }, ctx), null);
  const tool = { type: 'function_call', id: 'fc_keep', call_id: 'call_keep', name: 'keep', arguments: '{}' };
  const addedTool = { type: 'response.output_item.added', output_index: 1, item: tool };
  assert.deepEqual(onEvent(addedTool, ctx), { ...addedTool, output_index: 0 });
  assert.equal(onEvent(placeholder(second, 2), ctx), null);
  const reasoning = { type: 'reasoning', id: 'rs_keep', summary: [] };
  const addedReasoning = { type: 'response.output_item.added', output_index: 3, item: reasoning };
  assert.deepEqual(onEvent(addedReasoning, ctx), { ...addedReasoning, output_index: 1 });
  const textDelta = { type: 'response.output_text.delta', sequence_number: 20, output_index: 4,
    content_index: 0, item_id: normalId, delta: '  正文\n' };
  assert.deepEqual(onEvent(textDelta, ctx), { ...textDelta, output_index: 2 });
  const output = [
    { ...placeholder(first, 0).item, content: [{ type: 'output_text', text: ' ' }] }, tool,
    { ...placeholder(second, 2).item, content: [{ type: 'output_text', text: '\n' }] }, reasoning,
    { id: normalId, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '  正文\n' }] },
  ];
  for (const type of ['response.completed', 'response.incomplete', 'response.failed']) {
    const event = { type, response: { id: 'resp_fixture', output, usage: { output_tokens: 10 } } };
    assert.deepEqual(onEvent(event, ctx), { ...event, response: { ...event.response, output: [tool, reasoning, output[4]] } });
    assert.equal(event.response.output.length, 5, 'upstream object remains unchanged');
  }
});

test('普通空白消息、无标记流和其他响应的同名前缀保持原样', () => {
  const ctx = context({ responseModelGuard: false });
  const item = { type: 'message', id: placeholderId, role: 'assistant', content: [{ type: 'output_text', text: ' ' }] };
  assert.equal(onEvent({ type: 'response.output_item.added', output_index: 0, item }, ctx), undefined);
  assert.equal(onEvent({ type: 'response.completed', response: { id: 'resp_subfirst_synthetic', output: [item] } }, ctx), undefined);
  assert.equal(onResponse({ id: 'resp_regular', output: [item] }, ctx), undefined);
  const markedOrdinary = { type: 'response.output_item.added', output_index: 0, sub2api_placeholder: true,
    item: { ...item, id: 'msg_ordinary_blank' } };
  assert.equal(onEvent(markedOrdinary, ctx), undefined);
});

test('每次供应商尝试重置占位和索引状态，模型校验先于占位过滤', () => {
  const ctx = context();
  assert.equal(onEvent({ type: 'response.created', response: { model: 'gpt-6-astra' } }, ctx), undefined);
  const marked = { type: 'response.output_item.added', output_index: 0, sub2api_placeholder: true,
    item: { type: 'message', id: placeholderId, role: 'assistant', content: [] } };
  assert.equal(onEvent(marked, ctx), null);
  onProvider({ input: [] }, ctx);
  const mismatch = { ...marked, response: { model: 'gpt-other' } };
  assert.equal(onEvent(mismatch, ctx).error.code, 'model_mismatch');
  assert.equal(onEvent({ type: 'response.output_text.delta', output_index: 1, delta: '不能泄漏' }, ctx), null);
  onProvider({ input: [] }, ctx);
  assert.equal(onEvent({ type: 'response.created', response: { model: 'gpt-6-astra' } }, ctx), undefined);
  assert.equal(onEvent({ type: 'response.output_text.delta', output_index: 0, delta: '恢复' }, ctx), undefined);
});

test('三家供应商的普通 ID 零宽空白消息不再进入历史，分片空格不会提前泄漏', () => {
  for (const provider of ['xingchiapi', 'omini', 'chatflow']) {
    const ctx = { protocol: 'responses', provider: { id: provider, model: 'gpt-6.1-sol' }, options: {}, state: {} };
    onProvider({ input: [] }, ctx);
    assert.equal(onEvent({ type: 'response.created', response: { model: 'gpt-6.1-sol' } }, ctx), undefined);
    const id = 'msg_18f00a5df07416a00000baa1';
    const added = { type: 'response.output_item.added', output_index: 0,
      item: { type: 'message', id, role: 'assistant', status: 'in_progress', content: [] } };
    assert.equal(onEvent(added, ctx), undefined, 'an empty added envelope may still become a real answer');
    assert.equal(onEvent({ type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: id,
      part: { type: 'output_text', text: '', annotations: [] } }, ctx), undefined);
    for (const delta of [' ', '\u200b', '\n']) {
      assert.equal(onEvent({ type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: id, delta }, ctx), null);
    }
    const text = ' \u200b\n';
    assert.equal(onEvent({ type: 'response.output_text.done', output_index: 0, content_index: 0, item_id: id, text }, ctx), null);
    assert.equal(onEvent({ type: 'response.content_part.done', output_index: 0, content_index: 0, item_id: id,
      part: { type: 'output_text', text, annotations: [] } }, ctx), null);
    const blank = { ...added.item, status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    assert.equal(onEvent({ type: 'response.output_item.done', output_index: 0, item: blank }, ctx), null);
    const tool = { type: 'function_call', id: 'fc_after_blank', call_id: 'call_after_blank', name: 'keep', arguments: '{}' };
    const toolEvent = { type: 'response.output_item.added', output_index: 1, item: tool, sequence_number: 20 };
    assert.deepEqual(onEvent(toolEvent, ctx), { ...toolEvent, output_index: 0 });
    for (const type of ['response.completed', 'response.incomplete', 'response.failed']) {
      const event = { type, response: { id: 'resp_regular', model: 'gpt-6.1-sol', output: [blank, tool], usage: { output_tokens: 2 } } };
      assert.deepEqual(onEvent(event, ctx), { ...event, response: { ...event.response, output: [tool] } });
    }
  }
});

test('正常回答先发空内容及空格换行时，首个正文增量带回完整前缀', () => {
  for (const prefix of ['  \n', ' \u200b\n', '\ufeff ']) {
    const ctx = context({ responseModelGuard: false });
    const id = 'msg_real_prefix';
    const added = { type: 'response.output_item.added', output_index: 0,
      item: { type: 'message', id, role: 'assistant', content: [] } };
    assert.equal(onEvent(added, ctx), undefined);
    assert.equal(onEvent({ type: 'response.output_text.delta', item_id: id, output_index: 0, content_index: 0, delta: prefix }, ctx), null);
    const delta = { type: 'response.output_text.delta', item_id: id, output_index: 0, content_index: 0, sequence_number: 3, delta: '正文\n' };
    assert.deepEqual(onEvent(delta, ctx), { ...delta, delta: prefix + delta.delta });
    const trailing = { ...delta, sequence_number: 4, delta: '  \n' };
    assert.equal(onEvent(trailing, ctx), undefined, 'whitespace inside a visible message streams unchanged');
    const item = { ...added.item, content: [{ type: 'output_text', text: prefix + '正文\n  \n' }] };
    assert.equal(onEvent({ type: 'response.output_item.done', output_index: 0, item }, ctx), undefined);
    assert.equal(onEvent({ type: 'response.completed', response: { output: [item] } }, ctx), undefined);
  }
});

test('非流式和仅完成事件中的无标记零宽空白项可清理，普通空白及有语义内容保留', () => {
  const blank = { type: 'message', id: 'msg_regular_zero_width', role: 'assistant', content: [{ type: 'output_text', text: ' \u200b' }] };
  const preserved = [
    { ...blank, id: 'msg_spaces', content: [{ type: 'output_text', text: ' \n\t' }] },
    { ...blank, id: 'msg_empty', content: [] },
    { ...blank, id: 'msg_text', content: [{ type: 'output_text', text: ' \u200b正文' }] },
    { ...blank, id: 'msg_annotation', content: [{ type: 'output_text', text: ' \u200b', annotations: [{ type: 'url_citation', url: 'https://example.invalid/' }] }] },
    { ...blank, id: 'msg_logprobs', content: [{ type: 'output_text', text: '\u200b', logprobs: [{ token: '\u200b' }] }] },
    { ...blank, id: 'msg_extension', content: [{ type: 'output_text', text: '\u200b', extension: { preserve: true } }] },
    { ...blank, id: 'msg_refusal', content: [{ type: 'refusal', refusal: '保留' }] },
    { ...blank, id: 'msg_other_role', role: 'user' },
    { type: 'reasoning', id: 'rs_zero_width', summary: [{ type: 'summary_text', text: '\u200b' }] },
  ];
  for (const type of ['response.completed', 'response.incomplete', 'response.failed']) {
    const event = { type, response: { id: 'resp_regular', output: [blank, ...preserved], usage: { output_tokens: 9 } } };
    assert.deepEqual(onEvent(event, context({ responseModelGuard: false })), { ...event, response: { ...event.response, output: preserved } });
  }
  const body = { id: 'resp_regular', output: [blank, ...preserved] };
  assert.deepEqual(onResponse(body, context({ responseModelGuard: false })), { ...body, output: preserved });
  assert.equal(body.output.length, 10);
});

test('增量可在无 added 事件时识别零宽占位，含注释的结束项仍保留', () => {
  const ctx = context({ responseModelGuard: false });
  const id = 'msg_no_added';
  assert.equal(onEvent({ type: 'response.output_text.delta', item_id: id, output_index: 0, delta: ' \u200b' }, ctx), null);
  const annotated = { type: 'output_text', text: ' \u200b', annotations: [{ type: 'url_citation', url: 'https://example.invalid/' }] };
  assert.equal(onEvent({ type: 'response.content_part.done', item_id: id, output_index: 0, part: annotated }, ctx), undefined);
  const item = { type: 'message', id, role: 'assistant', content: [annotated] };
  assert.equal(onEvent({ type: 'response.output_item.done', item, output_index: 0 }, ctx), undefined);
  assert.equal(onEvent({ type: 'response.completed', response: { output: [item] } }, ctx), undefined);
});

test('added 已带零宽空白时保留空外壳，后续正文能取回原始前缀', () => {
  const ctx = context({ responseModelGuard: false });
  const id = 'msg_added_prefix';
  const added = { type: 'response.output_item.added', output_index: 0,
    item: { type: 'message', id, role: 'assistant', content: [{ type: 'output_text', text: ' \u200b', annotations: [] }] } };
  assert.deepEqual(onEvent(added, ctx), { ...added, item: { ...added.item, content: [{ ...added.item.content[0], text: '' }] } });
  const part = { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: id, part: added.item.content[0] };
  assert.deepEqual(onEvent(part, ctx), { ...part, part: { ...part.part, text: '' } });
  const delta = { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: id, delta: '正文' };
  assert.deepEqual(onEvent(delta, ctx), { ...delta, delta: ' \u200b正文' });
});

test('新供应商尝试不继承尚未确认的零宽前缀', () => {
  const ctx = context({ responseModelGuard: false });
  const event = { type: 'response.output_text.delta', item_id: 'msg_reused', output_index: 0, delta: ' \u200b' };
  assert.equal(onEvent(event, ctx), null);
  onProvider({ input: [] }, ctx);
  assert.equal(onEvent({ ...event, delta: '新请求' }, ctx), undefined);
});
