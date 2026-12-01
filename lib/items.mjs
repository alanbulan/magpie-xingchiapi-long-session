import { inspectContent, isObject, nonempty } from './content.mjs';

const roles = ['assistant', 'user', 'system', 'developer'];
const inputControls = ['configuration_update', 'compaction_trigger', 'context_compaction'];
export const ITEM_TYPES = ['message', 'agent_message', 'additional_tools', 'reasoning', 'compaction',
  'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output',
  'tool_search_call', 'tool_search_output', 'web_search_call', 'image_generation_call', 'local_shell_call',
  'item_reference', ...inputControls];

function carriesOpaqueState(item) {
  return (item.encrypted_content != null && item.encrypted_content !== '') ||
    (item.encrypted_function_args != null && item.encrypted_function_args !== '' &&
      (!Array.isArray(item.encrypted_function_args) || item.encrypted_function_args.length > 0));
}

// 外壳给出角色与依赖关系；内容按可表示性处理，不逐个工具名打补丁。
export function classifyItem(item) {
  if (!isObject(item)) return { error: 'unsupported_item' };
  const type = item.type || (typeof item.role === 'string' ? 'message' : '');
  if (type === 'message' || type === 'additional_tools') {
    if (!roles.includes(item.role)) return { error: 'unsupported_role' };
    const base = { assistant: item.role === 'assistant', privileged: ['system','developer'].includes(item.role), plainUser: item.role === 'user' };
    if (type === 'additional_tools') return Array.isArray(item.tools) ? { ...base, native: true, control: true } : { error: 'invalid_tools_control' };
    const content = inspectContent(item.content, item.role);
    return content.ok ? { ...base, native: content.mode === 'opaque' || carriesOpaqueState(item), media: content.media, opaque: content.mode === 'opaque' } : { error: 'non_text_content' };
  }
  if (type === 'agent_message') {
    if (!nonempty(item.author) || !nonempty(item.recipient)) return { error: 'invalid_agent_message' };
    const content = inspectContent(item.content);
    return content.ok ? { assistant: false, plainUser: true, native: content.mode === 'opaque', opaque: content.mode === 'opaque', media: content.media } : { error: 'invalid_agent_message' };
  }
  if (type === 'compaction') return typeof item.encrypted_content === 'string' ? { assistant: false, native: true, control: true } : { error: 'invalid_compaction' };
  if (inputControls.includes(type)) return { assistant: false, native: true, control: true };
  if (type === 'item_reference') return nonempty(item.id) ? { assistant: false, native: true, reference: item.id } : { error: 'invalid_reference' };
  if (type === 'reasoning') {
    // 可空字段和扩展摘要不影响其输出段身份；无法解释的对象状态只保留原生。
    const native = item.encrypted_content != null && typeof item.encrypted_content !== 'string';
    return { assistant: true, native };
  }
  if (type === 'image_generation_call') return { assistant: true, native: true, hosted: true };
  if (type === 'web_search_call') {
    // 已完成且无引用的旧服务端调用可以作为历史数据归档；不重新执行。
    return { assistant: true, native: item.status !== 'completed', hosted: true };
  }
  if (type === 'local_shell_call') {
    const id = nonempty(item.call_id) ? item.call_id : nonempty(item.id) ? item.id : undefined;
    return { assistant: true, native: true, call: id, family: 'function_call', hosted: true };
  }
  if (type === 'tool_search_call' || type === 'tool_search_output') {
    if (!['client','server'].includes(item.execution) || (item.call_id != null && !nonempty(item.call_id))) return { error: 'invalid_hosted_tool' };
    if (type === 'tool_search_call') return isObject(item.arguments) ? { assistant: true, native: true, call: item.call_id || undefined, family: 'tool_search', hosted: true } : { error: 'invalid_hosted_tool' };
    return Array.isArray(item.tools) && item.tools.every(tool => isObject(tool) && ['function','namespace'].includes(tool.type)) ? { assistant: false, native: true, result: item.call_id || undefined, family: 'tool_search', hosted: true } : { error: 'invalid_hosted_tool' };
  }
  const call = type === 'function_call' || type === 'custom_tool_call';
  const output = type === 'function_call_output' || type === 'custom_tool_call_output';
  if (!call && !output) return { error: 'unsupported_item' };
  if (type === 'function_call_output' && !Object.hasOwn(item,'call_id') &&
      typeof item.id === 'string' && /^fco_[A-Za-z0-9_-]+$/.test(item.id) && nonempty(item.name) && nonempty(item.namespace)) {
    const content = inspectContent(item.output);
    return content.ok ? { assistant: false, native: true, contextOutput: true, opaque: content.mode === 'opaque', media: content.media } : { error: 'non_text_tool_output' };
  }
  if (!nonempty(item.call_id)) return { error: 'missing_call_id' };
  if (call) {
    if (!nonempty(item.name) || typeof (type === 'function_call' ? item.arguments : item.input) !== 'string') return { error: 'invalid_tool_call' };
    return { assistant: true, call: item.call_id, family: type,
      native: carriesOpaqueState(item) || ['in_progress','incomplete'].includes(item.status) };
  }
  const content = inspectContent(item.output);
  return content.ok ? { assistant: false, result: item.call_id, family: type.slice(0,-7), native: content.mode === 'opaque',
    media: content.media, multimodalOutput: content.media > 0, opaque: content.mode === 'opaque' } : { error: 'non_text_tool_output' };
}
