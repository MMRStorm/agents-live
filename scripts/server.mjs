#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { listClaudeSessions, readClaudeSession } from './claude.mjs';
import { listCodexSessions, readCodexQuota, readCodexSession } from './codex.mjs';
import { readClaudeQuota } from './quota.mjs';

const DEFAULT_PORT = 4350;
const APP_ID = 'agents-live';
const APP_VERSION = '1.0.0';
const APP_HEADER = 'x-agents-live';
const MAX_BODY_BYTES = 64 * 1024;
const MAX_RESULT_BYTES = 200 * 1024;
const TRANSCRIPT_CHUNK_BYTES = 64 * 1024;
const MCP_TIMEOUT_MS = 20_000;
const QUOTA_TTL_MS = 5 * 60 * 1000;
const QUOTA_TIMEOUT_MS = 45_000;

const ALLOWED_TOOLS = new Set([
  'open_agent_monitor',
  'app_get_dashboard',
  'app_get_session_detail',
  'app_get_agent_trace',
  'app_get_settings',
  'app_save_settings',
  'app_export_session',
]);

const GENERIC_HEADINGS = new Set([
  'objectif', 'objectifs', 'goal', 'goals', 'task', 'tache', 'tâche',
  'contexte', 'context', 'mission', 'resume', 'résumé', 'summary',
  'demande', 'request', 'instructions', 'consignes', 'brief',
  'description', 'introduction', 'intro', 'rappel',
]);

const SESSION_SOURCES = {
  claude: { list: listClaudeSessions, read: readClaudeSession, quota: readClaudeQuota },
  codex: { list: listCodexSessions, read: readCodexSession, quota: readCodexQuota },
};

const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
// A conversation opened outside a delegation has no process to check: its last write says if it is active.
const ACTIVE_MS = 2 * 60 * 1000;

const JOB_ID_RE = /^[a-z0-9-]{1,64}$/;
const LAUNCHER_RE = /^(?:claude|codex):[a-f0-9-]{36}$/;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = path.join(__dirname, 'index.html');
const JOBS_DIR = path.join(os.tmpdir(), 'agy-delegate');
const BRAIN_DIRS = ['antigravity-cli', 'antigravity'].map((app) => path.join(os.homedir(), '.gemini', app, 'brain'));
const AGENT_LENS_DIST = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agent-lens', 'dist');
const AGENT_LENS_SERVER = path.join(AGENT_LENS_DIST, 'server.mjs');
const AGENT_LENS_UI = path.join(AGENT_LENS_DIST, 'ui.html');

function parseCliArgs() {
  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      'no-open': { type: 'boolean', default: false },
      background: { type: 'boolean', default: false },
    },
    strict: true,
  });
  let port = DEFAULT_PORT;
  if (values.port !== undefined) {
    const parsed = Number(values.port);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      console.error(`Erreur : port invalide (${values.port}). Indiquez un entier entre 1 et 65535.`);
      process.exit(1);
    }
    port = parsed;
  }
  return { port, openBrowser: !values['no-open'], background: values.background };
}

function launchBrowser(url) {
  let child;
  if (process.platform === 'win32') {
    child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
  } else if (process.platform === 'darwin') {
    child = spawn('open', [url], { detached: true, stdio: 'ignore' });
  } else {
    child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  }
  child.on('error', () => {});
  child.unref();
}

function probeExistingServer(port) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/api/ping', timeout: 2000 },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200 && res.headers[APP_HEADER] === APP_ID);
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

// Persistent Agent Lens MCP bridge over newline-delimited JSON-RPC stdio.
class McpBridge {
  constructor(serverPath) {
    this.serverPath = serverPath;
    this.child = null;
    this.initPromise = null;
    this.nextId = 1;
    this.pending = new Map();
    this.decoder = new StringDecoder('utf8');
    this.lineBuffer = '';
  }

  isInstalled() {
    return fs.existsSync(this.serverPath);
  }

  async callTool(name, args) {
    if (!this.isInstalled()) {
      const err = new Error("Agent Lens n'est pas installé sur cette machine.");
      err.statusCode = 503;
      throw err;
    }
    await this.ensureReady();
    return this.request('tools/call', { name, arguments: args ?? {} });
  }

