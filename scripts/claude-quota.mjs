#!/usr/bin/env node
// Records the Claude plan limits for the dashboard. Two ways to use it:
//   as a Claude Code status line: reads its JSON on stdin and prints a short status
//   by hand or by Claude:         claude-quota.mjs --five-hour 42 --five-hour-reset <ISO> --week 20 --week-reset <ISO>
// Percentages are what is USED, as Claude Code reports them.
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import { isoFromSeconds, saveClaudeQuota } from './quota.mjs';

function fromArgs() {
  const { values } = parseArgs({
    options: Object.fromEntries(['five-hour', 'five-hour-reset', 'week', 'week-reset'].map((name) => [name, { type: 'string' }])),
  });
  return [['5h', values['five-hour'], values['five-hour-reset']], ['weekly', values.week, values['week-reset']]]
    .filter(([, used]) => used !== undefined)
    .map(([window, used, reset]) => {
      const usedPercent = Number(used);
      const resetTime = reset === undefined ? null : Date.parse(reset);
      if (used.trim() === '' || !(usedPercent >= 0 && usedPercent <= 1000)) throw new Error(`Pourcentage invalide : ${used}`);
      if (Number.isNaN(resetTime)) throw new Error(`Date invalide : ${reset}`);
      return { window, usedPercent, resetsAt: resetTime === null ? null : new Date(resetTime).toISOString() };
    });
}

function fromStatusLine(input) {
  const { rate_limits: limits, model } = JSON.parse(input);
  const windows = [['5h', limits?.five_hour], ['weekly', limits?.seven_day]]
    .filter(([, window]) => Number.isFinite(window?.used_percentage))
    .map(([window, { used_percentage: usedPercent, resets_at: resetsAt }]) => ({ window, usedPercent, resetsAt: isoFromSeconds(resetsAt) }));
  const left = windows.map(({ window, usedPercent }) => `${window === '5h' ? '5 h' : 'sem.'} ${Math.max(0, Math.round(100 - usedPercent))} %`);
  console.log([model?.display_name, left.length > 0 ? `reste ${left.join(', ')}` : null].filter(Boolean).join(' | '));
  return windows;
}

try {
  const windows = process.argv.length > 2 ? fromArgs() : fromStatusLine(await text(process.stdin));
  if (windows.length > 0) await saveClaudeQuota(windows);
} catch (err) {
  console.error(`Quota Claude non enregistré : ${err.message}`);
  process.exitCode = 1;
}
