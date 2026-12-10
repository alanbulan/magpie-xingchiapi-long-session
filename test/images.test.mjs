import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { prepareImageRequest as prepareImages, usesMiddleware } from '../xingchiapi.hooks.mjs';
import { onRequest, onProvider } from '../xingchiapi.middleware.mjs';
import { imageSlots, imageBytes, IMAGE_BRIDGE } from '../lib/image-slots.mjs';
import { readOptions } from '../lib/options.mjs';
import { compressImage, clearImageCache } from '../lib/image-codec.mjs';
import { toolHistory } from './fixtures.mjs';
import { decodeArchive } from '../lib/archive.mjs';

const pixels = Buffer.alloc(1024 * 768 * 3);
let random = 42;
for (let i = 0; i < pixels.length; i += 3) {
  random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
  const value = random >>> 24;
  pixels[i] = pixels[i + 1] = pixels[i + 2] = value;
}
const large = await sharp(pixels, { raw: { width: 1024, height: 768, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
assert.ok(large.length > 1048576);
const data = large.toString('base64');
const image = { type: 'input_image', image_url: 'data:image/png;base64,' + data, detail: 'high', extension: { preserve: true } };
const anthImage = { type: 'image', source: { type: 'base64', media_type: 'image/png', data }, cache_control: { type: 'ephemeral' } };
const opts = {};
function ctx(protocol = 'responses', options = opts, model = 'group/arbitrary') {
  return { protocol, options, model, path: protocol === 'responses' ? '/backend-api/codex/responses' : '/v1/messages', state: {}, signal: new AbortController().signal, reject(status, message) { throw new Error(status + ': ' + message); } };
}
function request(protocol = 'responses') {
  if (protocol === 'responses') return { model: 'group/arbitrary', stream: true, instructions: 'keep', tools: [{ type: 'function', name: 'peek', parameters: { type: 'object' } }], input: [
    { role: 'user', content: [image] },
    { type: 'function_call', call_id: 'c', name: 'peek', arguments: '{"keep":"verbatim"}' },
    { type: 'function_call_output', call_id: 'c', output: [{ type: 'input_text', text: 'keep' }, image] },
    { role: 'user', content: [{ type: 'input_text', text: 'continue' }] },
  ] };
  return { model: 'arbitrary-alias', stream: true, max_tokens: 500, system: 'keep', messages: [
    { role: 'user', content: [anthImage] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'keep', signature: 'never-touch' }, { type: 'tool_use', id: 'c', name: 'peek', input: { imageLookalike: anthImage } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c', content: [anthImage, { type: 'text', text: 'keep' }] }] },
  ] };
}
async function chain(body, context) {
  const staged = await prepareImages(body, context);
  assert.ok(staged?.[IMAGE_BRIDGE], 'async stage prepared');
  const restored = onRequest(JSON.parse(JSON.stringify(staged)), context);
  assert.deepEqual(restored, body, 'pre-routing baseline must restore exact original');
  assert.ok(!Object.hasOwn(restored, IMAGE_BRIDGE));
  return restored;
}
for (const protocol of ['responses', 'anthropic']) {
  test(protocol + ': all three providers compress current/history/tool images below 95 runs; fallback isolated', async () => {
    const body = request(protocol), before = structuredClone(body), context = ctx(protocol);
    const baseline = await chain(body, context);
    for (const id of ['casa', 'xingchiapi', 'omini', 'chatflow', 'openai', 'omini']) {
      context.provider = { id };
      const out = onProvider(structuredClone(baseline), context);
      if (['casa', 'openai'].includes(id)) { assert.equal(out, undefined); continue; }
      assert.ok(out);
      assert.equal(imageSlots(out, protocol).length, 2);
      for (const slot of imageSlots(out, protocol)) assert.ok(imageBytes(slot.data) <= 1048576);
      const root = protocol === 'responses' ? 'input' : 'messages';
      assert.deepEqual({ ...out, [root]: [] }, { ...body, [root]: [] });
      assert.ok(!Object.hasOwn(out, IMAGE_BRIDGE));
      if (protocol === 'anthropic') assert.deepEqual(out.messages[1], body.messages[1]);
    }
    assert.deepEqual(body, before);
    assert.deepEqual(baseline, before);
  });
}

// Six provider/protocol paths share this large fixture; allow slower CI hosts.
test('oversized async handoff uses a compact direct body for explicitly addressed supported providers', { timeout: 30000 }, async () => {
  const imageData = [];
  for (let index = 0; index < 15; index++) {
    const variant = Buffer.from(pixels);
    for (let offset = 0; offset < variant.length; offset++) variant[offset] = (variant[offset] + index * 13) & 255;
    const png = await sharp(variant, { raw: { width: 1024, height: 768, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
    imageData.push(png.toString('base64'));
  }
  for (const provider of ['xingchiapi', 'omini', 'chatflow']) {
    for (const protocol of ['responses', 'anthropic']) {
      const body = protocol === 'responses'
        ? { model: provider + '/gpt-fixture', stream: true, tools: [{ type: 'function', name: 'keep' }], input: imageData.map((data, index) => ({
            type: 'function_call_output', call_id: 'image_' + index, output: [{ type: 'input_image', image_url: 'data:image/png;base64,' + data, detail: 'high', extension: { preserve: index } }]
          })) }
        : { model: provider + '/gpt-fixture', stream: true, max_tokens: 200, messages: [{ role: 'user', content: imageData.map((data, index) => ({
            type: 'image', source: { type: 'base64', media_type: 'image/png', data }, cache_control: { type: 'ephemeral', preserve: index }
          })) }] };
      const before = structuredClone(body);
      const context = ctx(protocol, { gatewayTimeoutMs: 30000, imageCompression: true }, body.model);
      const staged = await prepareImages(body, context);
      assert.ok(staged, provider + ' ' + protocol + ': compressed body returned');
      assert.ok(!Object.hasOwn(staged, IMAGE_BRIDGE), provider + ' ' + protocol + ': no oversized bridge returned');
      assert.ok(Buffer.byteLength(JSON.stringify(staged)) < 32 * 1024 * 1024, provider + ' ' + protocol + ': hook response fits host line');
      assert.deepEqual(body, before, 'source request remains immutable');
      const slots = imageSlots(staged, protocol);
      assert.equal(slots.length, imageData.length);
      for (const slot of slots) assert.ok(imageBytes(slot.data) <= 1048576, provider + ' ' + protocol + ': image fits provider limit');
      context.provider = { id: provider };
      const output = onProvider(staged, context) ?? staged;
      assert.deepEqual(imageSlots(output, protocol), slots);
      context.provider = { id: 'openai' };
      assert.equal(onProvider(staged, context), undefined, 'routing fallbacks retain the already compressed body');
      assert.deepEqual(imageSlots(staged, protocol), slots);
      if (protocol === 'responses') {
        assert.equal(output.tools[0].name, 'keep');
        assert.deepEqual(output.input.map(x => x.call_id), before.input.map(x => x.call_id));
        for (const slot of imageSlots(output, protocol)) assert.equal(slot.header, 'data:image/jpeg;base64,');
      } else {
        assert.equal(output.messages[0].content.length, imageData.length);
        assert.deepEqual(output.messages[0].content.map(x => x.cache_control.preserve), imageData.map((_, i) => i));
      }
    }
  }
});

test('unsupported protocols, dry run, disabled image feature, disabled Anthropic, native Codex bypass are untouched', async () => {
  for (const context of [ctx('chat'), ctx('responses', { dryRun: true }), ctx('responses', { imageCompression: false }), ctx('anthropic', { anthropicEnabled: false }), ctx('responses', {}, 'gpt-native')]) {
    const body = request(context.protocol), before = structuredClone(body);
    assert.equal(await prepareImages(body, context), undefined); assert.deepEqual(body, before);
  }
  assert.equal(usesMiddleware({ protocol: 'responses', path: '/unrecognized', model: 'omini/m' }), false);
});

test('client bridge injection is removed before any candidate can be trusted', async () => {
  const body = { ...request(), [IMAGE_BRIDGE]: { version: 1, entries: [{ arbitrary: 'spoof' }] } };
  const clean = await prepareImages(body, ctx());
  assert.ok(!Object.hasOwn(clean, IMAGE_BRIDGE)); assert.deepEqual(clean.input, body.input);
});

test('between-hook mutations reject instead of leaking staged images to unrelated providers', async () => {
  const context = ctx(), staged = await prepareImages(request(), context);
  staged.input[0].content[0].image_url = 'data:image/png;base64,AAAA';
  assert.throws(() => onRequest(staged, context), /409/);
});

test('image-only change survives archival refusal and does not become a text placeholder', async () => {
  const body = { ...request(), previous_response_id: 'server-continuation' }, context = ctx();
  const baseline = await chain(body, context); context.provider = { id: 'omini' };
  const out = onProvider(baseline, context);
  assert.ok(imageSlots(out, 'responses').every(x => imageBytes(x.data) <= 1048576));
  assert.equal(out.previous_response_id, body.previous_response_id);
});

test('long-session archival round-trips the image-substituted request, with original tools and text intact', async () => {
  const body = toolHistory(100); body.model = 'group/arbitrary'; body.input.push({ role: 'user', content: [image] });
  const context = ctx(), baseline = await chain(body, context); context.provider = { id: 'chatflow' };
  const out = onProvider(baseline, context); assert.ok(context.state.xingchiLongSession.applied);
  const restored = { ...out, input: out.input.flatMap(x => decodeArchive(x) || [x]) };
  assert.deepEqual(restored.input.slice(0, -1), body.input.slice(0, -1));
  assert.ok(imageBytes(imageSlots(restored, 'responses')[0].data) <= 1048576);
});

test('do not walk tool input, documents, audio, remote URLs, encrypted state, or signed thinking messages', async () => {
  const body = { model: 'alias', messages: [
    { role: 'assistant', content: [{ type: 'thinking', signature: 'signed', thinking: 'keep' }, anthImage, { type: 'tool_use', id: 'x', name: 'peek', input: anthImage }] },
    { role: 'user', content: [{ type: 'document', source: anthImage.source }, { type: 'image', source: { type: 'url', url: 'https://example.invalid/image.png' } }] },
  ] };
  const before = structuredClone(body); assert.equal(await prepareImages(body, ctx('anthropic')), undefined); assert.deepEqual(body, before);
});

test('codec preserves actual alpha, and checks pixel opacity instead of merely hasAlpha', async () => {
  const rgba = await sharp(large).ensureAlpha().png({ compressionLevel: 0 }).toBuffer();
  const o = readOptions({});
  const compressed = await compressImage({ mime: 'image/png', data: rgba.toString('base64') }, o, undefined, performance.now() + 20000);
  assert.ok(compressed); assert.ok(compressed.bytes <= o.maxImageBytes);
  const transparent = await sharp({ create: { width: 1024, height: 768, channels: 4, background: { r: 10, g: 60, b: 120, alpha: 0.5 } } }).png({ compressionLevel: 0 }).toBuffer();
  const t = await compressImage({ mime: 'image/png', data: transparent.toString('base64') }, o, undefined, performance.now() + 20000);
  assert.equal(t.mime, 'image/png'); assert.equal((await sharp(Buffer.from(t.data, 'base64')).stats()).isOpaque, false);
});

test('invalid bytes, at-cap bytes, and pre-aborted work preserve original rather than inventing an image', async () => {
  const o = readOptions({});
  assert.equal(await compressImage({ mime: 'image/png', data: 'not base64!' }, o, undefined, performance.now() + 1000), null);
  assert.equal(await compressImage({ mime: 'image/png', data: Buffer.alloc(1048576).toString('base64') }, o, undefined, performance.now() + 1000), null);
  clearImageCache();
  const abort = new AbortController(); abort.abort();
  assert.equal(await compressImage({ mime: 'image/png', data }, o, abort.signal, performance.now() + 1000), null);
});

test('option bounds and cap relationship validated', () => {
  assert.throws(() => readOptions({ imageTargetBytes: 1048576 }), /imageTargetBytes/);
  assert.throws(() => readOptions({ imageMinQuality: 0 }), /imageMinQuality/);
  assert.throws(() => readOptions({ imageCompression: 'yes' }), /imageCompression/);
});

test('exact failing image: all providers, both protocols, all stages, original resolution', { skip: !process.env.IMAGE_TEST_FILE }, async () => {
  const bytes = readFileSync(process.env.IMAGE_TEST_FILE);
  assert.equal(bytes.length, 4517947);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '35b11203b42c6ef04ffbb792f5d9a111020382bd8a91ab3a4640662a89d83215');
  for (const protocol of ['responses', 'anthropic']) {
    const body = request(protocol), context = ctx(protocol);
    if (protocol === 'responses') body.input = [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + bytes.toString('base64') }] }];
    else body.messages = [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') } }] }];
    const baseline = await chain(body, context);
    for (const id of ['xingchiapi', 'omini', 'chatflow']) {
      context.provider = { id }; const out = onProvider(baseline, context);
      const slot = imageSlots(out, protocol)[0], encoded = Buffer.from(slot.data, 'base64'), meta = await sharp(encoded).metadata();
      assert.equal(encoded.length, 768426); assert.equal(meta.width, 2048); assert.equal(meta.height, 1043);
      console.log(JSON.stringify({ realImage: true, provider: id, protocol, before: bytes.length, after: encoded.length, width: meta.width, height: meta.height }));
    }
  }
});