  ensureReady() {
    if (this.initPromise && this.child && this.child.exitCode === null && !this.child.killed) {
      return this.initPromise;
    }
    const attempt = this.startAndInitialize();
    const child = this.child;
    this.initPromise = attempt.catch((err) => {
      if (this.child === child) this.cleanup(err);
      child?.kill(); // A child that failed to initialize must not outlive the attempt.
      throw err;
    });
    return this.initPromise;
  }

  async startAndInitialize() {
    this.decoder = new StringDecoder('utf8');
    this.lineBuffer = '';
    const child = spawn(process.execPath, [this.serverPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    child.stdout.on('data', (chunk) => {
      if (this.child !== child) return;
      this.onStdoutChunk(chunk);
    });
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => {}); // EPIPE when the child dies mid-write; 'close' rejects the calls.
    child.on('error', (err) => {
      if (this.child !== child) return;
      this.cleanup(new Error(`Impossible de démarrer Agent Lens : ${err.message}`));
    });
    child.on('close', (code, signal) => {
      if (this.child !== child) return;
      this.cleanup(new Error(`Agent Lens s'est arrêté (${signal || code || 'exit'}).`));
    });

    await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: APP_ID, version: APP_VERSION },
    });
    this.notify('notifications/initialized', {});
  }

  onStdoutChunk(chunk) {
    this.lineBuffer += this.decoder.write(chunk);
    let idx = this.lineBuffer.indexOf('\n');
    while (idx !== -1) {
      const line = this.lineBuffer.slice(0, idx).replace(/\r$/, '');
      this.lineBuffer = this.lineBuffer.slice(idx + 1);
      if (line.trim()) this.handleLine(line);
      idx = this.lineBuffer.indexOf('\n');
    }
  }

  handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || msg.id === undefined || msg.id === null) return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) {
      const err = new Error(msg.error.message || 'Erreur Agent Lens');
      err.statusCode = 502;
      entry.reject(err);
    } else {
      entry.resolve(msg.result);
    }
  }

  request(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
        const err = new Error("Agent Lens n'est pas disponible.");
        err.statusCode = 503;
        reject(err);
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const err = new Error("Délai dépassé lors de l'appel Agent Lens.");
        err.statusCode = 504;
        reject(err);
      }, MCP_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (writeErr) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(writeErr);
      }
    });
  }

  notify(method, params) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch {
      // Ignore notification write errors; close handler will reset state.
    }
  }

  cleanup(reason) {
    const tail = this.decoder.end();
    if (tail && this.lineBuffer) {
      this.lineBuffer += tail;
    }
    this.lineBuffer = '';
    this.child = null;
    this.initPromise = null;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(reason || new Error('Connexion Agent Lens fermée.'));
    }
    this.pending.clear();
  }

  kill() {
    const child = this.child;
    this.cleanup(new Error('Arrêt du serveur.'));
    if (child && child.exitCode === null && !child.killed) {
      try {
        child.kill();
      } catch {
        // Ignore if already exited.
      }
    }
  }
}

const mcpBridge = new McpBridge(AGENT_LENS_SERVER);

// Transcript & patch caches keyed by path with mtime+size validation.
const transcriptCache = new Map();
const patchCache = new Map();

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function projectNameOf(cwd) {
  if (!cwd || typeof cwd !== 'string') return null;
  const cleaned = cwd.replace(/[\\/]+$/, '');
  if (!cleaned) return null;
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || null;
}

