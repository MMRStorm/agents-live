// Read-only view of the Claude Code sessions of this machine.
// Live state comes from ~/.claude/sessions/<pid>.json, details from ~/.claude/projects/**/<id>.jsonl.
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { baseName, clip, createTailReader, httpError } from './tail.mjs';

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const SESSIONS_DIR = path.join(CLAUDE_DIR, 'sessions');
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 40;
const MAX_EVENTS = 80;
const SESSION_ID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SUBAGENT_FILE_RE = /^agent-[a-zA-Z0-9_-]+\.jsonl$/;
// The only row types used here; the others (request copies, snapshots) are skipped without parsing.
const USEFUL_ROW_RE = /"type":"(?:user|assistant|queue-operation|custom-title|ai-title|summary)"/;
const AGENT_TOOLS = new Set(['Agent', 'Task']);
// Id of an Antigravity delegation: its UTC creation minute, then a random suffix.
const DELEGATION_ID_RE = /\b(\d{4})(\d\d)(\d\d)t(\d\d)(\d\d)-[0-9a-f]{6}\b/g;
const DELEGATION_WINDOW_MS = 60 * 60 * 1000;
const MAX_LISTED_SUBAGENTS = 20;

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function toolLabel(name) {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  return mcp ? mcp[2].replaceAll('_', ' ') : name;
}

function toolDetail(input) {
  if (!input || typeof input !== 'object') return '';
  if (typeof input.description === 'string') return clip(input.description, 160);
  for (const key of ['file_path', 'path', 'notebook_path']) {
    if (typeof input[key] === 'string') return baseName(input[key]);
  }
  for (const key of ['command', 'pattern', 'query', 'url', 'skill', 'title', 'intro', 'prompt', 'recap']) {
    if (typeof input[key] === 'string') return clip(input[key], 160);
  }
  return '';
}

function newLog() {
  return {
    title: null,
    fallbackTitle: null,
    cwd: null,
    model: null,
    startedAt: null,
    lastAt: null,
    prompt: null,
    turnStartedAt: null,
    plan: [],
    contextTokens: 0,
    outputTokens: 0,
    lastMessageId: null,
    lastMessageOutput: 0,
    toolCount: 0,
    tools: new Map(),
    pending: new Map(), // tool_use id -> { event, use, at }
    background: new Map(),
    subagents: new Map(),
    delegations: new Map(), // delegation id -> first mention
    events: [],
  };
}

function pushEvent(log, event) {
  log.events.push(event);
  if (log.events.length > MAX_EVENTS) log.events.shift();
  return event;
}

function planFrom(name, input) {
  const items = name === 'TodoWrite' ? input.todos : /(^|__)update_plan$/.test(name) ? input.items : null;
  if (!Array.isArray(items)) return null;
  return items.map((item) => ({ content: clip(item?.content, 200), status: item?.status ?? 'pending' }));
}

// update_plan also accepts partial updates: { advance: true } or { done: [1], start: 2 }.
function advancePlan(log, input) {
  if (input.advance) {
    const current = log.plan.findIndex((item) => item.status === 'in_progress');
    if (current >= 0) log.plan[current].status = 'completed';
    const next = log.plan.find((item) => item.status === 'pending');
    if (next) next.status = 'in_progress';
  }
  for (const n of Array.isArray(input.done) ? input.done : []) {
    if (log.plan[n - 1]) log.plan[n - 1].status = 'completed';
  }
  if (log.plan[input.start - 1]) log.plan[input.start - 1].status = 'in_progress';
}

function onToolUse(log, use, at) {
  const input = use.input ?? {};
  log.toolCount += 1;
  log.tools.set(use.name, (log.tools.get(use.name) ?? 0) + 1);
  const event = pushEvent(log, {
    at,
    kind: 'tool',
    title: toolLabel(use.name),
    detail: toolDetail(input),
    status: 'running',
  });
  log.pending.set(use.id, { event, use, at });

  const plan = planFrom(use.name, input);
  if (plan) log.plan = plan;
  else if (/(^|__)update_plan$/.test(use.name)) advancePlan(log, input);
  else if (/(^|__)wrap_up$/.test(use.name)) log.plan.forEach((item) => (item.status = 'completed'));

  if (AGENT_TOOLS.has(use.name)) {
    log.subagents.set(use.id, {
      id: use.id,
      agentId: null,
      title: clip(input.description || input.prompt, 120),
      type: input.subagent_type ?? 'general-purpose',
      prompt: typeof input.prompt === 'string' ? input.prompt : '',
      status: 'running',
      startedAt: at,
      finishedAt: null,
      tokens: null,
      tools: null,
      lastActivity: null,
    });
  }
}

