import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

// Hashes are storage keys for private session identifiers, not content checksums.
const keyOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function counterDirectory() {
  const root = process.env.XDG_CONFIG_HOME && path.isAbsolute(process.env.XDG_CONFIG_HOME)
    ? process.env.XDG_CONFIG_HOME : path.join(homedir(), '.config');
  return path.join(root, 'magpie', 'plugin-state', 'magpie-xingchiapi-long-session');
}

async function locked(identity, signal, update, directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, keyOf([identity.key, identity.thread]) + '.json');
  const lock = file + '.lock', deadline = Date.now() + 750;
  let handle;
  for (;;) {
    signal?.throwIfAborted();
    try { handle = openSync(lock, 'wx', 0o600); break; } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 30000) { unlinkSync(lock); continue; }
      } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (Date.now() >= deadline) throw new Error('counter_busy');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
  let temporary;
  try {
    signal?.throwIfAborted();
    let stored = { version: 1, windows: {} };
    try {
      const raw = readFileSync(file, 'utf8');
      stored = JSON.parse(raw);
      if (stored.version !== 1 || !stored.windows || typeof stored.windows !== 'object' || Array.isArray(stored.windows)) throw new Error('invalid_counter_state');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const result = update(stored, keyOf(identity.window));
    temporary = file + '.' + randomUUID() + '.tmp';
    writeFileSync(temporary, JSON.stringify(stored) + '\n', { mode: 0o600 });
    renameSync(temporary, file);
    temporary = undefined;
    return result;
  } finally {
    if (temporary) { try { unlinkSync(temporary); } catch {} }
    closeSync(handle);
    unlinkSync(lock);
  }
}

export function reserveAttempt(identity, history, signal, directory = counterDirectory()) {
  return locked(identity, signal, (stored, window) => {
    const previous = stored.windows[window];
    if (previous && (!Number.isSafeInteger(previous.attempts) || previous.attempts < 0)) throw new Error('invalid_counter_state');
    const attempts = Math.max(previous?.attempts || 0, history) + 1;
    const pendingWindows = Object.entries(stored.windows).filter(([key, value]) => key !== window && value.signalAt && !value.windowChangedAt);
    const now = Date.now();
    // A completed response alone never resets a window. Only a newly seen ID
    // can acknowledge the transition; a late request from an old ID cannot.
    const changed = !previous && pendingWindows.length > 0;
    if (changed) for (const [, value] of pendingWindows) value.windowChangedAt = now;
    if (!previous) {
      stored.sequence = (stored.sequence || 0) + 1;
      stored.latestWindow = window;
    }
    stored.windows[window] = { order: stored.sequence, ...previous, attempts, updatedAt: now };
    return { attempts, compaction: changed ? 'window_changed' : previous?.signalAt ? 'awaiting_window' : 'observing' };
  }, directory);
}

export function observeReply(identity, attempts, outcome, signal, directory = counterDirectory()) {
  return locked(identity, signal, (stored, window) => {
    const current = stored.windows[window];
    if (!current) return;
    if (outcome === 'signal_sent') {
      current.signalAt = Date.now();
      if (stored.windows[stored.latestWindow]?.order > current.order) current.windowChangedAt = Date.now();
    }
    // A late completion must not replace the latest request's outcome.
    if (attempts === current.attempts) current.outcome = outcome;
    return { attempts: current.attempts, compaction: current.windowChangedAt ? 'window_changed'
      : current.signalAt ? 'awaiting_window' : 'observing', outcome };
  }, directory);
}
