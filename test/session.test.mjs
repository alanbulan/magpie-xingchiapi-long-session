import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { onRequest, onProvider, onEvent, onResponse } from '../xingchiapi.middleware.mjs';
import { prepareRequest } from '../lib/long-session.mjs';
import { readOptions } from '../lib/options.mjs';
import { decodeArchive } from '../lib/archive.mjs';
import { historyUsage, sessionIdentity, requestKind, SESSION_BRIDGE, SESSION_STATE, SIGNAL_TOKENS, jsonBytes } from '../lib/session.mjs';
import { reserveAttempt, observeReply } from '../lib/counter-store.mjs';
import { providerMatches } from '../lib/scope.mjs';
import { textHistory } from './fixtures.mjs';

const identity = { key: 'private-key-label', thread: 'private-thread', window: 'private-window' };
const metadata = (thread = 'thread', window = 'window', kind = 'turn') => ({
  'x-codex-window-id': window, 'x-codex-turn-metadata': JSON.stringify({ thread_id: thread, request_kind: kind })
});
const context = (options = {}, provider = {}) => ({ protocol: 'responses', path: '/v1/responses', status: 200,
  provider: { id: 'xingchiapi', model: 'gpt-6.1-sol', ...provider }, options, state: {} });
const response = () => ({ status: 'completed', model: 'gpt-6.1-sol', output: [{ role: 'assistant', content: 'ok' }],
  usage: { input_tokens: 20000, output_tokens: 100, total_tokens: 20100, input_tokens_details: { cached_tokens: 19000 } } });
function begin(attempts, options = {}, body = {}, provider = {}) {
  const ctx = context({ codexCompaction: 'usage-signal', ...options }, provider);
  const input = { input: [], client_metadata: metadata(), ...body, [SESSION_BRIDGE]: { version: 1, attempts } };
  const clean = onRequest(input, ctx);
  assert.ok(!Object.hasOwn(clean, SESSION_BRIDGE));
  onProvider(clean, ctx);
  return ctx;
}

