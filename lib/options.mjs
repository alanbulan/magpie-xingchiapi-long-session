export const PROVIDER_ID = 'xingchiapi';
export const PROVIDER_IDS = [PROVIDER_ID, 'omini', 'chatflow'];
export const DEFAULTS = {
  activateAtRuns: 95, keepRecentRuns: 1,
  maxInputItems: 20000, maxInputCharacters: 8000000,
  dryRun: false, diagnostics: false, anthropicEnabled: true,
  imageCompression: true, maxImageBytes: 1048576, imageTargetBytes: 921600,
  imageMinQuality: 82, imageMinEdge: 1280, gatewayTimeoutMs: 30000,
  responseModelGuard: true, responseModelAliases: {},
  providers: PROVIDER_IDS, origins: [], models: [],
  turnLimit: 95, modelItemLimit: 95, historyRecovery: true,
  codexCompaction: 'off'
};

const ranges = {
  activateAtRuns: [2, 99], keepRecentRuns: [1, 32], turnLimit: [2, 99], modelItemLimit: [2, 10000],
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
  for (const key of ['dryRun', 'diagnostics', 'anthropicEnabled', 'imageCompression', 'responseModelGuard', 'historyRecovery']) if (typeof result[key] !== 'boolean') throw new Error('星辰长会话：' + key + ' 必须是布尔值');
  if (!['off', 'usage-signal'].includes(result.codexCompaction)) throw new Error('星辰长会话：codexCompaction 必须为 off 或 usage-signal');
  for (const key of ['providers', 'origins', 'models']) {
    if (!Array.isArray(result[key]) || result[key].length > 128 || result[key].some(value => typeof value !== 'string' || !value || value.length > 256)) {
      throw new Error('星辰长会话：' + key + ' 必须是最多 128 项的非空字符串数组');
    }
  }
  if (result.providers.some(value => !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value))) throw new Error('星辰长会话：providers 必须使用精确供应商 ID');
  if (result.models.some(value => !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(value))) throw new Error('星辰长会话：models 必须使用精确模型 ID');
  if (result.origins.some(value => !/^https?:\/\/(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::[0-9]{1,5})?\/?$/.test(value))) throw new Error('星辰长会话：origins 只接受完整 origin，不接受路径、凭据或通配符');
  result.origins = result.origins.map(value => value.toLowerCase().replace(/\/$/, ''));
  const aliases = result.responseModelAliases;
  if (!aliases || typeof aliases !== 'object' || Array.isArray(aliases) || Object.keys(aliases).length > 128) throw new Error('星辰模型校验：responseModelAliases 必须是最多 128 项的对象');
  for (const [key, values] of Object.entries(aliases)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-z0-9][a-z0-9._:/-]{0,255}$/.test(key) || !Array.isArray(values) || !values.length || values.length > 16 ||
        values.some(value => typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/.test(value))) {
      throw new Error('星辰模型校验：别名须以供应商/请求模型为键、以 1–16 个明确模型 ID 为值');
    }
  }
  return result;
}
