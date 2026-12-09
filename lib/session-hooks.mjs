import { readOptions } from './options.mjs';
import { reserveAttempt, observeReply } from './counter-store.mjs';
import { historyUsage, requestKind, sessionIdentity, SESSION_BRIDGE, SIGNAL_TOKENS, signalReason } from './session.mjs';

export async function prepareSessionRequest(body, ctx) {
  if (ctx.protocol !== 'responses' || requestKind(body, ctx) !== 'turn') return;
  const identity = sessionIdentity(body, ctx);
  if (!identity) { ctx.report?.('no_window'); return; }
  const options = readOptions(ctx.options), usage = historyUsage(body.input);
  if (options.dryRun) return;
  const counter = await reserveAttempt(identity, options.historyRecovery ? usage.replies : 0, ctx.signal);
  if (ctx.state) ctx.state.longSession = { identity, ...counter, modelItems: usage.modelItems };
  ctx.report?.(counter.compaction === 'window_changed' ? 'window_changed' : 'counted');
  if (options.diagnostics) console.log('星辰窗口计数 ' + JSON.stringify({ ...counter, modelItems: usage.modelItems }));
  return { ...body, [SESSION_BRIDGE]: { version: 1, attempts: counter.attempts } };
}

export async function observeSessionReply(reply, ctx) {
  const session = ctx.state?.longSession;
  if (!session) return;
  const options = readOptions(ctx.options);
  const items = session.modelItems + historyUsage(reply?.output).modelItems;
  const signalled = ctx.success && reply?.status === 'completed' && !reply.error &&
    options.codexCompaction === 'usage-signal' && reply.usage?.total_tokens >= SIGNAL_TOKENS &&
    signalReason(session.attempts, items, options);
  const outcome = signalled ? 'signal_sent' : ctx.success ? 'completed' : 'incomplete';
  const observed = await observeReply(session.identity, session.attempts, outcome, ctx.signal);
  ctx.report?.(outcome);
  if (options.diagnostics) console.log('星辰窗口响应 ' + JSON.stringify({ ...observed, modelItems: items }));
}
