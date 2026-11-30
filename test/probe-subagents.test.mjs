import test from 'node:test';
import assert from 'node:assert/strict';
import { probeSubagents } from '../scripts/probe-subagents.mjs';
import { analyzeInput } from '../lib/long-session.mjs';
import { decodeArchive } from '../lib/archive.mjs';

function fakeUpstream(requests) {
  return async (url, options) => {
    assert.equal(url.pathname, '/v1/responses');
    const body = JSON.parse(options.body);
    requests.push(body);
    const a = body.metadata.synthetic_agent.endsWith('_a');
    const marker = a ? 'XINGCHI_CHILD_A_6149' : 'XINGCHI_CHILD_B_7823';
    const output = typeof body.tool_choice === 'object' ? [
      { type: 'reasoning', encrypted_content: 'mock_returned_state_' + (a ? 'a' : 'b'), summary: [] },
      { type: 'function_call', call_id: a ? 'live_a' : 'live_b', name: 'echo', arguments: JSON.stringify({ value: marker }) }
    ] : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: marker }] }];
    const event = { type: 'response.completed', response: { status: 'completed', output, usage: { input_tokens: 100, output_tokens: 10 } } };
    return new Response(': keep-alive\n\ndata: ' + JSON.stringify(event) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
}

test('子代理线上验收脚本默认七次原始SSE，交错两个分支并回传各自真实输出', async () => {
  const requests = [];
  const report = await probeSubagents({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'synthetic', fetchImpl: fakeUpstream(requests) });
  assert.equal(report.passed, true);
  assert.equal(report.rows.length, 7);
  assert.equal(report.systemToolExecutions, 0);
  for (const request of requests) {
    assert.equal(request.stream, true);
    assert.ok(request.input.some(item => item.type === 'function_call_output' && item.namespace === 'agent' && item.name === 'goal_objective' && !Object.hasOwn(item, 'call_id')), '默认必须覆盖压缩后Goal上下文');
    assert.equal(request.input.filter(item => Array.isArray(item.output) && item.output.some(x => x.type === 'input_image')).length, 2, '默认必须覆盖两条图片工具结果');
    assert.equal(request.input.some(item => decodeArchive(item)), false, '默认不能偷偷先归档再宣称是安装验收');
    assert.ok(analyzeInput(request.input).runStarts.length >= 95);
  }
  for (const [index, id, other] of [[5, 'live_a', 'live_b'], [6, 'live_b', 'live_a']]) {
    const input = requests[index].input;
    assert.equal(input.some(item => item.type === 'function_call_output' && item.call_id === id), true);
    assert.equal(input.some(item => item.call_id === other), false);
    assert.equal(input.some(item => item.type === 'reasoning' && item.encrypted_content?.startsWith('mock_returned_state')), true);
  }
});

test('候选验收只有显式prepare才转换，仍保护父级未闭合调用并限制原生段数', async () => {
  const requests = [];
  const report = await probeSubagents({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'synthetic', prepare: true, fetchImpl: fakeUpstream(requests) });
  assert.equal(report.passed, true);
  for (const body of requests) {
    assert.ok(body.input.some(item => decodeArchive(item)));
    assert.ok(body.input.some(item => item.type === 'function_call' && item.call_id === 'call_parent_spawn'));
    for (const id of ['call_0', 'call_3']) {
      assert.ok(body.input.some(item => item.type === 'function_call' && item.call_id === id));
      assert.ok(body.input.some(item => item.type === 'function_call_output' && item.call_id === id && item.output[0].type === 'input_image'));
    }
    assert.ok(analyzeInput(body.input).runStarts.length < 95);
  }
  assert.ok(report.rows.every(row => row.clientSideArchive));
});

test('流式200中的失败不能误记通过或重新请求，保留上游错误码', async () => {
  let calls = 0;
  const report = await probeSubagents({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'synthetic', fetchImpl: async () => {
    calls++;
    return new Response('data: {"type":"response.failed","response":{"error":{"code":"session_turn_limit_exceeded"}}}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  assert.equal(calls, 1);
  assert.equal(report.passed, false);
  assert.equal(report.rows[0].code, 'session_turn_limit_exceeded');
  assert.equal(report.rows[0].completedEvents, 0);
});