test('34段/102输出项触发提前归档，工具配对、原文和最近段均保留', () => {
  const input = [{ role: 'user', content: '开始' }];
  for (let i = 0; i < 34; i++) input.push(
    { type: 'reasoning', summary: [] }, { role: 'assistant', content: '检查' },
    { type: 'function_call', call_id: 'c' + i, name: 'echo', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c' + i, output: 'ok' });
  assert.deepEqual(historyUsage(input), { replies: 34, modelItems: 102 });
  const result = prepareRequest({ input });
  assert.equal(result.report.trigger, 'model_item_limit');
  assert.ok(result.report.afterModelItems < 95);
  assert.ok(result.report.afterRuns < 34);
  assert.deepEqual(result.body.input.flatMap(item => decodeArchive(item) || [item]), input);
  assert.deepEqual(result.body.input.slice(-4), input.slice(-4));
  assert.equal(prepareRequest(result.body).report.reason, 'below_threshold');
});

test('受保护的输出项无法降到阈值时明确报告，不拆当前并行调用', () => {
  const input = Array.from({ length: 95 }, (_, i) => ({ type: 'function_call', name: 'echo', call_id: 'c' + i, arguments: '{}' }));
  const result = prepareRequest({ input });
  assert.equal(result.report.reason, 'cannot_reduce_safely');
  assert.equal(result.report.beforeModelItems, 95);
  assert.equal(result.body, undefined);
});

test('摘要只重置历史回复估计，仍原生保留的输出项继续计数', () => {
  const input = [...textHistory(3).input, { type: 'compaction', encrypted_content: 'sealed' },
    { type: 'item_reference', id: 'r' }, ...textHistory(2).input];
  assert.deepEqual(historyUsage(input), { replies: 2, modelItems: 6 });
  const summary = { role: 'user', content: 'Another language model started to solve this problem and produced a summary of its thinking process. Details.' };
  assert.deepEqual(historyUsage([...textHistory(5).input, summary]), { replies: 0, modelItems: 5 });
});

test('请求种类排除压缩、预热、标题和记忆；旧摘要指令不影响后续正常请求', () => {
  for (const kind of ['compaction', 'prewarm', 'title', 'memory']) {
    const body = { ...textHistory(100), client_metadata: metadata('t', 'w', kind) };
    assert.equal(requestKind(body), kind);
    assert.equal(prepareRequest(body).report.reason, 'auxiliary_request');
    assert.equal(onProvider(body, context()), undefined);
  }
  assert.equal(requestKind({}, { path: '/v1/responses/compact' }), 'compaction');
  assert.equal(requestKind({ input: [{ type: 'compaction_trigger' }] }), 'compaction');
  const prompt = { role: 'user', content: 'You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize.' };
  assert.equal(requestKind({ input: [prompt] }), 'compaction');
  assert.equal(requestKind({ input: [prompt, { role: 'user', content: '继续' }] }), 'turn');
});

test('线程身份优先于共享session，缺子线程标识不冒用父线程', () => {
  assert.equal(sessionIdentity({ client_metadata: { ...metadata('child'), session_id: 'parent' } }).thread, 'child');
  assert.equal(sessionIdentity({ client_metadata: { session_id: 'parent', 'x-codex-window-id': 'w' } }, { kind: 'subagent' }), null);
  assert.equal(sessionIdentity({ input: [] }, { session: 'parent' }), null);
});

test('持久计数并发、历史补算、重启读取、分支隔离及窗口确认', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'xingchi-counter-'));
  try {
    const values = await Promise.all(Array.from({ length: 16 }, () => reserveAttempt(identity, 0, undefined, directory)));
    assert.deepEqual(values.map(x => x.attempts).sort((a, b) => a - b), Array.from({ length: 16 }, (_, i) => i + 1));
    assert.equal((await reserveAttempt(identity, 40, undefined, directory)).attempts, 41);
    assert.equal((await reserveAttempt(identity, 0, undefined, directory)).attempts, 42);
    await observeReply(identity, 42, 'signal_sent', undefined, directory);
    const same = await reserveAttempt(identity, 0, undefined, directory);
    assert.equal(same.attempts, 43);
    assert.equal(same.compaction, 'awaiting_window');
    const next = await reserveAttempt({ ...identity, window: 'new-window' }, 0, undefined, directory);
    assert.deepEqual(next, { attempts: 1, compaction: 'window_changed' });
    assert.equal((await reserveAttempt({ ...identity, thread: 'child' }, 0, undefined, directory)).attempts, 1);
    assert.equal((await reserveAttempt({ ...identity, key: 'another-key' }, 0, undefined, directory)).attempts, 1);
    assert.equal((await reserveAttempt(identity, 0, undefined, directory)).attempts, 44);
    const files = await readdir(directory);
    assert.equal(files.length, 3);
    for (const file of files) {
      const raw = await readFile(path.join(directory, file), 'utf8');
      assert.ok(!raw.includes('private-'));
      assert.ok(file.endsWith('.json'));
    }
    const abort = new AbortController(); abort.abort();
    await assert.rejects(reserveAttempt(identity, 0, abort.signal, directory), { name: 'AbortError' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('新窗口先到、旧响应通知晚到仍确认切换，不倒退次数', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'xingchi-late-'));
  try {
    await reserveAttempt(identity, 0, undefined, directory);
    await reserveAttempt({ ...identity, window: 'new' }, 0, undefined, directory);
    const out = await observeReply(identity, 1, 'signal_sent', undefined, directory);
    assert.equal(out.compaction, 'window_changed');
    assert.equal((await reserveAttempt({ ...identity, window: 'new' }, 0, undefined, directory)).attempts, 2);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('默认不改usage；显式原生模式在95次成功回应后发信号，原usage不变', () => {
  const original = response();
  assert.equal(onResponse(original, begin(95, { codexCompaction: 'off' })), undefined);
  assert.equal(onResponse(original, begin(94)), undefined);
  const ctx = begin(95), out = onResponse(original, ctx);
  assert.equal(out.usage.total_tokens, SIGNAL_TOKENS);
  assert.deepEqual({ ...out.usage, total_tokens: 20100 }, original.usage);
  assert.equal(original.usage.total_tokens, 20100);
  assert.equal(ctx.state[SESSION_STATE].compaction, 'awaiting_window');
});

test('输出项独立触发信号；正文与工具增量不改；模型拒收优先于信号', () => {
  const ctx = begin(1, { modelItemLimit: 3 }, { input: [{ type: 'reasoning' }, { role: 'assistant', content: 'x' }] });
  assert.equal(onEvent({ type: 'response.created', response: { model: 'gpt-6.1-sol' } }, ctx), undefined);
  assert.equal(onEvent({ type: 'response.function_call_arguments.delta', delta: '{}' }, ctx), undefined);
  const out = onEvent({ type: 'response.completed', response: response() }, ctx);
  assert.equal(out.response.usage.total_tokens, SIGNAL_TOKENS);
  const blocked = begin(95);
  const rejected = onEvent({ type: 'response.created', response: { model: 'wrong-model' } }, blocked);
  assert.equal(rejected.error.code, 'model_mismatch');
  assert.equal(onEvent({ type: 'response.completed', response: response() }, blocked), null);
});

test('无身份、失败响应、dryRun、其他供应商不发信号，正常响应报错原样通过', () => {
  assert.equal(onResponse(response(), begin(95, { dryRun: true })), undefined);
  assert.equal(onResponse(response(), begin(95, {}, {}, { id: 'casa' })), undefined);
  const ctx = context({ codexCompaction: 'usage-signal' });
  onRequest({ input: [] }, ctx); onProvider({ input: [] }, ctx);
  assert.equal(onResponse(response(), ctx), undefined);
  const failed = { ...response(), status: 'incomplete' };
  assert.equal(onResponse(failed, begin(95)), undefined);
  assert.equal(onResponse({ error: { code: 'rate_limit_exceeded' } }, begin(95)), undefined);
});

test('上游轮数错误保留原始诊断，不用上下文错误冒充自动恢复', () => {
  const body = { error: { code: 'session_turn_limit_exceeded', message: 'Too many turns' } };
  const ctx = begin(95); ctx.status = 400;
  assert.equal(onResponse(body, ctx), undefined);
  assert.equal(body.error.code, 'session_turn_limit_exceeded');
  const failed = { type: 'response.failed', response: { status: 'failed', error: body.error } };
  assert.equal(onEvent(failed, begin(95)), undefined);
  const nested = onEvent({ type: 'error', code: 'session_turn_limit_exceeded', error: body.error }, begin(95));
  assert.equal(nested, undefined);
  assert.equal(onEvent(failed, begin(95, {}, { client_metadata: metadata('t', 'w', 'compaction') })), undefined);
  assert.equal(onResponse({ error: { code: 'invalid_model', message: 'session_turn_limit_exceeded' } }, ctx), undefined);
});

test('ID或完整origin匹配后再限制模型；配置别名不会扩大供应商范围', () => {
  const options = { providers: ['casa'], origins: ['https://relay.example'], models: ['gpt-6.1-sol'] };
  assert.equal(providerMatches(context(options, { id: 'casa' })), true);
  assert.equal(providerMatches(context(options, { id: 'renamed', origin: 'https://relay.example' })), true);
  for (const origin of ['https://relay.example.evil', 'https://other.relay.example', 'http://relay.example', 'https://relay.example:443']) {
    assert.equal(providerMatches(context(options, { id: 'renamed', origin })), false);
  }
  assert.equal(providerMatches(context(options, { id: 'casa', model: 'other' })), false);
  const aliases = { responseModelAliases: { 'casa/model': ['other'] } };
  assert.equal(providerMatches(context(aliases, { id: 'casa' })), false);
  const ctx = context({ providers: ['casa'] }, { id: 'casa' });
  assert.ok(onProvider(textHistory(100), ctx));
  assert.equal(onResponse({ model: 'other' }, ctx).error.code, 'model_mismatch');
});

test('非法范围与模式拒绝；诊断准确计UTF-8且不含正文', () => {
  for (const options of [{ origins: ['https://x/path'] }, { origins: ['https://u:p@x'] }, { providers: ['x*'] },
    { models: [''] }, { turnLimit: 100 }, { modelItemLimit: 1 }, { codexCompaction: 'on' }]) assert.throws(() => readOptions(options));
  for (const text of ['英文', '你好🌱', '\ud800', '"\\\n']) assert.equal(jsonBytes({ text }), Buffer.byteLength(JSON.stringify({ text })));
  const body = textHistory(95), ctx = context({ diagnostics: true });
  const out = onProvider(body, ctx);
  assert.equal(ctx.state.xingchiLongSession.beforeBytes, Buffer.byteLength(JSON.stringify(body)));
  assert.equal(ctx.state.xingchiLongSession.afterBytes, Buffer.byteLength(JSON.stringify(out)));
  assert.ok(!JSON.stringify(ctx.state.xingchiLongSession).includes('验证码'));
});