function cleanTitleLine(line) {
  return line
    .replace(/^#+\s*/, '')
    .replace(/^[-*•]\s+/, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function isGenericHeading(text) {
  const normalized = text
    .toLowerCase()
    .replace(/[:.\-—–!?]+$/g, '')
    .trim();
  return GENERIC_HEADINGS.has(normalized);
}

function extractTitleFromTask(taskText) {
  if (!taskText) return null;
  const lines = taskText.split(/\r?\n/);
  let fallback = null;
  for (const raw of lines) {
    const cleaned = cleanTitleLine(raw);
    if (!cleaned) continue;
    if (!fallback) fallback = cleaned;
    if (!isGenericHeading(cleaned)) {
      return cleaned.slice(0, 120);
    }
  }
  return fallback ? fallback.slice(0, 120) : null;
}

function unwrapArgValue(val) {
  if (typeof val !== 'string') return val == null ? '' : String(val);
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
    } catch {
      return trimmed.replace(/^"|"$/g, '');
    }
  }
  return trimmed.replace(/^"/, '');
}

function formatToolArg(key, rawValue) {
  let text = unwrapArgValue(rawValue).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (/path|file|dir/i.test(key)) {
    const repoMatch = text.match(/agy-delegate[\\/][a-z0-9-]+[\\/]repo[\\/](.+)$/i);
    if (repoMatch) {
      text = repoMatch[1].replace(/\\/g, '/');
    } else if (/^[a-zA-Z]:[\\/]|^\//.test(text)) {
      const segs = text.split(/[\\/]/).filter(Boolean);
      if (segs.length > 3) text = segs.slice(-3).join('/');
    }
  }
  return text;
}

const TOOL_ARG_PRIORITY = [
  'toolSummary', 'Path', 'path', 'TargetFile', 'file_path', 'CommandLine', 'command',
  'Query', 'query', 'Pattern', 'pattern',
  'SearchPath', 'DirectoryPath', 'Url', 'url', 'Role', 'Prompt', 'Description',
];

function summarizeToolCall(call) {
  if (!call || typeof call.name !== 'string') return null;
  const args = call.args && typeof call.args === 'object' ? call.args : {};
  let mainArg = '';
  for (const key of TOOL_ARG_PRIORITY) {
    if (Object.hasOwn(args, key) && args[key] != null) {
      const candidate = formatToolArg(key, args[key]);
      if (candidate) {
        mainArg = candidate;
        break;
      }
    }
  }
  if (!mainArg) {
    for (const [key, value] of Object.entries(args)) {
      if (value == null) continue;
      const candidate = formatToolArg(key, value);
      if (candidate) {
        mainArg = candidate;
        break;
      }
    }
  }
  const combined = mainArg ? `${call.name}: ${mainArg}` : call.name;
  return combined.slice(0, 140);
}

function extractLastActivity(tailSteps) {
  for (let i = tailSteps.length - 1; i >= 0; i--) {
    const step = tailSteps[i];
    if (!step || typeof step !== 'object') continue;
    if (step.type === 'USER_INPUT') continue;
    if (Array.isArray(step.tool_calls) && step.tool_calls.length > 0) {
      const summary = summarizeToolCall(step.tool_calls[step.tool_calls.length - 1]);
      if (summary) return summary;
    }
    if (step.type === 'PLANNER_RESPONSE' && typeof step.content === 'string') {
      const text = step.content.replace(/\s+/g, ' ').trim();
      if (text) return text.slice(0, 140);
    }
  }
  for (let i = tailSteps.length - 1; i >= 0; i--) {
    const step = tailSteps[i];
    if (!step || typeof step !== 'object' || step.type === 'USER_INPUT') continue;
    if (typeof step.thinking === 'string') {
      const text = step.thinking.replace(/\s+/g, ' ').trim();
      if (text) return text.slice(0, 140);
    }
    if (typeof step.content === 'string') {
      const cleaned = step.content
        .replace(/^Created At:.*\r?\n/i, '')
        .replace(/^Completed At:.*\r?\n/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleaned) return cleaned.slice(0, 140);
    }
  }
  return null;
}

async function readTranscriptSummary(conversationId, filePath, stat) {
  const cached = transcriptCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.data;
  }

  let fh;
  try {
    fh = await fsp.open(filePath, 'r');
    const headLen = Math.min(stat.size, TRANSCRIPT_CHUNK_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    const headRead = await fh.read(headBuf, 0, headLen, 0);
    const headSlice = headBuf.subarray(0, headRead.bytesRead);

    const firstNl = headSlice.indexOf(0x0a);
    const firstLineText = (firstNl >= 0 ? headSlice.subarray(0, firstNl) : headSlice)
      .toString('utf8')
      .replace(/\r$/, '');

    let firstStep = null;
    try {
      firstStep = JSON.parse(firstLineText);
    } catch {
      return null;
    }

    const firstContent = typeof firstStep?.content === 'string' ? firstStep.content : '';
    const isDelegated = firstContent.includes('delegated by another agent');
    // Antigravity also logs its own helper conversations, opened by a system message.
    if (!isDelegated && (!firstContent || firstContent.includes("<SYSTEM_MESSAGE>"))) return null;

    let tailText;
    if (stat.size <= TRANSCRIPT_CHUNK_BYTES) {
      tailText = headSlice.toString('utf8');
    } else {
      const tailOffset = stat.size - TRANSCRIPT_CHUNK_BYTES;
      const tailBuf = Buffer.allocUnsafe(TRANSCRIPT_CHUNK_BYTES);
      const tailRead = await fh.read(tailBuf, 0, TRANSCRIPT_CHUNK_BYTES, tailOffset);
      const rawTail = tailBuf.subarray(0, tailRead.bytesRead);
      // Skip bytes before the first LF so we never start mid-line or mid-UTF-8 sequence.
      const nlIdx = rawTail.indexOf(0x0a);
      tailText = (nlIdx >= 0 ? rawTail.subarray(nlIdx + 1) : rawTail).toString('utf8');
    }

    const tailSteps = [];
    for (const rawLine of tailText.split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      try {
        tailSteps.push(JSON.parse(trimmed));
      } catch {
        // Ignore truncated or in-flight line at EOF.
      }
    }

    const taskIdx = firstContent.indexOf('# TASK');
    let taskText = '';
    if (!isDelegated) {
      taskText = (/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(firstContent)?.[1] ?? firstContent).trim();
    } else if (taskIdx >= 0) {
      taskText = firstContent
        .slice(taskIdx + '# TASK'.length)
        .replace(/<\/USER_REQUEST>\s*$/i, '')
        .trim();
    }

    // Only the preamble counts: the task itself may mention other jobs.
    const preamble = taskIdx >= 0 ? firstContent.slice(0, taskIdx) : firstContent;
    const wsMatch = preamble.match(/agy-delegate[\\/]([a-z0-9-]{1,64})[\\/]repo/i);
    const refMatch = preamble.match(/^Job reference \(ignore it\): ([a-z0-9-]{1,64})$/m);
    const roMatch = preamble.match(/READ-ONLY task about (.+?)\. Do not create/i);

    let lastActivityAt = null;
    let model = null;
    for (let i = tailSteps.length - 1; i >= 0; i--) {
      const s = tailSteps[i];
      if (!lastActivityAt && typeof s.created_at === 'string' && s.created_at) {
        lastActivityAt = s.created_at;
      }
      if (!model && typeof s.model === 'string' && s.model) {
        model = s.model;
      }
      if (lastActivityAt && model) break;
    }
    if (!lastActivityAt) {
      lastActivityAt = typeof firstStep.created_at === 'string' ? firstStep.created_at : stat.mtime.toISOString();
    }

    const data = {
      isDelegated,
      conversationId,
      createdAt: typeof firstStep.created_at === 'string' ? firstStep.created_at : stat.birthtime.toISOString(),
      jobIdHint: (refMatch ?? wsMatch)?.[1].toLowerCase() ?? null,
      writeHint: wsMatch ? true : roMatch ? false : null,
      cwdHint: roMatch ? roMatch[1].trim() : null,
      derivedTitle: extractTitleFromTask(taskText),
      model,
      lastActivityAt,
      lastActivity: extractLastActivity(tailSteps),
    };
    transcriptCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, data });
    return data;
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function countPatchFiles(patchPath) {
  let stat;
  try {
    stat = await fsp.stat(patchPath);
  } catch {
    return null;
  }
  const cached = patchCache.get(patchPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.count;
  }
  try {
    const content = await fsp.readFile(patchPath, 'utf8');
    const matches = content.match(/^diff --git /gm);
    const count = matches ? matches.length : 0;
    patchCache.set(patchPath, { mtimeMs: stat.mtimeMs, size: stat.size, count });
    return count;
  } catch {
    return null;
  }
}

async function readJobsDir() {
  let entries;
  try {
    entries = await fsp.readdir(JOBS_DIR, { withFileTypes: true });
  } catch {
    return { jobs: [], seenPatchPaths: new Set() };
  }

  const seenPatchPaths = new Set();
  const results = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && JOB_ID_RE.test(entry.name))
      .map(async (entry) => {
        const dir = path.join(JOBS_DIR, entry.name);
        const jobPath = path.join(dir, 'job.json');
        let raw;
        try {
          raw = await fsp.readFile(jobPath, 'utf8');
        } catch {
          return null;
        }
        let job;
        try {
          job = JSON.parse(raw);
        } catch {
          return null;
        }
        if (!job || typeof job !== 'object') return null;

        let dirFiles = [];
        try {
          dirFiles = await fsp.readdir(dir);
        } catch {
          dirFiles = [];
        }
        const resultAvailable = dirFiles.some((name) => /^result-\d+\.md$/.test(name));
        const patchPath = path.join(dir, 'changes.patch');
        let filesChanged = null;
        if (dirFiles.includes('changes.patch')) {
          seenPatchPaths.add(patchPath);
          filesChanged = await countPatchFiles(patchPath);
        }

        return {
          id: typeof job.id === 'string' && JOB_ID_RE.test(job.id) ? job.id : entry.name,
          raw: job,
          resultAvailable,
          filesChanged,
        };
      }),
  );

  return { jobs: results.filter(Boolean), seenPatchPaths };
}

