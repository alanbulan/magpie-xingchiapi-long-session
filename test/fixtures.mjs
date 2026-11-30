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
