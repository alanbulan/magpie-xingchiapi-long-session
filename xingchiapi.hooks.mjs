import { readOptions, PROVIDER_IDS } from './lib/options.mjs';
import { imageSlots, imageBytes, replaceImages, IMAGE_BRIDGE } from './lib/image-slots.mjs';
import { compressImage } from './lib/image-codec.mjs';
import { imageMiddlewareEnabled } from './lib/image-host.mjs';

// MagPie returns rewritten async-hook bodies in one JSON line (32 MiB by
// default). Keep room for its RPC envelope and the line terminator.
const HOOK_RESPONSE_BUDGET = (32 << 20) - 4096;

// Native Codex sign-in runs async hooks WITHOUT synchronous middleware. Do not stage
// anything on that bypass; slash-qualified gateway models take the ordinary chain.
export function usesMiddleware(ctx) {
  if (!['responses', 'anthropic'].includes(ctx?.protocol)) return false;
  const path = ctx.path || '';
  if (path.includes('/backend-api/codex/')) return typeof ctx.model === 'string' && ctx.model.includes('/');
  return ['/v1/responses', '/responses', '/v1/messages', '/messages'].includes(path);
}

export async function onRequest(body, ctx) {
  if (!(await imageMiddlewareEnabled())) { ctx?.report?.('unavailable'); return; }
  return prepareImageRequest(body, ctx);
}

export async function prepareImageRequest(body, ctx) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  // Client-provided bridge fields are discarded, never accepted as codec results.
  if (Object.hasOwn(body, IMAGE_BRIDGE)) { const clean = { ...body }; delete clean[IMAGE_BRIDGE]; return clean; }
  const o = readOptions(ctx?.options);
  if (!usesMiddleware(ctx) || !o.imageCompression || o.dryRun || (ctx.protocol === 'anthropic' && !o.anthropicEnabled)) return;
  const deadline = performance.now() + Math.max(100, o.gatewayTimeoutMs - 1500);
  const entries = [], positions = [], candidates = new Map();
  let originalChars = 0, saved = 0, failed = 0;
  const slots = imageSlots(body, ctx.protocol);
  for (let i = 0; i < slots.length; i++) {
    if (ctx.signal?.aborted || performance.now() >= deadline) break;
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
  if (ctx.signal?.aborted) return;
  if (failed) console.warn('星辰图片压缩：部分图片未能在画质/格式/时间预算内压至上限，保留原图；count=' + failed);
  if (!entries.length) { ctx.report?.('empty'); return; }
  // Staging keeps originals in one request-local envelope so the synchronous
  // middleware can restore them and apply candidates only for a target provider.
  const staged = replaceImages(body, ctx.protocol, candidates, o.maxImageBytes).body;
  const provider = typeof ctx.model === 'string' ? ctx.model.split('/', 1)[0] : '';
  if (PROVIDER_IDS.includes(provider)) {
    const bridge = { version: 1, protocol: ctx.protocol, entries, positions };
    const stagedBytes = Buffer.byteLength(JSON.stringify({ ...staged, [IMAGE_BRIDGE]: bridge }));
    if (stagedBytes > HOOK_RESPONSE_BUDGET) {
      const directBytes = Buffer.byteLength(JSON.stringify(staged));
      if (directBytes <= HOOK_RESPONSE_BUDGET) {
        // The original-plus-candidate bridge would fail MagPie's one-line
        // limit and silently leave every original image in the request. For
        // an explicitly addressed supported provider, return the compressed
        // body directly. Later routing fallbacks also receive that body.
        ctx.report?.('ready', Math.min(32768, Math.max(0, saved)));
        return staged;
      }
      console.warn('星辰图片压缩：压缩后的请求仍超过宿主交接预算，保留原请求；bytes=' + directBytes);
      ctx.report?.('skipped');
      return;
    }
  }
  ctx.report?.('ready', Math.min(32768, Math.max(0, saved)));
  return { ...staged, [IMAGE_BRIDGE]: { version: 1, protocol: ctx.protocol, entries, positions } };
}