async function readTranscripts() {
  const folders = (await Promise.all(
    BRAIN_DIRS.map(async (dir) => {
      const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      return entries.filter((entry) => entry.isDirectory()).map((entry) => ({ dir, name: entry.name }));
    }),
  )).flat();

  const since = Date.now() - RECENT_MS;
  const seenPaths = new Set();
  const parsed = await Promise.all(
    folders
      .map(async (entry) => {
        const filePath = path.join(entry.dir, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
        let stat;
        try {
          stat = await fsp.stat(filePath);
        } catch {
          return null;
        }
        seenPaths.add(filePath);
        const info = await readTranscriptSummary(entry.name, filePath, stat);
        return info && (info.isDelegated || stat.mtimeMs > since) ? { ...info, isActive: Date.now() - stat.mtimeMs < ACTIVE_MS } : null;
      }),
  );

  return { transcripts: parsed.filter(Boolean), seenPaths };
}

function deriveJobStatus(job) {
  if (job.status === 'running') {
    return isPidAlive(job.pid) ? 'running' : 'interrupted';
  }
  if (
    job.status === 'success' ||
    job.status === 'failed' ||
    job.status === 'timeout' ||
    job.status === 'interrupted'
  ) {
    return job.status;
  }
  if (typeof job.turns === 'number' && job.turns > 0) {
    return 'done';
  }
  return 'interrupted';
}

async function listJobs() {
  const [{ jobs, seenPatchPaths }, { transcripts, seenPaths }] = await Promise.all([
    readJobsDir(),
    readTranscripts(),
  ]);

  // Prune cache entries for removed files.
  for (const key of transcriptCache.keys()) {
    if (!seenPaths.has(key)) transcriptCache.delete(key);
  }
  for (const key of patchCache.keys()) {
    if (!seenPatchPaths.has(key)) patchCache.delete(key);
  }

  const byConvId = new Map();
  const byJobIdHint = new Map();
  for (const tr of transcripts) {
    byConvId.set(tr.conversationId, tr);
    if (tr.jobIdHint) {
      const existing = byJobIdHint.get(tr.jobIdHint);
      if (!existing || tr.createdAt > existing.createdAt) {
        byJobIdHint.set(tr.jobIdHint, tr);
      }
    }
  }

  const linkedTranscripts = new Set();
  const jobMatches = new Map();

  // Pass 1: explicit conversationId on job.json.
  for (const entry of jobs) {
    const convId = entry.raw.conversationId;
    if (typeof convId === 'string' && byConvId.has(convId)) {
      const tr = byConvId.get(convId);
      jobMatches.set(entry.id, tr);
      linkedTranscripts.add(tr.conversationId);
    }
  }

  // Pass 2: job id written in the prompt (connects running jobs).
  for (const entry of jobs) {
    if (jobMatches.has(entry.id) || entry.raw.conversationId) continue;
    const tr = byJobIdHint.get(entry.id);
    if (tr && !linkedTranscripts.has(tr.conversationId)) {
      jobMatches.set(entry.id, tr);
      linkedTranscripts.add(tr.conversationId);
    }
  }

  const items = [];

  for (const entry of jobs) {
    const job = entry.raw;
    const tr = jobMatches.get(entry.id) || null;
    const status = deriveJobStatus(job);
    const cwd = typeof job.cwd === 'string' ? job.cwd : tr?.cwdHint ?? null;
    const rawJobTitle = typeof job.title === 'string' ? cleanTitleLine(job.title) : '';
    const title = (rawJobTitle && !isGenericHeading(rawJobTitle) ? rawJobTitle : tr?.derivedTitle || rawJobTitle || entry.id).slice(0, 120);
    const startedAt = job.startedAt || job.createdAt || tr?.createdAt || null;
    const finishedAt =
      status === 'running'
        ? null
        : job.finishedAt || (status === 'done' || status === 'interrupted' ? tr?.lastActivityAt ?? null : null);
    const lastActivityAt = tr?.lastActivityAt || job.finishedAt || startedAt;

    items.push({
      id: entry.id,
      delegationId: entry.id,
      launchedBy: LAUNCHER_RE.test(job.launchedBy) ? job.launchedBy : null,
      conversationId: typeof job.conversationId === 'string' ? job.conversationId : tr?.conversationId ?? null,
      title,
      project: projectNameOf(cwd),
      cwd,
      model: typeof job.model === 'string' ? job.model : tr?.model ?? null,
      write: Boolean(job.write),
      status,
      startedAt,
      finishedAt,
      lastActivityAt,
      lastActivity: tr?.lastActivity ?? null,
      turns: typeof job.turns === 'number' ? job.turns : null,
      totalTokens: typeof job.totalTokens === 'number' ? job.totalTokens : null,
      applied: Boolean(job.appliedAt),
      filesChanged: entry.filesChanged,
      resultAvailable: entry.resultAvailable,
    });
  }

  for (const tr of transcripts) {
    if (linkedTranscripts.has(tr.conversationId)) continue;
    const cwd = tr.cwdHint ?? null;
    const isRunning = !tr.isDelegated && tr.isActive;
    items.push({
      id: tr.conversationId,
      delegationId: tr.isDelegated ? tr.jobIdHint : null,
      launchedBy: null,
      conversationId: tr.conversationId,
      title: (tr.derivedTitle || tr.conversationId.slice(0, 8)).slice(0, 120),
      project: projectNameOf(cwd),
      cwd,
      model: tr.model ?? null,
      write: Boolean(tr.writeHint),
      status: isRunning ? 'running' : tr.isDelegated ? 'archived' : 'done',
      startedAt: tr.createdAt || null,
      finishedAt: isRunning ? null : tr.lastActivityAt || null,
      lastActivityAt: tr.lastActivityAt || tr.createdAt || null,
      lastActivity: tr.lastActivity ?? null,
      turns: null,
      totalTokens: null,
      applied: false,
      filesChanged: null,
      resultAvailable: false,
    });
  }

  items.sort((a, b) => {
    const ta = Date.parse(a.startedAt || a.lastActivityAt || '') || 0;
    const tb = Date.parse(b.startedAt || b.lastActivityAt || '') || 0;
    return tb - ta;
  });

  return items;
}

async function readJobResult(id) {
  if (!JOB_ID_RE.test(id)) {
    const err = new Error('Identifiant de délégation invalide.');
    err.statusCode = 400;
    throw err;
  }
  const dir = path.join(JOBS_DIR, id);
  let entries;
  try {
    entries = await fsp.readdir(dir);
  } catch {
    const err = new Error('Aucun compte rendu disponible pour cette délégation.');
    err.statusCode = 404;
    throw err;
  }

  let bestNum = -1;
  let bestFile = null;
  for (const name of entries) {
    const m = name.match(/^result-(\d+)\.md$/);
    if (!m) continue;
    const num = Number(m[1]);
    if (num > bestNum) {
      bestNum = num;
      bestFile = name;
    }
  }
  if (!bestFile) {
    const err = new Error('Aucun compte rendu disponible pour cette délégation.');
    err.statusCode = 404;
    throw err;
  }

  const filePath = path.join(dir, bestFile);
  let fh;
  try {
    fh = await fsp.open(filePath, 'r');
    const stat = await fh.stat();
    const toRead = Math.min(stat.size, MAX_RESULT_BYTES);
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await fh.read(buf, 0, toRead, 0);
    const decoder = new StringDecoder('utf8');
    let markdown = decoder.write(buf.subarray(0, bytesRead));
    if (stat.size <= MAX_RESULT_BYTES) {
      markdown += decoder.end();
    } else {
      markdown += '\n\n[Compte rendu tronqué à 200 Ko]';
    }
    return { markdown };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

// Quota runner with 5-minute cache and single-flight deduplication.
let quotaCache = null;
let quotaInFlight = null;

function resolveAgy() {
  const installed = path.join(process.env.LOCALAPPDATA ?? '', 'agy', 'bin', 'agy.exe');
  return process.env.LOCALAPPDATA && fs.existsSync(installed) ? installed : 'agy';
}

function fetchQuotaFresh() {
  return new Promise((resolve, reject) => {
    const child = spawn(resolveAgy(), ['usage', '--json'], {
      cwd: os.tmpdir(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    let timedOut = false;

    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      // 'close' may never fire if a grandchild keeps the pipes open.
      child.stdout.destroy();
      child.stderr.destroy();
      const err = new Error('Délai dépassé lors de la lecture du quota.');
      err.statusCode = 504;
      reject(err);
    }, QUOTA_TIMEOUT_MS);

    child.on('error', () => {
      clearTimeout(timer);
      const err = new Error('CLI Antigravity introuvable pour lire le quota.');
      err.statusCode = 503;
      reject(err);
    });

    child.on('close', () => {
      clearTimeout(timer);
      if (timedOut) {
        const err = new Error('Délai dépassé lors de la lecture du quota.');
        err.statusCode = 504;
        reject(err);
        return;
      }
      const text = Buffer.concat(stdout).toString('utf8');
      const start = text.indexOf('{');
      let parsed = null;
      if (start >= 0) {
        try {
          parsed = JSON.parse(text.slice(start));
        } catch {
          parsed = null;
        }
      }
      const groups = parsed?.command?.data?.groups;
      if (!Array.isArray(groups)) {
        const err = new Error('Quota indisponible (vérifiez la connexion agy).');
        err.statusCode = 503;
        reject(err);
        return;
      }
      const formatted = groups.map((group) => ({
        name: group.name,
        buckets: (group.buckets ?? []).map((bucket) => ({
          window: bucket.window,
          remaining: bucket.remaining_fraction,
          resetsAt: bucket.reset_time ?? null,
        })),
      }));
      resolve(formatted);
    });
  });
}

async function getAntigravityQuota() {
  if (quotaCache && Date.now() - Date.parse(quotaCache.measuredAt) < QUOTA_TTL_MS) return quotaCache;
  if (!quotaInFlight) {
    quotaInFlight = fetchQuotaFresh()
      .then((groups) => {
        quotaCache = { status: 'ok', measuredAt: new Date().toISOString(), groups };
        return quotaCache;
      })
      .finally(() => {
        quotaInFlight = null;
      });
  }
  return quotaInFlight;
}

function setBaseHeaders(res, contentType) {
  res.setHeader('Content-Type', contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
  res.setHeader(APP_HEADER, APP_ID);
}

function sendJson(res, statusCode, payload) {
  setBaseHeaders(res, 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.end(JSON.stringify(payload));
}

function sendHtml(res, statusCode, html) {
  setBaseHeaders(res, 'text/html; charset=utf-8');
  res.statusCode = statusCode;
  res.end(html);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        aborted = true;
        const err = new Error('Corps de requête trop volumineux (max 64 Ko).');
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('Le corps JSON doit être un objet.');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('JSON invalide.');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', () => {
      if (aborted) return;
      const err = new Error('Erreur de lecture de la requête.');
      err.statusCode = 400;
      reject(err);
    });
  });
}

const MISSING_LENS_HTML = `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<title>Agent Lens indisponible</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #000; color: #f5f7f6; font-family: system-ui, sans-serif; }
  .box { max-width: 460px; padding: 28px; border-radius: 22px; background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.16); }
  h1 { margin: 0 0 10px; font-size: 18px; }
  p { margin: 0; color: #98a29c; font-size: 14px; line-height: 1.5; }
</style>
</head>
<body>
  <div class="box">
    <h1>Agent Lens n'est pas installé</h1>
    <p>L'interface détaillée Agent Lens est introuvable dans le dossier des plugins locaux. La liste des délégations et leurs comptes rendus restent entièrement accessibles.</p>
  </div>
</body>
</html>`;

async function handleRequest(req, res, port) {
  const host = (req.headers.host || '').toLowerCase();
  const validHost = host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  if (!validHost) {
    return sendJson(res, 403, { error: 'Hôte non autorisé.' });
  }

  if (req.method === 'POST') {
    const contentType = req.headers['content-type'] || '';
    if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
      return sendJson(res, 415, { error: 'En-tête Content-Type: application/json requis.' });
    }
    const origin = req.headers.origin;
    if (origin !== undefined && origin.toLowerCase() !== `http://${host}`) {
      return sendJson(res, 403, { error: 'Origine non autorisée.' });
    }
  }

  let pathname;
  try {
    pathname = new URL(req.url || '/', `http://${host}`).pathname;
  } catch {
    return sendJson(res, 400, { error: 'URL invalide.' });
  }

  if (req.method === 'GET' && pathname === '/api/ping') {
    return sendJson(res, 200, { ok: true, app: APP_ID, version: APP_VERSION });
  }

  if (req.method === 'GET' && pathname === '/') {
    try {
      const html = await fsp.readFile(INDEX_HTML_PATH, 'utf8');
      return sendHtml(res, 200, html);
    } catch {
      return sendJson(res, 500, { error: 'Interface introuvable.' });
    }
  }

  if (req.method === 'GET' && pathname === '/lens') {
    try {
      const html = await fsp.readFile(AGENT_LENS_UI, 'utf8');
      return sendHtml(res, 200, html);
    } catch {
      return sendHtml(res, 503, MISSING_LENS_HTML);
    }
  }

  if (req.method === 'GET' && pathname === '/api/jobs') {
    const jobs = await listJobs();
    return sendJson(res, 200, jobs);
  }

  const resultMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/result$/);
  if (req.method === 'GET' && resultMatch) {
    let id;
    try {
      id = decodeURIComponent(resultMatch[1]);
    } catch {
      return sendJson(res, 400, { error: 'Identifiant invalide.' });
    }
    const result = await readJobResult(id);
    return sendJson(res, 200, result);
  }

  const sessionMatch = pathname.match(/^\/api\/(claude|codex)(?:\/([^/]+))?$/);
  if (req.method === 'GET' && sessionMatch) {
    const source = SESSION_SOURCES[sessionMatch[1]];
    return sendJson(res, 200, await (sessionMatch[2] ? source.read(sessionMatch[2]) : source.list()));
  }

  const quotaMatch = pathname.match(/^\/api\/quota\/(claude|codex|antigravity)$/);
  if (req.method === 'GET' && quotaMatch) {
    const read = SESSION_SOURCES[quotaMatch[1]]?.quota ?? getAntigravityQuota;
    return sendJson(res, 200, await read());
  }

  if (req.method === 'POST' && pathname === '/api/tool') {
    const body = await readJsonBody(req);
    const { name, arguments: toolArgs } = body;
    if (typeof name !== 'string' || !ALLOWED_TOOLS.has(name)) {
      return sendJson(res, 403, { error: 'Outil non autorisé.' });
    }
    if (toolArgs !== undefined && (typeof toolArgs !== 'object' || toolArgs === null || Array.isArray(toolArgs))) {
      return sendJson(res, 400, { error: 'Les arguments doivent être un objet JSON.' });
    }
    const result = await mcpBridge.callTool(name, toolArgs ?? {});
    return sendJson(res, 200, result);
  }

  return sendJson(res, 404, { error: 'Route introuvable.' });
}

