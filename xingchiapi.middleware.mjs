import { prepareRequest, DEFAULTS } from './lib/long-session.mjs';
import { prepareAnthropicRequest } from './lib/anthropic.mjs';
import { readOptions } from './lib/options.mjs';
import { captureImageCandidates, replaceImages, IMAGE_STATE, imageSlots, imageBytes } from './lib/image-slots.mjs';
import { beginModelGuard, guardResponseEvent, guardResponse } from './lib/model-guard.mjs';
import { providerMatches } from './lib/scope.mjs';
import { captureSession, SESSION_STATE, requestKind, jsonBytes } from './lib/session.mjs';
import { compactResponse } from './lib/compaction.mjs';

export function onEvent(event, ctx) {
  const guarded = guardResponseEvent(event, ctx);
  if (guarded !== undefined) return guarded;
  return compactResponse(event, ctx, true);
}

export function onResponse(body, ctx) {
  const guarded = guardResponse(body, ctx);
  if (guarded !== undefined) return guarded;
  return compactResponse(body, ctx);
}

export function onRequest(body, ctx) {
  const restored = captureImageCandidates(body, ctx);
  return captureSession(restored ?? body, ctx) ?? restored;
}

// 必须按实际尝试的供应商匹配，而非按客户端请求的模型别名猜测。
export function onProvider(body, ctx) {
  beginModelGuard(ctx);
  const options = readOptions(ctx?.options);
  if (!providerMatches(ctx, options)) return;
  const session = ctx.state?.[SESSION_STATE];
  if (requestKind(body, ctx) !== 'turn') {
    if (ctx.state) ctx.state.xingchiLongSession = { applied: false, reason: 'auxiliary_request' };
    return;
  }
  const imagePass = options.imageCompression && !options.dryRun && (ctx.protocol !== 'anthropic' || options.anthropicEnabled)
    ? replaceImages(body, ctx.protocol, ctx.state?.[IMAGE_STATE], options.maxImageBytes) : { body, changed: 0 };
  const native = !options.dryRun && ctx.protocol === 'responses' && options.codexCompaction === 'usage-signal' && session?.attempts > 0;
  const result = native ? { report: { applied: false, reason: 'native_compaction', attempts: session.attempts,
    beforeModelItems: session.modelItems, compaction: 'observing' } }
    : ctx.protocol === 'anthropic' ? prepareAnthropicRequest(imagePass.body, options) : prepareRequest(imagePass.body, options);
  if (options.codexCompaction === 'usage-signal' && ctx.protocol === 'responses' && !native) {
    result.report.nativeUnavailable = 'missing_window_counter';
    if (!options.dryRun && typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('星辰原生压缩：缺少窗口计数，本次使用结构归档；reason=missing_window_counter');
    }
  }
  if (session?.attempts) result.report.attempts = session.attempts;
  if (options.diagnostics) {
    result.report.beforeBytes = jsonBytes(body);
    result.report.afterBytes = jsonBytes(result.body ?? imagePass.body);
    result.report.imageChanges = imagePass.changed;
  }
  if (imagePass.changed && ctx.state) ctx.state.xingchiImageCompression = { changed: imagePass.changed, maxBytes: options.maxImageBytes };
  if (imagePass.changed && imageSlots(imagePass.body, ctx.protocol).some(slot => imageBytes(slot.data) > options.maxImageBytes)) {
    console.warn('星辰图片压缩：仍有未处理的超限图片；未声称完整请求满足上游限制');
  }
  if (ctx.state) ctx.state.xingchiLongSession = result.report;
  if (ctx.options?.diagnostics === true && typeof console !== 'undefined' && typeof console.log === 'function') {
    // 不输出请求、正文、参数、会话 ID 或密钥。
    console.log('星辰长会话 ' + JSON.stringify(result.report));
  } else if (!result.report.applied && !['dry_run', 'native_compaction'].includes(result.report.reason) &&
      (result.report.beforeRuns >= (ctx.options?.activateAtRuns ?? DEFAULTS.activateAtRuns) || result.report.beforeModelItems >= options.modelItemLimit) &&
      typeof console !== 'undefined' && typeof console.warn === 'function') {
    // 高轮数未处理不能再静默旁路；只输出固定原因及结构计数。
    console.warn('星辰长会话：达到归档阈值但未处理，仍可能触发上游限制 ' + JSON.stringify(result.report));
  }
  return result.body ?? (imagePass.changed ? imagePass.body : undefined);
}
