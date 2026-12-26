// Read-only view of the Codex sessions of this machine (ChatGPT's coding agent: CLI, IDE extension, desktop app).
// Rows of ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl: { timestamp, type, payload },
// see codex-rs/protocol/src/protocol.rs in github.com/openai/codex.
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { baseName, clip, createTailReader, httpError } from './tail.mjs';
import { MISSING, isoFromSeconds, quotaBucket } from './quota.mjs';

const CODEX_DIR = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const SESSIONS_DIR = path.join(CODEX_DIR, 'sessions');
const INDEX_FILE = path.join(CODEX_DIR, 'session_index.jsonl');
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
// Codex leaves no trace of its process: the last write is the only sign of life.
const WORKING_MS = 15 * 60 * 1000;
const IDLE_MS = 60 * 60 * 1000;
const MAX_SESSIONS = 40;
const MAX_EVENTS = 80;
const QUOTA_FILES = 10;
const ROLLOUT_RE = /^rollout-.+-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/;
const SESSION_ID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const USEFUL_ROW_RE = /"type":\s*"(?:session_meta|turn_context|event_msg|response_item)"/;
// Context that Codex sends in the user's name, such as <environment_context>.
const INJECTED_RE = /^(?:<(?:[a-z]+(?:_[a-z]+)+|skill|INSTRUCTIONS)\b|# AGENTS\.md instructions)/;
const IDE_REQUEST_MARK = '## My request for Codex:';

const sessionReader = createTailReader(newLog, onLine);
const indexReader = createTailReader(() => new Map(), (names, line) => {
  const row = parseJson(line);
  if (row?.id && row.thread_name) names.set(row.id, row.thread_name);
});

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null; // A damaged row must not hide the rest of the session.
  }
}

function newLog() {
  return {
    meta: null,
    cwd: null,
    model: null,
    startedAt: null,
    lastAt: null,
    firstPrompt: null,
    prompt: null,
    turnOpen: false,
    turnStartedAt: null,
    plan: [],
    contextTokens: 0,
    outputTokens: 0,
    toolCount: 0,
    tools: new Map(),
    pending: new Map(), // call_id -> event
    limits: new Map(), // limit id -> { at, snapshot }
    events: [],
  };
}

function pushEvent(log, event) {
  log.events.push(event);
  if (log.events.length > MAX_EVENTS) log.events.shift();
  return event;
}

