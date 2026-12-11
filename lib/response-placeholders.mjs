import { PROVIDER_IDS } from './options.mjs';

// Relay placeholders can have ordinary message IDs and contain only spaces
// plus U+200B. Keep state per attempt, and hold blank text prefixes until the
// message contains visible text or finishes. An empty added item alone is not
// enough to identify a placeholder.
export const RESPONSE_PLACEHOLDER_STATE = 'xingchiResponsePlaceholders';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isBlank(value) {
  return typeof value === 'string' && value.replace(/[\s\u200b\ufeff]/g, '') === '';
}

function hasZeroWidth(value) {
  return typeof value === 'string' && /[\u200b\ufeff]/.test(value);
}

function blankTextPart(part) {
  if (!isRecord(part) || part.type !== 'output_text' || !isBlank(part.text)) return false;
  return Object.keys(part).every(key => key === 'type' || key === 'text' ||
    (['annotations', 'logprobs'].includes(key) && Array.isArray(part[key]) && !part[key].length));
}

function blankMessage(item) {
  return isRecord(item) && item.type === 'message' && item.role === 'assistant' &&
    typeof item.id === 'string' &&
    Array.isArray(item.content) && item.content.every(blankTextPart);
}

function zeroWidthMessage(item) {
  return blankMessage(item) && item.content.some(part => hasZeroWidth(part.text));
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
  if (!blankMessage(item) || state.kept.has(item.id)) return false;
  if (zeroWidthMessage(item) || state.messages.get(item.id)?.zeroWidth) return true;
  if (state.ids.has(item.id)) return true;
  return item.id.startsWith('msg_subfirst_') &&
    typeof responseId === 'string' && responseId.startsWith('resp_subfirst_');
}

function enabled(ctx) {
  return ctx?.protocol === 'responses' && PROVIDER_IDS.includes(ctx.provider?.id) && ctx?.options?.dryRun !== true;
}

export function beginResponsePlaceholders(ctx) {
  if (!ctx?.state) return;
  delete ctx.state[RESPONSE_PLACEHOLDER_STATE];
  if (enabled(ctx)) ctx.state[RESPONSE_PLACEHOLDER_STATE] = {
    ids: new Set(), indexes: new Map(), messages: new Map(), kept: new Set(),
  };
}

function messageState(state, id) {
  let message = state.messages.get(id);
  if (!message) {
    message = { pending: new Map(), zeroWidth: false };
    state.messages.set(id, message);
  }
  return message;
}

function removeMessage(state, id, index) {
  state.ids.add(id);
  if (Number.isInteger(index) && index >= 0) state.indexes.set(id, index);
}

function keepMessage(state, id) {
  state.kept.add(id);
  state.ids.delete(id);
  state.indexes.delete(id);
}

function filterMessageEvent(event, state, id) {
  if (typeof id !== 'string') return;
  const contentIndex = Number.isInteger(event.content_index) ? event.content_index : 0;
  if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
    if (!blankMessage(event.item)) {
      keepMessage(state, id);
      return;
    }
    if (state.kept.has(id)) return;
    const message = messageState(state, id);
    message.zeroWidth ||= zeroWidthMessage(event.item);
    if (event.sub2api_placeholder === true && id.startsWith('msg_subfirst_')) {
      removeMessage(state, id, event.output_index);
      return null;
    }
    if (event.type === 'response.output_item.done') {
      if (message.zeroWidth) {
        removeMessage(state, id, event.output_index);
        return null;
      }
      return;
    }
    // Preserve the envelope for clients that track items before deltas. Its
    // blank text is held too, in case real text follows in this same item.
    if (message.zeroWidth) {
      event.item.content.forEach((part, index) => message.pending.set(index, part.text));
      return { ...event, item: { ...event.item,
        content: event.item.content.map(part => ({ ...part, text: '' })) } };
    }
    return;
  }
  if (event.type === 'response.content_part.added' || event.type === 'response.content_part.done') {
    if (!blankTextPart(event.part)) {
      keepMessage(state, id);
      return;
    }
    if (state.kept.has(id)) return;
    const message = messageState(state, id);
    message.zeroWidth ||= hasZeroWidth(event.part.text);
    if (state.ids.has(id)) return null;
    if (event.type === 'response.content_part.done') return message.zeroWidth ? null : undefined;
    if (hasZeroWidth(event.part.text)) {
      message.pending.set(contentIndex, event.part.text);
      return { ...event, part: { ...event.part, text: '' } };
    }
    return;
  }
  if (event.type === 'response.output_text.delta') {
    if (typeof event.delta !== 'string') return;
    const message = messageState(state, id);
    if (!state.kept.has(id) && isBlank(event.delta) &&
        (!event.logprobs || Array.isArray(event.logprobs) && !event.logprobs.length)) {
      message.zeroWidth ||= hasZeroWidth(event.delta);
      message.pending.set(contentIndex, (message.pending.get(contentIndex) ?? '') + event.delta);
      return null;
    }
    keepMessage(state, id);
    const prefix = message.pending.get(contentIndex);
    message.pending.delete(contentIndex);
    if (prefix) return { ...event, delta: prefix + event.delta };
    return;
  }
  if (event.type === 'response.output_text.done') {
    if (!isBlank(event.text)) {
      keepMessage(state, id);
      return;
    }
    if (state.kept.has(id)) return;
    const message = messageState(state, id);
    message.zeroWidth ||= hasZeroWidth(event.text);
    if (state.ids.has(id) || message.zeroWidth) return null;
  }
}

export function filterResponsePlaceholderEvent(event, ctx) {
  const state = ctx?.state?.[RESPONSE_PLACEHOLDER_STATE];
  if (!state || !isRecord(event)) return;
  const id = typeof event.item_id === 'string' ? event.item_id : event.item?.id;
  let result = filterMessageEvent(event, state, id);
  if (result === null) return null;
  if (state.ids.has(id)) {
    if (blankEvent(event)) return null;
    // An unexpected nonblank event is content, even when the upstream marked it.
    keepMessage(state, id);
  }
  result = filterOutput(result ?? event, state) ?? result;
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