async function main() {
  const { port, openBrowser, background } = parseCliArgs();
  if (background) {
    // Hands over to a process that outlives the caller, then returns at once.
    const args = [fileURLToPath(import.meta.url), '--port', String(port), ...(openBrowser ? [] : ['--no-open'])];
    spawn(process.execPath, args, { cwd: os.homedir(), detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return;
  }
  const url = `http://127.0.0.1:${port}`;

  const server = http.createServer((req, res) => {
    handleRequest(req, res, port).catch((err) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      const message =
        status >= 500 && !err?.statusCode
          ? 'Erreur interne du serveur.'
          : err?.message || 'Erreur inattendue.';
      sendJson(res, status, { error: message });
    });
  });

  const shutdown = () => {
    mcpBridge.kill();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', () => mcpBridge.kill());

  server.on('error', async (err) => {
    if (err.code === 'EADDRINUSE') {
      const sameTool = await probeExistingServer(port);
      if (sameTool) {
        if (openBrowser) launchBrowser(url);
        console.log(`Suivi déjà actif sur ${url}`);
        process.exit(0);
      }
      console.error(`Erreur : le port ${port} est déjà occupé par un autre programme. Relancez avec --port <numéro>.`);
      process.exit(1);
    }
    console.error(`Erreur de démarrage du serveur : ${err.message}`);
    process.exit(1);
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`Suivi des agents disponible sur ${url}`);
    if (openBrowser) launchBrowser(url);
  });
}

main();