function toolDetail(name, input) {
  if (typeof input === 'string') {
    const files = [...input.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((match) => baseName(match[1]));
    return clip(files.length > 0 ? files.join(', ') : input, 160);
  }
  if (!input || typeof input !== 'object') return '';
  const command = input.cmd ?? input.command;
  if (Array.isArray(command)) return clip(/^(?:ba|z)?sh$|^(?:powershell|pwsh)/i.test(baseName(command[0])) ? command.at(-1) : command.join(' '), 160);
  if (typeof command === 'string') return clip(command, 160);
  if (name === 'update_plan') return clip(input.explanation, 160);
  if (typeof input.path === 'string') return baseName(input.path);
  for (const key of ['query', 'message', 'task_name', 'prompt', 'url', 'title']) {
    if (typeof input[key] === 'string') return clip(input[key], 160);
  }
  return '';
}

function onToolCall(log, name, input, callId, at, status = 'running') {
  log.toolCount += 1;
  log.tools.set(name, (log.tools.get(name) ?? 0) + 1);
  const event = pushEvent(log, { at, kind: 'tool', title: name.replaceAll('_', ' '), detail: toolDetail(name, input), status });
  if (callId && status === 'running') log.pending.set(callId, event);
  if (name === 'update_plan' && Array.isArray(input?.plan)) {
    log.plan = input.plan.map((item) => ({ content: clip(item?.step, 200), status: item?.status ?? 'pending' }));
  }
}

function onToolOutput(log, payload) {
  const event = log.pending.get(payload.call_id);
  if (!event) return;
  log.pending.delete(payload.call_id);
  const { output } = payload;
  const text = typeof output === 'string'
    ? output
    : (Array.isArray(output) ? output : []).map((part) => part?.text ?? '').join('\n');
  const exit = /"exit_code":\s*(-?\d+)|(?:^|\n)(?:Exit code:|Process exited with code)\s*(-?\d+)/.exec(text.slice(0, 4000));
  event.status = exit && Number(exit[1] ?? exit[2]) !== 0 ? 'error' : 'ok';
}

function onMessage(log, payload, at) {
  const parts = Array.isArray(payload.content) ? payload.content : [];
  if (payload.role === 'assistant') {
    const text = parts.map((part) => part?.text ?? '').join('\n').trim();
    if (text) pushEvent(log, { at, kind: 'text', title: 'ChatGPT', detail: text.slice(0, 600), status: null });
    return;
  }
  if (payload.role !== 'user') return;
  let text = parts
    .map((part) => (typeof part?.text === 'string' ? part.text.trim() : ''))
    .filter((part) => part && !INJECTED_RE.test(part))
    .join('\n');
  const mark = text.lastIndexOf(IDE_REQUEST_MARK);
  if (mark >= 0) text = text.slice(mark + IDE_REQUEST_MARK.length).trim();
  if (!text) return;
  log.prompt = text.slice(0, 2000);
  log.firstPrompt ??= clip(text, 90);
  pushEvent(log, { at, kind: 'user', title: 'Demande', detail: text.slice(0, 400), status: null });
}

function onResponseItem(log, payload, at) {
  switch (payload.type) {
    case 'message':
      onMessage(log, payload, at);
      break;
    case 'function_call':
      onToolCall(log, payload.name, parseJson(payload.arguments), payload.call_id, at);
      break;
    case 'custom_tool_call':
      onToolCall(log, payload.name, payload.input, payload.call_id, at);
      break;
    case 'local_shell_call':
      onToolCall(log, 'shell', payload.action, payload.call_id, at);
      break;
    case 'web_search_call':
      onToolCall(log, 'web_search', payload.action, null, at, 'ok');
      break;
    case 'function_call_output':
    case 'custom_tool_call_output':
      onToolOutput(log, payload);
      break;
    default:
  }
}

// A call without a result in a finished turn will never get one.
function endTurn(log) {
  log.turnOpen = false;
  for (const event of log.pending.values()) event.status = null;
  log.pending.clear();
}

function onEvent(log, payload, at) {
  switch (payload.type) {
    case 'task_started':
    case 'turn_started':
      log.turnOpen = true;
      log.turnStartedAt = at;
      break;
    case 'task_complete':
    case 'turn_complete':
    case 'turn_aborted':
      endTurn(log);
      break;
    case 'token_count': {
      const { info, rate_limits: snapshot } = payload;
      log.contextTokens = info?.last_token_usage?.total_tokens ?? log.contextTokens;
      log.outputTokens = info?.total_token_usage?.output_tokens ?? log.outputTokens;
      if (snapshot?.primary || snapshot?.secondary) log.limits.set(snapshot.limit_id ?? 'codex', { at, snapshot });
      break;
    }
    default:
  }
}

function onLine(log, line) {
  if (!USEFUL_ROW_RE.test(line)) return;
  const row = parseJson(line);
  const payload = row?.payload;
  if (!payload || typeof payload !== 'object') return;
  const at = row.timestamp ?? log.lastAt;
  log.startedAt ??= at;
  log.lastAt = at;
  if (row.type === 'session_meta') {
    // A forked session repeats the header of its parent after its own.
    log.meta ??= payload;
    log.cwd ??= payload.cwd ?? null;
  } else if (row.type === 'turn_context') {
    log.model = payload.model ?? log.model;
    log.cwd = payload.cwd ?? log.cwd;
  } else if (row.type === 'event_msg') onEvent(log, payload, at);
  else if (row.type === 'response_item') onResponseItem(log, payload, at);
}

async function findRollouts() {
  const names = await fsp.readdir(SESSIONS_DIR, { recursive: true }).catch(() => []);
  const found = await Promise.all(names.map(async (name) => {
    const id = ROLLOUT_RE.exec(path.basename(name))?.[1];
    if (!id) return null;
    const file = path.join(SESSIONS_DIR, name);
    const stat = await fsp.stat(file).catch(() => null);
    return stat && { id, file, mtimeMs: stat.mtimeMs };
  }));
  return found.filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function statusOf(log, mtimeMs) {
  const quietMs = Date.now() - mtimeMs;
  if (log.turnOpen && quietMs < WORKING_MS) return 'working';
  return quietMs < IDLE_MS ? 'idle' : 'closed';
}

const parentOf = (log) => log.meta?.parent_thread_id ?? log.meta?.source?.subagent?.thread_spawn?.parent_thread_id ?? null;

function lastActivity(log) {
  const last = log.events.at(-1);
  return last ? clip([last.kind === 'tool' ? last.title : '', last.detail].filter(Boolean).join(' : '), 160) : null;
}

function summarize(session, names, children) {
  const { id, log, status } = session;
  return {
    id,
    title: names.get(id) || log.firstPrompt || id.slice(0, 8),
    project: baseName(log.cwd) || null,
    cwd: log.cwd,
    model: log.model,
    status,
    startedAt: log.startedAt,
    turnStartedAt: status === 'working' ? log.turnStartedAt : null,
    lastActivityAt: log.lastAt,
    lastActivity: lastActivity(log),
    contextTokens: log.contextTokens,
    outputTokens: log.outputTokens,
    backgroundRunning: 0,
    subagentsRunning: children.filter((child) => child.status === 'working').length,
    subagents: children.map((child) => describeChild(child, names)),
  };
}

function describeChild({ id, log, status }, names) {
  const isRunning = status === 'working';
  return {
    id,
    title: names.get(id) || log.meta?.agent_nickname || log.firstPrompt || id.slice(0, 8),
    type: log.meta?.agent_role ?? 'sous-agent',
    status: isRunning ? 'running' : 'completed',
    startedAt: log.startedAt,
    finishedAt: isRunning ? null : log.lastAt,
  };
}

async function loadSessions() {
  const since = Date.now() - RECENT_MS;
  const [rollouts, names] = await Promise.all([findRollouts(), indexReader.read(INDEX_FILE).catch(() => new Map())]);
  const recent = rollouts.filter(({ mtimeMs }) => mtimeMs > since).slice(0, MAX_SESSIONS);
  const kept = new Set([...recent, ...rollouts.slice(0, QUOTA_FILES)].map(({ file }) => file));
  sessionReader.prune((file) => kept.has(file));
  const sessions = (await Promise.all(recent.map(async (rollout) => {
    const log = await sessionReader.read(rollout.file).catch(() => null);
    return log?.lastAt ? { id: rollout.id, log, status: statusOf(log, rollout.mtimeMs) } : null;
  }))).filter(Boolean);
  const childrenOf = (id) => sessions.filter((session) => parentOf(session.log) === id);
  return { sessions, names, childrenOf };
}

export async function listCodexSessions() {
  const { sessions, names, childrenOf } = await loadSessions();
  const known = new Set(sessions.map(({ id }) => id));
  return sessions
    .filter(({ log }) => !known.has(parentOf(log))) // Subagents are shown inside their parent.
    .map((session) => summarize(session, names, childrenOf(session.id)))
    .sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt));
}

