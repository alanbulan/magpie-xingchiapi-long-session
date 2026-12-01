import { prepareRequest, analyzeInput } from '../lib/long-session.mjs';
import { canonicalJSON, decodeArchive } from '../lib/archive.mjs';
import { readFileSync } from 'node:fs';
import { prepareAnthropicRequest, analyzeAnthropicMessages, decodeAnthropicArchive } from '../lib/anthropic.mjs';

// 默认只输出诊断。只有显式 --body 才向 stdout 输出改写请求，不写任何会话文件。
try {
  const body = JSON.parse(readFileSync(0, 'utf8'));
  const anthropic = process.argv.includes('--anthropic');
  const result = anthropic ? prepareAnthropicRequest(body) : prepareRequest(body);
  if (process.argv.includes('--body')) {
    process.stdout.write(JSON.stringify(result.body || body) + '\n');
  } else {
    const source = anthropic ? body.messages : body.input;
    const output = anthropic ? result.body?.messages : result.body?.input;
    const decode = anthropic ? decodeAnthropicArchive : decodeArchive;
    const restored = output?.flatMap(item => decode(item) || [item]);
    const supported = Array.isArray(source) && (anthropic ? Object.keys(analyzeAnthropicMessages(source).issueCounts).length === 0 : analyzeInput(source).ok);
    process.stdout.write(JSON.stringify({ ...result.report, reversible: restored ? canonicalJSON(restored) === canonicalJSON(source) : null, supported }, null, 2) + '\n');
  }
} catch (error) { console.error('诊断失败：' + error.message); process.exitCode = 1; }
