import { readOptions } from './options.mjs';

export function providerMatches(ctx, options = readOptions(ctx?.options)) {
  if (!ctx?.provider || !['responses', 'anthropic'].includes(ctx.protocol)) return false;
  const provider = ctx.provider;
  const origin = typeof provider.origin === 'string' ? provider.origin.toLowerCase().replace(/\/$/, '') : '';
  if (!options.providers.includes(provider.id) && !options.origins.includes(origin)) return false;
  if (!options.models.length) return true;
  const prefix = provider.id + '/';
  const model = typeof provider.model === 'string' && provider.model.startsWith(prefix)
    ? provider.model.slice(prefix.length) : provider.model;
  return options.models.includes(model);
}
