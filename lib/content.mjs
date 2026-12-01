export const MEDIA_TYPES = ['input_image', 'input_file', 'input_audio'];
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const nonempty = value => typeof value === 'string' && value.trim().length > 0;

// 只判断能否作为文字归档、媒体提取或必须原生保留；不是上游内容字段校验器。
export function inspectContent(value, role = 'user') {
  if (typeof value === 'string') return { ok: true, mode: 'text', media: 0 };
  if (!Array.isArray(value)) return { ok: false };
  let opaque = false, media = 0;
  for (const part of value) {
    if (!isObject(part) || !nonempty(part.type)) return { ok: false };
    if (['input_text', 'output_text'].includes(part.type)) {
      if (typeof part.text !== 'string') return { ok: false };
    } else if (part.type === 'refusal' && role === 'assistant') {
      if (typeof part.refusal !== 'string') return { ok: false };
    } else if (MEDIA_TYPES.includes(part.type)) media++;
    else opaque = true;
  }
  return { ok: true, mode: opaque ? 'opaque' : media ? 'media' : 'text', media };
}
