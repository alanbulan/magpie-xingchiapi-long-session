import { pathToFileURL } from 'node:url';
import { subagentHistory, goalContextOutput, imageBlock } from '../test/fixtures.mjs';

const spec = [
  { path: '/root/synthetic_a', rounds: 100, marker: 'XINGCHI_CHILD_A_6149' },
  { path: '/root/synthetic_b', rounds: 189, marker: 'XINGCHI_CHILD_B_7823' }
];
const textOf = data => (data?.output || []).flatMap(x => x.content || []).filter(x => x.type === 'output_text').map(x => x.text).join('').trim();

function requestFor(branch, tools) {
  const body = subagentHistory(branch.rounds, branch.path, branch.marker);
  // fixtures 中的人工 opaque 状态只用于离线测试，不构造线上推理项。
  body.input = body.input.filter(item => item.type !== 'reasoning');
  for (const id of ['call_0', 'call_3']) {
    body.input.find(item => item.type === 'function_call_output' && item.call_id === id).output = [imageBlock()];
  }
  // compact 后的具名上下文不能再让整份历史被旁路；只使用合成文本。
  body.input.splice(4, 0, goalContextOutput());
  body.stream = true;
  body.include = ['reasoning.encrypted_content'];
  body.tool_choice = tools ? { type: 'function', name: 'echo' } : 'none';
  body.input[body.input.length - 1] = { role: 'user', content: [{ type: 'input_text', text: tools
    ? '这是合成验收。调用 echo，value 必须为 ' + branch.marker + '，不要执行其他工具。'
    : '只回复父代理分配给本分支的验证码。' }] };
  return body;
}

async function readResponse(response) {
  const decoder = new TextDecoder();
  let raw = '';
  for await (const bytes of response.body) {
    raw += decoder.decode(bytes, { stream: true });
    if (raw.length > 5000000) throw new Error('response_limit');
  }
  raw += decoder.decode();
  if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
    const data = JSON.parse(raw);
    return { data: null, code: data.error?.code || data.code || data.error?.type || 'unexpected_response', completed: 0, deltas: 0 };
  }
  const events = raw.replace(/\r\n/g, '\n').split('\n\n').map(frame => frame.split('\n')
    .filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n'))
    .filter(text => text && text !== '[DONE]').map(text => JSON.parse(text));
  const completed = events.filter(event => event.type === 'response.completed');
  const failure = events.find(event => ['error', 'response.failed', 'response.incomplete'].includes(event.type));
  return {
    data: completed.at(-1)?.response,
    code: failure ? (failure.code || failure.error?.code || failure.response?.error?.code || failure.type) : null,
    completed: completed.length,
    deltas: events.filter(event => ['response.output_text.delta', 'response.function_call_arguments.delta'].includes(event.type)).length
  };
}

// 默认发送原始完整历史，依赖已安装中间件。仅显式 prepare=true 才在脚本内转换。
// 不创建真实代理、不执行任何系统工具，最多七次合成 Responses SSE 请求。
export async function probeSubagents({ baseUrl, apiKey, model = 'gpt-6.1-sol', userAgent,
  prepare = false, timeoutMs = 90000, fetchImpl = fetch, onResult = () => {} }) {
  if (!baseUrl || !apiKey) throw new Error('必须明确提供测试端点和密钥');
  const url = new URL(baseUrl.replace(/\/$/, '') + '/responses');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('测试地址不合法');
  const transform = prepare ? (await import('../lib/long-session.mjs')).prepareRequest : null;
  const report = { mode: prepare ? 'candidate_prepared' : 'installed_raw', stream: true, systemToolExecutions: 0, rows: [], passed: false };
  async function ask(label, original, expected, toolCall = false) {
    if (report.rows.length >= 7) throw new Error('超过七次请求预算');
    const changed = transform?.(original);
    if (transform && !changed.body) throw new Error('候选归档未执行');
    const body = changed?.body || original;
    const row = { case: label, inputItems: original.input.length, clientSideArchive: !!transform };
    const start = performance.now();
    let data;
    try {
      const response = await fetchImpl(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json', 'user-agent': userAgent || 'magpie-xingchiapi-subagents-test/0.2.0' },
        body: JSON.stringify({ ...body, model })
      });
      row.http = response.status;
      const decoded = await readResponse(response);
      data = decoded.data;
      row.code = /^[a-zA-Z0-9_.-]{1,80}$/.test(decoded.code || '') ? decoded.code : decoded.code ? 'upstream_error' : null;
      row.completedEvents = decoded.completed;
      row.deltas = decoded.deltas;
      row.text = textOf(data);
      row.usage = data?.usage ? { ...data.usage, attribution: undefined } : null;
      row.returnedReasoningItems = (data?.output || []).filter(item => item.type === 'reasoning').length;
      if (toolCall) {
        const calls = (data?.output || []).filter(item => item.type === 'function_call');
        try { row.contentCorrect = calls.length === 1 && calls[0].name === 'echo' && JSON.parse(calls[0].arguments).value === expected; } catch { row.contentCorrect = false; }
      } else row.contentCorrect = row.text === expected;
      row.pass = response.ok && !decoded.code && decoded.completed === 1 && data?.status === 'completed' && row.contentCorrect;
    } catch (error) {
      row.pass = false;
      row.transportError = error.name === 'TimeoutError' ? 'timeout' : 'request_or_protocol_error';
    }
    row.elapsedMs = Math.round(performance.now() - start);
    report.rows.push(row);
    await onResult(row);
    return { row, data };
  }
  const a = requestFor(spec[0], false), b = requestFor(spec[1], false);
  let result = await ask('子代理A完整100段含父级未闭合调用', a, spec[0].marker);
  if (!result.row.pass) return report;
  const aOutput = result.data.output;
  result = await ask('子代理B完整189段含父级未闭合调用', b, spec[1].marker);
  if (!result.row.pass) return report;
  result = await ask('切回子代理A继续，不能串入B的状态', { ...a,
    input: a.input.concat(aOutput, { role: 'user', content: '再次只回复本分支验证码。' }) }, spec[0].marker);
  if (!result.row.pass) return report;
  const tools = spec.map(branch => requestFor(branch, true));
  const outputs = [];
  for (let i = 0; i < 2; i++) {
    result = await ask('子代理' + (i ? 'B' : 'A') + '独立工具调用', tools[i], spec[i].marker, true);
    if (!result.row.pass) return report;
    outputs.push(result.data.output);
  }
  for (let i = 0; i < 2; i++) {
    const call = outputs[i].find(item => item.type === 'function_call');
    result = await ask('子代理' + (i ? 'B' : 'A') + '完整输出与工具结果回传', { ...tools[i], tool_choice: 'none',
      input: tools[i].input.concat(outputs[i], { type: 'function_call_output', call_id: call.call_id, output: spec[i].marker },
        { role: 'user', content: '只回复刚才工具返回的完整字符串。' }) }, spec[i].marker);
    if (!result.row.pass) return report;
  }
  report.passed = report.rows.length === 7 && report.rows.every(row => row.pass);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = await probeSubagents({ baseUrl: process.env.XINGCHI_BASE_URL, apiKey: process.env.XINGCHI_API_KEY,
      model: process.env.XINGCHI_MODEL, userAgent: process.env.XINGCHI_USER_AGENT, prepare: process.argv.includes('--prepare'),
      onResult: row => console.error(JSON.stringify(row)) });
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
