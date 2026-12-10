import { prepareRequest, PROVIDER_IDS, DEFAULTS } from './lib/long-session.mjs';
import { prepareAnthropicRequest } from './lib/anthropic.mjs';
import { readOptions } from './lib/options.mjs';
import { captureImageCandidates, replaceImages, IMAGE_STATE, imageSlots, imageBytes } from './lib/image-slots.mjs';
import { beginModelGuard, guardResponseEvent, guardResponse } from './lib/model-guard.mjs';
import { beginResponsePlaceholders, filterResponsePlaceholderEvent, filterResponsePlaceholder } from './lib/response-placeholders.mjs';

export function onEvent(event, ctx) {
  const guarded = guardResponseEvent(event, ctx);
  if (guarded !== undefined) return guarded;
  return filterResponsePlaceholderEvent(event, ctx);
}

export function onResponse(body, ctx) {
  const guarded = guardResponse(body, ctx);
  if (guarded !== undefined) return guarded;
  return filterResponsePlaceholder(body, ctx);
}

export function onRequest(body, ctx) {
  return captureImageCandidates(body, ctx);
}

// 必须按实际尝试的供应商匹配，而非按客户端请求的模型别名猜测。
export function onProvider(body, ctx) {
  beginModelGuard(ctx);
  beginResponsePlaceholders(ctx);
  if (!PROVIDER_IDS.includes(ctx?.provider?.id) || !['responses', 'anthropic'].includes(ctx.protocol)) return;
  const options = readOptions(ctx.options);
  const imagePass = options.imageCompression && !options.dryRun && (ctx.protocol !== 'anthropic' || options.anthropicEnabled)
    ? replaceImages(body, ctx.protocol, ctx.state?.[IMAGE_STATE], options.maxImageBytes) : { body, changed: 0 };
  const result = ctx.protocol === 'anthropic' ? prepareAnthropicRequest(imagePass.body, ctx.options) : prepareRequest(imagePass.body, ctx.options);
  if (imagePass.changed && ctx.state) ctx.state.xingchiImageCompression = { changed: imagePass.changed, maxBytes: options.maxImageBytes };
  if (imagePass.changed && imageSlots(imagePass.body, ctx.protocol).some(slot => imageBytes(slot.data) > options.maxImageBytes)) {
    console.warn('星辰图片压缩：仍有未处理的超限图片；未声称完整请求满足上游限制');
  }
  if (ctx.state) ctx.state.xingchiLongSession = result.report;
  if (ctx.options?.diagnostics === true && typeof console !== 'undefined' && typeof console.log === 'function') {
    // 不输出请求、正文、参数、会话 ID 或密钥。
    console.log('星辰长会话 ' + JSON.stringify(result.report));
  } else if (!result.report.applied && result.report.reason !== 'dry_run' &&
      result.report.beforeRuns >= (ctx.options?.activateAtRuns ?? DEFAULTS.activateAtRuns) &&
      typeof console !== 'undefined' && typeof console.warn === 'function') {
    // 高轮数未处理不能再静默旁路；只输出固定原因及结构计数。
    console.warn('星辰长会话：达到归档阈值但未处理，仍可能触发上游限制 ' + JSON.stringify(result.report));
  }
  return result.body ?? (imagePass.changed ? imagePass.body : undefined);
}
