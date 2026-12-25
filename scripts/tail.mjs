// Incremental reader for append-only JSONL logs: each refresh only parses the rows added since the last one.
import fsp from 'node:fs/promises';

const READ_CHUNK_BYTES = 4 * 1024 * 1024;

export const clip = (text, max) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export const baseName = (value) => String(value ?? '').split(/[\\/]/).filter(Boolean).pop() ?? '';

export const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

export function createTailReader(newState, onLine) {
  const logs = new Map(); // file -> { offset, rest, state }
  const refreshing = new Map(); // file -> refresh in progress

  async function extend(file) {
    const { size } = await fsp.stat(file);
    let log = logs.get(file);
    if (!log || size < log.offset) {
      log = { offset: 0, rest: Buffer.alloc(0), state: newState() };
      logs.set(file, log);
    }
    if (size === log.offset) return log.state;
    const handle = await fsp.open(file, 'r');
    try {
      while (log.offset < size) {
        const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, size - log.offset));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, log.offset);
        if (bytesRead === 0) break;
        log.offset += bytesRead;
        const data = Buffer.concat([log.rest, chunk.subarray(0, bytesRead)]);
        const end = data.lastIndexOf(0x0a);
        log.rest = Buffer.from(data.subarray(end + 1));
        if (end > 0) data.toString('utf8', 0, end).split('\n').forEach((line) => onLine(log.state, line));
      }
    } finally {
      await handle.close();
    }
    return log.state;
  }

  return {
    // Concurrent requests share one read, otherwise the same rows would be counted twice.
    read(file) {
      let job = refreshing.get(file);
      if (!job) {
        job = extend(file).finally(() => refreshing.delete(file));
        refreshing.set(file, job);
      }
      return job;
    },
    prune(keep) {
      for (const file of logs.keys()) if (!keep(file)) logs.delete(file);
    },
  };
}
