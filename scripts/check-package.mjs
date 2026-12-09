import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
assert.equal(pkg.main, undefined, '不能注册供应商入口');
assert.equal(pkg.exports, undefined, '不能注册供应商 exports');
assert.equal(pkg.magpie.middleware, './xingchiapi.middleware.mjs');
assert.equal(pkg.magpie.hooks, './xingchiapi.hooks.mjs');
assert.deepEqual(pkg.dependencies, { sharp: '0.35.6' }, '仅异步宿主使用固定图片编码依赖');
assert.equal(pkg.scripts.postinstall, undefined);
const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { encoding: 'utf8' }));
for (const file of pack.files) {
  assert.ok(!/(^|\/)(node_modules|test|scripts|\.private|\.git|\.env)(\/|$|\.)/.test(file.path), '不能打包私有或开发文件：' + file.path);
}
for (const file of ['xingchiapi.middleware.mjs', 'xingchiapi.hooks.mjs', 'lib/session.mjs', 'lib/session-hooks.mjs', 'lib/counter-store.mjs', 'lib/scope.mjs', 'lib/compaction.mjs', 'lib/model-guard.mjs', 'lib/image-codec.mjs', 'lib/image-host.mjs', 'lib/image-slots.mjs', 'lib/archive.mjs', 'lib/anthropic.mjs', 'lib/long-session.mjs', 'lib/analysis.mjs', 'lib/items.mjs', 'lib/content.mjs', 'lib/options.mjs', 'config.schema.json', 'README.md']) {
  assert.ok(pack.files.some(item => item.path === file), '缺少插件文件：' + file);
}
console.log(JSON.stringify({ version: pkg.version, files: pack.files.length, packedBytes: pack.size, codecDependency: 'sharp@0.35.6', middlewareAndAsyncHook: true }));