function onToolResult(log, block, result, at) {
  const call = log.pending.get(block.tool_use_id);
  if (!call) return;
  log.pending.delete(block.tool_use_id);
  call.event.status = block.is_error ? 'error' : 'ok';
  const { use } = call;

  if (result?.backgroundTaskId) {
    log.background.set(result.backgroundTaskId, {
      id: result.backgroundTaskId,
      title: clip(use.input?.description || use.input?.command, 120),
      command: clip(use.input?.command, 300),
      status: 'running',
      startedAt: call.at,
      finishedAt: null,
    });
  }
  const stopped = use.name === 'TaskStop' ? log.background.get(use.input?.task_id ?? use.input?.shell_id) : null;
  if (stopped && !block.is_error) finish(stopped, 'stopped', at);

  const agent = log.subagents.get(use.id);
  if (agent) {
    agent.agentId = result?.agentId ?? null;
    if (block.is_error) finish(agent, 'failed', at);
    // An async launch answers immediately; its end comes later as a notification.
    else if (!/launched|running/.test(result?.status ?? '')) {
      finish(agent, 'completed', at);
      agent.tokens = result?.totalTokens ?? null;
      agent.tools = result?.totalToolUseCount ?? null;
    }
  }
}

function finish(item, status, at) {
  if (item.status !== 'running') return;
  item.status = status;
  item.finishedAt = at;
}

function onNotification(log, text, at) {
  for (const [, body] of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const tag = (name) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(body)?.[1].trim();
    const raw = tag('status');
    if (!raw || raw === 'running') continue;
    const status = raw === 'completed' ? 'completed' : /kill|stop|cancel/.test(raw) ? 'stopped' : 'failed';
    const id = tag('task-id');
    const useId = tag('tool-use-id');
    const task = log.background.get(id);
    if (task) finish(task, status, at);
    const agent = log.subagents.get(useId) ?? [...log.subagents.values()].find((item) => item.agentId && item.agentId === id);
    if (agent) finish(agent, status === 'completed' ? 'completed' : 'failed', at);
  }
}

