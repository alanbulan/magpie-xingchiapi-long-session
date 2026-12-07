import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { imageMiddlewareEnabled } from '../lib/image-host.mjs';

test('host guard rejects disabled, missing and unrecognized middleware config', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'image-host-test-'));
  const old = process.env.XDG_CONFIG_HOME;
  try {
    for (const [index, text, expected] of [
      [0, 'preset: all\nsettled: 1\n', true],
      [1, '# comment\npreset: all # comment\nsettled: 1\n', true],
      [2, 'preset: essentials\n', false],
      [3, 'preset: all\nplugins:\n  middleware:\n    enabled: false\n', false],
      [4, 'preset: all\noff: [middleware]\n', false],
      [5, '', false],
    ]) {
      const config = path.join(root, String(index));
      await mkdir(path.join(config, 'magpie'), { recursive: true });
      await writeFile(path.join(config, 'magpie', 'plugins.yml'), text);
      process.env.XDG_CONFIG_HOME = config;
      assert.equal(await imageMiddlewareEnabled(), expected, text);
    }
    process.env.XDG_CONFIG_HOME = path.join(root, 'missing');
    assert.equal(await imageMiddlewareEnabled(), false);
  } finally {
    if (old === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = old;
    await rm(root, { recursive: true, force: true });
  }
});
