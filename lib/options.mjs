export const PROVIDER_ID = 'xingchiapi';
export const PROVIDER_IDS = [PROVIDER_ID, 'omini', 'chatflow'];
export const DEFAULTS = {
  activateAtRuns: 95, keepRecentRuns: 1,
  maxInputItems: 20000, maxInputCharacters: 8000000,
  dryRun: false, diagnostics: false, anthropicEnabled: true
};

const ranges = {
  activateAtRuns: [2, 99], keepRecentRuns: [1, 32],
  maxInputItems: [100, 100000], maxInputCharacters: [10000, 32000000]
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
  for (const key of ['dryRun', 'diagnostics', 'anthropicEnabled']) if (typeof result[key] !== 'boolean') throw new Error('星辰长会话：' + key + ' 必须是布尔值');
  return result;
}
