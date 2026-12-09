import { readOptions } from './options.mjs';
import { providerMatches } from './scope.mjs';
import { SESSION_STATE, SIGNAL_TOKENS, historyUsage, signalReason } from './session.mjs';
import { isObject } from './content.mjs';

function enabled(ctx) {
  const session = ctx?.state?.[SESSION_STATE];
  if (ctx?.protocol !== 'responses' || session?.kind !== 'turn' || !session.attempts) return false;
  const options = readOptions(ctx.options);
  return !options.dryRun && options.codexCompaction === 'usage-signal' && providerMatches(ctx, options);
}

function signal(response, ctx) {
  if (response?.status !== 'completed' || response.error || !isObject(response.usage)) return;
  const session = ctx.state[SESSION_STATE], options = readOptions(ctx.options);
  const outputItems = historyUsage(response.output).modelItems;
  const reason = signalReason(session.attempts, session.modelItems + outputItems, options);
  if (!reason) return;
  session.signal = reason;
  session.outputItems = outputItems;
  session.compaction = 'awaiting_window';
  if (options.diagnostics && typeof console !== 'undefined') console.log('星辰原生压缩 ' + JSON.stringify({ reason, attempts: session.attempts,
    modelItems: session.modelItems + outputItems, compaction: session.compaction, artificialTotalTokens: true }));
  return { ...response, usage: { ...response.usage, total_tokens: Math.max(SIGNAL_TOKENS, response.usage.total_tokens || 0) } };
}

export function compactResponse(body, ctx, stream = false) {
  if (stream && body?.type !== 'response.completed') return;
  if (!enabled(ctx)) return;
  if (stream && body?.type === 'response.completed') {
    const response = signal(body.response, ctx);
    if (response) return { ...body, response };
  } else if (!stream && ctx.status >= 200 && ctx.status < 300) {
    const response = signal(body, ctx);
    if (response) return response;
  }
}
