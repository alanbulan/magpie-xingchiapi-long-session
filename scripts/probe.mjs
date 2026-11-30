import { pathToFileURL } from 'node:url';
import { prepareRequest } from '../lib/long-session.mjs';
import { textHistory, toolHistory } from '../test/fixtures.mjs';

const MARKER = 'XINGCHI_HISTORY_MARKER_3071';
const TOOL_VALUE = 'XINGCHI_LIVE_TOOL_OK';
const textOf = response => (response.output || []).flatMap(item => item.content || []).filter(item => item.type === 'output_text').map(item => item.text).join('');

// 显式执行才发请求；只用合成内容，最多七次，不重试、不执行系统工具。
export async function probe({ baseUrl, apiKey, model = 'gpt-6.1-sol', userAgent, onResult = () => {} }) {
  if (!baseUrl || !apiKey) throw new Error('必须明确提供测试端点和密钥');
  const url = new URL(baseUrl.replace(/\/$/, '') + '/responses');
  if (url.username || url.password) throw new Error('地址中不能含凭据');
  const rows = [];
  let count = 0;
  async function ask(label, body, expectedStatus = 200) {
    if (++count > 7) throw new Error('超过单次测试请求预算');
    const started = performance.now();
    const row = { case: label, expectedStatus, requestNumber: count };
    let data;
    try {
      const response = await fetch(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
        headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json', 'user-agent': userAgent || 'magpie-xingchiapi-long-session-test/0.1.3' },
        body: JSON.stringify({ ...body, model })
      });
      row.http = response.status;
      const raw = await response.text();
      if (body.stream && response.ok) {
        const frames = raw.replace(/\r\n/g, '\n').split('\n\n').map(frame => frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')).filter(x => x && x !== '[DONE]');
        const events = frames.map(frame => JSON.parse(frame));
        const completed = events.filter(event => event.type === 'response.completed');
        const failed = events.find(event => ['error', 'response.failed', 'response.incomplete'].includes(event.type));
        data = completed.at(-1)?.response;
        row.streamCompletedEvents = completed.length;
        row.streamDeltas = events.filter(event => event.type === 'response.output_text.delta').length;
        if (failed || !data || completed.length !== 1) throw new Error('流式未正常完成');
      } else {
        try { data = JSON.parse(raw); } catch { throw new Error('响应不是可解析的 JSON'); }
      }
      row.code = data?.error?.code || data?.code || null;
      row.responseStatus = data?.status;
      // 保留原始聚合用量；跳过 MagPie 可能追加的逐消息 attribution 大表。
      row.usage = data?.usage ? { ...data.usage, attribution: undefined } : null;
      row.text = data ? textOf(data).slice(0, 300) : '';
      row.pass = response.status === expectedStatus && (expectedStatus !== 400 || row.code === 'session_turn_limit_exceeded');
      if (expectedStatus === 200 && data?.status !== 'completed') row.pass = false;
    } catch (error) {
      row.pass = false;
      // 不记录 fetch 的地址或完整错误体，避免用户误把凭据带入报告。
      row.transportError = error.name === 'TimeoutError' ? 'timeout' : 'request_or_protocol_error';
    }
    row.elapsedMs = Math.round(performance.now() - started);
    rows.push(row);
    await onResult(row);
    return { row, data };
  }

  let result = await ask('原生99段基线', textHistory(99));
  result.row.memoryCorrect = result.row.text?.trim() === MARKER;
  if (!result.row.pass || !result.row.memoryCorrect) return { passed: false, rows, reason: 'baseline_unavailable' };
  result = await ask('原生100段边界', textHistory(100), 400);
  if (!result.row.pass) return { passed: false, rows, reason: 'boundary_differs_from_reference' };
  for (const n of [100, 101]) {
    result = await ask('归档' + n + '段并回忆首轮验证码', prepareRequest(textHistory(n)).body);
    result.row.memoryCorrect = result.row.text?.trim() === MARKER;
    if (!result.row.pass || !result.row.memoryCorrect) return { passed: false, rows, reason: 'archive_or_memory_failed' };
  }
  const toolRequest = toolHistory(100);
  result = await ask('归档100轮后请求真实工具结构', prepareRequest(toolRequest).body);
  const calls = result.data?.output?.filter(item => item.type === 'function_call') || [];
  let argumentsOK = false;
  try { argumentsOK = calls.length === 1 && calls[0].name === 'echo' && JSON.parse(calls[0].arguments).value === TOOL_VALUE; } catch { /* 只接受完整、正确的参数。 */ }
  result.row.toolArgumentsCorrect = argumentsOK;
  if (!result.row.pass || !argumentsOK) return { passed: false, rows, reason: 'tool_call_failed' };
  const next = {
    ...toolRequest, tool_choice: 'none',
    input: toolRequest.input.concat(result.data.output, { type: 'function_call_output', call_id: calls[0].call_id, output: TOOL_VALUE }, { role: 'user', content: '只回复刚才工具返回的完整字符串。' })
  };
  const prepared = prepareRequest(next);
  if (!prepared.body) return { passed: false, rows, reason: 'new_output_not_supported', diagnostic: prepared.report };
  result = await ask('原生工具结果回传并继续', prepared.body);
  result.row.toolResultCorrect = result.row.text?.trim() === TOOL_VALUE;
  if (!result.row.pass || !result.row.toolResultCorrect) return { passed: false, rows, reason: 'tool_result_failed' };
  result = await ask('归档101段保留原生SSE', { ...prepareRequest(textHistory(101)).body, stream: true });
  result.row.memoryCorrect = result.row.text?.trim() === MARKER;
  return { passed: result.row.pass && result.row.memoryCorrect, rows, reason: 'completed' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = await probe({
      baseUrl: process.env.XINGCHI_BASE_URL, apiKey: process.env.XINGCHI_API_KEY,
      model: process.env.XINGCHI_MODEL, userAgent: process.env.XINGCHI_USER_AGENT,
      onResult: row => console.error(JSON.stringify(row))
    });
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
