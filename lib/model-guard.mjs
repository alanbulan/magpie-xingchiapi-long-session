import { PROVIDER_IDS, readOptions } from './options.mjs';

export const MODEL_GUARD_STATE = 'xingchiResponseModelGuard';

// 按本次上游尝试的模型比较。客户端的 group/别名不代表上游请求的模型。
export function normalizeModel(model, provider) {
  if (typeof model !== 'string') return '';
  const value = model.trim().toLowerCase();
  const prefix = provider + '/';
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

export function beginModelGuard(ctx) {
  if (!ctx?.state) return;
  delete ctx.state[MODEL_GUARD_STATE];
  if (!PROVIDER_IDS.includes(ctx.provider?.id) || !['responses', 'anthropic'].includes(ctx.protocol)) return;
  const options = readOptions(ctx.options);
  if (!options.responseModelGuard || options.dryRun || (ctx.protocol === 'anthropic' && !options.anthropicEnabled)) return;
  const provider = ctx.provider.id;
  const expected = normalizeModel(ctx.provider.model, provider);
  ctx.state[MODEL_GUARD_STATE] = {
    provider, expected, allowed: [expected, ...(options.responseModelAliases[provider + '/' + expected] || [])
      .map(value => normalizeModel(value, provider))], verified: false, blocked: false
  };
}

function observedModels(body, protocol) {
  const values = protocol === 'responses' ? [body?.model, body?.response?.model] : [body?.model, body?.message?.model];
  return values.filter(value => typeof value === 'string' && value.trim());
}

function isError(body, protocol) {
  if (body?.type === 'error' || body?.error) return true;
  return protocol === 'responses' && (body?.type === 'response.failed' || body?.response?.status === 'failed' || body?.status === 'failed');
}

function check(body, ctx, whole) {
  const guard = ctx?.state?.[MODEL_GUARD_STATE];
  if (!guard) return;
  if (guard.blocked) return 'drop';
  if (!whole && ctx.protocol === 'anthropic' && body?.type === 'ping') return;
  if (whole && ctx.status >= 400) return;
  const models = observedModels(body, ctx.protocol);
  const mismatch = models.find(model => !guard.allowed.includes(normalizeModel(model, guard.provider)));
  if (!guard.expected || mismatch || (!models.length && (whole || !guard.verified) && !isError(body, ctx.protocol))) {
    guard.blocked = true;
    guard.reason = !guard.expected ? 'missing_expected_model' : mismatch ? 'model_mismatch' : 'missing_response_model';
    guard.actual = mismatch ? normalizeModel(mismatch, guard.provider) : '';
    // 固定原因与供应商 ID；不记录上游任意字符串、正文、参数、会话或密钥。
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('星辰模型校验：拒收响应 ' + JSON.stringify({ provider: guard.provider, protocol: ctx.protocol, reason: guard.reason }));
    }
    return 'reject';
  }
  if (models.length) guard.verified = true;
}

function rejection(ctx, stream) {
  const guard = ctx.state[MODEL_GUARD_STATE];
  const message = guard.reason === 'model_mismatch'
    ? '上游返回了与本次请求不一致的模型，插件已拒收。请稍后重试；恢复原模型后会自动放行。'
    : '上游未提供可核对的模型身份，插件已拒收。请检查上游响应的 model 字段。';
  const error = { type: 'api_error', code: guard.reason, message };
  if (ctx.protocol === 'anthropic') return { type: 'error', error };
  if (!stream) return { error: { ...error, type: 'server_error', param: null } };
  // MagPie 保留原 SSE event: 名称，Responses 客户端按 data.type 识别失败。
  return { type: 'error', code: error.code, message, param: null, error };
}

export function guardResponseEvent(event, ctx) {
  const result = check(event, ctx, false);
  if (result === 'drop') return null;
  if (result === 'reject') return rejection(ctx, true);
}

export function guardResponse(body, ctx) {
  const result = check(body, ctx, true);
  if (result) return rejection(ctx, false);
}
