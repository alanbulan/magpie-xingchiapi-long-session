export function textHistory(rounds, padding = '') {
  const input = [{ role: 'system', content: '只执行合成验收任务。' }];
  for (let i = 0; i < rounds; i++) {
    input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: (i === 0 ? '最早保存的验证码是 XINGCHI_HISTORY_MARKER_3071。' : '用户历史 ' + i) + padding }] });
    input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已记录 ' + i }] });
  }
  input.push({ role: 'user', content: [{ type: 'input_text', text: '最早保存的验证码是什么？只回复验证码。' }] });
  return { model: 'gpt-6.1-sol', store: false, stream: false, max_output_tokens: 128, reasoning: { effort: 'low' }, input };
}

export function toolHistory(rounds) {
  const input = [{ role: 'user', content: '这是合成工具验收，历史工具都已执行完毕。' }];
  for (let i = 0; i < rounds; i++) {
    input.push({ type: 'function_call', id: 'fc_' + i, call_id: 'call_' + i, name: 'echo', arguments: '{ "value" : "历史 ' + i + '" }' });
    input.push({ type: 'function_call_output', call_id: 'call_' + i, output: '历史 ' + i });
  }
  input.push({ role: 'user', content: [{ type: 'input_text', text: '现在调用 echo，value 必须为 XINGCHI_LIVE_TOOL_OK。' }] });
  return {
    model: 'gpt-6.1-sol', input, store: false, stream: false, max_output_tokens: 256,
    reasoning: { effort: 'low' }, tool_choice: { type: 'function', name: 'echo' },
    tools: [{ type: 'function', name: 'echo', description: '合成回声工具，不执行任何系统操作', parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false }, strict: true }]
  };
}

// 模拟 Codex 多代理输入：子代理来信是新的输入边界，不能并入相邻 assistant 段。
export function agentHistory(rounds) {
  const body = toolHistory(rounds);
  body.input = body.input.flatMap((item, index) => item.type === 'function_call' ? [
    {
      type: 'agent_message', id: 'amsg_synthetic_' + index,
      author: '/root/synthetic_child', recipient: '/root',
      content: [{ type: 'input_text', text: '合成子代理进度 ' + index }],
      internal_chat_message_metadata_passthrough: { synthetic: true }
    },
    { type: 'reasoning', summary: [], encrypted_content: 'opaque_synthetic_' + index },
    item
  ] : [item]);
  return body;
}

// 子代理独立 input：继承父级尚未回传结果的调用，然后在自己的分支继续。
// 不创建真实代理，不执行这些历史工具；opaque 仅用于离线不变性验证。
export function subagentHistory(rounds, path = '/root/synthetic_child', marker = 'XINGCHI_CHILD_MARKER') {
  const body = agentHistory(rounds);
  body.input = [
    { role: 'system', content: '只执行合成子代理验收。' },
    { type: 'reasoning', summary: [], encrypted_content: 'opaque_parent_only' },
    { type: 'function_call', id: 'fc_parent_spawn', call_id: 'call_parent_spawn', name: 'spawn_agent', arguments: '{"task":"合成任务"}' },
    { role: 'developer', content: '当前代理路径：' + path + '。这是继承父级上下文后的独立分支。' },
    { type: 'agent_message', id: 'amsg_parent_assignment', author: '/root', recipient: path, content: [{ type: 'input_text', text: '本分支验证码：' + marker }] },
    ...body.input.map(item => item.type === 'agent_message' ? { ...item, author: '/root', recipient: path } : item)
  ];
  body.metadata = { synthetic_agent: path };
  return body;
}

export function searchRecords() {
  return [
    { type: 'web_search_call', id: 'ws_synthetic', status: 'completed', action: { type: 'search', query: '合成查询', queries: ['合成查询'] } },
    { type: 'tool_search_call', id: 'tsc_synthetic', call_id: 'call_search', status: 'completed', execution: 'client', arguments: { query: '查找合成回声工具' } },
    { type: 'tool_search_output', id: 'tso_synthetic', call_id: 'call_search', status: 'completed', execution: 'client', tools: [{ type: 'namespace', name: 'synthetic', tools: [{ type: 'function', name: 'echo', parameters: { type: 'object' } }] }] }
  ];
}

// 合成的具名上下文输出，形状取自 compact 后的 Goal 追加记录；不伪造工具调用。
export function goalContextOutput() {
  return { type: 'function_call_output', id: 'fco_synthetic_goal_context', name: 'goal_objective', namespace: 'agent',
    output: '合成 Goal 上下文：继续当前任务，不执行系统工具。',
    internal_chat_message_metadata_passthrough: { synthetic: true } };
}

// 一像素合成 PNG，仅供协议验收，不引用用户截图或任何业务文件。
export function imageBlock() {
  return { type: 'input_image', detail: 'low', image_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQSFgAAAHEASFiX4r9AAAAAElFTkSuQmCC' };
}

export function imageToolHistory(rounds) {
  const body = toolHistory(rounds);
  for (const index of [0, 3]) {
    const output = body.input.find(item => item.type === 'function_call_output' && item.call_id === 'call_' + index);
    if (output) output.output = [imageBlock()];
  }
  body.input.splice(1, 0, goalContextOutput());
  return body;
}
