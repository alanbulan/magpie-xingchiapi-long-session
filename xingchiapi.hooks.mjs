import { readOptions } from './lib/options.mjs';
import { imageSlots, imageBytes, replaceImages, IMAGE_BRIDGE } from './lib/image-slots.mjs';
import { compressImage } from './lib/image-codec.mjs';
import { imageMiddlewareEnabled } from './lib/image-host.mjs';
import { prepareSessionRequest, observeSessionReply } from './lib/session-hooks.mjs';
import { SESSION_BRIDGE, requestKind } from './lib/session.mjs';

// Native Codex sign-in runs async hooks WITHOUT synchronous middleware. Do not stage
// anything on that bypass; slash-qualified gateway models take the ordinary chain.
export function usesMiddleware(ctx) {
  if (!['responses', 'anthropic'].includes(ctx?.protocol)) return false;
  const path = ctx.path || '';
  if (path.includes('/backend-api/codex/')) return typeof ctx.model === 'string' && ctx.model.includes('/');
  return ['/v1/responses', '/responses', '/v1/messages', '/messages'].includes(path);
}

export async function onRequest(body, ctx) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  let clean = body;
  // Discard client-supplied private handoffs before deriving our own data.
  if (Object.hasOwn(body, SESSION_BRIDGE) || Object.hasOwn(body, IMAGE_BRIDGE)) {
    clean = { ...body }; delete clean[SESSION_BRIDGE]; delete clean[IMAGE_BRIDGE];
  }
  if (!(await imageMiddlewareEnabled())) { ctx?.report?.('unavailable'); return clean === body ? undefined : clean; }
  if (!usesMiddleware(ctx) || requestKind(clean, ctx) !== 'turn') return clean === body ? undefined : clean;
  let staged = clean;
  try { staged = await prepareSessionRequest(clean, ctx) ?? clean; }
  catch { ctx.report?.('counter_failed'); console.warn('星辰窗口计数：持久计数不可用，本次无法发送原生压缩信号'); }
  const result = await prepareImageRequest(staged, ctx) ?? staged;
  return result === body ? undefined : result;
}

export const onResponse = observeSessionReply;

export async function prepareImageRequest(body, ctx) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  // Client-provided bridge fields are discarded, never accepted as codec results.
  if (Object.hasOwn(body, IMAGE_BRIDGE)) { const clean = { ...body }; delete clean[IMAGE_BRIDGE]; return clean; }
  const o = readOptions(ctx?.options);
  if (!usesMiddleware(ctx) || !o.imageCompression || o.dryRun || (ctx.protocol === 'anthropic' && !o.anthropicEnabled)) return;
  const deadline = performance.now() + Math.max(100, o.gatewayTimeoutMs - 1500);
  const entries = [], positions = [], candidates = new Map();
  let originalChars = 0, saved = 0, failed = 0, timedOut = false;
  const slots = imageSlots(body, ctx.protocol);
  for (let i = 0; i < slots.length; i++) {
    if (ctx.signal?.aborted || performance.now() >= deadline) { timedOut = true; break; }
    const slot = slots[i];
    if (imageBytes(slot.data) <= o.maxImageBytes) continue;
    const key = slot.mime + ':' + slot.data;
    let index = candidates.get(key)?.index;
    if (index === undefined) {
      if (entries.length >= 64 || originalChars + slot.data.length > 64 * 1024 * 1024) { failed++; continue; }
      let result;
      try { result = await compressImage(slot, o, ctx.signal, deadline); } catch { failed++; continue; }
      if (!result) { failed++; continue; }
      index = entries.length;
      entries.push({ originalMime: slot.mime, originalData: slot.data, ...result });
      candidates.set(key, { ...result, index });
      originalChars += slot.data.length;
    }
    positions.push({ slot: i, entry: index, ...(slot.header ? { originalHeader: slot.header } : {}) });
    saved += imageBytes(slot.data) - entries[index].bytes;
  }
  if (ctx.state) ctx.state.imageCompression = { encoded: entries.length, changed: positions.length, failed, timedOut,
    cancelled: ctx.signal?.aborted === true, savedBytes: saved };
  if (o.diagnostics) console.log('星辰图片状态 ' + JSON.stringify(ctx.state?.imageCompression || { failed, timedOut }));
  if (ctx.signal?.aborted) { ctx.report?.('image_cancelled'); return; }
  if (failed) console.warn('星辰图片压缩：部分图片未能在画质/格式/时间预算内压至上限，保留原图；count=' + failed);
  if (!entries.length) { ctx.report?.(timedOut ? 'image_timeout' : failed ? 'image_failed' : 'empty'); return; }
  // Staging keeps the originals in one request-local envelope. The synchronous
  // onRequest immediately restores them and keeps candidates ONLY in ctx.state.
  // Therefore each provider attempt starts from the exact original images.
  const staged = replaceImages(body, ctx.protocol, candidates, o.maxImageBytes).body;
  ctx.report?.('ready', Math.min(32768, Math.max(0, saved)));
  return { ...staged, [IMAGE_BRIDGE]: { version: 1, protocol: ctx.protocol, entries, positions } };
}
