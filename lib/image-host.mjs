// Async-host guard: never stage transport data unless JS middleware is enabled.
// Intentionally conservative: explicit/complex overrides and portable installs
// require a separate verified adapter instead of guessing their effective state.
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
let cached = null;
export async function imageMiddlewareEnabled() {
  const root = process.env.XDG_CONFIG_HOME && path.isAbsolute(process.env.XDG_CONFIG_HOME) ? process.env.XDG_CONFIG_HOME : path.join(homedir(), '.config');
  const file = path.join(root, 'magpie', 'plugins.yml');
  try {
    const info = await stat(file);
    if (cached?.file === file && cached.mtime === info.mtimeMs && cached.size === info.size) return cached.enabled;
    if (info.size > 65536) return false;
    const text = await readFile(file, 'utf8');
    const lines = text.split(/\r?\n/).map(line => line.replace(/\s*#.*$/, '').trim()).filter(Boolean);
    const enabled = lines.some(line => /^preset:\s*all$/.test(line)) &&
      lines.every(line => /^preset:\s*all$/.test(line) || /^settled:\s*\d+$/.test(line));
    cached = { file, mtime: info.mtimeMs, size: info.size, enabled };
    return enabled;
  } catch { return false; }
}
