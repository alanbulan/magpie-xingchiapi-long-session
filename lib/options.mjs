export const PROVIDER_ID = 'xingchiapi';
export const PROVIDER_IDS = [PROVIDER_ID, 'omini', 'chatflow'];
export const DEFAULTS = {
  activateAtRuns: 95, keepRecentRuns: 1,
  maxInputItems: 20000, maxInputCharacters: 8000000,
  dryRun: false, diagnostics: false, anthropicEnabled: true,
  imageCompression: true, maxImageBytes: 1048576, imageTargetBytes: 921600,
  imageMinQuality: 82, imageMinEdge: 1280, gatewayTimeoutMs: 30000,
  responseModelGuard: true, responseModelAliases: {}
};

const ranges = {
  activateAtRuns: [2, 99], keepRecentRuns: [1, 32],
  maxInputItems: [100, 100000], maxInputCharacters: [10000, 32000000],
  maxImageBytes: [65536, 4194304], imageTargetBytes: [32768, 4194304],
  imageMinQuality: [60, 90], imageMinEdge: [256, 4096], gatewayTimeoutMs: [1000, 30000]
};

export function readOptions(value) {
  if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))) throw new Error('星辰长会话：options 必须是对象');
  const supplied = value || {};
  for (const key of Object.keys(supplied)) if (!Object.hasOwn(DEFAULTS, key)) throw new Error('星辰长会话：未知配置项 ' + key);
  const result = { ...DEFAULTS, ...supplied };
  for (const key of Object.keys(ranges)) {
    const [min, max] = ranges[key];
    if (!Number.isInteger(result[key]) || result[key] < min || result[key] > max) throw new Error('星辰长会话：' + key + ' 必须是 ' + min + '–' + max + ' 的整数');
  }
  if (result.keepRecentRuns >= result.activateAtRuns) throw new Error('星辰长会话：keepRecentRuns 必须小于 activateAtRuns');
  if (result.imageTargetBytes >= result.maxImageBytes) throw new Error('星辰长会话：imageTargetBytes 必须小于 maxImageBytes');
  for (const key of ['dryRun', 'diagnostics', 'anthropicEnabled', 'imageCompression', 'responseModelGuard']) if (typeof result[key] !== 'boolean') throw new Error('星辰长会话：' + key + ' 必须是布尔值');
  const aliases = result.responseModelAliases;
  if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases) || Object.keys(aliases).length > 128) throw new Error('星辰模型校验：responseModelAliases 必须是最多 128 项的对象');
  for (const [key, values] of Object.entries(aliases)) {
    if (!/^(xingchiapi|omini|chatflow)\/[a-z0-9][a-z0-9._:/-]{0,255}$/.test(key) || !Array.isArray(values) || !values.length || values.length > 16 ||
        values.some(value => typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/.test(value))) {
      throw new Error('星辰模型校验：别名须以供应商/请求模型为键、以 1–16 个明确模型 ID 为值');
    }
  }
  return result;
}
