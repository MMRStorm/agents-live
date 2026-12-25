// Shared quota shape, and the Claude reading kept on disk by claude-quota.mjs.
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const CLAUDE_QUOTA_FILE = path.join(process.env.AGENTS_LIVE_HOME || path.join(os.homedir(), '.agents-live'), 'claude-quota.json');

export const MISSING = (hint) => ({ status: 'missing', hint });

export const isoFromSeconds = (seconds) => (Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null);

// Past its reset, an old reading says nothing about the new window.
export function quotaBucket(window, usedPercent, resetsAt) {
  const expired = resetsAt !== null && Date.parse(resetsAt) <= Date.now();
  return {
    window,
    remaining: expired ? null : Math.min(1, Math.max(0, 1 - usedPercent / 100)),
    resetsAt: expired ? null : resetsAt,
  };
}

// Several status lines can report at once, some with an older reading: usage never goes down before the reset.
function newerWindow(saved, next) {
  if (!saved?.resetsAt || !next.resetsAt) return next;
  const gap = Date.parse(saved.resetsAt) - Date.parse(next.resetsAt);
  const sameWindow = Math.abs(gap) < 5 * 60 * 1000;
  return (sameWindow ? saved.usedPercent > next.usedPercent : gap > 0) ? saved : next;
}

// windows: [{ window, usedPercent, resetsAt }]
export async function saveClaudeQuota(readings) {
  const saved = await fsp.readFile(CLAUDE_QUOTA_FILE, 'utf8').then((raw) => JSON.parse(raw).windows).catch(() => []);
  const windows = readings.map((next) => newerWindow(saved.find((item) => item.window === next.window), next));
  await fsp.mkdir(path.dirname(CLAUDE_QUOTA_FILE), { recursive: true });
  const temp = `${CLAUDE_QUOTA_FILE}.${process.pid}.tmp`;
  await fsp.writeFile(temp, JSON.stringify({ measuredAt: new Date().toISOString(), windows }));
  await fsp.rename(temp, CLAUDE_QUOTA_FILE);
}

export async function readClaudeQuota() {
  try {
    const { measuredAt, windows } = JSON.parse(await fsp.readFile(CLAUDE_QUOTA_FILE, 'utf8'));
    const buckets = windows.map((item) => quotaBucket(item.window, item.usedPercent, item.resetsAt));
    return { status: 'ok', measuredAt, groups: [{ name: null, buckets }] };
  } catch {
    return MISSING('Pas encore relevé : demande « montre-moi les agents » à Claude, ou active la ligne d’état (voir README).');
  }
}
