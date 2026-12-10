import { PROVIDER_IDS } from './options.mjs';

// Sub2API may emit a marked, whitespace-only assistant message before the
// actual Codex response. Keep the state per provider attempt so a fallback
// cannot inherit another attempt's placeholder IDs.
export const RESPONSE_PLACEHOLDER_STATE = 'xingchiResponsePlaceholders';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isBlank(value) {
  return typeof value === 'string' && value.replace(/[\s\u200b\ufeff]/g, '') === '';
}

function blankTextPart(part) {
  if (!isRecord(part) || part.type !== 'output_text' || !isBlank(part.text)) return false;
  return Object.keys(part).every(key => key === 'type' || key === 'text' ||
    (['annotations', 'logprobs'].includes(key) && Array.isArray(part[key]) && !part[key].length));
}

function blankMessage(item) {
  return isRecord(item) && item.type === 'message' && item.role === 'assistant' &&
    typeof item.id === 'string' && item.id.startsWith('msg_subfirst_') &&
    Array.isArray(item.content) && item.content.every(blankTextPart);
}

function blankEvent(event) {
  switch (event.type) {
    case 'response.output_item.added':
    case 'response.output_item.done': return blankMessage(event.item);
    case 'response.content_part.added':
    case 'response.content_part.done': return blankTextPart(event.part);
    case 'response.output_text.delta': return isBlank(event.delta);
    case 'response.output_text.done': return isBlank(event.text);
    default: return false;
  }
}

function isPlaceholderOutputItem(item, state, responseId) {
  if (!blankMessage(item)) return false;
  if (state.ids.has(item.id)) return true;
  return typeof responseId === 'string' && responseId.startsWith('resp_subfirst_');
}

function enabled(ctx) {
  return ctx?.protocol === 'responses' && PROVIDER_IDS.includes(ctx.provider?.id) && ctx?.options?.dryRun !== true;
}

export function beginResponsePlaceholders(ctx) {
  if (!ctx?.state) return;
  delete ctx.state[RESPONSE_PLACEHOLDER_STATE];
  if (enabled(ctx)) ctx.state[RESPONSE_PLACEHOLDER_STATE] = { ids: new Set(), indexes: new Map() };
}

export function filterResponsePlaceholderEvent(event, ctx) {
  const state = ctx?.state?.[RESPONSE_PLACEHOLDER_STATE];
  if (!state || !isRecord(event)) return;
  const id = typeof event.item_id === 'string' ? event.item_id : event.item?.id;
  if (event.sub2api_placeholder === true && blankMessage(event.item) &&
      ['response.output_item.added', 'response.output_item.done'].includes(event.type)) {
    state.ids.add(id);
    if (Number.isInteger(event.output_index) && event.output_index >= 0) state.indexes.set(id, event.output_index);
  }
  if (state.ids.has(id)) {
    if (blankEvent(event)) return null;
    // An unexpected nonblank event is content, even when the upstream marked it.
    state.ids.delete(id);
    state.indexes.delete(id);
  }
  let result = filterOutput(event, state);
  if (Number.isInteger(event.output_index)) {
    const removedBefore = new Set([...state.indexes.values()].filter(index => index < event.output_index)).size;
    if (removedBefore) result = { ...(result ?? event), output_index: event.output_index - removedBefore };
  }
  return result;
}

function filterOutput(body, state, matchResponseId = false) {
  if (!state || !isRecord(body)) return;
  const container = isRecord(body.response) && Array.isArray(body.response.output) ? 'response' :
    Array.isArray(body.output) ? 'body' : null;
  if (!container) return;
  const source = container === 'response' ? body.response.output : body.output;
  const responseId = container === 'response' ? body.response.id : body.id;
  const output = source.filter(item => !isPlaceholderOutputItem(item, state, matchResponseId ? responseId : undefined));
  if (output.length === source.length) return;
  return container === 'response' ? { ...body, response: { ...body.response, output } } : { ...body, output };
}

export function filterResponsePlaceholder(body, ctx) {
  return filterOutput(body, ctx?.state?.[RESPONSE_PLACEHOLDER_STATE], true);
}
