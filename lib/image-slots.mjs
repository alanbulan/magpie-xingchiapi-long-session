// Shared with moejs: deliberately no Node/Bun APIs or codec dependencies.
export const IMAGE_BRIDGE = '__xingchi_image_candidates_v1';
export const IMAGE_STATE = 'xingchiImageCandidates';
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);

export function inlineImage(block, protocol) {
  if (!record(block)) return null;
  if (protocol === 'responses' && block.type === 'input_image' && typeof block.image_url === 'string') {
    const comma = block.image_url.indexOf(',');
    if (comma < 0 || comma > 80) return null;
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64$/i.exec(block.image_url.slice(0, comma));
    if (!match) return null;
    return { mime: match[1].toLowerCase(), data: block.image_url.slice(comma + 1), header: block.image_url.slice(0, comma + 1) };
  }
  if (protocol === 'anthropic' && block.type === 'image' && record(block.source) && block.source.type === 'base64' &&
      /^image\/(png|jpeg|webp|gif)$/.test(block.source.media_type) && typeof block.source.data === 'string') {
    return { mime: block.source.media_type, data: block.source.data };
  }
  return null;
}

// This is only a size estimate. Strict Base64 validation happens in the async codec.
export function imageBytes(data) {
  if (typeof data !== 'string' || data.length % 4 === 1) return 0;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor(data.length * 3 / 4) - padding);
}

export function imageSlots(body, protocol) {
  const slots = [];
  const key = protocol === 'responses' ? 'input' : protocol === 'anthropic' ? 'messages' : null;
  if (!key || !Array.isArray(body?.[key])) return slots;
  let nodes = 0;
  function content(parts, path, depth) {
    if (!Array.isArray(parts) || depth > 8) return;
    for (let i = 0; i < parts.length && nodes++ < 100000 && slots.length < 512; i++) {
      const block = parts[i], p = path.concat(i);
      const image = inlineImage(block, protocol);
      if (image) slots.push({ path: p, ...image });
      else if (protocol === 'anthropic' && record(block) && block.type === 'tool_result') content(block.content, p.concat('content'), depth + 1);
    }
  }
  for (let i = 0; i < body[key].length && nodes++ < 100000 && slots.length < 512; i++) {
    const row = body[key][i];
    if (!record(row)) continue;
    if (protocol === 'responses') {
      if (['function_call_output', 'custom_tool_call_output'].includes(row.type)) content(row.output, [key, i, 'output'], 0);
      else if ((!row.type || row.type === 'message' || row.type === 'agent_message') && ['user', 'assistant'].includes(row.role)) content(row.content, [key, i, 'content'], 0);
    } else if (['user', 'assistant'].includes(row.role)) {
      // Never change any part of a message carrying signed/redacted reasoning.
      if (Array.isArray(row.content) && row.content.some(x => ['thinking', 'redacted_thinking'].includes(x?.type))) continue;
      content(row.content, [key, i, 'content'], 0);
    }
  }
  return slots;
}

export function replaceAt(root, path, change, depth = 0) {
  if (depth === path.length) return change(root);
  const key = path[depth];
  const copy = Array.isArray(root) ? root.slice() : { ...root };
  copy[key] = replaceAt(root[key], path, change, depth + 1);
  return copy;
}

export function replaceImages(body, protocol, candidates, maxBytes) {
  if (!(candidates instanceof Map) || !candidates.size) return { body, changed: 0 };
  let next = body, changed = 0;
  for (const slot of imageSlots(body, protocol)) {
    const candidate = candidates.get(slot.mime + ':' + slot.data);
    if (!candidate || candidate.bytes > maxBytes) continue;
    next = replaceAt(next, slot.path, block => protocol === 'responses'
      ? { ...block, image_url: 'data:' + candidate.mime + ';base64,' + candidate.data }
      : { ...block, source: { ...block.source, media_type: candidate.mime, data: candidate.data } });
    changed++;
  }
  return { body: next, changed };
}

// Unconditional cleanup, before routing. The bridge is never an upstream API field.
export function captureImageCandidates(body, ctx) {
  if (!record(body) || !Object.hasOwn(body, IMAGE_BRIDGE)) return;
  const bridge = body[IMAGE_BRIDGE];
  const clean = { ...body };
  delete clean[IMAGE_BRIDGE];
  if (ctx?.state) delete ctx.state[IMAGE_STATE];
  if (!record(bridge) || bridge.version !== 1 || bridge.protocol !== ctx?.protocol ||
      !Array.isArray(bridge.entries) || bridge.entries.length > 64 || !Array.isArray(bridge.positions) || bridge.positions.length > 512) {
    ctx?.reject?.(400, 'Invalid image-compression handoff; request not forwarded');
    return clean;
  }
  const slots = imageSlots(clean, ctx.protocol), candidates = new Map(), seen = new Set();
  let restored = clean, bytes = 0;
  for (const e of bridge.entries) {
    if (!record(e) || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(e.originalMime) ||
        typeof e.originalData !== 'string' || !['image/png', 'image/jpeg'].includes(e.mime) ||
        typeof e.data !== 'string' || !Number.isInteger(e.bytes) || e.bytes < 1 || e.bytes > 4194304 || imageBytes(e.data) !== e.bytes) {
      ctx?.reject?.(400, 'Invalid image-compression handoff; request not forwarded'); return clean;
    }
    bytes += e.originalData.length + e.data.length;
    if (bytes > 96 * 1024 * 1024) { ctx?.reject?.(413, 'Image-compression handoff exceeds local budget'); return clean; }
    candidates.set(e.originalMime + ':' + e.originalData, { mime: e.mime, data: e.data, bytes: e.bytes });
  }
  for (const position of bridge.positions) {
    const slot = slots[position?.slot], e = bridge.entries[position?.entry];
    if (!Number.isInteger(position?.slot) || !Number.isInteger(position?.entry) || seen.has(position.slot) ||
        !slot || !e || slot.mime !== e.mime || slot.data !== e.data) {
      ctx?.reject?.(409, 'Image-compression handoff changed before routing; request not forwarded'); return clean;
    }
    seen.add(position.slot);
    restored = replaceAt(restored, slot.path, block => ctx.protocol === 'responses'
      ? { ...block, image_url: (typeof position.originalHeader === 'string' && /^data:image\/(png|jpeg|webp|gif);base64,$/i.test(position.originalHeader) ? position.originalHeader : 'data:' + e.originalMime + ';base64,') + e.originalData }
      : { ...block, source: { ...block.source, media_type: e.originalMime, data: e.originalData } });
  }
  if (ctx?.state) ctx.state[IMAGE_STATE] = candidates;
  return restored;
}
