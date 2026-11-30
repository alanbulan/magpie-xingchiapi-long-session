import { prepareRequest, PROVIDER_ID } from './lib/long-session.mjs';

// 必须按实际尝试的供应商匹配，而非按客户端请求的模型别名猜测。
export function onProvider(body, ctx) {
  if (ctx?.provider?.id !== PROVIDER_ID || ctx.protocol !== 'responses') return;
  const result = prepareRequest(body, ctx.options);
  if (ctx.state) ctx.state.xingchiLongSession = result.report;
  if (ctx.options?.diagnostics === true) {
    // 不输出请求、正文、参数、会话 ID 或密钥。
    console.log('星辰长会话 ' + JSON.stringify(result.report));
  }
  return result.body;
}
