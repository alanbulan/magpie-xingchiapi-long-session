import { prepareRequest, analyzeInput } from '../lib/long-session.mjs';
import { canonicalJSON, decodeArchive } from '../lib/archive.mjs';
import { readFileSync } from 'node:fs';

// 默认只输出诊断。只有显式 --body 才向 stdout 输出改写请求，不写任何会话文件。
try {
  const body = JSON.parse(readFileSync(0, 'utf8'));
  const result = prepareRequest(body);
  if (process.argv.includes('--body')) {
    process.stdout.write(JSON.stringify(result.body || body) + '\n');
  } else {
    const restored = result.body?.input.flatMap(item => decodeArchive(item) || [item]);
    process.stdout.write(JSON.stringify({ ...result.report, reversible: restored ? canonicalJSON(restored) === canonicalJSON(body.input) : null, supported: Array.isArray(body.input) ? analyzeInput(body.input).ok : false }, null, 2) + '\n');
  }
} catch (error) { console.error('诊断失败：' + error.message); process.exitCode = 1; }