function typedText(row) {
  const { content } = row.message ?? {};
  const text = typeof content === 'string'
    ? content
    : (Array.isArray(content) ? content : []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  return unwrap(text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim());
}

// Sessions opened from a shared project get the request inside <wake> or <relay> markup.
function unwrap(text) {
  if (!/^(?:@"[^"]*"\s*)*<(?:wake|relay)\b/.test(text)) return text;
  const lastOf = (re) => [...text.matchAll(re)].map((match) => match[1].trim()).filter(Boolean).pop();
  const inner =
    lastOf(/<message\b[^>]*>([\s\S]*?)<\/message>/g) ||
    lastOf(/<cited\b[^>]*author="user"[^>]*>([\s\S]*?)<\/cited>/g) ||
    lastOf(/<note>([\s\S]*?)<\/note>/g) ||
    text.replace(/<[^>]*>/g, ' ').trim();
  const entities = { lt: '<', gt: '>', quot: '"', '#39': "'", amp: '&' };
  const plain = inner.replace(/<attachment\b[^>]*>(?:<\/attachment>)?/g, '').trim() || 'Photo ou fichier joint';
  return plain.replace(/&(lt|gt|quot|#39|amp);/g, (_, name) => entities[name]);
}

function onUserRow(log, row, at) {
  const blocks = Array.isArray(row.message?.content) ? row.message.content : [];
  const results = blocks.filter((block) => block.type === 'tool_result');
  for (const block of results) onToolResult(log, block, row.toolUseResult, at);
  if (results.length > 0) return;

  const text = typedText(row);
  if (text.includes('<task-notification>')) {
    onNotification(log, text, at);
    log.turnStartedAt = at;
    return;
  }
  if (!text || row.isMeta || row.isCompactSummary || text === 'Tool loaded.') return;
  if (text.startsWith('[Request interrupted')) {
    settlePending(log);
    return;
  }
  log.prompt = text.slice(0, 2000);
  log.fallbackTitle ??= clip(text, 90);
  log.turnStartedAt = at;
  pushEvent(log, { at, kind: 'user', title: 'Demande', detail: text.slice(0, 400), status: null });
}

function onAssistantRow(log, row, at) {
  const { message } = row;
  if (message.model && message.model !== '<synthetic>') log.model = message.model;
  const usage = message.usage;
  if (usage) {
    log.contextTokens =
      (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) ||
      log.contextTokens;
    // One message spans several rows that repeat its usage: count it once.
    if (message.id !== log.lastMessageId) log.lastMessageOutput = 0;
    log.lastMessageId = message.id;
    const output = usage.output_tokens ?? 0;
    log.outputTokens += Math.max(0, output - log.lastMessageOutput);
    log.lastMessageOutput = Math.max(output, log.lastMessageOutput);
  }
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (block.type === 'tool_use') onToolUse(log, block, at);
    else if (block.type === 'text' && block.text.trim()) {
      pushEvent(log, { at, kind: 'text', title: 'Claude', detail: block.text.trim().slice(0, 600), status: null });
    }
  }
}

// A call without a result in an interrupted or closed session will never get one.
function settlePending(log) {
  for (const { event } of log.pending.values()) event.status = null;
  log.pending.clear();
}

// Naming an id long after its creation is reading about it, not launching it.
function noteDelegations(log, line, at) {
  for (const [id, year, month, day, hour, minute] of line.matchAll(DELEGATION_ID_RE)) {
    const age = Date.parse(at) - Date.UTC(year, month - 1, day, hour, minute);
    if (!log.delegations.has(id) && age >= 0 && age < DELEGATION_WINDOW_MS) log.delegations.set(id, at);
  }
}

function onRow(log, row) {
  const at = row.timestamp ?? log.lastAt;
  if (row.timestamp) {
    log.startedAt ??= row.timestamp;
    log.lastAt = row.timestamp;
  }
  if (row.cwd) log.cwd = row.cwd;
  if (row.type === 'custom-title') log.title = row.customTitle || log.title;
  else if (row.type === 'ai-title') log.fallbackTitle = row.aiTitle || log.fallbackTitle;
  else if (row.type === 'queue-operation') onNotification(log, String(row.content ?? ''), at);
  else if (row.type === 'user') onUserRow(log, row, at);
  else if (row.type === 'assistant' && row.message) onAssistantRow(log, row, at);
}

function onLine(log, line) {
  if (!USEFUL_ROW_RE.test(line)) return;
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    return; // A damaged row must not hide the rest of the session.
  }
  onRow(log, row);
  noteDelegations(log, line, log.lastAt);
}

const transcriptsReader = createTailReader(newLog, onLine);
const readLog = (file) => transcriptsReader.read(file);

async function readLiveSessions() {
  const live = new Map();
  const names = await fsp.readdir(SESSIONS_DIR).catch(() => []);
  await Promise.all(names.filter((name) => /^\d+\.json$/.test(name)).map(async (name) => {
    try {
      const entry = JSON.parse(await fsp.readFile(path.join(SESSIONS_DIR, name), 'utf8'));
      const known = live.get(entry.sessionId);
      if (isAlive(entry.pid) && !(known?.updatedAt > entry.updatedAt)) live.set(entry.sessionId, entry);
    } catch {
      // Being rewritten or already removed: the next poll reads it.
    }
  }));
  return live;
}

async function findTranscripts() {
  const found = new Map();
  const dirs = await fsp.readdir(PROJECTS_DIR, { withFileTypes: true }).catch(() => []);
  await Promise.all(dirs.filter((dir) => dir.isDirectory()).map(async (dir) => {
    const root = path.join(PROJECTS_DIR, dir.name);
    for (const name of await fsp.readdir(root).catch(() => [])) {
      const id = name.endsWith('.jsonl') ? name.slice(0, -6) : '';
      if (!SESSION_ID_RE.test(id)) continue;
      const file = path.join(root, name);
      const stat = await fsp.stat(file).catch(() => null);
      if (stat && !(found.get(id)?.mtimeMs > stat.mtimeMs)) found.set(id, { file, mtimeMs: stat.mtimeMs });
    }
  }));
  return found;
}

function statusOf(live, running) {
  if (!live) return 'closed';
  if (live.status === 'busy') return 'working';
  if (live.status === 'waiting') return 'needs_input';
  return running ? 'background' : 'idle';
}

function summarize(id, log, live) {
  if (!live) {
    // Background work dies with its session.
    settlePending(log);
    for (const item of [...log.background.values(), ...log.subagents.values()]) finish(item, 'stopped', log.lastAt);
  }
  const count = (items) => [...items.values()].filter((item) => item.status === 'running').length;
  const backgroundRunning = count(log.background);
  const subagentsRunning = count(log.subagents);
  const status = statusOf(live, backgroundRunning + subagentsRunning > 0);
  const last = log.events.at(-1);
  const cwd = live?.cwd ?? log.cwd;
  // Names such as "colab-3b" are made up from the folder: the first request says more.
  const liveName = live?.nameSource === 'derived' ? null : live?.name;
  return {
    id,
    title: liveName || log.title || log.fallbackTitle || live?.name || id.slice(0, 8),
    project: /scratch-workspaces/.test(cwd ?? '') ? 'Sans projet' : baseName(cwd) || null,
    cwd,
    model: log.model,
    status,
    startedAt: log.startedAt ?? (live ? new Date(live.startedAt).toISOString() : null),
    turnStartedAt: status === 'working' ? log.turnStartedAt : null,
    lastActivityAt: log.lastAt,
    lastActivity: last ? clip([last.kind === 'tool' ? last.title : '', last.detail].filter(Boolean).join(' : '), 160) : null,
    contextTokens: log.contextTokens,
    outputTokens: log.outputTokens,
    backgroundRunning,
    subagentsRunning,
    subagents: [...log.subagents.values()]
      .filter((agent, i, all) => agent.status === 'running' || i >= all.length - MAX_LISTED_SUBAGENTS)
      .map(({ id: agentId, title, type, status: state, startedAt, finishedAt }) => ({ id: agentId, title, type, status: state, startedAt, finishedAt })),
    delegations: Object.fromEntries(log.delegations),
  };
}

async function listSessions() {
  const [live, transcripts] = await Promise.all([readLiveSessions(), findTranscripts()]);
  const since = Date.now() - RECENT_MS;
  const recent = [...transcripts]
    .filter(([id, { mtimeMs }]) => live.has(id) || mtimeMs > since)
    .sort((a, b) => Number(live.has(b[0])) - Number(live.has(a[0])) || b[1].mtimeMs - a[1].mtimeMs)
    .slice(0, MAX_SESSIONS);

  const kept = new Set(recent.map(([, { file }]) => file));
  transcriptsReader.prune((file) => kept.has(file) || file.includes(`${path.sep}subagents${path.sep}`));

  const sessions = await Promise.all(recent.map(async ([id, { file }]) => {
    const log = await readLog(file).catch(() => null);
    return log?.lastAt ? summarize(id, log, live.get(id)) : null;
  }));
  return sessions.filter(Boolean).sort((a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt));
}

// A running subagent writes its own transcript: use it for its live activity.
async function addSubagentActivity(log, sessionFile) {
  const running = [...log.subagents.values()].filter((agent) => agent.status === 'running');
  if (running.length === 0) return;
  const dir = path.join(sessionFile.slice(0, -6), 'subagents');
  const names = (await fsp.readdir(dir).catch(() => [])).filter((name) => SUBAGENT_FILE_RE.test(name));
  for (const name of names) {
    const agentLog = await readLog(path.join(dir, name)).catch(() => null);
    const agent = running.find((item) =>
      item.agentId ? name === `agent-${item.agentId}.jsonl` : agentLog?.prompt && item.prompt.trim().startsWith(agentLog.prompt));
    if (!agent) continue;
    const last = agentLog.events.at(-1);
    agent.tokens = agentLog.contextTokens + agentLog.outputTokens;
    agent.tools = agentLog.toolCount;
    agent.lastActivity = last ? clip([last.title, last.detail].filter(Boolean).join(' : '), 160) : null;
  }
}

async function readSession(id) {
  if (!SESSION_ID_RE.test(id)) throw httpError(400, 'Identifiant de session invalide.');
  const [live, transcripts] = await Promise.all([readLiveSessions(), findTranscripts()]);
  const found = transcripts.get(id);
  if (!found) throw httpError(404, 'Session Claude introuvable.');
  const log = await readLog(found.file);
  await addSubagentActivity(log, found.file);
  return {
    ...summarize(id, log, live.get(id)),
    prompt: log.prompt,
    plan: log.plan,
    background: [...log.background.values()],
    subagents: [...log.subagents.values()].map(({ prompt, agentId, ...agent }) => agent),
    tools: [...log.tools].map(([name, count]) => ({ name: toolLabel(name), count })).sort((a, b) => b.count - a.count),
    events: log.events,
  };
}

export { listSessions as listClaudeSessions, readSession as readClaudeSession };