export async function readCodexSession(id) {
  if (!SESSION_ID_RE.test(id)) throw httpError(400, 'Identifiant de session invalide.');
  const { sessions, names, childrenOf } = await loadSessions();
  const session = sessions.find((item) => item.id === id);
  if (!session) throw httpError(404, 'Session ChatGPT introuvable.');
  const { log } = session;
  const children = childrenOf(id);
  return {
    ...summarize(session, names, children),
    prompt: log.prompt,
    plan: log.plan,
    background: [],
    subagents: children.map((child) => ({
      ...describeChild(child, names),
      tokens: child.log.contextTokens + child.log.outputTokens,
      tools: child.log.toolCount,
      lastActivity: child.status === 'working' ? lastActivity(child.log) : null,
    })),
    tools: [...log.tools].map(([name, count]) => ({ name: name.replaceAll('_', ' '), count })).sort((a, b) => b.count - a.count),
    events: log.events,
  };
}

function windowName(minutes, fallback) {
  if (!minutes) return fallback;
  if (minutes >= 10080 && minutes < 10200) return 'weekly';
  return minutes >= 2880 ? `${Math.round(minutes / 1440)} j` : `${Math.round(minutes / 60)}h`;
}

// Codex writes the limits returned with each answer: the newest reading wins.
export async function readCodexQuota() {
  const rollouts = (await findRollouts()).slice(0, QUOTA_FILES);
  const limits = new Map();
  for (const { file } of rollouts) {
    const log = await sessionReader.read(file).catch(() => null);
    for (const [id, limit] of log?.limits ?? []) {
      if (!(Date.parse(limits.get(id)?.at) >= Date.parse(limit.at))) limits.set(id, limit);
    }
  }
  if (limits.size === 0) {
    return MISSING(rollouts.length > 0
      ? 'Codex n’a pas encore donné de quota : il apparaît après une réponse avec un abonnement ChatGPT.'
      : 'Aucune session Codex sur ce PC : le quota apparaîtra après la première.');
  }
  const newest = [...limits.values()].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return {
    status: 'ok',
    measuredAt: newest[0].at,
    groups: newest.map(({ at, snapshot }) => ({
      name: snapshot.limit_name ?? null,
      buckets: [[snapshot.primary, 'principal'], [snapshot.secondary, 'secondaire']]
        .filter(([window]) => Number.isFinite(window?.used_percent))
        .map(([window, fallback]) => quotaBucket(
          windowName(window.window_minutes, fallback),
          window.used_percent,
          isoFromSeconds(window.resets_at ?? Date.parse(at) / 1000 + window.resets_in_seconds),
        )),
    })),
  };
}
