import { isObject } from './content.mjs';

export const SESSION_BRIDGE = '__xingchi_session_v1';
export const SESSION_STATE = 'xingchiSession';
export const SIGNAL_TOKENS = 1000000000;
const summaryPrefix = 'Another language model started to solve this problem and produced a summary of its thinking process.';
const compactPrefixes = ['You are performing a CONTEXT CHECKPOINT COMPACTION.', 'You are doing a CONTEXT CHECKPOINT COMPACTION.'];

function metadata(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return isObject(value) ? value : {};
}

export function turnMetadata(body) {
  for (const raw of [body?.client_metadata, body?.metadata]) {
    const data = metadata(raw), turn = metadata(data['x-codex-turn-metadata']);
    if (Object.keys(turn).length) return turn;
    if (data.request_kind || data.compaction) return data;
  }
  return {};
}

function startsWith(content, prefixes) {
  const parts = typeof content === 'string' ? [{ text: content }] : Array.isArray(content) ? content : [];
  for (const part of parts) {
    if (part?.type && !['input_text', 'text'].includes(part.type)) continue;
    if (typeof part?.text !== 'string') continue;
    const text = part.text.trimStart();
    if (text) return prefixes.some(prefix => text.startsWith(prefix));
  }
  return false;
}

export function requestKind(body, ctx = {}) {
  if (/\/responses\/compact\/?(?:\?|$)/.test(ctx.path || '')) return 'compaction';
  const turn = turnMetadata(body);
  if (turn.compaction || turn.request_kind === 'compaction' || body?.input?.at?.(-1)?.type === 'compaction_trigger') return 'compaction';
  const kind = turn.request_kind || metadata(body?.client_metadata).request_kind || metadata(body?.metadata).request_kind;
  if (kind && kind !== 'turn') return kind;
  const last = Array.isArray(body?.input) ? body.input[body.input.length - 1] : null;
  if (startsWith(typeof body?.input === 'string' ? body.input : last?.role === 'user' ? last.content : null, compactPrefixes)) return 'compaction';
  return 'turn';
}

const id = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 ? value : '';
export function sessionIdentity(body, ctx = {}) {
  const turn = turnMetadata(body), client = metadata(body?.client_metadata), compat = metadata(body?.metadata);
  const thread = id(turn.thread_id) || id(client.thread_id) || id(compat.thread_id);
  // A shared parent session cannot identify a child when the child thread is absent.
  const actor = thread || (ctx.kind === 'subagent' ? '' : id(turn.session_id) || id(client.session_id) || id(compat.session_id) || id(ctx.session));
  const window = id(client['x-codex-window-id']) || id(turn.window_id) || id(client.window_id) ||
    id(compat['x-codex-window-id']) || id(compat.window_id) || id(turn.context_window_id);
  return actor && window ? { key: id(ctx.key?.id), thread: actor, window } : null;
}

export function modelItem(item) {
  return isObject(item) && (item.role === 'assistant' || item.type === 'reasoning' || item.type === 'item_reference' ||
    (typeof item.type === 'string' && item.type.endsWith('_call')));
}

export function historyUsage(input) {
  let replies = 0, modelItems = 0, inReply = false;
  if (!Array.isArray(input)) return { replies, modelItems };
  for (const item of input) {
    if (!isObject(item)) continue;
    const model = modelItem(item);
    if (model) modelItems++;
    if (item.type === 'compaction' || (item.role === 'user' && startsWith(item.content, [summaryPrefix]))) {
      replies = 0; inReply = false;
    } else if (item.type === 'item_reference') {
      continue;
    } else if (model) {
      if (!inReply) replies++;
      inReply = true;
    } else if (item.role || item.type === 'agent_message' || item.type?.endsWith('_output')) inReply = false;
  }
  return { replies, modelItems };
}

export function captureSession(body, ctx) {
  if (!isObject(body)) return;
  const marker = body[SESSION_BRIDGE];
  if (ctx?.state) {
    ctx.state[SESSION_STATE] = { kind: requestKind(body, ctx), modelItems: historyUsage(body.input).modelItems };
    if (isObject(marker) && marker.version === 1 && Number.isSafeInteger(marker.attempts) && marker.attempts > 0 &&
        sessionIdentity(body, ctx) && ctx.state[SESSION_STATE].kind === 'turn') {
      ctx.state[SESSION_STATE].attempts = marker.attempts;
    }
  }
  if (!Object.hasOwn(body, SESSION_BRIDGE)) return;
  const clean = { ...body };
  delete clean[SESSION_BRIDGE];
  return clean;
}

export function signalReason(attempts, items, options) {
  const requests = attempts >= options.turnLimit, outputs = items >= options.modelItemLimit;
  return requests && outputs ? 'requests_and_items' : requests ? 'request_limit' : outputs ? 'model_item_limit' : '';
}

// moejs has no Buffer; count the UTF-8 encoding of the same JSON shape.
export function jsonBytes(value) {
  const text = JSON.stringify(value);
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 128) bytes++;
    else if (code < 2048) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length &&
        text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}
