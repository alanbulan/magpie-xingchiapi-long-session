import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
assert.equal(pkg.main, undefined, '纯中间件不能声明 Bun 入口');
assert.equal(pkg.exports, undefined, '纯中间件不能声明 Bun exports');
assert.equal(pkg.magpie.middleware, './xingchiapi.middleware.mjs');
assert.equal(pkg.dependencies, undefined, '运行时无需第三方依赖');
assert.equal(pkg.scripts.postinstall, undefined);
const [pack] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { encoding: 'utf8' }));
for (const file of pack.files) {
  assert.ok(!/(^|\/)(node_modules|test|scripts|\.private|\.git|\.env)(\/|$|\.)/.test(file.path), '不能打包私有或开发文件：' + file.path);
}
for (const file of ['xingchiapi.middleware.mjs', 'lib/archive.mjs', 'lib/anthropic.mjs', 'lib/long-session.mjs', 'lib/analysis.mjs', 'lib/items.mjs', 'lib/content.mjs', 'lib/options.mjs', 'config.schema.json', 'README.md']) {
  assert.ok(pack.files.some(item => item.path === file), '缺少插件文件：' + file);
}
console.log(JSON.stringify({ version: pkg.version, files: pack.files.length, packedBytes: pack.size, noRuntimeDependencies: true, middlewareOnly: true }));
