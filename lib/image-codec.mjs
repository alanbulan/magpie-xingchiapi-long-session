// Async host only. Never import this module from the moejs middleware graph.
import sharp from 'sharp';
import { createHash } from 'node:crypto';
const MAX_SOURCE_BYTES = 24 * 1024 * 1024;
const MAX_PIXELS = 32 * 1024 * 1024;
const CACHE_BYTES = 32 * 1024 * 1024;
const cache = new Map();
let cacheBytes = 0;
export function clearImageCache() { cache.clear(); cacheBytes = 0; }

export async function compressImage(image, options, signal, deadline) {
  const { mime, data } = image;
  if (data.length > Math.ceil(MAX_SOURCE_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 === 1) return null;
  const input = Buffer.from(data, 'base64');
  if (input.toString('base64').replace(/=+$/, '') !== data.replace(/=+$/, '')) return null;
  if (input.length <= options.maxImageBytes) return null;
  const key = createHash('sha256').update(mime).update(input).update(JSON.stringify([
    options.maxImageBytes, options.imageTargetBytes, options.imageMinQuality, options.imageMinEdge,
    sharp.versions.sharp, sharp.versions.vips,
  ])).digest('hex');
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); return hit; }
  const live = () => !signal?.aborted && performance.now() < deadline;
  const open = () => sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'warning' });
  const budget = () => ({ seconds: Math.max(1, Math.ceil((deadline - performance.now()) / 1000)) });
  if (!live()) return null;
  const meta = await open().metadata();
  if (!['png', 'jpeg', 'webp', 'gif'].includes(meta.format) || (meta.pages || 1) > 1 || meta.depth !== 'uchar') return null;
  let answer = null;
  async function accept(pipeline, format) {
    if (!live()) return false;
    const bytes = await pipeline.timeout(budget()).toBuffer();
    if (!live() || bytes.length > options.imageTargetBytes || bytes.length > options.maxImageBytes) return false;
    answer = { mime: format, data: bytes.toString('base64'), bytes: bytes.length };
    return true;
  }
  // Preserve pixels when this is sufficient; otherwise keep full resolution first.
  if (meta.format === 'png') await accept(open().png({ compressionLevel: 9, adaptiveFiltering: true }).keepMetadata(), 'image/png');
  if (!answer && live()) {
    const opaque = !meta.hasAlpha || (await open().stats()).isOpaque;
    const edge = Math.max(meta.width, meta.height);
    const floor = Math.min(edge, options.imageMinEdge);
    const edges = [edge];
    while (edges.at(-1) > floor) edges.push(Math.max(floor, Math.floor(edges.at(-1) * 0.8)));
    const qualities = [...new Set([90, 85, options.imageMinQuality].filter(q => q >= options.imageMinQuality))];
    for (const size of edges) {
      if (answer || !live()) break;
      const pipeline = () => {
        let p = open().rotate();
        if (size < edge) p = p.resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true });
        return p;
      };
      if (!opaque) {
        // Preserve real transparency. Never silently flatten against black/white.
        if (size < edge) await accept(pipeline().png({ compressionLevel: 9, adaptiveFiltering: true }), 'image/png');
      } else {
        for (const quality of qualities) {
          if (await accept(pipeline().jpeg({ quality, mozjpeg: true, chromaSubsampling: '4:4:4' }), 'image/jpeg')) break;
          if (!live()) break;
        }
      }
    }
  }
  if (answer && live()) {
    cache.set(key, answer); cacheBytes += answer.data.length;
    while (cache.size > 64 || cacheBytes > CACHE_BYTES) {
      const first = cache.keys().next().value;
      cacheBytes -= cache.get(first).data.length; cache.delete(first);
    }
    return answer;
  }
  return null;
}
